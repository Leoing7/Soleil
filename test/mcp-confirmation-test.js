'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { ConfigStore } = require('../src/shared/configstore');
const { McpServer } = require('../src/core/mcp');
const { mkTmp } = require('./tmp');

const minute = 60_000;

function fixture(options) {
  const prompts = [];
  const engine = {
    clients: new Set([{ role: 'gui' }]),
    touchState() {},
    async ask(prompt) { prompts.push(prompt); return { accept: true, trust: true }; },
  };
  const mcp = new McpServer(engine);
  mcp.configure(options);
  const session = (id) => {
    const value = { id, client: 'confirmation fixture' };
    mcp.sessions.set(id, value);
    return value;
  };
  const confirm = async (peer, kind, options = {}) => {
    const entry = {};
    await mcp._confirm({ session: peer, entry }, kind, 'fixture operation', [], options);
    return entry.confirm;
  };
  return { mcp, engine, prompts, session, confirm };
}

const scopes = [
  ['change', {}, '该智能体的修改'],
  ['term', { trustKey: 'term:local:one' }, '该智能体对此主机终端的操作'],
  ['files', { trustKey: 'files:local:one' }, '该智能体对此主机的文件传输'],
];

for (const [duration, label] of [
  [10, '10 分钟内'], [30, '30 分钟内'], [120, '2 小时内'], [480, '8 小时内'], ['exit', 'Soleil 退出前'],
]) {
  test('MCP session grants use the configured duration ' + duration, async (t) => {
    let now = 1_750_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const f = fixture({ trustMinutes: duration });
    const peer = f.session('first');
    for (const [kind, options, target] of scopes) {
      assert.equal(await f.confirm(peer, kind, options), 'user');
      assert.equal(f.prompts.at(-1).trustLabel, label + '不再询问' + target);
    }

    now += duration === 'exit' ? 365 * 24 * 60 * minute : duration * minute - 1;
    for (const [kind, options] of scopes) assert.equal(await f.confirm(peer, kind, options), 'trusted');
    assert.equal(f.prompts.length, 3);

    if (duration === 'exit') {
      const sameClientInNewSession = f.session('second');
      assert.equal(await f.confirm(sameClientInNewSession, 'term', scopes[1][1]), 'user');
      const restarted = fixture({ trustMinutes: 'exit' });
      assert.equal(await restarted.confirm(restarted.session('first'), 'files', scopes[2][1]), 'user');
    } else {
      now++;
      for (const [kind, options] of scopes) assert.equal(await f.confirm(peer, kind, options), 'user');
      assert.equal(f.prompts.length, 6);
    }
  });
}

test('MCP trust is scoped to session, machine, host and operation class', async () => {
  const f = fixture({ trustMinutes: 480 });
  const owner = f.session('owner');
  const term = scopes[1][1];
  assert.equal(await f.confirm(owner, 'term', term), 'user');
  assert.equal(await f.confirm(owner, 'term', term), 'trusted');
  assert.equal(await f.confirm(owner, 'term', { trustKey: 'term:remote:one' }), 'user');
  assert.equal(await f.confirm(owner, 'term', { trustKey: 'term:local:two' }), 'user');
  assert.equal(await f.confirm(owner, 'files', scopes[2][1]), 'user');
  assert.equal(await f.confirm(f.session('other'), 'term', term), 'user');
  assert.equal(await f.confirm(owner, 'change'), 'user');
  assert.equal(await f.confirm(owner, 'change'), 'trusted');
  assert.equal(await f.confirm(f.session('third'), 'change'), 'user');
});

test('a new MCP duration clears grants and does not extend a pending approval', async () => {
  const f = fixture({ trustMinutes: 'exit' });
  const peer = f.session('owner');
  const term = scopes[1][1];
  assert.equal(await f.confirm(peer, 'term', term), 'user');

  const ask = f.engine.ask;
  let answer;
  f.engine.ask = (prompt) => {
    assert.match(prompt.trustLabel, /^Soleil 退出前/);
    return new Promise((resolve) => { answer = resolve; });
  };
  const pending = f.confirm(peer, 'files', scopes[2][1]);
  f.mcp.configure({ trustMinutes: 30 });
  answer({ accept: true, trust: true });
  assert.equal(await pending, 'user');

  f.engine.ask = ask;
  assert.equal(await f.confirm(peer, 'files', scopes[2][1]), 'user');
  assert.equal(await f.confirm(peer, 'term', term), 'user');
  assert.match(f.prompts.at(-1).trustLabel, /^30 分钟内/);
});

test('MCP category switches are independent and preserve exceptions and the master switch', async () => {
  const f = fixture({ trustMinutes: 'exit' });
  const peer = f.session('owner');
  const term = scopes[1][1];
  const files = scopes[2][1];
  assert.equal(await f.confirm(peer, 'term', term), 'user');
  assert.equal(await f.confirm(peer, 'files', files), 'user');

  f.mcp.configure({ trustMinutes: 'exit', confirmTerminal: false });
  assert.equal(await f.confirm(peer, 'term', term), 'off');
  assert.equal(await f.confirm(peer, 'files', files), 'trusted');
  f.mcp.configure({ trustMinutes: 'exit', confirmFiles: false });
  assert.equal(await f.confirm(peer, 'term', term), 'trusted');
  assert.equal(await f.confirm(peer, 'files', files), 'off');

  f.mcp.configure({ trustMinutes: 'exit', confirmTerminal: false, confirmFiles: false });
  for (const kind of ['term', 'files', 'exec']) {
    assert.equal(await f.confirm(peer, kind), 'user');
    assert.equal(f.prompts.at(-1).trustable, false);
  }
  assert.equal(await f.confirm(peer, 'files', { ...files, force: true }), 'user');
  assert.equal(f.prompts.at(-1).trustable, false);

  f.mcp.configure({ trustMinutes: 'exit', confirm: false });
  for (const kind of ['term', 'files', 'exec', 'change']) assert.equal(await f.confirm(peer, kind), 'off');
  assert.equal(await f.confirm(peer, 'files', { force: true }), 'user');
});

test('MCP confirmation preferences default, persist and fall back on invalid values', () => {
  const store = new ConfigStore(mkTmp('mcp-confirmation'));
  const read = ({ trustMinutes, confirmTerminal, confirmFiles }) => [trustMinutes, confirmTerminal, confirmFiles];
  assert.deepEqual(read(store.data.settings.mcp), [10, true, true]);
  store.setSettings({ mcp: { trustMinutes: 'exit', confirmTerminal: false, confirmFiles: false } });
  store.setSettings({ mcp: { allowFiles: true } });
  assert.deepEqual(read(new ConfigStore(store.dir).forCore().mcp), ['exit', false, false]);

  const junk = { trustMinutes: '30', confirmTerminal: 0, confirmFiles: null };
  assert.deepEqual(read(store.setSettings({ mcp: junk }).mcp), [10, true, true]);
  fs.writeFileSync(store.file, JSON.stringify({ settings: { mcp: junk } }));
  assert.deepEqual(read(new ConfigStore(store.dir).data.settings.mcp), [10, true, true]);

  const f = fixture({ trustMinutes: 480, confirmTerminal: false, confirmFiles: false });
  assert.deepEqual(read(f.mcp.status()), [480, false, false]);
  for (const invalid of [null, 0, -1, 11, 9e9, '1d', NaN, {}]) {
    f.mcp.configure({ ...junk, trustMinutes: invalid });
    assert.deepEqual(read(f.mcp.status()), [10, true, true]);
  }
});
