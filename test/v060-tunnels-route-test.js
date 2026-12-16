// @ts-check
'use strict';
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const net = require('node:net');
const { join, posix } = require('node:path');
const { test } = require('node:test');
const { Pool } = require('../src/core/pool');
const { Tunnel } = require('../src/core/tunnels');
const { ConfigStore } = require('../src/shared/configstore');
const { startFakeSshd } = require('./fake-sshd');
const { mkTmp } = require('./tmp');
const { environment } = require('./ui-motion-fixture');

const LOOPBACK = '127.0.0.1';
const ROUTE_TIMEOUT = { timeout: 15000 };

async function localNetwork(t, ids) {
  const password = randomBytes(16).toString('hex');
  const root = mkTmp('v060-route');
  const hosts = new Map();
  const servers = new Map();
  const pinned = new Map();
  const handshakes = new Map(ids.map((id) => [id, 0]));
  const forwards = new Map(ids.map((id) => [id, []]));
  const allowed = new Map(ids.map((id) => [id, new Set()]));
  const pool = new Pool({
    host: (id) => hosts.get(id),
    knownHost(address) {
      const match = pinned.get(address);
      assert.ok(match, 'only pinned fixture endpoints may connect');
      handshakes.set(match.id, handshakes.get(match.id) + 1);
      return match.hostKey;
    },
    touchState() {},
  });
  const tunnels = [];
  const accepted = new Set();
  const echo = net.createServer((socket) => {
    accepted.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => accepted.delete(socket));
    socket.pipe(socket);
  });
  t.after(async () => {
    for (const tunnel of tunnels) tunnel.stop();
    const closed = [...pool.connections].map((connection) => once(connection, 'close'));
    pool.closeAll();
    for (const socket of accepted) socket.destroy();
    for (const server of servers.values()) server.close();
    const echoClosed = echo.listening ? once(echo, 'close') : null;
    echo.close();
    await Promise.all([...closed, echoClosed]);
  });
  echo.listen(0, LOOPBACK);
  await once(echo, 'listening');
  const address = echo.address();
  assert.ok(address && typeof address === 'object');
  const destination = address.port;
  for (const id of ids) {
    const server = await startFakeSshd({
      sftpRoot: root, sftp: false, password,
      fixture: {
        allowForward({ destIP, destPort }) {
          forwards.get(id).push(destPort);
          return destIP === LOOPBACK && allowed.get(id).has(destPort);
        },
      },
    });
    servers.set(id, server);
    pinned.set(`${LOOPBACK}:${server.port}`, { id, hostKey: server.hostKey });
    hosts.set(id, {
      id, name: id, host: LOOPBACK, port: server.port, username: 'tester', auth: 'password', password,
      keepalive: 0, readyTimeout: 5,
    });
  }
  return {
    pool, hosts, handshakes, forwards, destination,
    port: (id) => id === 'echo' ? destination : servers.get(id).port,
    allow(from, ...to) {
      for (const id of to) allowed.get(from).add(this.port(id));
    },
    tunnel(id, hostId, viaHostIds) {
      const tunnel = new Tunnel({ pool, touchState() {} }, {
        id, name: id, type: 'local', bindHost: LOOPBACK, bindPort: 0, hostId, viaHostIds,
        destHost: LOOPBACK, destPort: destination,
      });
      tunnels.push(tunnel);
      return tunnel;
    },
  };
}

function listenerPort(tunnel) {
  assert.equal(tunnel.status, 'running', tunnel.error);
  const address = tunnel.server?.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function exchange(port, message) {
  const socket = net.createConnection({ host: LOOPBACK, port });
  const result = new Promise((resolve, reject) => {
    let response = '';
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => reject(new Error('fixture echo timed out')));
    socket.once('error', reject);
    socket.once('end', () => reject(new Error('fixture echo closed early')));
    socket.once('connect', () => socket.write(message));
    socket.on('data', (chunk) => {
      response += chunk;
      if (response.length >= message.length) resolve(response);
    });
  });
  try { return await result; } finally { socket.destroy(); }
}

test('two local listeners carry data to the same destination across distinct permitted routes', ROUTE_TIMEOUT, async (t) => {
  const f = await localNetwork(t, ['jump-a', 'jump-b', 'jump-c', 'exit']);
  f.allow('jump-a', 'exit');
  f.allow('jump-b', 'jump-c');
  f.allow('jump-c', 'exit');
  f.allow('exit', 'echo');
  const first = f.tunnel('first-listener', 'exit', ['jump-a']);
  const second = f.tunnel('second-listener', 'exit', ['jump-b', 'jump-c']);
  await Promise.all([first.start(), second.start()]);
  const firstPort = listenerPort(first);
  const secondPort = listenerPort(second);
  assert.notEqual(firstPort, secondPort);
  assert.deepEqual(await Promise.all([exchange(firstPort, 'first route'), exchange(secondPort, 'second route')]),
    ['first route', 'second route']);
  assert.deepEqual([...f.handshakes.values()], [1, 1, 1, 2]);
  assert.deepEqual([...f.forwards.values()], [[f.port('exit')], [f.port('jump-c')], [f.port('exit')],
    [f.destination, f.destination]]);
  first.stop();
  assert.equal(first.status, 'stopped');
  assert.equal(await exchange(secondPort, 'second route remains active'), 'second route remains active');
});

test('concurrent routes to two exits reuse both SSH handshakes in the shared prefix', ROUTE_TIMEOUT, async (t) => {
  const f = await localNetwork(t, ['entry', 'middle', 'exit-one', 'exit-two']);
  f.allow('entry', 'middle');
  f.allow('middle', 'exit-one', 'exit-two');
  f.allow('exit-one', 'echo');
  f.allow('exit-two', 'echo');
  const one = f.tunnel('one', 'exit-one', ['entry', 'middle']);
  const two = f.tunnel('two', 'exit-two', ['entry', 'middle']);
  await Promise.all([one.start(), two.start()]);
  assert.deepEqual(await Promise.all([exchange(listenerPort(one), 'exit one'), exchange(listenerPort(two), 'exit two')]),
    ['exit one', 'exit two']);
  assert.deepEqual([...f.handshakes.values()], [1, 1, 1, 1]);
  assert.deepEqual(f.forwards.get('entry'), [f.port('middle')]);
  assert.deepEqual(new Set(f.forwards.get('middle')), new Set([f.port('exit-one'), f.port('exit-two')]));
  assert.equal(f.forwards.get('middle').length, 2);
  assert.deepEqual(f.forwards.get('exit-one'), [f.destination]);
  assert.deepEqual(f.forwards.get('exit-two'), [f.destination]);
});

test('acquireRoute rejects empty, oversized, repeated and missing-host routes without opening a prefix', async () => {
  const pool = new Pool({ host: (id) => id === 'known' ? { id } : undefined });
  await assert.rejects(pool.acquireRoute([]), /中转链/);
  await assert.rejects(pool.acquireRoute(['known', ' ']), /中转链/);
  await assert.rejects(pool.acquireRoute(['a', 'b', 'c', 'd', 'e', 'f', 'g']), /1–6/);
  await assert.rejects(pool.acquireRoute(['known', 'missing', 'known']), /重复主机/);
  await assert.rejects(pool.acquireRoute(['known', 'missing']), /主机不存在/);
  assert.equal(pool.connections.size, 0);
  assert.equal(pool.list().length, 0);
});

test('an explicit first hop overrides its saved jump and survives closing that legacy jump', ROUTE_TIMEOUT, async (t) => {
  const f = await localNetwork(t, ['legacy-jump', 'entry', 'exit']);
  f.hosts.get('entry').jumpHostId = 'legacy-jump';
  f.allow('legacy-jump', 'entry');
  f.allow('entry', 'exit');
  f.allow('exit', 'echo');
  const legacy = await f.pool.acquire('entry');
  const routed = f.tunnel('override', 'exit', ['entry']);
  await routed.start();
  assert.equal(await exchange(listenerPort(routed), 'explicit entry'), 'explicit entry');
  assert.deepEqual([...f.handshakes.values()], [1, 2, 1]);
  assert.deepEqual(f.forwards.get('legacy-jump'), [f.port('entry')]);
  assert.deepEqual(f.forwards.get('entry'), [f.port('exit')]);
  const disconnected = once(legacy, 'close');
  f.pool.closeHost('legacy-jump');
  await disconnected;
  legacy.unref();
  assert.equal(await exchange(listenerPort(routed), 'independent entry'), 'independent entry');
});

test('saving a tunnel batch is atomic when a later route fails validation', () => {
  const dir = mkTmp('v060-tunnel-batch');
  const store = new ConfigStore(dir);
  for (const id of ['exit', 'jump-a', 'jump-b']) store.upsertHost({ id, host: LOOPBACK, name: id });
  const base = { type: 'local', hostId: 'exit', destHost: LOOPBACK, destPort: 40880 };
  const existing = store.upsertTunnel({ ...base, name: 'existing', bindPort: 40443 });
  const previousFile = readFileSync(store.file, 'utf8');
  const first = { ...base, name: 'one', group: ' Routed ', openScheme: 'http', bindPort: 40881, viaHostIds: ['jump-a'] };
  const second = { ...base, name: 'two', group: 'Routed', openScheme: 'https', bindPort: 40882, viaHostIds: ['jump-b', 'jump-a'] };
  assert.throws(() => store.op('batchTunnels', [[first, { ...second, viaHostIds: ['missing'] }]]), /不存在/);
  assert.throws(() => store.op('batchTunnels', [[first, { ...second, bindPort: existing.bindPort }]]), /端口重复/);
  assert.deepEqual(store.data.tunnels, [existing]);
  assert.equal(readFileSync(store.file, 'utf8'), previousFile);
  const saved = store.op('batchTunnels', [[first, second]]);
  assert.equal(new Set(saved.map((item) => item.id)).size, 2);
  assert.deepEqual(new ConfigStore(dir).data.tunnels, [existing, ...saved]);
  assert.deepEqual(saved.map(({ group, openScheme, viaHostIds, bindPort }) => ({ group, openScheme, viaHostIds, bindPort })), [
    { group: 'Routed', openScheme: 'http', viaHostIds: ['jump-a'], bindPort: 40881 },
    { group: 'Routed', openScheme: 'https', viaHostIds: ['jump-b', 'jump-a'], bindPort: 40882 },
  ]);
});

const rendererDir = join(__dirname, '..', 'src', 'renderer', 'js');
const rendererUrls = new Map();

function rendererUrl(file) {
  if (!rendererUrls.has(file)) {
    const body = readFileSync(join(rendererDir, file), 'utf8').replace(/from '(\.[^']+)'/g, (_full, specifier) => (
      'from ' + JSON.stringify(rendererUrl(posix.normalize(posix.join(posix.dirname(file), specifier))))
    ));
    rendererUrls.set(file, 'data:text/javascript;base64,' + Buffer.from(body).toString('base64'));
  }
  return rendererUrls.get(file);
}

test('group counts, folds, filters and updates preserve cards and group headers on the same machine', async (t) => {
  const f = environment(t);
  const calls = [];
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  Object.assign(f.view, { deck: { core(method, params) { calls.push([method, params.id]); return gate; } } });
  const { groupTunnels, matchesTunnel, mountTunnelGroups } = await import(rendererUrl('pages/tunnel-groups.js'));
  const items = [
    { id: 'loose', hostId: 'one' }, { id: 'main', hostId: 'one', group: 'Shared' },
    { id: 'spare', hostId: 'two', group: 'Shared' }, { id: 'other', hostId: 'two', group: 'Separate' },
  ];
  assert.deepEqual(groupTunnels(items).map(({ name, members }) => [name, members.map(({ id }) => id)]), [
    ['Shared', ['main', 'spare']], ['Separate', ['other']], ['', ['loose']],
  ]);
  const element = f.element('div');
  f.doc.body.append(element);
  const groups = mountTunnelGroups(element, (item) => {
    const card = f.element('article');
    card.setAttribute('data-tunnel-id', item.id);
    return card;
  }, () => {});
  const cards = groups.configure(items, 'local', false);
  const [shared, separate, loose] = element.children;
  const head = shared.querySelector('.tunnel-group-head');
  const fold = shared.querySelector('.tunnel-group-name');
  const body = shared.querySelector('.tunnel-group-list');
  const states = new Map([
    ['main', { status: 'running', stats: { active: 2, up: 8, down: 2 } }],
    ['spare', { status: 'stopped' }],
    ['other', { status: 'reconnecting' }],
    ['loose', { status: 'running' }],
  ]);
  groups.update(states, new Map([['main', { up: 3, down: 1 }]]));
  assert.match(head.textContent, /1\/2 运行中/);
  assert.match(head.textContent, /↓ 1 B ↑ 3 B · 2 个活跃连接/);
  fold.emit('click');
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  assert.equal(body.matches('.hidden'), true);
  const refreshed = groups.configure(items.map((item) => ({ ...item })), 'local', true);
  assert.equal(element.children[0], shared);
  assert.equal(shared.querySelector('.tunnel-group-head'), head);
  assert.equal(body.children[0], cards.get('main'));
  assert.equal(refreshed.get('spare'), cards.get('spare'));
  assert.equal(body.matches('.hidden'), true);

  const visible = (hostId, runningOnly) => groups.filter((id) => matchesTunnel(
    items.find((item) => item.id === id), states.get(id)?.status, hostId, runningOnly,
  ));
  assert.equal(visible('two', true), 0);
  assert.equal(shared.matches('.hidden'), true);
  assert.equal(visible('two', false), 2);
  assert.equal(cards.get('main').matches('.hidden'), true);
  assert.equal(cards.get('spare').matches('.hidden'), false);
  assert.equal(separate.matches('.hidden'), false);
  assert.equal(loose.matches('.hidden'), true);
  assert.equal(visible('', true), 2);
  assert.equal(cards.get('main').matches('.hidden'), false);
  assert.equal(body.matches('.hidden'), true);

  const start = head.querySelectorAll('button').find((button) => button.textContent === '启动本组');
  assert.equal(start.disabled, true, 'the hidden stopped member cannot enable group start');
  assert.deepEqual(calls, []);
  assert.equal(visible('two', false), 2);
  start.emit('click');
  start.emit('click');
  assert.deepEqual(calls, [['tunnel.start', 'spare']]);
  assert.equal(start.disabled, true);
  finish({ status: 'running' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(start.disabled, false);

  const moved = items.map((item) => item.id === 'main' ? { ...item, group: 'Separate' } : item);
  assert.equal(groups.configure(moved, 'local', true).get('main'), cards.get('main'));
  assert.equal(cards.get('main').parentElement, separate.querySelector('.tunnel-group-list'));
  assert.notEqual(groups.configure(moved, 'another-machine', false).get('main'), cards.get('main'));
});

test('group start and stop select eligible members and isolate rejected calls and failed starts', async (t) => {
  environment(t);
  const { runGroupAction } = await import(rendererUrl('pages/tunnel-groups.js'));
  const members = ['running', 'reconnecting', 'starting', 'stopped', 'error', 'unknown'].map((id) => ({ id }));
  const states = new Map(members.slice(0, -1).map((member) => [member.id, { status: member.id }]));
  states.set('another-group', { status: 'running' });
  const starts = [];
  const startFailures = await runGroupAction(members, states, 'start', async (method, { id }) => {
    starts.push([method, id]);
    if (id === 'stopped') throw new Error('fixture rejected start');
    if (id === 'error') return { status: 'reconnecting', error: 'fixture waiting' };
    return { status: 'running' };
  });
  assert.deepEqual(starts, [['tunnel.start', 'stopped'], ['tunnel.start', 'error'], ['tunnel.start', 'unknown']]);
  assert.deepEqual(startFailures, [
    { tunnel: members[3], error: 'fixture rejected start' }, { tunnel: members[4], error: 'fixture waiting' },
  ]);
  const stops = [];
  const stopFailures = await runGroupAction(members, states, 'stop', async (method, { id }) => {
    stops.push([method, id]);
    if (id === 'running') throw new Error('fixture rejected stop');
    return true;
  });
  assert.deepEqual(stops, [['tunnel.stop', 'running'], ['tunnel.stop', 'reconnecting'], ['tunnel.stop', 'starting']]);
  assert.deepEqual(stopFailures, [{ tunnel: members[0], error: 'fixture rejected stop' }]);
});

test('group traffic aligns offset samples by display window and ranks bidirectional byte shares', async (t) => {
  environment(t);
  const { aggregateGroupTraffic } = await import(rendererUrl('pages/tunnel-traffic.js'));
  const bucket = 15 * 60_000;
  const histories = [
    { id: 'small', name: 'Small', points: [{ at: bucket + 5, up: 2, down: 3 }, { at: 12, up: 1, down: 4 }] },
    { id: 'large', name: 'Large', points: [{ at: bucket - 1, up: 6, down: 4 }, { at: bucket, up: 8, down: 2 }] },
    { id: 'empty', name: 'Empty', points: [] },
  ];
  const daily = aggregateGroupTraffic(histories, 24);
  assert.deepEqual(daily, {
    points: [{ at: 0, up: 7, down: 8 }, { at: bucket, up: 10, down: 5 }], up: 17, down: 13, total: 30,
    ranking: [
      { id: 'large', name: 'Large', up: 14, down: 6, total: 20, share: 2 / 3 },
      { id: 'small', name: 'Small', up: 3, down: 7, total: 10, share: 1 / 3 },
      { id: 'empty', name: 'Empty', up: 0, down: 0, total: 0, share: 0 },
    ],
  });
  const later = [...histories, { id: 'later', name: 'Later', points: [{ at: 2 * 3_600_000 + 1, up: 5, down: 1 }] }];
  assert.deepEqual(aggregateGroupTraffic(later, 168).points, [{ at: 0, up: 17, down: 13 }, { at: 2 * 3_600_000, up: 5, down: 1 }]);
  assert.deepEqual(aggregateGroupTraffic(later, 720).points, [{ at: 0, up: 22, down: 14 }]);
  assert.deepEqual(aggregateGroupTraffic([histories[2]], 24).ranking, [daily.ranking[2]]);
});
