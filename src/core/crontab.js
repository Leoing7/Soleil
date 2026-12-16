'use strict';

const crypto = require('node:crypto');
const { parseSchedule, describeSchedule, nextRun } = require('./cron-schedule');
const { readRemote, writeRemote, unsupported, changed } = require('./cron-remote');

const OFF = Buffer.from('#SSHDECK-OFF# ');
const supportedActions = new Set(['add', 'disable', 'enable', 'delete']);

function records(bytes) {
  const result = [];
  for (let start = 0, line = 1; start < bytes.length; line++) {
    const lf = bytes.indexOf(10, start);
    const end = lf < 0 ? bytes.length : lf + 1;
    const raw = bytes.subarray(start, lf < 0 ? end : lf);
    const rawText = raw.toString('utf8').replace(/\r$/, '');
    result.push({ start, end, rawText, line });
    start = end;
  }
  return result;
}

function scheduleDetails(expression, now, offset) {
  try {
    const parsed = parseSchedule(expression);
    return { expression: parsed.expression, description: describeSchedule(parsed), nextAt: nextRun(parsed, now, offset) };
  } catch { return null; }
}

function decode(row, details) {
  const disabled = row.rawText.startsWith(OFF.toString());
  const text = (disabled ? row.rawText.slice(OFF.length) : row.rawText).trimStart();
  const base = { line: row.line, text: row.rawText };
  if (!disabled && (!text || text.startsWith('#'))) return { ...base, kind: 'comment' };
  const variable = !disabled && /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(.*)$/.exec(text);
  if (variable) return { ...base, kind: 'environment', name: variable[1], value: variable[2] };
  const task = /^(@\S+|\S+(?:[ \t]+\S+){4})[ \t]+(.+)$/.exec(text);
  if (task) {
    const timing = details(task[1]);
    if (timing) return { ...base, kind: 'task', ...timing, command: task[2], disabled, nextAt: disabled ? null : timing.nextAt };
  }
  return { ...base, kind: disabled ? 'comment' : 'unknown' };
}

function parseRows(bytes, at, offsetMinutes) {
  const cache = new Map();
  const details = (value) => {
    if (!cache.has(value)) cache.set(value, scheduleDetails(value, at, offsetMinutes));
    return cache.get(value);
  };
  return records(bytes).map((row) => decode(row, details));
}

function previewCron({ expression, command } = {}) {
  const parsed = parseSchedule(expression);
  // Unicode Cc consists of C0, DEL and C1. The Android Node build omits ICU.
  // eslint-disable-next-line no-control-regex
  if (typeof command !== 'string' || !command.trim() || /[\x00-\x1f\x7f-\x9f]/.test(command.replace(/\t/g, ''))) {
    throw new Error('请输入一行定时任务命令');
  }
  return { expression: parsed.expression, description: describeSchedule(parsed), command };
}

function planCron(bytes, { action, line, expression, command }) {
  if (action === 'add') {
    const task = previewCron({ expression, command });
    const text = task.expression + ' ' + task.command;
    const last = bytes.lastIndexOf(10);
    const eol = last > 0 && bytes[last - 1] === 13 ? '\r\n' : '\n';
    const separator = bytes.length && last !== bytes.length - 1 ? eol : '';
    return Buffer.concat([bytes, Buffer.from(separator + text + eol)]);
  }
  if (!supportedActions.has(action)) throw new Error('定时任务操作无效');
  const row = records(bytes).find((item) => item.line === line);
  const task = row && decode(row, scheduleDetails);
  if (task?.kind !== 'task') throw new Error('只能修改所选的定时任务行');
  if (action === 'disable' && task.disabled) throw new Error('定时任务已经停用');
  if (action === 'enable' && !task.disabled) throw new Error('定时任务已经启用');
  const before = bytes.subarray(0, row.start);
  const after = bytes.subarray(row.end);
  if (action === 'delete') return Buffer.concat([before, after]);
  if (action === 'disable') return Buffer.concat([before, OFF, bytes.subarray(row.start)]);
  return Buffer.concat([before, bytes.subarray(row.start + OFF.length)]);
}

function checkScope(scope = 'user') {
  if (!['root', 'user'].includes(scope)) throw new Error('定时任务身份无效');
  return scope;
}

const addressOf = (conn) => [String(conn.host?.host || '').toLowerCase(), conn.host?.port || 22];
const userOf = (conn) => conn.client?.config?.username || conn.host?.username || '';

function snapshotVersion(hostId, scope, conn, snapshot) {
  const route = [];
  for (let hop = conn; hop; hop = hop.jump) route.push([...addressOf(hop), userOf(hop)]);
  return crypto.createHash('sha256').update(JSON.stringify([hostId, scope, route, snapshot.present])).update(snapshot.bytes).digest('hex');
}

function publicSnapshot(hostId, scope, conn, snapshot) {
  if (!snapshot) return { supported: false, rows: [], message: unsupported };
  return { supported: true, present: snapshot.present, version: snapshotVersion(hostId, scope, conn, snapshot),
    rows: parseRows(snapshot.bytes, snapshot.now, snapshot.offsetMinutes), now: snapshot.now, offsetMinutes: snapshot.offsetMinutes };
}

class Crontabs {
  constructor(engine) { this.engine = engine; this.writes = new Set(); }

  async list(hostId, { scope, confirmed } = {}) {
    scope = checkScope(scope);
    if (scope === 'root' && confirmed !== true) throw new Error('请先确认以 root 身份查看定时任务');
    const conn = await this.engine.pool.acquire(hostId, { interactive: true });
    try { return publicSnapshot(hostId, scope, conn, await readRemote(conn, this.engine, hostId, scope)); }
    finally { conn.unref(); }
  }

  async change(hostId, { scope, version, action, line, expression, command, confirmed } = {}) {
    scope = checkScope(scope);
    if (confirmed !== true) throw new Error('请先确认定时任务操作');
    if (!supportedActions.has(action)) throw new Error('定时任务操作无效');
    if (action === 'add') previewCron({ expression, command });
    if (!version) throw new Error(changed);
    const conn = await this.engine.pool.acquire(hostId, { interactive: true });
    const lock = JSON.stringify([...addressOf(conn), scope === 'root' ? 'root' : userOf(conn)]);
    try {
      if (this.writes.has(lock)) throw new Error('定时任务正在修改，请重新读取');
      this.writes.add(lock);
      try {
        const snapshot = await readRemote(conn, this.engine, hostId, scope);
        if (!snapshot) throw new Error(unsupported);
        if (version !== snapshotVersion(hostId, scope, conn, snapshot)) throw new Error(changed);
        const bytes = planCron(snapshot.bytes, { action, line, expression, command });
        const backup = await writeRemote(conn, this.engine, hostId, scope, snapshot, bytes);
        return { ...publicSnapshot(hostId, scope, conn, { ...snapshot, bytes, present: true }), backup };
      } finally { this.writes.delete(lock); }
    } finally { conn.unref(); }
  }
}

module.exports = { Crontabs, parseRows, planCron, previewCron };
