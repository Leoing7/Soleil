'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Engine } = require('../src/core/engine');
const { startFakeSshd } = require('./fake-sshd');
const { trafficPort } = require('./v050-smoke-fixtures');
const { mkTmp } = require('./tmp');

const loopback = '127.0.0.1';
const password = 'synthetic SFTP integrity credential';
const remoteDir = '/home/tester/incoming';
const remoteFile = '/home/tester/body.bin';
const prefix = Buffer.from([0, 0xff, 0x80, 0x0a, 0x55, 0x0d]);
const body = Buffer.concat([prefix, Buffer.from('synthetic remainder\n')]);
const unrelated = Buffer.from([0, 0xff, 0x80, 0x0a, 0x55, 0x00]);
const changeError = /已变化|不一致|不匹配|不安全|不能|不可|完整性|前缀|重新|断点|内容|路径/;
const symlinkError = /符号链接|链接|不安全|不支持|普通/;
const environmentKeys = ['HOME', 'USERPROFILE', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'SSHDECK_XFER'];
let saved;

before(() => {
  saved = Object.fromEntries(environmentKeys.map((name) => [name, process.env[name]]));
  process.env.HOME = process.env.USERPROFILE = mkTmp('stage3-integrity-home');
  delete process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AGENT_PID;
  delete process.env.SSHDECK_XFER;
});

after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function fixture(t) {
  // Local transfer inputs must identify the real fixture, including when macOS exposes it through /var.
  const dir = fs.realpathSync(mkTmp('stage3-integrity'));
  const guests = [];
  const engine = new Engine({ build: 'stage3 integrity fixture', version: '0.5.0', cfgDir: dir, logDir: dir });
  const approvals = [];
  engine.addClient({
    role: 'gui',
    notify(event, prompt) {
      if (event !== 'prompt') return;
      assert.equal(prompt.kind, 'mcp');
      approvals.push(prompt.title);
      queueMicrotask(() => engine.answer({ id: prompt.id, answer: { accept: true } }));
    },
  });
  t.after(() => {
    engine.shutdown();
    for (const guest of guests) guest.close();
  });

  async function guest(id) {
    const endpoint = await startFakeSshd({ execReal: false, password });
    guests.push(endpoint);
    const home = path.join(endpoint.sftpRoot, endpoint.home);
    const host = { id, name: id, host: loopback, port: endpoint.port, username: 'tester', auth: 'password', password };
    fs.mkdirSync(path.join(home, 'incoming'));
    return { home, host, key: endpoint.hostKey };
  }

  const source = await guest('fixture-source');
  const target = await guest('fixture-target');
  const port = await trafficPort();
  const key = randomBytes(24).toString('hex');
  async function setHosts(from, to) {
    return engine.handle('config.set', { config: {
      hosts: [from.host, to.host], tunnels: [],
      knownHosts: { [loopback + ':' + from.host.port]: from.key, [loopback + ':' + to.host.port]: to.key },
      mcp: { enabled: true, port, key, requireKey: true, lan: false, level: 'control', confirm: true,
        allowFiles: true, terminalHosts: { local: [from.host.id, to.host.id] } },
    } });
  }
  await setHosts(source, target);
  for (let i = 0; i < 150 && !engine.mcp.listening; i++) await delay(10);
  assert.equal(engine.mcp.server.address().address, loopback);

  async function client(initialized) {
    let sid;
    let next = 0;
    async function rpc(method, params, notification = false) {
      const id = notification ? undefined : ++next;
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + key };
      if (sid) headers['Mcp-Session-Id'] = sid;
      const res = await fetch('http://' + loopback + ':' + port + '/mcp', {
        method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal: AbortSignal.timeout(10000),
      });
      assert.equal(res.status, notification ? 202 : 200);
      if (notification) return;
      if (method === 'initialize') {
        sid = res.headers.get('Mcp-Session-Id');
        assert.ok(sid);
      }
      const response = await res.json();
      assert.equal(response.id, id);
      return response;
    }
    if (initialized) {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'file integrity fixture' } });
      await rpc('notifications/initialized', undefined, true);
    }
    return async (name, args) => {
      const response = await rpc('tools/call', { name, arguments: args });
      const result = response.result;
      if (response.error || result?.isError) return { error: response.error?.message || result.content[0].text };
      return { value: JSON.parse(result.content[0].text) };
    };
  }
  return { engine, dir, approvals, source, target, guest, setHosts, client, call: await client(true) };
}

function location(f, mode) {
  const localFile = path.join(f.dir, 'body.bin');
  const from = mode === 'upload' ? localFile : path.join(f.source.home, 'body.bin');
  const to = mode === 'download' ? localFile : path.join(f.target.home, 'incoming', 'body.bin');
  const targetId = f.target.host.id;
  const sourceId = f.source.host.id;
  const request = mode === 'upload' ? { host: targetId, localPath: localFile, remoteDir }
    : mode === 'download' ? { host: sourceId, localDir: f.dir, remotePath: remoteFile }
      : { host: targetId, fromHost: sourceId, remotePath: remoteFile, remoteDir };
  fs.writeFileSync(from, body);
  return { to, from, request, mode, tool: mode === 'download' ? 'download_file' : 'upload_file' };
}

function interrupt(f, transfer, afterPrefix) {
  const { files } = f.engine;
  const using = files._with.bind(files);
  let injected = false;
  const starts = [];
  const name = { upload: 'put', download: 'get', copy: 'copyIn' }[transfer.mode];
  const writeOnHost = transfer.mode === 'download' ? f.source.host.id : f.target.host.id;
  files._with = (hostId, action, options) => using(hostId, async (backend, connection) => {
    if (hostId !== writeOnHost) return action(backend, connection);
    const patched = Object.create(backend);
    patched[name] = async (...args) => {
      if (injected) {
        starts.push((transfer.mode === 'copy' ? args[2]?.start : args[3]) || 0);
        return backend[name](...args);
      }
      injected = true;
      fs.writeFileSync(transfer.to, prefix);
      if (transfer.mode === 'copy') {
        // Drain this one stubbed write and report only the prefix that reached disk.
        for await (const _block of args[0]) { /* The source uses the real SFTP channel. */ }
        const job = [...files.jobs.values()].find((entry) => entry.status === 'running' && entry.kind === 'copy');
        assert.ok(job);
        job._plan.items.find((item) => item.src === remoteFile).off = prefix.length;
        job.done = prefix.length;
      } else args[2](prefix.length);
      if (afterPrefix) await afterPrefix();
      const error = new Error('fixture partial transfer');
      if (afterPrefix) error.connLost = true;
      throw error;
    };
    return action(patched, connection);
  }, options);
  return { injected: () => injected, starts };
}

async function startInterrupted(f, transfer, injection) {
  const failed = await f.call(transfer.tool, { ...transfer.request, waitSeconds: 8 });
  assert.match(failed.error, /fixture partial transfer/);
  assert.ok(injection.injected());
  assert.deepEqual(fs.readFileSync(transfer.to), prefix);
  const failedJob = f.engine.files.jobList().find((job) => job.resumable);
  assert.ok(failedJob, 'the initial attempt must leave a real resumable job');
  assert.match(failed.error, new RegExp('resume=' + failedJob.id));
  return failedJob;
}

for (const mode of ['upload', 'download', 'copy']) {
  test('MCP ' + mode + ' resumes only a verified target prefix', { timeout: 25000 }, async (t) => {
    await t.test('unchanged prefix', async (sub) => {
      const f = await fixture(sub);
      const transfer = location(f, mode);
      const injection = interrupt(f, transfer);
      const old = await startInterrupted(f, transfer, injection);
      const result = await f.call(transfer.tool, { resume: old.id, waitSeconds: 8 });
      assert.ifError(result.error);
      assert.equal(result.value.status, 'done');
      assert.deepEqual(injection.starts, [prefix.length], 'the resumed transfer must keep the verified prefix');
      assert.deepEqual(fs.readFileSync(transfer.from), body);
      assert.deepEqual(fs.readFileSync(transfer.to), body);
      assert.ok(f.approvals.length >= 2, 'initial and resume each require approval');
    });
    await t.test('same-sized regular replacement', async (sub) => {
      const f = await fixture(sub);
      const transfer = location(f, mode);
      const injection = interrupt(f, transfer);
      const old = await startInterrupted(f, transfer, injection);
      const substitute = transfer.to + '.fixture-replacement';
      fs.writeFileSync(substitute, unrelated);
      fs.renameSync(substitute, transfer.to);
      const approvals = f.approvals.length;
      const result = await f.call(transfer.tool, { resume: old.id, waitSeconds: 8 });
      assert.match(result.error, changeError);
      assert.equal(f.approvals.length, approvals, 'a changed target must be rejected before asking to resume');
      assert.deepEqual(injection.starts, [], 'resume must refuse before opening the target for write');
      assert.deepEqual(fs.readFileSync(transfer.to), unrelated);
      assert.deepEqual(fs.readFileSync(transfer.from), body);
    });
  });
}

test('MCP automatic reconnect rechecks the route before a new write attempt', { timeout: 25000 }, async (t) => {
  const f = await fixture(t);
  const replacement = await f.guest(f.target.host.id);
  const replacementFile = path.join(replacement.home, 'incoming', 'body.bin');
  fs.writeFileSync(replacementFile, unrelated);
  const transfer = location(f, 'upload');
  const injection = interrupt(f, transfer, () => f.setHosts(f.source, replacement));
  const result = await f.call(transfer.tool, { ...transfer.request, waitSeconds: 8 });
  assert.ok(injection.injected());
  assert.match(result.error, changeError);
  assert.deepEqual(injection.starts, []);
  assert.deepEqual(fs.readFileSync(transfer.to), prefix);
  assert.deepEqual(fs.readFileSync(replacementFile), unrelated);
  assert.deepEqual(fs.readFileSync(transfer.from), body);
});

test('MCP directory copy rejects both top-level and nested destination links', { skip: process.platform === 'win32', timeout: 25000 }, async (t) => {
  for (const kind of ['top-level directory', 'nested directory', 'nested file']) {
    await t.test(kind, async (sub) => {
      const f = await fixture(sub);
      const tree = path.join(f.source.home, 'tree');
      const destination = path.join(f.target.home, 'incoming', 'tree');
      const outside = path.join(f.target.home, 'separate-fixture');
      fs.mkdirSync(path.join(tree, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(tree, 'nested', 'body.bin'), body);
      fs.mkdirSync(outside);
      const protectedFile = path.join(outside, 'body.bin');
      fs.writeFileSync(protectedFile, unrelated);
      const relativeLink = (where, to, type) => fs.symlinkSync(path.relative(path.dirname(where), to), where, type);
      if (kind === 'top-level directory') {
        fs.mkdirSync(path.join(outside, 'nested'));
        fs.writeFileSync(path.join(outside, 'nested', 'body.bin'), unrelated);
        relativeLink(destination, outside, 'dir');
      } else if (kind === 'nested directory') {
        fs.mkdirSync(destination);
        relativeLink(path.join(destination, 'nested'), outside, 'dir');
      } else {
        fs.mkdirSync(path.join(destination, 'nested'), { recursive: true });
        relativeLink(path.join(destination, 'nested', 'body.bin'), protectedFile, 'file');
      }
      const result = await f.call('upload_file', {
        host: f.target.host.id, fromHost: f.source.host.id, remotePath: '/home/tester/tree', remoteDir, waitSeconds: 8,
      });
      assert.match(result.error, symlinkError);
      assert.deepEqual(fs.readFileSync(protectedFile), unrelated);
      if (kind === 'top-level directory') assert.deepEqual(fs.readFileSync(path.join(outside, 'nested', 'body.bin')), unrelated);
      assert.deepEqual(fs.readFileSync(path.join(tree, 'nested', 'body.bin')), body);
    });
  }
});

test('MCP pack requires an initialized current session for ordinary uploads and downloads', { timeout: 15000 }, async (t) => {
  const f = await fixture(t);
  const anon = await f.client(false);
  const writes = [];
  const jobs = new Map();
  const record = (type) => (_host, _paths, _dir, opts) => {
    assert.equal(opts.pack, true);
    const job = { id: 'j' + (writes.length + 1000), kind: type, status: 'done', total: 1, done: 1, files: 1, filesDone: 1 };
    writes.push(type);
    jobs.set(job.id, job);
    return { id: job.id };
  };
  f.engine.files.upload = record('upload');
  f.engine.files.download = record('download');
  f.engine.files.job = (id) => jobs.get(id);
  f.engine.files.wait = async (id) => jobs.get(id);
  for (const mode of ['upload', 'download']) {
    const transfer = location(f, mode);
    const args = { ...transfer.request, pack: true, waitSeconds: 0 };
    const before = writes.length;
    const prompts = f.approvals.length;
    const refused = await anon(transfer.tool, args);
    assert.match(refused.error, /初始化|会话/);
    assert.equal(writes.length, before);
    assert.equal(f.approvals.length, prompts);
    const approved = await f.call(transfer.tool, args);
    assert.ifError(approved.error);
    assert.equal(approved.value.status, 'done');
  }
  assert.deepEqual(writes, ['upload', 'download']);
});

test('MCP checks each directory member after a previous SFTP write', { skip: process.platform === 'win32', timeout: 35000 }, async (t) => {
  const cases = ['copy', 'upload', 'download'].flatMap((mode) =>
    ['destination file', 'destination ancestor'].map((link) => [mode, link]));
  cases.push(['copy', 'source file']);

  for (const [mode, link] of cases) {
    await t.test(mode + ' ' + link, async (sub) => {
      const f = await fixture(sub);
      const sourceTree = path.join(mode === 'upload' ? f.dir : f.source.home, 'dynamic-tree');
      const targetTree = path.join(mode === 'download' ? f.dir : path.join(f.target.home, 'incoming'), 'dynamic-tree');
      const sourceLink = link === 'source file';
      const outside = path.join(sourceLink ? f.source.home : mode === 'download' ? f.dir : f.target.home, 'private-outside');
      const sentinel = path.join(outside, 'body.bin');
      fs.mkdirSync(outside);
      fs.writeFileSync(sentinel, unrelated);
      const contents = new Map([
        ['west', Buffer.concat([body, Buffer.from('west')])],
        ['east', Buffer.concat([body, Buffer.from('east')])],
      ]);
      for (const [child, data] of contents) {
        const dir = path.join(sourceTree, child);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'body.bin'), data);
      }

      const from = f.source.host.id;
      const to = f.target.host.id;
      const remoteTree = '/home/tester/dynamic-tree';
      const args = mode === 'upload' ? { host: to, localPath: sourceTree, remoteDir }
        : mode === 'download' ? { host: from, remotePath: remoteTree, localDir: f.dir }
          : { host: to, fromHost: from, remotePath: remoteTree, remoteDir };
      const writeMethod = { copy: 'copyIn', upload: 'put', download: 'get' }[mode];
      const writeHost = mode === 'download' ? from : to;
      const { files } = f.engine;
      const acquire = files._with.bind(files);
      const writes = [];
      let injected;

      files._with = (host, action, options) => acquire(host, (backend, conn) => {
        if (host !== writeHost) return action(backend, conn);
        const wrapped = Object.create(backend);
        wrapped[writeMethod] = async (...values) => {
          const file = mode === 'download' ? values[1] : path.join(f.target.home, path.posix.relative('/home/tester', values[1]));
          writes.push(file);
          const result = await backend[writeMethod](...values);
          if (injected) return result;

          const [first] = path.relative(targetTree, file).split(path.sep);
          assert.ok(contents.has(first), 'injection must follow a real write to a planned member');
          assert.deepEqual(fs.readFileSync(file), contents.get(first));
          const second = [...contents.keys()].find((child) => child !== first);
          const secondFile = path.join(targetTree, second, 'body.bin');
          let linkPath;
          if (sourceLink) {
            linkPath = path.join(sourceTree, second, 'body.bin');
            fs.renameSync(linkPath, path.join(f.source.home, 'ordinary-source-fixture'));
          } else if (link === 'destination ancestor') {
            linkPath = path.dirname(secondFile);
          } else {
            fs.mkdirSync(path.dirname(secondFile), { recursive: true });
            linkPath = secondFile;
          }
          const pointed = link === 'destination ancestor' ? outside : sentinel;
          fs.symlinkSync(path.relative(path.dirname(linkPath), pointed), linkPath);
          injected = { first, secondFile, file, linkPath };
          return result;
        };
        return action(wrapped, conn);
      }, options);

      const tool = mode === 'download' ? 'download_file' : 'upload_file';
      const result = await f.call(tool, { ...args, waitSeconds: 8 });
      assert.ok(injected, 'first SFTP write did not finish and introduce the later link');
      assert.deepEqual(fs.readFileSync(injected.file), contents.get(injected.first));
      assert.ok(fs.lstatSync(injected.linkPath).isSymbolicLink());
      assert.deepEqual(fs.readFileSync(sentinel), unrelated, 'the separate fixture must be byte-for-byte unchanged');
      if (sourceLink) assert.equal(fs.existsSync(injected.secondFile), false, 'a later source link must not be followed');
      assert.match(result.error, /链接|路径|非普通|已变化/);
      assert.deepEqual(writes, [injected.file], 'the second member must be refused before a backend write');
      assert.ok(f.engine.pool.list().every(({ refs }) => refs === 0));
    });
  }
});
