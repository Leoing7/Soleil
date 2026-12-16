// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { createDecipheriv, createHash, randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { utils } = require('ssh2');
const { Engine } = require('../src/core/engine');
const { Ports, parseLinuxPorts, parseMacPorts, parseWindowsPorts } = require('../src/core/ports');
const { Files } = require('../src/core/sftp');
const { shScript } = require('../src/core/rexec');
const log = require('../src/core/log');
const { registerIpc, validLocalTunnelUrl } = require('../src/main/main-ipc');
const lanShare = require('../src/main/lan-share');

const maxText = 512 * 1024;
const hostId = 'host-fixture';
const ok = (stdout) => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false });
const digest = (data) => createHash('sha256').update(data).digest('hex');
const fixtureText = 'fixture-private-edit-value';
const conflict = { code: 'SFTP_TEXT_CONFLICT' };
const portRow = (addr, port, pid = null, process = null, localOnly = false) =>
  ({ proto: 'tcp', addr, port, pid, process, localOnly });
const linuxSs = [
  'LISTEN 0 128 127.0.0.2:22 0.0.0.0:* users:(("sshd",pid=20,fd=3),("owner",pid=21,fd=4))',
  'LISTEN 0 128 [::1]:443 [::]:*',
  'tcp6 LISTEN 0 128 *:8080 *:* users:(("server",pid=999,fd=8))',
  'LISTEN 0 128 [fe80::1%eth0]:9090 [::]:*',
  'LISTEN 0 128 0.0.0.0:65536 0.0.0.0:*',
  'LISTEN 0 128 invalid:22 0.0.0.0:*',
  'ESTAB 0 128 127.0.0.1:5432 0.0.0.0:*',
].join('\n');
const linuxNetstat = [
  'Active Internet connections (only servers)',
  'tcp 0 0 0.0.0.0:2049 0.0.0.0:* LISTEN -',
  'tcp6 0 0 :::8443 :::* LISTEN 30/service',
  'tcp 0 0 127.0.0.1:22 127.0.0.1:40000 ESTABLISHED 20/sshd',
].join('\n');
const macLsof = [
  'COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME',
  'launchd 1 root 9u IPv6 0x00 0t0 TCP *:22 (LISTEN)',
  'server 25 fixture 15u IPv4 0x01 0t0 TCP 127.1.2.3:9000 (LISTEN)',
  'agent 26 fixture 16u IPv6 0x02 0t0 TCP [::1]:9001 (LISTEN)',
  'agent 26 fixture 17u IPv4 0x03 0t0 TCP 127.0.0.1:9002 (ESTABLISHED)',
].join('\n');
const winJson = '\uFEFF' + JSON.stringify([
  { addr: '::ffff:127.0.0.3', port: 3000, pid: 42, process: 'pwsh' },
  { addr: '0.0.0.0', port: 445, pid: 4 },
  { addr: '::', port: 3389, pid: '30', process: '-' },
  { addr: '127.0.0.1', port: '22', pid: 2 },
  { addr: 'not-an-ip', port: 22 }, null,
]);

test('listener parsers distinguish families, owners, missing metadata and invalid rows', () => {
  assert.deepEqual(parseLinuxPorts(linuxSs), [
    portRow('127.0.0.2', 22, 20, 'sshd', true), portRow('127.0.0.2', 22, 21, 'owner', true),
    portRow('::1', 443, null, null, true), portRow('::', 8080, 999, 'server'),
    portRow('fe80::1%eth0', 9090),
  ]);
  assert.deepEqual(parseLinuxPorts(linuxNetstat), [
    portRow('0.0.0.0', 2049), portRow('::', 8443, 30, 'service'),
  ]);
  assert.deepEqual(parseMacPorts(macLsof), [
    portRow('::', 22, 1, 'launchd'), portRow('127.1.2.3', 9000, 25, 'server', true),
    portRow('::1', 9001, 26, 'agent', true),
  ]);
  assert.deepEqual(parseWindowsPorts(winJson), [
    portRow('::ffff:127.0.0.3', 3000, 42, 'pwsh', true),
    portRow('0.0.0.0', 445, 4), portRow('::', 3389),
  ]);
  assert.throws(() => parseWindowsPorts('{}'), /Windows/);
  assert.throws(() => parseWindowsPorts('unexpected shell output'), /Windows/);
});

function portsFixture(platform, output) {
  const commands = [];
  const acquired = [];
  let released = 0;
  let elevated = 0;
  const conn = {
    client: { _remoteVer: platform === 'Windows' ? 'OpenSSH_for_Windows' : 'OpenSSH' },
    async exec(command, options) {
      commands.push({ command, options });
      if (command === shScript('echo SDPOSIX')) return ok('SDPOSIX');
      if (command === 'uname -s') return ok(platform);
      return typeof output === 'string' ? ok(output) : output;
    },
    unref() { released++; },
  };
  const engine = {
    pool: { async acquire(id, options) { acquired.push({ id, options }); return conn; } },
    files: { async _sudo(target, id) { assert.equal(target, conn); assert.equal(id, hostId); elevated++; return { pw: 'synthetic-sudo-fixture' }; } },
  };
  return { ports: new Ports(engine), commands, acquired, released: () => released, elevated: () => elevated };
}

function commandScript(command, pattern, encoding = 'utf8') {
  const match = pattern.exec(command);
  assert.ok(match, 'expected a fixed encoded command');
  return Buffer.from(match[1], 'base64').toString(encoding);
}

test('ports.list dispatches fixed commands and requires literal sudo confirmation', async () => {
  const sh = /^printf %s ([A-Za-z0-9+/=]+) \| base64 -d \| sh$/;
  const linuxScript = 'export LC_ALL=C; ss -tlnpH 2>/dev/null || exec netstat -tlnp';
  const linux = portsFixture('Linux', linuxSs + '\n' + linuxSs);
  const hostile = "fixture'; rejected-looking-value";
  const rpc = (params) => Engine.prototype.handle.call({ ports: linux.ports }, 'ports.list', params);
  await assert.rejects(rpc({ hostId, sudo: true, confirmed: 'true' }), /确认/);
  assert.equal(linux.acquired.length, 0);
  assert.deepEqual(await rpc({ hostId: hostile, sudo: hostile, command: hostile, filter: hostile }), parseLinuxPorts(linuxSs));
  assert.deepEqual(linux.acquired, [{ id: hostile, options: { interactive: true } }]);
  assert.equal(commandScript(linux.commands.at(-1).command, sh), linuxScript);
  assert.equal(linux.elevated(), 0);

  await rpc({ hostId, sudo: true, confirmed: true, command: hostile });
  const elevated = linux.commands.at(-1);
  assert.match(elevated.command, /^sh -c 'exec sudo -k -S -p /);
  assert.equal(commandScript(elevated.command, / sh ([A-Za-z0-9+/=]+)$/), linuxScript);
  assert.ok(elevated.options.input.equals(Buffer.from('synthetic-sudo-fixture\n')));
  assert.equal(linux.elevated(), 1);
  assert.equal(linux.released(), 2);

  const mac = portsFixture('Darwin', macLsof);
  assert.deepEqual(await mac.ports.list(hostId), parseMacPorts(macLsof));
  assert.match(commandScript(mac.commands.at(-1).command, sh), /^export LC_ALL=C; lsof -nP -iTCP -sTCP:LISTEN;/);

  const windows = portsFixture('Windows', winJson);
  assert.deepEqual(await windows.ports.list(hostId), parseWindowsPorts(winJson).sort((a, b) => a.port - b.port));
  const powershell = commandScript(windows.commands[0].command, /-EncodedCommand ([A-Za-z0-9+/=]+)$/, 'utf16le');
  assert.match(powershell, /Get-NetTCPConnection -State Listen/);
  assert.match(powershell, /Get-Process.*ProcessName/);
  await assert.rejects(windows.ports.list(hostId, { sudo: true, confirmed: true }), /Windows.*sudo/);
  assert.equal(windows.elevated(), 0);
  assert.equal(windows.released(), 2);

  const failed = portsFixture('Linux', { ...ok('fixture-diagnostic'), truncated: true });
  await assert.rejects(failed.ports.list(hostId), /查询工具/);
  assert.equal(failed.released(), 1);
});

function fileFixture() {
  const target = '/resolved/note.txt';
  const original = { mode: 0o100640, uid: 103, gid: 107, mtime: 40, bytes: Buffer.from('old') };
  const entries = new Map([[target, { ...original }]]);
  const handles = new Map();
  const activity = [];
  const events = [];
  let beforeCommit = () => {};
  let renameError;
  let acquired = 0;
  let released = 0;
  const attrs = ({ bytes, ...st }) => ({ ...st, size: bytes.length });
  const sftp = {
    _extensions: { 'posix-rename@openssh.com': '1', 'fsync@openssh.com': '1' },
    realpath(dir, cb) { assert.equal(dir, '/alias'); cb(null, '/resolved'); },
    lstat(file, cb) {
      const entry = entries.get(file);
      if (entry) cb(null, attrs(entry));
      else cb({ code: 2 });
    },
    open(file, flags, opts, cb) {
      const done = typeof opts === 'function' ? opts : cb;
      if (flags !== 'r') {
        assert.match(file, /^\/resolved\/\.sshdeck-edit-[0-9a-f]{32}$/);
        assert.equal(flags, 'wx+');
        assert.deepEqual(opts, { mode: 0o600 });
        assert.equal(entries.has(file), false);
        entries.set(file, { mode: 0o100600, uid: 200, gid: 200, mtime: 41, bytes: Buffer.alloc(0) });
        events.push(['open-exclusive', file]);
      }
      const h = Symbol();
      handles.set(h, { file, entry: entries.get(file) });
      done(null, h);
    },
    fstat(h, cb) { cb(null, attrs(handles.get(h).entry)); },
    read(h, out, offset, count, pos, cb) {
      cb(null, handles.get(h).entry.bytes.copy(out, offset, pos, pos + count));
    },
    write(h, bytes, offset, length, pos, cb) {
      assert.equal(pos, 0);
      handles.get(h).entry.bytes = Buffer.from(bytes.subarray(offset, offset + length));
      cb(null);
    },
    fsetstat(h, st, cb) {
      const { entry } = handles.get(h);
      if (st.mode !== undefined) entry.mode = 0o100000 | st.mode;
      else Object.assign(entry, st);
      cb(null);
    },
    ext_openssh_fsync(h, cb) {
      events.push(['fsync', handles.get(h).file]);
      beforeCommit();
      cb(null);
    },
    close(h, cb) { assert.equal(handles.delete(h), true); cb(null); },
    ext_openssh_rename(from, to, cb) {
      assert.equal(to, target);
      assert.equal(handles.size, 0);
      assert.equal(entries.has(target), true);
      events.push(['atomic-rename', from]);
      if (renameError) { cb(renameError); return; }
      entries.set(to, entries.get(from));
      entries.delete(from);
      cb(null);
    },
    unlink(file, cb) {
      assert.notEqual(file, target);
      events.push(['cleanup', file]);
      assert.equal(entries.delete(file), true);
      cb(null);
    },
  };
  const conn = {
    sftp: async () => sftp,
    exec: async () => { throw new Error('unexpected shell command'); },
    unref() { released++; },
  };
  const engine = { pool: { async acquire() { acquired++; return conn; } }, activity: { add: (row) => activity.push(row) } };
  const files = new Files(engine);
  const params = { hostId, path: '/alias/note.txt' };
  const rpc = (method, extra = {}) => Engine.prototype.handle.call({ files }, method, { ...params, ...extra });
  return {
    target, original, activity, events, handles, entries, acquired: () => acquired, released: () => released,
    read: () => rpc('sftp.readTextForEdit'),
    write: (text, opts) => rpc('sftp.writeText', { text, ...opts }),
    edit: (patch) => Object.assign(entries.get(target), patch),
    onCommit: (hook) => { beforeCommit = hook; },
    failRename: () => { renameError = { code: 4 }; },
  };
}

test('inline edit compares typed metadata and content digest, then replaces atomically', async () => {
  const f = fileFixture();
  const read = await f.read();
  assert.deepEqual(read, { mtime: 40, size: 3, text: 'old', revision: digest('old') });
  const expected = { expectedMtime: read.mtime, expectedSize: read.size, expectedRevision: read.revision };
  await assert.rejects(f.write(fixtureText, { ...expected, expectedMtime: String(read.mtime) }), /重新加载/);
  await assert.rejects(f.write(fixtureText, { ...expected, expectedSize: '3', force: 'true' }), /重新加载/);
  await assert.rejects(f.write(fixtureText, { ...expected, expectedRevision: read.revision.toUpperCase() }), /版本/);
  await assert.rejects(f.write(fixtureText, { ...expected, sudo: true, confirmed: 'true' }), /确认/);
  assert.equal(f.acquired(), 1);
  await assert.rejects(f.write(fixtureText, { ...expected, expectedMtime: 39 }), conflict);
  assert.deepEqual(f.events, []);

  f.onCommit(() => f.edit({ bytes: Buffer.from('new') }));
  await assert.rejects(f.write(fixtureText, expected), conflict);
  assert.deepEqual(f.events.map(([op]) => op), ['open-exclusive', 'fsync', 'cleanup']);
  assert.deepEqual([...f.entries.keys()], [f.target]);
  assert.equal(f.entries.get(f.target).bytes.toString(), 'new');
  assert.equal(f.handles.size, 0);
  assert.deepEqual(f.activity, []);
  f.onCommit(() => {});
  const saved = await f.write(fixtureText, { ...expected, force: true });
  assert.deepEqual(saved, { mtime: 41, size: Buffer.byteLength(fixtureText), revision: digest(fixtureText) });
  assert.deepEqual(f.events.slice(-3).map(([op]) => op), ['open-exclusive', 'fsync', 'atomic-rename']);
  assert.deepEqual([...f.entries.keys()], [f.target]);
  const { bytes, ...metadata } = f.entries.get(f.target);
  assert.ok(bytes.equals(Buffer.from(fixtureText)), 'saved bytes');
  assert.deepEqual(metadata, { mode: 0o100640, uid: 103, gid: 107, mtime: 41 });
  assert.deepEqual(f.activity, [{ kind: 'file', op: 'edit', hostId, paths: ['/alias/note.txt'], sudo: undefined }]);
  assert.equal(f.handles.size, 0);
  assert.equal(f.acquired(), f.released());
});

test('inline edit rejects oversize and invalid UTF-8, and preserves the original on a failed rename', async () => {
  const f = fileFixture();
  const force = { force: true };
  await assert.rejects(f.write('é'.repeat(maxText / 2 + 1), force), /512 KiB/);
  await assert.rejects(f.write('hello\0world', force), /UTF-8/);
  await assert.rejects(f.write('\ud800', force), /UTF-8/);
  assert.equal(f.acquired(), 0);
  f.edit({ bytes: Buffer.from([0xc3, 0x28]) });
  await assert.rejects(f.read(), /UTF-8/);
  f.edit({ bytes: Buffer.alloc(maxText + 1) });
  await assert.rejects(f.read(), /512 KiB/);
  await assert.rejects(f.write('a', force), /512 KiB/);
  f.edit({ bytes: f.original.bytes, mode: 0o120777 });
  await assert.rejects(f.write('a', force), /普通文件/);
  f.edit({ mode: f.original.mode, extended: { fixture: Buffer.alloc(0) } });
  await assert.rejects(f.write('a', force), /ACL/);
  delete f.entries.get(f.target).extended;
  f.failRename();
  await assert.rejects(f.write('é'.repeat(maxText / 2), force), /替换/);
  assert.deepEqual(f.events.map(([op]) => op), ['open-exclusive', 'fsync', 'atomic-rename', 'cleanup']);
  assert.deepEqual([...f.entries.keys()], [f.target]);
  assert.deepEqual(f.entries.get(f.target), f.original);
  assert.equal(f.handles.size, 0);
  assert.deepEqual(f.activity, []);
  assert.equal(f.acquired(), f.released());
});

test('local tunnel validators reject non-canonical or non-local URLs before invoking the shell', async () => {
  const good = ['http://127.0.0.1:1', 'https://localhost:65535', 'https://127.0.0.1:2000', 'http://localhost:80'];
  const bad = [
    null, new URL(good[0]), 'file:///tmp/demo', 'javascript:alert(1)', 'data:text/plain,demo', 'ftp://localhost:80',
    'https://example.invalid:80', 'http://localhost.example.invalid:80', 'http://0.0.0.0:80',
    'http://127.0.0.2:80', 'http://127.1:80', 'http://2130706433:80', 'http://[::1]:80', 'http://LOCALHOST:80',
    'http://localhost@remote.invalid:80', 'http://remote.invalid@localhost:80', 'http://local%68ost:80',
    'http://localhost', 'http://localhost:0', 'http://localhost:080', 'http://localhost:65536',
    'http://localhost:80/', 'http://localhost:80?q=1', 'http://localhost:80#link', 'http://localhost:80\\foo',
    ' http://localhost:80', 'http://localhost:80\n', 'http://localhost:80\r\n', 'http://localhost:80\0',
  ];
  const handlers = new Map();
  const opened = [];
  const options = { app: { getPath: () => __dirname }, ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    shell: { openExternal: async (url) => { opened.push(url); } } };
  registerIpc(/** @type {Parameters<typeof registerIpc>[0]} */ (/** @type {unknown} */ (options)));
  const open = (url) => handlers.get('app:openLocalTunnel')({}, url);
  for (const url of bad) {
    assert.equal(validLocalTunnelUrl(url), false);
    assert.throws(() => open(url), /回环地址/);
  }
  assert.deepEqual(opened, []);
  for (const url of good) {
    assert.equal(validLocalTunnelUrl(url), true);
    await open(url);
  }
  assert.deepEqual(opened, good);
});

test('QR byte mode M matches independent matrices across versions and UTF-8 ECI', async () => {
  const { encodeQr, qrSvg } = await import('../src/renderer/js/qr.js');
  // qrcode-terminal 0.12.0 vendor/QRCode: new QRCode(version, M), addData(text),
  // makeImpl(false, mask), then SHA-256 of Buffer.from(qr.modules.flat().map(Number)).
  const reference = [
    [14, '22bf9dff8baa4eeeb12c2272aa81799d0308af75b2d8fa18ec2d4fcaa98690ca'],
    [26, '54aa8cac8a80a8d5c9d8bc9b4f44c71f8e7dacbf4dcb0c02f24d996b5cd306ab'],
    [42, 'd9c0028fe3f93077ddfbb10b77d40d674560c907260320b938d2af32ccf1098e'],
    [62, '7fe36234325f81710159b34ad880fd13dcb1610ba674252b041f211a8c361a60'],
    [84, '963dd370bd9f8f64b7b49ba1c65d6e79365788e86b305e86baf56af4b2469eec'],
    [106, 'e4b2f8db41dccc53c81dad50c74135da22cc1255f8c6b4ebc8685addce1e1de9'],
    [122, 'f52a73dadf4ba0530bac1abb6058f7ab780a85280f5bfa422b7db1e260922c4d'],
    [152, '061af0bbe196d29608915bc4425ae20008454a95f0afcf3ee2c46c635e238f5b'],
    [180, '974ab5187b86bc97de2db3d1e131a56a2c4d01888bf6751a3335ce466b1a649b'],
    [213, 'c5e6f479487b19ad3a78c7c349ba1f1a940be46e054c81704f0dd97d5da9d9e7'],
  ];
  const formatWords = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0];
  const matrixHash = (matrix) => digest(Buffer.concat(matrix));
  const source = 'Deck-0123456789/'.repeat(14);
  for (const [index, [length, expected]] of reference.entries()) {
    const mask = index % 8;
    const { version, matrix } = encodeQr(source.slice(0, Number(length)), { mask });
    assert.equal(version, index + 1);
    const size = version * 4 + 17;
    assert.equal(matrix.length, size);
    assert.ok(matrix.every((row) => row.length === size && row.every((cell) => cell === 0 || cell === 1)));
    const format = [...matrix[8].slice(-8)].reduce((n, cell) => (n << 1) | cell, 0) |
      matrix.slice(-7).reduce((n, row, i) => n | row[8] << (i + 8), 0);
    assert.equal(format, formatWords[mask]);
    assert.equal(matrixHash(matrix), expected);
    if (version < 10) assert.equal(encodeQr(source.slice(0, Number(length) + 1), { mask }).version, version + 1);
  }
  // Version 1 M reference uses QRCode.createBytes with ECI 26 then UTF-8 byte mode.
  // Data bytes before ECC: 71 a4 02 c3 a9 00 ec 11 ec 11 ec 11 ec 11 ec 11.
  const unicode = encodeQr('é', { mask: 5 });
  assert.equal(matrixHash(unicode.matrix), '1ac31b43eb51331438b3c65f39c83b3e223739158532858fe2ecc582c9a0affb');
  const selected = encodeQr('a<i>&b');
  assert.equal(matrixHash(selected.matrix), matrixHash(encodeQr('a<i>&b', { mask: selected.mask }).matrix));
  const svg = qrSvg(selected.matrix);
  assert.match(svg, /viewBox="0 0 29 29".*shape-rendering="crispEdges"/);
  assert.match(svg, /var\(--qr-paper\).*var\(--qr-ink\).*M4 4h7v1h-7z/);
  assert.ok(!svg.includes('a<i>&b'));
  assert.throws(() => encodeQr(source.slice(0, 214)), RangeError);
  assert.throws(() => encodeQr('fixture', { mask: 8 }), RangeError);
});

const loopback = { lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }] };

function pairFixture(t, callbacks = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-share-fixture-'));
  const keyPath = path.join(directory, 'synthetic-key');
  const passphrase = randomBytes(24);
  let privateKey;
  try { privateKey = utils.generateKeyPairSync('ed25519', { passphrase, cipher: 'aes256-ctr' }).private.trimEnd() + '\n'; }
  finally { passphrase.fill(0); }
  fs.writeFileSync(keyPath, privateKey, { mode: 0o600 });
  t.after(() => {
    const rubbish = path.join(os.tmpdir(), '_rubbish', new Date().toISOString().slice(0, 10));
    fs.mkdirSync(rubbish, { recursive: true });
    fs.renameSync(directory, path.join(rubbish, path.basename(directory)));
  });
  const passwords = {
    'h:destination:password': 'fixture-login-value',
    'h:jump:passphrase': 'fixture-passphrase-value',
    't:selected:proxyPass': 'fixture-proxy-value',
    'h:excluded:password': 'fixture-unselected-value',
  };
  const reads = [];
  const store = {
    getSecret(name) { reads.push(name); return passwords[name]; },
    data: {
      hosts: [
        { id: 'destination', host: 'destination.invalid', jumpHostId: 'jump', auth: 'key', keyPath, password: 'fixture-raw-value' },
        { id: 'jump', host: 'jump.invalid' }, { id: 'hop', host: 'hop.invalid' },
        { id: 'excluded', host: 'excluded.invalid', keyPath: path.join(directory, 'absent') },
      ],
      tunnels: [
        { id: 'selected', hostId: 'destination', viaHostIds: ['hop'], name: 'selected fixture', proxyPass: 'fixture-raw-value' },
        { id: 'other', hostId: 'excluded', name: 'unselected fixture' },
      ],
      knownHosts: {
        'destination.invalid:22': { type: 'ssh-ed25519', key: 'Zml4dHVyZQ==' },
        'excluded.invalid:22': { type: 'ssh-ed25519', key: 'Zml4dHVyZQ==' },
      },
      settings: { secret: 'fixture-raw-value' }, remotes: [{ id: 'unselected' }],
    },
  };
  let tick = 100;
  const service = lanShare.createLanShare({ store, networkInterfaces: () => loopback,
    allowLoopback: true, now: () => tick, ...callbacks });
  t.after(() => service.stop());
  return { store, service, passwords, privateKey, reads, time: (value) => { tick = value; },
    options: { address: '127.0.0.1', hostIds: ['destination', 'destination'], tunnelIds: ['selected'] } };
}

function parsePair(t, uri) {
  const match = /^sshdeck:\/\/pair\?v=1&u=([^&]+)&k=([A-Za-z0-9_-]{43})$/.exec(uri);
  assert.ok(Boolean(match && match[0] === uri), 'canonical pairing URI and unpadded 32-byte key');
  let endpoint;
  try { endpoint = decodeURIComponent(match[1]); } catch { assert.fail('invalid encoded pairing endpoint'); }
  assert.ok(encodeURIComponent(endpoint) === match[1], 'canonical URL-component encoding');
  assert.ok(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/[A-Za-z0-9_-]{32}$/.test(endpoint), 'loopback token endpoint');
  const url = new URL(endpoint);
  const key = Buffer.from(match[2], 'base64url');
  t.after(() => key.fill(0));
  assert.ok(key.length === 32 && key.toString('base64url') === match[2], 'canonical key bytes');
  return { port: Number(url.port), tokenPath: url.pathname, key };
}

function fetchPair({ port, tokenPath }, options = {}) {
  return new Promise((resolve) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: tokenPath, agent: false, ...options }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.once('error', () => resolve(null));
    });
    req.setTimeout(3000, () => req.destroy());
    req.once('error', () => resolve(null));
    req.end();
  });
}

function decodePair(body, key) {
  const envelope = JSON.parse(body.toString('utf8'));
  const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  cipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const plain = Buffer.concat([cipher.update(Buffer.from(envelope.data, 'base64')), cipher.final()]);
  try { return JSON.parse(plain.toString('utf8')); } finally { plain.fill(0); }
}

test('LAN share exports selected dependencies and explicit secrets, and serves only one authenticated envelope', async (t) => {
  const publicEvents = [];
  const entries = [];
  const unlisten = log.onEntry((entry) => entries.push(entry));
  t.after(unlisten);
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, method, (...args) => entries.push(args));
  const f = pairFixture(t, { onEnd: (id) => publicEvents.push(id), onState: (state) => publicEvents.push(state) });
  const initial = await f.service.start({ ...f.options, includePasswords: 'true', includePrivateKeys: 'true' });
  assert.equal(initial.state, 'ready');
  assert.equal(initial.expiresAt, 180100);
  assert.deepEqual(f.reads, []);
  const initialPair = parsePair(t, initial.uri);
  const defaultResponse = await fetchPair(initialPair);
  assert.equal(defaultResponse?.status, 200);
  let defaultConfig;
  try { defaultConfig = decodePair(defaultResponse.body, initialPair.key); }
  catch { assert.fail('default envelope failed authenticated decryption'); }
  assert.equal(defaultConfig.app, 'ssh-deck');
  assert.equal(defaultConfig.format, 2);
  assert.deepEqual(defaultConfig.hosts.map((host) => host.id).sort(), ['destination', 'hop', 'jump']);
  assert.deepEqual(defaultConfig.tunnels.map((tunnel) => tunnel.id), ['selected']);
  assert.deepEqual(defaultConfig.tunnels[0].viaHostIds, ['hop']);
  assert.deepEqual(Object.keys(defaultConfig.knownHosts), ['destination.invalid:22']);
  assert.ok(!('secrets' in defaultConfig) && !('settings' in defaultConfig) && !('remotes' in defaultConfig));
  assert.ok(!JSON.stringify(defaultConfig).includes('fixture-raw-value'), 'unapproved source fields stayed private');
  assert.equal(f.service.status(initial.id).state, 'delivered');

  const ready = await f.service.start({ ...f.options, includePasswords: true, includePrivateKeys: true });
  const pair = parsePair(t, ready.uri);
  assert.equal(f.service.canCopy(ready.id, ready.uri), true);
  assert.equal(f.service.canCopy(ready.id, ready.uri + 'x'), false);
  await assert.rejects(f.service.start(f.options), /正在进行/);
  const impostor = '/' + (pair.tokenPath.endsWith('A'.repeat(32)) ? 'B' : 'A').repeat(32);
  for (const request of [
    { path: impostor }, { method: 'HEAD' }, { method: 'POST' }, { path: pair.tokenPath + '?extra=1' },
    { headers: { Host: 'other.invalid' } },
  ]) {
    const response = await fetchPair(pair, request);
    assert.equal(response?.status, 404);
    assert.equal(response.body.length, 0);
    assert.equal(f.service.status(ready.id).state, 'ready');
  }
  const results = await Promise.all([fetchPair(pair), fetchPair(pair), fetchPair(pair)]);
  const delivered = results.filter((response) => response?.status === 200);
  assert.equal(delivered.length, 1);
  const response = delivered[0];
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['content-type'], 'application/json');
  assert.equal(Number(response.headers['content-length']), response.body.length);
  let envelope, config;
  try {
    envelope = JSON.parse(response.body.toString('utf8'));
    config = decodePair(response.body, pair.key);
  } catch { assert.fail('selected envelope failed authenticated decryption'); }
  assert.ok(Object.keys(envelope).sort().join() === 'cipher,data,iv,tag,v' && envelope.v === 1 && envelope.cipher === 'aes-256-gcm');
  for (const [field, bytes] of [['iv', 12], ['tag', 16], ['data', null]]) {
    const decoded = Buffer.from(envelope[field], 'base64');
    assert.ok((bytes === null ? decoded.length > 0 : decoded.length === bytes) && decoded.toString('base64') === envelope[field]);
  }
  const damaged = Buffer.from(envelope.tag, 'base64');
  damaged[0] ^= 1;
  const corruptBody = Buffer.from(JSON.stringify({ ...envelope, tag: damaged.toString('base64') }));
  assert.throws(() => decodePair(corruptBody, pair.key), /authenticat|bad decrypt/i);
  const { 'h:excluded:password': _excluded, ...selected } = f.passwords;
  const expectedSecrets = { ...selected, 'h:destination:privateKey': f.privateKey };
  assert.ok(Object.keys(config.secrets).length === Object.keys(expectedSecrets).length &&
    Object.entries(expectedSecrets).every(([key, value]) => config.secrets[key] === value), 'only selected explicit secrets');
  assert.ok(!f.reads.some((key) => key.includes('excluded')));
  assert.equal(f.service.status(ready.id).state, 'delivered');
  assert.equal(f.service.canCopy(ready.id, ready.uri), false);
  assert.ok((await fetchPair(pair)) === null, 'listener closed after delivery');

  const observed = JSON.stringify([entries, publicEvents, f.service.status(ready.id)]);
  for (const value of [initial.uri, ready.uri, pair.tokenPath.slice(1), pair.key.toString('base64url'),
    f.privateKey.trim(), ...Object.values(f.passwords)]) {
    assert.ok(!observed.includes(value), 'session metadata and logs excluded pairing material');
    assert.ok(!response.body.includes(value), 'wire response excluded clear pairing material');
  }
  assert.deepEqual(publicEvents.filter((entry) => typeof entry === 'object').map((event) => event.state),
    ['sending', 'delivered', 'sending', 'delivered']);
});

test('LAN share rejects invalid selection, closes on expiry and retires a pending start', async (t) => {
  const f = pairFixture(t);
  assert.deepEqual(f.service.interfaces(), [{ name: 'lo', address: '127.0.0.1' }]);
  assert.deepEqual(lanShare.listPairInterfaces(loopback), []);
  await assert.rejects(f.service.start({ ...f.options, address: '192.0.2.3' }), /网卡/);
  assert.deepEqual(f.service.status(), { state: 'idle' });
  await assert.rejects(f.service.start({ ...f.options, tunnelIds: ['missing'] }), /隧道/);
  assert.equal(f.service.status().state, 'failed');

  const pending = f.service.start({ ...f.options, includePrivateKeys: true });
  const pendingResult = assert.rejects(pending, /停止/);
  const starting = f.service.status();
  assert.equal(starting.state, 'starting');
  assert.equal(f.service.stop(starting.id).state, 'stopped');
  const next = await f.service.start(f.options);
  await pendingResult;
  assert.equal(f.service.status(starting.id).state, 'stopped');
  assert.equal(f.service.status(next.id).state, 'ready');
  const pair = parsePair(t, next.uri);
  assert.equal(next.expiresAt, 180100);
  f.time(next.expiresAt);
  assert.ok((await fetchPair(pair)) === null, 'expired session refused a valid request');
  assert.equal(f.service.status(next.id).state, 'expired');
  assert.equal(f.service.canCopy(next.id, next.uri), false);
  assert.ok((await fetchPair(pair)) === null, 'expired listener closed');
});

test('share access binds copy and stop to the owner and clears its retired clipboard link', async (t) => {
  const f = pairFixture(t);
  const create = lanShare.createLanShare;
  t.mock.method(lanShare, 'createLanShare', (opts) => create({ ...opts, networkInterfaces: () => loopback, allowLoopback: true }));
  const { createShareAccess } = require('../src/main/lan-share-ipc');
  const windows = Array.from({ length: 2 }, () => Object.assign(new EventEmitter(), { isDestroyed: () => false }));
  const [owner, other] = windows;
  const states = [];
  let clipboard = '';
  const access = createShareAccess({ store: f.store, send: (event, state) => states.push([event, state]),
    clipboard: { readText: () => clipboard, writeText: (text) => { clipboard = text; } } });
  t.after(() => access.stopAll());
  const ready = await access.start(owner, f.options, () => {});
  assert.throws(() => access.copy(other, ready.id, ready.uri), /失效/);
  assert.deepEqual(access.status(other, ready.id), { state: 'idle' });
  assert.deepEqual(access.stop(other, ready.id), { state: 'idle' });
  assert.equal(access.status(owner, ready.id).state, 'ready');
  assert.equal(access.copy(owner, ready.id, ready.uri), true);
  assert.ok(clipboard === ready.uri, 'owner copied the live link');
  owner.emit('render-process-gone');
  assert.ok(clipboard === '', 'retired link cleared');
  assert.equal(owner.listenerCount('destroyed'), 0);
  assert.equal(owner.listenerCount('render-process-gone'), 0);
  assert.equal(access.status(owner, ready.id).state, 'stopped');
  assert.throws(() => access.copy(owner, ready.id, ready.uri), /失效/);

  const next = await access.start(other, f.options, () => {});
  access.copy(other, next.id, next.uri);
  clipboard = 'separate clipboard fixture';
  assert.equal(access.stop(other, next.id).state, 'stopped');
  assert.ok(clipboard === 'separate clipboard fixture', 'independent clipboard content retained');
  assert.ok(!JSON.stringify(states).includes(ready.uri) && !JSON.stringify(states).includes(next.uri), 'no link in IPC events');
  assert.deepEqual(states.map(([event, state]) => [event, state.state]), [['share:ended', 'stopped'], ['share:ended', 'stopped']]);
});
