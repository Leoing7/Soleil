'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { importLegacy, macKey } = require('../src/main/migrate');
const made = [];
const tempDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });


const sealMac = (text, key) => {
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return 'enc:' + Buffer.concat([Buffer.from('v10'), c.update(text, 'utf8'), c.final()]).toString('base64');
};

function fixture(platform) {
  const appData = tempDir('soleil-mig-');
  const old = path.join(appData, 'SSH Deck');
  fs.mkdirSync(path.join(old, 'Cache'), { recursive: true });
  fs.mkdirSync(path.join(old, 'Local Storage', 'leveldb'), { recursive: true });
  fs.writeFileSync(path.join(old, 'Cache', 'x'), 'cache');
  fs.writeFileSync(path.join(old, 'Local Storage', 'leveldb', 'a.log'), 'ls');
  fs.writeFileSync(path.join(old, 'core.json'), '{}');
  fs.writeFileSync(path.join(old, 'Local State'), '{"os_crypt":{}}');
  fs.writeFileSync(path.join(old, 'config.json'), JSON.stringify({ settings: { logDir: path.join(old, 'logs2') }, tunnels: [] }));
  const key = macKey('pw');
  fs.writeFileSync(path.join(old, 'secrets.json'), JSON.stringify({ 'h:1:pw': platform === 'darwin' ? sealMac('s3cret', key) : 'enc:AAAA', 'h:2:pw': 'raw:' + Buffer.from('x').toString('base64'), bad: 'enc:djEwAAAA' }));
  fs.writeFileSync(path.join(old, 'notebook.json'), JSON.stringify({ version: 1, items: [{ id: 'n1', kind: 'secret', secret: sealMac('nb', key) }] }));
  return { appData, old, userData: path.join(appData, 'Soleil') };
}

test('copies the SSH Deck profile without caches and rewrites its own path', () => {
  const f = fixture('win32');
  const r = importLegacy({ appData: f.appData, userData: f.userData, platform: 'win32' });
  assert.equal(r.imported, true);
  assert.ok(fs.existsSync(path.join(f.userData, 'Local State')));
  assert.ok(fs.existsSync(path.join(f.userData, 'Local Storage', 'leveldb', 'a.log')));
  assert.ok(!fs.existsSync(path.join(f.userData, 'Cache')));
  assert.ok(!fs.existsSync(path.join(f.userData, 'core.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.userData, 'config.json'), 'utf8')).settings.logDir, path.join(f.userData, 'logs2'));
  // Windows: DPAPI-sealed values travel as they are
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.userData, 'secrets.json'), 'utf8'))['h:1:pw'], 'enc:AAAA');
  assert.ok(fs.existsSync(path.join(f.old, 'config.json')), 'old profile untouched');
  // second start: nothing again
  assert.equal(importLegacy({ appData: f.appData, userData: f.userData, platform: 'win32' }).imported, false);
});

test('macOS: opens sealed values with the old keychain key and leaves them raw for resealing', () => {
  const f = fixture('darwin');
  const r = importLegacy({ appData: f.appData, userData: f.userData, platform: 'darwin', macPassword: () => 'pw' });
  assert.equal(r.opened, 2);
  assert.equal(r.lost, 1);
  assert.equal(r.reseal, true);
  const secrets = JSON.parse(fs.readFileSync(path.join(f.userData, 'secrets.json'), 'utf8'));
  assert.equal(Buffer.from(secrets['h:1:pw'].slice(4), 'base64').toString(), 's3cret');
  assert.ok(secrets['h:2:pw'].startsWith('raw:'));
  assert.ok(!('bad' in secrets));
  const nb = JSON.parse(fs.readFileSync(path.join(f.userData, 'notebook.json'), 'utf8'));
  assert.equal(Buffer.from(nb.items[0].secret.slice(4), 'base64').toString(), 'nb');
});

test('macOS: a refused keychain prompt drops sealed values but still imports the rest', () => {
  const f = fixture('darwin');
  const r = importLegacy({ appData: f.appData, userData: f.userData, platform: 'darwin', macPassword: () => { throw new Error('denied'); } });
  assert.equal(r.imported, true);
  assert.equal(r.opened, 0);
  assert.ok(r.lost >= 2);
  assert.ok(fs.existsSync(path.join(f.userData, 'config.json')));
});

test('no SSH Deck profile, or Soleil already set up: nothing happens', () => {
  const f = fixture('win32');
  fs.mkdirSync(f.userData, { recursive: true });
  fs.writeFileSync(path.join(f.userData, 'config.json'), '{}');
  assert.equal(importLegacy({ appData: f.appData, userData: f.userData }).imported, false);
  const empty = tempDir('soleil-mig-');
  assert.equal(importLegacy({ appData: empty, userData: path.join(empty, 'Soleil') }).imported, false);
});

test('Windows merges the legacy encryption state, reseals raw notebook items and respects the marker alone', () => {
  const f = fixture('win32');
  const { Notebook } = require('../src/shared/notebook');
  const write = (dir, name, v) => fs.writeFileSync(path.join(dir, name), JSON.stringify(v));
  const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  const state = { os_crypt: { encrypted_key: 'mock-dpapi' } };
  write(f.old, 'Local State', state);
  const old = read(f.old, 'config.json');
  old.settings.alt = f.old.toUpperCase().replaceAll('\\', '/') + '/中文 文件';
  old.settings.other = f.old + ' backup';
  write(f.old, 'config.json', old);
  write(f.old, 'notebook.json', { version: 1, items: [{ kind: 'secret', id: 'n1', title: '测试', secret: 'raw:' + Buffer.from('sample').toString('base64') }] });
  fs.mkdirSync(f.userData);
  write(f.userData, 'Local State', { locale: 'zh' });
  const input = { ...f, platform: 'win32', macPassword: () => assert.fail() };
  const result = importLegacy(input);
  assert.equal(result.reseal, true);
  assert.deepEqual(read(f.userData, 'Local State'), { locale: 'zh', ...state });
  assert.equal(read(f.userData, 'config.json').settings.alt, f.userData + '/中文 文件');
  assert.equal(read(f.userData, 'config.json').settings.other, old.settings.other);
  const book = new Notebook(f.userData, { open: () => 'sample', seal: () => 'enc:mock' });
  assert.equal(book.resealRaw(), 1);
  assert.equal(book.resealRaw(), 0);
  assert.equal(read(f.userData, 'notebook.json').items[0].secret, 'enc:mock');
  fs.renameSync(path.join(f.userData, 'config.json'), path.join(f.userData, 'first-copy'));
  assert.equal(importLegacy(input).imported, false);
  assert.deepEqual(read(f.old, 'Local State'), state);
});

test('Windows refuses conflicting profile state and retries interrupted copies without a false completion marker', () => {
  const f = fixture('win32');
  const input = { ...f, platform: 'win32' };
  const dest = path.join(f.userData, 'Local State');
  const put = (p, v) => fs.writeFileSync(p, JSON.stringify({ os_crypt: { encrypted_key: v } }));
  fs.mkdirSync(f.userData);
  put(path.join(f.old, 'Local State'), 'mock-a');
  put(dest, 'mock-b');
  assert.throws(() => importLegacy(input), /冲突/);
  assert.ok(!fs.existsSync(path.join(f.userData, 'secrets.json')));
  put(dest, 'mock-a');
  fs.writeFileSync(path.join(f.old, 'ssh-migration.json'), '{');
  assert.throws(() => importLegacy(input));
  assert.ok(!fs.existsSync(path.join(f.userData, 'config.json')));
  assert.ok(!fs.existsSync(path.join(f.userData, 'imported-from-ssh-deck.json')));
  fs.writeFileSync(path.join(f.userData, 'ssh-migration.json'), '{}');
  assert.ok(importLegacy(input).imported);
});

test('Windows paths exported from a profile are case insensitive and segment bounded', () => {
  const { portablePath } = require('../src/main/portable');
  const home = 'C:\\Users\\测试 帐户';
  assert.equal(portablePath('c:/users/测试 帐户/.ssh/工作 文件', home), '~/.ssh/工作 文件');
  for (const p of [home + '2\\file', home + '\\..\\Other\\file', 'D:\\下载\\x', '~/.ssh/file']) {
    assert.equal(portablePath(p, home), p);
  }
});
