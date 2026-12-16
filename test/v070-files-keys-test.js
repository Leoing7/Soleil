// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { Duplex, Readable, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { setTimeout: delay } = require('node:timers/promises');
const { before, after, test } = require('node:test');
const { utils } = require('ssh2');
const { Engine } = require('../src/core/engine');
const { ConfigStore } = require('../src/shared/configstore');
const keys = require('../src/core/keys');
const { parseAgentList } = require('../src/core/keys-audit');
const { archiveArgs, symlinkArgs, symlink, readlink } = require('../src/core/sftp-ops');
const { createThrottle, measureTransfer, resetTransferRate } = require('../src/core/sftp-throttle');
const { winTcp } = require('../src/core/rexec');
const { startFakeSshd } = require('./fake-sshd');
const { mkTmp } = require('./tmp');

const WINDOWS = process.platform === 'win32';
const LOOPBACK = '127.0.0.1';
const RATE = 64;
const envKeys = ['HOME', 'USERPROFILE', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'SSHDECK_XFER'];
let fixtureHome;
let savedEnv;

before(() => {
  savedEnv = Object.fromEntries(envKeys.map((name) => [name, process.env[name]]));
  fixtureHome = mkTmp('v070-files-keys-home');
  process.env.HOME = process.env.USERPROFILE = fixtureHome;
  delete process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AGENT_PID;
  delete process.env.SSHDECK_XFER;
});

after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

async function until(get, detail) {
  for (let i = 0; i < 100; i++) {
    const value = await get();
    if (value) return value;
    await delay(25);
  }
  throw new Error(detail);
}

async function fake(t, opts = {}) {
  const password = randomBytes(18).toString('hex');
  const ssh = await startFakeSshd({ password, tmpDir: fixtureHome, execReal: true, sftp: !WINDOWS, realPaths: !WINDOWS, ...opts });
  const home = path.join(ssh.sftpRoot, ssh.home);
  t.after(() => ssh.close());
  return { ssh, home, password };
}

function makeCore(t, accounts = [], rateLimitKBps = 0) {
  const dir = mkTmp('v070-core', fixtureHome);
  const store = new ConfigStore(dir, undefined, { storePrivateKeys: true });
  for (const { id, server, host, secrets } of accounts) {
    const { ssh, password } = server;
    store.upsertHost({ id, host: LOOPBACK, port: ssh.port, username: 'tester', auth: 'password', ...host }, { password, ...secrets });
    store.addKnownHost(`${LOOPBACK}:${ssh.port}`, ssh.hostKey);
  }
  store.setSettings({ files: { rateLimitKBps } });
  const core = new Engine({ store, build: 'v070-files-keys-fixture', version: '0.7.0', logDir: dir });
  t.after(() => core.shutdown());
  core.startPersistent({ startTunnels: false });
  return { core, store, rpc: (method, params = {}) => core.handle(method, params, null) };
}

function rotationGui(t, core, onEvent = () => {}) {
  const peer = {
    role: 'gui',
    closed: false,
    async call(method, { sessionEpoch }) {
      assert.equal(method, 'gui.rotationCheck');
      assert.equal(sessionEpoch, 1);
      return !peer.closed;
    },
    notify(event, data) { onEvent(event, data, peer); },
  };
  core.addClient(peer);
  t.after(() => { if (core.clients.has(peer)) core.removeClient(peer); });
  return (params) => core.handle('keys.rotate', { sessionEpoch: 1, ...params }, peer);
}

test('the token bucket limits bytes and releases a pending timer when a stream is destroyed', { timeout: 10000 }, async () => {
  assert.equal(createThrottle(0), null);
  assert.equal(createThrottle(63), null);
  const bytes = Buffer.alloc(80 * 1024, 11);
  const output = [];
  const sink = new Writable({ write(chunk, _encoding, next) { output.push(chunk); next(); } });
  const start = performance.now();
  await pipeline(Readable.from([bytes]), createThrottle(RATE), sink);
  assert.ok(performance.now() - start >= 1100, '80 KiB takes about 1¼ seconds at 64 KiB/s');
  assert.ok(Buffer.concat(output).equals(bytes));

  const stopped = createThrottle(RATE);
  const discard = new Writable({ write(_chunk, _encoding, next) { next(); } });
  const transfer = pipeline(Readable.from([Buffer.alloc(1024 * 1024)]), stopped, discard);
  const rejection = assert.rejects(transfer, /fixture stream stopped/);
  await until(() => stopped.timer, 'large chunk did not arm its rate-limit timer');
  stopped.destroy(new Error('fixture stream stopped'));
  await rejection;
  assert.equal(stopped.timer, null);
  assert.equal(stopped.pending, null);
});

test('transfer speed uses the most recent three seconds while ETA follows logical bytes', () => {
  const job = { total: 10000, done: 0, _wireDone: 0, speed: undefined, eta: undefined, retry: undefined };
  measureTransfer(job, 0);
  assert.equal(job.speed, undefined);
  assert.equal(job.eta, undefined);
  for (const [seconds, logical, wire] of [[1, 1000, 500], [2, 3000, 1500], [3, 5000, 2500], [4, 7000, 3500]]) {
    job.done = logical;
    job._wireDone = wire;
    measureTransfer(job, seconds * 1000);
  }
  assert.equal(job.speed, 1000);
  assert.equal(job.eta, 2);
  job.retry = 1;
  measureTransfer(job, 4250);
  assert.equal(job.speed, undefined);
  assert.equal(job.eta, undefined);
  job.retry = undefined;
  measureTransfer(job, 8000);
  assert.equal(job.speed, undefined);
  assert.equal(job.eta, undefined);
  resetTransferRate(job);
  assert.equal(job._wireDone, undefined);
});

test('single-file and packed transfers both honor the configured limit and publish download targets', { timeout: 25000 }, async (t) => {
  const server = await fake(t);
  const { core, rpc } = makeCore(t, [{ id: 'files', server }], RATE);
  const features = (await rpc('core.info')).features;
  for (const feature of ['sftp.archive', 'sftp.symlink', 'sftp.throttle', 'keys.batch']) assert.ok(features.includes(feature));
  const { path: remoteDir } = await rpc('sftp.list', { hostId: 'files', path: '' });
  const localDir = mkTmp('v070-download', fixtureHome);
  for (const pack of [false, true]) {
    const label = pack ? 'packed' : 'plain';
    const down = `download-${label}.bin`;
    const up = `upload-${label}.bin`;
    const data = randomBytes(160 * 1024);
    fs.writeFileSync(path.join(server.home, down), data);
    const local = path.join(localDir, up);
    fs.writeFileSync(local, data);
    const [{ id: downId }, { id: upId }] = await Promise.all([
      rpc('sftp.download', { hostId: 'files', paths: [path.posix.join(remoteDir, down)], localDir, pack }),
      rpc('sftp.upload', { hostId: 'files', paths: [local], remoteDir, pack }),
    ]);
    if (!pack) {
      await until(async () => {
        const job = (await rpc('state.get')).jobs.find((item) => item.id === downId);
        return job?.status === 'running' && job.speed > 0 && job.eta > 0;
      }, 'a running SFTP download did not publish speed and ETA');
    }
    const completed = await Promise.all([core.files.wait(downId), core.files.wait(upId)]);
    for (const job of completed) {
      assert.equal(job.status, 'done', job.error || 'transfer completed');
      assert.ok(job.endedAt - job.startedAt >= 2200, `${label} ${job.kind} ran through the limit`);
    }
    const download = (await rpc('state.get')).jobs.find((job) => job.id === downId);
    assert.equal(download.localDir, localDir);
    assert.equal(download.localTarget, path.join(localDir, down));
    assert.ok(fs.readFileSync(download.localTarget).equals(data));
    assert.ok(fs.readFileSync(path.join(server.home, up)).equals(data));
  }
});

test('cancelling a capped SSH download closes its rate stream', { timeout: 10000 }, async (t) => {
  const server = await fake(t);
  const { core, rpc } = makeCore(t, [{ id: 'cancel', server }], RATE);
  const { path: remoteDir } = await rpc('sftp.list', { hostId: 'cancel', path: '' });
  const { id } = await rpc('sftp.download', {
    hostId: 'cancel', paths: [path.posix.join(remoteDir, 'data.bin')], localDir: mkTmp('v070-cancel', fixtureHome),
  });
  const stream = await until(() => core.files.job(id)?._rateStream, 'capped download did not open a rate stream');
  await rpc('sftp.cancel', { id });
  const stopped = await core.files.wait(id);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped._rateStream, undefined);
  assert.ok(stream.destroyed);
  assert.equal(stream.timer, null);
});

for (const [backend, sftp] of [['sftp', true], ['exec', false]]) {
  test(`${backend} exclusive upload reports a collision and preserves the existing file`, { skip: WINDOWS, timeout: 10000 }, async (t) => {
    const server = await fake(t, { sftp });
    const { rpc } = makeCore(t, [{ id: 'exclusive', server }]);
    const { path: remoteDir, via } = await rpc('sftp.list', { hostId: 'exclusive', path: '' });
    assert.equal(via, backend);
    const local = mkTmp('v070-exclusive', fixtureHome);
    const existing = path.join(server.home, 'existing.txt');
    const sameName = path.join(local, 'existing.txt');
    const fresh = path.join(local, 'new.txt');
    fs.writeFileSync(existing, 'original document');
    fs.writeFileSync(sameName, 'replacement document');
    fs.writeFileSync(fresh, 'new document');
    const upload = async (file) => {
      const { id } = await rpc('sftp.upload', { hostId: 'exclusive', paths: [file], remoteDir, noClobber: true });
      return rpc('xfer.waitResult', { id });
    };
    assert.deepEqual(await upload(sameName), { status: 'error', conflict: true });
    assert.equal(fs.readFileSync(existing, 'utf8'), 'original document');
    assert.deepEqual(await upload(fresh), { status: 'done' });
    assert.equal(fs.readFileSync(path.join(server.home, 'new.txt'), 'utf8'), 'new document');
  });
}

function windowsForward() {
  const channel = new Duplex({ read() {}, write(_data, _encoding, next) { next(); } });
  const exec = new EventEmitter();
  let closed = false;
  const finish = (code) => {
    if (closed) return;
    closed = true;
    exec.emit('close', code);
  };
  Object.assign(exec, { stderr: new EventEmitter(), end() {}, close: () => finish(1) });
  let markForwarded;
  const forwarded = new Promise((resolve) => { markForwarded = resolve; });
  const client = {
    exec(_command, done) {
      done(null, exec);
      queueMicrotask(() => exec.emit('data', Buffer.from('PORT 32000\n')));
    },
    forwardOut(_fromHost, _fromPort, _toHost, _toPort, done) {
      done(null, channel);
      markForwarded();
    },
  };
  return { channel, connection: { client }, finish, forwarded };
}

test('Windows forwarding drains the delayed channel after the command exits successfully', { timeout: 3000 }, async () => {
  const fixture = windowsForward();
  const received = [];
  const output = new Writable({ write(data, _encoding, next) { received.push(data); next(); } });
  const result = winTcp(fixture.connection, () => 'fixture command', { output, timeoutMs: 1000 });
  await fixture.forwarded;
  fixture.channel.push(Buffer.from('first portion, '));
  fixture.finish(0);
  const tail = delay(50).then(() => {
    fixture.channel.push(Buffer.from('final portion'));
    fixture.channel.push(null);
  });
  assert.equal((await result).code, 0);
  assert.equal(Buffer.concat(received).toString('utf8'), 'first portion, final portion');
  await tail;
  assert.ok(fixture.channel.destroyed);
});

for (const cancellation of [true, false]) {
  test(`Windows forwarding releases the streams after ${cancellation ? 'cancellation' : 'timeout'}`, { timeout: 3000 }, async () => {
    const fixture = windowsForward();
    const output = new Writable({ write(_data, _encoding, next) { next(); } });
    const running = winTcp(fixture.connection, () => 'fixture command', { output, timeoutMs: cancellation ? 1000 : 80 });
    const failure = assert.rejects(running, cancellation ? /fixture forwarding stopped/ : /传输超时/);
    await fixture.forwarded;
    fixture.finish(0);
    if (cancellation) output.destroy(new Error('fixture forwarding stopped'));
    await failure;
    assert.ok(fixture.channel.destroyed);
    assert.ok(output.destroyed);
  });
}

test('archive and link names must be single leaves, and elevated mutations need confirmation', () => {
  const base = { hostId: 'fixture', dir: '/fixture/folder' };
  const archive = { ...base, names: ['notes.txt'], format: 'tar.gz', archiveName: 'bundle.tar.gz' };
  const link = { ...base, name: 'notes-link', target: 'notes.txt' };
  for (const name of ['folder/notes.txt', '.', '..', 'two\nlines']) {
    assert.throws(() => archiveArgs({ ...archive, names: [name] }), /单个名称/);
    assert.throws(() => archiveArgs({ ...archive, archiveName: name }), /单个名称/);
    assert.throws(() => symlinkArgs({ ...link, name }), /单个名称/);
  }
  assert.throws(() => archiveArgs({ ...archive, sudo: true }), /确认/);
  assert.throws(() => symlinkArgs({ ...link, sudo: true }), /确认/);
  assert.throws(() => symlinkArgs({ ...link, target: '' }), /路径无效/);
  assert.deepEqual(archiveArgs({ ...archive, names: ['-notes.txt', '-notes.txt'] }).names, ['-notes.txt']);
});

test('in-place packaging on fake SSH preserves existing destinations and records operations', { timeout: 15000 }, async (t) => {
  const server = await fake(t);
  const { rpc } = makeCore(t, [{ id: 'archive', server }]);
  const { path: dir } = await rpc('sftp.list', { hostId: 'archive', path: '' });
  const name = '-notes.txt';
  fs.writeFileSync(path.join(server.home, name), 'fixture document');
  const format = ['tar.gz'];
  if (WINDOWS || spawnSync('zip', ['-v'], { stdio: 'ignore' }).status === 0) format.push('zip');
  for (const extension of format) {
    const archiveName = '-bundle.' + extension;
    const archive = { hostId: 'archive', dir, names: [name], format: extension, archiveName };
    const calls = await Promise.allSettled([rpc('sftp.archive', archive), rpc('sftp.archive', archive)]);
    assert.equal(calls.filter((call) => call.status === 'fulfilled').length, 1);
    assert.equal(calls.filter((call) => call.status === 'rejected' && /同名/.test(call.reason.message)).length, 1);
    const archiveFile = path.join(server.home, archiveName);
    const original = fs.readFileSync(archiveFile);
    assert.ok(original.includes(Buffer.from(extension === 'zip' ? 'PK' : [31, 139])));
    await assert.rejects(rpc('sftp.archive', archive), /同名/);
    assert.ok(fs.readFileSync(archiveFile).equals(original));

    const output = `checked-${extension}`;
    await rpc('sftp.extract', { hostId: 'archive', path: path.posix.join(dir, archiveName), dest: path.posix.join(dir, output) });
    assert.equal(fs.readFileSync(path.join(server.home, output, name), 'utf8'), 'fixture document');
  }
  const operations = await rpc('activity.list', { kind: 'file', hostId: 'archive' });
  assert.equal(operations.filter((entry) => entry.op === 'archive').length, format.length);
});

test('fake SSH creates links and resolves directory and file targets with a read-only call', { skip: WINDOWS, timeout: 15000 }, async (t) => {
  const server = await fake(t);
  const { rpc } = makeCore(t, [{ id: 'links', server }]);
  const { path: dir } = await rpc('sftp.list', { hostId: 'links', path: '' });
  const canonicalDir = fs.realpathSync(dir);
  const target = 'projects/demo/main.py';
  const file = await rpc('sftp.symlink', { hostId: 'links', dir, name: 'source link', target });
  const directory = await rpc('sftp.symlink', { hostId: 'links', dir, name: 'folder link', target: 'projects' });
  const history = await rpc('activity.list', { kind: 'file', hostId: 'links' });
  assert.equal(history.filter((entry) => entry.op === 'symlink').length, 2);
  assert.deepEqual(await rpc('sftp.readlink', { hostId: 'links', path: file.path }),
    { target, path: path.posix.join(canonicalDir, target), type: 'f' });
  assert.deepEqual(await rpc('sftp.readlink', { hostId: 'links', path: directory.path }),
    { target: 'projects', path: path.posix.join(canonicalDir, 'projects'), type: 'd' });
  assert.equal(fs.readlinkSync(path.join(server.home, 'source link')), target);
  assert.deepEqual(await rpc('activity.list', { kind: 'file', hostId: 'links' }), history);
  await assert.rejects(rpc('sftp.symlink', { hostId: 'links', dir, name: 'source link', target: 'README.md' }), /同名/);
});

test('typed SFTP handles a server whose realpath leaves the last symlink intact', { skip: WINDOWS }, async () => {
  const dir = mkTmp('v070-typed-links', fixtureHome);
  fs.writeFileSync(path.join(dir, 'source.txt'), 'typed fixture');
  const server = {
    symlink: fs.symlink,
    readlink: fs.readlink,
    lstat: fs.lstat,
    realpath: (file, done) => done(null, path.posix.resolve(file)),
  };
  const backend = { via: 'sftp' };
  const connection = { sftp: async () => server };
  const first = await symlink(backend, connection, { dir, name: 'first', target: 'source.txt' }, null);
  const second = await symlink(backend, connection, { dir, name: 'second', target: 'first' }, null);
  const result = await readlink(backend, connection, second.path, null);
  assert.deepEqual(result, { target: 'first', path: path.join(dir, 'source.txt'), type: 'f' });
  assert.equal(fs.readlinkSync(first.path), 'source.txt');
});

test('the key audit repairs private permissions and refuses files or aliases outside the scope', { skip: WINDOWS }, async (t) => {
  const { rpc } = makeCore(t);
  const name = 'fixture_permission';
  const key = await rpc('keys.generate', { name });
  fs.chmodSync(key.path, 0o644);
  const warning = (await rpc('keys.list')).keys.find((item) => item.name === name);
  assert.equal(warning.permWarning, true);
  assert.equal(warning.mode, '0644');
  const repaired = await rpc('keys.fixPerm', { path: '~/.ssh/' + name });
  assert.equal(repaired.permWarning, false);
  assert.equal(repaired.mode, '0600');
  assert.equal(fs.statSync(key.path).mode & 0o777, 0o600);

  const outside = path.join(fixtureHome, 'other-file');
  fs.copyFileSync(key.path, outside);
  fs.chmodSync(outside, 0o644);
  const alias = path.join(path.dirname(key.path), 'fixture_outside_link');
  fs.symlinkSync(outside, alias);
  await assert.rejects(rpc('keys.fixPerm', { path: outside }), /目录内/);
  await assert.rejects(rpc('keys.fixPerm', { path: alias }), /目录内/);
  await assert.rejects(rpc('keys.fixPerm', { path: key.path + '.pub' }), /目录内/);
  assert.equal(fs.statSync(outside).mode & 0o777, 0o644);
});

test('agent summaries expose fingerprints and comments and handle an absent agent', async (t) => {
  const parsed = parseAgentList('256 SHA256:Zml4dHVyZQ test computer (ED25519)\n');
  assert.deepEqual(parsed, [{ bits: 256, fingerprint: 'SHA256:Zml4dHVyZQ', comment: 'test computer', type: 'ED25519' }]);
  if (!WINDOWS) {
    const { rpc } = makeCore(t);
    assert.deepEqual(await rpc('keys.agentList'), { available: false, keys: [] });
  }
});

test('key generation validates candidates before writing and retries parser failures', (t) => {
  const name = 'fixture_generate_retry';
  const passphrase = 'test fixture passphrase';
  const file = path.join(fixtureHome, '.ssh', name);
  let attempt = 0;
  const generate = t.mock.method(utils, 'generateKeyPairSync', () => ({
    private: 'fixture candidate ' + ++attempt, public: 'fixture public ' + attempt,
  }));
  const unwritten = [];
  const parse = t.mock.method(utils, 'parseKey', () => {
    unwritten.push(!fs.existsSync(file) && !fs.existsSync(file + '.pub'));
    if (attempt === 1) return new Error('fixture parser rejected candidate');
    if (attempt === 2) throw new Error('fixture parser threw');
    return { isPrivateKey: () => attempt === 4 };
  });

  assert.deepEqual(keys.generate({ name, passphrase }), { path: file, publicKey: 'fixture public 4' });
  assert.equal(generate.mock.callCount(), 4);
  assert.deepEqual(parse.mock.calls.map((call) => call.arguments), [1, 2, 3, 4].map((n) => ['fixture candidate ' + n, passphrase]));
  assert.deepEqual(unwritten, [true, true, true, true]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'fixture candidate 4');
  assert.equal(fs.readFileSync(file + '.pub', 'utf8'), 'fixture public 4\n');
});

test('key generation stops after five invalid candidates without writing either key', (t) => {
  const name = 'fixture_generate_exhausted';
  const file = path.join(fixtureHome, '.ssh', name);
  const generate = t.mock.method(utils, 'generateKeyPairSync', () => ({ private: 'invalid fixture', public: 'fixture public' }));
  const parse = t.mock.method(utils, 'parseKey', () => new Error('fixture parser failed'));
  assert.throws(() => keys.generate({ name }), /未能生成可解析的私钥/);
  assert.equal(generate.mock.callCount(), 5);
  assert.equal(parse.mock.callCount(), 5);
  assert.ok(parse.mock.calls.every((call) => call.arguments[1] === undefined));
  assert.ok(!fs.existsSync(file));
  assert.ok(!fs.existsSync(file + '.pub'));
});

function authorizedPath(server) {
  const admin = path.join(server.ssh.sftpRoot, 'ProgramData', 'ssh', 'administrators_authorized_keys');
  return fs.existsSync(admin) ? admin : path.join(server.home, '.ssh', 'authorized_keys');
}

const containsPublic = (file, publicLine) => {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).some((line) => line.trim() === publicLine.trim()); }
  catch { return false; }
};

function seedAuthorized(server, publicLine) {
  fs.writeFileSync(authorizedPath(server), publicLine + '\n', { mode: 0o600 });
}

test('batch installation distinguishes a new authorized key from one already present', { timeout: 12000 }, async (t) => {
  const added = await fake(t, { pubkey: true });
  const present = await fake(t, { pubkey: true });
  const key = keys.generate({ name: 'fixture_batch' });
  if (!WINDOWS) seedAuthorized(present, key.publicKey);
  const { rpc } = makeCore(t, [{ id: 'added', server: added }, { id: 'present', server: present }]);
  if (WINDOWS) await rpc('keys.copyId', { hostId: 'present', publicKey: key.publicKey });
  const { results } = await rpc('keys.batchCopyId', { hostIds: ['added', 'present'], publicKey: key.publicKey });
  assert.deepEqual(results.map(({ hostId, status }) => [hostId, status]), [['added', 'added'], ['present', 'exists']]);
  assert.ok(containsPublic(authorizedPath(added), key.publicKey));
  assert.ok(containsPublic(authorizedPath(present), key.publicKey));
});

test('installation keeps an existing public key with its original comment or restrictions', { timeout: 12000 }, async (t) => {
  const server = await fake(t);
  const key = keys.generate({ name: 'fixture_restricted', comment: 'installation fixture' });
  const { rpc } = makeCore(t, [{ id: 'restricted', server }]);
  await rpc('keys.copyId', { hostId: 'restricted', publicKey: key.publicKey });
  const keyFields = key.publicKey.split(' ').slice(0, 2).join(' ');
  const original = keyFields + ' original fixture comment';
  for (const line of [original, 'restrict,from="127.0.0.1" ' + original]) {
    seedAuthorized(server, line);
    const file = authorizedPath(server);
    const before = fs.readFileSync(file);
    const { results } = await rpc('keys.batchCopyId', { hostIds: ['restricted'], publicKey: key.publicKey });
    assert.equal(results[0].status, 'exists');
    assert.ok(fs.readFileSync(file).equals(before), 'the existing authorization line stays byte-for-byte intact');
  }
});

test('rotation authenticates with the new key, persists the host and backs up before revoking', { timeout: 25000 }, async (t) => {
  const server = await fake(t, { pubkey: true });
  const old = keys.generate({ name: 'fixture_rotation_old' });
  const passphrase = randomBytes(18).toString('hex');
  const { core, store, rpc } = makeCore(t, [{ id: 'migrate', server }]);
  await rpc('keys.copyId', { hostId: 'migrate', publicKey: old.publicKey });
  store.upsertHost({ ...store.data.hosts[0], auth: 'key', keyPath: '~/.ssh/fixture_rotation_old' });
  core.applyStore();
  const result = await rotationGui(t, core)({
    oldPath: old.path, hostIds: ['migrate'], name: 'fixture_rotation_new', passphrase, revoke: true,
  });
  const [row] = result.results;
  assert.equal(row.status, 'migrated', row.error);
  assert.equal(row.revoke, 'revoked', result.revokeReason || row.error);
  assert.equal(store.data.hosts[0].keyPath, '~/.ssh/fixture_rotation_new');
  assert.equal(store.data.hosts[0].auth, 'key');
  assert.ok(store.hasSecret('h:migrate:passphrase'));
  assert.ok(!JSON.stringify(result).includes(passphrase), 'rotation metadata omits the passphrase');
  const file = authorizedPath(server);
  assert.ok(!containsPublic(file, old.publicKey), 'old public key has been revoked');
  const backup = fs.readdirSync(path.dirname(file)).find((name) => name.startsWith(path.basename(file) + '.sshdeck-') && name.endsWith('.bak'));
  assert.ok(backup && containsPublic(path.join(path.dirname(file), backup), old.publicKey), 'backup retains the old public key');
  assert.equal(await core.pool.probe(core.host('migrate'), { interactive: false }), true);
});

test('one failed key-only verification preserves that host and leaves the old key on both hosts', { timeout: 25000 }, async (t) => {
  const old = keys.generate({ name: 'fixture_partial_old' });
  const parsed = utils.parseKey(old.publicKey);
  assert.ok(!(parsed instanceof Error) && !Array.isArray(parsed), 'old fixture has one usable public key');
  const accepts = await fake(t, { pubkey: true });
  const oldOnly = await fake(t, { fixture: { publicKey: parsed } });
  const oldPath = '~/.ssh/fixture_partial_old';
  const { core, store, rpc } = makeCore(t, [{ id: 'accepts', server: accepts }, { id: 'old-only', server: oldOnly }]);
  for (const hostId of ['accepts', 'old-only']) {
    await rpc('keys.copyId', { hostId, publicKey: old.publicKey });
    const host = store.data.hosts.find((entry) => entry.id === hostId);
    store.upsertHost({ ...host, auth: 'key', keyPath: oldPath });
  }
  core.applyStore();
  const original = store.forRenderer().hosts.find((host) => host.id === 'old-only');
  const result = await rotationGui(t, core)({
    oldPath: old.path, hostIds: ['accepts', 'old-only'], name: 'fixture_partial_new', revoke: true,
  });
  assert.deepEqual(result.results.map(({ hostId, status, install, revoke }) => [hostId, status, install, revoke]),
    [['accepts', 'migrated', 'added', 'retained'], ['old-only', 'verify_error', 'added', 'retained']]);
  assert.match(result.revokeReason, /尚未验证并迁移/);
  assert.deepEqual(store.forRenderer().hosts.find((host) => host.id === 'old-only'), original);
  assert.equal(store.data.hosts.find((host) => host.id === 'accepts').keyPath, '~/.ssh/fixture_partial_new');
  assert.ok(containsPublic(authorizedPath(accepts), old.publicKey));
  assert.ok(containsPublic(authorizedPath(oldOnly), old.publicKey));
  assert.equal(await core.pool.probe(core.host('old-only'), { interactive: false }), true);
});

test('a rotation stops before migrating when its initiating desktop session closes', { timeout: 20000 }, async (t) => {
  const server = await fake(t, { pubkey: true });
  const old = keys.generate({ name: 'fixture_expired_old' });
  const { core, store, rpc } = makeCore(t, [{ id: 'expired', server }]);
  await rpc('keys.copyId', { hostId: 'expired', publicKey: old.publicKey });
  store.upsertHost({ ...store.data.hosts[0], auth: 'key', keyPath: '~/.ssh/fixture_expired_old' });
  core.applyStore();
  const original = store.forRenderer().hosts[0];
  rotationGui(t, core);
  let closed = false;
  const rotate = rotationGui(t, core, (event, progress, peer) => {
    if (event === 'keys.rotateProgress' && progress.status === 'verified') {
      core.removeClient(peer);
      peer.closed = closed = true;
    }
  });
  const { results } = await rotate({
    oldPath: old.path, hostIds: ['expired'], name: 'fixture_expired_new', requestId: 'closing-rotation', revoke: true,
  });
  assert.ok(closed);
  assert.equal(results[0].status, 'config_error');
  assert.equal(results[0].revoke, 'retained');
  assert.deepEqual(store.forRenderer().hosts[0], original);
  assert.ok(containsPublic(authorizedPath(server), old.publicKey));
  assert.equal(await core.pool.probe(core.host('expired'), { interactive: false }), true);
});

test('changing the newly saved credential preserves the old public key', { timeout: 20000 }, async (t) => {
  const server = await fake(t, { pubkey: true });
  const old = keys.generate({ name: 'fixture_changed_old' });
  const passphrase = randomBytes(18).toString('hex');
  const replacement = randomBytes(18).toString('hex');
  const secret = 'h:changed:passphrase';
  const { core, store, rpc } = makeCore(t, [{ id: 'changed', server }]);
  await rpc('keys.copyId', { hostId: 'changed', publicKey: old.publicKey });
  store.upsertHost({ ...store.data.hosts[0], auth: 'key', keyPath: '~/.ssh/fixture_changed_old' });
  core.applyStore();
  const rotate = rotationGui(t, core, (event, progress) => {
    if (event === 'keys.rotateProgress' && progress.status === 'migrated') {
      store.setSecret(secret, replacement);
      core.applyStore();
    }
  });
  const result = await rotate({
    oldPath: old.path, hostIds: ['changed'], name: 'fixture_changed_new', requestId: 'changed-credential', passphrase, revoke: true,
  });
  const [row] = result.results;
  assert.equal(row.status, 'migrated', row.error);
  assert.equal(row.revoke, 'retained');
  assert.ok(store.getSecret(secret) === replacement, 'the later credential change is kept');
  const file = authorizedPath(server);
  assert.ok(containsPublic(file, old.publicKey), 'the old public key is still available');
  assert.ok(!fs.readdirSync(path.dirname(file)).some((name) => name.endsWith('.bak')), 'no revocation write started');
});
