'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const path = require('node:path');
const test = require('node:test');
const { fixtureEd25519 } = require('./v050-smoke-fixtures');
const { mkTmp } = require('./tmp');

function publicKey(comment) {
  const [type, blob] = fixtureEd25519().public.trim().split(/\s+/);
  const fingerprint = 'SHA256:' + createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '');
  return { type, blob, fingerprint, text: [type, blob, comment].join(' ') };
}

test('authorized keys distinguish options, comments, duplicate keys and opaque lines', () => {
  const { parseAuthorized } = require('../src/core/authorized-keys');
  const first = publicKey('primary fixture');
  const second = publicKey('second fixture');
  const options = 'from="192.0.2.0/24",command="echo \\"hello world\\""';
  const bytes = Buffer.concat([
    Buffer.from('# operator comment\r\n' + options + ' ' + first.text + '\r\n\n' + first.text + '\n'),
    Buffer.from([0xff, 0x20, 0xfe, 0x0d, 0x0a]),
    Buffer.from(second.text),
  ]);
  const rows = parseAuthorized(bytes);
  const keys = rows.filter((row) => row.fingerprint);

  assert.deepEqual(keys.map((row) => [row.line, row.type, row.fingerprint, row.comment]), [
    [2, first.type, first.fingerprint, 'primary fixture'],
    [4, first.type, first.fingerprint, 'primary fixture'],
    [6, second.type, second.fingerprint, 'second fixture'],
  ]);
  assert.ok(keys[0].options?.includes('hello world'));
  assert.ok(keys[0].options?.includes('192.0.2.0/24'));
  assert.notEqual(rows.find((row) => row.line === 1)?.kind, rows.find((row) => row.line === 5)?.kind);
  assert.equal(rows.find((row) => row.line === 5)?.fingerprint, undefined);
});

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const totals = ({ up, down }) => ({ up, down });

test('tunnel traffic records bytes without double counting and survives a core restart', () => {
  const { TrafficHistory } = require('../src/core/tunnel-traffic');
  const baseDir = mkTmp('v050-traffic');
  const id = 'tunnel-fixture';
  let now = Date.UTC(2025, 0, 1);
  let history = new TrafficHistory(baseDir, { now: () => now });

  history.observe(id, { up: 0, down: 0, total: 0 });
  now += 5 * minute;
  history.observe(id, { up: 5, down: 8, total: 1 });
  history.observe(id, { up: 5, down: 8, total: 1 });
  assert.deepEqual(totals(history.query(id)), { up: 5, down: 8 });

  assert.deepEqual(history.clear(id), { up: 0, down: 0, total: 0 });
  assert.deepEqual(totals(history.query(id)), { up: 5, down: 8 });
  now += minute;
  history.observe(id, { up: 9, down: 13, total: 2 });
  assert.deepEqual(history.display(id), { up: 4, down: 5, total: 1 });

  history = new TrafficHistory(baseDir, { now: () => now });
  history.observe(id, { up: 0, down: 0, total: 0 });
  assert.deepEqual(history.display(id), { up: 4, down: 5, total: 1 });
  now += minute;
  history.observe(id, { up: 2, down: 3, total: 1 });
  assert.deepEqual(history.display(id), { up: 6, down: 8, total: 2 });
  assert.deepEqual(totals(history.query(id)), { up: 11, down: 16 });
});

test('tunnel traffic retains hour totals up to 30 days and removes deleted histories', () => {
  const { TrafficHistory } = require('../src/core/tunnel-traffic');
  const baseDir = mkTmp('v050-retention');
  const id = 'tunnel-fixture';
  const origin = Date.UTC(2025, 0, 1);
  let now = origin;
  const history = new TrafficHistory(baseDir, { now: () => now });

  history.observe(id, { up: 0, down: 0, total: 0 });
  now += minute;
  history.observe(id, { up: 5, down: 8, total: 1 });
  now += minute;
  history.observe(id, { up: 12, down: 18, total: 2 });
  assert.deepEqual(totals(history.query(id, 24)), { up: 12, down: 18 });
  now = origin + 3 * day;
  history.observe(id, { up: 12, down: 18, total: 2 });
  assert.deepEqual(totals(history.query(id, 24)), { up: 0, down: 0 });
  const week = history.query(id, 7 * 24);
  assert.deepEqual(totals(week), { up: 12, down: 18 });
  assert.deepEqual(week.points.filter((point) => point.up || point.down), [{ at: origin, up: 12, down: 18 }]);

  now = origin + 31 * day;
  history.observe(id, { up: 12, down: 18, total: 2 });
  assert.deepEqual(totals(history.query(id, 30 * 24)), { up: 0, down: 0 });
  now += minute;
  history.observe(id, { up: 20, down: 25, total: 3 });
  assert.deepEqual(totals(history.query(id, 24)), { up: 8, down: 7 });
  history.remove(id);
  assert.deepEqual(totals(history.query(id)), { up: 0, down: 0 });
  const reopened = new TrafficHistory(baseDir, { now: () => now });
  assert.deepEqual(totals(reopened.query(id)), { up: 0, down: 0 });
});


test('tunnel traffic keeps raw and encoded tunnel IDs in separate files', () => {
  const { TrafficHistory } = require('../src/core/tunnel-traffic');
  const baseDir = mkTmp('v050-tunnel-ids');
  const unusual = '../fixture';
  const oldEncoding = 'encoded-' + createHash('sha256').update(unusual).digest('hex');
  const now = () => Date.UTC(2025, 0, 1);
  let history = new TrafficHistory(baseDir, { now });
  history.observe(unusual, { up: 3, down: 4, total: 1 });
  history.observe(oldEncoding, { up: 7, down: 9, total: 1 });

  history = new TrafficHistory(baseDir, { now });
  assert.deepEqual(totals(history.query(unusual)), { up: 3, down: 4 });
  assert.deepEqual(totals(history.query(oldEncoding)), { up: 7, down: 9 });
  history.remove(unusual);
  assert.deepEqual(totals(new TrafficHistory(baseDir, { now }).query(oldEncoding)), { up: 7, down: 9 });
});

test('tunnel traffic limits writes to one per minute and retries without losing a valid snapshot', () => {
  const { TrafficHistory } = require('../src/core/tunnel-traffic');
  const fs = require('node:fs');
  const baseDir = mkTmp('v050-traffic-write');
  const id = 'write-fixture';
  const trafficDir = path.join(baseDir, 'traffic');
  let file;
  const originalRename = fs.renameSync;
  let now = Date.UTC(2025, 0, 1);
  let attempts = 0;
  const errors = [];
  const history = new TrafficHistory(baseDir, { now: () => now, onError: (err) => errors.push(err.code) });
  fs.renameSync = (from, to) => {
    if (path.dirname(to) === trafficDir) {
      file ??= to;
      if (++attempts === 2) throw Object.assign(new Error('fixture rename failure'), { code: 'EACCES' });
    }
    return originalRename(from, to);
  };
  try {
    history.observe(id, { up: 2, down: 3, total: 1 });
    const bytes = fs.readFileSync(file);
    now += minute - 1;
    history.observe(id, { up: 5, down: 7, total: 2 });
    assert.equal(attempts, 1);
    assert.deepEqual(fs.readFileSync(file), bytes);
    now += 1;
    history.observe(id, { up: 8, down: 11, total: 3 });
    assert.equal(attempts, 2);
    assert.deepEqual(errors, ['EACCES']);
    assert.deepEqual(fs.readFileSync(file), bytes);
    now += minute;
    history.observe(id, { up: 8, down: 11, total: 3 });
    assert.equal(attempts, 3);
    const reopened = new TrafficHistory(baseDir, { now: () => now });
    assert.deepEqual(totals(reopened.query(id)), { up: 8, down: 11 });
  } finally { fs.renameSync = originalRename; }
});

test('tunnel traffic removes offline deletions on the first authoritative configuration', () => {
  const { Engine } = require('../src/core/engine');
  const { TrafficHistory } = require('../src/core/tunnel-traffic');
  const baseDir = mkTmp('v050-traffic-offline-delete');
  const history = new TrafficHistory(baseDir);
  history.observe('gone', { up: 6, down: 5, total: 1 });
  history.clear('gone');
  history.observe('retained', { up: 2, down: 3, total: 1 });
  const engine = new Engine({ build: 'fixture', version: '0', cfgDir: baseDir });
  try {
    engine.setConfig({ tunnels: [{ id: 'retained', hostId: 'fixture', type: 'local' }] });
    assert.deepEqual(totals(new TrafficHistory(baseDir).query('gone')), { up: 0, down: 0 });
    assert.deepEqual(totals(new TrafficHistory(baseDir).query('retained')), { up: 2, down: 3 });
  } finally { engine.shutdown(); }
});

const accountHome = '/home/sshdeck-fixture';
const authFile = accountHome + '/.ssh/authorized_keys';

function authorizationFixture(bytes, authentication, shellAvailable = true) {
  const files = new Map([[authFile, { bytes: Buffer.from(bytes), mode: 0o100600 }]]);
  const resolve = (file) => path.posix.resolve(accountHome, file || '.');
  let failWrite = false;
  let afterBackup = null;
  let afterWrite = null;
  let live = 0;
  let partialWrites = 0;
  const notFound = () => Object.assign(new Error('fixture path missing'), { code: 2 });
  const stats = (entry) => ({
    size: entry.bytes.length, mode: entry.mode, uid: 123, gid: 123, mtime: 1, atime: 1,
    isFile: () => true, isSymbolicLink: () => false,
  });
  const overwrite = (entry, data, position) => {
    const size = Math.max(entry.bytes.length, position + data.length);
    const next = Buffer.alloc(size);
    entry.bytes.copy(next);
    data.copy(next, position);
    entry.bytes = next;
  };
  const channel = {
    realpath(file, callback) { callback(null, resolve(file)); },
    lstat(file, callback) {
      const entry = files.get(resolve(file));
      if (!entry) callback(notFound());
      else callback(null, stats(entry));
    },
    stat(file, callback) { this.lstat(file, callback); },
    fstat(handle, callback) { callback(null, stats(handle.entry)); },
    open(file, flags, attrs, callback) {
      if (typeof attrs === 'function') { callback = attrs; attrs = {}; }
      const name = resolve(file);
      let entry = files.get(name);
      if (entry && flags.includes('x')) { callback(Object.assign(new Error('fixture already exists'), { code: 4 })); return; }
      if (!entry && !flags.startsWith('w') && !flags.startsWith('a')) { callback(notFound()); return; }
      if (!entry) { entry = { bytes: Buffer.alloc(0), mode: attrs?.mode ?? 0o100600 }; files.set(name, entry); }
      if (flags.startsWith('w')) entry.bytes = Buffer.alloc(0);
      callback(null, { name, entry });
    },
    close(handle, callback) {
      if (afterBackup && handle.name.startsWith(authFile + '.sshdeck-')) {
        files.get(authFile).bytes = afterBackup;
        afterBackup = null;
      }
      callback(null);
    },
    read(handle, buffer, offset, length, position, callback) {
      const count = Math.min(length, Math.max(0, handle.entry.bytes.length - position));
      handle.entry.bytes.copy(buffer, offset, position, position + count);
      callback(null, count, buffer, position);
    },
    write(handle, buffer, offset, length, position, callback) {
      const data = buffer.subarray(offset, offset + length);
      if (failWrite && handle.name === authFile) {
        failWrite = false;
        partialWrites++;
        overwrite(handle.entry, data.subarray(0, Math.max(1, Math.floor(length / 2))), position);
        callback(Object.assign(new Error('fixture write interrupted'), { code: 4 }));
        return;
      }
      overwrite(handle.entry, data, position);
      if (afterWrite && handle.name === authFile) {
        handle.entry.bytes = Buffer.concat([handle.entry.bytes, afterWrite]);
        afterWrite = null;
      }
      callback(null);
    },
    fsetstat(handle, attrs, callback) {
      if (attrs.size !== undefined) {
        const next = Buffer.alloc(attrs.size);
        handle.entry.bytes.copy(next);
        handle.entry.bytes = next;
      }
      if (attrs.mode !== undefined) handle.entry.mode = attrs.mode;
      callback(null);
    },
  };
  const conn = {
    authentication, client: { _remoteVer: 'OpenSSH-fixture' }, _shellKind: shellAvailable ? Promise.resolve('posix') : null,
    async sftp() { return channel; },
    async exec() { throw new Error('fixture unexpectedly used a command channel'); },
    unref() { live--; },
  };
  return {
    engine: { host: () => ({ id: 'fixture', name: 'fixture' }), pool: { async acquire() { live++; return conn; } } },
    bytes: () => files.get(authFile).bytes,
    mode: () => files.get(authFile).mode,
    replace: (next) => { files.get(authFile).bytes = Buffer.from(next); },
    interruptWrite: () => { failWrite = true; },
    appendWhileWriting: (bytes) => { afterWrite = bytes; },
    replaceAfterBackup: (next) => { afterBackup = Buffer.from(next); },
    partialWrites: () => partialWrites,
    backups: () => [...files].filter(([file]) => file.startsWith(authFile + '.sshdeck-')).map(([, entry]) => entry.bytes),
    live: () => live,
  };
}

test('authorized keys never treat commented public keys as revocable', async () => {
  const { listAuthorized, revokeAuthorized } = require('../src/core/authorized-keys');
  const key = publicKey('commented key');
  const bytes = Buffer.from('# ' + key.text + '\r\n' + key.text);
  const fixture = authorizationFixture(bytes, { method: 'password', fingerprints: [] });
  const listed = await listAuthorized(fixture.engine, 'fixture');
  assert.equal(listed.rows[0].kind, 'comment');
  await assert.rejects(revokeAuthorized(fixture.engine, 'fixture', { line: 1, version: listed.version, acceptUncertain: true }));
  assert.deepEqual(fixture.bytes(), bytes);
  assert.deepEqual(fixture.backups(), []);
});

test('authorized key revocation preserves other bytes and rejects uncertain or stale writes', async () => {
  const { listAuthorized, revokeAuthorized } = require('../src/core/authorized-keys');
  const key = publicKey('fixture key');
  const prefix = Buffer.concat([Buffer.from('# untouched\r\n'), Buffer.from([0xff, 0x20, 0x0a])]);
  const selected = Buffer.from('no-pty ' + key.text + '\r\n');
  const duplicate = Buffer.from(key.text);
  const original = Buffer.concat([prefix, selected, duplicate]);
  const fixture = authorizationFixture(original, { method: 'password', fingerprints: [] });
  const listed = await listAuthorized(fixture.engine, 'fixture');
  assert.equal(listed.uncertain, true);
  assert.equal(listed.rows.find((row) => row.line === 3).fingerprint, key.fingerprint);

  await assert.rejects(revokeAuthorized(fixture.engine, 'fixture', { line: 3, version: listed.version, acceptUncertain: false }));
  assert.deepEqual(fixture.bytes(), original);
  const changed = Buffer.concat([original, Buffer.from('\n# changed elsewhere')]);
  fixture.replace(changed);
  await assert.rejects(revokeAuthorized(fixture.engine, 'fixture', { line: 3, version: listed.version, acceptUncertain: true }));
  assert.deepEqual(fixture.bytes(), changed);
  assert.deepEqual(fixture.backups(), []);

  const newer = await listAuthorized(fixture.engine, 'fixture');
  await revokeAuthorized(fixture.engine, 'fixture', { line: 3, version: newer.version, acceptUncertain: true });
  assert.deepEqual(fixture.bytes(), Buffer.concat([prefix, duplicate, Buffer.from('\n# changed elsewhere')]));
  assert.deepEqual(fixture.backups(), [changed]);
  assert.equal(fixture.mode() & 0o777, 0o600);
  assert.equal(fixture.live(), 0);
});

test('authorized keys remain available to a POSIX account with SFTP but no exec', async () => {
  const { listAuthorized, revokeAuthorized } = require('../src/core/authorized-keys');
  const key = publicKey('fixture sftp-only');
  const fixture = authorizationFixture(Buffer.from(key.text), { method: 'publickey', fingerprints: [] }, false);
  const listed = await listAuthorized(fixture.engine, 'fixture');
  assert.equal(listed.file, authFile);
  assert.equal(listed.rows.find((row) => row.line === 1).fingerprint, key.fingerprint);
  await revokeAuthorized(fixture.engine, 'fixture', { line: 1, version: listed.version, acceptUncertain: true });
  assert.deepEqual(fixture.bytes(), Buffer.alloc(0));
  assert.equal(fixture.live(), 0);
});

test('authorized key revocation fails closed if the file changes while the backup is written', async () => {
  const { listAuthorized, revokeAuthorized } = require('../src/core/authorized-keys');
  const key = publicKey('fixture concurrent write');
  const prior = Buffer.from(key.text + '\n');
  const replaced = Buffer.concat([prior, Buffer.from('# concurrent addition\r\n')]);
  const fixture = authorizationFixture(prior, { method: 'password', fingerprints: [] });
  const listed = await listAuthorized(fixture.engine, 'fixture');
  fixture.replaceAfterBackup(replaced);
  await assert.rejects(revokeAuthorized(fixture.engine, 'fixture', { line: 1, version: listed.version, acceptUncertain: true }));
  assert.deepEqual(fixture.bytes(), replaced);
  assert.deepEqual(fixture.backups(), [prior]);
  assert.equal(fixture.live(), 0);
});

test('authorized key revocation preserves a line appended during write before truncation', async () => {
  const { listAuthorized, revokeAuthorized } = require('../src/core/authorized-keys');
  const removed = publicKey('removed key');
  const remaining = publicKey('remaining key');
  const bytes = Buffer.from(removed.text + '\n' + remaining.text + '\n');
  const fixture = authorizationFixture(bytes, { method: 'password', fingerprints: [] });
  const result = await listAuthorized(fixture.engine, 'fixture');
  const external = Buffer.from('# appended by another editor\r\n');
  fixture.appendWhileWriting(external);
  await assert.rejects(revokeAuthorized(fixture.engine, 'fixture', { line: 1, version: result.version, acceptUncertain: true }), /其他程序.*备份/);
  assert.deepEqual(fixture.bytes(), Buffer.concat([bytes, external]));
  assert.deepEqual(fixture.backups(), [bytes]);
});

test('authorized key revocation keeps login keys and rolls back partial writes', async () => {
  const { listAuthorized, revokeAuthorized } = require('../src/core/authorized-keys');
  const current = publicKey('login fixture');
  const other = publicKey('removable fixture');
  const bytes = Buffer.from(current.text + '\r\n' + other.text + '\n' + 'restrict ' + current.text);
  const fixture = authorizationFixture(bytes, { method: 'key', fingerprints: [current.fingerprint] });
  const listed = await listAuthorized(fixture.engine, 'fixture');
  for (const line of [1, 3]) {
    await assert.rejects(revokeAuthorized(fixture.engine, 'fixture', { line, version: listed.version, acceptUncertain: true }));
  }
  assert.deepEqual(fixture.bytes(), bytes);
  assert.deepEqual(fixture.backups(), []);

  fixture.interruptWrite();
  await assert.rejects(revokeAuthorized(fixture.engine, 'fixture', { line: 2, version: listed.version, acceptUncertain: true }));
  assert.equal(fixture.partialWrites(), 1);
  assert.deepEqual(fixture.bytes(), bytes);
  assert.deepEqual(fixture.backups(), [bytes]);
  assert.equal(fixture.live(), 0);
});


test('authorized key revocation uses command fallback and protects the key that authenticated', { skip: process.platform === 'win32' }, async () => {
  const { listAuthorized, revokeAuthorized, publicFiles } = require('../src/core/authorized-keys');
  const { Pool } = require('../src/core/pool');
  const { startFakeSshd } = require('./fake-sshd');
  const fs = require('node:fs');
  const pair = fixtureEd25519();
  const keyFile = path.join(mkTmp('v050-auth-client'), 'fixture-key');
  fs.writeFileSync(keyFile, pair.private, { mode: 0o600 });
  const server = await startFakeSshd({ execReal: true, sftp: false, pubkey: true });
  const engine = {
    host: () => ({
      id: 'fixture', host: '127.0.0.1', port: server.port, username: 'tester',
      auth: 'key', keyPath: keyFile,
    }),
    knownHost: () => server.hostKey,
    touchState() {},
    hasClients: () => false,
    emitEvent() {},
  };
  engine.pool = new Pool(engine);
  try {
    const file = path.join(server.sftpRoot, server.home, '.ssh', 'authorized_keys');
    const [type, blob] = pair.public.trim().split(/\s+/);
    const loginKey = [type, blob, 'login fixture'].join(' ');
    const loginFingerprint = 'SHA256:' + createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '');
    const removable = publicKey('remove fixture');
    const kept = Buffer.concat([Buffer.from(loginKey + '\r\n'), Buffer.from([0xff, 0x20, 0xfe])]);
    const previous = Buffer.concat([Buffer.from('# retained comment\n' + 'restrict ' + removable.text + '\n'), kept]);
    fs.writeFileSync(file, previous, { mode: 0o600 });
    fs.chmodSync(file, 0o640);
    fs.writeFileSync(path.join(path.dirname(file), 'readable.pub'), loginKey + '\n' + loginKey);
    fs.writeFileSync(path.join(path.dirname(file), 'ignored-by-extension'), removable.text);
    assert.deepEqual(await publicFiles(engine, 'fixture'), [loginFingerprint]);
    const listed = await listAuthorized(engine, 'fixture');
    assert.equal(listed.uncertain, false);
    assert.equal(listed.rows.find((row) => row.line === 2)?.fingerprint, removable.fingerprint);
    assert.equal(listed.rows.find((row) => row.line === 3)?.fingerprint, loginFingerprint);
    await assert.rejects(revokeAuthorized(engine, 'fixture', { line: 3, version: listed.version, acceptUncertain: true }));
    await revokeAuthorized(engine, 'fixture', { line: 2, version: listed.version, acceptUncertain: false });
    assert.deepEqual(fs.readFileSync(file), Buffer.concat([Buffer.from('# retained comment\n'), kept]));
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    const d = path.dirname(file);
    const backups = fs.readdirSync(d).filter((name) => name.startsWith('authorized_keys.sshdeck-'));
    assert.equal(backups.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(d, backups[0])), previous);
  } finally {
    engine.pool.closeAll();
    server.close();
  }
});


test('Windows authorized keys use the selected administrator path over SFTP', async () => {
  const { listAuthorized } = require('../src/core/authorized-keys');
  const key = publicKey('windows fixture');
  const bytes = Buffer.from(key.text + '\r\n');
  const windowsPath = 'C:\\ProgramData\\ssh\\administrators_authorized_keys';
  const sftpPath = '/C:/ProgramData/ssh/administrators_authorized_keys';
  const reads = [];
  let queries = 0;
  const info = { size: bytes.length, isFile: () => true };
  const channel = {
    realpath(_file, cb) { cb(null, '/C:/Users/fixture'); },
    lstat(file, cb) { reads.push(file); cb(null, info); },
    open(file, _flags, _attrs, cb) { reads.push(file); cb(null, 'fixture-handle'); },
    close(_handle, cb) { cb(null); },
    fstat(_handle, cb) { cb(null, info); },
    read(_handle, dest, offset, length, position, cb) {
      cb(null, bytes.copy(dest, offset, position, position + length));
    },
  };
  const conn = {
    client: { _remoteVer: 'OpenSSH_for_Windows_fixture' },
    authentication: { method: 'password', fingerprints: [] },
    async sftp() { return channel; },
    async exec(script) {
      queries++;
      assert.match(script, /-EncodedCommand/);
      return { code: 0, stdout: 'PATH ' + Buffer.from(windowsPath).toString('base64') + '\r\n' };
    },
    unref() {},
  };
  const engine = { pool: { async acquire() { return conn; } } };
  const listed = await listAuthorized(engine, 'fixture');
  assert.equal(listed.file, windowsPath);
  assert.equal(listed.rows[0].fingerprint, key.fingerprint);
  assert.equal(queries, 1);
  assert.deepEqual(reads, [sftpPath, sftpPath]);
});

require('./v050-safety-lock-cases');

test('command fallback needs a successful remote verification reply', async () => {
  const { listAuthorized, revokeAuthorized } = require('../src/core/authorized-keys');
  const bytes = Buffer.from(publicKey('fixture command status').text);
  const commands = {
    client: { _remoteVer: 'OpenSSH-fixture' }, _shellKind: Promise.resolve('posix'),
    async sftp() { throw Object.assign(new Error('no SFTP'), { code: 'NO_SFTP' }); },
    async exec(_script, { input }) {
      if (input) return { code: undefined, stdout: 'SSHDECK_KEYS_OK\n', signal: 'TERM' };
      return { code: 0, stdout: 'PATH ' + Buffer.from(authFile).toString('base64') + '\nDATA ' + bytes.toString('base64') + '\n' };
    },
    unref() {},
  };
  const engine = { host: () => ({ host: '127.0.0.1' }), pool: { acquire: async () => commands } };
  const result = await listAuthorized(engine, 'fixture');
  await assert.rejects(revokeAuthorized(engine, 'fixture', { line: 1, version: result.version, acceptUncertain: true }), /无法确认.*备份/);
});

test('POSIX command fallback detects a missing file even when revocation would leave zero bytes', { skip: process.platform === 'win32' }, async () => {
  const fs = require('node:fs');
  const { spawnSync } = require('node:child_process');
  const { listAuthorized, revokeAuthorized } = require('../src/core/authorized-keys');
  const home = mkTmp('v050-posix-empty');
  const dir = path.join(home, '.ssh');
  const bin = path.join(home, 'bin');
  const file = path.join(dir, 'authorized_keys');
  const original = Buffer.from(publicKey('empty on success fixture').text);
  fs.mkdirSync(dir);
  fs.mkdirSync(bin);
  fs.writeFileSync(file, original, { mode: 0o600 });
  fs.writeFileSync(path.join(bin, 'base64'), `#!/bin/sh
if [ "$1" = -d ]; then
  if [ -e "$HOME/decoded" ]; then
    "$REAL_BASE64" "$@" || exit
    mv "$HOME/.ssh/authorized_keys" "$HOME/.ssh/external-edit"
    exit $?
  fi
  : > "$HOME/decoded"
fi
exec "$REAL_BASE64" "$@"
`, { mode: 0o700 });
  const conn = {
    _shellKind: Promise.resolve('posix'),
    async sftp() { throw Object.assign(new Error('no SFTP'), { code: 'NO_SFTP' }); },
    async exec(command, { input }) {
      const result = spawnSync('/bin/sh', ['-c', command], {
        cwd: home, input, encoding: 'utf8',
        env: { HOME: home, PATH: bin + ':/usr/bin:/bin',
          REAL_BASE64: fs.existsSync('/usr/bin/base64') ? '/usr/bin/base64' : '/bin/base64' },
      });
      if (result.error) throw result.error;
      return { code: result.status, signal: result.signal, stdout: result.stdout };
    },
    unref() {},
  };
  const engine = { host: () => ({ host: '127.0.0.1' }), pool: { acquire: async () => conn } };
  const listed = await listAuthorized(engine, 'fixture');
  await assert.rejects(revokeAuthorized(engine, 'fixture', { line: 1, version: listed.version, acceptUncertain: true }), /无法确认.*备份/);
  const backups = fs.readdirSync(dir).filter((name) => name.endsWith('.bak'));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, backups[0])), original);
});
