'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: turn } = require('node:timers/promises');
const { MobileTerminals } = require('../android/app/src/main/assets/runtime/term-sessions.cjs');
const { mkTmp } = require('./tmp');

function fixture(t) {
  const opens = [];
  const dismissed = [];
  const terms = new MobileTerminals({
    host: (id) => id === 'host' ? { name: 'fixture' } : null,
    terms: {
      open: (params, context) => new Promise((resolve, reject) => {
        opens.push({ params, context, resolve, reject });
      }),
      dismiss: (id) => dismissed.push(id),
    },
  }, mkTmp('android-network'), () => {}, () => {});
  t.after(() => terms.suspend());
  const settle = (n) => opens[n].resolve({ sid: 'ssh-' + n, status: 'open' });
  async function first() {
    const opened = terms.open({ hostId: 'host' });
    settle(0);
    return (await opened).sid;
  }
  return { terms, opens, dismissed, settle, first };
}

test('offline sessions wait and a new route starts one noninteractive retry with the same mobile ID', async (t) => {
  const { terms, opens, dismissed, settle, first } = fixture(t);
  const id = await first();
  assert.equal(opens[0].context.interactive, true);
  terms.networkChanged(false);
  assert.equal(terms.get(id).status, 'reconnecting');
  assert.equal(terms.get(id).timer, undefined);
  assert.deepEqual(dismissed, ['ssh-0']);
  await assert.rejects(terms.reconnect(id), /网络尚未连接/);
  assert.equal(opens.length, 1);

  terms.networkChanged(true);
  terms.networkChanged(true);
  assert.equal(opens.length, 2);
  assert.equal(opens[1].context.interactive, false);
  settle(1);
  await turn();
  assert.equal(terms.view()[0].sid, id);
  assert.equal(terms.get(id).status, 'open');
});

test('a session that finishes opening while offline is retired before another attempt', async (t) => {
  const { terms, opens, dismissed, settle, first } = fixture(t);
  const id = await first();
  terms.networkChanged(false);
  terms.networkChanged(true);
  terms.networkChanged(false);
  settle(1);
  await turn();
  assert.deepEqual(dismissed, ['ssh-0', 'ssh-1']);
  assert.equal(terms.get(id).status, 'reconnecting');
  assert.equal(terms.get(id).timer, undefined);
  terms.networkChanged(true);
  assert.equal(opens.length, 3);
  settle(2);
  await turn();
  assert.equal(terms.get(id).coreId, 'ssh-2');
});

test('closed sessions stay closed and automatic authentication failure allows manual retry', async (t) => {
  const { terms, opens, settle, first } = fixture(t);
  const id = await first();
  terms.networkChanged(false);
  terms.networkChanged(true);
  opens[1].reject(new Error('SSH 认证失败'));
  await turn();
  assert.equal(terms.get(id).status, 'closed');
  terms.networkChanged(false);
  terms.networkChanged(true);
  assert.equal(opens.length, 2);
  const manual = terms.reconnect(id);
  assert.equal(opens[2].context.interactive, true);
  settle(2);
  assert.equal((await manual).status, 'open');
  terms.networkChanged(false);
  terms.suspend();
  terms.networkChanged(true);
  assert.equal(opens.length, 3);
});

test('a foreground retry can ask again for a credential that was not saved', async (t) => {
  const { terms, opens, settle, first } = fixture(t);
  const id = await first();
  terms.visible = true;
  terms.networkChanged(false);
  terms.networkChanged(true);
  assert.equal(opens[1].context.interactive, true);
  settle(1);
  await turn();
  assert.equal(terms.view()[0].sid, id);
  assert.equal(terms.get(id).status, 'open');
});

test('a handover probes retired connections still held by sessions, tunnels and jump routes', (t) => {
  const { Engine } = require('../src/core/engine');
  const { recoveryConnections } = require('../android/app/src/main/assets/runtime/network-connections.cjs');
  const deadlines = new Set();
  t.mock.method(global, 'setTimeout', (fn, delay) => {
    assert.equal(delay, 8000);
    deadlines.add(fn);
    return fn;
  });
  t.mock.method(global, 'clearTimeout', (fn) => deadlines.delete(fn));
  const probed = [];
  const destroyed = [];
  const socket = (name, responsive) => ({
    state: 'ready', host: { name },
    client: {
      forwardOut(_source, _sourcePort, _target, targetPort, answer) {
        assert.equal(targetPort, 9);
        probed.push(name);
        if (responsive) answer(new Error('fixture target closed'));
      },
      destroy: () => destroyed.push(name),
    },
  });
  const indexed = socket('indexed', true);
  const terminal = socket('terminal', true);
  const tunnel = socket('tunnel', false);
  const jump = socket('retired jump', false);
  terminal.jump = jump;
  tunnel.jump = jump;
  let kicks = 0;
  const engine = {
    pool: { conns: new Map([['indexed', indexed]]) },
    terms: { sessions: new Map([['terminal', { conn: terminal }]]) },
    tunnels: new Map([['tunnel', { conn: tunnel, kick: () => { kicks++; } }]]),
  };
  const connections = recoveryConnections(engine);
  assert.deepEqual([...connections], [indexed, terminal, tunnel, jump]);
  Engine.prototype.onWake.call(engine, connections);
  assert.deepEqual(probed, ['indexed', 'terminal', 'tunnel', 'retired jump']);
  for (const expire of deadlines) expire();
  assert.deepEqual(destroyed, ['tunnel', 'retired jump']);
  assert.equal(kicks, 1);
});
