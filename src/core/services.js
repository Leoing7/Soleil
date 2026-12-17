'use strict';

const { shq } = require('./rexec');
const { sudoCmd } = require('./shellfs');
const { commandOk, commandProblem, serverPlatform, shCommand } = require('./admin-host');

const unsupported = '此主机不使用 systemd，不支持服务管理';
const journalDenied = '没有读取系统日志的权限，可以用 sudo 查看';
const unitName = /^(?:[A-Za-z0-9:_.@-]|\\x[0-9A-Fa-f]{2})+\.service$/;
const validName = (value) => typeof value === 'string' && value.length <= 256 && unitName.test(value);
const ACTIONS = new Set(['start', 'stop', 'restart', 'enable', 'disable']);
const localEnv = 'LC_ALL=C TZ=UTC SYSTEMD_COLORS=0 SYSTEMD_PAGER=cat ';
const noManager = /not been booted with systemd|systemd.*not running|failed to connect to bus: (?:host is down|no such file or directory)/i;

function serviceScope(scope = 'system') {
  if (scope !== 'system' && scope !== 'user') throw new Error('服务范围无效');
  return scope;
}

function checkUnit(unit) {
  if (!validName(unit)) throw new Error('服务单元名称无效');
  return unit;
}

const systemctl = (scope, args) => localEnv + 'systemctl ' + (scope === 'user' ? '--user ' : '') + args;
const journalctl = (scope, args) => localEnv + 'journalctl ' + (scope === 'user' ? '--user ' : '') + args;

function run(conn, body, options) {
  return conn.exec(shCommand(body), { timeoutMs: 20000, maxBytes: 8 * 1024 * 1024, ...options });
}

async function supportsSystemd(conn) {
  if (await serverPlatform(conn) !== 'Linux') return false;
  const body = 'if ! command -v systemctl >/dev/null; then echo SSHDECK_NO_SYSTEMD; exit 0; fi\n'
    + systemctl('system', 'show --property=Version --value');
  const result = await run(conn, body, { maxBytes: 8192 });
  if (result.stdout.trim() === 'SSHDECK_NO_SYSTEMD' || (!commandOk(result) && noManager.test(result.stderr || ''))) return false;
  if (!commandOk(result) || !result.stdout.trim()) throw new Error('无法确认远端 systemd 状态。' + commandProblem(result));
  return true;
}

function serviceRows(units, unitFiles) {
  const rows = new Map();
  for (const line of units.split(/\r?\n/)) {
    const m = /^(?:●\s+)?(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line.trim());
    if (!m || !validName(m[1])) continue;
    const [, name, load, active, sub, description = ''] = m;
    rows.set(name, { name, load, active, sub, description, enabled: false, state: '', uptimeMs: null });
  }

  for (const line of unitFiles.split(/\r?\n/)) {
    const [name, state] = line.trim().split(/\s+/, 3);
    if (!validName(name) || !state) continue;
    const row = rows.get(name) || { name, load: 'unloaded', active: 'inactive', sub: 'dead', description: '', uptimeMs: null };
    Object.assign(row, { state, enabled: state === 'enabled' });
    rows.set(name, row);
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function enteredAt(text) {
  const match = /(?:^|\s)(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (?:UTC|GMT)(?:\s|$)/.exec(text);
  return match ? Date.parse(match[1] + 'T' + match[2] + 'Z') : NaN;
}

async function serviceDetails(conn, scope, rows) {
  const when = await run(conn, 'date +%s', { maxBytes: 4096 }).catch(() => null);
  const now = when && commandOk(when) && /^\d+$/.test(when.stdout.trim()) ? Number(when.stdout.trim()) * 1000 : NaN;
  const loaded = new Map(rows.filter((r) => r.load === 'loaded').map((r) => [r.name, r]));
  const names = [...loaded.keys()];
  for (let i = 0; i < names.length; i += 80) {
    const selected = names.slice(i, i + 80);
    const args = 'show --property=Id --property=ActiveEnterTimestamp --property=Description -- ' + selected.map(shq).join(' ');
    const result = await run(conn, systemctl(scope, args)).catch(() => null);
    if (!result || !commandOk(result)) continue; // a unit can unload between the two reads
    for (const block of result.stdout.trim().split(/\r?\n\r?\n/)) {
      const values = Object.fromEntries(block.split(/\r?\n/).map((line) => {
        const at = line.indexOf('=');
        return at < 0 ? ['', ''] : [line.slice(0, at), line.slice(at + 1)];
      }));
      const row = loaded.get(values.Id);
      if (!row) continue;
      if (values.Description) row.description = values.Description;
      const entered = enteredAt(values.ActiveEnterTimestamp || '');
      if (row.active === 'active' && Number.isFinite(entered) && Number.isFinite(now)) row.uptimeMs = Math.max(0, now - entered);
    }
  }
}

class Services {
  constructor(engine) { this.engine = engine; }

  async list(hostId, { scope } = {}) {
    scope = serviceScope(scope);
    const conn = await this.engine.pool.acquire(hostId, { interactive: true });
    try {
      if (!await supportsSystemd(conn)) return { supported: false, message: unsupported, services: [] };
      const [units, files] = await Promise.all([
        run(conn, systemctl(scope, 'list-units --type=service --all --no-legend --no-pager --plain')),
        run(conn, systemctl(scope, 'list-unit-files --type=service --no-legend --no-pager')),
      ]);
      const failure = [units, files].find((result) => !commandOk(result));
      if (failure) throw new Error((scope === 'user' ? '无法读取用户服务。' : '无法读取系统服务。') + commandProblem(failure));
      const rows = serviceRows(units.stdout, files.stdout);
      await serviceDetails(conn, scope, rows);
      return { supported: true, services: rows };
    } finally { conn.unref(); }
  }

  async action(hostId, { scope, name, action, confirmed } = {}) {
    scope = serviceScope(scope);
    checkUnit(name);
    if (!ACTIONS.has(action)) throw new Error('服务操作无效');
    if (confirmed !== true) throw new Error('请先确认服务操作');
    const conn = await this.engine.pool.acquire(hostId, { interactive: true });
    try {
      if (!await supportsSystemd(conn)) throw new Error(unsupported);
      const body = systemctl(scope, action + ' -- ' + shq(name));
      let result;
      if (scope === 'system') {
        const { pw } = await this.engine.files._sudo(conn, hostId, '以 root 身份管理系统服务');
        result = await conn.exec(sudoCmd(body), { timeoutMs: 90000, maxBytes: 65536, input: pw ? Buffer.from(pw + '\n') : null });
      } else result = await run(conn, body, { timeoutMs: 90000, maxBytes: 65536 });
      if (!commandOk(result)) throw new Error('服务操作失败。' + commandProblem(result));
      return { ok: true };
    } finally { conn.unref(); }
  }
}

function validateJournal(unit, scope, sudo, confirmed) {
  checkUnit(unit);
  scope = serviceScope(scope);
  if (sudo && (scope !== 'system' || confirmed !== true)) throw new Error('请先确认以 root 身份查看系统日志');
  return { unit, scope };
}

async function journalScript(conn, { unit, scope }, lines, sudo) {
  if (!await supportsSystemd(conn)) throw new Error(unsupported);
  if (!sudo) {
    const probe = await run(conn, journalctl(scope, '--no-pager -n 0 -u ' + shq(unit)), { maxBytes: 65536 });
    const details = probe.stdout + '\n' + probe.stderr;
    if (scope === 'system' && /permission denied|not seeing messages|insufficient permissions/i.test(details)) throw new Error(journalDenied);
    if (!commandOk(probe)) throw new Error('无法读取服务日志。' + commandProblem(probe));
  }
  const follow = journalctl(scope, '--no-pager -n ' + lines + ' -f -u ' + shq(unit));
  return `exec 3<&0
${follow} & journal=$!
( while IFS= read -r _; do :; done; kill "$journal" 2>/dev/null ) <&3 &
reader=$!
exec 3<&-
trap 'kill "$journal" "$reader" 2>/dev/null' EXIT HUP INT TERM
wait "$journal"`;
}

module.exports = { Services, serviceRows, validateJournal, journalScript, unsupported, journalDenied };
