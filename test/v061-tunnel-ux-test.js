// @ts-check
'use strict';

// Track A
{
  const assert = require('node:assert/strict');
  const { randomBytes } = require('node:crypto');
  const { EventEmitter, once } = require('node:events');
  const fs = require('node:fs');
  const net = require('node:net');
  const { test } = require('node:test');
  const { Engine } = require('../src/core/engine');
  const { registerIpc } = require('../src/main/main-ipc');
  const { ConfigStore } = require('../src/shared/configstore');
  const { mkTmp } = require('./tmp');

  function groupStore() {
    const store = new ConfigStore(mkTmp('v061-group-config'));
    for (const id of ['exit-a', 'exit-b', 'via-a', 'via-b']) store.upsertHost({ id, host: '127.0.0.1' });
    const base = { hostId: 'exit-a', group: 'Old', viaHostIds: ['via-a'], autoStart: true };
    const local = store.upsertTunnel({
      ...base, id: 'local', type: 'local', name: 'Existing name', bindHost: '127.0.0.1',
      bindPort: 41801, destHost: '::1', destPort: 8888, openScheme: 'http', notes: 'Keep notes',
    });
    const proxyPass = randomBytes(12).toString('hex');
    const proxy = store.upsertTunnel({
      ...base, id: 'proxy', type: 'rdynamic', bindPort: 0, bindHost: 'localhost',
      proxyUser: 'fixture', proxyMode: 'socks5',
    }, { proxyPass });
    const other = store.upsertTunnel({
      ...base, id: 'other', type: 'dynamic', group: 'Separate',
      bindPort: 41802, proxyUser: 'separate',
    }, { proxyPass });
    return { store, local, proxy, other, proxyPass };
  }

  function trackConfigRenames(t, store, rejectPath) {
    const renames = [];
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === store.file || to === store.secretsFile) renames.push(to);
      if (to === rejectPath) throw new Error('fixture could not replace file');
      return rename(from, to);
    });
    return renames;
  }

  test('group updates validate whole definitions and leave files and in-memory state untouched on failure', (t) => {
    const { store, proxyPass } = groupStore();
    const old = [
      [{ id: 'fractional', type: 'local', hostId: 'exit-a', bindPort: 123.5, destHost: 'localhost', destPort: 80 }, /本机端口/],
      [{ id: 'bad-target', type: 'local', hostId: 'exit-a', bindPort: 41900, destHost: 'example.test/path', destPort: 80 }, /目标地址/],
      [{ id: 'bad-reverse', type: 'rdynamic', hostId: 'exit-a', bindPort: -1 }, /远端端口/],
    ];
    for (const [definition, error] of old) {
      assert.throws(() => store.upsertTunnel(definition), error);
      store.data.tunnels.push(definition);
    }
    store.save();
    const original = store.data.tunnels;
    const configBytes = fs.readFileSync(store.file);
    const secretBytes = fs.readFileSync(store.secretsFile);
    const renames = trackConfigRenames(t, store);
    const first = { id: 'local', group: 'Changed' };
    for (const [patch, error] of [
      [{ id: 'proxy', hostId: 'missing' }, /选择经由的主机/],
      [{ id: 'proxy', viaHostIds: ['exit-a'] }, /出口主机/],
      [{ id: 'proxy', viaHostIds: ['via-b', ' via-b '] }, /重复主机/],
      [{ id: 'proxy', viaHostIds: ['missing'] }, /中转主机不存在/],
      [{ id: 'proxy', viaHostIds: Array(6).fill('via-b') }, /5 台/],
      [{ id: 'proxy', viaHostIds: [null] }, /中转链无效/],
      [{ id: 'proxy', viaHostIds: null }, /中转链无效/],
      [{ id: 'proxy', group: false }, /分组名称无效/],
      [{ id: 'proxy', autoStart: 'false' }, /自动启动设置无效/],
      [{ id: 'proxy', direct: 'true' }, /强制直连设置无效/],
      [{ id: 'proxy', openScheme: 'http' }, /浏览器协议设置无效/],
      [{ id: 'proxy', proxyPass: null }, /不支持的隧道字段/],
      [{ id: 'proxy', bindPort: 80 }, /不支持的隧道字段/],
      [{ id: 'local', group: 'Duplicate' }, /ID 重复/],
      [{ id: 'missing', group: 'Changed' }, /隧道不存在/],
      [{ group: 'Changed' }, /ID 无效/],
      [null, /修改项无效/],
      [{ id: 'fractional', group: 'Changed' }, /本机端口/],
      [{ id: 'bad-target', group: 'Changed' }, /目标地址/],
      [{ id: 'bad-reverse', group: 'Changed' }, /远端端口/],
    ]) {
      assert.throws(() => store.batchUpdateTunnels([first, patch]), error);
    }
    assert.throws(() => store.batchUpdateTunnels([{ id: 'local', openScheme: 'ftp' }]), /浏览器协议设置无效/);
    for (const invalid of [null, [], new Array(1), Array(501).fill(first)]) {
      assert.throws(() => store.batchUpdateTunnels(invalid), /修改项无效|1–500/);
    }
    assert.equal(store.data.tunnels, original);
    assert.deepEqual(fs.readFileSync(store.file), configBytes);
    assert.deepEqual(fs.readFileSync(store.secretsFile), secretBytes);
    assert.equal(store.getSecret('t:proxy:proxyPass'), proxyPass);
    assert.deepEqual(renames, []);
  });

  test('group updates save exactly once and preserve unchanged tunnel fields and sealed proxy credentials', (t) => {
    const { store, local, proxy, other, proxyPass } = groupStore();
    const secretBytes = fs.readFileSync(store.secretsFile);
    const renames = trackConfigRenames(t, store);
    const patches = [
      { id: 'local', group: ' New ', hostId: 'exit-b', viaHostIds: [], autoStart: false, openScheme: 'https' },
      { id: 'proxy', group: '', viaHostIds: ['via-b'] },
    ];
    const [savedLocal, savedProxy] = store.op('batchUpdateTunnels', [patches]);
    const { viaHostIds: _oldRoute, ...localWithoutRoute } = local;
    const { group: _oldGroup, ...ungroupedProxy } = proxy;
    assert.deepEqual(savedLocal, { ...localWithoutRoute, group: 'New', hostId: 'exit-b', autoStart: false, openScheme: 'https' });
    assert.deepEqual(savedProxy, { ...ungroupedProxy, viaHostIds: ['via-b'] });
    assert.deepEqual(new ConfigStore(store.dir).data.tunnels, [savedLocal, savedProxy, other]);
    assert.equal(Object.hasOwn(savedProxy, 'proxyPass'), false);
    assert.equal(store.forRenderer().tunnels.find(({ id }) => id === 'proxy').hasProxyPass, true);
    assert.equal(store.forCore().tunnels.find(({ id }) => id === 'proxy').proxyPass, proxyPass);
    assert.deepEqual(fs.readFileSync(store.secretsFile), secretBytes);
    assert.deepEqual(renames, [store.file]);

    const [withoutScheme] = store.batchUpdateTunnels([{ id: 'local', group: '', openScheme: '' }]);
    assert.equal(Object.hasOwn(withoutScheme, 'openScheme'), false);
    assert.equal(Object.hasOwn(withoutScheme, 'group'), false);
    assert.equal(withoutScheme.hostId, 'exit-b');
  });

  test('group update keeps the existing in-memory definitions when the file cannot be replaced', (t) => {
    const { store } = groupStore();
    const original = store.data.tunnels;
    const bytes = fs.readFileSync(store.file);
    const renames = trackConfigRenames(t, store, store.file);
    assert.throws(() => store.batchUpdateTunnels([{ id: 'local', group: 'New' }]), /fixture could not replace file/);
    assert.equal(store.data.tunnels, original);
    assert.deepEqual(fs.readFileSync(store.file), bytes);
    assert.deepEqual(renames, [store.file]);
  });

  test('group edits retain valid existing international hostnames and other stored options', () => {
    const { store, local } = groupStore();
    const legacy = { ...local, destHost: '主机.example', bindPort: String(local.bindPort), extra: { keep: true } };
    store.data.tunnels[0] = legacy;
    store.save();
    const [saved] = store.batchUpdateTunnels([{ id: local.id, group: 'Renamed' }]);
    assert.deepEqual(saved, { ...legacy, group: 'Renamed' });
  });

  test('single, batch creation and group saves accept the same IPv6 destinations and port boundaries', () => {
    const { store, local, proxy } = groupStore();
    const first = store.upsertTunnel({ ...local, bindHost: '[::]', destHost: ' [2001:db8::1] ', bindPort: '1', destPort: '65535' });
    assert.equal(first.bindHost, '::');
    assert.equal(first.destHost, '2001:db8::1');
    assert.equal(first.bindPort, 1);
    assert.equal(first.destPort, 65535);
    const [batch] = store.batchTunnels([{ ...local, bindPort: 65535, destHost: '[::1]', destPort: 1 }]);
    assert.equal(batch.destHost, '::1');
    store.data.tunnels = store.data.tunnels.map((tunnel) => tunnel.id === first.id ? { ...tunnel, destHost: '[2001:db8::1]' } : tunnel);
    store.save();
    const reloaded = new ConfigStore(store.dir);
    assert.equal(reloaded.forRenderer().tunnels.find(({ id }) => id === first.id).destHost, '2001:db8::1');
    assert.deepEqual(reloaded.batchUpdateTunnels([{ id: first.id, group: 'IPv6' }]), [{ ...first, group: 'IPv6' }]);
    assert.equal(store.upsertTunnel({ ...proxy, bindPort: '0' }).bindPort, 0);
    for (const bindPort of [65536, '4e2', -1]) assert.throws(() => store.upsertTunnel({ ...proxy, bindPort }), /远端端口/);
  });

  test('deleting an exit host commits its tunnel and proxy secret cascade together', (t) => {
    const { store, local, proxy, other, proxyPass } = groupStore();
    store.upsertTunnel({ ...other, hostId: 'exit-b' });
    const renames = trackConfigRenames(t, store);
    store.deleteHost('exit-a');
    assert.deepEqual(renames, [store.file, store.secretsFile]);
    const reloaded = new ConfigStore(store.dir);
    assert.ok(!reloaded.data.tunnels.some(({ id }) => [local.id, proxy.id].includes(id)));
    assert.equal(reloaded.hasSecret(`t:${proxy.id}:proxyPass`), false);
    assert.equal(reloaded.getSecret(`t:${other.id}:proxyPass`), proxyPass);
    assert.equal(JSON.stringify(reloaded.forRenderer()).includes(proxyPass), false);
  });

  test('direct is retained only for a strict boolean true with an empty explicit chain', () => {
    const { store, local } = groupStore();
    for (const direct of ['true', 1, false]) {
      assert.equal(Object.hasOwn(store.upsertTunnel({ ...local, viaHostIds: [], direct }), 'direct'), false);
    }
    assert.equal(Object.hasOwn(store.upsertTunnel({ ...local, direct: true }), 'direct'), false);
    const saved = store.upsertTunnel({ ...local, viaHostIds: ['  '], direct: true });
    assert.equal(saved.direct, true);
    assert.equal(Object.hasOwn(saved, 'viaHostIds'), false);
    assert.equal(new ConfigStore(store.dir).data.tunnels.find(({ id }) => id === local.id).direct, true);
    const [withHop] = store.batchUpdateTunnels([{ id: local.id, viaHostIds: ['via-b'] }]);
    assert.equal(Object.hasOwn(withHop, 'direct'), false);
    const [direct] = store.batchUpdateTunnels([{ id: local.id, viaHostIds: [], direct: true }]);
    assert.equal(direct.direct, true);
    assert.equal(Object.hasOwn(store.batchUpdateTunnels([{ id: local.id, direct: false }])[0], 'direct'), false);
  });

  test('group deletion deduplicates IDs and removes only matching tunnels and their proxy credentials', (t) => {
    const { store, local, proxy, other, proxyPass } = groupStore();
    const renames = trackConfigRenames(t, store);
    const original = store.data.tunnels;
    const configBytes = fs.readFileSync(store.file);
    const secretBytes = fs.readFileSync(store.secretsFile);
    for (const invalid of [null, [], ['proxy', ''], ['proxy', null], new Array(1), Array(501).fill('proxy')]) {
      assert.throws(() => store.batchDeleteTunnels(invalid), /ID 无效|1–500/);
    }
    assert.deepEqual(store.batchDeleteTunnels(['missing']), { deleted: 0, ids: [] });
    assert.equal(store.data.tunnels, original);
    assert.deepEqual(fs.readFileSync(store.file), configBytes);
    assert.deepEqual(fs.readFileSync(store.secretsFile), secretBytes);
    assert.deepEqual(renames, []);

    assert.deepEqual(store.op('batchDeleteTunnels', [[local.id, proxy.id, proxy.id, 'missing']]),
      { deleted: 2, ids: [local.id, proxy.id] });
    const reopened = new ConfigStore(store.dir);
    assert.deepEqual(reopened.data.tunnels, [other]);
    assert.equal(reopened.hasSecret('t:proxy:proxyPass'), false);
    assert.equal(reopened.getSecret('t:other:proxyPass'), proxyPass);
    assert.deepEqual(renames, [store.file, store.secretsFile]);
  });

  test('group deletion treats saved IDs as exact, including surrounding spaces', () => {
    const { store, proxyPass } = groupStore();
    const spacedId = ' proxy ';
    store.upsertTunnel({ id: spacedId, type: 'rdynamic', hostId: 'exit-a' });
    assert.deepEqual(store.batchDeleteTunnels([spacedId]), { deleted: 1, ids: [spacedId] });
    assert.equal(store.data.tunnels.some(({ id }) => id === spacedId), false);
    assert.equal(store.data.tunnels.some(({ id }) => id === 'proxy'), true);
    assert.equal(store.getSecret('t:proxy:proxyPass'), proxyPass);
  });

  test('expected group checks each current membership before updating or deleting any tunnel', (t) => {
    const { store, local, proxy, other } = groupStore();
    const renames = trackConfigRenames(t, store);
    const ungrouped = store.op('batchUpdateTunnels', [[{ id: proxy.id, group: '' }], { expectedGroup: 'Old' }]);
    assert.equal(Object.hasOwn(ungrouped[0], 'group'), false);
    assert.deepEqual(renames, [store.file]);
    const original = store.data.tunnels;
    const configBytes = fs.readFileSync(store.file);
    const secretBytes = fs.readFileSync(store.secretsFile);
    for (const staleId of [proxy.id, other.id, 'missing']) {
      assert.throws(() => store.op('batchUpdateTunnels', [[
        { id: local.id, group: 'Renamed' }, { id: staleId, group: 'Renamed' },
      ], { expectedGroup: 'Old' }]), /本组成员已变更/);
      assert.throws(() => store.op('batchDeleteTunnels', [[local.id, staleId], { expectedGroup: 'Old' }]), /本组成员已变更/);
    }
    assert.throws(() => store.batchUpdateTunnels([{ id: local.id, autoStart: false }], { expectedGroup: ' Old ' }), /本组成员已变更/);
    assert.throws(() => store.batchDeleteTunnels([proxy.id], { expectedGroup: null }), /目标分组名称无效/);
    assert.throws(() => store.batchUpdateTunnels([{ id: proxy.id }], { expectedGroup: 0 }), /目标分组名称无效/);
    assert.equal(store.data.tunnels, original);
    assert.deepEqual(fs.readFileSync(store.file), configBytes);
    assert.deepEqual(fs.readFileSync(store.secretsFile), secretBytes);
    assert.deepEqual(renames, [store.file]);
    assert.deepEqual(store.op('batchDeleteTunnels', [[proxy.id], { expectedGroup: '' }]), { deleted: 1, ids: [proxy.id] });
    assert.deepEqual(store.data.tunnels, [local, other]);
  });

  test('scope checks the original host at the same commit even if group membership did not change', (t) => {
    const { store, local, proxy } = groupStore();
    const visible = store.forRenderer().tunnels.filter(({ group, hostId }) => group === 'Old' && hostId === 'exit-a');
    const ids = visible.map(({ id }) => id);
    store.upsertTunnel({ ...proxy, hostId: 'exit-b' });
    const renames = trackConfigRenames(t, store);
    const options = { expectedGroup: 'Old', expectedHostId: 'exit-a' };
    assert.throws(() => store.batchUpdateTunnels(ids.map((id) => ({ id, autoStart: false })), options), /隧道出口已变更/);
    assert.throws(() => store.batchDeleteTunnels(ids, options), /隧道出口已变更/);
    assert.throws(() => store.batchDeleteTunnels(ids, { expectedHostId: null }), /筛选主机 ID 无效/);
    assert.deepEqual(renames, []);
    assert.deepEqual(store.data.tunnels.find(({ id }) => id === local.id), local);
    assert.equal(store.data.tunnels.find(({ id }) => id === proxy.id).hostId, 'exit-b');
    assert.equal(store.hasSecret(`t:${proxy.id}:proxyPass`), true);
  });

  test('group deletion restores config and secrets if publishing the secrets file fails', (t) => {
    const { store } = groupStore();
    const original = store.data.tunnels;
    const originalSecrets = store.secrets;
    const configBytes = fs.readFileSync(store.file);
    const secretBytes = fs.readFileSync(store.secretsFile);
    const renames = trackConfigRenames(t, store, store.secretsFile);
    assert.throws(() => store.batchDeleteTunnels(['local', 'proxy']), /fixture could not replace file/);
    assert.deepEqual(renames, [store.file, store.secretsFile, store.file]);
    assert.equal(store.data.tunnels, original);
    assert.equal(store.secrets, originalSecrets);
    assert.deepEqual(fs.readFileSync(store.file), configBytes);
    assert.deepEqual(fs.readFileSync(store.secretsFile), secretBytes);
  });

  function stubTunnelPool(engine) {
    const opened = [];
    const unbound = [];
    const acquire = async (route) => {
      const conn = new EventEmitter();
      const port = 45000 + opened.length;
      conn.state = 'ready';
      conn.unref = () => {};
      conn.forwardIn = async () => port;
      conn.unforwardIn = (host, boundPort) => unbound.push({ route, host, port: boundPort });
      opened.push({ route, conn, port });
      return conn;
    };
    engine.pool.acquire = (id) => acquire([id]);
    engine.pool.acquireRoute = acquire;
    return { opened, unbound };
  }

  test('persistent group updates defer active routes through retries and restart only routes that change', { timeout: 5000 }, async (t) => {
    const { store } = groupStore();
    store.upsertTunnel({ id: 'unmodified', type: 'rdynamic', hostId: 'exit-a' });
    const engine = new Engine({ store });
    t.after(() => engine.shutdown());
    const { opened, unbound } = stubTunnelPool(engine);
    engine.startPersistent({ startTunnels: false });
    const info = await engine.handle('core.info');
    assert.ok(info.features.includes('tunnel.groupBatch'));
    const active = engine.tunnels.get('proxy');
    const unaffected = engine.tunnels.get('unmodified');
    assert.equal(Object.hasOwn(active.snapshot(), 'appliedRoute'), false);
    await engine.handle('tunnel.start', { id: 'proxy' });
    await engine.handle('tunnel.start', { id: 'unmodified' });
    const original = active.conn;
    const unaffectedConn = unaffected.conn;
    const applied = { hostId: 'exit-a', viaHostIds: ['via-a'], direct: false };
    assert.deepEqual(active.snapshot().appliedRoute, applied);
    const confirmedDelete = () => engine.handle('cfg.batchDeleteTunnels', [['local', 'proxy'], { expectedGroup: 'Old' }]);
    await assert.rejects(confirmedDelete(), /本组仍有隧道正在运行/);
    assert.equal(store.data.tunnels.some(({ id }) => id === 'local'), true);

    await engine.handle('cfg.batchUpdateTunnels', [[{ id: 'proxy', hostId: 'exit-b', viaHostIds: ['via-b'] }], { restartRoutes: false, expectedGroup: 'Old' }]);
    assert.equal(engine.config.tunnels.find(({ id }) => id === 'proxy').hostId, 'exit-b');
    assert.equal(active.conn, original);
    assert.equal(active.remotePort, opened[0].port);
    const appliedSnapshot = active.snapshot().appliedRoute;
    assert.deepEqual(appliedSnapshot, applied);
    appliedSnapshot.viaHostIds.push('fixture-mutated-snapshot');
    assert.deepEqual(active.snapshot().appliedRoute, applied);
    assert.deepEqual(unbound, []);
    await engine.handle('cfg.batchUpdateTunnels', [[{ id: 'proxy', group: 'Renamed', autoStart: false }]]);
    assert.equal(active.conn, original);

    original.emit('close');
    assert.equal(active.status, 'reconnecting');
    assert.deepEqual(active.snapshot().appliedRoute, applied);
    await assert.rejects(engine.handle('cfg.batchDeleteTunnels', [['proxy'], { expectedGroup: 'Renamed' }]), /本组仍有隧道正在运行/);
    const reconnected = once(active, 'running');
    active.kick();
    await reconnected;
    const retried = opened[2];
    assert.deepEqual(retried.route, ['via-a', 'exit-a']);
    assert.equal(active.conn, retried.conn);
    await engine.handle('tunnel.stop', { id: 'proxy' });
    assert.equal(Object.hasOwn(active.snapshot(), 'appliedRoute'), false);
    assert.deepEqual(unbound, [{ host: 'localhost', port: retried.port, route: ['via-a', 'exit-a'] }]);
    await engine.handle('tunnel.start', { id: 'proxy' });
    assert.deepEqual(opened[3].route, ['via-b', 'exit-b']);
    assert.deepEqual(active.snapshot().appliedRoute, { hostId: 'exit-b', viaHostIds: ['via-b'], direct: false });

    const restarted = once(active, 'running');
    await engine.handle('cfg.batchUpdateTunnels', [[
      { id: 'proxy', viaHostIds: [] },
      { id: 'unmodified', group: 'Renamed', viaHostIds: [] },
      { id: 'local', hostId: 'exit-b', viaHostIds: [] },
    ]]);
    await restarted;
    assert.deepEqual(opened.map(({ route }) => route), [
      ['via-a', 'exit-a'], ['exit-a'], ['via-a', 'exit-a'], ['via-b', 'exit-b'], ['exit-b'],
    ]);
    assert.deepEqual(unbound[1], { host: 'localhost', port: opened[3].port, route: ['via-b', 'exit-b'] });
    assert.equal(unaffected.conn, unaffectedConn);
    assert.equal(engine.tunnels.get('local').status, 'stopped');
    assert.equal(engine.tunnels.get('local').def.hostId, 'exit-b');

    active.conn.emit('close');
    assert.equal(active.status, 'reconnecting');
    const redirected = once(active, 'running');
    await engine.handle('cfg.batchUpdateTunnels', [[{ id: 'proxy', hostId: 'exit-a' }]]);
    await redirected;
    assert.deepEqual(opened[5].route, ['exit-a']);
    await engine.handle('tunnel.stop', { id: 'proxy' });
    await assert.rejects(confirmedDelete(), /本组成员已变更/);
    assert.deepEqual(await engine.handle('cfg.batchDeleteTunnels', [['proxy'], { expectedGroup: 'Renamed' }]), { deleted: 1, ids: ['proxy'] });
    assert.equal(engine.tunnels.has('proxy'), false);
    assert.equal(unaffected.conn, unaffectedConn);
  });

  test('group update leaves an in-flight local start and its listener on the applied route', { timeout: 5000 }, async (t) => {
    const { store } = groupStore();
    const listeners = [];
    t.mock.method(net, 'createServer', () => {
      const listener = new EventEmitter();
      listener.listen = (_options, ready) => ready();
      listener.close = () => { listener.closed = true; };
      listeners.push(listener);
      return listener;
    });
    const engine = new Engine({ store });
    t.after(() => engine.shutdown());
    const { opened } = stubTunnelPool(engine);
    const acquire = engine.pool.acquireRoute;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    engine.pool.acquireRoute = async (route) => { await gate; return acquire(route); };
    engine.startPersistent({ startTunnels: false });
    const active = engine.tunnels.get('local');
    const started = engine.handle('tunnel.start', { id: 'local' });
    assert.equal(active.status, 'starting');
    assert.deepEqual(active.snapshot().appliedRoute, { hostId: 'exit-a', viaHostIds: ['via-a'], direct: false });
    await assert.rejects(engine.handle('cfg.batchDeleteTunnels', [['local'], { expectedGroup: 'Old' }]), /本组仍有隧道正在运行/);
    const [original] = listeners;
    await engine.handle('cfg.batchUpdateTunnels', [[{ id: 'local', viaHostIds: ['via-b'] }]]);
    assert.equal(active.server, original);
    release();
    await started;
    assert.equal(active.status, 'running');
    assert.deepEqual(opened[0].route, ['via-a', 'exit-a']);
    assert.equal(active.server, original);
    await engine.handle('cfg.batchUpdateTunnels', [[{ id: 'local', group: 'Renamed' }]]);
    assert.equal(active.server, original);
    assert.equal(original.closed, undefined);
    const restarted = once(active, 'running');
    await engine.handle('cfg.batchUpdateTunnels', [[{ id: 'local', hostId: 'exit-b' }]]);
    await restarted;
    assert.equal(original.closed, true);
    assert.equal(active.server, listeners[1]);
    assert.deepEqual(opened[1].route, ['via-b', 'exit-b']);
  });

  test('forced direct selects the explicit pool path and defers preference changes for the current run', { timeout: 5000 }, async (t) => {
    const { store, proxy, proxyPass } = groupStore();
    store.upsertHost({ id: 'exit-a', host: '127.0.0.1', jumpHostId: 'via-a' });
    store.upsertTunnel({ ...proxy, viaHostIds: [], direct: true });
    const engine = new Engine({ store });
    t.after(() => engine.shutdown());
    const { opened } = stubTunnelPool(engine);
    const calls = [];
    const { acquire, acquireRoute } = engine.pool;
    engine.pool.acquire = (id) => { calls.push(['legacy', id]); return acquire(id); };
    engine.pool.acquireRoute = (route) => { calls.push(['explicit', ...route]); return acquireRoute(route); };
    engine.startPersistent({ startTunnels: false });
    const info = await engine.handle('core.info');
    assert.ok(info.features.includes('tunnel.direct'));
    assert.ok(info.features.includes('cfg.batchHosts.structured'));
    await assert.rejects(engine.handle('tunnel.start', { id: proxy.id, expectedGroup: 'Stale' }), /本组成员已变更/);
    const active = engine.tunnels.get(proxy.id);
    await engine.handle('tunnel.start', { id: proxy.id, expectedGroup: 'Old' });
    const applied = { hostId: 'exit-a', viaHostIds: [], direct: true };
    assert.deepEqual(active.snapshot().appliedRoute, applied);
    assert.equal(JSON.stringify(active.snapshot()).includes(proxyPass), false);
    await engine.handle('cfg.batchUpdateTunnels', [[{ id: proxy.id, direct: false }], { expectedGroup: 'Old', restartRoutes: false }]);
    assert.equal(Object.hasOwn(store.forRenderer().tunnels.find(({ id }) => id === proxy.id), 'direct'), false);
    assert.deepEqual(active.snapshot().appliedRoute, applied);
    const resumed = once(active, 'running');
    opened[0].conn.emit('close');
    active.kick();
    await resumed;
    assert.deepEqual(active.snapshot().appliedRoute, applied);
    await assert.rejects(engine.handle('tunnel.stop', { id: proxy.id, expectedGroup: 'Stale' }), /本组成员已变更/);
    assert.equal(active.status, 'running');
    await engine.handle('tunnel.stop', { id: proxy.id, expectedGroup: 'Old' });
    await engine.handle('tunnel.start', { id: proxy.id });
    assert.deepEqual(active.snapshot().appliedRoute, { ...applied, direct: false });
    assert.deepEqual(calls, [['explicit', 'exit-a'], ['explicit', 'exit-a'], ['legacy', 'exit-a']]);
  });

  test('engine fences scoped actions against the configured host and current running state across a deferred route', async (t) => {
    const { store, proxy } = groupStore();
    const engine = new Engine({ store });
    t.after(() => engine.shutdown());
    const { opened } = stubTunnelPool(engine);
    engine.startPersistent({ startTunnels: false });
    const info = await engine.handle('core.info');
    assert.ok(info.features.includes('tunnel.groupScope'));
    const original = { expectedGroup: 'Old', expectedHostId: 'exit-a', expectedRunning: true };
    await engine.handle('tunnel.start', { id: proxy.id });
    await engine.handle('cfg.batchUpdateTunnels', [[{ id: proxy.id, hostId: 'exit-b' }], { ...original, restartRoutes: false }]);
    const active = engine.tunnels.get(proxy.id);
    assert.equal(active.snapshot().appliedRoute.hostId, 'exit-a');
    assert.equal(opened.length, 1);
    await assert.rejects(engine.handle('tunnel.stop', { id: proxy.id, ...original }), /隧道出口已变更/);
    await assert.rejects(engine.handle('tunnel.start', { id: proxy.id, ...original }), /隧道出口已变更/);
    assert.equal(active.status, 'running');
    const latest = { ...original, expectedHostId: 'exit-b' };
    await engine.handle('tunnel.stop', { id: proxy.id, ...latest });
    assert.equal(active.status, 'stopped');
    await assert.rejects(engine.handle('tunnel.start', { id: proxy.id, ...latest }), /隧道运行状态已变更/);
    await assert.rejects(engine.handle('cfg.batchUpdateTunnels', [[{ id: proxy.id, group: 'Changed' }], latest]), /隧道运行状态已变更/);
    assert.equal(store.data.tunnels.find(({ id }) => id === proxy.id).group, 'Old');
    assert.deepEqual(await engine.handle('cfg.batchDeleteTunnels', [[proxy.id], {
      expectedGroup: 'Old', expectedHostId: 'exit-b',
    }]), { deleted: 1, ids: [proxy.id] });
  });

  test('local group IPC saves, pushes restart options and publishes configuration changes in order', async (t) => {
    const { store } = groupStore();
    const engine = new Engine({ cfgDir: store.dir, logDir: store.dir });
    t.after(() => engine.shutdown());
    const { opened } = stubTunnelPool(engine);
    await engine.handle('config.set', { config: { ...store.forCore(), tunnels: store.forCore().tunnels.map((def) => ({ ...def, autoStart: false })) } });
    await engine.handle('tunnel.start', { id: 'proxy' });
    const handlers = new Map();
    const events = [];
    let lockChanged = false;
    let moveProxyAfterSnapshot = false;
    registerIpc({
      app: { getPath: () => store.dir },
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      store,
      activeSession: () => () => { if (lockChanged) throw new Error('fixture session locked'); },
      core: {
        call: async (method, params) => {
          events.push(['check', method]);
          const state = await engine.handle(method, params);
          if (moveProxyAfterSnapshot) {
            const proxy = store.data.tunnels.find(({ id }) => id === 'proxy');
            store.upsertTunnel({ ...proxy, hostId: 'exit-b' });
            moveProxyAfterSnapshot = false;
          }
          return state;
        },
      },
      pushConfig: async (options) => {
        events.push(['push', options]);
        return engine.handle('config.set', { config: store.forCore(), ...options });
      },
      cfgChanged: () => events.push(['changed']),
    });
    const invoke = (channel, ...args) => handlers.get(channel)({}, ...args);
    await assert.rejects(invoke('cfg:batchUpdateTunnels', [{ id: 'proxy', viaHostIds: ['via-b'] }], { expectedGroup: 'Moved' }), /本组成员已变更/);
    await invoke('cfg:batchUpdateTunnels', [{ id: 'proxy', viaHostIds: ['via-b'] }], { restartRoutes: false, expectedGroup: 'Old' });
    assert.deepEqual(events, [['push', { batchRouteIds: ['proxy'], restartRoutes: false }], ['changed']]);
    assert.deepEqual(opened.map(({ route }) => route), [['via-a', 'exit-a']]);
    const restarted = once(engine.tunnels.get('proxy'), 'running');
    await invoke('cfg:saveTunnel', { ...store.data.tunnels.find(({ id }) => id === 'proxy'), viaHostIds: [] }, {});
    await restarted;
    assert.deepEqual(opened.map(({ route }) => route), [['via-a', 'exit-a'], ['exit-a']]);
    const currentProxy = store.data.tunnels.find(({ id }) => id === 'proxy');
    const scopedSave = () => invoke('cfg:batchUpdateTunnels', [{ id: 'proxy', group: 'Changed' }], {
      expectedGroup: 'Old', expectedHostId: 'exit-a', expectedRunning: true,
    });
    moveProxyAfterSnapshot = true;
    await assert.rejects(scopedSave(), /隧道出口已变更/);
    assert.deepEqual(store.data.tunnels.find(({ id }) => id === 'proxy'), { ...currentProxy, hostId: 'exit-b' });
    store.upsertTunnel(currentProxy);
    const confirmedDelete = () => invoke('cfg:batchDeleteTunnels', ['local', 'proxy'], { expectedGroup: 'Old' });
    await assert.rejects(confirmedDelete(), /本组仍有隧道正在运行/);
    await engine.handle('tunnel.stop', { id: 'proxy' });
    const beforeScopedSave = store.data.tunnels;
    await assert.rejects(scopedSave(), /隧道运行状态已变更/);
    assert.equal(store.data.tunnels, beforeScopedSave);
    lockChanged = true;
    await assert.rejects(confirmedDelete(), /fixture session locked/);
    assert.equal(store.data.tunnels.length, 3);
    lockChanged = false;
    assert.deepEqual(await confirmedDelete(), { deleted: 2, ids: ['local', 'proxy'] });
    assert.deepEqual(events.slice(2), [
      ['push', undefined], ['changed'], ...Array.from({ length: 5 }, () => ['check', 'state.get']),
      ['push', undefined], ['changed'],
    ]);
    assert.deepEqual([...engine.tunnels.keys()], ['other']);
  });
}

// Track B
{
  const assert = require('node:assert/strict');
  const { readFileSync } = require('node:fs');
  const { join, posix } = require('node:path');
  const { test } = require('node:test');
  const { environment } = require('./ui-motion-fixture');

  let loadId = 0;
  function loadRenderer() {
    const id = ++loadId;
    const rendererDir = join(__dirname, '..', 'src', 'renderer', 'js');
    const urls = new Map();
    function url(file) {
      if (!urls.has(file)) {
        const body = readFileSync(join(rendererDir, file), 'utf8').replace(/from '(\.[^']+)'/g, (_full, specifier) => (
          'from ' + JSON.stringify(url(posix.normalize(posix.join(posix.dirname(file), specifier))))
        ));
        urls.set(file, 'data:text/javascript;base64,' + Buffer.from(body + '\n// fixture ' + id).toString('base64'));
      }
      return urls.get(file);
    }
    return (file) => import(url(file));
  }

  function fixture(t) {
    const f = environment(t);
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    globalThis.HTMLElement = f.doc.body.constructor;
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'HTMLElement', previous);
      else delete globalThis.HTMLElement;
    });
    const create = f.doc.createElement;
    f.doc.createElement = (tag) => {
      const el = create(tag);
      const emit = el.emit.bind(el);
      el.emit = (...args) => isInert(el) ? undefined : emit(...args);
      const focus = el.focus.bind(el);
      el.focus = () => { if (!isInert(el)) focus(); };
      el.prepend = (...nodes) => nodes.reverse().forEach((node) => el.insertBefore(node, el.children[0]));
      Object.defineProperties(el, {
        lastChild: { get: () => el.children.at(-1) },
        lastElementChild: { get: () => el.children.filter((child) => child.nodeType === 1).at(-1) },
      });
      if (tag === 'input') {
        let value = '';
        Object.defineProperty(el, 'value', { get: () => value, set: (next) => { value = String(next); } });
      }
      if (tag === 'select') {
        let selected;
        Object.defineProperty(el, 'value', {
          get: () => selected ?? el.children.find((option) => option.selected)?.value ??
            el.children.find((option) => !option.disabled)?.value ?? '',
          set: (value) => { selected = value; },
        });
      }
      return el;
    };
    f.view.deck = {};
    const toasts = f.element('div');
    f.identify('toasts', toasts);
    f.doc.body.append(toasts);
    return f;
  }

  const isInert = (el) => !!el && (!!el.inert || isInert(el.parentElement));
  const button = (root, label) => root.querySelectorAll('button').find((el) => el.textContent === label);
  const inputByLabel = (root, label) => root.querySelectorAll('input').find((el) => el.getAttribute('aria-label') === label);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  }
  const hosts = [
    { id: 'exit', name: '出口', host: 'exit.test', jumpHostId: 'hop' },
    { id: 'hop', name: '跳板 B', host: 'hop.test', jumpHostId: 'root' },
    { id: 'root', name: '跳板 A', host: 'root.test' },
    { id: 'direct', name: '直连', host: 'direct.test' },
    ...['spare1', 'spare2', 'spare3'].map((id) => ({ id, name: id, host: id + '.test' })),
  ];

  test('route picker adds on selection, switches to direct, and restores focus when clearing', async (t) => {
    const f = fixture(t);
    const { routePicker } = await loadRenderer()('pages/tunnel-route.js');
    let exit = 'direct';
    let blocked = ['spare3'];
    const changes = [];
    const fallback = f.element('button');
    f.doc.body.append(fallback);
    const picker = routePicker({
      hosts, hostId: () => exit, excludeIds: () => blocked,
      focusFallback: () => fallback.focus(), onChange: () => changes.push(picker.value()),
    });
    const { el } = picker;
    f.doc.body.append(el);
    const next = el.querySelector('select');
    const direct = el.querySelector('.check');
    const clear = button(el, '清空');
    const hint = el.querySelector('.tunnel-hop-empty.muted');
    const options = () => next.children.map(({ value }) => value);
    const choose = (id) => { next.value = id; next.emit('change'); };
    assert.equal(next.value, '');
    assert.equal(next.children[0].textContent, '选择中转主机（留空直连）');
    assert.equal(button(el, '添加中转'), undefined);
    assert.equal(direct.matches('.hidden'), true);
    assert.equal(hint.textContent, '当前未设置中转（直连出口主机）');
    assert.equal(clear.matches('.hidden'), true);
    assert.equal(options().includes('spare3'), false);
    assert.equal(options().includes('direct'), false);

    exit = 'exit';
    picker.update();
    assert.equal(hint.textContent, '未额外指定中转，将沿用出口主机跳板：跳板 A → 跳板 B');
    assert.equal(direct.matches('.hidden'), false);
    direct.input.checked = true;
    direct.input.emit('change');
    assert.equal(picker.direct(), true);
    assert.match(hint.textContent, /忽略其默认跳板/);
    exit = '';
    picker.update();
    assert.equal(hint.textContent, '当前未设置中转（直连或沿用各出口主机跳板）');

    choose('hop');
    assert.deepEqual(picker.value(), ['hop']);
    assert.equal(picker.direct(), false);
    assert.equal(el.querySelector('li').querySelector('span').textContent, '跳板 B（hop.test）');
    assert.equal(options().includes('hop'), false);
    assert.equal(next.value, '');
    assert.equal(next.children[0].textContent, '继续添加中转主机…');
    assert.equal(hint.matches('.hidden'), true);
    assert.equal(clear.matches('.hidden'), false);

    exit = 'hop';
    picker.update();
    assert.equal(picker.valid(), false);
    clear.emit('click');
    assert.deepEqual(changes, [[], ['hop'], []]);
    assert.equal(picker.valid(), true);
    assert.equal(next.value, '');
    assert.equal(f.doc.activeElement, next);
    assert.equal(hint.matches('.hidden'), false);
    assert.equal(hint.textContent, '未额外指定中转，将沿用出口主机跳板：跳板 A');

    for (const id of ['root', 'exit', 'direct', 'spare1', 'spare2']) choose(id);
    assert.equal(picker.value().length, 5);
    assert.equal(next.disabled, true);
    assert.equal(next.value, '');
    assert.equal(next.children.length, 1);
    assert.equal(next.children[0].textContent, '无可用中转主机');
    assert.equal(next.children[0].disabled, true);
    assert.equal(f.doc.activeElement, clear);
    exit = 'direct';
    blocked = hosts.map(({ id }) => id);
    clear.emit('click');
    assert.equal(next.disabled, true);
    assert.equal(next.children[0].textContent, '无可用中转主机');
    assert.equal(f.doc.activeElement, fallback);
  });

  test('the single tunnel editor starts with an empty choice and lets users clear an exit conflict', async (t) => {
    const f = fixture(t);
    const calls = [];
    f.view.deck.invoke = async (method, tunnel) => {
      assert.equal(method, 'cfg:saveTunnel');
      calls.push(tunnel);
      return tunnel;
    };
    const load = loadRenderer();
    const { S } = await load('store.js');
    S.local.cfg = { hosts, tunnels: [] };
    const { editTunnel } = await load('pages/tunnel-editor.js');
    editTunnel(null, { hostId: 'direct' });
    const creating = f.doc.querySelector('.modal');
    const newPicker = creating.querySelector('.tunnel-route-picker');
    assert.equal(newPicker.querySelector('select').value, '');
    assert.equal(newPicker.querySelector('option').textContent, '选择中转主机（留空直连）');
    assert.equal(inputByLabel(creating, '目标地址').value, '127.0.0.1');
    assert.equal(button(newPicker, '添加中转'), undefined);
    button(creating, '取消').emit('click');
    await flush();

    editTunnel({
      id: 'fixture', type: 'local', name: '转发', hostId: 'direct', viaHostIds: ['hop'],
      bindPort: 18888, destHost: 'localhost', destPort: 8888,
    });
    const editing = f.doc.querySelector('.modal');
    const host = editing.querySelector('select');
    const picker = editing.querySelector('.tunnel-route-picker');
    host.value = 'hop';
    host.emit('change');
    assert.equal(picker.querySelector('li').querySelector('span').textContent, '跳板 B（hop.test）');
    button(editing, '保存').emit('click');
    await flush();
    assert.deepEqual(calls, []);
    assert.equal(f.doc.activeElement, host);
    assert.match(f.doc.querySelector('.toast.error').textContent, /包含出口主机.*移除.*清空/);
    button(picker, '清空').emit('click');
    assert.equal(picker.querySelector('.tunnel-hop-empty').textContent, '未额外指定中转，将沿用出口主机跳板：跳板 A');
    button(editing, '保存').emit('click');
    await flush();
    assert.deepEqual(calls.map(({ hostId, viaHostIds }) => ({ hostId, viaHostIds })), [{ hostId: 'hop', viaHostIds: [] }]);
  });

  test('editor keeps real forwarding defaults and clears only untouched generated proxy credentials', async (t) => {
    const f = fixture(t);
    const load = loadRenderer();
    const { S } = await load('store.js');
    S.local.cfg = { hosts, tunnels: [] };
    const { editTunnel } = await load('pages/tunnel-editor.js');
    editTunnel(null, { type: 'remote' });
    const form = f.doc.querySelector('.modal');
    const dest = inputByLabel(form, '目标地址');
    assert.equal(dest.value, '127.0.0.1');
    assert.match(form.querySelector('.code').textContent, /127\.0\.0\.1:\?/);
    f.doc.querySelector('.modal-back').emit('mousedown');
    assert.equal(f.doc.querySelector('.modal'), form);

    const typeButton = (text) => form.querySelectorAll('button').find((el) => el.textContent.startsWith(text));
    const user = form.querySelectorAll('input').find((el) => el.getAttribute('placeholder') === '不填则无需认证');
    const pass = form.querySelectorAll('input').find((el) => el.getAttribute('type') === 'password');
    typeButton('反向代理').emit('click');
    assert.equal(user.value, 'deck');
    assert.equal(pass.value.length, 12);
    assert.equal(form.querySelector('.code').textContent.includes(pass.value), false);
    typeButton('代理').emit('click');
    assert.equal(user.value, '');
    assert.equal(pass.value, '');
    typeButton('反向代理').emit('click');
    user.value = 'fixture-user';
    user.emit('input');
    const generated = pass.value;
    typeButton('代理').emit('click');
    assert.equal(user.value, 'fixture-user');
    assert.equal(pass.value, generated);
  });

  test('editor compares its route to the applied snapshot and keeps wildcard listener addresses on save', async (t) => {
    const f = fixture(t);
    const calls = [];
    const gate = deferred();
    f.view.deck.invoke = async (_method, tunnel) => { calls.push(tunnel); await gate.promise; return tunnel; };
    const load = loadRenderer();
    const { S } = await load('store.js');
    S.local.cfg = { hosts, tunnels: [] };
    const { editTunnel } = await load('pages/tunnel-editor.js');
    const existing = { id: 'fixture', hostId: 'exit', type: 'local', direct: true, bindPort: 18700,
      bindHost: '::', destHost: '127.0.0.1', destPort: 8000, name: 'old' };
    S.local.state = { tunnels: [{ id: existing.id, status: 'running', appliedRoute: { hostId: 'exit', viaHostIds: [], direct: false } }] };
    editTunnel(existing, {}, { watch: (listener) => { listener('mid'); return () => {}; } });
    const form = f.doc.querySelector('.modal');
    const trace = form.querySelector('.tunnel-circuit');
    assert.equal(trace.getAttribute('data-flow'), 'off');
    const direct = form.querySelector('.tunnel-route-picker').querySelector('.check').input;
    direct.checked = false;
    direct.emit('change');
    assert.equal(trace.getAttribute('data-flow'), 'mid');
    direct.checked = true;
    direct.emit('change');
    const name = form.querySelectorAll('input').find((el) => el.value === 'old');
    name.value = 'new';
    button(form, '保存').emit('click');
    button(form, '保存').emit('click');
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bindHost, '::');
    assert.equal(calls[0].name, 'new');
    assert.equal(calls[0].direct, true);
    gate.resolve();
    await flush();
    editTunnel({ ...existing, bindHost: '*' });
    button(f.doc.querySelector('.modal'), '保存').emit('click');
    await flush();
    assert.equal(calls[1].bindHost, '*');
  });

  test('older remote cores cannot start a forced direct tunnel and lack the direct and browser controls', async (t) => {
    const f = fixture(t);
    const requests = [];
    f.view.deck.core = async (...args) => { requests.push(args); };
    const load = loadRenderer();
    const { S } = await load('store.js');
    S.remotes.old = { cfg: { hosts, tunnels: [] }, link: { info: { features: ['tunnel.route'] } } };
    const { editTunnel, startTunnel } = await load('pages/tunnel-editor.js');
    editTunnel(null, {}, undefined, 'old');
    const form = f.doc.querySelector('.modal');
    assert.doesNotMatch(form.textContent, /强制直连|浏览器打开/);
    await startTunnel({ id: 'fixture', hostId: 'exit', direct: true }, 'old');
    assert.deepEqual(requests, []);
    assert.match(f.doc.querySelector('.toast.error').textContent, /更新远程机器.*强制直连/);
  });

  test('IPv6 tunnel commands bracket forwarding endpoints and jump hosts, leaving the final SSH host bare', async (t) => {
    fixture(t);
    const { endpoint, routeHosts, sshCommand } = await loadRenderer()('pages/tunnel-route.js');
    const ipv6 = [
      { id: 'hop', host: '2001:db8::a', username: 'jump', port: 2222 },
      { id: 'exit', host: '[2001:db8::b]', username: 'dest', jumpHostId: 'hop' },
    ];
    const tunnel = { type: 'local', bindHost: '::1', bindPort: 8080, destHost: '[2001:db8::c]', destPort: 80, hostId: 'exit' };
    assert.equal(endpoint('::1', 8080), '[::1]:8080');
    assert.equal(sshCommand(tunnel, ipv6), 'ssh -N -L [::1]:8080:[2001:db8::c]:80 -J jump@[2001:db8::a]:2222 dest@2001:db8::b');
    const direct = { ...tunnel, direct: true };
    assert.deepEqual(routeHosts(direct, ipv6).map(({ id }) => id), ['exit']);
    assert.match(sshCommand(direct, ipv6), /-o ProxyJump=none -o ProxyCommand=none dest@2001:db8::b$/);
  });

  test('tunnel cards show IPv6 forwarding endpoints and use loopback copy links for wildcard listeners', async (t) => {
    const f = fixture(t);
    const copied = [];
    f.view.deck.invoke = async (method, text) => { assert.equal(method, 'clip:write'); copied.push(text); };
    f.view.deck.core = async (method) => { assert.equal(method, 'traffic.display'); return {}; };
    t.mock.method(globalThis, 'setInterval', () => 0);
    const load = loadRenderer();
    const { S } = await load('store.js');
    S.cfg = { hosts, tunnels: [
      { id: 'ipv6', name: 'IPv6', type: 'local', hostId: 'exit', bindHost: '::1', bindPort: 8080, destHost: '2001:db8::1', destPort: 80 },
      { id: 'wildcard', name: 'Wildcard', type: 'dynamic', hostId: 'exit', bindHost: '*', bindPort: 1080 },
    ] };
    S.state = { tunnels: S.cfg.tunnels.map(({ id }) => ({
      id, status: 'running', since: Date.now(), stats: { up: 0, down: 0, active: 0, total: 0 },
    })) };
    const { default: page } = await load('pages/tunnels.js');
    const root = f.element('div');
    f.doc.body.append(root);
    page.mount(root);
    page.show();
    const [ipv6, wildcard] = root.querySelectorAll('.card.item').filter((card) => card.hasAttribute('data-tunnel-id'));
    assert.match(ipv6.textContent, /\[::1\]:8080\[2001:db8::1\]:80/);
    const addresses = [ipv6, wildcard].map((card) => card.querySelector('.chip-copy'));
    assert.deepEqual(addresses.map((el) => el.getAttribute('title')), ['[::1]:8080', 'socks5h://127.0.0.1:1080']);
    for (const el of addresses) el.querySelector('button').emit('click', { stopPropagation() {} });
    await flush();
    assert.deepEqual(copied, ['[::1]:8080', 'socks5h://127.0.0.1:1080']);
  });

  test('structured batch definitions normalize optional names, ports and IPv6 and reject invalid fields', async (t) => {
    fixture(t);
    const { buildBatchTargets } = await loadRenderer()('pages/tunnel-batch.js');
    const first = { name: ' Notebook ', bindPort: ' 18888 ', destHost: ' notebook.test ', destPort: '008888' };
    const second = { name: ' ', bindPort: 80, destHost: ' [2001:db8::1] ', destPort: 65535 };
    assert.deepEqual(buildBatchTargets([first, second, { ...second, destHost: '::1' }]), [
      { name: 'Notebook', bindPort: 18888, destHost: 'notebook.test', destPort: 8888 },
      { name: '本地转发 80', bindPort: 80, destHost: '2001:db8::1', destPort: 65535 },
      { name: '本地转发 80', bindPort: 80, destHost: '::1', destPort: 65535 },
    ]);
    for (const bindPort of [-1, 0, 65536, '80.5', '1e2', '0x80', Infinity, '', [80]]) {
      assert.throws(() => buildBatchTargets([first, { ...second, bindPort }]), /目标 2：.*本机端口/);
    }
    for (const destPort of ['-1', '65536', '80.5', '', null]) {
      assert.throws(() => buildBatchTargets([{ ...first, destPort }]), /目标 1：.*目标端口/);
    }
    for (const destHost of ['host with spaces', 'http://host', 'user@host', 'host/path', '999.0.0.1', 'bad..name', '[plain]', '']) {
      assert.throws(() => buildBatchTargets([{ ...first, destHost }]), /目标 1：.*目标地址/);
    }
    assert.throws(() => buildBatchTargets([{ ...first, destHost: '2001:::1' }]), /IPv6 地址/);
    assert.throws(() => buildBatchTargets([]), /1–100/);
    assert.throws(() => buildBatchTargets(Array(101).fill(first)), /1–100/);
  });

  async function batchFixture(t, {
    checkPort = (port) => ({ free: port !== 30303, port }),
    saveBatch = (defs) => defs,
  } = {}) {
    const f = fixture(t);
    const calls = [];
    f.view.deck.core = async (method, { port }) => {
      assert.equal(method, 'net.checkPort');
      return checkPort(port);
    };
    f.view.deck.invoke = async (method, defs) => {
      assert.equal(method, 'cfg:batchTunnels');
      calls.push(defs);
      return saveBatch(defs);
    };
    const load = loadRenderer();
    const { S } = await load('store.js');
    S.local.cfg = { hosts, tunnels: [{ type: 'local', bindPort: 40404 }] };
    const { openTunnelBatch } = await load('pages/tunnel-batch.js');
    openTunnelBatch();
    const modal = f.doc.querySelector('.modal');
    const group = modal.querySelectorAll('input').find((input) => input.getAttribute('placeholder') === '如：实验室');
    group.value = '测试组';
    return {
      ...f, modal, calls,
      cards: (title) => modal.querySelectorAll('.tunnel-batch-route').filter((el) => el.querySelector('strong').textContent.startsWith(title + ' ')),
      notice: modal.querySelector('.err'),
      async submit() {
        button(modal, '创建本组').emit('click');
        await flush();
      },
    };
  }

  test('batch target cards expose dedicated labeled fields and focus the invalid input before submitting', async (t) => {
    const f = await batchFixture(t);
    const add = button(f.modal, '添加目标');
    const labels = ['名称（可选）', '本机端口', '目标地址（IP / 主机名）', '目标端口'];
    const cards = () => f.cards('目标');
    const fields = (index) => labels.map((label) => inputByLabel(cards()[index], label));
    assert.equal(f.modal.querySelector('textarea'), null);
    assert.equal(cards().length, 2);
    assert.equal(cards()[0].querySelector('strong').textContent, '目标 1');
    assert.deepEqual(cards()[0].querySelectorAll('label').map((el) => el.textContent), labels);
    assert.deepEqual(fields(0).map((el) => el.getAttribute('placeholder')), ['如：Jupyter，留空自动命名', '如：18888', null, '8888']);
    assert.equal(fields(0)[2].value, '127.0.0.1');
    assert.match(f.modal.textContent, /分组名称（必填）/);
    assert.deepEqual(fields(0).map((el) => el.matches('.mono')), [false, true, true, true]);
    assert.deepEqual(fields(0).map((el) => el.getAttribute('inputmode')), [null, 'numeric', null, 'numeric']);

    add.emit('click');
    assert.equal(cards().length, 3);
    assert.equal(f.doc.activeElement, fields(2)[0]);
    button(cards()[1], '移除目标').emit('click');
    assert.equal(cards()[1].querySelector('strong').textContent, '目标 2');
    button(cards()[1], '移除目标').emit('click');
    assert.equal(button(cards()[0], '移除目标').disabled, true);
    for (let i = 1; i < 100; i++) add.emit('click');
    assert.equal(add.disabled, true);
    assert.equal(cards().length, 100);
    add.emit('click');
    assert.equal(cards().length, 100);
    for (const card of cards().slice(2)) button(card, '移除目标').emit('click');
    assert.equal(add.disabled, false);

    const [, bind1, dest1, port1] = fields(0);
    const [name2, bind2, dest2, port2] = fields(1);
    bind1.value = '18888';
    dest1.value = 'localhost';
    port1.value = '8888';
    name2.value = '第二个服务';
    bind2.value = '18889';
    dest2.value = '';
    port2.value = '8889';
    await f.submit();
    assert.equal(f.notice.textContent, '目标 2：请填写目标地址');
    assert.equal(f.notice.matches('.hidden'), false);
    assert.equal(f.doc.activeElement, dest2);
    assert.equal(dest2.matches('.motion-shake'), true);
    assert.deepEqual(f.calls, []);

    dest2.value = '[::1]';
    bind2.value = bind1.value;
    await f.submit();
    assert.equal(f.notice.textContent, '目标 2：本机端口冲突：18888');
    assert.equal(f.doc.activeElement, bind2);
    assert.equal(bind2.matches('.motion-shake'), true);
    bind2.value = '40404';
    await f.submit();
    assert.match(f.notice.textContent, /^目标 2：本机端口冲突/);
    assert.equal(f.doc.activeElement, bind2);
    bind1.value = '40404';
    await f.submit();
    assert.equal(f.notice.textContent, '目标 1：本机端口冲突：40404');
    assert.equal(f.doc.activeElement, bind1);
    assert.deepEqual(f.calls, []);
    bind1.value = '18888';
    bind2.value = '30303';
    await f.submit();
    assert.match(f.notice.textContent, /^目标 2：本机端口不可用/);
    assert.equal(bind2.matches('.motion-shake'), true);
    bind2.value = '18889';
    const auto = f.modal.querySelectorAll('.check').find((el) => el.textContent === '启动时自动建立');
    assert.equal(!!auto.input.checked, false);
    auto.input.checked = true;
    f.modal.querySelectorAll('select').find((el) => el.getAttribute('aria-label') === '浏览器打开').value = 'https';
    await f.submit();
    assert.ok(f.calls[0].every((def) => def.autoStart && def.openScheme === 'https'));
    assert.deepEqual(f.calls[0].map(({ name, bindPort, destHost, hostId, viaHostIds }) => ({ name, bindPort, destHost, hostId, viaHostIds })), [
      { name: '本地转发 18888', bindPort: 18888, destHost: 'localhost', hostId: 'exit', viaHostIds: [] },
      { name: '第二个服务', bindPort: 18889, destHost: '::1', hostId: 'exit', viaHostIds: [] },
    ]);
  });

  function fillTargets(f) {
    return f.cards('目标').map((row, index) => {
      const bind = inputByLabel(row, '本机端口');
      bind.value = String(18888 + index);
      inputByLabel(row, '目标地址（IP / 主机名）').value = 'localhost';
      inputByLabel(row, '目标端口').value = '8888';
      return bind;
    });
  }

  test('batch form locks through deferred checks and save, then unlocks before focusing a blocked port', async (t) => {
    const probe = deferred();
    const commit = deferred();
    const f = await batchFixture(t, {
      checkPort: async (port) => {
        await probe.promise;
        return { free: port !== 18889, port };
      },
      saveBatch: async (defs) => {
        await commit.promise;
        return defs;
      },
    });
    const [first, second] = fillTargets(f);
    const add = button(f.modal, '添加目标');
    const remove = button(f.cards('目标')[0], '移除目标');
    const switchMode = button(f.modal, '同目标 → 多中转路线');
    await f.submit();
    for (const control of [first, second, add, remove, switchMode, ...f.modal.querySelectorAll('select')]) {
      assert.equal(isInert(control), true);
    }
    assert.equal(isInert(button(f.modal, '取消')), false);
    switchMode.emit('click');
    add.emit('click');
    remove.emit('click');
    assert.equal(switchMode.getAttribute('aria-pressed'), 'false');
    assert.equal(f.cards('目标').length, 2);
    assert.deepEqual(f.calls, []);
    probe.resolve();
    await flush();
    for (const control of [first, second, add, remove, switchMode]) {
      assert.equal(isInert(control), false);
    }
    assert.equal(f.notice.textContent, '目标 2：本机端口不可用：18889');
    assert.equal(f.doc.activeElement, second);
    assert.equal(second.matches('.motion-shake'), true);

    second.value = '18890';
    await f.submit();
    assert.equal(f.calls.length, 1);
    assert.equal(isInert(first), true);
    assert.equal(isInert(switchMode), true);
    assert.equal(isInert(button(f.modal, '取消')), false);
    commit.resolve();
    await flush();
    assert.equal(f.doc.querySelector('.modal'), null);
  });

  test('canceling a batch during port probes closes the dialog and prevents submission', async (t) => {
    const probe = deferred();
    const checked = [];
    const f = await batchFixture(t, {
      checkPort: async (port) => {
        checked.push(port);
        await probe.promise;
        return { free: true, port };
      },
    });
    fillTargets(f);
    await f.submit();
    assert.deepEqual(checked, [18888, 18889]);
    button(f.modal, '取消').emit('click');
    await flush();
    assert.equal(f.doc.querySelector('.modal'), null);
    probe.resolve();
    await flush();
    assert.deepEqual(f.calls, []);
    assert.equal(f.notice.matches('.hidden'), true);
  });

  test('route batch compares effective legacy routes and lets an explicit first hop override its legacy jump', async (t) => {
    const f = await batchFixture(t);
    button(f.modal, '同目标 → 多中转路线').emit('click');
    const [left, right] = f.cards('路线');
    const layout = left.parentElement.parentElement.parentElement;
    assert.deepEqual(layout.children[0].querySelectorAll('label').map((el) => el.textContent), ['目标地址（IP / 主机名）', '目标端口']);
    assert.equal(inputByLabel(layout.children[0], '目标地址（IP / 主机名）').value, '127.0.0.1');
    for (const card of [left, right]) {
      const remove = button(card, '移除路线');
      assert.equal(remove.disabled, true);
      remove.emit('click');
    }
    assert.equal(f.cards('路线').length, 2);
    inputByLabel(layout.children[0], '目标地址（IP / 主机名）').value = 'localhost';
    inputByLabel(layout.children[0], '目标端口').value = '8888';
    inputByLabel(left, '本机端口').value = '18888';
    inputByLabel(right, '本机端口').value = '18889';
    const exit = right.querySelector('select');
    assert.equal(exit.value, 'hop');
    exit.value = 'exit';
    exit.emit('change');
    const picker = right.querySelector('.tunnel-route-picker');
    const next = picker.querySelector('select');
    await f.submit();
    assert.match(f.notice.textContent, /^路线 2：请选择不同的中转路线/);
    for (const id of ['root', 'hop']) {
      next.value = id;
      next.emit('change');
    }
    await f.submit();
    assert.match(f.notice.textContent, /^路线 2：请选择不同的中转路线/);
    assert.deepEqual(f.calls, []);
    button(picker, '清空').emit('click');
    next.value = 'hop';
    next.emit('change');
    await f.submit();
    assert.deepEqual(f.calls[0].map(({ hostId, viaHostIds }) => ({ hostId, viaHostIds })), [
      { hostId: 'exit', viaHostIds: [] }, { hostId: 'exit', viaHostIds: ['hop'] },
    ]);
  });
}

// Track C
{
  const assert = require('node:assert/strict');
  const { readFileSync } = require('node:fs');
  const { join, posix } = require('node:path');
  const { test } = require('node:test');
  const { environment } = require('./ui-motion-fixture');

  const ports = { bindPort: 8080, destHost: 'localhost', destPort: 80 };
  const hosts = ['east', 'west', 'hops'].map((id) => ({ id, host: id + '.test' }));
  const initialMembers = [
    { id: 'a', type: 'local', group: 'Lab', name: 'alpha', hostId: 'east', viaHostIds: ['hops'], autoStart: true, openScheme: 'http', ...ports },
    { id: 'b', type: 'dynamic', group: 'Lab', name: 'beta', hostId: 'west', autoStart: false, proxyUser: 'fixture-user', hasProxyPass: true, bindPort: 9000 },
    { id: 'c', type: 'local', group: 'Lab', name: 'gamma', hostId: 'west', ...ports },
    { id: 'd', type: 'dynamic', group: 'Lab', name: 'delta', hostId: 'west', bindPort: 9001 },
    { id: 'other', type: 'local', group: 'Other', hostId: 'east', ...ports },
    { id: 'loose', type: 'local', hostId: 'east', ...ports },
  ];
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const liveDialogs = (f) => f.doc.body.querySelectorAll('.modal');
  const button = (root, text) => root.querySelectorAll('button').find((node) => node.textContent === text);
  const byLabel = (root, tag, label) => root.querySelectorAll(tag).find((node) => node.getAttribute('aria-label') === label);
  let groupFixtureId = 0;

  function groupModules() {
    const urls = new Map();
    const fixtureId = ++groupFixtureId;
    function rendererUrl(file) {
      if (!urls.has(file)) {
        const body = readFileSync(join(__dirname, '..', 'src', 'renderer', 'js', file), 'utf8')
          .replace(/from '(\.[^']+)'/g, (_all, specifier) => 'from ' + JSON.stringify(rendererUrl(posix.normalize(posix.join(posix.dirname(file), specifier)))));
        urls.set(file, 'data:text/javascript;base64,' + Buffer.from('// group fixture ' + fixtureId + '\n' + body).toString('base64'));
      }
      return urls.get(file);
    }
    return (entry) => import(rendererUrl(entry));
  }

  async function groupFixture(t, { target = 'local', features = [], stop, onSave, onDelete } = {}) {
    const f = environment(t);
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    globalThis.HTMLElement = globalThis.Element;
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'HTMLElement', previous);
      else delete globalThis.HTMLElement;
    });
    f.doc.createElement = (tag) => {
      const node = f.element(tag);
      node.prepend = (child) => node.insertBefore(child, node.children[0] || null);
      return node;
    };
    const calls = [];
    const toasts = f.element('div');
    f.identify('toasts', toasts);
    f.doc.body.append(toasts);
    let definitions = structuredClone(initialMembers);
    let liveStatuses = { a: 'running', b: 'reconnecting', c: 'starting', d: 'stopped', other: 'running', loose: 'stopped' };
    const config = () => ({ hosts, tunnels: structuredClone(definitions) });
    const snapshot = () => ({ tunnels: Object.entries(liveStatuses).map(([id, status]) => ({ id, status })) });
    const update = (def) => { definitions = definitions.map((tunnel) => tunnel.id === def.id ? { ...tunnel, ...def } : tunnel); };
    const remove = (ids) => { definitions = definitions.filter(({ id }) => !ids.includes(id)); };
    async function invoke(machine, method, params) {
      if (method === 'state.get') return snapshot();
      if (method === 'cfg.get') return config();
      calls.push([machine, method, structuredClone(params)]);
      switch (method) {
        case 'tunnel.start': setLiveStatus(params.id, 'running'); return { status: 'running' };
        case 'tunnel.stop':
          await stop?.(params.id);
          setLiveStatus(params.id, 'stopped');
          return true;
        case 'cfg.batchUpdateTunnels':
          params[0].forEach(update);
          return params[0].map(({ id }) => definitions.find((member) => member.id === id));
        case 'cfg.saveTunnel':
          await onSave?.(params[0]);
          update(params[0]);
          return params[0];
        case 'cfg.batchDeleteTunnels':
          remove(params[0]);
          return { deleted: params[0].length, ids: params[0] };
        case 'cfg.deleteTunnel':
          await onDelete?.(params[0]);
          remove(params);
          return true;
        default: throw new Error('Unexpected group fixture method ' + method);
      }
    }
    f.view.deck = {
      invoke: (name, ...args) => invoke('local', name.replace('cfg:', 'cfg.'), args),
      core: (name, args) => name === 'remote.call' ? invoke(args.id, args.method, args.params) : invoke('local', name, args),
    };
    const load = groupModules();
    const { S, notify } = await load('store.js');
    S.target = target;
    if (target !== 'local') S.remotes[target] = { link: { info: { features } } };
    S.cfg = config();
    S.state = snapshot();
    const { matchesTunnel, mountTunnelGroups } = await load('pages/tunnel-groups.js');
    const root = f.element('div');
    f.doc.body.append(root);
    const groups = mountTunnelGroups(root, ({ id }) => {
      const card = f.element('article');
      card.setAttribute('data-tunnel-id', id);
      return card;
    }, () => {});
    let hostFilter = '';
    let runningOnly = false;
    const paintFilter = () => {
      const host = hostFilter;
      const running = runningOnly;
      groups.filter((id, tunnel, states) => matchesTunnel(tunnel, states.get(id)?.status, host, running), { hostId: host, runningOnly: running });
    };
    const setFilter = (host, running = false) => { hostFilter = host; runningOnly = running; paintFilter(); };
    groups.configure(S.cfg.tunnels, target, false);
    groups.update(new Map(S.state.tunnels.map((state) => [state.id, state])), new Map());
    paintFilter();
    const lab = root.children[0].querySelector('.tunnel-group-actions');
    const loose = root.children.at(-1).querySelector('.tunnel-group-actions');
    const changeMembership = (fn) => {
      definitions = fn(definitions);
      S.cfg = config();
      groups.configure(S.cfg.tunnels, target, true);
      paintFilter();
      notify('cfg');
    };
    const selectValue = (select, value) => { select.value = value; select.emit('change'); };
    const editForm = async () => {
      button(lab, '编辑本组').emit('click');
      await tick();
      const dialog = liveDialogs(f)[0];
      assert.ok(dialog, toasts.textContent || 'missing dialog');
      const exit = byLabel(dialog, 'select', '出口主机');
      const scheme = byLabel(dialog, 'select', '浏览器打开（仅本地转发）');
      // The common element stub does not auto-select options on append.
      exit.value = '';
      scheme.value = 'keep';
      return { dialog, exit, scheme, restart: dialog.querySelector('.check') };
    };
    const syncRuntime = () => {
      S.state = snapshot();
      groups.update(new Map(S.state.tunnels.map((state) => [state.id, state])), new Map());
      paintFilter();
      notify('state');
    };
    const setLiveStatus = (id, status) => { liveStatuses = { ...liveStatuses, [id]: status }; syncRuntime(); };
    return { ...f, calls, lab, loose, toasts, S, notify, selectValue, editForm, changeMembership, config, load, setFilter, setLiveStatus };
  }

  test('group patch keeps untouched definitions, edits browser protocol only on local forwards, and validates every route', async (t) => {
    const f = await groupFixture(t);
    const { applyGroupPatch } = await f.load('pages/tunnel-group-edit.js');
    const originals = structuredClone(initialMembers.slice(0, 2));
    assert.deepEqual(applyGroupPatch(originals, {}, hosts), { changed: [], updated: [] });
    assert.deepEqual(applyGroupPatch(originals, { group: ' Lab ', hostId: '' }, hosts).changed, []);
    const patch = applyGroupPatch(originals, { group: ' New ', openScheme: 'https' }, hosts);
    assert.deepEqual(patch.changed, [{ id: 'a', group: 'New', openScheme: 'https' }, { id: 'b', group: 'New' }]);
    assert.deepEqual(patch.updated, [{ ...originals[0], group: 'New', openScheme: 'https' }, { ...originals[1], group: 'New' }]);
    assert.deepEqual(originals, initialMembers.slice(0, 2));
    assert.deepEqual(applyGroupPatch(originals, { group: '', viaHostIds: [], openScheme: '', autoStart: false }, hosts).changed,
      [{ id: 'a', group: '', viaHostIds: [], openScheme: '', autoStart: false }, { id: 'b', group: '' }]);
    assert.throws(() => applyGroupPatch(originals, { viaHostIds: ['west'] }, hosts), /beta.*中转链不能包含出口主机/);
    assert.throws(() => applyGroupPatch(originals, { hostId: 'hops' }, hosts), /alpha.*中转链不能包含出口主机/);
    assert.throws(() => applyGroupPatch(originals, { viaHostIds: ['hops', 'hops'] }, hosts), /重复主机/);
    assert.throws(() => applyGroupPatch(originals, { viaHostIds: ['missing'] }, hosts), /中转主机不存在/);
    assert.throws(() => applyGroupPatch(originals, { hostId: 'missing' }, hosts), /出口主机不存在/);
  });

  test('group edit stays busy through the dialog, blocks no-op writes, and sends minimal route patches with restart disabled', async (t) => {
    const f = await groupFixture(t);
    for (const group of [f.lab, f.loose]) {
      assert.ok(button(group, '编辑本组'));
      assert.ok(button(group, '删除本组').matches('.danger'));
    }
    const { dialog, exit, restart } = await f.editForm();
    assert.match(dialog.textContent, /批量修改分组「Lab」（共 4 条）/);
    assert.equal(restart.matches('.hidden'), true);
    assert.equal(f.lab.querySelectorAll('button').every((node) => node.disabled), true);
    button(f.lab, '编辑本组').emit('click');
    button(f.lab, '删除本组').emit('click');
    assert.equal(liveDialogs(f).length, 1);
    button(dialog, '保存').emit('click');
    await tick();
    assert.match(dialog.querySelector('.err').textContent, /未修改任何项/);
    assert.deepEqual(f.calls, []);

    const via = byLabel(dialog, 'div', '中转主机');
    button(via, '统一指定').emit('click');
    assert.equal(restart.matches('.hidden'), true);
    button(dialog, '保存').emit('click');
    await tick();
    assert.match(dialog.querySelector('.err').textContent, /请至少添加一台中转主机，或选择清空/);
    assert.deepEqual(f.calls, []);
    button(via, '保持不变').emit('click');

    f.selectValue(exit, 'west');
    assert.equal(restart.matches('.hidden'), false);
    assert.equal(restart.input.checked, true);
    restart.input.checked = false;
    button(dialog, '保存').emit('click');
    button(dialog, '保存').emit('click');
    await tick();
    assert.deepEqual(f.calls, [['local', 'cfg.batchUpdateTunnels', [[{ id: 'a', hostId: 'west' }], { restartRoutes: false, expectedGroup: 'Lab' }]]]);
    assert.equal(liveDialogs(f).length, 0);
    assert.equal(button(f.lab, '删除本组').disabled, false);
    assert.match(f.toasts.textContent, /已更新 1 条隧道/);

    button(f.loose, '编辑本组').emit('click');
    const ungrouped = liveDialogs(f)[0];
    assert.match(ungrouped.textContent, /批量修改「未分组」（共 1 条）/);
    button(ungrouped, '取消').emit('click');
    await tick();
    assert.equal(button(f.loose, '编辑本组').disabled, false);
  });

  test('legacy group edit discloses route restart and reports how many individual saves completed', async (t) => {
    const f = await groupFixture(t, {
      target: 'old-core', features: ['tunnel.route'],
      onSave(member) { if (member.id === 'b') throw new Error('fixture rejected save'); },
    });
    const { dialog, exit, restart } = await f.editForm();
    f.selectValue(exit, 'hops');
    assert.equal(restart.input.disabled, true);
    assert.equal(restart.input.checked, true);
    assert.match(dialog.textContent, /会自动重启路线有变更的运行中隧道/);
    f.selectValue(exit, '');
    const group = byLabel(dialog, 'input', '分组名称');
    group.value = 'Merged';
    group.emit('input');
    button(dialog, '保存').emit('click');
    await tick();
    assert.deepEqual(f.calls.map(([target, method, params]) => [target, method, params[0].id, params[1]]), [
      ['old-core', 'cfg.saveTunnel', 'a', {}], ['old-core', 'cfg.saveTunnel', 'b', {}],
    ]);
    assert.deepEqual(f.calls[0][2][0], { ...initialMembers[0], group: 'Merged' });
    assert.deepEqual(f.calls[1][2][0], { ...initialMembers[1], group: 'Merged' });
    assert.match(dialog.querySelector('.err').textContent, /已更新 1\/4 条.*beta.*fixture rejected save/);
    assert.equal(button(f.lab, '编辑本组').disabled, true);
    button(dialog, '取消').emit('click');
    await tick();
    assert.equal(button(f.lab, '编辑本组').disabled, false);
  });

  test('legacy group edits block route-option changes when the target lacks route support', async (t) => {
    const f = await groupFixture(t, { target: 'old-core' });
    const { dialog } = await f.editForm();
    const group = byLabel(dialog, 'input', '分组名称');
    group.value = '';
    group.emit('input');
    button(dialog, '保存').emit('click');
    await tick();
    assert.match(dialog.querySelector('.err').textContent, /请更新远程机器上的 Soleil/);
    assert.deepEqual(f.calls, []);
    button(dialog, '取消').emit('click');
    await tick();
  });

  for (const modern of [true, false]) {
    test(`group delete waits for every active stop before ${modern ? 'atomic' : 'legacy'} deletion`, async (t) => {
      const releases = new Map();
      const f = await groupFixture(t, {
        target: 'remote-fixture', features: modern ? ['tunnel.route', 'tunnel.groupBatch'] : ['tunnel.route'],
        stop(id) { return new Promise((resolve) => releases.set(id, resolve)); },
      });
      button(f.lab, '删除本组').emit('click');
      const confirm = liveDialogs(f)[0];
      assert.match(confirm.textContent, /Lab.*全部 4 条隧道，其中 3 条正在运行、连接或等待重连/);
      assert.match(confirm.textContent, /操作无法撤销，不影响其他分组/);
      assert.equal(button(confirm, '删除本组').matches('.solid-danger'), true);
      assert.equal(button(f.lab, '编辑本组').disabled, true);
      assert.deepEqual(f.calls, []);
      button(confirm, '删除本组').emit('click');
      await tick();
      const stopCalls = ['a', 'b', 'c'].map((id) => ['remote-fixture', 'tunnel.stop', { id, expectedGroup: 'Lab' }]);
      assert.deepEqual(f.calls, stopCalls);
      assert.equal(button(f.lab, '删除本组').disabled, true);
      button(f.lab, '删除本组').emit('click');
      releases.get('c')();
      releases.get('a')();
      await tick();
      assert.deepEqual(f.calls, stopCalls);
      releases.get('b')();
      await tick();
      const deletes = modern
        ? [['remote-fixture', 'cfg.batchDeleteTunnels', [['a', 'b', 'c', 'd'], { expectedGroup: 'Lab' }]]]
        : ['a', 'b', 'c', 'd'].map((id) => ['remote-fixture', 'cfg.deleteTunnel', [id]]);
      assert.deepEqual(f.calls, [...stopCalls, ...deletes]);
      assert.deepEqual(f.config().tunnels.map((member) => member.id), ['other', 'loose']);
      assert.match(f.toasts.textContent, /已删除 4 条隧道/);
    });
  }

  test('group delete reports failed stops and leaves configuration intact', async (t) => {
    const f = await groupFixture(t, { stop(id) { if (id === 'b') throw new Error('fixture stop refused'); } });
    button(f.lab, '删除本组').emit('click');
    button(liveDialogs(f)[0], '删除本组').emit('click');
    await tick();
    assert.deepEqual(f.calls.map((entry) => entry[1]), ['tunnel.stop', 'tunnel.stop', 'tunnel.stop']);
    assert.deepEqual(f.config().tunnels, initialMembers);
    assert.match(f.toasts.textContent, /已停止 2 条.*beta.*fixture stop refused/);
    assert.equal(button(f.lab, '删除本组').disabled, false);
  });

  test('group delete rejects changed membership during pending stops and a switched target during confirmation', async (t) => {
    let finish;
    const gate = new Promise((resolve) => { finish = resolve; });
    const f = await groupFixture(t, { stop() { return gate; } });
    button(f.lab, '删除本组').emit('click');
    button(liveDialogs(f)[0], '删除本组').emit('click');
    await tick();
    f.changeMembership((definitions) => definitions.map((member) => member.id === 'd' ? { ...member, group: 'Other' } : member));
    finish();
    await tick();
    assert.deepEqual(f.calls.map((entry) => entry[1]), ['tunnel.stop', 'tunnel.stop', 'tunnel.stop']);
    assert.match(f.toasts.textContent, /本组成员已变更/);

    button(f.lab, '删除本组').emit('click');
    f.S.target = 'another-machine';
    f.notify('target');
    f.S.target = 'local';
    f.notify('target');
    button(liveDialogs(f)[0], '删除本组').emit('click');
    await tick();
    assert.equal(f.calls.length, 3);
    assert.match(f.toasts.textContent, /当前机器已切换/);
  });

  test('legacy group delete reports a partial write and leaves remaining and unrelated definitions in place', async (t) => {
    const f = await groupFixture(t, { target: 'old-core', onDelete(id) { if (id === 'b') throw new Error('fixture delete refused'); } });
    button(f.lab, '删除本组').emit('click');
    button(liveDialogs(f)[0], '删除本组').emit('click');
    await tick();
    assert.deepEqual(f.calls.filter((entry) => entry[1] === 'cfg.deleteTunnel'), [
      ['old-core', 'cfg.deleteTunnel', ['a']], ['old-core', 'cfg.deleteTunnel', ['b']],
    ]);
    assert.deepEqual(f.config().tunnels.map(({ id }) => id), ['b', 'c', 'd', 'other', 'loose']);
    assert.match(f.toasts.textContent, /已确认删除 1\/4 条.*beta.*fixture delete refused/);
  });

  test('legacy group deletion rechecks later members after an earlier delete', async (t) => {
    const f = await groupFixture(t, { target: 'old-core', onDelete(id) {
      if (id === 'a') f.setLiveStatus('b', 'running');
    } });
    button(f.lab, '删除本组').emit('click');
    button(liveDialogs(f)[0], '删除本组').emit('click');
    await tick();
    assert.deepEqual(f.calls.filter((entry) => entry[1] === 'cfg.deleteTunnel'), [
      ['old-core', 'cfg.deleteTunnel', ['a']],
    ]);
    assert.deepEqual(f.config().tunnels.map(({ id }) => id), ['b', 'c', 'd', 'other', 'loose']);
    assert.match(f.toasts.textContent, /确认删除 1\/4 条.*beta.*重新启动/);
  });

  test('a host filter limits group start, stop and edits to the visible members', async (t) => {
    const f = await groupFixture(t);
    f.setFilter('west');
    assert.match(f.lab.parentElement.textContent, /已筛选 3\/4 条/);
    button(f.lab, '启动本组').emit('click');
    button(f.lab, '启动本组').emit('click');
    await tick();
    assert.deepEqual(f.calls, [['local', 'tunnel.start', { id: 'd', expectedGroup: 'Lab', expectedHostId: 'west' }]]);
    button(f.lab, '停止本组').emit('click');
    await tick();
    assert.deepEqual(f.calls.length, 1, 'stopping a group asks first');
    assert.match(liveDialogs(f)[0].textContent, /将停止本组 3 条隧道/);
    button(liveDialogs(f)[0], '停止本组').emit('click');
    await tick();
    assert.deepEqual(f.calls.slice(1), ['b', 'c', 'd'].map((id) => ['local', 'tunnel.stop', { id, expectedGroup: 'Lab', expectedHostId: 'west' }]));
    const { dialog } = await f.editForm();
    assert.match(dialog.getAttribute('aria-label'), /当前筛选的 3 条/);
    assert.match(dialog.textContent, /其余 1 条隐藏隧道不受影响/);
    button(byLabel(dialog, 'div', '中转主机'), '强制直连（忽略出口主机跳板）').emit('click');
    button(dialog, '保存').emit('click');
    await tick();
    assert.deepEqual(f.calls.at(-1), ['local', 'cfg.batchUpdateTunnels', [
      ['b', 'c', 'd'].map((id) => ({ id, direct: true })), { restartRoutes: true, expectedGroup: 'Lab', expectedHostId: 'west' },
    ]]);
    assert.deepEqual(f.config().tunnels[0], initialMembers[0]);
    assert.deepEqual(f.config().tunnels.slice(1, 4).map(({ direct }) => direct), [true, true, true]);
  });

  test('filtered deletion retains the host and confirmed IDs after its own stop', async (t) => {
    const target = 'remote-fixture';
    const f = await groupFixture(t, { target, features: ['tunnel.groupBatch', 'tunnel.groupScope'] });
    f.setFilter('east', true);
    assert.match(f.lab.parentElement.textContent, /已筛选 1\/4 条/);
    button(f.lab, '删除本组').emit('click');
    const confirm = liveDialogs(f)[0];
    assert.match(confirm.getAttribute('aria-label'), /当前筛选的 1 条/);
    assert.match(confirm.textContent, /其余 3 条隐藏隧道不受影响/);
    button(confirm, '删除本组').emit('click');
    await tick();
    assert.deepEqual(f.calls, [
      [target, 'tunnel.stop', { id: 'a', expectedGroup: 'Lab', expectedHostId: 'east', expectedRunning: true }],
      [target, 'cfg.batchDeleteTunnels', [['a'], { expectedGroup: 'Lab', expectedHostId: 'east' }]],
    ]);
    assert.deepEqual(f.config().tunnels, initialMembers.slice(1));
  });

  test('older remote cores block filtered group actions and keep the unfiltered controls available', async (t) => {
    const f = await groupFixture(t, { target: 'old-core', features: ['tunnel.route', 'tunnel.groupBatch'] });
    f.setFilter('west');
    for (const action of ['启动本组', '停止本组', '编辑本组', '删除本组']) {
      button(f.lab, action).emit('click');
      await tick();
    }
    assert.equal(liveDialogs(f).length, 0);
    assert.deepEqual(f.calls, []);
    assert.match(f.toasts.textContent, /请更新远程机器.*筛选后的隧道/);
    f.setFilter('');
    await f.editForm();
  });

  test('an open group action rejects a changed filter or a runtime change that hides the selected members', async (t) => {
    const f = await groupFixture(t);
    f.setFilter('west');
    const { dialog } = await f.editForm();
    const group = byLabel(dialog, 'input', '分组名称');
    group.value = 'Renamed';
    group.emit('input');
    f.setFilter('east');
    f.setFilter('west');
    button(dialog, '保存').emit('click');
    await tick();
    assert.match(dialog.querySelector('.err').textContent, /已变更/);
    button(dialog, '取消').emit('click');
    await tick();
    assert.deepEqual(f.calls, []);

    f.setFilter('', true);
    button(f.lab, '删除本组').emit('click');
    const confirm = liveDialogs(f)[0];
    f.setLiveStatus('a', 'stopped');
    f.setLiveStatus('d', 'running');
    button(confirm, '删除本组').emit('click');
    await tick();
    assert.deepEqual(f.calls, []);
    assert.match(f.toasts.textContent, /筛选范围内的隧道已变更/);
    assert.deepEqual(f.config().tunnels, initialMembers);
  });

  test('pending route labels are derived from the actual active route until a stop or restart', async (t) => {
    const f = await groupFixture(t);
    const { liveTunnelRoute } = await f.load('pages/tunnels.js');
    const saved = { ...initialMembers[0], hostId: 'west', viaHostIds: [] };
    const appliedRoute = { hostId: 'east', viaHostIds: ['hops'] };
    const exit = hosts.find((host) => host.id === 'west');
    for (const status of ['running', 'reconnecting', 'starting']) {
      const shown = liveTunnelRoute(saved, { status, appliedRoute }, hosts);
      assert.deepEqual(shown.chain.map(({ id }) => id), ['hops', 'east']);
      assert.equal(shown.next, exit.host);
    }
    assert.deepEqual(liveTunnelRoute(saved, { status: 'stopped', appliedRoute }, hosts), { chain: [exit], next: '' });
    assert.deepEqual(liveTunnelRoute(saved, { status: 'running' }, hosts), { chain: [exit], next: '' });
    const hostWithDefaultHop = { ...exit, jumpHostId: 'hops' };
    const currentHosts = hosts.map((host) => host.id === exit.id ? hostWithDefaultHop : host);
    const direct = { ...saved, direct: true };
    const earlier = { status: 'running', appliedRoute: { hostId: 'west', viaHostIds: [] } };
    assert.deepEqual(liveTunnelRoute(direct, earlier, currentHosts).chain.map(({ id }) => id), ['hops', 'west']);
    assert.equal(liveTunnelRoute(direct, earlier, currentHosts).next, 'west.test');
  });
}
