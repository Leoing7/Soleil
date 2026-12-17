'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { sshDir } = require('../shared/ssh-locations');
const path = require('node:path');
const { utils } = require('ssh2');
const knownHosts = require('./knownhosts');
const { authorizedFile, remotePublicFiles } = require('./authorized-key-io');
const keys = require('./keys');

const token = /^(?:"(?:\\.|[^"\\])*"|[^"\s])+/;
const algorithm = /^(ssh-|ecdsa-|sk-)/;
const hash = (file, bytes) => crypto.createHash('sha256').update(file).update('\0').update(bytes).digest('hex');
const writes = new Set();

function parseKey(text) {
  const first = token.exec(text)?.[0];
  if (!first) return null;
  const options = algorithm.test(first) ? '' : first;
  const rest = options ? text.slice(first.length).trimStart() : text;
  const match = /^(\S+)[ \t]+([A-Za-z0-9+/]+={0,2})(?:[ \t]+(.*))?$/.exec(rest);
  if (!match || !algorithm.test(match[1])) return null;
  const [, type, base64, comment = ''] = match;
  const blob = Buffer.from(base64, 'base64');
  if (blob.toString('base64').replace(/=+$/, '') !== base64.replace(/=+$/, '') || knownHosts.keyTypeOf(blob) !== type) return null;
  const parsed = utils.parseKey(type + ' ' + base64);
  if (parsed instanceof Error) return null;
  return { kind: 'key', type, fingerprint: knownHosts.fingerprint(blob), comment, options };
}

function lineRecords(bytes) {
  const rows = [];
  for (let start = 0, line = 1; start < bytes.length; line++) {
    const lf = bytes.indexOf(10, start);
    const end = lf < 0 ? bytes.length : lf + 1;
    const text = bytes.subarray(start, lf < 0 ? end : lf).toString('utf8').replace(/\r$/, '');
    const cleaned = text.trim();
    const comment = !cleaned || cleaned.startsWith('#');
    const info = comment ? { kind: 'comment', text } : parseKey(cleaned) || { kind: 'unknown', text };
    rows.push({ start, end, row: { line, ...info } });
    start = end;
  }
  return rows;
}

function parseAuthorized(bytes) { return lineRecords(bytes).map((record) => record.row); }

function authState(c) {
  const { method, fingerprints = [], uncertain } = c.authentication || {};
  return { fingerprints, uncertain: !!uncertain || !['key', 'publickey'].includes(method) || !fingerprints.length };
}

async function withConnection(engine, hostId, action) {
  const c = await engine.pool.acquire(hostId, { interactive: true });
  try { return await action(c); }
  finally { c.unref(); }
}

function listAuthorized(engine, hostId) {
  return withConnection(engine, hostId, async (c) => {
    const target = await authorizedFile(c);
    const bytes = await target.read() || Buffer.alloc(0);
    const { fingerprints, uncertain } = authState(c);
    const rows = parseAuthorized(bytes).map((row) => row.kind === 'key'
      ? { ...row, protected: fingerprints.includes(row.fingerprint) } : row);
    return { file: target.file, version: hash(target.file, bytes), rows, uncertain };
  });
}

function revokeAuthorized(engine, hostId, { line, version, acceptUncertain } = {}, beforeReplace) {
  return withConnection(engine, hostId, async (c) => {
    const target = await authorizedFile(c);
    const host = engine.host(hostId);
    const key = JSON.stringify([host.host, host.port || 22, target.file]);
    if (writes.has(key)) throw new Error('这份远端公钥文件正在写入');
    writes.add(key);
    try {
      const bytes = await target.read();
      if (!bytes || hash(target.file, bytes) !== version) throw new Error('远端公钥文件已变化，请重新读取');
      const record = lineRecords(bytes).find((item) => item.row.line === line && item.row.kind === 'key');
      if (!record) throw new Error('只能吊销已识别的公钥');
      const { fingerprints, uncertain } = authState(c);
      if (fingerprints.includes(record.row.fingerprint)) throw new Error('该公钥正在用于当前 SSH 登录，不能吊销');
      if (uncertain && acceptUncertain !== true) throw new Error('无法确定当前登录使用的公钥，请重新确认');
      const suffix = '.sshdeck-' + new Date().toISOString().replace(/[^\d]/g, '') + '-' + crypto.randomBytes(4).toString('hex') + '.bak';
      const next = Buffer.concat([bytes.subarray(0, record.start), bytes.subarray(record.end)]);
      await beforeReplace?.();
      await target.replace(suffix, bytes, next);
      return { backup: target.file + suffix };
    } finally { writes.delete(key); }
  });
}

function localPublicFiles() {
  const dir = sshDir();
  let names;
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const files = [];
  for (const item of names) {
    if (!item.name.endsWith('.pub') || !item.isFile()) continue;
    const file = path.join(dir, item.name);
    try { if (fs.statSync(file).size <= 65536) files.push(fs.readFileSync(file)); } catch {}
  }
  return files;
}

async function publicFiles(engine, hostId) {
  const files = hostId ? await withConnection(engine, hostId, remotePublicFiles) : localPublicFiles();
  const results = new Set(files.flatMap((bytes) => parseAuthorized(bytes).flatMap((row) => row.fingerprint ? [row.fingerprint] : [])));
  if (!hostId) for (const item of keys.list().keys) if (item.fingerprint) results.add(item.fingerprint);
  return [...results];
}

module.exports = { parseAuthorized, listAuthorized, revokeAuthorized, publicFiles };
