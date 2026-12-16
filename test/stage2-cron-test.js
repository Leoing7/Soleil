'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { Engine } = require('../src/core/engine');
const { mkTmp } = require('./tmp');
const { startFakeSshd } = require('./fake-sshd');
const { readWave7Audit } = require('./stage2-command-fixtures');
const { parseSchedule, describeSchedule, nextRun } = require('../src/core/cron-schedule');
const { parseRows, planCron } = require('../src/core/crontab');

const now = Date.parse('2026-11-20T18:00:00Z');
const bytes = (...parts) => Buffer.concat(parts.map((part) => Buffer.from(part)));
const off = '#SSHDECK-OFF# ';

test('cron command warning distinguishes an escaped percent from a record separator', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/js/pages/cron-command.js'));
  const { hasUnescapedPercent } = await import('data:text/javascript;base64,' + source.toString('base64'));
  assert.equal(hasUnescapedPercent('date'), false);
  assert.equal(hasUnescapedPercent('date +%Y'), true);
  assert.equal(hasUnescapedPercent('date +\\%Y'), false);
  assert.equal(hasUnescapedPercent('date +\\\\%Y'), true);
  assert.equal(hasUnescapedPercent("printf '%s'"), true);
  assert.equal(hasUnescapedPercent('date +\\%Y-%m'), true);
});

test('cron schedule rejects malformed expressions, fields, ranges and steps', () => {
  for (const expression of [
    '60 0 * * *', '0 24 * * *', '0 0 0 * *', '0 0 * 13 *', '0 0 * * 8',
    '0 0 * * * *', '0 0 * *', '*/0 * * * *', '8-3 * * * *', ',8 * * * *',
    '0 0 * * mon,', '@unknown', '0 0 * * *\n@daily',
  ]) assert.throws(() => parseSchedule(expression), { name: 'Error' }, expression);
});

test('cron schedule describes presets and computes runs in the host offset', () => {
  assert.match(describeSchedule(parseSchedule('0 3 * * *')), /每天.*3:00/);
  assert.match(describeSchedule(parseSchedule('30 9 * * mon')), /每周一.*9:30/);
  assert.match(describeSchedule(parseSchedule('*/5 * * * *')), /每\s*5\s*分钟/);
  assert.equal(nextRun(parseSchedule('@reboot'), now, 345), null);
  assert.equal(nextRun(parseSchedule('@daily'), now, 345), Date.parse('2026-11-20T18:15:00Z'));
  assert.equal(nextRun(parseSchedule('30 0 * * sat'), now, 345), Date.parse('2026-11-20T18:45:00Z'));
  assert.equal(nextRun(parseSchedule('0 15 * * *'), now, -210), Date.parse('2026-11-20T18:30:00Z'));
});

test('cron schedule handles steps, Sunday aliases, day-of-month OR weekday and leap years', () => {
  assert.equal(nextRun(parseSchedule('6-18/4 * * * *'), Date.parse('2026-11-20T18:06:00Z'), 0), Date.parse('2026-11-20T18:10:00Z'));
  for (const sunday of ['0', '7', 'sun']) {
    assert.equal(nextRun(parseSchedule('0 6 * * ' + sunday), now, 0), Date.parse('2026-11-22T06:00:00Z'));
  }
  assert.equal(nextRun(parseSchedule('0 6 1 * mon'), now, 0), Date.parse('2026-11-23T06:00:00Z'));
  assert.equal(nextRun(parseSchedule('0 6 1 * fri'), now, 0), Date.parse('2026-11-27T06:00:00Z'));
  assert.equal(nextRun(parseSchedule('0 0 29 feb *'), now, 0), Date.parse('2028-02-29T00:00:00Z'));
  assert.equal(nextRun(parseSchedule('0 0 31 feb *'), now, 0), null);
});

test('cron edits a duplicate by line and preserves all other original bytes', () => {
  const table = bytes('# Comment ', [0xff, 0x80], '\r\nMAILTO = ""\n@unsupported opaque\r\n',
    '\t0 3 * * * printf "x%y"  \r\n0 3 * * * same\n0 3 * * * same\r\n',
    '#SSHDECK-OFF# @reboot echo boot\n# final comment');
  const rows = parseRows(table, now, 0);
  assert.deepEqual(rows.map((row) => row.kind), ['comment', 'environment', 'unknown', 'task', 'task', 'task', 'task', 'comment']);
  const [mixed, first, second, disabled] = rows.filter((row) => row.kind === 'task');
  assert.equal(mixed.expression, '0 3 * * *');
  assert.match(mixed.command, /printf "x%y"/);
  assert.equal(mixed.nextAt, Date.parse('2026-11-21T03:00:00Z'));
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.nextAt, null);
  assert.notEqual(first.line, second.line);

  const duplicate = Buffer.from('0 3 * * * same\r\n');
  const position = table.indexOf(duplicate);
  const before = table.subarray(0, position);
  const after = table.subarray(position + duplicate.length);
  const changed = planCron(table, { action: 'disable', line: second.line });
  assert.deepEqual(changed, bytes(before, off, duplicate, after));
  assert.deepEqual(planCron(changed, { action: 'enable', line: second.line }), table);
  assert.deepEqual(planCron(table, { action: 'delete', line: second.line }), bytes(before, after));
  for (const row of rows.filter((row) => row.kind !== 'task')) {
    assert.throws(() => planCron(table, { action: 'delete', line: row.line }));
  }
});

test('cron add appends one task and rejects multiline or empty commands', () => {
  const table = bytes('# keep\r\n', [0xff], '\n');
  const expression = '*/5 * * * *';
  const command = "printf '%s' 'literal'  ";
  const added = planCron(table, { action: 'add', expression, command });
  assert.deepEqual(added.subarray(0, table.length), table);
  const tasks = parseRows(added, now, 0).filter((row) => row.kind === 'task');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].expression, expression);
  assert.match(tasks[0].command, /printf '%s' 'literal'/);
  for (const value of ['x\ny', 'x\ry', '\0', '']) {
    assert.throws(() => planCron(table, { action: 'add', expression, command: value }));
  }
});

const HOST = 'stage2-cron-fixture';
const LOOPBACK = '127.0.0.1';
const SSH_PASSWORD = 'synthetic cron fixture login';
const POSIX_FIXTURE = { skip: process.platform === 'win32', timeout: 25000 };
const template = { action: 'add', expression: '15 3 * * *', command: 'echo fixture', confirmed: true };
const stale = /改动|修改|变化|已更改|过期|重新/;
let testHome;
let savedEnv;

before(() => {
  testHome = mkTmp('stage2-cron-home');
  savedEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID'].map((key) => [key, process.env[key]]));
  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  delete process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AGENT_PID;
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function fixture(t, wave7) {
  const engine = new Engine({ build: 'stage2-test', version: '0.5.0', logDir: testHome, cfgDir: testHome });
  t.after(() => engine.shutdown());
  const ss = await startFakeSshd({ execReal: true, wave7, password: SSH_PASSWORD });
  t.after(() => ss.close());
  const hosts = [{ id: HOST, host: LOOPBACK, port: ss.port, username: 'tester', auth: 'password', password: SSH_PASSWORD }];
  await engine.handle('config.set', { config: { hosts, knownHosts: { [LOOPBACK + ':' + ss.port]: ss.hostKey } } });
  return {
    ss,
    engine,
    list: (scope = 'user', confirmed = scope === 'root') => engine.handle('cron.list', { hostId: HOST, scope, confirmed }),
    change: (version, args = {}) => engine.handle('cron.change', { hostId: HOST, version, ...template, ...args }),
    user: () => fs.readFileSync(ss.wave7.userCron),
    root: () => fs.readFileSync(ss.wave7.rootCron),
    audit: () => readWave7Audit(ss),
  };
}

function assertBackup(result, old) {
  assert.match(result.backup, /[\\/]\.sshdeck-backup[\\/]crontab-/);
  assert.deepEqual(fs.readFileSync(result.backup), old);
  assert.equal(fs.statSync(result.backup).mode & 0o077, 0, 'backup is private');
}

test('cron RPC handles a missing table on Darwin and verifies Linux backup bytes and readback', POSIX_FIXTURE, async (t) => {
  const mac = await fixture(t, { platform: 'Darwin', userCron: null, offset: '+0545' });
  const missing = await mac.list();
  assert.equal(missing.supported, true);
  assert.equal(missing.present, false);
  assert.equal(missing.offsetMinutes, 345);
  assert.deepEqual(missing.rows, []);
  const first = await mac.change(missing.version);
  assert.equal(first.present, true);
  assert.notEqual(first.version, missing.version);
  assert.deepEqual(mac.user(), bytes('15 3 * * * echo fixture\n'));

  const prior = bytes('# mismatch if decoded ', [0xff, 0xfe], '\r\nMAILTO=x\n0 3 * * * echo same\r\n# untouched');
  const linux = await fixture(t, { platform: 'Linux', userCron: prior });
  const listed = await linux.list();
  const task = listed.rows.find((row) => row.kind === 'task');
  const result = await linux.change(listed.version, { action: 'disable', line: task.line });
  assertBackup(result, prior);
  const prefix = bytes('# mismatch if decoded ', [0xff, 0xfe], '\r\nMAILTO=x\n');
  assert.deepEqual(linux.user(), bytes(prefix, off, '0 3 * * * echo same\r\n# untouched'));
  assert.equal(result.rows.find((row) => row.line === task.line).disabled, true);
  assert.equal(linux.audit().some((entry) => entry.command === 'sudo'), false);
});

test('cron RPC rejects stale edits and serializes edits sharing a version', POSIX_FIXTURE, async (t) => {
  const f = await fixture(t, { platform: 'Linux', userCron: bytes('# first\n') });
  const snapshot = await f.list();
  const external = bytes('# changed elsewhere\n');
  fs.writeFileSync(f.ss.wave7.userCron, external);
  await assert.rejects(f.change(snapshot.version), stale);
  assert.deepEqual(f.user(), external);
  const updated = await f.list();
  const writes = await Promise.allSettled([
    f.change(updated.version, { command: 'echo one' }),
    f.change(updated.version, { command: 'echo two' }),
  ]);
  assert.equal(writes.filter((w) => w.status === 'fulfilled').length, 1);
  assert.match(writes.find((w) => w.status === 'rejected').reason.message, stale);
  assert.match(f.user().toString(), /^# changed elsewhere\n15 3 \* \* \* echo (one|two)\n$/);
});

test('cron RPC restores exact original bytes after failed installs and leaves permission failures intact', POSIX_FIXTURE, async (t) => {
  const prior = bytes('# old ', [0xff], '\r\n0 3 * * * echo original\n');
  for (const cronFailure of ['partial', 'partial-empty', 'changed', 'permission']) {
    await t.test(cronFailure, async (sub) => {
      const f = await fixture(sub, { platform: 'Linux', userCron: prior, cronFailure });
      const original = await f.list();
      await assert.rejects(f.change(original.version));
      assert.deepEqual(f.user(), prior);
      assert.equal((await f.list()).version, original.version);
    });
  }
});

test('cron refuses writes if the original table cannot be read or backed up', POSIX_FIXTURE, async (t) => {
  const prior = bytes('# unchanged\n');
  const f = await fixture(t, { platform: 'Linux', userCron: prior });
  const original = await f.list();
  const { optionsFile, userCron } = f.ss.wave7;
  const options = JSON.parse(fs.readFileSync(optionsFile, 'utf8'));
  fs.writeFileSync(optionsFile, JSON.stringify({ ...options, cronReadFailure: true }));
  await assert.rejects(f.list(), /权限|permission denied/i);
  await assert.rejects(f.change(original.version), /权限|permission denied/i);
  assert.deepEqual(f.user(), prior);
  fs.writeFileSync(optionsFile, JSON.stringify(options));

  fs.writeFileSync(path.join(path.dirname(userCron), '.sshdeck-backup'), 'blocks backup directory');
  await assert.rejects(f.change(original.version), /备份/);
  assert.deepEqual(f.user(), prior);
  assert.equal(f.audit().some((entry) => entry.command === 'crontab' && entry.args.at(-1) === '-'), false);
});

test('cron rollback restores absence after a failed first install', POSIX_FIXTURE, async (t) => {
  const f = await fixture(t, { platform: 'Linux', userCron: null, cronFailure: 'partial' });
  const empty = await f.list();
  assert.equal(empty.present, false);
  await assert.rejects(f.change(empty.version));
  assert.throws(f.user, { code: 'ENOENT' });
  const restored = await f.list();
  assert.equal(restored.present, false);
  assert.equal(restored.version, empty.version);
});

test('cron RPC scopes sudo, versions, backup and mutations to the selected root table', POSIX_FIXTURE, async (t) => {
  // Equal content must still produce distinct versions across scopes.
  const priorUser = bytes('# equal bytes in separate tables\n');
  const priorRoot = priorUser;
  const sudoPassword = 'synthetic cron fixture sudo';
  const f = await fixture(t, { platform: 'Linux', userCron: priorUser, rootCron: priorRoot, sudoPassword });
  f.engine.ask = async (prompt) => {
    assert.equal(prompt.kind, 'password');
    return { value: sudoPassword };
  };
  const user = await f.list();
  const auditBefore = f.audit();
  await assert.rejects(f.engine.handle('cron.list', { hostId: HOST, scope: 'root' }), /确认/);
  for (const confirmed of [false, 'true', 1, null]) {
    await assert.rejects(f.list('root', confirmed), /确认/);
    await assert.rejects(f.change(user.version, { scope: 'root', confirmed }), /确认/);
  }
  assert.deepEqual(f.audit(), auditBefore, 'confirmation is checked before sudo or other commands');

  const root = await f.list('root');
  assert.notEqual(root.version, user.version);
  await assert.rejects(f.change(user.version, { scope: 'root' }), stale);
  const result = await f.change(root.version, { scope: 'root' });
  assertBackup(result, priorRoot);
  assert.deepEqual(f.user(), priorUser);
  assert.deepEqual(f.root(), bytes(priorRoot, '15 3 * * * echo fixture\n'));
  const audit = f.audit();
  assert.ok(audit.some((entry) => entry.command === 'sudo'));
  assert.ok(audit.some((entry) => entry.command === 'crontab' && entry.elevated && entry.args.includes('root')));
  assert.equal(JSON.stringify({ result, audit }).includes(sudoPassword), false);

  await t.test('sudo may leave its first input line unconsumed', async (sub) => {
    const leftover = await fixture(sub, {
      platform: 'Linux', userCron: priorUser, rootCron: priorRoot, sudoPassword, sudoLeavesInput: true,
    });
    leftover.engine.ask = f.engine.ask;
    const listed = await leftover.list('root');
    const changed = await leftover.change(listed.version, { scope: 'root' });
    assertBackup(changed, priorRoot);
    assert.deepEqual(leftover.root(), bytes(priorRoot, '15 3 * * * echo fixture\n'));
    assert.equal(JSON.stringify({ changed, audit: leftover.audit() }).includes(sudoPassword), false);
  });
});

test('cron rejects invalid scope and reports Windows unsupported without executing commands', async (t) => {
  const engine = new Engine({ build: 'stage2-test', version: '0.5.0', logDir: testHome, cfgDir: testHome });
  t.after(() => engine.shutdown());
  let acquired = 0;
  let released = 0;
  engine.pool.acquire = async (hostId) => {
    assert.equal(hostId, HOST);
    acquired++;
    return {
      client: { _remoteVer: 'SSH-2.0-OpenSSH_for_Windows_9.5' },
      exec: async () => assert.fail('Windows should not run a POSIX or sudo command'),
      unref: () => { released++; },
    };
  };

  await assert.rejects(engine.handle('cron.list', { hostId: HOST, scope: 'all' }), /范围|身份/);
  assert.equal(acquired, 0);
  const result = await engine.handle('cron.list', { hostId: HOST });
  assert.equal(result.supported, false);
  assert.match(result.message, /不支持/);
  assert.equal(acquired, 1);
  assert.equal(released, 1);
});

test('cron preserves external edits following a successful install', POSIX_FIXTURE, async (t) => {
  const prior = bytes('# previous table\n0 3 * * * echo previous\n');
  for (const [cronFailure, size] of [['external-empty', 0], ['external-prefix', 10]]) {
    await t.test(cronFailure, async (sub) => {
      const f = await fixture(sub, { userCron: prior, cronFailure });
      const listed = await f.list();
      await assert.rejects(f.change(listed.version), /无法核验.*备份/);
      assert.deepEqual(f.user(), prior.subarray(0, size));
      const dir = path.join(path.dirname(f.ss.wave7.userCron), '.sshdeck-backup');
      const entries = fs.readdirSync(dir);
      assert.equal(entries.length, 1);
      assert.deepEqual(fs.readFileSync(path.join(dir, entries[0])), prior);
    });
  }
});

test('cron rejects a previously confirmed snapshot when a host is moved to another endpoint', POSIX_FIXTURE, async (t) => {
  const prior = bytes('# identical table on both endpoints\n');
  const first = await fixture(t, { userCron: prior });
  const second = await fixture(t, { userCron: prior });
  const listed = await first.list();
  const host = { id: HOST, host: LOOPBACK, port: second.ss.port, username: 'tester', auth: 'password', password: SSH_PASSWORD };
  await first.engine.handle('config.set', {
    config: { hosts: [host], knownHosts: { [LOOPBACK + ':' + second.ss.port]: second.ss.hostKey } },
  });

  const moved = await first.list();
  assert.notEqual(moved.version, listed.version);
  await assert.rejects(first.change(listed.version), stale);
  assert.deepEqual(first.user(), prior);
  assert.deepEqual(second.user(), prior);
  assert.ok(second.audit().every(({ command, args }) => command !== 'crontab' || args.at(-1) === '-l'));
});

test('cron shares the write guard between a direct root login and the elevated root scope', async (t) => {
  const engine = new Engine({ build: 'stage2-test', version: '0.5.0', logDir: testHome, cfgDir: testHome });
  t.after(() => engine.shutdown());
  const entry = 'PRESENT 1\nTABLE \nNOW 1795197600\nOFFSET +0000\nSSHDECK_CRON_READ_OK\n';
  let started;
  let finish;
  let installs = 0;
  const installing = new Promise((resolve) => { started = resolve; });
  const waitForInstall = new Promise((resolve) => { finish = resolve; });
  t.after(finish);
  engine.files._sudo = async () => ({ pw: '' });
  engine.pool.acquire = async () => ({
    host: { host: LOOPBACK, port: 22 },
    client: { config: { username: 'root' } },
    _shellKind: Promise.resolve('posix'),
    unref() {},
    async exec(command, options) {
      if (command === 'uname -s') return { code: 0, stdout: 'Linux\n', stderr: '' };
      if (!options.input) return { code: 0, stdout: entry, stderr: '' };
      installs++;
      assert.equal(installs, 1, 'the same physical table must have one writer');
      started();
      await waitForInstall;
      return { code: 0, stdout: 'BACKUP L2ZpeHR1cmUvY3Jvbg==\nSSHDECK_CRON_WRITE_OK\n', stderr: '' };
    },
  });
  const request = { hostId: HOST, confirmed: true };
  const user = await engine.handle('cron.list', { ...request, scope: 'user' });
  const root = await engine.handle('cron.list', { ...request, scope: 'root' });
  const writing = engine.handle('cron.change', { ...request, ...template, scope: 'user', version: user.version });
  await Promise.race([writing, installing]);
  try {
    await assert.rejects(engine.handle('cron.change', { ...request, ...template, scope: 'root', version: root.version }),
      /正在修改/);
  } finally { finish(); }
  assert.equal((await writing).rows[0].command, template.command);
  assert.equal(installs, 1);
});
