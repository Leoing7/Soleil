'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { environment } = require('./ui-motion-fixture');
const nextTurn = () => new Promise(setImmediate);

test('a moving pill releases its timer and class on completion, detach, lite and disposal', async (t) => {
  const f = environment(t);
  const { bindSlidingPills, setLiteUi } = await import('../src/renderer/js/motion.js');
  const group = f.element('div', 'seg');
  const button = Object.assign(f.element('button', 'on'), { offsetParent: group, offsetWidth: 62, offsetHeight: 28 });
  group.append(button);
  f.doc.body.append(group);
  const stop = bindSlidingPills(f.doc.body);
  f.paint();
  const move = () => {
    button.offsetLeft += 70;
    f.resize(button);
    f.paint();
    assert.ok(group.matches('.motion-pill-moving'));
    assert.equal(f.timers.size, 1);
  };
  const clean = () => {
    assert.equal(group.matches('.motion-pill-moving'), false);
    assert.equal(f.timers.size, 0);
  };
  move();
  f.advance(181);
  clean();
  // A stale Map entry would cancel the already finished timer on the next move.
  const clearTimer = f.view.clearTimeout;
  f.view.clearTimeout = (id) => {
    if (id !== undefined) assert.ok(f.timers.has(id));
    clearTimer(id);
  };
  move();
  group.remove();
  f.mutate('childList', f.doc.body, { removedNodes: [group] });
  clean();
  f.doc.body.append(group);
  f.mutate('childList', f.doc.body, { addedNodes: [group] });
  f.paint();
  move();
  setLiteUi(true);
  clean();
  setLiteUi(false);
  f.paint();
  move();
  stop();
  clean();
});

test('menu uses unscaled layout size, flips both axes, and scrolls keyboard selection', async (t) => {
  const f = environment(t);
  Object.assign(f.view, { innerWidth: 640, innerHeight: 420 });
  f.doc.elementFromPoint = () => null;
  const seen = [];
  f.doc.createElement = (tag) => Object.assign(f.element(tag), {
    offsetWidth: 212, offsetHeight: 404, scrollIntoView(options) { seen.push([this.textContent, options.block]); },
  });
  const { contextMenu } = await import('../src/renderer/js/ui.js');
  const close = contextMenu(639, 419, Array.from({ length: 22 }, (_, i) => ({ label: String(i) })));
  const menu = f.doc.querySelector('.menu');
  assert.equal(menu.rectReads, 0);
  assert.equal(menu.style.left, '420px');
  assert.equal(menu.style.top, '8px');
  assert.equal(menu.style.transformOrigin, 'right bottom');
  for (const key of ['End', 'ArrowDown', 'ArrowUp', 'Home']) f.doc.emit('keydown', { key, stopPropagation() {} });
  assert.deepEqual(seen, ['21', '0', '21', '0'].map((s) => [s, 'nearest']));
  close();
  f.doc.body.classList.add('platform-win32');
  const closeWin = contextMenu(639, 419, Array.from({ length: 17 }, (_, i) => ({ label: String(i) })));
  assert.equal(f.doc.querySelector('.menu').style.top, '52px');
  closeWin();
});

test('lite cancels in-flight countdown and leaves existing dialogs and toasts stationary', async (t) => {
  const f = environment(t);
  const { setLiteUi } = await import('../src/renderer/js/motion.js');
  const { modal, toast } = await import('../src/renderer/js/ui.js');
  const { reconnectBanner } = await import('../src/renderer/js/reconnect-banner.js');
  const banner = reconnectBanner(f.doc);
  banner.wait('wait', 10000);
  const anim = banner.el.querySelector('.reconnect-fill').animations[0];
  const toasts = f.element('div');
  f.identify('toasts', toasts);
  const dlg = modal({ title: 'test', body: 'test' });
  assert.ok(!toasts.inert);
  dlg.el.emit('animationcancel');
  setLiteUi(true);
  const notice = toast('still clickable');
  assert.ok(anim.cancelled);
  setLiteUi(false);
  assert.equal(dlg.el.matches('.motion-enter'), false);
  assert.equal(notice.matches('.motion-enter'), false);
  notice.querySelector('.toast-close').emit('click');
  assert.ok(dlg.el.isConnected);
  dlg.close();
});

test('settings switches lock while saving, roll back failure, and only announce a successful restart', async (t) => {
  const f = environment(t);
  const toasts = f.element('div');
  f.identify('toasts', toasts);
  let save;
  f.view.deck = { platform: 'darwin', invoke: () => save.promise, on() {}, core: async () => ({}) };
  const { settingsSwitch } = await import('../src/renderer/js/pages/settings.js');
  const control = settingsSwitch(() => false, (v) => ({ hardwareAcceleration: v }), true);
  control.dispatchEvent = () => {};
  const cb = control.querySelector('input');
  for (const ok of [false, true]) {
    save = Promise.withResolvers();
    cb.checked = true;
    cb.emit('change');
    assert.equal(cb.disabled, true);
    if (ok) save.resolve({}); else save.reject(new Error('save failed'));
    await nextTurn();
    assert.equal(cb.disabled, false);
    assert.equal(cb.checked, ok);
    assert.equal(toasts.textContent.includes('重启后生效'), ok);
  }
});

test('modal close dismisses error toasts raised in that modal while keeping ok toasts', async (t) => {
  const f = environment(t);
  const { modal, toast } = await import('../src/renderer/js/ui.js');
  const toasts = f.element('div');
  f.identify('toasts', toasts);
  f.doc.body.append(toasts);
  const dlg = modal({ title: 'host', body: 'form' });
  const err = toast('validation failed', 'error');
  const ok = toast('saved', 'ok');
  assert.equal(err.isConnected, true);
  assert.equal(ok.isConnected, true);
  dlg.close();
  assert.equal(err.isConnected, false);
  assert.equal(ok.isConnected, true);
});

test('notebook editor keeps its title input mounted across cmd, secret and note tabs', async (t) => {
  const f = environment(t);
  const origMatchMedia = f.view.matchMedia;
  f.view.matchMedia = (q) => (q === '(prefers-reduced-motion: reduce)'
    ? origMatchMedia(q) : { matches: false, addEventListener() {}, removeEventListener() {} });
  const saved = [];
  f.view.deck = { invoke: async (ch, ...args) => { saved.push([ch, ...args]); return []; }, on() {} };
  const toasts = f.element('div');
  f.identify('toasts', toasts);
  f.doc.body.append(toasts);
  const { openCommandDraft } = await import('../src/renderer/js/pages/notebook.js');
  openCommandDraft({ text: 'echo hi' });
  const dlg = f.doc.querySelector('.modal');
  const findTitleInput = () => dlg.querySelectorAll('input').find((el) => el.getAttribute('placeholder') === '标题');
  const tab = (label) => dlg.querySelector('.seg').querySelectorAll('button').find((b) => b.textContent.includes(label));
  assert.ok(findTitleInput(), 'cmd tab should have title input');
  tab('密码').emit('click');
  const secretTitle = findTitleInput();
  assert.ok(secretTitle, 'secret tab should have title input');
  secretTitle.value = '数据库密码';
  tab('笔记').emit('click');
  assert.equal(findTitleInput()?.value, '数据库密码');
  tab('密码').emit('click');
  assert.equal(findTitleInput()?.value, '数据库密码');
  dlg.querySelector('.modal-foot').querySelectorAll('button').find((b) => b.textContent === '保存').emit('click');
  await nextTurn();
  assert.equal(saved[0][0], 'nb:save');
  assert.equal(saved[0][1].kind, 'secret');
  assert.equal(saved[0][1].title, '数据库密码');
});

test('settings re-renders immediately when focus is on a checkbox switch but defers for text inputs', async (t) => {
  const f = environment(t);
  const intervals = [];
  const origSetInterval = global.setInterval;
  global.setInterval = (...args) => { const id = origSetInterval(...args); intervals.push(id); return id; };
  t.after(() => { global.setInterval = origSetInterval; for (const id of intervals) clearInterval(id); });
  f.view.deck = { platform: 'darwin', invoke: async () => ({}), on() {}, core: async () => ({}) };
  const { S, notify } = await import('../src/renderer/js/store.js');
  const { default: settingsPage } = await import('../src/renderer/js/pages/settings.js');
  S.page = 'settings';
  S.local.cfg = {
    hosts: [], tunnels: [],
    settings: { theme: 'dark', mcp: { enabled: false, port: 19230, requireKey: true, level: 'full' } },
  };
  S.local.state = { mcp: {} };
  const host = f.element('div');
  f.doc.body.append(host);
  settingsPage.mount(host);
  settingsPage.select('mcp');
  const firstSwitch = host.querySelector('.switch')?.querySelector('input');
  assert.ok(firstSwitch, 'MCP enable switch should render');
  assert.equal(host.textContent.includes('测试连接'), false);
  // Keep focus on the checkbox switch and emit an MCP config update.
  f.doc.activeElement = firstSwitch;
  S.local.cfg.settings.mcp.enabled = true;
  notify('mcp-cfg');
  assert.equal(host.textContent.includes('测试连接'), true, 'MCP controls should expand while checkbox stays focused');
  // Focus on a text input should still defer re-render until blur.
  const portInput = host.querySelectorAll('input').find((el) => el.getAttribute('type') !== 'checkbox');
  assert.ok(portInput);
  f.doc.activeElement = portInput;
  S.local.cfg.settings.mcp.enabled = false;
  notify('mcp-cfg');
  assert.equal(host.textContent.includes('测试连接'), true, 'text input focus should defer re-render');
});

test('activity export default filename uses local calendar date instead of UTC', async () => {
  const { saveActivity } = require('../src/main/activity-export');
  const RealDate = Date;
  // Fake a Date whose UTC date (2026-12-12) differs from its local date (2026-12-13).
  global.Date = class extends RealDate {
    getFullYear() { return 2026; }
    getMonth() { return 11; }
    getDate() { return 13; }
    toISOString() { return '2026-12-12T16:31:00.000Z'; }
  };
  let seen;
  try {
    await saveActivity({
      app: { getPath: () => '/tmp' },
      dialog: { showSaveDialog: async (_p, opts) => { seen = opts.defaultPath; return { canceled: true }; } },
      parent: null,
      continueSession() {},
    }, { format: 'json', entries: [] });
  } finally {
    global.Date = RealDate;
  }
  assert.ok(seen.endsWith('ssh-deck-activity-2026-12-13.json'), `expected local date in ${seen}`);
});
