'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { LiveTraffic } = require('../src/core/tunnel-live');
const { cleanDevice, MAX_APPS } = require('../src/shared/rdp-device');
const { environment } = require('./ui-motion-fixture');
const flush = () => new Promise(setImmediate);
const deck = { on() {} };
let f, S;

beforeEach(async (t) => {
  f = environment(t);
  f.view.deck = deck;
  f.identify('toasts', f.element('div'));
  const store = await import('../src/renderer/js/store.js');
  S = store.S;
  S.target = 'local';
  S.cfg = S.local.cfg = { hosts: [{ id: 'one', name: 'fixture' }] };
});

test('live traffic keeps separate up/down peaks and goes idle on stop without dropping history', () => {
  const stats = { up: 0, down: 0 };
  const live = new LiveTraffic();
  live.start(stats);
  try {
    stats.up = 4100;
    live.sample(1000);
    stats.down = 8100;
    live.sample(2000);
    const { peak } = live.snapshot();
    assert.deepEqual([peak.up, peak.down], [4100, 8100]);
  } finally { live.stop(); }
  const snapshot = live.snapshot();
  assert.deepEqual(snapshot.rate, { up: 0, down: 0 });
  assert.equal(snapshot.series.length, 2);
  assert.equal(snapshot.peak.up, 4100);
});

test('all 200 connections have six cells on first paint and keep their cells and unchanged text', async () => {
  const { paintTrafficRows } = await import('../src/renderer/js/pages/tunnel-monitor.js');
  const rows = f.element('tbody');
  const samples = Array.from({ length: 200 }, (_, id) => ({
    id, from: 'from', to: 'to-' + id, since: 2000, rateUp: 5, rateDown: 3, up: 24, down: 16,
  }));
  paintTrafficRows(rows, 'conns', samples, 3000);
  assert.equal(rows.children.length, 200);
  const cells = rows.children.map((row) => [...row.children]);
  assert.ok(cells.every((row) => row.length === 6));
  assert.deepEqual(cells[0].map((c) => c.textContent), ['from', 'to-0', '1 秒', '3 B/s', '5 B/s', '40 B']);
  const fail = () => assert.fail('unchanged cell was rewritten');
  cells[0][0].replaceChildren = fail;
  cells[0][1].setAttribute = fail;
  samples[0].rateDown = 11;
  paintTrafficRows(rows, 'conns', samples, 4000);
  assert.ok(rows.children.every((tr, i) => cells[i].every((td, j) => td === tr.children[j])));
  assert.equal(cells[0][3].textContent, '11 B/s');
  paintTrafficRows(rows, 'recent', [{ ...samples[0], closedAt: 6000 }]);
  assert.equal(rows.firstChild.children[2].textContent, '4 秒');
  const targets = samples.slice(0, 2).map((s) => ({ ...s, active: 1, conns: 2 }));
  paintTrafficRows(rows, 'targets', targets);
  const bar = rows.querySelector('.tm-bar').firstChild;
  assert.equal(bar.style.width, '50%');
  targets[0].up += 80;
  paintTrafficRows(rows, 'targets', targets);
  assert.equal(rows.querySelector('.tm-bar').firstChild, bar);
  assert.equal(bar.style.width, '75%');
});

test('repainting a cached sample or missing two polls does not shorten the measured interval', async () => {
  const { tunnelMeter } = await import('../src/renderer/js/pages/tunnel-meter.js');
  const meter = tunnelMeter();
  const counters = (up) => ({ up, down: 2 * up });
  meter.sample(true, counters(0), 'A', 0);
  const reading = counters(1024);
  meter.sample(true, reading, 'A', 1000);
  meter.sample(true, reading, 'A', 2000);
  meter.sample(true, reading, 'A', 3000);
  assert.equal(meter.rate().up, 1024);
  meter.sample(true, counters(4096), 'A', 4000);
  assert.deepEqual(meter.rate(), { up: 1024, down: 2048 });
  meter.sample(true, counters(50000), 'B', 5000);
  assert.deepEqual(meter.rate(), { up: 0, down: 0 });
});

test('the shared validator and actual save path reject app 101 before writing or touching credentials', async () => {
  const { createDevices } = require('../src/main/devices');
  const { MAX_APPS: limit } = await import('../src/renderer/js/pages/device-form.js');
  assert.equal(limit, MAX_APPS);
  assert.equal(MAX_APPS, 100);
  const d = { name: 'Test', host: '127.0.0.1', apps: Array(100).fill({ name: 'app', program: '||editor' }) };
  assert.equal(cleanDevice(d).apps.length, 100);
  d.apps.push(d.apps[0]);
  assert.throws(() => cleanDevice(d), /100/);
  const devices = createDevices({ dir: require('./tmp').mkTmp('glass'), hosts: () => [], send: () => assert.fail() });
  await assert.rejects(devices.save(d), /100/);
  assert.deepEqual(devices.list(), []);
});

test('app discovery discards a closed form, route changes and stale picker selections', async () => {
  const { appRows } = await import('../src/renderer/js/pages/device-form.js');
  const result = { registered: [{ alias: 'editor', name: 'Editor' }] };
  for (const action of ['close', 'route', 'picker']) {
    const pending = Promise.withResolvers();
    deck.core = () => pending.promise;
    const form = appRows([], () => 'one');
    f.doc.body.append(form.el);
    form.scan.emit('click');
    if (action === 'close') form.el.remove();
    if (action === 'route') form.invalidate();
    pending.resolve(result);
    await flush();
    if (action === 'picker') {
      const dialog = f.doc.querySelector('.modal');
      dialog.querySelector('input').checked = true;
      form.invalidate();
      dialog.querySelector('.primary').emit('click');
      await flush();
    }
    assert.equal(f.doc.querySelector('.modal'), null);
    assert.equal(form.read().length, 0);
  }
});

test('device tabs follow arrow/Home/End navigation with one tab stop', async () => {
  const { formTabs } = await import('../src/renderer/js/form-tabs.js');
  const { views, body } = formTabs(Array.from({ length: 5 }, (_, i) => [String(i), f.element('div')]), 'Test', 'device');
  let index = 0;
  for (const [key, next] of [['ArrowLeft', 4], ['ArrowRight', 0], ['End', 4], ['Home', 0]]) {
    body.firstChild.emit('keydown', { key, target: views[index].tab });
    assert.equal(f.doc.activeElement, views[next].tab);
    assert.deepEqual(views.map(({ tab }) => tab.getAttribute('tabindex')), views.map((_, i) => i === next ? '0' : '-1'));
    index = next;
  }
});

test('late reachability results from a previous visit cannot replace current data or restart polling', async () => {
  const { default: desktops, D } = await import('../src/renderer/js/pages/desktops.js');
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const queue = [first, second];
  deck.invoke = () => queue.shift().promise;
  S.page = 'desktops';
  const updates = [];
  desktops.view = { configure() {}, update() { updates.push(D.reach.one); } };
  desktops.show();
  desktops.hide();
  desktops.show();
  second.resolve({ one: 10 });
  await flush();
  first.resolve({ one: -1 });
  await flush();
  assert.deepEqual(updates, [10]);
  assert.equal(f.timers.size, 1);
  desktops.hide();
  assert.equal(f.timers.size, 0);
});

test('avatar graphemes and automatic aliases preserve surrogate pairs at the boundary', async () => {
  const { avatarInitial, autoAlias } = await import('../src/renderer/js/names.js');
  assert.equal(avatarInitial('👩‍💻工作站'), '👩‍💻');
  assert.equal(avatarInitial('𠮷田'), '𠮷');
  assert.equal(avatarInitial('e\u0301cole'), 'E\u0301');
  assert.equal(autoAlias('a'.repeat(119) + '𠮷b'), 'a'.repeat(119) + '𠮷');
  assert.equal(autoAlias('𠮷'.repeat(121)), '𠮷'.repeat(120));
});

test('disk unmount invalidates a pending refresh and ignores action double-clicks', async () => {
  const { openDisks } = await import('../src/renderer/js/pages/files-disks.js');
  const old = Promise.withResolvers();
  const action = Promise.withResolvers();
  const volume = { kind: 'external', name: 'archive', mountPoint: '/mnt', release: { action: 'unmount', target: '/mnt' } };
  let lists = 0, opened = 0;
  deck.core = (method, args) => {
    if (method === 'disks.list') return ++lists === 1 ? Promise.resolve([volume]) : old.promise;
    assert.deepEqual([method, args.action, args.target], ['disks.action', 'unmount', '/mnt']);
    return action.promise;
  };
  const create = f.doc.createElement;
  f.doc.createElement = (tag) => {
    const el = create(tag);
    const query = el.querySelector.bind(el);
    el.querySelector = (selector) => selector === '.modal-foot .left button' ? query('.left').querySelector('button') : query(selector);
    return el;
  };
  openDisks({ at: { target: 'local', hostId: 'one' }, load: () => { opened++; } });
  await flush();
  const refresh = f.doc.querySelector('.left').querySelector('button');
  refresh.emit('click');
  await flush();
  const row = f.doc.querySelector('.disk-row');
  const button = row.querySelectorAll('button').at(-1);
  row.emit('dblclick', { target: button });
  button.emit('click');
  row.emit('dblclick');
  assert.equal(opened, 0);
  assert.equal(refresh.disabled, true);
  assert.match(f.doc.querySelector('.disk-status').textContent, /正在卸载/);
  action.resolve([{ ...volume, name: 'unmounted', mountPoint: '', release: null }]);
  await flush();
  old.resolve([volume]);
  await flush();
  assert.equal(refresh.disabled, false);
  assert.equal(f.doc.querySelector('.disk-name').textContent, 'unmounted');
  assert.match(f.doc.getElementById('toasts').textContent, /已卸载/);
  f.doc.querySelector('.primary').emit('click');
});

test('monitor starts one automatic disk scan, keeps the latest path and rolls back unconfirmed intervals', async (t) => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  const { default: monitor } = await import('../src/renderer/js/pages/monitor.js');
  const first = Promise.withResolvers();
  const requests = [];
  let accepted;
  deck.core = async (method, args) => {
    if (method === 'mon.watch') return { id: 'watch', status: 'online' };
    if (method === 'mon.interval') {
      if (accepted instanceof Error) throw accepted;
      return accepted;
    }
    if (method === 'sftp.usage') {
      requests.push(args.path);
      return args.path === '/old' ? first.promise : { path: args.path, items: [] };
    }
    throw new Error(method);
  };
  monitor.mount(f.doc.body);
  await monitor.show({ hostId: 'one', tab: 'disk', path: '/old' });
  await flush();
  assert.deepEqual(requests, ['/old']);
  const path = f.doc.querySelector('input');
  path.value = '/new';
  path.emit('keydown', { key: 'Enter' });
  await flush();
  first.resolve({ path: '/old', items: [] });
  await flush();
  assert.deepEqual(requests, ['/old', '/new']);
  assert.equal(f.doc.querySelector('input').value, '/new');
  const iv = f.doc.querySelector('.mon-iv');
  for (accepted of [false, new Error('offline'), true]) {
    iv.value = '5';
    iv.emit('change');
    assert.equal(iv.disabled, true);
    await flush();
    assert.equal(iv.value, accepted === true ? '5' : '2');
    assert.equal(iv.disabled, false);
  }
});

test('device search ignores composing and repeating Enter before launching a selection', async (t) => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  const { default: desktops, D } = await import('../src/renderer/js/pages/desktops.js');
  const calls = [];
  deck.invoke = async (name) => {
    if (name === 'dev:list') return { devices: [], sessions: [] };
    calls.push(name);
    return { tracked: true };
  };
  const create = f.doc.createElement;
  f.doc.createElement = (tag) => Object.assign(create(tag), { value: '' });
  desktops.mount(f.doc.body);
  await flush();
  // No live connections or client processes are used by the mock deck.
  D.devices = [{ id: 'test', name: 'fixture', apps: [] }];
  const search = f.doc.querySelector('input');
  search.emit('keydown', { key: 'Enter', isComposing: true });
  search.emit('keydown', { key: 'Enter', repeat: true });
  assert.deepEqual(calls, []);
  search.emit('keydown', { key: 'Enter' });
  assert.deepEqual(calls, ['dev:connect']);
});

test('a late resource meter cannot paint a different settings section or a replacement meter', async (t) => {
  t.mock.method(globalThis, 'setInterval', () => 0);
  const { default: settings } = await import('../src/renderer/js/pages/settings.js');
  S.page = 'settings';
  S.info = {};
  S.local.cfg.settings = {};
  const pending = [];
  deck.invoke = (name) => {
    assert.equal(name, 'app:metrics');
    const request = Promise.withResolvers();
    pending.push(request);
    return request.promise;
  };
  settings.mount(f.doc.body);
  settings.select('general');
  settings.select('about');
  pending[0].resolve({ processes: [{ mem: 1024 }] });
  await flush();
  assert.equal(f.doc.querySelector('.meter'), null);
  settings.select('general');
  settings.render();
  const value = f.doc.querySelector('.meter').querySelector('b');
  pending[2].resolve({ processes: [{ mem: 4096 }] });
  await flush();
  const latest = value.textContent;
  assert.notEqual(latest, '—');
  pending[1].resolve({ processes: [{ mem: 2048 }] });
  await flush();
  assert.equal(value.textContent, latest);
});
