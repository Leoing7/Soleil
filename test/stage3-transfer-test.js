'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Engine } = require('../src/core/engine');
const { startFakeSshd } = require('./fake-sshd');
const { mkTmp } = require('./tmp');
const { trafficPort } = require('./v050-smoke-fixtures');

const LOOPBACK = '127.0.0.1';
const names = ['Source fixture', 'Target fixture'];
const ids = ['source', 'target'];
const allowed = { local: ids };
const readonly = /不在允许|未允许|权限|没有允许/;
const inaccessible = /找不到|不存在|不可|无法|不属于|当前会话|拒绝|不允许/;
const confirmed = /拒绝|没有回应|取消/;
const syntheticPassword = 'synthetic file fixture login';
const clientName = 'file fixture same name';
const envKeys = ['HOME', 'USERPROFILE', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID'];
let savedEnv;

before(() => {
  savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const home = mkTmp('stage3-transfer-home');
  process.env.HOME = process.env.USERPROFILE = home;
  delete process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AGENT_PID;
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function host(index, port = index + 1) {
  return { id: ids[index], name: names[index], host: LOOPBACK, port, username: 'tester', auth: 'password', password: syntheticPassword };
}

async function until(read, message) {
  for (let i = 0; i < 160; i++) {
    const result = read();
    if (result) return result;
    await delay(25);
  }
  assert.fail(message);
}

async function server(t, config = {}) {
  const dir = mkTmp('stage3-transfer-core');
  const engine = new Engine({ build: 'stage3-transfer-fixture', version: '0.5.0', cfgDir: dir, logDir: dir });
  const port = await trafficPort();
  const key = randomBytes(24).toString('hex');
  const base = {
    enabled: true, requireKey: true, confirm: false, lan: false, level: 'control',
    allowFiles: true, confirmFiles: false, terminalHosts: allowed, port, key,
  };
  let stored = { hosts: [host(0), host(1)], tunnels: [], knownHosts: {}, ...config };
  const configure = async (patch = {}, settings = {}) => {
    stored = { ...stored, ...patch, mcp: { ...base, ...stored.mcp, ...settings } };
    await engine.handle('config.set', { config: stored });
  };
  const prompts = [];
  const peer = { role: 'gui', notify(event, data) { if (event === 'prompt') prompts.push(data); } };
  engine.addClient(peer);
  t.after(() => { engine.removeClient(peer); engine.shutdown(); });
  await configure();
  await until(() => engine.mcp.listening, 'isolated MCP endpoint did not listen');
  assert.equal(engine.mcp.server.address().address, LOOPBACK);

  const client = async ({ initialize = true, sid = '' } = {}) => {
    let seq = 0;
    const rpc = async (method, params, notification = false) => {
      const id = notification ? undefined : ++seq;
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + key };
      if (sid) headers['Mcp-Session-Id'] = sid;
      const response = await fetch('http://' + LOOPBACK + ':' + port + '/mcp', {
        method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method, id, params }), signal: AbortSignal.timeout(7000),
      });
      assert.equal(response.status, notification ? 202 : 200);
      if (notification) return {};
      const body = await response.json();
      assert.equal(body.id, id);
      return { body, sessionId: response.headers.get('Mcp-Session-Id') };
    };
    if (initialize) {
      const result = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: clientName } });
      assert.ok(result.sessionId);
      sid = result.sessionId;
      await rpc('notifications/initialized', undefined, true);
    }
    return {
      sessionId: sid,
      async call(name, args) {
        const { body } = await rpc('tools/call', { name, arguments: args });
        const text = body.result?.content?.[0]?.text;
        if (body.error || body.result?.isError) return { error: body.error?.message || text };
        return { value: JSON.parse(text) };
      },
      async close() {
        const response = await fetch('http://' + LOOPBACK + ':' + port + '/mcp', {
          method: 'DELETE', headers: { Authorization: 'Bearer ' + key, 'Mcp-Session-Id': sid }, signal: AbortSignal.timeout(3000),
        });
        assert.equal(response.status, 200);
        await response.arrayBuffer();
      },
    };
  };
  return {
    engine, client, configure, dir, prompts,
    prompt: (request) => Promise.race([
      until(() => prompts.shift(), 'missing file transfer confirmation'),
      request.then((value) => assert.fail('transfer returned before user confirmation: ' + JSON.stringify(value))),
    ]),
    answer(prompt, accept) { assert.equal(engine.answer({ id: prompt.id, answer: { accept } }), true); },
  };
}

function mockFiles(engine, { running = false } = {}) {
  const started = [];
  const jobs = new Map();
  const accessed = [];
  const resumed = [];
  let nextId = 10;
  const { files } = engine;
  engine.pool.acquire = async () => assert.fail('stub transfer should never connect SSH');
  files.list = async (id, file) => {
    assert.ok(ids.includes(id));
    accessed.push(id);
    assert.ok(['.', '/home/tester', '/home/tester/incoming', 'incoming'].includes(file), file);
    const resolved = file === '.' ? '/home/tester' : file === 'incoming' ? '/home/tester/incoming' : file;
    return { path: resolved, entries: [{ name: 'fixture.bin', type: 'f', size: 4 }, { name: 'incoming', type: 'd' }] };
  };
  files.stat = async (id, file) => {
    assert.ok(ids.includes(id));
    accessed.push(id);
    const resolved = file.startsWith('/') ? file : '/home/tester/' + file;
    return { path: resolved, type: resolved.endsWith('/incoming') ? 'd' : 'f', size: 4 };
  };
  const create = (kind, hostId, toHostId, opts) => {
    const id = 'j' + nextId++;
    const job = { id, kind, hostId, toHostId, status: running ? 'running' : 'done',
      total: 4, done: running ? 2 : 4, files: 1, filesDone: running ? 0 : 1, ...opts };
    jobs.set(id, job);
    return job;
  };
  files.upload = (hostId, paths, dir, opts) => {
    started.push({ kind: 'upload', hostId, paths, dir, opts });
    return create('upload', hostId, undefined, opts);
  };
  files.download = (hostId, paths, dir, opts) => {
    started.push({ kind: 'download', hostId, paths, dir, opts });
    return create('download', hostId, undefined, opts);
  };
  files.copy = (hostId, paths, toHostId, dir, opts) => {
    started.push({ kind: 'copy', hostId, paths, toHostId, dir, opts });
    return create('copy', hostId, toHostId, opts);
  };
  files.job = (id) => jobs.get(id) || null;
  files.wait = async (id) => jobs.get(id);
  files.resume = (id) => {
    const prior = jobs.get(id);
    assert.ok(prior?.resumable);
    resumed.push(id);
    jobs.delete(id);
    return create(prior.kind, prior.hostId, prior.toHostId, { source: prior.source, status: 'done', filesDone: 1, done: 4 });
  };
  return {
    started, resumed, jobs, accessed, create,
    fail(id) {
      const job = jobs.get(id);
      assert.ok(job);
      Object.assign(job, { status: 'error', error: 'synthetic interrupted transfer', resumable: true, _plan: {}, _resume() {} });
    },
  };
}

function localUpload(dir, overrides = {}) {
  const localPath = path.join(dir, 'fixture.bin');
  if (!fs.existsSync(localPath)) fs.writeFileSync(localPath, Buffer.from([0, 0xff, 0x80, 0x0a]));
  return { host: ids[0], localPath, remoteDir: 'incoming', waitSeconds: 0, ...overrides };
}

const localDownload = (dir, overrides = {}) => ({ host: ids[0], remotePath: 'fixture.bin', localDir: dir, waitSeconds: 0, ...overrides });
const directUpload = (overrides = {}) => ({
  host: ids[1], fromHost: ids[0], remotePath: 'fixture.bin', remoteDir: 'incoming', waitSeconds: 4, ...overrides,
});
const directDownload = (overrides = {}) => ({
  host: ids[0], toHost: ids[1], remotePath: 'fixture.bin', remoteDir: 'incoming', waitSeconds: 4, ...overrides,
});

test('MCP pack flows through existing local upload and download without requiring a packed default', async (t) => {
  const f = await server(t);
  const backend = mockFiles(f.engine);
  const owner = await f.client();
  const up = localUpload(f.dir, { pack: true });
  const down = localDownload(f.dir, { pack: true });
  assert.equal((await owner.call('upload_file', up)).value?.status, 'done');
  assert.equal((await owner.call('download_file', down)).value?.status, 'done');
  assert.equal((await owner.call('upload_file', localUpload(f.dir))).value?.status, 'done');
  assert.deepEqual(backend.started.map(({ kind, hostId, paths, dir, opts }) => [kind, hostId, paths, dir, !!opts.pack]), [
    ['upload', ids[0], [up.localPath], '/home/tester/incoming', true],
    ['download', ids[0], ['/home/tester/fixture.bin'], f.dir, true],
    ['upload', ids[0], [up.localPath], '/home/tester/incoming', false],
  ]);
  assert.ok(backend.started.every(({ opts }) => opts.source === 'mcp' && opts.agent === clientName));
});

test('MCP direct file modes require both endpoints and reject conflicting local arguments', async (t) => {
  const f = await server(t);
  const backend = mockFiles(f.engine);
  const client = await f.client();
  for (const only of ids) {
    await f.configure({}, { terminalHosts: { local: [only] } });
    const before = backend.accessed.length;
    assert.match((await client.call('upload_file', directUpload())).error, readonly);
    assert.match((await client.call('download_file', directDownload())).error, readonly);
    assert.ok(backend.accessed.slice(before).every((id) => id === only), 'unselected hosts must not be probed');
  }
  await f.configure({}, { terminalHosts: allowed });
  assert.ok((await client.call('upload_file', directUpload({ localPath: localUpload(f.dir).localPath }))).error);
  assert.ok((await client.call('download_file', directDownload({ localDir: f.dir }))).error);
  const pending = client.call('upload_file', directUpload({ waitSeconds: 0 }));
  const prompt = await f.prompt(pending);
  await f.configure({}, { terminalHosts: { local: [ids[0]] } });
  f.answer(prompt, true);
  assert.match((await pending).error, readonly);
  await f.configure({}, { allowFiles: false });
  assert.match((await client.call('upload_file', directUpload())).error, readonly);
  assert.deepEqual(backend.started, []);
  assert.deepEqual(f.prompts, []);
});

test('MCP direct upload and download confirm each overwrite and move real SFTP bytes', { timeout: 18000 }, async (t) => {
  const fake = [];
  for (const _id of ids) {
    const sshd = await startFakeSshd({ execReal: false, password: syntheticPassword });
    fake.push(sshd);
    t.after(() => sshd.close());
  }
  const f = await server(t, {
    hosts: fake.map((sshd, index) => host(index, sshd.port)),
    knownHosts: Object.fromEntries(fake.map((sshd) => [LOOPBACK + ':' + sshd.port, sshd.hostKey])),
  });
  await f.configure({}, { confirm: true });
  const source = path.join(fake[0].sftpRoot, fake[0].home, 'fixture.bin');
  const target = path.join(fake[1].sftpRoot, fake[1].home, 'incoming', 'fixture.bin');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const replaced = Buffer.alloc(76_003, 0xaa);
  const payload = Buffer.from(Array.from({ length: 70001 }, (_, index) => index % 256));
  const secondPayload = payload.subarray(21_901, 50_137);
  fs.writeFileSync(source, payload);
  fs.writeFileSync(target, replaced);
  const owner = await f.client();

  for (const [tool, args, accept] of [
    ['upload_file', directUpload(), false],
    ['upload_file', directUpload(), true],
    ['download_file', directDownload(), true],
  ]) {
    const expected = tool === 'download_file' ? secondPayload : payload;
    if (tool === 'download_file') fs.writeFileSync(source, expected);
    const before = fs.readFileSync(target);
    const request = owner.call(tool, args);
    const prompt = await f.prompt(request);
    assert.equal(prompt.kind, 'mcp');
    assert.equal(prompt.trustable, false);
    assert.match(prompt.note || '', /覆盖|同名/);
    assert.ok(prompt.lines.flat().join(' ').includes('fixture.bin'));
    assert.deepEqual(fs.readFileSync(target), before);
    assert.equal(f.engine.files.activeCount(), 0, 'copy must not start before the answer');
    f.answer(prompt, accept);
    const outcome = await request;
    if (!accept) {
      assert.match(outcome.error, confirmed);
      assert.deepEqual(fs.readFileSync(target), replaced);
    } else {
      assert.ifError(outcome.error);
      assert.equal(outcome.value.status, 'done');
      assert.deepEqual(fs.readFileSync(target), expected);
      assert.deepEqual(fs.readFileSync(source), expected);
    }
  }
  assert.deepEqual(f.prompts, []);
  assert.ok(f.engine.pool.list().every(({ refs }) => refs === 0));
});

async function failedUpload(f, backend, owner, args = localUpload(f.dir)) {
  const started = await owner.call('upload_file', args);
  assert.ifError(started.error);
  const id = started.value.transfer;
  assert.match(id, /^j\d+$/);
  backend.fail(id);
  return id;
}

test('MCP resumes a failed job only for its initialized session and original direction', { timeout: 15000 }, async (t) => {
  const f = await server(t);
  const backend = mockFiles(f.engine, { running: true });
  const owner = await f.client();
  const other = await f.client();
  const anonymous = await f.client({ initialize: false });
  const unissued = await f.client({ initialize: false, sid: 'unissued-fixture-session' });
  const id = await failedUpload(f, backend, owner);
  const args = { resume: id, waitSeconds: 0 };
  assert.notEqual(owner.sessionId, other.sessionId);
  for (const client of [other, anonymous, unissued]) {
    assert.match((await client.call('upload_file', args)).error, inaccessible);
  }
  assert.match((await owner.call('download_file', args)).error, inaccessible);
  assert.ok((await owner.call('upload_file', { ...args, machine: 'local' })).error);
  assert.ok((await owner.call('upload_file', { ...args, host: ids[1] })).error);
  assert.ok((await owner.call('upload_file', { ...args, pack: true })).error);
  assert.equal((await owner.call('transfer_status', { transfer: id })).value?.status, 'error');
  for (const client of [other, anonymous, unissued]) {
    assert.match((await client.call('transfer_status', { transfer: id })).error, inaccessible);
  }
  assert.deepEqual(backend.resumed, []);
  assert.deepEqual(f.prompts, []);

  await f.configure({}, { confirm: true });
  const denied = owner.call('upload_file', args);
  const first = await f.prompt(denied);
  assert.equal(first.trustable, false);
  assert.deepEqual(backend.resumed, []);
  f.answer(first, false);
  assert.match((await denied).error, confirmed);
  assert.ok(backend.jobs.has(id));
  const approved = owner.call('upload_file', args);
  const second = await f.prompt(approved);
  assert.equal(second.trustable, false);
  f.answer(second, true);
  const completed = await approved;
  assert.ifError(completed.error);
  assert.equal(completed.value.status, 'done');
  assert.notEqual(completed.value.transfer, id);
  assert.deepEqual(backend.resumed, [id]);
  assert.match((await owner.call('upload_file', args)).error, inaccessible);
  assert.equal(f.prompts.length, 0);
});

test('MCP refuses post-confirmation provenance changes and non-resumable jobs before starting a transfer', async (t) => {
  const f = await server(t);
  const backend = mockFiles(f.engine, { running: true });
  const owner = await f.client();
  const id = await failedUpload(f, backend, owner);
  const args = { resume: id, waitSeconds: 0 };
  const job = backend.jobs.get(id);
  job.resumable = false;
  assert.match((await owner.call('upload_file', args)).error, inaccessible);
  job.resumable = true;

  await f.configure({}, { terminalHosts: { local: [ids[1]] } });
  assert.match((await owner.call('upload_file', args)).error, readonly);
  await f.configure({ hosts: [host(0, 2022), host(1)] }, { terminalHosts: allowed });
  assert.match((await owner.call('upload_file', args)).error, /变化|路由|重新|不匹配/);
  assert.deepEqual(backend.resumed, []);
  assert.deepEqual(f.prompts, []);

  await f.configure({ hosts: [host(0), host(1)] });
  const request = owner.call('upload_file', args);
  const prompt = await f.prompt(request);
  await f.configure({ hosts: [host(0, 2022), host(1)] });
  f.answer(prompt, true);
  assert.match((await request).error, /变化|路由|重新|不匹配/);
  assert.deepEqual(backend.resumed, []);
  await f.configure({ hosts: [host(0), host(1)] });
  const closing = owner.call('upload_file', args);
  const oldPrompt = await f.prompt(closing);
  await owner.close();
  f.engine.answer({ id: oldPrompt.id, answer: { accept: true } });
  assert.match((await closing).error, inaccessible);
  assert.match((await owner.call('upload_file', args)).error, inaccessible);
  assert.deepEqual(backend.resumed, []);
  assert.deepEqual(f.prompts, []);
});

test('MCP resume keeps the user-facing direction of a server-to-server copy', { timeout: 15000 }, async (t) => {
  const f = await server(t);
  const backend = mockFiles(f.engine, { running: true });
  const owner = await f.client();
  const copied = owner.call('download_file', directDownload({ waitSeconds: 0, pack: true }));
  f.answer(await f.prompt(copied), true);
  const started = await copied;
  assert.ifError(started.error);
  const id = started.value.transfer;
  const [copy] = backend.started;
  assert.deepEqual([copy.kind, copy.hostId, copy.toHostId, copy.paths, copy.dir, copy.opts.pack],
    ['copy', ids[0], ids[1], ['/home/tester/fixture.bin'], '/home/tester/incoming', true]);

  // Give the stub the state of a copy that fell back to plain transfer before failing.
  backend.jobs.get(id).pack = undefined;
  backend.fail(id);
  assert.match((await owner.call('upload_file', { resume: id })).error, inaccessible);
  assert.deepEqual(backend.resumed, []);
  const reopened = owner.call('download_file', { resume: id, waitSeconds: 0 });
  f.answer(await f.prompt(reopened), true);
  assert.equal((await reopened).value?.status, 'done');
  assert.deepEqual(backend.resumed, [id]);
});

test('MCP pack passes through the existing relay without connecting a remote machine', async (t) => {
  const relay = 'fixture-relay';
  const f = await server(t);
  const backend = mockFiles(f.engine);
  const requests = [];
  const remoteHosts = [host(0), host(1)];
  const record = (kind, machine, params) => {
    assert.equal(machine, relay);
    requests.push({ kind, params });
    return backend.create(kind, params.hostId, null, { source: params.source, agent: params.agent });
  };
  f.engine.remotes = {
    sync() {},
    list() { return []; },
    closeAll() {},
    link(machine) {
      assert.equal(machine, relay);
      return { connect: async () => ({ info: { features: ['fs.v4', 'xfer'] } }) };
    },
    async handle(kind, { id, method, params }) {
      assert.equal(kind, 'call');
      assert.equal(id, relay);
      if (method === 'cfg.get') return { hosts: remoteHosts };
      if (method === 'sftp.list') return f.engine.files.list(params.hostId, params.path);
      if (method === 'sftp.stat') return f.engine.files.stat(params.hostId, params.path);
      assert.fail('unexpected relay request ' + method);
    },
    relayUpload: (machine, params) => record('upload', machine, params),
    relayDownload: (machine, params) => record('download', machine, params),
  };
  await f.configure({ remotes: [{ id: relay, name: 'Fixture relay' }] }, { terminalHosts: { [relay]: ids } });
  const owner = await f.client();
  const up = localUpload(f.dir, { machine: relay, pack: true });
  const down = localDownload(f.dir, { machine: relay, pack: true });
  assert.equal((await owner.call('upload_file', up)).value?.status, 'done');
  assert.equal((await owner.call('download_file', down)).value?.status, 'done');
  assert.deepEqual(requests.map(({ kind, params }) => [kind, params.hostId, params.paths, params.opts.pack]), [
    ['upload', ids[0], [up.localPath], true],
    ['download', ids[0], ['/home/tester/fixture.bin'], true],
  ]);
  assert.deepEqual(backend.started, []);
  assert.ok(requests.every(({ params }) => typeof params.opts.archiveRoute === 'string' &&
    typeof params.opts.bridgeIntegrity === 'function'));
});

test('MCP remote direct copy keeps both endpoints and the job owner on the selected core', { timeout: 15000 }, async (t) => {
  const relay = 'fixture-relay';
  const f = await server(t);
  const local = mockFiles(f.engine);
  const worker = new Engine({ build: 'stage3-remote-stub', version: '0.5.0' });
  t.after(() => worker.shutdown());
  await worker.handle('config.set', { config: { hosts: [host(0), host(1)] } });
  const remote = mockFiles(worker);
  const requests = [];
  let advertised = [];
  f.engine.remotes = {
    sync() {},
    list() { return []; },
    closeAll() {},
    link(id) {
      assert.equal(id, relay);
      return { connect: async () => ({ info: { features: advertised } }) };
    },
    async handle(kind, { id, method, params }) {
      assert.equal(kind, 'call');
      assert.equal(id, relay);
      if (method === 'cfg.get') return { hosts: worker.config.hosts };
      requests.push(method);
      return worker.handle(method, params);
    },
  };
  await f.configure({ remotes: [{ id: relay, name: 'Fixture relay' }] },
    { terminalHosts: { local: [ids[1]], [relay]: [ids[0]] } });
  const owner = await f.client();
  const other = await f.client();
  const args = directDownload({ machine: relay, pack: true, waitSeconds: 0 });
  assert.match((await owner.call('download_file', args)).error, readonly, 'local selection is not permission on the remote core');
  await f.configure({}, { terminalHosts: { [relay]: ids } });
  assert.match((await owner.call('download_file', args)).error, /更新|版本较旧/);
  assert.deepEqual(requests, []);
  assert.deepEqual(f.prompts, []);

  advertised = ['sftp.agentCopy'];
  const copying = owner.call('download_file', args);
  const prompt = await f.prompt(copying);
  assert.deepEqual(remote.started, []);
  f.answer(prompt, true);
  const result = await copying;
  assert.ifError(result.error);
  assert.equal(result.value.status, 'done');
  const transfers = remote.started.map(({ hostId, toHostId, dir, paths, opts }) => [hostId, toHostId, dir, paths, opts.pack, opts.source]);
  assert.deepEqual(transfers, [[ids[0], ids[1], '/home/tester/incoming', ['/home/tester/fixture.bin'], true, 'mcp']]);
  assert.deepEqual(local.started, []);
  assert.ok(requests.includes('sftp.agentCopy') && requests.includes('sftp.agentCopyStatus'));
  const id = result.value.transfer;
  const workerId = [...remote.jobs.keys()][0];
  assert.notEqual(id, workerId);
  assert.match((await other.call('transfer_status', { transfer: id })).error, inaccessible);
  assert.match((await owner.call('transfer_status', { transfer: workerId })).error, inaccessible);
  assert.equal((await owner.call('transfer_status', { transfer: id })).value?.status, 'done');

  // Model the underlying copy falling back from an archive and then being interrupted.
  remote.jobs.get(workerId).pack = undefined;
  remote.fail(workerId);
  assert.match((await other.call('download_file', { resume: id })).error, inaccessible);
  const pending = owner.call('download_file', { resume: id, waitSeconds: 0 });
  f.answer(await f.prompt(pending), true);
  const resumed = await pending;
  assert.equal(resumed.value?.status, 'done');
  assert.notEqual(resumed.value.transfer, id);
  assert.deepEqual(remote.resumed, [workerId]);
  assert.ok(requests.includes('sftp.agentCopyResume'));
});

test('MCP archive worker verifies the route and guards both transfer directions', async (t) => {
  const { routeStamp } = require('../src/core/mcp-file-route');
  const f = await server(t);
  const backend = mockFiles(f.engine);
  const expectedRoute = routeStamp(f.engine.config.hosts, [ids[0]]);
  const common = { hostId: ids[0], agent: clientName, expectedRoute };
  await assert.rejects(f.engine.handle('sftp.agentArchive', {}), /参数无效/);
  for (const params of [
    { ...common, direction: 'upload', paths: [path.join(f.dir, 'archive.txt')], remoteDir: '/home/tester/incoming' },
    { ...common, direction: 'download', paths: ['/home/tester/archive.txt'], localDir: f.dir },
  ]) {
    await assert.rejects(f.engine.handle('sftp.agentArchive', { ...params, expectedRoute: 'wrong' }), /路由已变化/);
    const { id } = await f.engine.handle('sftp.agentArchive', params);
    assert.ok(backend.jobs.has(id));
  }
  assert.deepEqual(backend.started.map(({ kind }) => kind), ['upload', 'download']);
  for (const { opts } of backend.started) {
    assert.ok(opts.pack && opts.relay && opts.integrity);
    assert.doesNotThrow(opts.integrity.check);
  }
  await f.configure({ hosts: [host(0, 2022), host(1)] });
  assert.throws(backend.started[0].opts.integrity.check, /路由已变化/);
});
