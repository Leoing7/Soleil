'use strict';
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createDecipheriv, generateKeyPairSync, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { parsePairUri } = require('../android/app/src/main/assets/runtime/lan-pair.cjs');
const { Peer } = require('../src/shared/rpc');
const { until } = require('./android-adb.cjs');
const { assertNoSecrets, encryptPair, fixtureSecrets, oneShotPair, pairingUri } = require('./android-pair-fixture.cjs');
const { mkTmp } = require('./tmp');

const repo = path.resolve(__dirname, '..');
const runtime = 'android/app/src/main/assets/runtime';
const sizeLimit = 4 * 1024 * 1024;
const passwordId = 'pair-password';
const keyId = 'pair-key';
const tunnelId = 'pair-dynamic';

// The child starts the production Android boot script, with a synchronous AES-GCM stand-in
// for the native Keystore binding. The app uses the same RPC and ConfigStore paths in both runs.
function launchCore() {
  const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
  const http = require('node:http');
  const net = require('node:net');
  const connect = net.Socket.prototype.connect;
  let connectionAttempts = 0;
  let elapsed = 0;
  let failSealAt = 0;
  const now = Date.now;
  Date.now = () => now() + elapsed;
  net.Socket.prototype.connect = function (...args) {
    connectionAttempts++;
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (!options || (options.host || options.hostname) !== '127.0.0.1') {
      throw new Error('Core fixture only permits IPv4 loopback sockets');
    }
    return connect.apply(this, args);
  };
  // Keep the installed Node runtime's request/agent implementation, including its timeout,
  // redirect and stream behavior. Only instrument connection attempts and the app clock.
  const originalRequest = http.request;
  const originalGet = http.get;
  let httpAttempts = 0;
  http.request = (...args) => { httpAttempts++; return originalRequest(...args); };
  http.get = (...args) => { httpAttempts++; return originalGet(...args); };
  process.once('message', ({ token, codecKey, entry }) => {
    const key = Buffer.from(codecKey, 'base64');
    const linkedBinding = process._linkedBinding;
    process._linkedBinding = (id) => id === 'sshdeck_android' ? {
      takeToken: () => token,
      seal(bytes) {
        if (failSealAt > 0 && --failSealAt === 0) throw new Error('Injected Keystore failure');
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
      },
      open(bytes) {
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
      },
    } : linkedBinding(id);
    require(entry);
    process.on('message', (command) => {
      if (command.elapsed !== undefined) elapsed = command.elapsed;
      if (command.failSealAt !== undefined) failSealAt = command.failSealAt;
      process.send({ connectionAttempts, httpAttempts });
    });
  });
}

async function coreFixture(t, redactions) {
  const directory = mkTmp('pair', '/tmp');
  const staged = path.join(directory, 'assets');
  const dataDir = path.join(directory, 'deck');
  const endpoint = path.join(directory, 'core.sock');
  execFileSync(process.execPath, [path.join(repo, 'android/scripts/prepare-assets.cjs'), staged], { stdio: 'pipe' });
  const target = path.join(staged, 'runtime');
  for (const file of fs.readdirSync(path.join(repo, runtime)).filter((name) => name.endsWith('.cjs'))) {
    fs.copyFileSync(path.join(repo, runtime, file), path.join(target, file));
  }

  const token = randomBytes(32).toString('hex');
  const codecKey = randomBytes(32);
  redactions.push(token, codecKey.toString('base64url'));
  const child = spawn(process.execPath, ['-e', `(${launchCore.toString()})()`, 'fixture', endpoint], {
    env: { SSHDECK_DATA: dataDir }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let diagnostics = '';
  let replies = '';
  let wire;
  child.stdout.on('data', (message) => { diagnostics += message; });
  child.stderr.on('data', (message) => { diagnostics += message; });
  const done = once(child, 'close');
  t.after(async () => {
    wire?.destroy();
    child.kill();
    await done;
    assertNoSecrets(diagnostics + replies, redactions, 'core diagnostics and RPC replies contain no fixture secrets');
  });
  child.send({ entry: path.join(target, 'boot.cjs'), token, codecKey: codecKey.toString('base64') });
  await until(() => {
    assert.ok(child.exitCode === null, 'Android test core exited at startup');
    return fs.existsSync(endpoint);
  }, 'Android core fixture socket', 5000);

  const authenticate = async (presented) => {
    const socket = net.createConnection(endpoint);
    socket.on('data', (chunk) => { replies += chunk; });
    const peer = new Peer(socket);
    await once(socket, 'connect');
    await peer.call('hello', { token: presented }, 2000);
    return { peer, socket };
  };
  await assert.rejects(authenticate('x'.repeat(64)), /Unauthorized/);
  const { peer, socket } = await authenticate(token);
  wire = socket;
  const call = (method, params) => peer.call(method, params, 13_000);
  async function command(settings = {}) {
    const reply = once(child, 'message');
    child.send(settings);
    const [stats] = await reply;
    return stats;
  }
  function files() {
    const read = (name) => {
      const filename = path.join(dataDir, name);
      return fs.existsSync(filename) ? fs.readFileSync(filename, 'utf8') : '{}';
    };
    const config = read('config.json');
    const secrets = read('secrets.json');
    const notebook = read('notebook.json');
    assertNoSecrets(config + secrets + notebook, redactions, 'app-private store contains no plaintext fixture secrets');
    return { config: JSON.parse(config), secrets: JSON.parse(secrets), notebook: JSON.parse(notebook) };
  }
  function open(ciphertext) {
    assert.ok(/^ka1:[A-Za-z0-9+/=]+$/.test(ciphertext), 'secret uses the Android Keystore envelope');
    const bytes = Buffer.from(ciphertext.slice(4), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', codecKey, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
  }
  return { call, command, files, open };
}

function portable(credentials) {
  const base = { host: '127.0.0.1', port: 65535, username: 'tester' };
  return {
    app: 'ssh-deck', format: 2, from: { host: 'Fixture Desktop', platform: 'darwin' },
    hosts: [
      { ...base, id: passwordId, name: 'Fixture password', auth: 'password', env: 'prod' },
      { ...base, id: keyId, name: 'Fixture key', auth: 'key', env: 'dev' },
    ],
    tunnels: [{ id: tunnelId, name: 'Fixture proxy', hostId: passwordId, type: 'dynamic', bindPort: 44223,
      proxyMode: 'socks5', proxyUser: 'tester', autoStart: true }],
    secrets: {
      [`h:${passwordId}:password`]: credentials.password,
      [`h:${keyId}:passphrase`]: credentials.passphrase,
      [`h:${keyId}:privateKey`]: credentials.privateKey,
      [`t:${tunnelId}:proxyPass`]: credentials.proxyPass,
    },
  };
}

async function rejected(call, redactions, pattern) {
  let error;
  try { await call(); } catch (caught) { error = caught; }
  assert.ok(error?.remote === true, 'core returns a rejected RPC');
  assertNoSecrets(String(error), redactions, 'pair errors contain no fixture secrets');
  if (pattern) assert.ok(pattern.test(error.message), 'core rejects the input at the intended boundary');
}

test('canonical IPv4 literals on every supported local range are accepted', () => {
  const key = randomBytes(32);
  const token = randomBytes(20).toString('hex');
  for (const address of ['10.0.0.0', '10.0.2.2', '10.255.255.255', '172.16.0.0', '172.31.255.255',
    '192.168.0.0', '192.168.255.255', '100.64.0.0', '100.127.255.255', '127.0.0.1']) {
    const result = parsePairUri(pairingUri(`http://${address}:65535/${token}`, key));
    assert.ok(result.hostname === address && result.port === 65535 && result.token === token && result.key.equals(key),
      'canonical address, token and key parse correctly');
    result.key.fill(0);
  }
  key.fill(0);
});

test('Android pairing over the authenticated core socket', { timeout: 45_000 }, async (t) => {
  const credentials = fixtureSecrets();
  const redactions = Object.values(credentials);
  const config = portable(credentials);
  const core = await coreFixture(t, redactions);
  const preview = (uri) => core.call('config.pairPreview', { uri });
  const commit = (pairId) => core.call('config.pairCommit', { pairId });
  const view = () => core.call('deck.config');
  async function server(st, { key = randomBytes(32), data = config, change = (env) => env, respond } = {}) {
    const envelope = encryptPair(data, key);
    const fixture = await oneShotPair({ key, respond: respond || ((res) => res.end(JSON.stringify(change(envelope)))) });
    redactions.push(fixture.token, key.toString('base64url'), envelope.data);
    st.after(fixture.close);
    return fixture;
  }

  await t.test('inaccessible page cannot fetch and SSRF validation stops before HTTP or any socket', async (st) => {
    const fixture = await server(st);
    const before = await core.command();
    await rejected(() => preview(fixture.uri()), redactions, /前台|返回|操作不可用/);
    await core.call('deck.visible', { visible: true });
    for (const address of ['8.8.8.8', 'example.invalid', '[::1]', '127.0.0.2', '127.1', '2130706433',
      '0x7f000001', '0177.0.0.1', '127.0.0.01', '127.0.0.1.', '%31%32%37.0.0.1',
      'someone@127.0.0.1', '172.15.255.255', '172.32.0.0', '100.63.255.255', '100.128.0.0']) {
      await rejected(() => preview(fixture.uri(address)), redactions);
    }
    for (const url of [fixture.url().replace('http:', 'https:'),
      fixture.url().replace(`:${fixture.port}`, ':0'), fixture.url().replace(`:${fixture.port}`, ':65536'),
      fixture.url() + '?q=1', fixture.url() + '#fragment', fixture.url() + '/extra', fixture.url() + '/..',
      fixture.url().replace(fixture.token, 'short'), fixture.url().replace('/' + fixture.token, '//' + fixture.token)]) {
      await rejected(() => preview(pairingUri(url, fixture.key)), redactions);
    }
    await rejected(() => preview(fixture.uri(undefined, Buffer.alloc(31))), redactions);
    for (const suffix of ['&k=duplicate', '&v=1', '&u=duplicate', '&unused=1', '#fragment']) {
      await rejected(() => preview(fixture.uri() + suffix), redactions);
    }
    await rejected(() => preview(fixture.uri().replace('v=1', 'v=2')), redactions);
    assert.deepEqual(await core.command(), before, 'invalid endpoints never reach the HTTP client or socket');
    assert.equal(fixture.requests(), 0);
  });

  await t.test('preview returns summary only and commit seals all credentials, saves env, and consumes the ID', async (st) => {
    const fixture = await server(st);
    const marker = randomBytes(20).toString('hex');
    redactions.push(marker);
    const pair = await preview(fixture.uri());
    assertNoSecrets(JSON.stringify(pair), redactions, 'preview exposes only summary data');
    assert.ok(typeof pair.pairId === 'string' && pair.pairId.length > 0, 'preview supplies an opaque pair ID');
    assert.ok(pair.source === 'Fixture Desktop', 'preview identifies the source computer');
    assert.equal(pair.hosts, 2);
    assert.equal(pair.newHosts, 2);
    assert.equal(pair.updatedHosts, 0);
    assert.equal(pair.tunnels, 1);
    assert.equal(pair.notebook, 0);
    assert.ok(pair.credentials && pair.privateKeys, 'preview reports credentials and inline private keys');
    assert.equal((await view()).hosts.length, 0, 'no host is saved during preview');
    assert.deepEqual(core.files().secrets, {}, 'no credentials are saved during preview');
    await rejected(() => commit(marker), redactions);
    const result = await commit(pair.pairId);
    assertNoSecrets(JSON.stringify(result), redactions, 'commit exposes no credentials');
    assert.equal(result.hosts, 2);
    assert.equal(result.tunnels, 1);
    const saved = core.files();
    assert.ok(saved.config.hosts.some((host) => host.id === passwordId && host.env === 'prod'));
    assert.ok(saved.config.hosts.some((host) => host.id === keyId && host.env === 'dev'));
    assert.equal(saved.config.tunnels[0].autoStart, false);
    assert.equal(Object.keys(saved.secrets).length, Object.keys(config.secrets).length);
    for (const [name, value] of Object.entries(config.secrets)) {
      assert.ok(core.open(saved.secrets[name]) === value, 'native codec recovers the committed secret');
    }
    const visible = await view();
    assertNoSecrets(JSON.stringify(visible), redactions, 'configuration view only exposes credential flags');
    assert.ok(visible.hosts.some((host) => host.id === passwordId && host.hasPassword && host.env === 'prod'));
    assert.ok(visible.hosts.some((host) => host.id === keyId && host.hasPrivateKey && host.hasPassphrase));
    assert.ok(visible.tunnels.some((tunnel) => tunnel.id === tunnelId && tunnel.hasProxyPass));
    await rejected(() => commit(pair.pairId), redactions);
    assert.equal(fixture.requests(), 1);
  });

  await t.test('a source name containing a credential is excluded from the preview', async (st) => {
    const fixture = await server(st, { data: { ...config, from: { host: 'Source ' + credentials.password } } });
    const pair = await preview(fixture.uri());
    assertNoSecrets(JSON.stringify(pair), redactions, 'preview source contains no credentials');
    assert.ok(!pair.source, 'an unsafe source label is dropped');
    assert.ok(await core.call('config.pairCancel', { pairId: pair.pairId }));
  });

  await t.test('transport values copied into host metadata are never previewed or stored', async (st) => {
    const before = core.files();
    for (const copied of [(fixture) => fixture.token, (fixture) => fixture.key.toString('base64url')]) {
      const fixture = await server(st, { respond(res) {
        const data = { ...config, hosts: [{ ...config.hosts[0], notes: 'Fixture ' + copied(fixture) }] };
        res.end(JSON.stringify(encryptPair(data, fixture.key)));
      } });
      await rejected(() => preview(fixture.uri()), redactions, /主机或隧道信息无效/);
      assert.equal(fixture.requests(), 1);
    }
    assert.deepEqual(core.files(), before);
  });

  await t.test('declared credentials cannot be copied into retained metadata', async (st) => {
    const before = core.files();
    const short = '7!f';
    const host = { ...config.hosts[0], id: 'pair-short-password' };
    const shortCase = { ...config, hosts: [host], tunnels: [], secrets: { [`h:${host.id}:password`]: short } };
    const address = host.host + ':' + host.port;
    const { privateKey: rsa } = generateKeyPairSync('rsa', {
      modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    });
    assert.ok(rsa.length > 1000, 'the raw RSA key exceeds the notes field limit');
    redactions.push(rsa);
    for (const data of [
      { ...shortCase, hosts: [{ ...host, username: short }] },
      { ...shortCase, hosts: [{ ...host, notes: 'Serial ' + short + '6' }] },
      { ...shortCase, hosts: [{ ...host, notes: 'Serial ' + short + '6' }], secrets: { 'h:absent:password': short } },
      { ...shortCase, hosts: [{ ...host, notes: 'Serial ' + short + '6' }, { id: 'invalid-host', host: '' }],
        secrets: { 'h:invalid-host:password': short } },
      { ...shortCase, hosts: [{ ...host, notes: 'Copied key\n' + rsa }], secrets: { [`h:${host.id}:privateKey`]: rsa } },
      { ...config, hosts: [{ ...config.hosts[1], notes: 'Copied key\n' + credentials.privateKey }] },
      { ...config, hosts: [{ ...config.hosts[1], group: 'Copied ' + credentials.passphrase }] },
      { ...config, tunnels: [{ ...config.tunnels[0], name: 'Copied ' + credentials.proxyPass }] },
      { ...config, knownHosts: { [address]: { type: 'ssh-ed25519', key: credentials.password } } },
    ]) {
      const fixture = await server(st, { data });
      await rejected(() => preview(fixture.uri()), [...redactions, short], /主机或隧道信息无效/);
      assert.equal(fixture.requests(), 1);
    }
    const allowed = await server(st, { data: { ...shortCase, hosts: [{ ...host, id: 'lab-machine', name: 'Lab' }],
      secrets: { 'h:lab-machine:password': 'pass' } } });
    const pair = await preview(allowed.uri());
    assert.ok(pair.credentials, 'a match solely in the fixed authentication enum is allowed');
    assert.ok(await core.call('config.pairCancel', { pairId: pair.pairId }));
    assert.deepEqual(core.files(), before);
  });

  await t.test('pairing bounds credential declarations and estimated metadata scanning', async (st) => {
    const before = core.files();
    const declarations = Object.fromEntries(Array.from({ length: 2000 }, (_, i) =>
      [`h:absent-${i}:password`, `unused-fixture-credential-${i}`]));
    const allowed = await server(st, { data: { ...config, secrets: declarations } });
    const pair = await preview(allowed.uri());
    assert.equal(pair.credentials, false);
    assert.ok(await core.call('config.pairCancel', { pairId: pair.pairId }));

    const overDeclared = { ...config, secrets: { ...declarations, 't:absent:proxyPass': 'another-fixture-credential' } };
    const expensive = { ...config, hosts: [{ ...config.hosts[0], notes: 'q'.repeat(140_000) }], secrets: declarations };
    for (const data of [overDeclared, expensive]) {
      const fixture = await server(st, { data });
      await rejected(() => preview(fixture.uri()), redactions, /在电脑上拆分本次导入/);
      assert.equal(fixture.requests(), 1);
    }
    assert.deepEqual(core.files(), before);
  });

  await t.test('wrong key, malformed ciphertext and tampering all fail without changing the store', async (st) => {
    const before = core.files();
    const wrong = randomBytes(32);
    redactions.push(wrong.toString('base64url'));
    const wrongKey = await server(st);
    await rejected(() => preview(wrongKey.uri(undefined, wrong)), redactions);
    assert.equal(wrongKey.requests(), 1);
    for (const change of [
      (env) => ({ ...env, iv: 'AA==' }),
      (env) => ({ ...env, v: 2 }),
      (env) => ({ ...env, cipher: 'aes-128-gcm' }),
      (env) => ({ ...env, data: '!' + env.data }),
      (env) => {
        const tag = Buffer.from(env.tag, 'base64');
        tag[0] ^= 1;
        return { ...env, tag: tag.toString('base64') };
      },
    ]) {
      const fixture = await server(st, { change });
      await rejected(() => preview(fixture.uri()), redactions);
      assert.equal(fixture.requests(), 1);
    }
    for (const change of [{ app: 'wrong-app' }, { format: 3 }]) {
      const fixture = await server(st, { data: { ...config, ...change } });
      await rejected(() => preview(fixture.uri()), redactions);
      assert.equal(fixture.requests(), 1);
    }
    assert.deepEqual(core.files(), before);
  });

  await t.test('rejects redirects without fetching the second route', async (st) => {
    const target = await server(st);
    for (const code of [301, 302, 307, 308]) {
      const redirected = await server(st, { respond: (res) => res.writeHead(code, { Location: target.url() }).end() });
      await rejected(() => preview(redirected.uri()), redactions);
      assert.equal(redirected.requests(), 1);
    }
    assert.equal(target.requests(), 0);
  });

  await t.test('rejects declared and streamed sizes over 4 MiB before EOF', async (st) => {
    let declaredClosed = false;
    const declared = await server(st, { respond(res) {
      res.once('close', () => { declaredClosed = true; });
      res.writeHead(200, { 'content-length': sizeLimit + 1 }).flushHeaders();
    } });
    await rejected(() => preview(declared.uri()), redactions, /4 MiB|超过|过大/);
    await until(() => declaredClosed, 'oversize declared response closed', 1000);

    const valid = encryptPair(config, Buffer.alloc(32));
    const body = JSON.stringify(valid);
    const padding = Buffer.alloc(sizeLimit - Buffer.byteLength(body), ' ');
    const exact = await server(st, { key: Buffer.alloc(32), respond: (res) => { res.write(body); res.end(padding); } });
    const pair = await preview(exact.uri());
    await core.call('config.pairCancel', { pairId: pair.pairId });
    let streamedClosed = false;
    const streamed = await server(st, { key: Buffer.alloc(32), respond(res) {
      res.once('close', () => { streamedClosed = true; });
      res.write(body);
      res.write(padding);
      res.write(' ');
    } });
    await rejected(() => preview(streamed.uri()), redactions, /4 MiB|超过|过大/);
    await until(() => streamedClosed, 'oversize streamed response closed', 1000);
    assert.equal(streamed.requests(), 1);
  });

  await t.test('the ten-second deadline applies even while the fixture dribbles bytes', async (st) => {
    let closed = false;
    const fixture = await server(st, { respond(res) {
      res.write('{');
      const drip = setInterval(() => res.write(' '), 500);
      drip.unref();
      res.once('close', () => { clearInterval(drip); closed = true; });
    } });
    const started = performance.now();
    await rejected(() => preview(fixture.uri()), redactions, /超时/);
    assert.ok(performance.now() - started >= 9500, 'the configured deadline is about ten seconds');
    await until(() => closed, 'timeout closes the in-flight response', 1000);
  });

  await t.test('cancel, expiry, page hide and failed sealing discard pending credentials', async (st) => {
    const before = core.files();
    const fixtureData = {
      ...config, tunnels: [],
      hosts: [{ ...config.hosts[0], id: 'uncommitted-pair' }, { ...config.hosts[1], id: 'uncommitted-key' }],
      secrets: {
        'h:uncommitted-pair:password': credentials.password,
        'h:uncommitted-key:privateKey': credentials.privateKey,
        'h:uncommitted-key:passphrase': credentials.passphrase,
      },
    };
    const next = async () => preview((await server(st, { data: fixtureData })).uri());
    const cancelled = await next();
    await core.call('config.pairCancel', { pairId: cancelled.pairId });
    await rejected(() => commit(cancelled.pairId), redactions);
    const expired = await next();
    await core.command({ elapsed: 300_001 });
    await rejected(() => commit(expired.pairId), redactions);
    await core.command({ elapsed: 0 });

    const hidden = await next();
    await core.call('deck.visible', { visible: false });
    await core.call('deck.visible', { visible: true });
    await rejected(() => commit(hidden.pairId), redactions);

    let requestClosed = false;
    const stalled = await server(st, { respond(res) {
      res.once('close', () => { requestClosed = true; });
      res.writeHead(200).flushHeaders();
    } });
    const pulling = rejected(() => preview(stalled.uri()), redactions, /配对已失效/);
    await until(() => stalled.requests() === 1, 'pairing request in progress', 1000);
    await core.call('deck.visible', { visible: false });
    await pulling;
    await until(() => requestClosed, 'page hide closes in-flight pairing response', 1000);
    await core.call('deck.visible', { visible: true });

    const failed = await next();
    await core.command({ failSealAt: 2 });
    await rejected(() => commit(failed.pairId), redactions);
    await rejected(() => commit(failed.pairId), redactions);
    assert.deepEqual(core.files(), before, 'discarded or failed imports leave both stores untouched');
  });
});

test('v0.7.0 LAN pairing stages notebook credentials with config and tunnel routes', async (t) => {
  const value = randomBytes(20).toString('hex');
  const login = randomBytes(20).toString('hex');
  const replacement = randomBytes(20).toString('hex');
  const redactions = [value, login, replacement];
  const core = await coreFixture(t, redactions);
  await core.call('deck.visible', { visible: true });
  const base = { host: '127.0.0.1', username: 'tester', port: 65535, auth: 'password' };
  const entry = { id: 'book-secret', kind: 'secret', title: '巡检凭据', machine: 'local', hostId: 'book-host' };
  const data = {
    app: 'ssh-deck', format: 2,
    hosts: [{ ...base, id: 'hop-a' }, { ...base, id: 'hop-b' }, { ...base, id: 'book-host', env: 'prod' }],
    tunnels: [{ id: 'route', type: 'dynamic', hostId: 'book-host', bindPort: 49000, group: '巡检',
      viaHostIds: ['hop-a', 'hop-b'], pacMode: 'exclude', pacRules: ['example.test', '10.0.0.0/8'] }],
    notebook: [entry, { id: 'book-note', kind: 'note', title: '运行记录', text: '**解析**' }],
    secrets: { 'nb:book-secret:secret': value, 'h:book-host:password': login },
  };
  async function preview(payload) {
    const key = randomBytes(32);
    const envelope = encryptPair(payload, key);
    const fixture = await oneShotPair({ key, respond: (res) => res.end(JSON.stringify(envelope)) });
    redactions.push(key.toString('base64url'), fixture.token, envelope.data);
    try { return await core.call('config.pairPreview', { uri: fixture.uri() }); }
    finally { await fixture.close(); }
  }
  const commit = ({ pairId }) => core.call('config.pairCommit', { pairId });

  await t.test('rejects duplicate entries, invalid fields, oversized data and unowned password declarations', async () => {
    for (const changes of [
      { notebook: [entry, entry] },
      { notebook: [{ ...entry, title: 'a'.repeat(201) }] },
      { notebook: [{ ...entry, machine: 'remote|escape' }] },
      { notebook: [{ ...entry, secret: 'unexpected' }] },
      { notebook: Array.from({ length: 2001 }, (_, i) => ({ ...entry, id: 'note-' + i })) },
      { secrets: { 'nb:book-note:secret': value } },
      { secrets: { 'nb:missing:secret': value } },
      { secrets: { 'nb:book-secret:secret': 'x'.repeat(4097) } },
      { notebook: undefined },
    ]) await rejected(() => preview({ ...data, ...changes }), redactions, /笔记本/);
    // A credential copied into a visible field is rejected before commit.
    await rejected(() => preview({ ...data, notebook: [entry, { ...data.notebook[1], text: value }] }), redactions);
    assert.deepEqual(await core.call('notebook.list'), []);
  });

  await t.test('late seal failure rolls back both configuration and notebook', async () => {
    const pair = await preview(data);
    assert.equal(pair.notebook, 2);
    assert.equal(pair.notebookCredentials, true);
    assert.deepEqual(await core.call('notebook.list'), []);
    await core.command({ failSealAt: 2 });
    await rejected(() => commit(pair), redactions, /无法导入/);
    assert.deepEqual(core.files(), { config: {}, secrets: {}, notebook: {} });
    assert.deepEqual(await core.call('notebook.list'), []);
  });

  await t.test('persisted notebook and routes survive merge with an existing ID', async () => {
    const result = await commit(await preview(data));
    assert.deepEqual([result.hosts, result.tunnels, result.notebook, result.notebookSecrets], [3, 1, 2, 1]);
    const saved = core.files();
    const route = saved.config.tunnels[0];
    assert.deepEqual(route.viaHostIds, ['hop-a', 'hop-b']);
    assert.deepEqual([route.group, route.pacMode, route.pacRules], ['巡检', 'exclude', ['example.test', '10.0.0.0/8']]);
    assert.ok(core.open(saved.notebook.items.find(({ id }) => id === entry.id).secret) === value);
    const next = await preview({ ...data, secrets: { 'nb:book-secret:secret': replacement } });
    assert.equal(next.notebook, 0);
    assert.equal(next.notebookCredentials, false);
    assert.equal((await commit(next)).notebookSecrets, 0);
    assert.deepEqual(core.files().notebook, saved.notebook);
    assertNoSecrets(JSON.stringify(await core.call('notebook.list')), redactions, 'metadata responses omit ciphertext and passwords');
    await rejected(() => core.call('tunnel.save', { ...route, viaHostIds: ['missing'] }), redactions, /中转主机/);
  });

  await t.test('notebook CRUD validates types and exposes the requested capabilities', async () => {
    assert.deepEqual(await core.call('app.capabilities'), {
      platform: 'android', bgTunnels: true, remoteCore: false, qrPair: true, notebook: true, haptic: true,
    });
    const note = await core.call('notebook.save', { entry: { kind: 'cmd', text: 'echo {{颜色|red,blue=blue}}' } });
    assert.equal(note.kind, 'cmd');
    await core.call('notebook.save', { entry: { ...note, title: '更新' } });
    assert.equal((await core.call('notebook.list')).find(({ id }) => id === note.id).title, '更新');
    await rejected(() => core.call('notebook.save', { entry: { kind: 'secret', title: '无权限' } }), redactions);
    assert.equal(await core.call('notebook.delete', { id: note.id }), true);
    assert.equal((await core.call('notebook.list')).some(({ id }) => id === note.id), false);
  });

  await t.test('manual host creation and update retain desktop environment options', async () => {
    const saved = await core.call('host.save', { ...base, env: 'staging' });
    assert.equal(saved.env, 'staging');
    const updated = await core.call('host.save', { ...base, id: saved.id, env: 'prod' });
    assert.equal(updated.env, 'prod');
    assert.equal((await core.call('host.save', { ...base, id: saved.id })).env, 'prod');
  });

  await t.test('native password edits keep, replace, clear and delete the sealed value', async () => {
    const entry = { kind: 'secret', title: '原生编辑夹具' };
    const saved = await core.call('notebook.saveSecret', { entry, secret: value });
    const sealed = () => core.files().notebook.items.find(({ id }) => id === saved.id)?.secret;
    const original = sealed();
    assert.ok(core.open(original) === value);
    await core.call('notebook.saveSecret', { entry: { ...saved, title: '保留密码' } });
    assert.equal(sealed(), original);
    await core.call('notebook.saveSecret', { entry: saved, secret: replacement });
    assert.ok(core.open(sealed()) === replacement);
    assert.equal((await core.call('notebook.saveSecret', { entry: saved, secret: '' })).hasSecret, false);
    assert.equal(sealed(), undefined);
    assert.equal(await core.call('notebook.delete', { id: saved.id }), true);
    assert.ok(!core.files().notebook.items.some(({ id }) => id === saved.id));
  });
});
