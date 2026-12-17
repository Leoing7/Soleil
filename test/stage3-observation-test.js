'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { Monitor } = require('../src/core/monitor');
const { McpServer } = require('../src/core/mcp');

const local = 'local';
const relay = 'fixture-relay';
const features = ['mon', 'mon.snapshot', 'host.diagnose', 'traffic.history'];
const upgrade = /更新|版本较旧/;
const marker = 'synthetic-secret-argv-marker';
const cfg = {
  hosts: [{ id: 'picked', name: 'Allowed host', host: '127.0.0.1' }, { id: 'blocked', name: 'Other host', host: '127.0.0.1' }],
  tunnels: [
    { id: 'running', name: 'Fixture running', type: 'local', hostId: 'picked' },
    { id: 'stopped', name: 'Fixture stopped', type: 'local', hostId: 'picked' },
  ],
};
const sample = {
  t: 1760000000, kind: 'linux',
  cpu: { total: 37, cores: [35, 39] },
  mem: { total: 4096, used: 2048, avail: 2048 },
  disks: [{ mount: '/', dev: '/dev/fixture', type: 'ext4', size: 20480, used: 5341, avail: 15139 }],
  gpus: [{ index: 0, name: 'Fixture GPU', util: 43, memUsed: 123, memTotal: 321,
    procs: [{ pid: 101, user: 'fixture', mem: 123, cmd: '/usr/bin/fixture-gpu --credential=' + marker }] }],
  procs: {
    cpu: [{ pid: 100, user: 'fixture', cpu: 37, mem: 5, rss: 99, cmd: '/usr/bin/fixture-cpu --token=' + marker }],
    mem: [{ pid: 100, user: 'fixture', cpu: 37, mem: 5, rss: 99, cmd: '/usr/bin/fixture-cpu --token=' + marker }],
  },
  raw: { marker },
};
const diagnosis = {
  ok: true, shell: true, sftp: 'available',
  stages: [{ hostId: 'picked', name: 'Allowed host', sshVersion: 'SSH-2.0-fixture', hostKey: 'match', allowed: ['publickey'],
    attempts: [{ method: 'publickey', result: 'accepted' }] }],
};

function fixture(options = {}) {
  const seen = [];
  const remoteFeatures = options.remoteFeatures ?? features;
  async function dispatch(machine, method, params) {
    seen.push({ machine, method, params });
    if (options.unknown?.includes(method)) throw new Error('未知方法 ' + method);
    switch (method) {
      case 'cfg.get': return cfg;
      case 'state.get': return { tunnels: [{ id: 'running', status: 'running', stats: { active: 1, up: 2, down: 3 } }] };
      case 'host.test': return { ms: 17, info: 'fixture OS' };
      case 'host.diagnose': return options.diagnosticResult || diagnosis;
      case 'mon.snapshot': return sample;
      case 'traffic.history': return { up: params.hours, down: params.hours * 2, points: [{ at: 100, up: 42, down: 0 }] };
      default: assert.fail('Unexpected RPC ' + method);
    }
  }
  const engine = {
    config: { ...cfg, remotes: [{ id: relay, name: 'Fixture relay' }] },
    version: '0.5.0-fixture',
    features,
    handle: (method, params) => dispatch(local, method, params),
    remotes: {
      link: (id) => {
        assert.equal(id, relay);
        return { connect: async () => ({ info: { features: remoteFeatures } }) };
      },
      handle: (method, { id, method: rpc, params }) => {
        assert.equal(method, 'call');
        assert.equal(id, relay);
        return dispatch(id, rpc, params);
      },
    },
    touchState() {},
    emitEvent() {},
  };
  const server = new McpServer(engine);
  server.configure({ enabled: false, level: options.level || 'read', allowTerminal: false,
    terminalHosts: options.terminalHosts || { local: ['picked'], [relay]: ['blocked'] } });
  const session = { id: 'fixture-session', client: 'stage3-test', calls: 0, trustUntil: 0 };
  async function call(name, args) {
    const result = await server._rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, session);
    const text = result.content[0].text;
    return result.isError ? { error: text } : { value: JSON.parse(text), text };
  }
  return { call, seen };
}

test('host_stats works at read level with terminals disabled, restricted to the selected machine’s hosts', async () => {
  const { call, seen } = fixture();
  const result = await call('host_stats', { host: 'Allowed host' });
  assert.equal(result.error, undefined);
  assert.equal(result.value.host, 'Allowed host');
  assert.ok(result.text.includes('Fixture GPU') && result.text.includes('fixture-cpu'));
  assert.doesNotMatch(result.text, /synthetic-secret-argv-marker|--token|--credential|"raw"/);
  assert.equal(result.value.cpu.total, 37);
  assert.equal((result.value.mem || result.value.memory).total, 4096);
  assert.equal(result.value.disks[0].mount, '/');
  assert.match(result.text, /"pid": 100/);
  assert.match(result.text, /"rss": 99/);
  assert.deepEqual(seen.splice(0), [{ machine: local, method: 'mon.snapshot', params: { hostId: 'picked' } }]);

  assert.match((await call('host_stats', { host: 'blocked' })).error, /不在允许|未允许/);
  assert.match((await call('host_stats', { host: 'picked', machine: 'Fixture relay' })).error, /不在允许|未允许/);
  assert.equal(seen.some((entry) => entry.method === 'mon.snapshot'), false);
  const permitted = await call('host_stats', { host: 'blocked', machine: 'Fixture relay' });
  assert.equal(permitted.value.host, 'Other host');
  assert.deepEqual(seen.at(-1), { machine: relay, method: 'mon.snapshot', params: { hostId: 'blocked' } });
});

test('host_stats tells users to update an old remote core after checking the picked host', async () => {
  const { call, seen } = fixture({ remoteFeatures: [], unknown: ['mon.snapshot'] });
  assert.match((await call('host_stats', { host: 'blocked', machine: relay })).error, upgrade);
  assert.match((await call('host_stats', { host: 'picked', machine: relay })).error, /不在允许|未允许/);
  assert.equal(seen.filter((entry) => entry.method === 'mon.snapshot').length <= 1, true);
});

test('Monitor snapshot waits for two POSIX rates and releases the private watch', async () => {
  let ready;
  let close = 0;
  let refs = 0;
  const entered = new Promise((resolve) => { ready = resolve; });
  const stream = new EventEmitter();
  stream.stderr = new EventEmitter();
  stream.close = () => { close++; };
  const engine = {
    host: () => ({}), emitEvent() {},
    pool: { async acquire() {
      refs++;
      return {
        _shellKind: Promise.resolve('posix'),
        unref: () => { refs--; },
        exec: async () => ({ stdout: 'Linux' }),
        client: { exec(_command, callback) { callback(null, stream); ready(); } },
      };
    } },
  };
  const monitor = new Monitor(engine);
  const pending = monitor.snapshot('fixture');
  await entered;
  await new Promise(setImmediate);
  stream.emit('data', Buffer.from('@@S 44\n@@stat\ncpu 10 0 0 90 0 0 0 0\ncpu0 10 0 0 90 0 0 0 0\n@@E\n'));
  assert.equal(monitor.watches.size, 1);
  stream.emit('data', Buffer.from('@@S 46\n@@stat\ncpu 20 0 0 100 0 0 0 0\ncpu0 20 0 0 100 0 0 0 0\n@@E\n'));
  const gathered = await pending;
  assert.deepEqual(gathered.cpu, { total: 50, cores: [50] });
  assert.equal(gathered.raw, undefined);
  assert.equal(monitor.watches.size, 0);
  assert.equal(refs, 0);
  assert.equal(close, 1);
});

test('Monitor releases a rejected one-time connection without a background retry', async () => {
  const engine = { host: () => ({}), emitEvent() {}, pool: { async acquire() { throw new Error('fixture offline'); } } };
  const monitor = new Monitor(engine);
  await assert.rejects(monitor.snapshot('fixture'), /fixture offline/);
  assert.equal(monitor.watches.size, 0);
  assert.equal(monitor.samplers.size, 0);
});

test('test_host keeps its control permission and ordinary RPC and adds opt-in connection diagnosis', async () => {
  const read = fixture();
  assert.match((await read.call('test_host', { host: 'picked', diagnose: true })).error, /权限|控制/);
  assert.deepEqual(read.seen, []);

  const control = fixture({ level: 'control' });
  const ordinary = await control.call('test_host', { host: 'picked' });
  assert.deepEqual(ordinary.value, { host: 'Allowed host', ok: true, latencyMs: 17, uname: 'fixture OS' });
  assert.deepEqual(control.seen.splice(0), [{ machine: local, method: 'host.test', params: { id: 'picked' } }]);

  const detailed = await control.call('test_host', { host: 'picked', diagnose: true });
  assert.equal(detailed.value.host, 'Allowed host');
  assert.deepEqual(detailed.value.stages, diagnosis.stages);
  assert.equal(detailed.value.shell, true);
  assert.equal(detailed.value.sftp, 'available');
  assert.deepEqual(control.seen, [{ machine: local, method: 'host.diagnose', params: { id: 'picked' } }]);
});

test('test_host diagnoses on the selected remote core and cleanly reports old-core incompatibility', async () => {
  const current = fixture({ level: 'control',
    diagnosticResult: { ok: false, shell: null, sftp: null, stages: diagnosis.stages, reason: 'fixture authentication refused' } });
  const diagnosed = await current.call('test_host', { host: 'picked', machine: relay, diagnose: true });
  assert.equal(diagnosed.value.ok, false);
  assert.match(diagnosed.text, /fixture authentication refused/);
  assert.deepEqual(current.seen.at(-1), { machine: relay, method: 'host.diagnose', params: { id: 'picked' } });

  const legacy = fixture({ level: 'control', remoteFeatures: [], unknown: ['host.diagnose'] });
  assert.match((await legacy.call('test_host', { host: 'picked', machine: relay, diagnose: true })).error, upgrade);
  assert.equal(legacy.seen.some((entry) => entry.method === 'host.test'), false);
  assert.equal((await legacy.call('test_host', { host: 'picked', machine: relay })).value.latencyMs, 17);
});

test('list_tunnels history is opt-in, filtered and totals-only on the selected core', async () => {
  const { call, seen } = fixture();
  const normal = (await call('list_tunnels', { machine: relay, status: 'running' })).value;
  assert.equal(normal.tunnels.length, 1);
  assert.equal(normal.tunnels[0].id, 'running');
  assert.equal(Object.hasOwn(normal.tunnels[0], 'history'), false);
  assert.equal(seen.some((entry) => entry.method === 'traffic.history'), false);

  const detailed = (await call('list_tunnels', { machine: relay, status: 'running', history: true })).value;
  assert.deepEqual(detailed.tunnels[0].history, {
    '24h': { up: 24, down: 48 }, '7d': { up: 168, down: 336 }, '30d': { up: 720, down: 1440 },
  });
  const { history, ...base } = detailed.tunnels[0];
  assert.ok(history);
  assert.deepEqual({ ...detailed, tunnels: [base] }, normal);
  assert.deepEqual(seen.filter((entry) => entry.method === 'traffic.history').sort((a, b) => a.params.hours - b.params.hours),
    [24, 168, 720].map((hours) => ({ machine: relay, method: 'traffic.history', params: { id: 'running', hours } })));
});

test('list_tunnels without history remains usable against a legacy core', async () => {
  const { call } = fixture({ remoteFeatures: [], unknown: ['traffic.history'] });
  assert.match((await call('list_tunnels', { machine: relay, history: true })).error, upgrade);
  const legacy = (await call('list_tunnels', { machine: relay })).value;
  assert.deepEqual(legacy.tunnels.map((item) => item.id), ['running', 'stopped']);
  assert.equal(legacy.tunnels.some((item) => Object.hasOwn(item, 'history')), false);
});
