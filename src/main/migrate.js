// @ts-check
'use strict';
// First start of Soleil: bring over the data of SSH Deck, the app's former name, from its own
// profile folder. The old folder is only read. Chromium caches and runtime files stay behind.
//
// Secrets: on Windows they are sealed with a DPAPI key kept in "Local State", which is copied, so
// they open as they are. On macOS the key sits in the keychain under the old name ("SSH Deck Safe
// Storage"); each sealed value is opened with it here and written back as raw:, and the store seals
// it again with Soleil's own key once the app is ready (ConfigStore.resealRaw, Notebook.resealRaw).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const LEGACY_NAME = 'SSH Deck';
const MARK = 'imported-from-ssh-deck.json';
const SKIP = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'GPUPersistentCache', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache',
  'blob_storage', 'Crashpad', 'Shared Dictionary', 'Session Storage', 'Network Persistent State', 'Extension State',
  'Trust Tokens', 'Trust Tokens-journal', 'DIPS', 'DIPS-wal', 'declarative_performance_observer.db',
  'declarative_performance_observer.db-journal', 'SingletonCookie', 'SingletonLock', 'SingletonSocket',
  'lockfile', 'core.json', 'core.sock', 'logs', 'preview',
]);
// JSON files that may hold the old folder's own path
const PATH_FILES = ['config.json', 'ssh-migration.json'];
const SEALED_FILES = ['secrets.json', 'notebook.json'];

/** Chromium's macOS key: PBKDF2 of the keychain password. */
function macKey(password) { return crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1'); }

function readMacPassword(run = execFileSync) {
  return String(run('security', ['find-generic-password', '-w', '-s', `${LEGACY_NAME} Safe Storage`, '-a', `${LEGACY_NAME} Key`],
    { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'ignore'] })).trim();
}

/** Opens one "enc:" value sealed by Electron safeStorage on macOS (v10, AES-128-CBC). */
function openMac(value, key) {
  const buf = Buffer.from(value.slice(4), 'base64');
  if (buf.subarray(0, 3).toString('latin1') !== 'v10') throw new Error('unknown format');
  const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([d.update(buf.subarray(3)), d.final()]).toString('utf8');
}

/** Rewrites every "enc:" string in a JSON value as "raw:"; values that cannot be opened are dropped. */
function unseal(value, open, stats) {
  if (typeof value === 'string') {
    if (!value.startsWith('enc:')) return value;
    try { const text = open(value); stats.opened++; return 'raw:' + Buffer.from(text, 'utf8').toString('base64'); }
    catch { stats.lost++; return undefined; }
  }
  if (Array.isArray(value)) return value.map((v) => unseal(v, open, stats));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const next = unseal(v, open, stats);
      if (next !== undefined) out[k] = next;
    }
    return out;
  }
  return value;
}

function writePrivate(file, text) {
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}

// Chromium may have created an empty Local State before our first run. Do not
// pair imported ciphertext with an unrelated profile's encryption state.
function prepareWindowsState(from, userData) {
  const source = path.join(from, 'Local State');
  const dest = path.join(userData, 'Local State');
  if (!fs.existsSync(source) || !fs.existsSync(dest)) return;
  if (![source, dest].every((file) => fs.lstatSync(file).isFile())) throw new Error('Local State 文件无效');
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  const previous = read(source).os_crypt;
  if (!previous?.encrypted_key) return;
  const current = read(dest);
  if (current.os_crypt?.encrypted_key === previous.encrypted_key) return;
  if (current.os_crypt?.encrypted_key) throw new Error('Soleil 与 SSH Deck 的 Local State 加密信息冲突，未覆盖现有数据');
  writePrivate(dest, JSON.stringify({ ...current, os_crypt: { ...current.os_crypt, ...previous } }));
}

function relocatePaths(data, from, userData, platform) {
  const win = platform === 'win32';
  const canonical = (s) => win ? s.replace(/\\/g, '/').toLowerCase() : s;
  const root = canonical(from);
  return JSON.stringify(JSON.parse(data), (_key, value) => {
    if (typeof value !== 'string') return value;
    const s = canonical(value);
    return s === root || s.startsWith(root + '/') ? userData + value.slice(from.length) : value;
  }, null, 2);
}

/**
 * @param {{ appData: string, userData: string, platform?: string, macPassword?: () => string }} o
 * @returns {{ imported: boolean, from?: string, opened?: number, lost?: number, reseal?: boolean }}
 */
function importLegacy({ appData, userData, platform = process.platform, macPassword = readMacPassword }) {
  const from = path.join(appData, LEGACY_NAME);
  if (path.resolve(from) === path.resolve(userData)) return { imported: false };
  if (fs.existsSync(path.join(userData, 'config.json')) || fs.existsSync(path.join(userData, MARK))) return { imported: false };
  if (!fs.existsSync(path.join(from, 'config.json'))) return { imported: false };
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  const win = platform === 'win32';
  if (win) prepareWindowsState(from, userData);
  fs.cpSync(from, userData, {
    recursive: true, force: false, errorOnExist: false, verbatimSymlinks: true,
    filter: (src) => {
      if (path.dirname(src) === from && (SKIP.has(path.basename(src)) || (win && path.basename(src) === 'config.json'))) return false;
      try { const st = fs.lstatSync(src); return st.isDirectory() || st.isFile(); } catch { return false; }
    },
  });
  // A config file is itself a first-run guard. Publish it last on Windows
  // so interrupted copies can resume instead of looking like completed imports.
  for (const name of [...PATH_FILES].reverse()) {
    const file = path.join(userData, name);
    const src = win && name === 'config.json' ? path.join(from, name) : file;
    if (!fs.existsSync(src)) continue;
    try {
      if (!fs.lstatSync(src).isFile()) throw new Error('配置文件无效');
      const text = fs.readFileSync(src, 'utf8');
      const next = relocatePaths(text, from, userData, platform);
      if (file !== src || next !== text) writePrivate(file, next);
    } catch (err) { if (win) throw err; }
  }
  const stats = { opened: 0, lost: 0 };
  if (platform === 'darwin') {
    const files = SEALED_FILES.map((n) => path.join(userData, n)).filter((f) => fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('"enc:'));
    if (files.length) {
      let key = null;
      try { key = macKey(macPassword()); } catch {}
      const open = (v) => { if (!key) throw new Error('no key'); return openMac(v, key); };
      for (const file of files) {
        try { writePrivate(file, JSON.stringify(unseal(JSON.parse(fs.readFileSync(file, 'utf8')), open, stats), null, 1)); }
        catch {}
      }
    }
  }
  writePrivate(path.join(userData, MARK), JSON.stringify({ from, at: Date.now(), ...stats }));
  return { imported: true, from, ...stats, reseal: win || stats.opened > 0 };
}

module.exports = { importLegacy, openMac, macKey, unseal, LEGACY_NAME };
