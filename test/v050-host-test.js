'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { startFakeSshd } = require('./fake-sshd');
const { mkTmp } = require('./tmp');

const FIXTURE_PASSWORD = 'v050 synthetic SSH credential';
const LOOPBACK = '127.0.0.1';
const BEGIN = '# >>> Soleil 生成，请勿手改 >>>';
const END = '# <<< Soleil <<<';

const originalEnv = {};
let testHome;
before(() => {
  testHome = mkTmp('v050-host-home');
  for (const key of ['HOME', 'USERPROFILE', 'SSH_AUTH_SOCK']) originalEnv[key] = process.env[key];
  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  delete process.env.SSH_AUTH_SOCK;
});
after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fixtureDir(prefix) {
  return fs.mkdtempSync(path.join(testHome, prefix));
}

function readFile(file) {
  try { return fs.readFileSync(file); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function stageFailure(file, action) {
  const rename = fs.renameSync;
  let attempted = false;
  fs.renameSync = (from, to) => {
    if (to !== file) return rename(from, to);
    attempted = true;
    throw Object.assign(new Error('fixture write denied'), { code: 'EACCES' });
  };
  try { assert.throws(action); } finally { fs.renameSync = rename; }
  assert.equal(attempted, true, 'reached the injected failure');
}

async function server(t, options = {}) {
  const root = fixtureDir('sftp-');
  fs.mkdirSync(path.join(root, 'home', 'tester'), { recursive: true });
  const sshd = await startFakeSshd({ execReal: true, sftpRoot: root, password: FIXTURE_PASSWORD, ...options });
  t.after(() => sshd.close());
  return sshd;
}

function host(id, target, jumpHostId) {
  return { id, name: id, host: LOOPBACK, port: target.port, username: 'tester', auth: 'password', password: FIXTURE_PASSWORD, jumpHostId };
}

async function diagnosisFixture(t, hosts, known, rejectedSecrets = []) {
  const { Engine } = require('../src/core/engine');
  const { diagnose } = require('../src/core/connection-diagnostics');
  const engine = new Engine({ build: 'v050-fixture', version: '0.5.0' });
  t.after(() => engine.shutdown());
  await engine.handle('config.set', { config: { hosts, knownHosts: known } });
  const prompts = [];
  engine.ask = async (prompt) => { prompts.push(prompt.kind); return null; };
  const before = JSON.stringify(engine.config);
  const knownFile = path.join(testHome, '.ssh', 'known_hosts');
  const initialKnownFile = readFile(knownFile);
  return {
    prompts,
    async run(id) {
      const result = await diagnose(engine, id);
      assert.equal(JSON.stringify(engine.config) === before, true, 'diagnosis does not modify configuration or trust');
      assert.deepEqual(readFile(knownFile), initialKnownFile);
      for (const secret of [FIXTURE_PASSWORD, ...rejectedSecrets]) {
        assert.equal(JSON.stringify(result).includes(secret), false, 'diagnostic output omits credentials');
      }
      return result;
    },
  };
}

async function closedLoopbackPort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, LOOPBACK, resolve);
  });
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  return port;
}

test('diagnostics follows and authenticates every hop with the fake SSH servers', { timeout: 15000 }, async (t) => {
  const first = await server(t);
  const middle = await server(t);
  const last = await server(t);
  const hosts = [host('first', first), host('middle', middle, 'first'), host('last', last, 'middle')];
  const known = Object.fromEntries([first, middle, last].map((sshd) => [`${LOOPBACK}:${sshd.port}`, sshd.hostKey]));
  const fixture = await diagnosisFixture(t, hosts, known);
  const result = await fixture.run('last');
  assert.equal(result.ok, true);
  assert.deepEqual(result.stages.map((stage) => stage.hostId), ['first', 'middle', 'last']);
  assert.deepEqual(result.stages.map((stage) => stage.forwarded), [false, true, true]);
  assert.deepEqual(result.stages.map((stage) => stage.address), [LOOPBACK, undefined, undefined]);
  for (const stage of result.stages) {
    assert.ok(Number.isFinite(stage.tcpMs) && stage.tcpMs >= 0);
    assert.ok(stage.sshVersion);
    assert.equal(stage.hostKey, 'match');
    assert.ok(stage.allowed.includes('password'));
    assert.ok(stage.attempts.some((attempt) => ['password', 'keyboard-interactive'].includes(attempt.method) && attempt.result === 'accepted'));
  }
  assert.equal(result.shell, true);
  assert.equal(result.sftp, 'available');
  assert.deepEqual(fixture.prompts, []);
});

test('diagnostics reports command fallback when the fake SSH server has no SFTP', { timeout: 10000 }, async (t) => {
  const sshd = await server(t, { sftp: 'exit1' });
  const target = host('no-sftp', sshd);
  const fixture = await diagnosisFixture(t, [target], { [`${LOOPBACK}:${sshd.port}`]: sshd.hostKey });
  const result = await fixture.run(target.id);
  assert.equal(result.stages.length, 1);
  assert.equal(result.stages[0].hostKey, 'match');
  assert.equal(result.ok, true);
  assert.equal(result.shell, true);
  assert.equal(result.sftp, 'command');
});

test('diagnostics stops on an altered host key before any later hop', { timeout: 10000 }, async (t) => {
  const first = await server(t);
  const second = await server(t);
  const later = await server(t);
  const hosts = [host('first', first), host('changed', second, 'first'), host('later', later, 'changed')];
  const known = { [`${LOOPBACK}:${first.port}`]: first.hostKey, [`${LOOPBACK}:${second.port}`]: later.hostKey };
  const fixture = await diagnosisFixture(t, hosts, known);
  const result = await fixture.run('later');
  assert.equal(result.ok, false);
  assert.deepEqual(result.stages.map((stage) => stage.hostId), ['first', 'changed']);
  assert.equal(result.stages[1].hostKey, 'changed');
  assert.ok(result.stages[1].reason && result.stages[1].advice);
  assert.deepEqual(fixture.prompts, []);
});

test('diagnostics stops after unavailable TCP or failed authentication', { timeout: 15000 }, async (t) => {
  const sshd = await server(t);
  const first = host('auth-test', sshd);
  const bad = { ...first, id: 'bad-auth', password: 'v050 synthetic unaccepted credential' };
  const missing = { ...first, id: 'missing-auth', password: undefined };
  const closed = { ...first, id: 'closed-port', port: await closedLoopbackPort() };
  const known = { [`${LOOPBACK}:${sshd.port}`]: sshd.hostKey };
  const fixture = await diagnosisFixture(t, [bad, missing, closed], known, [bad.password]);
  const results = [];
  for (const target of [bad, missing, closed]) {
    const result = await fixture.run(target.id);
    assert.equal(result.ok, false);
    assert.deepEqual(result.stages.map((stage) => stage.hostId), [target.id]);
    const [stage] = result.stages;
    assert.ok(stage.reason && stage.advice);
    results.push(stage);
  }
  assert.ok(results[0].attempts.some((attempt) => ['password', 'keyboard-interactive'].includes(attempt.method) && attempt.result === 'rejected'));
  assert.match(JSON.stringify(results[1]), /密码|password/i);
  assert.deepEqual(fixture.prompts, []);
});

test('diagnostics rejects an unconfirmed host before authentication', { timeout: 10000 }, async (t) => {
  const sshd = await server(t);
  const target = host('first-key', sshd);
  const fixture = await diagnosisFixture(t, [target], {});
  const result = await fixture.run(target.id);
  assert.equal(result.ok, false);
  const [stage] = result.stages;
  assert.equal(stage.hostKey, 'first');
  assert.deepEqual(stage.attempts, []);
  assert.ok(stage.fingerprint.startsWith('SHA256:'));
  assert.match(stage.advice, /指纹/);
  assert.equal(result.shell, null);
  assert.equal(result.sftp, null);
  assert.deepEqual(fixture.prompts, []);
});

test('diagnostics gives the saved host key precedence over a conflicting system entry', { timeout: 10000 }, async (t) => {
  const { createHmac } = require('node:crypto');
  const actual = await server(t);
  const previous = await server(t);
  const dir = path.join(testHome, '.ssh');
  const file = path.join(dir, 'known_hosts');
  const before = readFile(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  t.after(() => fs.writeFileSync(file, before || Buffer.alloc(0), { mode: 0o600 }));
  const salt = Buffer.alloc(20, 0x5a);
  const address = '[127.0.0.1]:' + actual.port;
  const digest = createHmac('sha1', salt).update(address).digest('base64');
  const entry = ['|1|' + salt.toString('base64') + '|' + digest, actual.hostKey.type, actual.hostKey.key].join(' ');
  fs.writeFileSync(file, entry + '\n', { mode: 0o600 });
  const { check } = require('../src/core/knownhosts');
  assert.equal(check(LOOPBACK, actual.port, actual.hostKey.type, actual.hostKey.key).status, 'match');
  const target = host('pinned-host', actual);
  const fixture = await diagnosisFixture(t, [target], { [`${LOOPBACK}:${actual.port}`]: previous.hostKey });
  const result = await fixture.run(target.id);
  assert.equal(result.ok, false);
  assert.equal(result.stages[0].hostKey, 'changed');
  assert.deepEqual(result.stages[0].attempts, []);
  assert.equal(result.shell, null);
  assert.equal(result.sftp, null);

  fs.writeFileSync(file, '@revoked ' + entry + '\n');
  const revokedFixture = await diagnosisFixture(t, [target], { [`${LOOPBACK}:${actual.port}`]: actual.hostKey });
  const revoked = await revokedFixture.run(target.id);
  assert.equal(revoked.ok, false);
  assert.equal(revoked.stages[0].hostKey, 'revoked');
  assert.deepEqual(revoked.stages[0].attempts, []);
});

test('diagnostics records a refused fixture key without disclosing it', { timeout: 10000 }, async (t) => {
  const { utils } = require('ssh2');
  let fixtureKey;
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = utils.generateKeyPairSync('ed25519');
    if (!(utils.parseKey(candidate.private) instanceof Error)) {
      fixtureKey = candidate.private;
      break;
    }
  }
  assert.ok(fixtureKey, 'generated a usable, temporary test key');
  const keyPath = path.join(fixtureDir('key-'), 'identity');
  fs.writeFileSync(keyPath, fixtureKey, { mode: 0o600 });
  const sshd = await server(t, { pubkey: true });
  const target = { ...host('unaccepted-key', sshd), auth: 'key', keyPath, password: undefined };
  const fixture = await diagnosisFixture(t, [target], { [`${LOOPBACK}:${sshd.port}`]: sshd.hostKey }, [fixtureKey]);
  const result = await fixture.run(target.id);
  assert.equal(result.ok, false);
  const [stage] = result.stages;
  assert.ok(stage.allowed.includes('publickey'));
  assert.ok(stage.attempts.some((attempt) => attempt.method === 'publickey' && attempt.result === 'rejected'));
  assert.match(stage.reason, /私钥被拒绝/);
  assert.deepEqual(fixture.prompts, []);
});

test('diagnostics reports a forwarding failure without resolving the failed hop locally', { timeout: 10000 }, async (t) => {
  const sshd = await server(t);
  const first = host('forwarder', sshd);
  const broken = { ...first, id: 'broken-hop', port: await closedLoopbackPort(), jumpHostId: first.id };
  const fixture = await diagnosisFixture(t, [first, broken], { [`${LOOPBACK}:${sshd.port}`]: sshd.hostKey });
  const result = await fixture.run(broken.id);
  assert.equal(result.ok, false);
  assert.deepEqual(result.stages.map((stage) => stage.hostId), [first.id, broken.id]);
  const failed = result.stages[1];
  assert.equal(failed.forwarded, true);
  assert.equal(failed.address, undefined);
  assert.equal(failed.tcpMs, null);
  assert.match(failed.reason, /转发/);
  assert.equal(result.shell, null);
});

function exportFixture(hosts, openExternal = async () => {}, hasCode = () => true) {
  const { createSshExport } = require('../src/main/ssh-export');
  const home = fixtureDir('export-home-');
  const dir = path.join(home, '.ssh');
  const file = path.join(dir, 'config');
  const exporter = createSshExport({ home, getHosts: () => hosts, openExternal, hasCode, now: () => Date.UTC(2026, 10, 20, 12) });
  return { home, dir, file, exporter };
}

test('SSH export preserves unrelated bytes, resolves an alias collision, and backs up the old block', () => {
  const hosts = [
    { id: 'jump', name: 'jump box', host: 'jump.fixture.invalid', username: 'tester', port: 2222 },
    { id: 'target', name: 'build host', host: 'build.fixture.invalid', username: 'tester', port: 2201,
      jumpHostId: 'jump', keyPath: '~/.ssh/v050_fixture', agentPath: '/fixture/agent', keepalive: 25, compress: true, password: FIXTURE_PASSWORD },
  ];
  const { dir, file, exporter } = exportFixture(hosts);
  fs.mkdirSync(dir, { mode: 0o700 });
  const prefix = Buffer.concat([Buffer.from('Host build-host\r\n  User preserved\r\n# byte '), Buffer.from([0xff]), Buffer.from('\r\n')]);
  const suffix = Buffer.from('# 尾部有中文\r\nHost independent\r\n  User preserve-tail');
  const previous = Buffer.concat([prefix, Buffer.from(`${BEGIN}\r\nHost removed-alias\r\n  HostName fixture.invalid\r\n${END}\r\n`), suffix]);
  fs.writeFileSync(file, previous, { mode: 0o600 });
  const preview = exporter.preview();
  assert.deepEqual(fs.readFileSync(file), previous, 'preview does not publish a config');
  assert.match(preview.block, /^Host build-host-sshdeck\s*$/m);
  assert.match(preview.block, /^Host jump-box\s*$/m);
  assert.match(preview.block, /\bProxyJump\s+jump-box\b/);
  assert.match(preview.block, /\bHostName\s+build\.fixture\.invalid\b/);
  assert.match(preview.block, /\bUser\s+tester\b/);
  assert.match(preview.block, /\bPort\s+2201\b/);
  assert.match(preview.block, /\bIdentityFile\b[^\r\n]*v050_fixture/);
  assert.match(preview.block, /\bIdentityAgent\b[^\r\n]*\/fixture\/agent/);
  assert.match(preview.block, /\bServerAliveInterval\s+25\b/);
  assert.match(preview.block, /\bCompression\s+yes\b/);
  assert.ok(preview.warnings.length > 0);
  assert.equal(preview.block.includes(FIXTURE_PASSWORD), false);
  const applied = exporter.apply(preview.token);
  assert.deepEqual(fs.readFileSync(applied.backup), previous);
  const written = fs.readFileSync(file);
  assert.deepEqual(written.subarray(0, prefix.length), prefix);
  assert.deepEqual(written.subarray(-suffix.length), suffix);
  assert.equal(written.includes('removed-alias'), false);
  hosts.splice(1, 1);
  exporter.apply(exporter.preview().token);
  const updated = fs.readFileSync(file);
  assert.equal(updated.includes('build-host-sshdeck'), false);
  assert.ok(updated.includes('jump-box'));
  assert.deepEqual(updated.subarray(0, prefix.length), prefix);
  assert.deepEqual(updated.subarray(-suffix.length), suffix);
});

test('SSH export creates private files and keeps the original on publish failure', () => {
  const hosts = [{ id: 'local', name: 'local fixture', host: 'local.fixture.invalid' }];
  const { dir, file, exporter } = exportFixture(hosts);
  const preview = exporter.preview();
  assert.equal(fs.existsSync(file), false);
  exporter.apply(preview.token);
  const first = fs.readFileSync(file);
  assert.ok(first.includes(BEGIN) && first.includes(END));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  hosts.push({ id: 'extra', name: 'extra fixture', host: 'extra.fixture.invalid' });
  const next = exporter.preview();
  stageFailure(file, () => exporter.apply(next.token));
  assert.deepEqual(fs.readFileSync(file), first);

  const damaged = exporter.preview();
  const read = fs.readFileSync;
  let corrupted = false;
  fs.readFileSync = (name, ...args) => {
    if (!corrupted && typeof name === 'string' && path.dirname(name) === dir && name.endsWith('.tmp')) {
      fs.appendFileSync(name, '# fixture corruption\n');
      corrupted = true;
    }
    return read(name, ...args);
  };
  try { assert.throws(() => exporter.apply(damaged.token), /暂存.*校验/); } finally { fs.readFileSync = read; }
  assert.equal(corrupted, true);
  assert.deepEqual(fs.readFileSync(file), first, 'failed staging validation preserves the original');

  const duringReadback = exporter.preview();
  const rename = fs.renameSync;
  const external = Buffer.from('Host external-editor\n');
  fs.renameSync = (from, to) => {
    const result = rename(from, to);
    if (to === file) {
      const inode = fs.statSync(file).ino;
      fs.writeFileSync(file, external);
      assert.equal(fs.statSync(file).ino, inode);
    }
    return result;
  };
  try { assert.throws(() => exporter.apply(duringReadback.token), /备份/); } finally { fs.renameSync = rename; }
  assert.deepEqual(fs.readFileSync(file), external, 'concurrent edits to the installed inode are retained');
  fs.writeFileSync(file, first);

  const stale = exporter.preview();
  fs.appendFileSync(file, '# another editor changed this fixture\n');
  const newest = fs.readFileSync(file);
  assert.throws(() => exporter.apply(stale.token), /重新预览/);
  assert.deepEqual(fs.readFileSync(file), newest);
});

test('VS Code uses the exported alias and passes an escaped path to the injected opener', async () => {
  const hosts = [{ id: 'local', name: 'local fixture', host: 'local.fixture.invalid' }];
  const calls = [];
  let unavailable = false;
  let installed = true;
  const { exporter } = exportFixture(hosts, async (url) => {
    calls.push(url);
    if (unavailable) throw new Error('fixture opener unavailable');
  }, () => installed);
  const remotePath = '/workspace/中文 #name?%';
  assert.deepEqual(await exporter.open('local', remotePath), { needsExport: true });
  assert.deepEqual(calls, []);
  exporter.apply(exporter.preview(['local']).token);
  assert.deepEqual(await exporter.open('local', remotePath), { opened: true });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]);
  assert.equal(url.protocol, 'vscode:');
  assert.equal(url.host, 'vscode-remote');
  assert.equal(decodeURIComponent(url.pathname), '/ssh-remote+local-fixture' + remotePath);
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
  installed = false;
  const missingCode = /未检测到 VS Code[\s\S]*Remote\s*-\s*SSH/;
  await assert.rejects(exporter.open('local', remotePath), missingCode);
  assert.equal(calls.length, 1, 'do not invoke an absent editor');
  installed = true;
  unavailable = true;
  await assert.rejects(exporter.open('local', remotePath), missingCode);
});

function storeSnapshot(store) {
  return JSON.stringify([store.data, store.secrets, readFile(store.file), readFile(store.secretsFile)]);
}

test('host batch preview rejects invalid and existing rows and applies valid rows in one write', () => {
  const { ConfigStore } = require('../src/shared/configstore');
  const store = new ConfigStore(fixtureDir('batch-'));
  const existing = store.upsertHost({ id: 'existing', host: 'known.invalid', username: 'tester' });
  const defaults = { group: 'fixture group', auth: 'key', keyPath: '~/.ssh/fixture', jumpHostId: existing.id };
  const text = ['alpha=alice@alpha.invalid:2200', 'tester@known.invalid', 'not a host', 'bob@beta.invalid', 'alice@overflow.invalid:65536'].join('\n');
  const initial = storeSnapshot(store);
  const preview = store.batchHosts(text, defaults);
  assert.equal(storeSnapshot(store) === initial, true);
  assert.equal(preview.rows.length, 5);
  assert.deepEqual(preview.rows.map((row) => Boolean(row.error)), [false, true, true, false, true]);
  const first = preview.rows[0].host;
  assert.equal(first.name, 'alpha');
  assert.equal(first.username, 'alice');
  assert.equal(first.host, 'alpha.invalid');
  assert.equal(first.port, 2200);
  assert.equal(first.group, defaults.group);
  assert.equal(first.auth, defaults.auth);
  assert.equal(first.keyPath, defaults.keyPath);
  assert.equal(first.jumpHostId, existing.id);
  stageFailure(store.file, () => store.batchHosts(text, defaults, true));
  assert.equal(storeSnapshot(store) === initial, true);
  assert.equal(storeSnapshot(new ConfigStore(store.dir)) === initial, true);
  const rename = fs.renameSync;
  let publishes = 0;
  fs.renameSync = (from, to) => {
    if (to === store.file) publishes++;
    return rename(from, to);
  };
  let applied;
  try { applied = store.batchHosts(text, defaults, true); } finally { fs.renameSync = rename; }
  assert.equal(applied.added, 2);
  assert.equal(publishes, 1);
  assert.deepEqual(new ConfigStore(store.dir).data.hosts.map((entry) => entry.host), ['known.invalid', 'alpha.invalid', 'beta.invalid']);
});

test('host duplication preserves selected fields and copies credentials only when requested', () => {
  const { ConfigStore } = require('../src/shared/configstore');
  const store = new ConfigStore(fixtureDir('copy-'));
  const original = store.upsertHost({
    id: 'original', name: 'Original', host: 'source.invalid', username: 'fixture', auth: 'password',
    bookmarks: ['/work', '/reports'], startup: ['printf fixture'], syncs: [{ local: '/fixture', remote: '/work' }],
  }, { password: FIXTURE_PASSWORD });
  const tunnel = store.upsertTunnel({ id: 'original-tunnel', hostId: original.id, type: 'dynamic', bindPort: 43001 });
  const copy = store.duplicateHost(original.id, {}, {}, false);
  assert.notEqual(copy.id, original.id);
  assert.equal(copy.name, 'Original 副本');
  assert.equal(copy.host, original.host);
  assert.deepEqual(copy.bookmarks, original.bookmarks);
  assert.deepEqual(copy.startup, original.startup);
  assert.deepEqual(copy.syncs || [], []);
  assert.equal(store.hasSecret(`h:${copy.id}:password`), false);
  const initial = storeSnapshot(store);
  stageFailure(store.secretsFile, () => store.duplicateHost(original.id, { name: 'Failed copy' }, {}, true));
  assert.equal(storeSnapshot(store) === initial, true);
  assert.equal(storeSnapshot(new ConfigStore(store.dir)) === initial, true);
  const copiedWithPassword = store.duplicateHost(original.id, { name: 'With password' }, {}, true);
  const reopened = new ConfigStore(store.dir);
  assert.equal(copiedWithPassword.name, 'With password');
  assert.equal(reopened.getSecret(`h:${copiedWithPassword.id}:password`) === FIXTURE_PASSWORD, true);
  assert.deepEqual(reopened.data.tunnels, [tunnel]);
});

test('SSH export starts before generic user rules and preserves their exact bytes', () => {
  const { dir, file, exporter } = exportFixture([{ id: 'direct', name: 'Example', host: '127.0.0.1', username: 'tester' }]);
  fs.mkdirSync(dir);
  const raw = Buffer.from('Host *\r\n  HostName wildcard.fixture\r\n  User shared\r\n  ProxyJump shared\r\n  ProxyCommand /usr/bin/false');
  fs.writeFileSync(file, raw);
  const { token, block } = exporter.preview();
  assert.ok(block.includes('  ProxyCommand none'));
  assert.match(block, /Host \*\r\n# <<< Soleil <<</);
  exporter.apply(token);
  const written = fs.readFileSync(file);
  assert.ok(written.toString('utf8').startsWith(BEGIN));
  assert.deepEqual(written.subarray(-raw.length), raw);
});

test('VS Code waits for the initiating app-lock session before launching', async () => {
  let called = false;
  let installed;
  const { exporter } = exportFixture([{ id: 'local', name: 'Local', host: '127.0.0.1' }],
    () => { called = true; }, () => new Promise((resolve) => { installed = resolve; }));
  exporter.apply(exporter.preview().token);
  const launch = exporter.open('local', '/home/guest', () => { throw new Error('应用已锁定'); });
  installed(true);
  await assert.rejects(launch, /应用已锁定/);
  assert.equal(called, false);
});
