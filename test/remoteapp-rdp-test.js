// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { Engine } = require('../src/core/engine');
const { probeResult, readRdpJson } = require('../src/core/remoteapp');
const { buildRdp, discoverClients, clientCommand, startClient, TempRdpFiles, createRdpLauncher } = require('../src/main/rdp-launch');
const { commandArgs, normalizeClientId } = require('../src/main/rdp-handlers');
const { mkTmp } = require('./tmp');
const { startFakeSshd } = require('./fake-sshd');
const { rdpFixture, CALC, NOTEPAD, PAINT } = require('./remoteapp-fixture');

const LOCAL = '127.0.0.1';
const TARGET = { address: LOCAL, port: 3389 };
const DESKTOP = { readyForDesktop: true, readyForRemoteApp: true, rdpPort: 3390, allowListMode: 'allowlist' };
const asText = (bytes) => bytes.toString('utf8');

test('.rdp RemoteApp uses a BOM, CRLF, safe defaults and the exact allowlist program', () => {
  const bytes = buildRdp({ ...TARGET, username: 'LAB\\tester', mode: 'app', appName: '记事本', program: '||notepad',
    cmdline: '"Notes.txt"', workingDir: 'C:\\Users\\tester', password: 'fixture-password' });
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.deepEqual(asText(bytes).slice(1).split('\r\n'), [
    'full address:s:127.0.0.1:3389', 'username:s:LAB\\tester', 'prompt for credentials:i:1',
    'authentication level:i:2', 'redirectclipboard:i:1', 'drivestoredirect:s:', 'use multimon:i:1', 'span monitors:i:0',
    'desktopscalefactor:i:100', 'audiomode:i:0', 'remoteapplicationmode:i:1', 'remoteapplicationname:s:记事本',
    'remoteapplicationprogram:s:||notepad', 'remoteapplicationcmdline:s:"Notes.txt"', 'disableremoteappcapscheck:i:1',
    'alternate shell:s:rdpinit.exe', 'shell working directory:s:C:\\Users\\tester', '',
  ]);
  assert.doesNotMatch(asText(bytes), /password/i);
});

test('.rdp supports direct paths and IPv6, desktop, scaling, and redirected-device options', () => {
  const app = asText(buildRdp({ address: '2001:db8::a', port: 6200, mode: 'app', appName: '画图',
    program: PAINT.path, scale: 175, multimon: false, clipboard: false }));
  assert.ok(app.includes('full address:s:[2001:db8::a]:6200\r\n'));
  assert.ok(app.includes('remoteapplicationprogram:s:' + PAINT.path + '\r\n'));
  assert.match(app, /desktopscalefactor:i:175/);
  assert.match(app, /use multimon:i:0/);
  assert.match(app, /redirectclipboard:i:0/);
  const desktop = asText(buildRdp({ address: '[::1]', port: 1, mode: 'desktop', scale: 125, program: PAINT.path }));
  assert.match(desktop, /full address:s:\[::1\]:1/);
  assert.match(desktop, /remoteapplicationmode:i:0\r\nsmart sizing:i:1\r\n$/);
  assert.doesNotMatch(desktop, /username|remoteapplicationprogram|alternate shell/);
});

test('.rdp rejects control characters in every string field, invalid addresses, ports, paths and scales', () => {
  for (const key of ['address', 'username', 'appName', 'program', 'cmdline', 'workingDir']) {
    for (const code of [...Array.from({ length: 32 }, (_, n) => n), 127, 0x2028, 0x2029]) {
      assert.throws(() => buildRdp({ ...TARGET, [key]: 'fixture' + String.fromCharCode(code) }));
    }
  }
  for (const port of [0, -1, 1.2, 65536, '3389']) assert.throws(() => buildRdp({ ...TARGET, port }));
  for (const address of ['example.test/path', 'example.test:3389', 'host name', '[localhost]']) {
    assert.throws(() => buildRdp({ ...TARGET, address }));
  }
  for (const program of ['||..', '||with space', 'file.exe', 'C:\\..\\file.exe', 'C:\\file.exe:alt', 'C:\\NUL.exe', 'C:\\file.cmd']) {
    assert.throws(() => buildRdp({ ...TARGET, mode: 'app', appName: 'Test', program }));
  }
  assert.throws(() => buildRdp({ ...TARGET, scale: 110 }));
  assert.throws(() => buildRdp({ ...TARGET, clipboard: 'false' }));
});

const WIN_HANDLERS = [
  { id: 'progid:RDP.File', name: '远程桌面连接', command: '"C:\\WINDOWS\\system32\\mstsc.exe" "%1"', isDefault: false },
  { id: 'progid:Other.Rdp', name: 'Other RDP', command: '"C:\\Program Files\\Other\\other.exe" /open "%1" %*', isDefault: true },
  { id: 'app:plain.exe', name: '', command: 'C:\\Tools\\plain.exe -x', isDefault: false },
  { id: 'app:broken.exe', name: 'Broken', command: 'relative.exe "%1"', isDefault: false },
  { id: 'bad id', name: 'Bad', command: 'C:\\bad.exe', isDefault: false },
];
const winClients = () => ({ platform: 'win32', hasHandler: true, clients: [{
  id: 'progid:RDP.File', name: '远程桌面连接', available: true, command: '"C:\\Windows\\System32\\mstsc.exe" "%1"', isDefault: true,
}] });

test('clients come from the system .rdp association, any program, the default marked', async () => {
  const rdpPath = 'C:\\Temp Files\\test connection.rdp';
  let ran;
  const windows = await discoverClients({ platform: 'win32', systemRoot: 'D:\\Windows', run: async (file, argv) => {
    ran = [file, argv];
    return 'banner\r\n@@RDP_HANDLERS@@' + JSON.stringify(WIN_HANDLERS);
  } });
  assert.equal(ran[0], 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(ran[1].at(-2), '-EncodedCommand');
  assert.deepEqual(windows.clients.map((c) => [c.id, c.name, c.available, c.isDefault]), [
    ['progid:RDP.File', '远程桌面连接', true, false], ['progid:Other.Rdp', 'Other RDP', true, true],
    ['app:plain.exe', 'plain', true, false], ['app:broken.exe', 'Broken', false, false],
  ]);
  assert.ok(windows.hasHandler);
  assert.deepEqual(clientCommand(windows, 'auto', rdpPath), {
    file: 'C:\\Program Files\\Other\\other.exe', args: ['/open', rdpPath], detached: true,
  });
  assert.deepEqual(clientCommand(windows, 'progid:RDP.File', rdpPath), {
    file: 'C:\\WINDOWS\\system32\\mstsc.exe', args: [rdpPath], detached: true,
  });
  assert.deepEqual(clientCommand(windows, 'app:plain.exe', rdpPath).args, ['-x', rdpPath]);
  assert.throws(() => clientCommand(windows, 'app:broken.exe', rdpPath), /未找到/);
  assert.throws(() => clientCommand(windows, 'progid:Missing', rdpPath), /未找到/);
  assert.deepEqual(commandArgs('x.exe --file=%L', 'a b.rdp').args, ['--file=a b.rdp']);

  const unreadable = await discoverClients({ platform: 'win32', run: async () => { throw new Error('denied'); } });
  assert.deepEqual([unreadable.clients, unreadable.hasHandler, unreadable.error], [[], false, 'denied']);
  assert.deepEqual(clientCommand(unreadable, 'auto', rdpPath, 'D:\\Windows'),
    { file: 'D:\\Windows\\System32\\mstsc.exe', args: [rdpPath], detached: true });

  const macPath = '/private/tmp/space and quote \'.rdp';
  let probe;
  const mac = await discoverClients({ platform: 'darwin', run: async (file, argv) => {
    assert.equal(file, '/usr/bin/osascript');
    assert.deepEqual(argv.slice(0, 2), ['-l', 'JavaScript']);
    assert.match(fs.readFileSync(argv[2], 'utf8'), /URLsForApplicationsToOpenURL/);
    probe = argv[3];
    assert.equal(path.extname(probe), '.rdp');
    return JSON.stringify([
      { path: '/Applications/Windows App.app', bundleId: 'com.microsoft.rdc.macos', name: 'Windows App', isDefault: true },
      { path: '/Users/me/Apps/LeoRDP.app', bundleId: 'local.leordp.LeoRDP', name: 'LeoRDP', isDefault: false },
      { path: '/Volumes/X/Plain.app', bundleId: '', name: 'Plain', isDefault: false },
      { path: 'relative.app', bundleId: 'x.y', name: 'Relative' },
    ]);
  } });
  assert.equal(fs.existsSync(probe), false);
  assert.deepEqual(mac.clients.map((c) => [c.id, c.name, c.isDefault]), [
    ['mac:com.microsoft.rdc.macos', 'Windows App', true], ['mac:local.leordp.LeoRDP', 'LeoRDP', false],
    ['path:/Volumes/X/Plain.app', 'Plain', false],
  ]);
  assert.deepEqual(clientCommand(mac, 'auto', macPath), { file: '/usr/bin/open', args: [macPath], detached: false });
  assert.deepEqual(clientCommand(mac, 'mac:local.leordp.LeoRDP', macPath).args, ['-a', '/Users/me/Apps/LeoRDP.app', macPath]);
  assert.deepEqual(clientCommand(mac, 'windows-app', macPath).args, ['-a', '/Applications/Windows App.app', macPath]);
  assert.throws(() => clientCommand(mac, 'mac:com.example.gone', macPath), /未找到/);
  const none = await discoverClients({ platform: 'darwin', run: async () => '[]' });
  assert.equal(none.hasHandler, false);
  assert.deepEqual(clientCommand(none, 'auto', macPath).args, [macPath]);

  let unref = false;
  const mstsc = clientCommand(windows, 'progid:RDP.File', rdpPath);
  await startClient(mstsc, (file, argv, opts) => {
    assert.equal(file, mstsc.file);
    assert.deepEqual(argv, [rdpPath]);
    assert.deepEqual(opts, { detached: true, stdio: 'ignore' });
    const child = Object.assign(new EventEmitter(), { unref: () => { unref = true; } });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  assert.ok(unref);
  await startClient(clientCommand(none, 'auto', macPath), () => { assert.fail('used spawn'); }, (file, argv, done) => {
    assert.equal(file, '/usr/bin/open');
    assert.deepEqual(argv, [macPath]);
    done(null);
  });
});

test('saved client choices keep working: old names map to the system ids, unknown ones are refused', () => {
  assert.equal(normalizeClientId(undefined), 'auto');
  assert.equal(normalizeClientId('ms-rdp'), 'mac:com.microsoft.rdc.macos');
  assert.equal(normalizeClientId('windows-app-beta'), 'mac:com.microsoft.rdc.osx.beta');
  for (const legacy of ['mstsc', 'system-default', 'royal-tsx', 'jump-desktop']) assert.equal(normalizeClientId(legacy), 'auto');
  assert.equal(normalizeClientId('progid:RDP.File'), 'progid:RDP.File');
  for (const bad of ['', 'mac:', 'other:x', 'mac:a\nb', 'mac:\u007f', 7, 'x'.repeat(2000)]) {
    assert.throws(() => normalizeClientId(bad), /RDP 客户端无效/);
  }
});

test('probe parser ignores banners and handles missing ports, Home editions, Linux and macOS', () => {
  const parsed = readRdpJson('Welcome\n@@RDP_JSON_START@@{"os":"windows","editionId":"Professional","rdpEnabled":true,' +
    '"serviceStatus":"Running","rdpPort":4000,"registeredCount":1}@@RDP_JSON_END@@\nEnd');
  assert.deepEqual([probeResult(parsed).readyForRemoteApp, probeResult(parsed).rdpPort], [true, 4000]);
  assert.ok(probeResult({ ...parsed, rdpEnabled: false }).issues.includes('远程桌面当前未开启'));
  assert.equal(probeResult({ ...parsed, registeredCount: 0 }).readyForRemoteApp, false);
  assert.equal(probeResult({ ...parsed, rdpPort: 0 }).rdpPort, 3389);
  for (const editionId of ['Core', 'CoreN', 'CoreSingleLanguage', 'CoreCountrySpecific']) {
    const home = probeResult({ ...parsed, editionId });
    assert.deepEqual([home.isHome, home.desktopSupported, home.readyForRemoteApp], [true, false, false]);
  }
  const linux = probeResult({ os: 'linux', xrdpRunning: true, rdpPort: 3390 });
  assert.deepEqual([linux.readyForDesktop, linux.remoteAppSupported, linux.rdpPort], [true, false, 3390]);
  assert.equal(probeResult({ os: 'linux', xrdpInstalled: true }).readyForDesktop, false);
  assert.equal(probeResult({ os: 'macos' }).desktopSupported, false);
  assert.throws(() => readRdpJson('@@RDP_JSON_START@@not JSON@@RDP_JSON_END@@'), /有效/);
});

async function fakeCore(t, fixtures) {
  const dir = mkTmp('rdp-core');
  const core = new Engine({ cfgDir: dir, logDir: dir, build: 'rdp-fixture', version: '0.7.0' });
  t.after(() => core.shutdown());
  const knownHosts = {};
  const hosts = [];
  const servers = {};
  for (const [id, opts] of Object.entries(fixtures)) {
    const ssh = await startFakeSshd({ tmpDir: dir, fixture: opts.fixture });
    t.after(() => ssh.close());
    servers[id] = ssh;
    knownHosts[`${LOCAL}:${ssh.port}`] = ssh.hostKey;
    hosts.push({ id, name: id, host: LOCAL, port: ssh.port, username: 'tester', password: 'secret',
      auth: 'password', jumpHostId: opts.jumpHostId });
  }
  const config = { knownHosts, hosts };
  core.setConfig(config, { startTunnels: false });
  const peer = {
    role: 'gui', closed: false, checks: 0, sessionActive: true,
    notify() {},
    async call(method, params) {
      assert.equal(method, 'gui.rdpCheck');
      assert.equal(params.sessionEpoch, 1);
      peer.checks++;
      return typeof peer.sessionActive === 'function' ? peer.sessionActive() : peer.sessionActive;
    },
  };
  core.addClient(peer);
  return { core, config, peer, servers, call: (method, params = {}) => core.handle('rdp.' + method, { sessionEpoch: 1, ...params }, peer) };
}

test('fake sshd RPC probes, configures, scans, registers and revokes apps on the same host', { timeout: 15000 }, async (t) => {
  const fixture = rdpFixture({ isAdmin: false, rdpEnabled: false, serviceStatus: 'Stopped', rdpPort: 3391 },
    { installed: [NOTEPAD, { ...NOTEPAD, path: NOTEPAD.path.toUpperCase() }, PAINT] });
  const { call, core } = await fakeCore(t, { pro: fixture });
  const hostId = 'pro';
  assert.ok((await core.handle('core.info', {}, null)).features.includes('rdp.remoteapp'));
  const initial = await call('probe', { hostId });
  assert.equal(initial.readyForDesktop, false);
  assert.equal(initial.rdpPort, 3391);
  assert.equal(initial.isAdmin, false);
  const result = await call('configure', { hostId, enableRdp: true, allowListMode: 'allowlist' });
  assert.equal(result.code, 'NEED_ADMIN');
  assert.match(result.manualScript, /IsInRole.*Administrator/);
  assert.match(result.manualScript, /fDenyTSConnections' -Value 0/);
  assert.match(result.manualScript, /fDisabledAllowList' -Value 0/);
  assert.doesNotMatch(result.manualScript, /Enable-NetFirewallRule|netsh|Start-Process/);
  assert.equal(fixture.operations.some((entry) => entry.method === 'configure'), false);
  assert.deepEqual(await call('registerApp', { hostId, ...CALC, alias: 'calc' }), { code: 'NEED_ADMIN' });
  fixture.status.isAdmin = true;
  const preview = await call('configure', { hostId, enableRdp: true, allowListMode: 'allowlist', previewOnly: true });
  assert.equal(preview.code, 'PREVIEW');
  assert.equal(fixture.status.rdpEnabled, false);
  const ready = await call('configure', { hostId, enableRdp: true, allowListMode: 'allowlist' });
  assert.equal(ready.readyForRemoteApp, true);
  assert.equal(ready.serviceStatus, 'Running');
  assert.equal((await call('configure', { hostId, allowListMode: 'disabled' })).allowListMode, 'disabled');

  const found = await call('apps', { hostId });
  assert.deepEqual(found.installed.map((app) => app.name), [NOTEPAD.name, PAINT.name]);
  assert.equal(found.installed[0].alias, 'notepad');
  assert.equal(found.running[0].pid, 202);
  assert.equal(found.running[0].alias, 'notepad');
  assert.equal(found.registered.length, 1);
  const app = { ...PAINT, name: "测试 '画图'", args: '"C:\\Documents\\User\'s file.png"', alias: 'paint.1' };
  assert.deepEqual(await call('registerApp', { hostId, ...app }), { ok: true, alias: 'paint.1' });
  const register = fixture.operations.find((item) => item.method === 'registerApp').script;
  assert.match(register, /CommandLineSetting' -Value 2/);
  assert.match(register, /Name' -Value '测试 ''画图'''/);
  assert.match(register, /ShowInTSWA' -Value 1/);
  assert.equal((await call('apps', { hostId })).registered.find((item) => item.alias === 'paint.1').args, app.args);
  await assert.rejects(call('registerApp', { hostId, ...app, path: CALC.path }), /别名已存在/);
  assert.deepEqual(await call('unregisterApp', { hostId, alias: 'paint.1' }), { ok: true, alias: 'paint.1' });
  assert.deepEqual((await call('apps', { hostId })).registered.map((item) => item.alias), ['notepad']);
  assert.equal((await call('configure', { hostId, allowListMode: 'allowlist', enableRdp: false })).readyForDesktop, false);

  const before = fixture.operations.length;
  await assert.rejects(call('registerApp', { hostId, ...CALC, alias: '../folder' }), /别名/);
  await assert.rejects(call('unregisterApp', { hostId, alias: '..' }), /别名/);
  await assert.rejects(call('registerApp', { hostId, alias: 'calc', ...CALC, path: 'C:\\a\\..\\calc.exe' }), /路径/);
  await assert.rejects(call('registerApp', { hostId, alias: 'calc', ...CALC, args: 'a'.repeat(1025) }), /参数/);
  assert.equal(fixture.operations.length, before);
});

test('fake sshd RPC blocks unsupported hosts and stale desktop sessions before remote writes', { timeout: 12000 }, async (t) => {
  const home = rdpFixture({ caption: 'Windows 11 Home', editionId: 'Core' });
  const linux = rdpFixture({ os: 'linux', xrdpInstalled: true, xrdpRunning: true, rdpPort: 3390 });
  const mac = rdpFixture({ os: 'macos' });
  const pro = rdpFixture({ rdpEnabled: false, policyManaged: true });
  const { call, peer, core } = await fakeCore(t, { home, linux, mac, pro });
  assert.equal((await call('probe', { hostId: 'home' })).isHome, true);
  await assert.rejects(call('configure', { hostId: 'home', enableRdp: true }), /Windows Home/);
  assert.equal((await call('probe', { hostId: 'linux' })).readyForDesktop, true);
  assert.equal((await call('probe', { hostId: 'mac' })).desktopSupported, false);
  assert.ok(home.operations.every((entry) => entry.method === 'probe'));
  await assert.rejects(call('configure', { hostId: 'pro', enableRdp: true }), /组策略/);

  const before = peer.checks;
  peer.sessionActive = () => peer.checks <= before + 1;
  await assert.rejects(call('configure', { hostId: 'pro', allowListMode: 'disabled' }), /会话/);
  assert.ok(pro.operations.every((entry) => entry.method === 'probe'));
  await assert.rejects(core.handle('rdp.probe', { hostId: 'home' }, { role: 'client' }), /本机桌面/);
});

async function until(get) {
  for (let i = 0; i < 150; i++) {
    const value = await get();
    if (value) return value;
    await delay(20);
  }
  throw new Error('timed out waiting for RDP fixture');
}

test('RDP bridge is loopback-only, reuses pending/active listeners across jumps, and cleans up', { timeout: 15000 }, async (t) => {
  const echo = net.createServer((socket) => socket.pipe(socket));
  echo.listen(0, LOCAL);
  await once(echo, 'listening');
  t.after(() => echo.close());
  const remotePort = echo.address().port;
  const fixture = rdpFixture();
  const { call, core, peer, servers, config } = await fakeCore(t, {
    first: fixture, second: { ...fixture, jumpHostId: 'first' }, pro: { ...fixture, jumpHostId: 'second' },
  });
  core.rdp.startupMs = 1200;
  core.rdp.idleMs = 130;
  const hostId = 'pro';
  const opts = { hostId, remotePort };
  const [opened, same] = await Promise.all([call('bridgeOpen', opts), call('bridgeOpen', opts)]);
  assert.deepEqual(opened, same);
  assert.equal(opened.localHost, LOCAL);
  assert.equal(core.busy(), true);
  assert.equal(core.rdp.entries.get(hostId).server.address().address, LOCAL);
  assert.deepEqual(core.rdp.entries.get(hostId).conn.plan.path, ['first', 'second', 'pro']);
  await assert.rejects(call('bridgeOpen', { hostId, remotePort: remotePort === 3389 ? 3390 : 3389 }), /旧通道/);
  await assert.rejects(call('bridgeOpen', { hostId, remotePort: 0 }), /端口/);

  const socket = net.connect(opened.localPort, opened.localHost);
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  socket.write('RDP test transport');
  const [received] = await once(socket, 'data');
  assert.equal(String(received), 'RDP test transport');
  assert.equal((await call('bridgeOpen', opts)).activeConnections, 1);
  socket.end();
  await once(socket, 'close');
  await until(async () => !(await call('bridgeList')).length);
  assert.equal(core.busy(), false);

  const manual = await call('bridgeOpen', opts);
  assert.equal(await call('bridgeClose', { hostId }), true);
  assert.equal(await call('bridgeClose', { hostId }), false);
  const refused = net.connect(manual.localPort, LOCAL);
  const [err] = await once(refused, 'error');
  assert.equal(err.code, 'ECONNREFUSED');

  await call('bridgeOpen', opts);
  await until(async () => !(await call('bridgeList')).length);
  await call('bridgeOpen', opts);
  servers.pro.dropAll();
  await until(async () => !(await call('bridgeList')).length);

  await call('bridgeOpen', opts);
  core.setConfig({ ...config, hosts: config.hosts.map((host) => host.id === 'first' ? { ...host, compress: true } : host) });
  assert.deepEqual(await call('bridgeList'), []);
  await call('bridgeOpen', opts);
  core.removeClient(peer);
  assert.equal(core.rdp.busy(), false);
});

test('main launcher builds from saved hosts and current probe, exports privately and retires temporary files', async () => {
  const dir = mkTmp('rdp-main');
  const targetFile = path.join(dir, 'export.rdp');
  const tempRoot = path.join(dir, 'launches');
  const temp = new TempRdpFiles(tempRoot);
  const hosts = [{ id: 'one', host: 'remote.example', username: 'tester', password: 'test-ssh-password' },
    { id: 'two', host: 'other.example', username: 'tester' }];
  const calls = [];
  const opened = [];
  const locked = () => () => {};
  const bridge = { localHost: LOCAL, localPort: 6124 };
  const core = { async call(method, args) { calls.push([method, args]); return method === 'rdp.probe' ? DESKTOP : bridge; } };
  const launcher = createRdpLauncher({
    core, store: { dir, data: { hosts } }, dialog: { showSaveDialog: async () => ({ filePath: targetFile }) },
    activeSession: locked, clients: async () => winClients(), temp, launchClient: async (command) => { opened.push(command); },
  });
  assert.equal(launcher.getPrefs('one').settings.transport, 'ssh');
  const draft = { settings: { scale: 150 }, customApps: [CALC], favorites: ['calc'], password: 'misplaced' };
  launcher.savePrefs('one', draft);
  assert.deepEqual(launcher.getPrefs('one').customApps.map((app) => app.path), [CALC.path]);
  assert.equal(launcher.getPrefs('two').customApps.length, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'rdp-prefs.json'), 'utf8'), /password|misplaced/);
  assert.equal(fs.existsSync(path.join(dir, 'config.json')), false);
  await assert.rejects(launcher.launch({ hostId: 'other' }), /主机不存在/);
  await assert.rejects(launcher.launch({ hostId: 'one', mode: 'app', app: CALC }), /尚未加入/);
  const result = await launcher.launch({ hostId: 'one', address: 'untrusted.example', mode: 'app', app: NOTEPAD });
  assert.deepEqual(result.bridge, bridge);
  assert.deepEqual(calls.at(-1), ['rdp.bridgeOpen', { hostId: 'one', remotePort: 3390 }]);
  const tmp = opened[0].args[0];
  assert.equal(path.dirname(tmp), tempRoot);
  const launchFile = fs.readFileSync(tmp, 'utf8');
  assert.match(launchFile, /full address:s:127\.0\.0\.1:6124/);
  assert.match(launchFile, /remoteapplicationprogram:s:\|\|notepad/);
  assert.doesNotMatch(launchFile, /password|untrusted/);
  const exported = await launcher.exportFile(null, { hostId: 'one', settings: { transport: 'direct' } });
  assert.equal(exported.canceled, false);
  assert.equal(exported.bridge, null);
  assert.match(fs.readFileSync(targetFile, 'utf8'), /full address:s:remote\.example:3390/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(tempRoot).mode & 0o777, 0o700);
    assert.equal(fs.statSync(tmp).mode & 0o777, 0o600);
    assert.equal(fs.statSync(targetFile).mode & 0o777, 0o600);
  }
  launcher.clear();
  assert.equal(fs.existsSync(tempRoot), false);
  const expiring = new TempRdpFiles(tempRoot, 20);
  const due = expiring.write(buildRdp(TARGET));
  await until(() => !fs.existsSync(due));
  expiring.clear();
});

test('main launcher rechecks the active session after probe and before handing off a file', async () => {
  const dir = mkTmp('rdp-lock');
  let active = true;
  const temp = new TempRdpFiles(path.join(dir, 'rdp'));
  const launcher = createRdpLauncher({
    core: { async call(method) { assert.equal(method, 'rdp.probe'); active = false; return DESKTOP; } },
    store: { dir, data: { hosts: [{ id: 'id', host: LOCAL, username: 'tester' }] } },
    dialog: {}, activeSession: () => () => { if (!active) throw new Error('locked'); },
    temp, clients: async () => winClients(), launchClient: async () => { assert.fail('launched after lock'); },
  });
  await assert.rejects(launcher.launch({ hostId: 'id' }), /locked/);
  assert.equal(fs.existsSync(temp.root), false);
});

test('Windows association handles embedded quotes, unavailable defaults and an ENOENT launch race', async () => {
  const file = 'D:\\用户 甲\\远程 会话.rdp';
  const command = '"C:\\程序 目录\\client.exe" --file="%L" /name:"工作 站" %*';
  assert.deepEqual(commandArgs(command, file), { exe: 'C:\\程序 目录\\client.exe', args: ['--file=' + file, '/name:工作 站'] });
  assert.equal(commandArgs('"C:\\broken.exe %1', file).exe, '');
  const list = await discoverClients({ platform: 'win32', run: async () => '@@RDP_HANDLERS@@' + JSON.stringify([
    { id: 'progid:gone', command, available: false, isDefault: true },
    { id: 'app:other.exe', command, isDefault: false },
  ]) });
  assert.match(clientCommand(list, 'auto', file).file, /\\System32\\mstsc.exe$/i);
  assert.throws(() => clientCommand(list, 'progid:gone', file), /未找到/);
  const starts = [];
  const launcher = createRdpLauncher({
    activeSession: () => () => {}, store: { data: { hosts: [{ id: 'h', host: 'fixture.lan' }] } },
    core: { call: async () => ({ readyForDesktop: true, rdpPort: 3389 }) },
    clients: async () => ({ platform: 'win32', clients: [{ command, available: true, isDefault: true }] }),
    temp: { write: () => file, discard: () => assert.fail() },
    launchClient: async (cmd) => {
      starts.push(cmd);
      if (starts.length === 1) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    },
  });
  await launcher.launch({ hostId: 'h', settings: { transport: 'direct' } });
  assert.equal(starts.length, 2);
  assert.match(starts[1].file, /\\System32\\mstsc.exe$/i);
  assert.deepEqual(starts[1].args, [file]);
});
