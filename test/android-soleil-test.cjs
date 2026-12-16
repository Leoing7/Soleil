'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const net = require('node:net');
const { mkTmp } = require('./tmp');
const { startLab } = require('./android-soleil-fixture.cjs');
const { assertNoSecrets } = require('./android-pair-fixture.cjs');

const stage = mkTmp('soleil-assets');
execFileSync(process.execPath, [path.resolve(__dirname, '../android/scripts/prepare-assets.cjs'), stage]);
const runtime = path.join(stage, 'runtime');
fs.cpSync(path.resolve(__dirname, '../android/app/src/main/assets/runtime'), runtime, { recursive: true });
const load = (file) => require(path.join(runtime, file));
const { Engine } = load('src/core/engine');
const { ConfigStore } = load('src/shared/configstore');
const { createDevices } = load('mobile-devices.cjs');
const { createConfig } = load('companion-config.cjs');
const { createOperations } = load('companion-operations.cjs');
const { createNotebook } = load('mobile-notebook.cjs');
const { sshConfigHandlers, parseSnippet, exportSnippet } = load('mobile-ssh-config.cjs');

function core(t) {
  const dir = mkTmp('soleil-data');
  const vault = new Map();
  const codec = {
    seal(value) { const id = randomUUID(); vault.set(id, value); return id; },
    open(id) { return vault.get(id); },
  };
  const reload = () => new ConfigStore(dir, codec, { storePrivateKeys: true });
  const store = reload();
  const engine = new Engine({ store, build: 'android', version: '1.0.2' });
  engine.startPersistent({ startTunnels: false });
  const devices = createDevices(engine, store);
  const book = createNotebook(dir, codec, store, {}).book;
  const config = createConfig(engine, store, book, devices);
  const ops = createOperations(engine, () => true);
  t.after(() => { config.discardImport(); devices.closeAll(); engine.shutdown(); });
  return { config, engine, store, devices, ops, dir, reload, book,
    rpc: { ...devices.handlers, ...ops.handlers, ...sshConfigHandlers(config) } };
}

async function preview(config, lab, data) {
  const pair = await lab.pair(data);
  try { return await config.pairPreview({ uri: pair.uri() }); }
  finally { await pair.close(); }
}

test('traffic.live reports independent peaks, active endpoints and stopped zero rates without losing totals', async (t) => {
  const { engine, ops, rpc } = core(t);
  const { LiveTraffic } = load('src/core/tunnel-live');
  const live = new LiveTraffic();
  const stats = { up: 0, down: 0, active: 1 };
  const tunnel = { id: 'meter', stats, live, status: 'running', snapshot() { return { status: this.status }; }, stop() { live.stop(); } };
  engine.tunnels.set(tunnel.id, tunnel);
  live.start(stats);
  live.open({ from: '127.0.0.1:41000', to: '127.0.0.1:41001' });
  stats.up = 8100; stats.down = 100; live.sample(1000);
  stats.up += 50; stats.down += 4600; live.sample(2000);
  const snapshot = await rpc['traffic.live'](tunnel);
  assert.deepEqual(snapshot.peak, { up: 8100, down: 4600 });
  assert.deepEqual(snapshot.rate, { up: 4075, down: 2350 });
  assert.equal(snapshot.conns[0].to, '127.0.0.1:41001');
  assert.deepEqual(ops.tunnelStatus(tunnel).rate, snapshot.rate);
  live.stop();
  tunnel.status = 'stopped';
  const idle = await rpc['traffic.live'](tunnel);
  assert.deepEqual(idle.rate, { up: 0, down: 0 });
  assert.deepEqual(ops.tunnelStatus(tunnel).rate, idle.rate);
  assert.equal(idle.active, 0);
  assert.equal(idle.traffic.up, 8150);
  assert.equal(idle.traffic.down, 4700);
});

test('disks.* uses the actual SSH transport and revalidates actions against a fresh list', async (t) => {
  const { config, rpc } = core(t);
  const lab = await startLab();
  t.after(() => lab.close());
  config.pairCommit(await preview(config, lab, lab.config()));
  const item = { hostId: 'lab', target: '/dev/sdb1' };
  const list = await rpc['disks.list'](item);
  assert.equal(list.length, 3);
  assert.equal(list.find((d) => d.device === item.target).canMount, true);
  await assert.rejects(rpc['disks.mount']({ ...item, target: '/dev/sda1' }));
  assert.ok((await rpc['disks.mount'](item)).some((disk) => disk.mountPoint === '/mnt/soleil-sdb1'));
  await assert.rejects(rpc['disks.unmount'](item));
  await assert.rejects(rpc['disks.eject']({ ...item, confirmed: true }));
  assert.ok((await rpc['disks.unmount']({ ...item, confirmed: true })).some((disk) => disk.canMount));
  const usb = { ...item, target: '/dev/sdc1' };
  await assert.rejects(rpc['disks.eject'](usb));
  assert.equal((await rpc['disks.eject']({ ...usb, confirmed: true })).length, 2);
  await assert.rejects(rpc['disks.eject']({ ...usb, confirmed: true }));
  assert.deepEqual(lab.actions, ['mount', 'unmount', 'eject']);
});

test('device CRUD, storage boundaries, RemoteApp limits, password-free profiles and invalid WoL destinations', async (t) => {
  const { rpc, reload, engine, dir } = core(t);
  const password = randomUUID();
  const device = { name: 'Office', host: '127.0.0.1', username: 'user', savePassword: true,
    wolMac: '02:00:00:00:00:01', apps: Array.from({ length: 100 }, (_, n) => ({ name: 'App ' + n, program: '||app' + n })) };
  const saved = rpc['devices.save']({ device, password });
  const { id } = saved;
  assert.equal(saved.apps.length, 100);
  assert.equal(saved.hasPassword, true);
  assert.throws(() => rpc['devices.save']({ device: { ...device, apps: [...device.apps, device.apps[0]] } }), /100/);
  for (const bad of ['a\r\nusername:s:b', '\u0085', '\tname', 'name\u2028', 'x\0', 'user\n']) {
    assert.throws(() => rpc['devices.save']({ device: { ...device, username: bad } }));
    assert.throws(() => rpc['devices.save']({ device: { ...device, apps: [{ ...device.apps[0], args: bad }] } }));
  }
  assert.throws(() => rpc['devices.save']({ device: { ...device, wolMac: '00-11:22:33:44:55' } }));
  for (const address of ['localhost', '203.0.113.9', '127.0.0.1']) {
    assert.throws(() => rpc['devices.wake']({ id, address }), /局域网/);
  }
  rpc['devices.save']({ device: { ...saved, name: 'Edited' } });
  const restarted = createDevices(engine, reload()).handlers;
  assert.equal(restarted['devices.list']()[0].name, 'Edited');
  assert.ok(restarted['devices.readSecret']({ id }) === password);
  const { rdp } = await restarted['devices.open']({ id, appId: saved.apps[99].id });
  assert.match(rdp, /remoteapplicationprogram:s:\|\|app99\r\n/);
  assert.doesNotMatch(rdp, /password/i);
  const files = ['devices.json', 'secrets.json'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  assertNoSecrets(JSON.stringify([saved, rdp, files]), [password], 'no cleartext credential in metadata or RDP');
  restarted['devices.delete']({ id });
  assert.deepEqual(restarted['devices.list'](), []);
  assert.equal(reload().hasSecret('d:' + id + ':password'), false);
});

test('desktop pairing merges primary SSH hosts, notebook and devices, opens only a loopback SSH bridge', async (t) => {
  const { config, devices, rpc, book } = core(t);
  const lab = await startLab();
  t.after(() => lab.close());
  const id = '0123456789abcdef';
  const data = lab.config();
  const device = { id, name: 'Workstation', host: '127.0.0.1', port: lab.port, route: { kind: 'ssh', hostId: 'lab' } };
  data.devices = [device];
  data.notebook = [{ id: 'note', title: 'Note', kind: 'note', text: 'fixture' }];
  data.secrets['d:' + id + ':password'] = lab.credential();
  data.tunnels = [{ id: 'reverse', hostId: 'lab', type: 'remote', bindHost: '*', bindPort: 11901,
    destHost: '127.0.0.1', destPort: 34123 }];
  await assert.rejects(preview(config, lab, { ...data, devices: [] }));
  await assert.rejects(preview(config, lab, { ...data, devices: [{ ...device, apps: Array(101).fill({}) }] }), /100/);
  const plan = await preview(config, lab, data);
  assert.equal(plan.devices, 1);
  assert.equal(plan.deviceCredentials, true);
  assert.deepEqual(rpc['devices.list'](), []);
  config.pairCommit(plan);
  assert.equal(book.list().length, 1);
  assert.equal(config.view().hosts[0].alias, 'lab');
  assert.equal(config.view().tunnels[0].bindHost, '*');
  assert.equal((await rpc['devices.open']({ id, directOnly: true })).needsForward, true);
  assert.equal(devices.count(), 0);
  const profile = await rpc['devices.open']({ id });
  assert.equal(profile.address, '127.0.0.1');
  assert.ok(profile.rdp.includes('full address:s:127.0.0.1:' + profile.port + '\r\n'));
  assertNoSecrets(JSON.stringify([plan, rpc['devices.list'](), profile]), lab.secrets, 'no fixture secrets in UI or RDP');
  const socket = net.connect(profile.port, profile.address);
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  socket.write('soleil-probe');
  const [response] = await once(socket, 'data');
  assert.equal(response.toString(), 'soleil-probe');
  assert.equal(rpc['devices.close']({ id, port: profile.port + 1 }), false);
  assert.equal(rpc['devices.close']({ id, port: profile.port }), true);
  assert.equal(devices.count(), 0);
});

test('ssh_config preview and commit preserve aliases, jumps and forwards, never files or credentials', (t) => {
  const { config, rpc } = core(t);
  const text = ['Host edge', 'HostName=127.0.0.1', 'Port 2200', 'User test', 'IdentityFile nowhere',
    'Include ignored', 'Host db', 'HostName ::1', 'ProxyJump edge', 'Compression yes', 'LocalForward 2233 [::1]:22',
    'RemoteForward *:1028 localhost:3800', 'DynamicForward 12080', 'ProxyCommand ignored'].join('\n');
  const preview = rpc['sshConfig.preview']({ text });
  assert.equal(preview.ignored, 3);
  assert.equal(preview.tunnels, 3);
  assert.equal(config.view().hosts.length, 0);
  assert.equal(rpc['sshConfig.import'](preview).hosts, 2);
  assert.throws(() => rpc['sshConfig.import'](preview));
  const exported = rpc['sshConfig.export']().text;
  assert.match(exported, /ProxyJump edge/);
  assert.match(exported, /RemoteForward \*:1028 localhost:3800/);
  assert.doesNotMatch(exported, /password|identity|ignored|command|include|private/i);
  assert.equal(parseSnippet(exported).tunnels.length, 3);
  for (const bad of ['Password value', '-----BEGIN PRIVATE KEY-----', 'HostName bad\nPort 65536',
    'ProxyJump db', 'LocalForward *:9000 db:22']) assert.throws(() => parseSnippet('Host db\n' + bad));
  assert.throws(() => exportSnippet({ hosts: [{ host: 'db\nProxyCommand bad' }], tunnels: [] }));
});

test('ui.lite persists and reverts both the switch and rendered state on a failed save', async (t) => {
  const { config, reload } = core(t);
  const { restoreLite, bindLite } = await import('../mobile/web/appearance.js');
  let change, active, failed = false;
  const input = { addEventListener(_, listener) { change = listener; } };
  globalThis.document = { querySelector: () => input, documentElement: { toggleAttribute(name, enabled) {
    assert.equal(name, 'data-lite'); active = enabled;
  } } };
  t.after(() => { delete globalThis.document; });
  restoreLite(config.view().ui.lite);
  assert.equal(active, false);
  bindLite(input, (p) => config.saveLite(p), () => assert.fail());
  input.checked = true;
  await change();
  assert.equal(reload().data.settings.ui.lite, true);
  assert.throws(() => config.saveLite({ lite: 'false' }));
  bindLite(input, async () => { throw new Error('storage failed'); }, () => { failed = true; });
  input.checked = false;
  await change();
  assert.ok(input.checked && active && !input.disabled && failed);
});

test('unmodified desktop LAN sender resolves primary SSH route hosts and their credential owners', async (t) => {
  const { config, store } = core(t);
  const { buildPairPayload, encryptPairPayload } = require('../src/main/lan-share');
  const { oneShotPair } = require('./android-pair-fixture.cjs');
  const { randomBytes } = require('node:crypto');
  const route = { id: 'ssh-route-lab-0', host: '127.0.0.1', port: 65001, username: 'tester',
    credentialId: 'owner', sshTrust: { files: [] } };
  const credential = randomUUID();
  const sender = { ssh: { routes: [route] }, getSecret: (key) => key === 'h:owner:password' ? credential : undefined,
    data: { hosts: [{ id: 'lab', host: '127.0.0.1', username: 'tester', alias: 'db', jumpHostId: route.id,
      sshSource: { kind: 'managed' }, sshTrust: { files: [] } }], knownHosts: {},
    tunnels: [{ id: 't', type: 'local', hostId: 'lab', bindPort: 14422, destHost: '127.0.0.1', destPort: 22 }] } };
  const plain = await buildPairPayload(sender, { tunnelIds: ['t'], includePasswords: true });
  const key = randomBytes(32);
  const body = encryptPairPayload(plain, key);
  plain.fill(0);
  const pair = await oneShotPair({ key, respond: (res) => res.end(body) });
  try {
    const plan = await config.pairPreview({ uri: pair.uri() });
    assert.equal(plan.hosts, 2);
    assert.equal(plan.devices, 0);
    config.pairCommit(plan);
    const view = config.view();
    assert.equal(view.hosts.find((h) => h.id === 'lab').jumpHostId, route.id);
    assert.equal(view.tunnels[0].hostId, 'lab');
    assert.ok(store.getSecret('h:' + route.id + ':password') === credential);
    assertNoSecrets(JSON.stringify([plan, view]), [credential], 'primary store route secrets remain private');
  } finally { key.fill(0); await pair.close(); }
});

test('WoL uses only a validated LAN destination, fixed port, one-hop TTL and the correct magic packet', async (t) => {
  const { rpc } = core(t);
  const { id } = rpc['devices.save']({ device: { name: 'Test', host: '127.0.0.1', wolMac: '02:12:34:56:78:90' } });
  const sent = [];
  t.mock.method(require('node:dgram'), 'createSocket', () => ({
    once() {}, bind(ready) { ready(); }, setTTL(value) { this.ttl = value; }, setBroadcast(value) { this.broadcast = value; },
    send(bytes, port, host, done) {
      sent.push({ host, port, bytes, ttl: this.ttl, broadcast: !!this.broadcast });
      done();
    }, close() {},
  }));
  await rpc['devices.wake']({ id });
  await rpc['devices.wake']({ id, address: '192.168.1.50' });
  const bytes = Buffer.from('ff'.repeat(6) + '021234567890'.repeat(16), 'hex');
  assert.deepEqual(sent, [
    { host: '255.255.255.255', port: 9, bytes, ttl: 1, broadcast: true },
    { host: '192.168.1.50', port: 9, bytes, ttl: 1, broadcast: false },
  ]);
});

test('mixed notebook and RDP import rolls back on a late Keystore error and refuses credential reflection', async (t) => {
  const { config, rpc, store, dir, reload } = core(t);
  const lab = await startLab();
  t.after(() => lab.close());
  const data = lab.config();
  const device = { id: '1111111111111111', name: 'Work', host: '127.0.0.1' };
  data.devices = [device];
  data.notebook = [{ kind: 'note', id: 'doc', title: 'Note', text: 'fixture' }];
  const password = lab.credential();
  data.secrets['d:' + device.id + ':password'] = password;
  await assert.rejects(preview(config, lab, { ...data, devices: [{ ...device, notes: password }] }));
  const plan = await preview(config, lab, data);
  const seal = store.codec.seal;
  store.codec.seal = (value) => {
    if (value === password) throw new Error('simulated storage error');
    return seal(value);
  };
  assert.throws(() => config.pairCommit(plan));
  assert.equal(reload().data.hosts.length, 0);
  assert.deepEqual(rpc['devices.list'](), []);
  for (const file of ['notebook.json', 'devices.json', 'secrets.json']) assert.ok(!fs.existsSync(path.join(dir, file)));
});
