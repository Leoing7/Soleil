'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const net = require('node:net');
const test = require('node:test');
const { Tunnel } = require('../src/core/tunnels');

test('stop releases a pending local bind and a late callback cannot replace the restarted listener', async (t) => {
  const createServer = net.createServer;
  t.after(() => { net.createServer = createServer; });
  const listeners = [];
  net.createServer = () => {
    const listener = new EventEmitter();
    listener.listening = false;
    listener.listen = (_options, ready) => {
      listener.finish = () => { listener.listening = true; ready(); };
    };
    listener.close = () => { listener.listening = false; };
    listeners.push(listener);
    return listener;
  };
  let acquired = 0;
  const conn = new EventEmitter();
  conn.unref = () => {};
  const tunnel = new Tunnel({
    pool: { acquire: async () => { acquired++; return conn; } },
    touchState() {},
  }, { id: 'local', name: 'fixture', type: 'local', bindPort: 33450, hostId: 'fixture' });
  t.after(() => tunnel.stop());

  const abandoned = tunnel.start();
  tunnel.stop();
  await abandoned;
  assert.equal(tunnel.server, null);

  const restarted = tunnel.start();
  listeners[0].finish();
  listeners[1].finish();
  await restarted;
  assert.equal(listeners[0].listening, false);
  assert.equal(tunnel.server, listeners[1]);
  assert.equal(tunnel.status, 'running');
  assert.equal(acquired, 1);
});

test('repeated retry signals only create one remote listener for the current run', async (t) => {
  const listen = new Set();
  const conn = new EventEmitter();
  let acquired = 0;
  let refs = 0;
  conn.forwardIn = async () => {
    const port = 44000 + acquired;
    listen.add(port);
    return port;
  };
  conn.unforwardIn = (_, port) => listen.delete(port);
  conn.unref = () => { refs--; };
  const tunnel = new Tunnel({
    pool: { acquire: async () => { acquired++; refs++; return conn; } },
    touchState() {},
  }, { id: 'remote', name: 'fixture', type: 'remote', bindPort: 0, hostId: 'fixture' });
  t.after(() => tunnel.stop());

  await tunnel.start();
  listen.clear(); // Closing the server connection tears down its original remote listener.
  conn.emit('close');
  const ready = new Promise((resolve) => tunnel.once('running', resolve));
  tunnel.kick();
  tunnel.kick();
  await ready;
  assert.equal(acquired, 2);
  assert.equal(listen.size, 1);
  assert.equal(refs, 1);
  tunnel.stop();
  assert.equal(listen.size, 0);
  assert.equal(refs, 0);
  assert.equal(conn.listenerCount('close'), 0);
});
