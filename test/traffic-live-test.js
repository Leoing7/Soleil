'use strict';
// Live tunnel traffic: per-second rates, per-connection records and the quit prompt.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { duplexPair } = require('node:stream');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { LiveTraffic, endpoint, SERIES } = require('../src/core/tunnel-live');
const { bridge } = require('../src/core/proxy');
const { quitPrompt } = require('../src/main/quit-confirm');

test('endpoint formats hosts, IPv6 and mapped IPv4', () => {
  assert.equal(endpoint('10.0.0.1', 22), '10.0.0.1:22');
  assert.equal(endpoint('::ffff:192.168.1.2', 80), '192.168.1.2:80');
  assert.equal(endpoint('fe80::1', 443), '[fe80::1]:443');
  assert.equal(endpoint('', 8080), ':8080');
  assert.equal(endpoint('host', 0), 'host');
});

test('samples rates, keeps the peak and caps the series', () => {
  const stats = { up: 100, down: 200 };
  const live = new LiveTraffic();
  live.start(stats);
  try {
    stats.up += 1000; stats.down += 4000;
    live.sample(1000);
    stats.up += 10; stats.down += 20;
    live.sample(2000);
    let snap = live.snapshot();
    assert.deepEqual(snap.series.map((p) => [p.up, p.down]), [[1000, 4000], [10, 20]]);
    assert.deepEqual(snap.rate, { up: 505, down: 2010 });
    assert.equal(snap.peak.down, 4000);
    assert.deepEqual(snap.session, { up: 1010, down: 4020 });
    for (let i = 0; i < SERIES + 20; i++) live.sample(3000 + i);
    snap = live.snapshot();
    assert.equal(snap.series.length, SERIES);
    // cleared display counters must not produce negative rates
    stats.up = 0; stats.down = 0;
    live.sample(9999);
    assert.deepEqual(live.series.at(-1), { at: 9999, up: 0, down: 0 });
  } finally { live.stop(); }
});

test('tracks open connections, recent closes and busiest targets', () => {
  const live = new LiveTraffic();
  live.start({ up: 0, down: 0 });
  try {
    const a = live.open({ from: '127.0.0.1:5000', to: 'example.com:443' });
    const b = live.open({ from: '127.0.0.1:5001', to: 'example.com:443' });
    const c = live.open({ from: '127.0.0.1:5002', to: 'db:5432' });
    a.up += 100; a.down += 5000;
    b.down += 50;
    c.up += 10; c.down += 10;
    live.sample();
    let snap = live.snapshot();
    assert.equal(snap.active, 3);
    assert.equal(snap.conns[0].id, a.id, 'fastest connection first');
    assert.equal(snap.conns[0].rateDown, 5000);
    assert.equal(snap.conns[0].close, undefined, 'snapshot is plain data');
    a.close();
    a.close(); // twice is harmless
    snap = live.snapshot();
    assert.equal(snap.active, 2);
    assert.equal(snap.recent.length, 1);
    assert.ok(snap.recent[0].closedAt >= snap.recent[0].since);
    const top = snap.targets[0];
    assert.deepEqual([top.to, top.conns, top.active, top.down], ['example.com:443', 2, 1, 5050]);
    live.stop();
    assert.equal(live.snapshot().active, 0, 'stopping closes every connection');
    assert.equal(live.snapshot().recent.length, 3);
  } finally { live.stop(); }
});

test('bridge counts bytes on the connection record and closes it', async () => {
  const [client, clientPeer] = duplexPair();
  const [remote, remotePeer] = duplexPair();
  const stats = { up: 0, down: 0, active: 0, total: 0 };
  const live = new LiveTraffic();
  const conn = live.open({ from: 'a:1', to: 'b:2' });
  let closed = 0;
  bridge(client, remote, stats, () => closed++, conn);
  remotePeer.on('data', () => {});
  clientPeer.on('data', () => {});
  clientPeer.write(Buffer.alloc(300));
  remotePeer.write(Buffer.alloc(700));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([conn.up, conn.down, stats.up, stats.down, stats.active], [300, 700, 300, 700, 1]);
  client.destroy();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(closed, 1);
  assert.equal(stats.active, 0);
  assert.equal(live.conns.size, 0);
  assert.equal(live.recent[0].id, conn.id);
});

test('quitting asks only when tunnels or terminals would be cut off', () => {
  assert.equal(quitPrompt(null), null);
  assert.equal(quitPrompt({ tunnels: [{ status: 'stopped' }], terms: [{ status: 'closed' }] }), null);
  const p = quitPrompt({ tunnels: [{ status: 'running' }, { status: 'running' }], terms: [{ status: 'open' }] });
  assert.equal(p.cancelId, 1);
  assert.equal(p.defaultId, 1, 'cancel is the default button');
  assert.match(p.detail, /2 条隧道、1 个终端会话/);
});

test('card meter rates between counter readings', async () => {
  const data = (src) => 'data:text/javascript;base64,' + Buffer.from(src).toString('base64');
  const ui = data('export const h = () => ({}); export const bytes = String; export const setAttr = () => {}; export const setText = () => {};');
  const src = readFileSync(path.join(__dirname, '../src/renderer/js/pages/tunnel-meter.js'), 'utf8').replace("'../ui.js'", JSON.stringify(ui));
  const { rateBetween, sparkPoints } = await import(data(src));
  assert.deepEqual(rateBetween({ up: 0, down: 0 }, { up: 500, down: 2000 }, 500), { up: 1000, down: 4000 });
  assert.equal(rateBetween({ up: 10, down: 10 }, { up: 0, down: 0 }, 1000), null, 'cleared counters');
  assert.equal(rateBetween(null, { up: 1, down: 1 }, 1000), null);
  assert.equal(rateBetween({ up: 0, down: 0 }, { up: 1, down: 1 }, 0), null);
  const pts = sparkPoints([0, 10], 10, 118, 26).split(' ');
  assert.equal(pts.length, 2);
  assert.equal(pts[1], '118.0,2.0', 'newest point at the right edge, top at max');
  assert.equal(pts[0].split(',')[1], '25.0', 'zero at the bottom');
});
