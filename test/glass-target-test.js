'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { environment } = require('./ui-motion-fixture');
const deck = {};
let S, setTarget, f, calls;

beforeEach(async (t) => {
  f = environment(t);
  f.view.deck = deck;
  f.identify('toasts', f.element('div'));
  calls = [];
  deck.invoke = async (...args) => { calls.push(args); };
  deck.core = async (_name, { id }) => ({ id });
  ({ S } = await import('../src/renderer/js/store.js'));
  ({ setTarget } = await import('../src/renderer/js/remotes.js'));
  const cfg = { hosts: [{ id: 'first' }], remotes: ['A', 'B'].map((id) => ({ id, name: '机器' + id })) };
  Object.assign(S, { target: 'local', targetEpoch: 0, cfg, local: { cfg }, remotes: {} });
});

test('danger dialog closes on switch and refuses a stale visit even for the same id', async () => {
  const { confirmTarget } = await import('../src/renderer/js/target-confirm.js');
  const ask = () => {
    confirmTarget('停止全部隧道', '确认？', '停止', async (id) => { calls.push(id); });
    return f.doc.querySelector('.solid-danger');
  };
  const old = ask();
  assert.match(f.doc.body.textContent, /本机/);
  await setTarget('A');
  assert.equal(old.isConnected, false);
  await setTarget('local');
  old.emit('click');
  assert.equal(S.targetEpoch, 2);
  const stale = ask();
  S.targetEpoch++;
  stale.emit('click');
  assert.deepEqual(calls, []);
  await setTarget('B');
  const valid = ask();
  assert.match(f.doc.body.textContent, /机器B/);
  valid.emit('click');
  assert.deepEqual(calls, ['B']);
});

test('a late cfg result cannot switch back, cache stale data, or navigate the main window', async () => {
  const response = Promise.withResolvers();
  deck.core = async (_name, { id, method }) => id === 'A' && method === 'cfg.get' ? response.promise : { id };
  const first = setTarget('A', { focusMain: true });
  await new Promise(setImmediate);
  assert.equal(await setTarget('B', { focusMain: true }), true);
  response.resolve({ id: 'A' });
  assert.equal(await first, false);
  assert.equal(S.cfg.id, 'B');
  assert.equal(S.remotes.A, undefined);
  assert.deepEqual(calls, [['app:focusMain', { target: 'B' }]]);
});

test('reselecting local cancels an in-flight connection, including late errors', async () => {
  for (const fail of [false, true]) {
    const response = Promise.withResolvers();
    let requests = 0;
    deck.core = () => { requests++; return response.promise; };
    const pending = setTarget('A', { focusMain: true });
    await setTarget('local');
    if (fail) response.reject(new Error('offline')); else response.resolve({});
    assert.equal(await pending, false);
    assert.equal(requests, 1);
    assert.equal(f.doc.getElementById('toasts').children.length, 0);
    assert.equal(S.target, 'local');
    assert.deepEqual(calls, []);
  }
});

test('an unavailable route selects only the empty placeholder before other hosts', async () => {
  const { routeHostSelect } = await import('../src/renderer/js/pages/device-form.js');
  const options = (id) => routeHostSelect({ kind: 'ssh', hostId: id }).children;
  const [missing, other] = options('deleted');
  assert.match(missing.textContent, /已不存在/);
  assert.equal(missing.value, '');
  assert.equal(missing.selected, true);
  assert.notEqual(other.selected, true);
  assert.equal(options('first')[0].selected, true);
});

test('remote settings show the local SSH path and route writes to the local store', async () => {
  const { sshSettings } = await import('../src/renderer/js/pages/ssh-config-ui.js');
  await setTarget('A');
  S.local.cfg.sshConfig = { enabled: true, managed: 'local-path', covered: true };
  S.cfg.sshConfig = { enabled: true, managed: 'remote-path' };
  const panel = sshSettings();
  assert.match(panel.textContent, /local-path/);
  assert.doesNotMatch(panel.textContent, /remote-path/);
  panel.querySelector('button').emit('click');
  await new Promise(setImmediate);
  f.doc.querySelector('.solid-danger').emit('click');
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['cfg:sshUndo']]);
});
