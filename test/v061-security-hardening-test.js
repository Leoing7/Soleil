'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { shellFs } = require('../src/core/shellfs');
const { runCmd } = require('../src/core/remote-support');
const { parseLinuxPorts, parseMacPorts, parseWindowsPorts } = require('../src/core/ports');
const { Sync } = require('../src/core/sync');
const { CoreLink } = require('../src/main/core-link');
const { createEdits } = require('../src/main/edits');
const { registerIpc } = require('../src/main/main-ipc');
const noderuntime = require('../src/shared/noderuntime');
const portable = require('../src/main/portable');
const { ConfigStore } = require('../src/shared/configstore');
const {
  corePaths, newSocketPath, historicalCoreAddress, savedLegacySocket, requireLegacyCoreStopped,
  readCoreInfo, writeCoreInfo, restrictWindowsCoreInfo, socketIdentity,
} = require('../src/shared/paths');
const { mkTmp } = require('./tmp');

function mockArchiveConnection() {
  const commands = [];
  const client = {
    exec(command, callback) {
      commands.push(command);
      const stream = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
      stream.end = () => process.nextTick(() => stream.emit('close', 0));
      callback(null, stream);
    },
  };
  return { commands, client, _shellKind: Promise.resolve('posix') };
}

test('packOut quotes the directory once in normal and sudo scripts', async () => {
  const conn = mockArchiveConnection();
  const folder = '/tmp/editor\'s "draft" $notes `';
  const expected = [
    `d='/tmp/editor'\\''s "draft" $notes \`'`,
    'cd "$d" 2>/dev/null || { echo "ERR 无法进入 $d" >&2; exit 2; }',
    "exec tar -czf - 'draft.txt'",
  ].join('\n');
  await (await shellFs(conn)).packOut(folder, ['draft.txt']);
  await (await shellFs(conn, { sudo: { pw: null } })).packOut(folder, ['draft.txt']);
  assert.equal(Buffer.from(conn.commands[0].split(' ')[2], 'base64').toString(), expected);
  assert.equal(Buffer.from(conn.commands[1].split(' ').at(-1), 'base64').toString(), expected);
});

test('Windows Node launcher validates paths and quotes percent and spaces', () => {
  for (const ch of ['\r', '\n', '\0', '"', '&', '|', '<', '>', '^']) {
    assert.throws(() => runCmd(`C:\\Tools${ch}Draft\\node.exe`, false), /Node\.js 路径/);
    assert.throws(() => runCmd(`C:\\Tools${ch}Draft\\node.exe`, true), /Node\.js 路径/);
  }
  const cmd = runCmd('C:\\Accounts\\Test User\\Tools 10%!\\node.exe', false, 'C:\\Accounts\\Test User');
  assert.ok(cmd.includes('setlocal DisableDelayedExpansion\r\n'));
  assert.ok(cmd.includes('set "NODE=%USERPROFILE%\\Tools 10%%!\\node.exe"\r\n'));
  assert.ok(cmd.includes('"%NODE%" "%~dp0app\\core\\bridge.js" %*\r\n'));
});

test('portable imports keep local settings and filter each credential namespace and host key record', () => {
  const dir = mkTmp('v061import');
  const store = new ConfigStore(dir);
  const record = { type: 'ssh-ed25519', key: 'AAAA', fingerprint: 'SHA256:fixture', added: 123 };
  store.upsertHost({ id: 'local', host: 'local.example' }, { password: 'existing fixture' });
  store.setSettings({ files: { editor: 'local text editor' }, terminal: { logDir: dir } });
  const knownHosts = {
    ['__proto__']: record, constructor: record, prototype: record, toString: record,
    malformed: { ...record, key: 3 }, 'no-fingerprint': { type: record.type, key: record.key },
    'bad-added': { ...record, added: [] },
  };
  const passphrase = 'portable fixture';
  const result = portable.applyImport(store, {
    hosts: [{ id: 'host', host: 'host.example' }, { id: 'local', host: 'other.example' }],
    tunnels: [{ id: 'tunnel', hostId: 'host', type: 'dynamic', bindPort: 1080 }],
    remotes: [{ id: 'remote', hostId: 'host' }],
    settings: { files: { editor: 'foreign text editor', verify: true }, terminal: { logDir: path.join(dir, 'foreign'), fontSize: 17 } },
    knownHosts,
    secrets: portable.encryptSecrets({
      'h:host:password': 'fixture password', 'h:host:passphrase': 'fixture phrase', 'h:host:su:user_1': 'fixture switch user',
      't:tunnel:proxyPass': 'fixture proxy', 'h:local:password': 'foreign fixture',
      'h:tunnel:password': 'cross namespace', 't:host:proxyPass': 'cross namespace',
      'h:remote:password': 'cross namespace', 'r:remote:password': 'other prefix',
      'h:host:su:bad user': 'invalid user', 'h:host:su:extra:part': 'extra field',
      'h:host:su:multi\n': 'invalid user', 'h:host:unknown': 'invalid field',
      't:tunnel:proxyPass:extra': 'extra field', 'h:host:password:extra': 'extra field',
      'h:host:su:number': 42, 'mcp:host:key': 'other prefix', 'lock:host:hash': 'other prefix',
    }, passphrase),
  }, { passphrase });
  assert.equal(result.secrets, 4);
  assert.deepEqual(Object.keys(store.secrets).sort(), ['h:host:passphrase', 'h:host:password', 'h:host:su:user_1', 'h:local:password', 't:tunnel:proxyPass']);
  assert.equal(store.getSecret('h:local:password'), 'existing fixture');
  assert.deepEqual(store.data.knownHosts, { toString: record });
  assert.equal(result.knownHosts, 1);
  assert.equal(store.data.settings.files.editor, 'local text editor');
  assert.equal(store.data.settings.files.verify, true);
  assert.equal(store.data.settings.terminal.logDir, dir);
  assert.equal(store.data.settings.terminal.fontSize, 17);
  assert.equal(portable.preview(store, { knownHosts }).knownHosts.existing, 1);
});

test('portable secret envelope rejects malformed parameters before calling scrypt', () => {
  const secret = { 'h:fixture:password': 'fixture value' };
  const passphrase = 'envelope fixture';
  const envelope = portable.encryptSecrets(secret, passphrase);
  assert.deepEqual(portable.decryptSecrets(envelope, passphrase), secret);
  const scrypt = crypto.scryptSync;
  crypto.scryptSync = () => assert.fail('invalid parameters must not derive a key');
  try {
    const bytes = (n) => Buffer.alloc(n).toString('base64');
    for (const patch of [
      { N: 1000 }, { N: 2049 }, { N: 262144 }, { N: '32768' }, { r: 0 }, { r: 17 }, { r: 1.5 },
      { p: 0 }, { p: 9 }, { p: '2' }, { N: 131072, r: 16 }, { N: 65536, r: 8, p: 8 },
      { salt: bytes(15) }, { salt: bytes(65) }, { iv: bytes(11) }, { iv: bytes(13) },
      { tag: bytes(15) }, { tag: bytes(17) }, { data: '$' }, { salt: null },
    ]) assert.throws(() => portable.decryptSecrets({ ...envelope, ...patch }, passphrase), /密码加密参数/);
  } finally { crypto.scryptSync = scrypt; }
});

test('portable host imports retain manual syncs with automatic jobs disabled', () => {
  const dir = mkTmp('v061syncoff');
  const store = new ConfigStore(dir);
  const pair = (id, auto, extra = {}) => ({ id, local: path.join(dir, id), remote: `/draft/${id}`, auto, ...extra });
  store.upsertHost({ id: 'local', host: 'local.example', syncs: [pair('local01', 'push')] });
  portable.applyImport(store, { hosts: [
    { id: 'local', host: 'local.example', syncs: [pair('skip001', 'pull', { pullMin: 5 })] },
    { id: 'import', host: 'import.example', syncs: [
      pair('push001', 'push'), pair('pull001', 'pull', { pullMin: 5 }),
      pair('manual1', 'push', { direction: 'pull' }),
    ] },
  ] });
  const reopened = new ConfigStore(dir);
  const [local, imported] = reopened.data.hosts;
  assert.equal(local.syncs[0].auto, 'push');
  assert.deepEqual(imported.syncs.map(({ id, local, remote, auto, direction, pullMin }) => [id, local, remote, auto, direction, pullMin]), [
    ['push001', path.join(dir, 'push001'), '/draft/push001', 'off', 'push', undefined],
    ['pull001', path.join(dir, 'pull001'), '/draft/pull001', 'off', 'pull', undefined],
    ['manual1', path.join(dir, 'manual1'), '/draft/manual1', 'off', 'pull', undefined],
  ]);
  const sync = new Sync({});
  const eligible = [];
  sync._startAuto = (id) => eligible.push(id);
  sync.apply(reopened.data.hosts);
  assert.deepEqual(eligible, ['local01']);
});

test('default editor blocks launcher associations before downloading and opens plain text through the mock shell', async () => {
  const dir = mkTmp('v061edit');
  let downloaded = 0;
  const opened = [];
  const remotePaths = [];
  const edits = createEdits({
    app: { getPath: () => dir }, getEditor: () => ' ',
    shell: { openPath: async (file) => { opened.push(file); return ''; } },
    call: async (_target, method, params) => {
      assert.equal(method, 'sftp.getFile');
      downloaded++;
      remotePaths.push(params.path);
      fs.writeFileSync(params.local, 'text fixture');
      return { mtime: 0 };
    },
  });
  const extensions = 'exe bat cmd com msi msp vbs vbe js jse wsf wsh ps1 psm1 hta scr pif lnk reg cpl inf msc jar url scf appref-ms application appx msix app command tool terminal workflow action inetloc webloc scpt applescript dmg pkg sh bash zsh csh ksh desktop py pyw wsc appinstaller msixbundle'.split(' ');
  for (const ext of extensions) await assert.rejects(edits.open('local', 'h', `/draft.${ext.toUpperCase()} .`, {}), /原地快改.*设置 → 文件 → 编辑器/);
  await assert.rejects(edits.open('local', 'h', '/.EXE', {}), /原地快改/);
  await assert.rejects(edits.open('local', 'h', '/.command', {}), /原地快改/);
  assert.equal(downloaded, 0);
  assert.equal(opened.length, 0);
  try {
    const result = await edits.open('local', 'h', '/draft.txt', {});
    const hidden = await edits.open('local', 'h', '/.draft', {});
    const unknown = await edits.open('local', 'h', '/docs/draft.custom', {});
    assert.equal(path.basename(result.local), 'draft.txt');
    assert.equal(path.basename(hidden.local), 'remote-file.txt');
    assert.equal(path.basename(unknown.local), 'remote-file.txt');
    assert.equal(downloaded, 3);
    assert.deepEqual(opened, [result.local, hidden.local, unknown.local]);
    assert.deepEqual(remotePaths, ['/draft.txt', '/.draft', '/docs/draft.custom']);
    assert.equal(edits.list().find((entry) => entry.id === unknown.id).remote, '/docs/draft.custom');
  } finally { edits.closeAll(); }
});

test('Node runtime IPC validates the whole layout before network, filesystem or picker use', async () => {
  const handlers = new Map();
  const calls = [];
  const dir = mkTmp('v061runtime');
  registerIpc({
    app: { getPath: () => dir }, ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    net: { fetch: async (url, options) => { calls.push({ url, options }); throw new Error('test mirror offline'); } },
    dialog: { showOpenDialog: async () => { calls.push('picker'); return { canceled: true }; } },
    senderWin: () => null,
  });
  const target = noderuntime.targetFor({ os: 'Linux', arch: 'amd64', libc: { kind: 'glibc', version: '2.17' } });
  for (const patch of [
    { key: '../cache' }, { key: 'linux-x64/private' }, { indexKey: 'linux-x64\\draft' }, { member: 'alternate/node' },
    { ext: '..' }, { ext: 'zip' }, { exe: 'other-node' }, { line: 999 }, { base: 'https://outside.invalid/releases' },
  ]) {
    for (const action of ['info', 'latest', 'prepare', 'import']) {
      await assert.rejects(async () => handlers.get(`rt:${action}`)(null, { ...target, ...patch }), /安装目标无效/);
    }
  }
  assert.deepEqual(calls, []);
  assert.equal(handlers.get('rt:info')(null, { error: 'unsupported platform' }).cached, null);
  assert.equal(await handlers.get('rt:import')(null, target), null);
  const result = await handlers.get('rt:latest')(null, target, 'npmmirror');
  assert.equal(result.base, noderuntime.MIRRORS.npmmirror.base);
  assert.deepEqual(calls, ['picker', { url: `${result.base}/index.json`, options: { cache: 'no-store', redirect: 'error' } }]);
  const musl = noderuntime.targetFor({ os: 'Linux', arch: 'arm64', libc: { kind: 'musl' } });
  assert.equal(handlers.get('rt:info')(null, musl).base, noderuntime.UNOFFICIAL);
});

test('listener parsing keeps scoped IPv6 and identifies scoped loopback', () => {
  const addr = (items) => items.map(({ addr, localOnly }) => [addr, localOnly]);
  assert.deepEqual(addr(parseLinuxPorts('LISTEN 0 128 [::1%lo]:9090 [::]:*\nLISTEN 0 128 [fe80::1%eth0]:8080 [::]:*')), [['::1%lo', true], ['fe80::1%eth0', false]]);
  assert.deepEqual(addr(parseMacPorts('node 123 user 1u IPv6 0x123 0t0 TCP [fe80::1%en0]:8080 (LISTEN)')), [['fe80::1%en0', false]]);
  assert.deepEqual(addr(parseWindowsPorts(JSON.stringify([{ addr: '::1%14', port: 8080 }, { addr: 'invalid%14', port: 8081 }]))), [['::1%14', true]]);
});

test('PDF preview installs a navigation guard before loading the file', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  const preview = main.slice(main.indexOf('function openPdf('), main.indexOf('// Events go to every window'));
  assert.match(preview, /webContents\.on\('will-navigate', \(e\) => e\.preventDefault\(\)\);\s+w\.loadFile\(file\)/);
});

test('IPC fallback uses a private owned directory and rejects unsafe permissions', () => {
  if (process.platform === 'win32') return;
  const profile = path.join(mkTmp('v061fallback'), 'profile'.repeat(20));
  const { sock } = corePaths(profile);
  const dir = path.dirname(sock);
  try {
    assert.ok(Buffer.byteLength(sock) < 100);
    assert.equal(path.basename(sock), 'core.sock');
    assert.match(path.basename(dir), new RegExp(`^ssh-deck-${process.getuid()}-[a-f0-9]{12}$`));
    const info = fs.lstatSync(dir);
    assert.ok(info.isDirectory() && info.uid === process.getuid());
    assert.equal(info.mode & 0o777, 0o700);
    assert.equal(corePaths(profile).sock, sock);
    fs.chmodSync(dir, 0o755);
    assert.throws(() => corePaths(profile), /目录.*权限不安全/);
  } finally { fs.rmdirSync(dir); }
});

test('Windows pipe generation has an independent 16-byte suffix', () => {
  const pipePrefix = '\\\\.\\pipe\\ssh-deck-fixture-test-';
  const one = newSocketPath({ pipePrefix });
  const two = newSocketPath({ pipePrefix });
  assert.ok(one.startsWith(pipePrefix));
  assert.match(one.slice(pipePrefix.length), /^[0-9a-f]{32}$/);
  assert.notEqual(one, two);
});

test('historical Windows pipes are checked only for legacy metadata and receive no messages', async () => {
  const profile = 'C:\\Fixture User\\Soleil';
  const remoteRoot = 'C:\\Fixture User\\.ssh-deck';
  const host = historicalCoreAddress(profile, { platform: 'win32', username: 'Fixture User' });
  const relay = historicalCoreAddress(path.win32.join(remoteRoot, 'data'), { remote: true, platform: 'win32' });
  const hash = (value, length) => crypto.createHash('sha1').update(value).digest('hex').slice(0, length);
  assert.equal(host.sock, `\\\\.\\pipe\\ssh-deck-Fixture_User-${hash(profile, 8)}`);
  assert.equal(relay.sock, `\\\\.\\pipe\\ssh-deck-remote-${hash(remoteRoot.toLowerCase(), 12)}`);
  const calls = [];
  let closed = 0;
  function mockPipe(event, error) {
    return (address) => {
      calls.push(address);
      const socket = new EventEmitter();
      socket.write = () => assert.fail('legacy pipe probe sends no authentication');
      socket.destroy = () => { closed++; };
      process.nextTick(() => socket.emit(event, error));
      return socket;
    };
  }
  await requireLegacyCoreStopped(savedLegacySocket({ history: host }, null), mockPipe('connect'));
  await requireLegacyCoreStopped(savedLegacySocket({ history: host }, { sock: host.sock, proof: true }), mockPipe('connect'));
  await requireLegacyCoreStopped(savedLegacySocket({ history: host }, { sock: 'different' }), mockPipe('connect'));
  assert.deepEqual(calls, []);
  await assert.rejects(requireLegacyCoreStopped(savedLegacySocket({ history: host }, { sock: host.sock }), mockPipe('connect')), /用旧版 SSH Deck 退出后台/);
  await assert.rejects(requireLegacyCoreStopped(savedLegacySocket({ history: relay }, {}), mockPipe('error', { code: 'EACCES' })), /用旧版启动器停止远程后台/);
  await requireLegacyCoreStopped(savedLegacySocket({ history: relay }, {}), mockPipe('error', { code: 'ENOENT' }));
  assert.deepEqual(calls, [host.sock, relay.sock, relay.sock]);
  assert.equal(closed, 3);
});

test('Windows metadata protects the empty directory before creating and publishing a credential file', () => {
  const dir = mkTmp('v061metadata');
  const file = path.join(dir, 'core.json');
  const calls = [];
  let protectedParent;
  const info = { token: '0'.repeat(48), proof: true };
  function fixtureRun(exe, args, opts) {
    const command = path.win32.basename(exe);
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.stdio[0], 'ignore');
    if (command === 'whoami.exe') {
      calls.push(args);
      return '"test\\fixture","S-1-5-21-100"\r\n';
    }
    assert.equal(command, 'icacls.exe');
    if (fs.lstatSync(args[0]).isDirectory()) {
      assert.deepEqual(fs.readdirSync(args[0]), []);
      if (args[1] === '/inheritance:r') protectedParent = args[0];
    } else {
      assert.equal(path.dirname(args[0]), protectedParent);
      assert.equal(fs.statSync(args[0]).size, 0);
    }
    calls.push(args.slice(1));
    return '';
  }
  writeCoreInfo(file, info, { protect: (tmp) => restrictWindowsCoreInfo(tmp, fixtureRun) });
  assert.deepEqual(calls, [
    ['/user', '/fo', 'csv', '/nh'],
    ['/grant:r', '*S-1-5-21-100:(OI)(CI)F', '/q'],
    ['/inheritance:r', '/q'],
    ['/user', '/fo', 'csv', '/nh'],
    ['/grant:r', '*S-1-5-21-100:F', '/q'],
    ['/inheritance:r', '/q'],
  ]);
  assert.deepEqual(readCoreInfo(file), info);
  assert.throws(() => writeCoreInfo(file, { token: '1'.repeat(48), proof: true }, {
    protect: (tmp) => restrictWindowsCoreInfo(tmp, () => {
      assert.deepEqual(fs.readdirSync(tmp), []);
      throw new Error('fixture ACL failure');
    }),
  }), /权限/);
  assert.deepEqual(readCoreInfo(file), info);
  assert.deepEqual(fs.readdirSync(dir), ['core.json']);
});

test('desktop startup and reconnect authenticate the same child and keep metadata private', async () => {
  const userData = mkTmp('v061core');
  const first = new CoreLink({ userData, version: 'fixture' });
  const second = new CoreLink({ userData, version: 'fixture' });
  try {
    const hello = await first.ensure();
    const { info } = first.paths;
    const saved = readCoreInfo(info);
    assert.equal(saved.pid, hello.pid);
    assert.equal(saved.proof, true);
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(saved.sock).mode & 0o777, 0o600);
      assert.equal(fs.lstatSync(info).mode & 0o777, 0o600);
    }
    first.disconnect();
    assert.equal((await second.ensure()).pid, hello.pid);
  } finally {
    await second.shutdownCore();
    await first.shutdownCore();
  }
});

test('desktop replaces an authenticated legacy POSIX core at its previous fallback path', async () => {
  if (process.platform === 'win32') return;
  const userData = path.join(mkTmp('v061legacy'), 'profile'.repeat(20));
  fs.mkdirSync(userData, { mode: 0o700 });
  const link = new CoreLink({ userData, version: 'fixture' });
  const { sock, history: { sock: legacySock }, info } = link.paths;
  const methods = [];
  const token = '0'.repeat(48);
  let connection;
  const previous = net.createServer((s) => {
    connection = s;
    s.setEncoding('utf8');
    let pending = '';
    s.on('data', (chunk) => {
      pending += chunk;
      if (!pending.endsWith('\n')) return;
      const msg = JSON.parse(pending);
      pending = '';
      methods.push(msg.method);
      if (msg.method === 'hello') {
        assert.equal(msg.params?.token, token);
        s.write(JSON.stringify({ id: msg.id, result: { build: 'legacy build' } }) + '\n');
      }
      if (msg.method === 'core.shutdown') {
        s.end(JSON.stringify({ id: msg.id, result: true }) + '\n');
        previous.close();
      }
    });
  });
  const ready = once(previous, 'listening');
  previous.listen(legacySock);
  await ready;
  fs.chmodSync(legacySock, 0o600);
  writeCoreInfo(info, { token, pid: 1, build: 'legacy build', sock: legacySock });
  try {
    const hello = await link.ensure();
    assert.equal(hello.build, link.build);
    assert.equal(readCoreInfo(info).sock, sock);
    assert.deepEqual(methods, ['hello', 'core.shutdown']);
  } finally {
    connection?.destroy();
    if (previous.listening) await new Promise((r) => previous.close(r));
    await link.shutdownCore();
    // The new core asynchronously closes the connection and unlinks its own socket.
    for (let i = 0; i < 50 && fs.existsSync(sock); i++) await new Promise((r) => setTimeout(r, 20));
    fs.rmdirSync(path.dirname(sock));
  }
});

test('desktop spawn fails on an occupied address before writing metadata or any auth request', async () => {
  if (process.platform === 'win32') return;
  const userData = mkTmp('v061occupied');
  const link = new CoreLink({ userData, version: 'fixture' });
  const sockets = new Set();
  let bytesReceived = 0;
  const occupant = net.createServer((s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('data', (data) => { bytesReceived += data.length; });
  });
  const ready = once(occupant, 'listening');
  occupant.listen(link.paths.sock);
  await ready;
  fs.chmodSync(link.paths.sock, 0o600);
  try {
    assert.ok(socketIdentity(link.paths.sock));
    await assert.rejects(link.ensure(), /未能监听 IPC 地址/);
    assert.equal(bytesReceived, 0);
    assert.equal(readCoreInfo(link.paths.info), null);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((r) => occupant.close(r));
  }
});

function stageBridge(dir) {
  const app = path.join(dir, 'app');
  const data = path.join(dir, 'data');
  const repo = path.join(__dirname, '..');
  fs.mkdirSync(app, { recursive: true, mode: 0o700 });
  fs.mkdirSync(data, { mode: 0o700 });
  fs.cpSync(path.join(repo, 'src', 'core'), path.join(app, 'core'), { recursive: true });
  fs.cpSync(path.join(repo, 'src', 'shared'), path.join(app, 'shared'), { recursive: true });
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(app, 'node_modules'));
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ build: 'bridge fixture' }));
  const bridge = (mode) => promisify(execFile)(process.execPath, [path.join(app, 'core', 'bridge.js'), mode], { timeout: 18000 });
  return { bridge, paths: corePaths(data, { remote: true }), data };
}

test('IPC metadata can disappear between verification and opening', (t) => {
  const file = path.join(mkTmp('v061metadata'), 'core.json.next');
  writeCoreInfo(file, { token: '0'.repeat(48) });
  const open = fs.openSync;
  let code = 'ENOENT';
  t.mock.method(fs, 'openSync', (candidate, ...args) => {
    if (candidate === file) throw Object.assign(new Error('fixture open failed'), { code });
    return open(candidate, ...args);
  });
  assert.equal(readCoreInfo(file), null);
  code = 'EACCES';
  assert.throws(() => readCoreInfo(file), { code });
});

test('concurrent headless starts converge on one private configuration after legacy metadata', { timeout: 20000 }, async () => {
  if (process.platform === 'win32') return;
  const { bridge, paths: { info } } = stageBridge(mkTmp('v061bridge'));
  async function concurrentStarts() {
    const starts = await Promise.all([bridge('start'), bridge('start'), bridge('start')]);
    assert.deepEqual(starts.map(({ stdout }) => stdout.trim()), ['started', 'started', 'started']);
    const [a, b] = await Promise.all([bridge('status'), bridge('status')]);
    const [one, two] = [JSON.parse(a.stdout), JSON.parse(b.stdout)];
    assert.equal(one.running, true);
    assert.equal(two.pid, one.pid);
    assert.equal(readCoreInfo(info).proof, true);
  }
  try {
    await concurrentStarts();
    assert.equal((await bridge('stop')).stdout.trim(), 'stopped');
    const token = '0'.repeat(48);
    writeCoreInfo(info, { token });
    await concurrentStarts();
    assert.notEqual(readCoreInfo(info).token, token);
    assert.equal(fs.existsSync(`${info}.next`), false);
  } finally { await bridge('stop'); }
});

test('headless migration waits for the protected historical endpoint at 100 and 101 bytes', { timeout: 20000 }, async () => {
  if (process.platform === 'win32') return;
  for (const length of [100, 101]) {
    // The launched bridge resolves its source path before deriving its socket address.
    const parent = fs.realpathSync(mkTmp('v061r'));
    const segment = 'x'.repeat(length - Buffer.byteLength(path.join(parent, 'data', 'core.sock')) - 1);
    const { bridge, paths, data } = stageBridge(path.join(parent, segment));
    assert.equal(Buffer.byteLength(path.join(data, 'core.sock')), length);
    const historicalSocket = length === 100 ? path.join(data, 'core.sock')
      : path.join(fs.existsSync('/tmp') ? '/tmp' : path.dirname(parent), `ssh-deck-${crypto.createHash('sha1').update(path.dirname(data)).digest('hex').slice(0, 10)}.sock`);
    assert.notEqual(paths.sock, historicalSocket);
    const token = '0'.repeat(48);
    writeCoreInfo(paths.info, { token });
    let bytes = 0;
    const occupant = net.createServer((socket) => { socket.on('data', (chunk) => { bytes += chunk.length; }); });
    const ready = once(occupant, 'listening');
    occupant.listen(historicalSocket);
    await ready;
    fs.chmodSync(historicalSocket, 0o600);
    try {
      await assert.rejects(bridge('start'), /旧版启动器停止远程后台/);
      await assert.rejects(bridge('serve'), /旧版启动器停止远程后台/);
      assert.equal(bytes, 0);
      assert.deepEqual(readCoreInfo(paths.info), { token });
      assert.equal(fs.existsSync(paths.sock), false);
    } finally { await new Promise((resolve) => occupant.close(resolve)); }
    try {
      assert.equal((await bridge('start')).stdout.trim(), 'started');
      assert.equal(readCoreInfo(paths.info).sock, paths.sock);
    } finally {
      await bridge('stop');
      fs.rmdirSync(path.dirname(paths.sock));
    }
  }
});
