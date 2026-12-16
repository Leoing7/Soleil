'use strict';
// Portable configuration files: export everything (hosts, tunnels, known host keys, app settings,
// remote machines) to one JSON file and import it again, here or on another computer.
// Passwords are left out unless the user sets an export passphrase; then they travel encrypted
// with AES-256-GCM under a key derived from that passphrase with scrypt.
const crypto = require('crypto');
const fs = require('fs');
const os = require('node:os');
const { relativeKey } = require('../shared/ssh-locations');
const path = require('path');
const { deserialize, serialize } = require('node:v8');

const FORMAT = 2;
const CONFIG_SECTIONS = ['hosts', 'tunnels', 'knownHosts', 'settings', 'remotes'];
const SECTIONS = [...CONFIG_SECTIONS, 'notebook'];
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const MAX_SECRETS_BYTES = 16 * 1024 * 1024;
const KNOWN_HOST_RESERVED = new Set(['__proto__', 'constructor', 'prototype']);

function decodeBase64(value, min, max) {
  if (typeof value !== 'string' || value.length > Math.ceil(max / 3) * 4) return null;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < min || bytes.length > max || bytes.toString('base64') !== value) return null;
  return bytes;
}

// ---- secrets envelope ----
function encryptSecrets(obj, passphrase) {
  const json = JSON.stringify(obj);
  if (Buffer.byteLength(json, 'utf8') > MAX_SECRETS_BYTES) throw new Error('待导出的密码记录过大');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32, SCRYPT);
  const plaintext = Buffer.from(json, 'utf8');
  try {
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([c.update(plaintext), c.final()]);
    return {
      cipher: 'aes-256-gcm', kdf: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
      salt: salt.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64'),
    };
  } finally { plaintext.fill(0); key.fill(0); }
}

function decryptSecrets(env, passphrase) {
  if (!env || env.cipher !== 'aes-256-gcm' || env.kdf !== 'scrypt') throw new Error('无法识别的密码加密格式');
  const { N, r, p } = env;
  const salt = decodeBase64(env.salt, 16, 64);
  const iv = decodeBase64(env.iv, 12, 12);
  const tag = decodeBase64(env.tag, 16, 16);
  const data = decodeBase64(env.data, 1, MAX_SECRETS_BYTES);
  if (!Number.isInteger(N) || N < 1024 || N > 131072 || (N & (N - 1)) !== 0
      || !Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 8
      || 128 * r * (N + p + 2) > SCRYPT.maxmem || N * r * p > (1 << 21)
      || !salt || !iv || !tag || !data || typeof passphrase !== 'string') {
    throw new Error('密码加密参数无效或超出安全范围');
  }
  let key;
  try { key = crypto.scryptSync(passphrase, salt, 32, { N, r, p, maxmem: SCRYPT.maxmem }); }
  catch { throw new Error('密码加密参数无效或超出安全范围'); }
  let partial, last, plaintext;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    partial = d.update(data);
    last = d.final();
    plaintext = Buffer.concat([partial, last]);
    const out = JSON.parse(plaintext.toString('utf8'));
    if (!isRecord(out)) throw new Error('密码记录无效');
    return out;
  } catch {
    throw new Error('口令错误或文件已被修改，密码未导入');
  } finally { key.fill(0); partial?.fill(0); last?.fill(0); plaintext?.fill(0); }
}

const isRecord = (obj) => !!obj && typeof obj === 'object' && !Array.isArray(obj);
const tokenText = (value, max) => typeof value === 'string' && value.length <= max
  && value.length > 0 && !/[^!-~]/.test(value);

function knownHostRecord(value) {
  if (!isRecord(value) || !Object.hasOwn(value, 'type') || !Object.hasOwn(value, 'key')
      || !Object.hasOwn(value, 'fingerprint') || !tokenText(value.type, 128)
      || !tokenText(value.key, 65536) || !tokenText(value.fingerprint, 256)) return null;
  const { type, key, fingerprint, added } = value;
  if (Object.hasOwn(value, 'added') && (!Number.isSafeInteger(added) || added < 0)) return null;
  return { type, key, fingerprint, ...(added === undefined ? {} : { added }) };
}

function selectedSecret(key, value, hosts, tunnels) {
  if (typeof value !== 'string') return false;
  const fields = key.split(':');
  const [kind, id, name, user] = fields;
  if (kind === 'h' && hosts.has(id)) {
    if (fields.length === 3) return name === 'password' || name === 'passphrase';
    return fields.length === 4 && name === 'su' && /^[A-Za-z0-9_][A-Za-z0-9_.@$-]{0,63}$/.exec(user)?.[0] === user;
  }
  return kind === 't' && tunnels.has(id) && fields.length === 3 && name === 'proxyPass';
}

function cleanImportedHost(store, raw) {
  const host = store.cleanHost(raw);
  if (store.ssh && !store.ssh.disabled && typeof raw.sshJump === 'string') host.sshJump = raw.sshJump;
  if (Array.isArray(host.syncs)) {
    host.syncs = host.syncs.filter(isRecord).map(({ auto, pullMin: _pullMin, direction, ...pair }) => {
      const manual = ['push', 'pull'].includes(direction) ? direction : auto;
      return { ...pair, auto: 'off', ...(['push', 'pull'].includes(manual) ? { direction: manual } : {}) };
    });
  } else delete host.syncs;
  return host;
}

// Paths under the home folder are written as ~/... so they still work on another computer.
function portablePath(p, home = os.homedir()) {
  if (!p) return p;
  const paths = /^[a-z]:[\\/]|^\\\\/i.test(home) ? path.win32 : path;
  if (!paths.isAbsolute(p)) return p;
  const rel = paths.relative(home, p);
  if (!rel) return '~';
  if (paths.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + paths.sep)) return p;
  return '~/' + rel.split(paths.sep).join('/');
}

// ---- export ----
// opts: { sections: [...], passphrase?: string, notebook?: Notebook }
function buildExport(store, opts = {}) {
  const want = new Set(opts.sections && opts.sections.length ? opts.sections : SECTIONS);
  const d = store.data;
  const out = { app: 'ssh-deck', format: FORMAT, exportedAt: new Date().toISOString(), from: { platform: process.platform, host: os.hostname() } };
  if (want.has('hosts')) out.hosts = d.hosts.map((h) => {
    const { sshSource, sshTrust, jump, identityFiles, identitiesOnly, origin, migrationAlias, ...host } = h;
    return { ...host, ...(jump ? {sshJump:jump} : {}), keyPath: portablePath(relativeKey(h.keyPath, store.ssh?.portable ? store.dir : null),store.ssh?.home) || undefined };
  });
  if (want.has('tunnels')) out.tunnels = d.tunnels.map((t) => ({
    ...t, ...(Array.isArray(t.viaHostIds) ? { viaHostIds: [...t.viaHostIds] } : {}),
  }));
  if (want.has('knownHosts')) out.knownHosts = store.ssh && !store.ssh.disabled ? require('../core/knownhosts').exportPins(d.hosts,d.knownHosts) : d.knownHosts;
  if (want.has('settings')) {
    const { mcp, keyNotes: _keyNotes, security: _security, ...rest } = d.settings;
    out.settings = { ...rest, downloadDir: portablePath(d.settings.downloadDir,store.ssh?.home) || '' };
  }
  if (want.has('remotes') && Array.isArray(d.remotes)) out.remotes = d.remotes;
  if (want.has('notebook') && opts.notebook) out.notebook = opts.notebook.exportItems();
  if (typeof opts.passphrase === 'string' && opts.passphrase) {
    const secrets = Object.create(null);
    for (const key of Object.keys(store.secrets)) {
      const [kind, id] = key.split(':');
      const keep = (kind === 'h' && out.hosts && out.hosts.some((h) => h.id === id))
        || (kind === 't' && out.tunnels && out.tunnels.some((t) => t.id === id))
        || (kind === 'r' && out.remotes && out.remotes.some((r) => r.id === id));
      if (!keep) continue;
      const v = store.getSecret(key);
      if (v) secrets[key] = v;
    }
    if (out.notebook) opts.notebook.forEachExportSecret(out.notebook, (key, value) => { secrets[key] = value; });
    if (Object.keys(secrets).length) out.secrets = encryptSecrets(secrets, opts.passphrase);
  }
  return out;
}

// ---- import ----
function parseFile(text) {
  let d;
  try { d = JSON.parse(text); } catch { throw new Error('文件不是有效的 JSON'); }
  if (!d || d.app !== 'ssh-deck') throw new Error('不是 Soleil 导出的配置文件');
  if ((d.format || d.version || 1) > FORMAT) throw new Error('该文件来自更新版本的 Soleil，请先升级');
  return d;
}

// What the file holds and how it overlaps with the current configuration.
function preview(store, d, { notebook } = {}) {
  const cur = store.data;
  const count = (list, have) => {
    const items = Array.isArray(list) ? list : [];
    const ids = new Set(have.map((x) => x.id));
    return { total: items.length, existing: items.filter((x) => x && ids.has(x.id)).length };
  };
  return {
    exportedAt: d.exportedAt || null,
    from: d.from || null,
    hosts: d.hosts ? count(d.hosts, cur.hosts) : null,
    tunnels: d.tunnels ? count(d.tunnels, cur.tunnels) : null,
    knownHosts: isRecord(d.knownHosts) ? { total: Object.keys(d.knownHosts).length, existing: Object.keys(d.knownHosts).filter((k) => !KNOWN_HOST_RESERVED.has(k) && Object.hasOwn(cur.knownHosts, k)).length } : null,
    settings: d.settings ? { total: 1 } : null,
    remotes: d.remotes ? count(d.remotes, cur.remotes || []) : null,
    notebook: notebook && Array.isArray(d.notebook) ? count(d.notebook, notebook.exportItems()) : null,
    secrets: !!d.secrets,
  };
}

// opts: { sections: [...], mode: 'merge' | 'overwrite' | 'replace', passphrase?: string, notebook?: Notebook }
// merge: only add what is missing; overwrite: also replace entries with the same id;
// replace: the chosen sections become exactly what the file holds.
function applyImport(store, d, opts = {}) {
  const want = new Set(opts.sections && opts.sections.length ? opts.sections : SECTIONS);
  const mode = ['merge', 'overwrite', 'replace'].includes(opts.mode) ? opts.mode : 'merge';
  const secrets = d.secrets && opts.passphrase ? decryptSecrets(d.secrets, opts.passphrase) : null;
  const notebookSelected = opts.notebook && want.has('notebook') && Object.hasOwn(d, 'notebook');
  const book = notebookSelected && Array.isArray(d.notebook) ? opts.notebook.stageImport(d.notebook, secrets, mode) : null;
  const configSelected = CONFIG_SECTIONS.some((key) => want.has(key) && (!notebookSelected ||
    (key === 'settings' || key === 'knownHosts' ? isRecord(d[key]) : Array.isArray(d[key]))));
  const replaceHosts = mode === 'replace' && want.has('hosts') && (!notebookSelected || Array.isArray(d.hosts));
  const cur = deserialize(serialize(store.data));
  const res = { hosts: 0, tunnels: 0, knownHosts: 0, settings: false, remotes: 0,
    configChanged: configSelected, notebook: book?.count ?? 0, notebookChanged: !!book?.write, skipped: book?.skipped ?? 0, secrets: book?.secrets ?? 0,
    removed: book?.removed.map((id) => 'notebook:' + id) ?? [] };
  const touchedHosts = new Set();
  const touchedTunnels = new Set();

  const mergeList = (key, list, clean, touched) => {
    if (!want.has(key) || !Array.isArray(list)) return;
    if (!Array.isArray(cur[key])) cur[key] = [];
    if (mode === 'replace') { for (const x of cur[key]) res.removed.push(`${key}:${x.id}`); cur[key] = []; }
    for (const raw of list) {
      const x = clean(raw);
      if (!x) { res.skipped++; continue; }
      const i = cur[key].findIndex((y) => y.id === x.id);
      if (i >= 0 && mode === 'merge') continue;
      if (i >= 0) cur[key][i] = x; else cur[key].push(x);
      touched?.add(x.id);
      res[key]++;
    }
  };

  mergeList('hosts', d.hosts, (h) => (h && h.id && h.host ? cleanImportedHost(store, h) : null), touchedHosts);
  // a jump host that did not come along is dropped rather than left dangling
  for (const h of cur.hosts) if (h.jumpHostId && !cur.hosts.some((x) => x.id === h.jumpHostId)) delete h.jumpHostId;
  mergeList('tunnels', d.tunnels, (t) => (t && t.id && cur.hosts.some((h) => h.id === t.hostId) ? store.cleanTunnel(t, cur.hosts) : null), touchedTunnels);
  if (replaceHosts) {
    const remaining = new Set(cur.hosts.map((h) => h.id));
    cur.tunnels = cur.tunnels.filter((t) => remaining.has(t.hostId) && (!Array.isArray(t.viaHostIds) || t.viaHostIds.every((id) => remaining.has(id))));
    const tunnelIds = new Set(cur.tunnels.map((t) => t.id));
    for (const id of touchedTunnels) if (!tunnelIds.has(id)) touchedTunnels.delete(id);
  }
  mergeList('remotes', d.remotes, (r) => (r && r.id && cur.hosts.some((h) => h.id === r.hostId) ? { id: r.id, name: r.name, hostId: r.hostId, ...(r.platform === 'windows' || r.platform === 'posix' ? { platform: r.platform } : {}), ...(typeof r.home === 'string' ? { home: r.home.slice(0, 400) } : {}) } : null));
  if (replaceHosts) cur.remotes = (cur.remotes || []).filter((r) => cur.hosts.some((h) => h.id === r.hostId));

  if (want.has('knownHosts') && isRecord(d.knownHosts)) {
    if (mode === 'replace') cur.knownHosts = {};
    for (const [k, v] of Object.entries(d.knownHosts)) {
      if (KNOWN_HOST_RESERVED.has(k) || !tokenText(k, 1024)) continue;
      if (Object.hasOwn(cur.knownHosts, k) && mode === 'merge') continue;
      const record = knownHostRecord(v);
      if (!record) continue;
      cur.knownHosts[k] = record;
      res.knownHosts++;
    }
  }

  if (want.has('settings') && isRecord(d.settings)) {
    const s = { ...d.settings };
    // Agent access (MCP) is a security decision for this computer: a file never switches it on,
    // opens it to the network or turns confirmations off.
    delete s.mcp;
    if (isRecord(s.files)) {
      s.files = { ...s.files };
      delete s.files.editor;
    } else delete s.files;
    if (isRecord(s.terminal)) {
      s.terminal = { ...s.terminal };
      delete s.terminal.logDir;
    } else delete s.terminal;
    // a download folder that does not exist on this computer is not taken over
    if (typeof s.downloadDir === 'string' && s.downloadDir) {
      const p = /^~(?:[\\/]|$)/.test(s.downloadDir) ? path.join(store.ssh?.home || os.homedir(), s.downloadDir.slice(1)) : s.downloadDir;
      if (fs.existsSync(p)) s.downloadDir = p; else delete s.downloadDir;
    } else if (typeof s.downloadDir !== 'string') delete s.downloadDir;
    cur.settings = store.mergeSettings(s);
    res.settings = true;
  }

  const secretChanges = Object.entries(secrets || {}).filter(([key, value]) => selectedSecret(key, value, touchedHosts, touchedTunnels));
  if (configSelected || book?.write) {
    store.commitImport(configSelected ? cur : null, secretChanges, configSelected && mode === 'replace', book?.write);
    if (book?.write) opts.notebook.acceptImport(book.write);
  }
  res.secrets += secretChanges.length;
  return res;
}

module.exports = { FORMAT, SECTIONS, buildExport, parseFile, preview, applyImport, encryptSecrets, decryptSecrets, portablePath };
