'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { Engine } = require('../src/core/engine');
const { mkTmp } = require('./tmp');

const LOOPBACK = '127.0.0.1';
const HOST_ID = 'fixture';
const UNIT = 'worker@blue.service';
const unsupported = /不使用 systemd|不支持服务管理/;
const confirmationRequired = /确认/;

const hostEnvKeys = ['HOME', 'USERPROFILE', 'SSH_AUTH_SOCK'];
const originalEnv = {};
test.before(() => {
  const home = mkTmp('stage2-service-home');
  for (const key of hostEnvKeys) originalEnv[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.SSH_AUTH_SOCK;
});
test.after(() => {
  for (const key of hostEnvKeys) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function core(t) {
  const dir = mkTmp('stage2-service-core');
  const engine = new Engine({ build: 'stage2-fixture', version: '0.5.0', logDir: dir, cfgDir: dir });
  t.after(() => engine.shutdown());
  return engine;
}

function mockPool(engine, connection) {
  const calls = { acquire: 0, release: 0, sudo: 0 };
  engine.pool.acquire = async (hostId) => {
    assert.equal(hostId, HOST_ID);
    calls.acquire++;
    return { ...connection, unref: () => { calls.release++; } };
  };
  engine.files._sudo = async () => {
    calls.sudo++;
    throw new Error('模拟取消 sudo');
  };
  return calls;
}

const action = (engine, overrides = {}) => engine.handle('services.action', {
  hostId: HOST_ID, scope: 'system', name: UNIT, action: 'restart', confirmed: true, ...overrides,
});

test('service actions require an affirmative confirmation before acquiring SSH or sudo', async (t) => {
  const engine = core(t);
  const calls = mockPool(engine);
  for (const confirmed of [undefined, false, 'true', 1]) {
    await assert.rejects(action(engine, { confirmed }), confirmationRequired);
  }
  assert.deepEqual(calls, { acquire: 0, release: 0, sudo: 0 });
});

test('service actions reject invalid scopes, actions, and unit names before SSH', async (t) => {
  const engine = core(t);
  const calls = mockPool(engine);
  for (const overrides of [
    { scope: 'all' }, { action: 'reload' }, { name: '--no-pager' }, { name: 'with space.service' },
  ]) {
    await assert.rejects(action(engine, overrides), /范围|操作|服务|名称/);
  }
  assert.deepEqual(calls, { acquire: 0, release: 0, sudo: 0 });
});

test('journal opens reject invalid units, scopes, and unconfirmed elevation before SSH', async (t) => {
  const engine = core(t);
  const calls = mockPool(engine);
  for (const params of [{ scope: 'all', unit: UNIT }, { scope: 'system', unit: '--no-pager' }]) {
    await assert.rejects(engine.handle('journal.open', { hostId: HOST_ID, ...params }), /范围|服务|名称/);
  }
  await assert.rejects(engine.handle('journal.open', { hostId: HOST_ID, scope: 'system', unit: UNIT, sudo: true }), confirmationRequired);
  await assert.rejects(engine.handle('journal.open', { hostId: HOST_ID, scope: 'user', unit: UNIT, sudo: true, confirmed: true }), /用户|系统日志/);
  assert.deepEqual(calls, { acquire: 0, release: 0, sudo: 0 });
});

test('Windows lists services as unsupported without running POSIX or sudo commands', async (t) => {
  const engine = core(t);
  const commands = [];
  const calls = mockPool(engine, {
    client: { _remoteVer: 'SSH-2.0-OpenSSH_for_Windows_9.5' },
    async exec(command) {
      commands.push(command);
      return { code: 1, stdout: '', stderr: 'fixture command should not be reached' };
    },
  });
  const result = await engine.handle('services.list', { hostId: HOST_ID, scope: 'system' });
  assert.equal(result.supported, false);
  assert.deepEqual(result.services, []);
  assert.match(result.message, unsupported);
  assert.deepEqual(commands, []);
  assert.equal(calls.sudo, 0);
  assert.equal(calls.release, calls.acquire);
});

const posixFixture = { skip: process.platform === 'win32', timeout: 12_000 };

async function loopback(t, options = {}) {
  const { startFakeSshd } = require('./fake-sshd');
  const { readWave7Audit } = require('./stage2-command-fixtures');
  const engine = core(t);
  const root = mkTmp('stage2-service-ssh');
  fs.mkdirSync(path.join(root, 'home', 'tester'), { recursive: true });
  const server = await startFakeSshd({ sftpRoot: root, execReal: true, wave7: { ...options } });
  t.after(() => server.close());
  assert.ok(server.wave7, 'the isolated system command substitutes must be installed');
  await engine.handle('config.set', { config: {
    hosts: [{ id: HOST_ID, name: 'loopback fixture', host: LOOPBACK, port: server.port,
      username: 'tester', auth: 'password', password: 'secret' }],
    knownHosts: { [LOOPBACK + ':' + server.port]: server.hostKey },
  } });
  const events = [];
  const peer = { notify(event, data) { events.push({ event, data }); } };
  engine.addClient(peer);
  t.after(() => engine.removeClient(peer));
  const call = (method, params) => engine.handle(method, { hostId: HOST_ID, ...params }, peer);
  return { engine, peer, server, call, events, audit: () => readWave7Audit(server) };
}

function assertNoReferences(engine) {
  assert.deepEqual(engine.pool.list().filter(({ refs }) => refs > 0), []);
}

const actionNames = ['start', 'stop', 'restart', 'enable', 'disable'];
const performedActions = (audit) => audit.filter(({ command, args }) =>
  command === 'systemctl' && args.some((arg) => actionNames.includes(arg)));

test('system and user service lists merge live state and boot configuration', posixFixture, async (t) => {
  const { call, audit, engine } = await loopback(t);
  const system = await call('services.list', { scope: 'system' });
  const user = await call('services.list', { scope: 'user' });
  assert.equal(system.supported, true);
  assert.equal(user.supported, true);

  const byName = new Map(system.services.map((row) => [row.name, row]));
  const ssh = byName.get('ssh.service');
  assert.ok(ssh.description);
  assert.equal(ssh.active, 'active');
  assert.equal(ssh.sub, 'running');
  assert.equal(ssh.enabled, true);
  assert.equal(ssh.state, 'enabled');
  assert.equal(ssh.uptimeMs, 900_000);
  const queue = byName.get('queue.service');
  assert.equal(queue.active, 'failed');
  assert.equal(queue.sub, 'failed');
  assert.equal(queue.enabled, false);
  assert.equal(queue.state, 'disabled');
  assert.equal(queue.uptimeMs, null);
  const backup = byName.get('backup.service');
  assert.equal(backup.active, 'inactive');
  assert.equal(backup.uptimeMs, null);
  assert.equal(user.services.some((row) => row.name === 'sync.service' && row.active === 'active'), true);
  assert.equal(user.services.some((row) => row.name === 'ssh.service'), false);
  const entries = audit();
  for (const subcommand of ['list-units', 'list-unit-files']) {
    const lists = entries.filter(({ command, args }) => command === 'systemctl' && args.includes(subcommand));
    assert.ok(lists.some(({ args, elevated }) => !args.includes('--user') && !elevated));
    assert.ok(lists.some(({ args, elevated }) => args.includes('--user') && !elevated));
  }
  assert.deepEqual(performedActions(entries), []);
  assertNoReferences(engine);
});

test('Linux without systemd and macOS report unsupported instead of running service actions', posixFixture, async (t) => {
  for (const options of [{ platform: 'Linux', systemd: false }, { platform: 'Darwin' }]) {
    const { call, audit } = await loopback(t, options);
    const result = await call('services.list', { scope: 'system' });
    assert.equal(result.supported, false);
    assert.deepEqual(result.services, []);
    assert.match(result.message, unsupported);
    await assert.rejects(call('services.action', {
      scope: 'system', name: 'ssh.service', action: 'start', confirmed: true,
    }), unsupported);
    assert.deepEqual(performedActions(audit()), []);
    assert.equal(audit().some(({ command, elevated }) => command === 'sudo' || elevated), false);
  }
});

test('missing user bus and action failures surface with no leaked references', posixFixture, async (t) => {
  const { call, audit, engine } = await loopback(t, { userBus: 'missing', actionFailure: 'restart' });
  const system = await call('services.list', { scope: 'system' });
  assert.equal(system.supported, true);
  await assert.rejects(call('services.list', { scope: 'user' }), /无法读取用户服务.*bus/i);
  await assert.rejects(call('services.action', {
    scope: 'system', name: 'ssh.service', action: 'restart', confirmed: true,
  }), /服务操作失败.*Fixture service refused restart/);
  const [attempt] = performedActions(audit());
  assert.equal(attempt.args.includes('restart'), true);
  assert.equal(attempt.elevated, true);
  assertNoReferences(engine);
});

test('all five system actions use fixture sudo and user actions stay unprivileged', posixFixture, async (t) => {
  const { call, audit, engine } = await loopback(t);
  for (const name of actionNames) {
    await call('services.action', { scope: 'system', name: 'ssh.service', action: name, confirmed: true });
    await call('services.action', { scope: 'user', name: 'sync.service', action: name, confirmed: true });
  }
  const seen = performedActions(audit()).map(({ args, elevated }) => ({
    name: args.find((arg) => actionNames.includes(arg)),
    units: args.filter((arg) => arg.endsWith('.service')),
    user: args.includes('--user'),
    elevated: !!elevated,
    now: args.includes('--now'),
  }));
  assert.deepEqual(seen, actionNames.flatMap((name) => [
    { name, units: ['ssh.service'], user: false, elevated: true, now: false },
    { name, units: ['sync.service'], user: true, elevated: false, now: false },
  ]));
  assertNoReferences(engine);
});

test('cancelling the system service sudo request prevents the action', posixFixture, async (t) => {
  const { call, audit, engine } = await loopback(t);
  const requested = [];
  engine.files._sudo = async (_conn, hostId) => {
    requested.push(hostId);
    throw new Error('已取消');
  };
  await assert.rejects(call('services.action', {
    scope: 'system', name: 'ssh.service', action: 'restart', confirmed: true,
  }), /已取消/);
  assert.deepEqual(requested, [HOST_ID]);
  assert.deepEqual(performedActions(audit()), []);
  assertNoReferences(engine);
});

async function waitFor(find, purpose) {
  const until = Date.now() + 4_000;
  while (Date.now() < until) {
    const result = find();
    if (result) return result;
    await delay(20);
  }
  assert.fail('Timed out waiting for ' + purpose);
}

const journalCalls = (audit, follow) => audit.filter(({ command, args }) =>
  command === 'journalctl' && args.includes('-f') === follow);
const tailEvent = (events, id, name) => events.find(({ event, data }) => event === name && data.id === id);
const tailText = (events, id) => Buffer.concat(events
  .filter(({ event, data }) => event === 'tail.data' && data.id === id)
  .map(({ data }) => Buffer.from(data.data, 'base64'))).toString('utf8');

async function assertClosed(engine, events, id) {
  const done = await waitFor(() => tailEvent(events, id, 'tail.end'), 'journal end event');
  assert.equal(done.data.error, null);
  await waitFor(() => engine.tails.count() === 0, 'journal lease release');
  assertNoReferences(engine);
}

async function assertFollowerExited(audit, follower) {
  const { pid } = follower;
  assert.ok(Number.isInteger(pid) && pid > 1);
  await waitFor(() => audit().some((entry) => entry.command === 'journal-exit' && entry.pid === pid), 'journal substitute exit');
}

test('journal follows both scopes through tail events and releases each connection', posixFixture, async (t) => {
  const { call, audit, events, engine, peer } = await loopback(t);
  for (const [scope, unit] of [['system', 'ssh.service'], ['user', 'sync.service']]) {
    const { id } = await call('journal.open', { scope, unit, lines: 20 });
    assert.equal(engine.tails.count(), 1);
    assert.equal(peer.tails.has(id), true);
    await waitFor(() => tailText(events, id).includes('journal fixture initial'), 'initial journal data');
    await waitFor(() => tailText(events, id).includes('journal fixture continued'), 'follow-up journal data');
    assert.ok(tailText(events, id).includes(unit));
    const entry = journalCalls(audit(), true).at(-1);
    assert.equal(await call('tail.close', { id }), true);
    await assertClosed(engine, events, id);
    assert.equal(peer.tails.has(id), false);
    await assertFollowerExited(audit, entry);
  }
  for (const follow of [false, true]) {
    const calls = journalCalls(audit(), follow);
    assert.equal(calls.length, 2);
    for (const [entry, unit, user] of [[calls[0], 'ssh.service', false], [calls[1], 'sync.service', true]]) {
      assert.equal(entry.args.includes('--user'), user);
      assert.equal(entry.args[entry.args.indexOf('-u') + 1], unit);
      assert.equal(!!entry.elevated, false);
      if (!follow) assert.equal(entry.args[entry.args.indexOf('-n') + 1], '0');
    }
  }
});

test('denied system journal access offers a confirmed sudo retry while the user journal stays readable', posixFixture, async (t) => {
  const { call, audit, events, engine } = await loopback(t, { journalDenied: 'error' });
  await assert.rejects(call('journal.open', { scope: 'system', unit: 'ssh.service' }), /权限.*sudo|sudo.*权限/);
  assert.deepEqual(journalCalls(audit(), true), []);
  assert.equal(engine.tails.count(), 0);
  assertNoReferences(engine);

  const system = await call('journal.open', { scope: 'system', unit: 'ssh.service', sudo: true, confirmed: true });
  await waitFor(() => tailText(events, system.id).includes('\n'), 'sudo journal data');
  assert.equal(await call('tail.close', { id: system.id }), true);
  await assertClosed(engine, events, system.id);

  const user = await call('journal.open', { scope: 'user', unit: 'sync.service' });
  await waitFor(() => tailText(events, user.id).includes('\n'), 'user journal data');
  assert.equal(await call('tail.close', { id: user.id }), true);
  await assertClosed(engine, events, user.id);
  const followers = journalCalls(audit(), true);
  assert.deepEqual(followers.map(({ args, elevated }) => [args.includes('--user'), !!elevated]), [[false, true], [true, false]]);
  for (const follower of followers) await assertFollowerExited(audit, follower);
});

test('a journal probe reporting restricted access with status zero still offers sudo', posixFixture, async (t) => {
  const { call, audit, engine } = await loopback(t, { journalDenied: 'hint' });
  await assert.rejects(call('journal.open', { scope: 'system', unit: 'ssh.service' }), /权限.*sudo|sudo.*权限/);
  assert.equal(journalCalls(audit(), false).length, 1);
  assert.deepEqual(journalCalls(audit(), true), []);
  assert.equal(engine.tails.count(), 0);
  assertNoReferences(engine);
});

test('a journal lease returned after renderer loss is released through the originating route', posixFixture, async (t) => {
  const { call, events, engine, audit } = await loopback(t);
  const { createLeaseTracker } = require('../src/main/main-leases');
  const renderer = new EventEmitter();
  renderer.isDestroyed = () => false;
  const releaseCalls = [];
  let publish;
  const waitForPublish = new Promise((resolve) => { publish = resolve; });
  t.after(() => publish());
  let onOpened;
  const opened = new Promise((resolve) => { onOpened = resolve; });
  const tracker = createLeaseTracker(async (method, request) => {
    assert.equal(method, 'remote.call');
    assert.equal(request.id, 'fixture-route');
    const result = await call(request.method, request.params);
    onOpened(result);
    await waitForPublish;
    return result;
  }, (route, method, params) => {
    releaseCalls.push({ route, method, params });
    return call(method, params);
  });
  const pending = tracker.callWithLease(renderer, 'remote.call', {
    id: 'fixture-route', method: 'journal.open', params: { hostId: HOST_ID, scope: 'user', unit: 'sync.service' },
  });
  const { id } = await Promise.race([opened, pending]);
  await waitFor(() => tailText(events, id).includes('\n'), 'journal data before renderer loss');
  assert.equal(engine.tails.count(), 1);
  renderer.emit('render-process-gone');
  publish();
  assert.deepEqual(await pending, { id });
  assert.deepEqual(releaseCalls, [{ route: 'fixture-route', method: 'tail.close', params: { id } }]);
  await assertClosed(engine, events, id);
  await assertFollowerExited(audit, journalCalls(audit(), true)[0]);
});

test('a journal channel arriving after core peer removal immediately closes and releases SSH', async (t) => {
  const engine = core(t);
  const peer = { notify() {} };
  engine.addClient(peer);

  let requestExec;
  const opening = new Promise((resolve) => { requestExec = resolve; });
  const calls = mockPool(engine, {
    _shellKind: Promise.resolve('posix'),
    async exec(command) {
      const stdout = command === 'uname -s' ? 'Linux\n' : command.includes('systemctl') ? '252\n' : '';
      return { code: 0, stdout, stderr: '' };
    },
    client: { exec(_command, callback) { requestExec({ callback }); } },
  });
  const pending = engine.handle('journal.open', { hostId: HOST_ID, scope: 'user', unit: UNIT }, peer);
  const { callback } = await Promise.race([opening, pending]);
  engine.removeClient(peer);
  const stream = new EventEmitter();
  stream.stderr = new EventEmitter();
  let ended = 0;
  let closed = 0;
  stream.end = () => { ended++; };
  stream.close = () => { closed++; };
  callback(null, stream);
  await assert.rejects(pending, /日志窗口已断开/);
  assert.equal(ended, 1);
  assert.equal(closed, 1);
  assert.equal(calls.release, 1);
  assert.equal(engine.tails.count(), 0);
  assert.equal(peer.tails?.size || 0, 0);
});
