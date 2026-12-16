'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createDevices, probe } = require('../src/main/devices');
const { cleanDevice, buildDeviceRdp, parseRdp, loopbackFor, magicPacket } = require('../src/shared/rdp-device');
const made = [];
const tempDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); made.push(d); return d; };
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });


function fakeCreds() {
  const store = new Map();
  return { store, write: async (t, u, p) => { store.set(t, { u, p }); }, remove: async (t) => { store.delete(t); }, exists: async (t) => store.has(t) };
}
function fakeSpawn(calls) {
  return (file, args) => {
    const child = new EventEmitter();
    child.pid = 4242; child.kill = () => setImmediate(() => child.emit('exit', 0));
    calls.push({ file, args, text: fs.readFileSync(args[0], 'utf8') });
    setImmediate(() => child.emit('spawn'));
    return child;
  };
}
function setup(platform = 'win32') {
  const dir = tempDir('soleil-dev-');
  const sent = [], calls = [], coreCalls = [];
  const creds = fakeCreds();
  const core = { call: async (m, p) => { coreCalls.push([m, p]); return { localHost: p.bindHost, localPort: 50123 }; } };
  const devices = createDevices({ dir, core, hosts: () => [{ id: 'h1', host: 'jump.example' }], dialog: {}, send: (ch, v) => sent.push([ch, v]),
    platform, spawnClient: fakeSpawn(calls), creds });
  return { dir, sent, calls, coreCalls, creds, devices };
}

test('all Windows shells share the native overlay height and matching theme colors', () => {
  const { AUX, paletteFor } = require('../src/main/aux-windows');
  assert.deepEqual(Object.keys(AUX).sort(), ['files', 'logview', 'monitor', 'settings']);
  for (const dark of [true, false]) {
    const { overlay, background } = paletteFor(dark);
    assert.equal(overlay.height, 44);
    assert.equal(overlay.color, background);
    assert.equal(overlay.symbolColor, dark ? '#c4c4cc' : '#3a3a40');
  }
});

test('cleanDevice fills defaults and rejects bad fields', () => {
  const d = cleanDevice({ name: 'PC', host: 'pc.lan' });
  assert.equal(d.port, 3389);
  assert.equal(d.route.kind, 'direct');
  assert.equal(d.redirect.clipboard, true);
  assert.equal(d.display.mode, 'window');
  assert.throws(() => cleanDevice({ name: '', host: 'x' }), /名称/);
  assert.throws(() => cleanDevice({ name: 'a', host: 'bad host' }), /地址/);
  assert.throws(() => cleanDevice({ name: 'a', host: 'x', port: 70000 }), /端口/);
  assert.throws(() => cleanDevice({ name: 'a', host: 'x', apps: [{ name: 'n', program: 'notepad' }] }), /路径/);
  assert.equal(cleanDevice({ name: 'a', route: { kind: 'ssh', hostId: 'h' } }).host, '127.0.0.1');
});

test('.rdp for a desktop and for a RemoteApp program; reading it back', () => {
  const d = cleanDevice({ name: 'PC', host: 'pc.lan', username: 'CORP\\leo', display: { mode: 'fullscreen', width: 1920, height: 1080, scale: 150 },
    redirect: { drives: true, audio: 'off' }, apps: [{ name: 'Word', program: 'C:\\Office\\winword.exe', args: '/safe' }] });
  const desk = buildDeviceRdp(d, { address: d.host, port: 3390 }).toString('utf8');
  for (const line of ['full address:s:pc.lan:3390', 'username:s:CORP\\leo', 'screen mode id:i:2', 'desktopwidth:i:1920', 'drivestoredirect:s:*', 'audiomode:i:2', 'desktopscalefactor:i:150']) {
    assert.ok(desk.includes(line), line);
  }
  assert.ok(!desk.includes('remoteapplicationmode:i:1'));
  const app = buildDeviceRdp(d, { address: '::1', port: 5000, app: d.apps[0] }).toString('utf8');
  assert.ok(app.includes('full address:s:[::1]:5000'));
  assert.ok(app.includes('remoteapplicationprogram:s:C:\\Office\\winword.exe'));
  assert.ok(app.includes('remoteapplicationcmdline:s:/safe'));
  const back = parseRdp(Buffer.from(desk), 'PC');
  assert.equal(back.host, 'pc.lan'); assert.equal(back.port, 3390); assert.equal(back.display.mode, 'fullscreen');
  assert.equal(back.redirect.audio, 'off'); assert.equal(back.redirect.drives, true);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('full address:s:10.0.0.5\r\nremoteapplicationmode:i:1\r\nremoteapplicationprogram:s:||calc\r\n', 'utf16le')]);
  const p = parseRdp(utf16, 'f');
  assert.equal(p.host, '10.0.0.5'); assert.equal(p.apps[0].program, '||calc');
});

test('loopback addresses are per device and valid; magic packet layout', () => {
  const a = loopbackFor('aaaaaaaaaaaaaaaa'), b = loopbackFor('bbbbbbbbbbbbbbbb');
  assert.notEqual(a, b);
  for (const x of [a, b]) assert.match(x, /^127\.(\d+)\.(\d+)\.(\d+)$/);
  assert.notEqual(a, '127.0.0.1');
  const m = magicPacket('aa:bb:cc:dd:ee:ff');
  assert.equal(m.length, 102);
  assert.equal(m.subarray(6, 12).toString('hex'), 'aabbccddeeff');
});

test('Windows: saved password goes to the credential store only, and follows the address', async () => {
  const { devices, creds, dir } = setup('win32');
  const d = await devices.save({ name: 'PC', host: 'pc.lan', username: 'leo', savePassword: true }, 'p@ss');
  assert.equal(d.hasPassword, true);
  assert.deepEqual(creds.store.get('TERMSRV/pc.lan'), { u: 'leo', p: 'p@ss' });
  assert.ok(!fs.readFileSync(path.join(dir, 'devices.json'), 'utf8').includes('p@ss'));
  await devices.save({ ...d, host: 'pc2.lan' }, 'p2');
  assert.ok(!creds.store.has('TERMSRV/pc.lan'));
  assert.ok(creds.store.has('TERMSRV/pc2.lan'));
  await devices.save({ ...d, host: 'pc2.lan', savePassword: false });
  assert.equal(creds.store.size, 0);
  const tunnelled = await devices.save({ name: 'T', route: { kind: 'ssh', hostId: 'h1' }, savePassword: true }, 'x');
  assert.ok(creds.store.has('TERMSRV/' + loopbackFor(tunnelled.id)));
  await devices.remove(tunnelled.id);
  assert.equal(creds.store.size, 0);
  await assert.rejects(devices.save({ name: 'X', route: { kind: 'ssh', hostId: 'nope' } }), /SSH 主机不存在/);
});

test('connect: mstsc gets a .rdp, the session is tracked and ends with the process', async () => {
  const { devices, calls, coreCalls, sent } = setup('win32');
  const d = await devices.save({ name: 'PC', host: 'pc.lan', apps: [{ name: 'Calc', program: '||calc' }] });
  const r = await devices.connect({ id: d.id, appId: d.apps[0].id });
  assert.equal(r.tracked, true);
  assert.match(calls[0].file, /mstsc\.exe$/i);
  assert.ok(calls[0].text.includes('remoteapplicationprogram:s:||calc'));
  assert.equal(devices.sessions().length, 1);
  assert.equal(devices.sessions()[0].title, 'Calc · PC');
  devices.disconnect(r.sessionId);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(devices.sessions().length, 0);
  assert.ok(!fs.existsSync(calls[0].args[0]), 'temp .rdp removed after exit');
  assert.ok(sent.some(([ch]) => ch === 'dev:sessions'));
  // through an SSH host: a tunnel to the device address, bound to the device's own loopback
  const t = await devices.save({ name: 'T', host: '10.1.2.3', port: 3390, route: { kind: 'ssh', hostId: 'h1' } });
  await devices.connect({ id: t.id });
  assert.deepEqual(coreCalls.at(-1), ['rdp.bridgeOpen', { hostId: 'h1', remotePort: 3390, remoteHost: '10.1.2.3', bindHost: loopbackFor(t.id) }]);
  assert.ok(calls.at(-1).text.includes(`full address:s:${loopbackFor(t.id)}:50123`));
  devices.closeAll();
});

test('a damaged devices.json is reported and never overwritten', async () => {
  const dir = tempDir('soleil-dev-');
  fs.writeFileSync(path.join(dir, 'devices.json'), '{oops');
  const devices = createDevices({ dir, core: {}, hosts: () => [], dialog: {}, send: () => {}, platform: 'darwin' });
  assert.ok(devices.loadError());
  await assert.rejects(devices.save({ name: 'a', host: 'b' }), /已损坏/);
  assert.equal(fs.readFileSync(path.join(dir, 'devices.json'), 'utf8'), '{oops');
});

test('reachability needs an RDP answer, not just an open port', async () => {
  const rdp = net.createServer((s) => s.once('data', () => s.write(Buffer.from('0300000b06d00000123400', 'hex'))));
  const mute = net.createServer(() => {});
  await Promise.all([rdp, mute].map((srv) => new Promise((r) => srv.listen(0, '127.0.0.1', r))));
  assert.ok(await probe('127.0.0.1', rdp.address().port) >= 0);
  assert.equal(await probe('127.0.0.1', mute.address().port, 300), -1);
  rdp.close(); mute.close();
});

test('Windows credentials stay recoverable on delete errors, concurrent saves and target changes', async () => {
  const { devices, creds } = setup('win32');
  const input = { name: '工作台', username: '本地用户', host: 'pc.lan', savePassword: true };
  const first = devices.save(input, 'fixture');
  const other = devices.save({ ...input, host: 'PC.LAN' }, 'fixture');
  const d = await first;
  await assert.rejects(other, /同一地址/);
  const original = creds.remove;
  creds.remove = async () => { throw new Error('denied'); };
  await assert.rejects(devices.remove(d.id), /denied/);
  await assert.rejects(devices.forgetPassword(d.id), /denied/);
  await assert.rejects(devices.save({ ...d, savePassword: false }), /denied/);
  assert.ok(devices.list()[0].hasPassword);
  creds.remove = original;
  const changed = await devices.save({ ...d, username: '另一个用户' });
  assert.equal(changed.hasPassword, false);
  assert.equal(creds.store.size, 0);
  const via = await devices.save({ ...input, route: { kind: 'ssh', hostId: 'h1' } }, 'fixture');
  const another = await devices.save({ ...via, host: 'another.lan' });
  assert.equal(another.savePassword, false);
  assert.equal(creds.store.size, 0);
});

test('uncommitted Windows credential is removed on commit failure and recovered after interruption', async () => {
  const { devices, creds, dir } = setup('win32');
  const commit = devices.store.commit.bind(devices.store);
  devices.store.commit = (records, pending) => {
    if (records.length) throw new Error('disk full');
    commit(records, pending);
  };
  await assert.rejects(devices.save({ name: 'A', host: 'a.lan', savePassword: true }, 'fixture'), /disk full/);
  assert.equal(creds.store.size, 0);
  const target = 'TERMSRV/office.lan';
  commit([], { id: '1234567890abcdef', target });
  await creds.write(target, 'user', 'fixture');
  const reopened = createDevices({ dir, platform: 'win32', core: {}, dialog: {}, hosts: () => [], send() {}, creds });
  await reopened.ready;
  assert.equal(reopened.loadError(), '');
  assert.equal(creds.store.size, 0);
  const disk = fs.readFileSync(path.join(dir, 'devices.json'), 'utf8');
  assert.ok(!disk.includes('fixture') && !disk.includes('pendingCredential'));
});

test('Windows RDP spawn failure, focus, disconnect and exit use only the tracked process', async () => {
  let file, child, failed = true, focused = false;
  const devices = createDevices({
    dir: tempDir('设备 有空格-'), platform: 'win32', core: {}, dialog: {}, hosts: () => [], send() {}, creds: fakeCreds(),
    activate: async (script) => { assert.match(script, /AppActivate\(1337\)/); return focused ? 'True' : 'False'; },
    spawnClient: (exe, args) => {
      assert.match(exe, /\\System32\\mstsc\.exe$/i);
      assert.equal(args.length, 1);
      file = args[0];
      const txt = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(txt, /password\s*(?:51)?\s*:|fixture/i);
      assert.match(txt, /远程 办公/);
      child = new EventEmitter();
      child.pid = 1337;
      child.kill = () => false;
      setImmediate(() => failed ? child.emit('error', new Error('ENOENT')) : child.emit('spawn'));
      return child;
    },
  });
  const d = await devices.save({ name: '工作台', host: 'pc.lan', savePassword: true,
    apps: [{ name: '工具', program: 'C:\\远程 办公\\编辑器.exe' }] }, 'fixture');
  const start = () => devices.connect({ id: d.id, appId: d.apps[0].id });
  await assert.rejects(start(), /ENOENT/);
  assert.ok(!fs.existsSync(file));
  failed = false;
  const session = await start();
  await assert.rejects(devices.focus(session.sessionId), /无法切换/);
  focused = true;
  assert.equal(await devices.focus(session.sessionId), true);
  assert.throws(() => devices.disconnect(session.sessionId), /无法断开/);
  child.emit('exit', 1);
  assert.equal(devices.sessions().length, 0);
  assert.ok(!fs.existsSync(file));
  await assert.rejects(devices.focus(session.sessionId), /已结束/);
  devices.closeAll();
});

test('device address rejects URL fragments and imports discard password fields', () => {
  for (const host of ['host/path', 'host#bad', 'host?x', 'host\\path']) {
    assert.throws(() => cleanDevice({ name: 'D', host }), /地址/);
  }
  const device = cleanDevice(parseRdp(Buffer.from('full address:s:pc.lan\r\npassword:s:fixture\r\npassword 51:b:00\r\n'), '设备'));
  const file = buildDeviceRdp(device, { address: device.host, port: device.port }).toString();
  assert.doesNotMatch(file, /fixture|password/i);
  assert.match(file, /prompt for credentials:i:1/);
});

test('PowerShell uses UTF-8 stdin, never command arguments, and requires a successful acknowledgment', async () => {
  const { powershell, CRED_PS } = require('../src/main/windows-credentials');
  const input = JSON.stringify({ user: '测试 用户', sample: '中文测试数据' });
  const run = (reply) => (file, args, opts, done) => {
    assert.ok(path.win32.isAbsolute(file));
    assert.ok(!args.join(' ').includes(input));
    assert.match(Buffer.from(args.at(-1), 'base64').toString('utf16le'), /InputEncoding/);
    const stdin = new EventEmitter();
    stdin.end = (data, enc) => {
      assert.equal(data, input);
      assert.equal(enc, 'utf8');
      done(null, reply);
    };
    return { stdin };
  };
  assert.equal(await powershell(CRED_PS, input, run('ok')), 'ok');
  await assert.rejects(powershell(CRED_PS, input, run('')), /凭据操作失败/);
});
