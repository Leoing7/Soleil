'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { before, after, test } = require('node:test');
const { Engine } = require('../src/core/engine');
const { startFakeSshd } = require('./fake-sshd');
const { mkTmp } = require('./tmp');

const LOOPBACK = '127.0.0.1';
const HOST = 'sync-fixture';
const PASSWORD = 'synthetic sync fixture password';
const remoteDir = '/home/tester/sync-destination';
const settings = { enabled: false, level: 'control', allowFiles: true, confirm: false, confirmFiles: false, terminalHosts: { local: [HOST] } };
const timeout = { timeout: 20000 };
let root;
let inherited;

before(() => {
  root = mkTmp('stage3-sync-home');
  const keys = ['HOME', 'USERPROFILE', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID'];
  inherited = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AGENT_PID;
});

after(() => {
  for (const [key, value] of Object.entries(inherited)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const write = (rootDir, name, data) => {
  const at = path.join(rootDir, name);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, data);
};
const read = (rootDir, name) => fs.readFileSync(path.join(rootDir, name), 'utf8');
const exists = (rootDir, name) => fs.existsSync(path.join(rootDir, name));

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(root, 'sync-case-'));
  const sftpRoot = path.join(dir, 'server');
  const remote = path.join(sftpRoot, remoteDir);
  const local = path.join(dir, 'local');
  fs.mkdirSync(local, { recursive: true });
  fs.mkdirSync(remote, { recursive: true });
  const sshd = await startFakeSshd({ sftpRoot, password: PASSWORD });
  t.after(() => sshd.close());

  const engine = new Engine({ build: 'stage3-sync-test', version: '0.5.0', logDir: dir, cfgDir: dir });
  const prompts = [];
  const gui = { role: 'gui', notify(name, data) { if (name === 'prompt' && data.kind === 'mcp') prompts.push(data); } };
  engine.addClient(gui);
  t.after(() => { engine.removeClient(gui); engine.shutdown(); });
  const host = { id: HOST, name: 'Sync fixture', host: LOOPBACK, port: sshd.port, username: 'tester', auth: 'password', password: PASSWORD };
  engine.setConfig({ hosts: [host], knownHosts: { [LOOPBACK + ':' + sshd.port]: sshd.hostKey }, mcp: settings });

  function session(id, initialized = true, register = true) {
    const peer = { id, initialized, client: id, calls: 0, trustUntil: 0 };
    if (register) engine.mcp.sessions.set(id, peer);
    return peer;
  }
  const owner = session('fixture-owner');
  const other = session('fixture-other');

  async function call(args, peer = owner) {
    const result = await engine.mcp._rpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sync_folder', arguments: args },
    }, peer);
    const text = result.content[0].text;
    return result.isError ? { error: text } : { value: JSON.parse(text), text };
  }

  return {
    engine, local, remote, owner, other, session, prompts,
    settings: (overrides) => engine.mcp.configure({ ...settings, ...overrides }),
    preview: (overrides = {}, peer) => call({ host: HOST, localDir: local, remoteDir, direction: 'push', ...overrides }, peer),
    apply: (planId, overrides = {}, peer) => call({ planId, waitSeconds: 5, ...overrides }, peer),
    async promptAfter(previous) {
      for (let i = 0; i < 150 && prompts.length === previous; i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(prompts.length, previous + 1, 'a GUI confirmation is required');
      return prompts.at(-1);
    },
    answer: (prompt, accept) => assert.equal(engine.answer({ id: prompt.id, answer: { accept, trust: true } }), true),
  };
}

function requirePlan(reply) {
  assert.equal(reply.error, undefined, reply.error);
  assert.equal(typeof reply.value.planId, 'string');
  assert.ok(reply.value.planId);
  return reply.value;
}

test('sync_folder previews without writes, requires confirmation on every apply, and keeps a declined plan available', timeout, async (t) => {
  const f = await fixture(t);
  write(f.local, 'upload.txt', 'new fixture');
  write(f.remote, 'existing.txt', 'server original');

  const plan = requirePlan(await f.preview());
  assert.equal(plan.count, 1);
  assert.equal(f.prompts.length, 0, 'preview has no mutation prompt');
  assert.equal(exists(f.remote, 'upload.txt'), false);
  assert.equal(read(f.remote, 'existing.txt'), 'server original');

  const first = f.apply(plan.planId);
  const prompt = await f.promptAfter(0);
  const visible = JSON.stringify(prompt.lines);
  assert.ok(visible.includes(f.local.replaceAll('\\', '\\\\')) && visible.includes(remoteDir), 'confirmation shows source and destination');
  assert.notEqual(prompt.trustable, true);
  assert.equal(exists(f.remote, 'upload.txt'), false);
  f.answer(prompt, false);
  assert.match((await first).error, /拒绝|未确认|取消/);
  assert.equal(exists(f.remote, 'upload.txt'), false);

  f.settings({ confirm: true });
  const retry = f.apply(plan.planId);
  f.answer(await f.promptAfter(1), true);
  const result = await retry;
  assert.equal(result.error, undefined, result.error);
  assert.equal(result.value.status, 'done');
  assert.equal(read(f.remote, 'upload.txt'), 'new fixture');
  assert.equal(read(f.remote, 'existing.txt'), 'server original');

  assert.match((await f.apply(plan.planId)).error, /预览|计划/);
  write(f.local, 'second.txt', 'next fixture');
  const secondPlan = requirePlan(await f.preview());
  const next = f.apply(secondPlan.planId);
  f.answer(await f.promptAfter(2), true);
  assert.equal((await next).value.status, 'done');
  assert.equal(read(f.remote, 'second.txt'), 'next fixture');
});

test('MCP sync deletes only explicitly previewed ordinary files and preserves ignored content and directories', timeout, async (t) => {
  const f = await fixture(t);
  write(f.remote, 'extras/remove.txt', 'remove one');
  write(f.remote, 'extras/keep.pyc', 'ignored sibling');
  write(f.local, 'extras/.gitignore', '*.fixture-local\n');
  write(f.remote, 'extras/keep.fixture-local', 'ignored by a nested rule');
  write(f.remote, '.git/config', 'synthetic ignored tree');
  write(f.remote, 'empty-after/remove.txt', 'remove two');
  write(f.local, 'send.txt', 'upload fixture');

  const ordinary = requirePlan(await f.preview());
  assert.match((await f.apply(ordinary.planId, { deleteExtra: true })).error, /删除|预览/);
  assert.equal(f.prompts.length, 0);
  assert.equal(read(f.remote, 'extras/remove.txt'), 'remove one');

  const plan = requirePlan(await f.preview({ deleteExtra: true }));
  assert.equal(JSON.stringify(plan.deletions).includes('remove.txt'), true);
  assert.doesNotMatch(JSON.stringify(plan.deletions), /keep\.pyc|keep\.fixture-local|\.git\/config/);
  assert.match((await f.apply(plan.planId)).error, /删除|显式/);
  assert.equal(f.prompts.length, 0, 'deletion mismatch is rejected before confirmation');
  assert.equal(read(f.remote, 'empty-after/remove.txt'), 'remove two');

  const applying = f.apply(plan.planId, { deleteExtra: true });
  const prompt = await f.promptAfter(0);
  assert.match(JSON.stringify(prompt), /删除/);
  assert.equal(read(f.remote, 'extras/remove.txt'), 'remove one');
  f.answer(prompt, true);
  const done = await applying;
  assert.equal(done.error, undefined, done.error);
  assert.equal(done.value.status, 'done');
  assert.equal(exists(f.remote, 'extras/remove.txt'), false);
  assert.equal(exists(f.remote, 'empty-after/remove.txt'), false);
  assert.equal(fs.statSync(path.join(f.remote, 'empty-after')).isDirectory(), true);
  assert.equal(read(f.remote, 'extras/keep.pyc'), 'ignored sibling');
  assert.equal(read(f.remote, 'extras/keep.fixture-local'), 'ignored by a nested rule');
  assert.equal(read(f.remote, '.git/config'), 'synthetic ignored tree');
  assert.equal(read(f.remote, 'send.txt'), 'upload fixture');

  assert.match((await f.preview({ direction: 'pull', deleteExtra: true })).error, /删除|推送/);
});

test('sync_folder rejects unselected hosts, foreign sessions and authorization revoked during confirmation', timeout, async (t) => {
  const f = await fixture(t);
  write(f.local, 'upload.txt', 'keep local');

  f.settings({ terminalHosts: {} });
  assert.match((await f.preview()).error, /不在允许|未允许|允许.*主机/);
  f.settings({});
  const plan = requirePlan(await f.preview());
  assert.match((await f.apply(plan.planId, {}, f.other)).error, /会话|预览|计划/);
  assert.match((await f.apply(plan.planId, {}, f.session('not-initialized', false))).error, /会话|初始化|预览/);
  assert.match((await f.apply(plan.planId, {}, f.session('unregistered', true, false))).error, /会话|初始化|预览/);
  assert.equal(f.prompts.length, 0);
  assert.equal(exists(f.remote, 'upload.txt'), false);

  const applying = f.apply(plan.planId);
  const prompt = await f.promptAfter(0);
  f.settings({ terminalHosts: {} });
  f.answer(prompt, true);
  assert.match((await applying).error, /不在允许|未允许|允许.*主机|授权|设置/);
  assert.equal(exists(f.remote, 'upload.txt'), false);
});

test('sync_folder refuses to apply a changed local source or a changed pending remote deletion', timeout, async (t) => {
  const f = await fixture(t);
  write(f.local, 'source.txt', 'previewed');
  const sourcePlan = requirePlan(await f.preview({ hash: true }));
  write(f.local, 'source.txt', 'changed after preview');
  let settled = false;
  const checking = f.apply(sourcePlan.planId).finally(() => { settled = true; });
  for (let i = 0; i < 150 && !settled && !f.prompts.length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  if (f.prompts.length) f.answer(f.prompts[0], true);
  const sourceApply = await checking;
  assert.match(sourceApply.error, /变化|更改|过期|重新预览/);
  assert.equal(exists(f.remote, 'source.txt'), false);

  write(f.remote, 'extra.txt', 'previewed delete');
  const deletionPlan = requirePlan(await f.preview({ deleteExtra: true, hash: true }));
  const before = f.prompts.length;
  const deletionApply = f.apply(deletionPlan.planId, { deleteExtra: true });
  const deletionPrompt = await f.promptAfter(before);
  write(f.remote, 'extra.txt', 'replacement created during confirmation');
  f.answer(deletionPrompt, true);
  assert.match((await deletionApply).error, /变化|更改|过期|重新预览/);
  assert.equal(read(f.remote, 'extra.txt'), 'replacement created during confirmation');
  assert.equal(exists(f.remote, 'source.txt'), false);
});

test('sync_folder refuses to write through an existing or newly introduced link in either target tree',
  { ...timeout, skip: process.platform === 'win32' }, async (t) => {
    const f = await fixture(t);
    const outside = fs.mkdtempSync(path.join(root, 'outside-sync-'));
    write(outside, 'treasure.txt', 'outside the sync roots');
    write(f.local, 'push/treasure.txt', 'must not overwrite outside');
    fs.symlinkSync(outside, path.join(f.remote, 'push'), 'dir');
    assert.match((await f.preview()).error, /同步路径.*链接|符号链接|特殊|无法安全核验文件路径/);
    assert.equal(read(outside, 'treasure.txt'), 'outside the sync roots');

    write(f.remote, 'pull/treasure.txt', 'must not overwrite outside');
    const preview = requirePlan(await f.preview({ direction: 'pull' }));
    const applying = f.apply(preview.planId);
    const prompt = await f.promptAfter(0);
    fs.symlinkSync(outside, path.join(f.local, 'pull'), 'dir');
    f.answer(prompt, true);
    assert.match((await applying).error, /同步路径.*链接|符号链接|特殊|无法安全核验文件路径/);
    assert.equal(read(outside, 'treasure.txt'), 'outside the sync roots');
  });

test('sync_folder checks a destination again when starting its accepted plan',
  { ...timeout, skip: process.platform === 'win32' }, async (t) => {
    const f = await fixture(t);
    const outside = fs.mkdtempSync(path.join(root, 'outside-sync-'));
    write(outside, 'kept.txt', 'outside the sync root');
    write(f.remote, 'kept.txt', 'remote file considered by the plan');
    const plan = requirePlan(await f.preview({ direction: 'pull' }));
    const run = f.engine.sync.run.bind(f.engine.sync);
    f.engine.sync.run = (...args) => {
      fs.symlinkSync(path.join(outside, 'kept.txt'), path.join(f.local, 'kept.txt'), 'file');
      return run(...args);
    };
    const applying = f.apply(plan.planId);
    f.answer(await f.promptAfter(0), true);
    assert.match((await applying).error, /同步路径.*链接|符号链接|特殊|无法安全核验文件路径/);
    assert.equal(read(outside, 'kept.txt'), 'outside the sync root');
  });

test('sync_folder refuses an overwrite if approved target bytes changed while the prompt was open', timeout, async (t) => {
  const f = await fixture(t);
  for (const direction of ['push', 'pull']) {
    const sub = direction + '/data.txt';
    const [source, target] = direction === 'push' ? [f.local, f.remote] : [f.remote, f.local];
    write(source, sub, 'prospective upload');
    write(target, sub, 'first!');
    const targetPath = path.join(target, sub);
    const preserved = 1700000000;
    fs.utimesSync(targetPath, preserved, preserved);
    const before = f.prompts.length;
    const preview = requirePlan(await f.preview({ direction }));
    const applying = f.apply(preview.planId);
    const prompt = await f.promptAfter(before);
    write(target, sub, 'second');
    fs.utimesSync(targetPath, preserved, preserved);
    f.answer(prompt, true);
    assert.match((await applying).error, /变化|重新预览/);
    assert.equal(read(target, sub), 'second');
  }
});

test('sync_folder never hashes or deletes a special destination entry', timeout, async (t) => {
  const f = await fixture(t);
  write(f.remote, 'special-item', 'mock a non-regular mode via the fake SFTP server');
  write(f.remote, 'delete-me', 'ordinary extra');
  const special = path.join(f.remote, 'special-item');
  const lstat = fs.lstatSync;
  fs.lstatSync = function (file, ...args) {
    const stat = lstat.call(this, file, ...args);
    if (String(file) === special) stat.mode = (stat.mode & 0o7777) | 0o010000;
    return stat;
  };
  t.after(() => { fs.lstatSync = lstat; });
  const hash = f.engine.files.hashWith.bind(f.engine.files);
  f.engine.files.hashWith = async (backend, conn, file) => {
    assert.notEqual(path.posix.basename(file), 'special-item', 'must not attempt to hash special files');
    return hash(backend, conn, file);
  };
  const preview = requirePlan(await f.preview({ deleteExtra: true }));
  assert.deepEqual(preview.deletions, ['delete-me']);
  const applying = f.apply(preview.planId, { deleteExtra: true });
  f.answer(await f.promptAfter(0), true);
  assert.equal((await applying).value.status, 'done');
  assert.equal(exists(f.remote, 'special-item'), true);
  assert.equal(exists(f.remote, 'delete-me'), false);
});
