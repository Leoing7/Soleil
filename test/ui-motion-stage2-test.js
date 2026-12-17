// @ts-check
'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join, posix } = require('node:path');
const { test } = require('node:test');
const { environment } = require('./ui-motion-fixture');

const js = join(__dirname, '..', 'src', 'renderer', 'js');
const source = (file) => readFileSync(join(js, file), 'utf8');
const moduleUrl = (body) => 'data:text/javascript;base64,' + Buffer.from(body).toString('base64');

function modules(overrides = new Map()) {
  const urls = new Map(overrides);
  function url(file) {
    if (!urls.has(file)) {
      const body = source(file).replace(/from '(\.[^']+)'/g, (_all, path) => (
        'from ' + JSON.stringify(url(posix.normalize(posix.join(posix.dirname(file), path))))
      ));
      urls.set(file, moduleUrl(body));
    }
    return urls.get(file);
  }
  return { url, load: (file) => import(url(file)) };
}
const renderer = modules();

test('a handshake flashes only for an observed waiting-to-ready transition on the same target', async (t) => {
  const { bindHandshake } = await renderer.load('motion.js');
  const f = environment(t);
  const indicator = f.element('span');
  f.doc.body.append(indicator);
  const update = bindHandshake(indicator);
  const dots = indicator.children[0];
  assert.equal(dots.children.length, 9);
  update('ready', 'local');
  assert.equal(indicator.matches('.handshake-success'), false);
  update('waiting', 'local');
  assert.ok(indicator.matches('.is-handshaking'));
  update('ready', 'local');
  assert.ok(indicator.matches('.handshake-success'));
  assert.equal(indicator.children[1].children[0].getAttribute('pathLength'), '1');
  f.advance(400);
  update('ready', 'local');
  f.advance(100);
  assert.equal(indicator.matches('.handshake-success'), false);
  assert.equal(indicator.children[0], dots);
  update('waiting', 'local');
  update('ready', 'remote');
  assert.equal(f.timers.size, 0);
});

test('tunnel rates handle idle, thresholds and reset, keeping the existing circuit', async (t) => {
  const { circuitView, classifyFlow, tunnelFlow } = await renderer.load('pages/tunnels-circuit.js');
  const f = environment(t);
  const zero = { up: 0, down: 0 };
  assert.equal(classifyFlow(zero, { up: 1023, down: 0 }, 1000), 'low');
  assert.equal(classifyFlow(zero, { up: 32768, down: 32768 }, 1000), 'medium');
  assert.equal(classifyFlow(zero, { up: 524288, down: 524288 }, 1000), 'high');
  assert.equal(classifyFlow({ up: 100, down: 4 }, { up: 0, down: 100 }, 1000), 'idle');

  const flow = tunnelFlow();
  const topology = circuitView();
  f.doc.body.append(flow.el, topology.el);
  const pin = flow.el.children[1];
  const off = flow.watch(topology.update);
  flow.sample(true, zero, 'generation', 100);
  assert.equal(flow.el.getAttribute('data-flow'), 'idle');
  const sample = { up: 400, down: 500 };
  flow.sample(true, sample, 'generation', 1100);
  assert.equal(flow.el.styles.get('--flow-duration'), '2.4s');
  flow.sample(true, sample, 'generation', 1150);
  assert.equal(flow.el.getAttribute('data-flow'), 'low');
  flow.sample(true, { up: 100000, down: 500 }, 'generation', 2100);
  assert.equal(topology.el.styles.get('--flow-duration'), '1.3s');
  flow.sample(true, { up: 2_000_000, down: 500 }, 'generation', 3100);
  assert.equal(flow.el.styles.get('--flow-duration'), '0.65s');
  assert.equal(flow.el.children[1], pin);
  off();
  flow.sample(true, { up: 12, down: 0 }, 'new-generation', 4100);
  assert.equal(flow.el.getAttribute('data-flow'), 'idle');
  assert.equal(flow.el.styles.has('--flow-duration'), false);
  assert.equal(topology.el.getAttribute('data-flow'), 'high');
  flow.sample(false, null, 'new-generation');
  assert.equal(flow.el.getAttribute('data-flow'), 'off');
});

test('file drop feedback survives child enters and leaves and uses the actual destination text', async (t) => {
  const { bindDropzone, uploadHint } = await renderer.load('pages/files-dropzone.js');
  const f = environment(t);
  const area = f.element('div');
  const first = f.element('span');
  const second = f.element('span');
  const owner = f.element('div');
  const files = { types: ['Files'], files: [] };
  area.append(first, second);
  owner.append(area);
  f.doc.body.append(owner);
  let dropped = 0;
  const binding = bindDropzone(area, owner, {
    describe: ({ target, dataTransfer }) => !dataTransfer.types.includes('Files') ? null
      : target === second ? uploadHint('/data/<目录>') : uploadHint(),
    drop: () => dropped++,
  });
  const layer = owner.children[1];
  const label = layer.children[0];
  area.emit('dragenter', { target: first, dataTransfer: files });
  area.emit('dragleave', { target: first, relatedTarget: second });
  area.emit('dragenter', { target: second, dataTransfer: files });
  area.emit('dragleave', { target: first, relatedTarget: null });
  area.emit('dragover', { target: second, dataTransfer: files });
  f.advance(60);
  assert.ok(layer.matches('.dropzone-visible'));
  assert.equal(label.textContent, '松手上传到 /data/<目录>');
  assert.equal(files.dropEffect, 'copy');
  area.emit('dragleave', { target: second, relatedTarget: null });
  f.advance(55);
  assert.equal(layer.matches('.dropzone-visible'), false);
  area.emit('dragover', { target: second, dataTransfer: files });
  area.emit('dragleave', { target: second, relatedTarget: first });
  area.emit('dragleave', { target: first });
  f.advance(55);
  assert.equal(layer.matches('.dropzone-visible'), false);
  area.emit('dragover', { target: second, dataTransfer: files });
  assert.equal(area.emit('drop', { target: second, dataTransfer: files }).defaultPrevented, true);
  assert.equal(dropped, 1);
  assert.equal(layer.matches('.dropzone-visible'), false);
  area.emit('drop', { dataTransfer: { types: ['text/plain'] } });
  assert.equal(dropped, 1);
  binding.dispose();
  assert.equal(area.listeners.get('dragenter').size, 0);
  assert.equal(f.timers.size, 0);
});

test('transfer updates preserve rows and sweep only on completion of a running transfer', async (t) => {
  const { transferQueue } = await renderer.load('pages/files-transfers.js');
  const f = environment(t);
  const root = f.element('div');
  f.doc.body.append(root);
  const update = transferQueue(root, { hostName: () => '测试主机' });
  const job = { id: 'job', target: 'local', total: 100, kind: 'upload', status: 'running', done: 20, label: '文件' };
  update([job]);
  const row = root.children[0].children[0];
  const anchor = row.children.at(-1);
  const progress = row.querySelector('.transfer-progress');
  anchor.focus();
  update([{ ...job, done: 50 }]);
  assert.equal(root.children[0].children[0], row);
  assert.equal(f.doc.activeElement, anchor);
  update([{ ...job, status: 'done', done: 100 }]);
  assert.ok(progress.matches('.transfer-sweep'));
  assert.equal(progress.getAttribute('data-transfer'), 'done');
  f.advance(400);
  update([{ ...job, status: 'done', done: 100 }]);
  f.advance(160);
  assert.equal(progress.matches('.transfer-sweep'), false);
  update([]);
  update([{ ...job, status: 'done', done: 100 }]);
  assert.equal(root.querySelector('.transfer-progress').matches('.transfer-sweep'), false);
});

test('notebook feedback applies after a write succeeds and only to the still attached pane', async (t) => {
  const { paneMotion, flashSentSnippet } = await renderer.load('pages/terminal-motion.js');
  const f = environment(t);
  const pane = { el: f.element('div'), status: 'open', motion: null };
  f.doc.body.append(pane.el);
  let visible = true;
  pane.motion = paneMotion(pane, () => {}, () => visible);
  const outline = pane.el.querySelector('.snippet-outline');
  let resolve;
  const pending = flashSentSnippet(new Promise((done) => { resolve = done; }), pane, () => pane);
  assert.equal(outline.matches('.snippet-injected'), false);
  resolve(true);
  assert.equal(await pending, true);
  assert.ok(outline.matches('.snippet-injected'));
  f.advance(280);
  assert.equal(outline.matches('.snippet-injected'), false);
  await flashSentSnippet(Promise.resolve(true), pane, () => ({ status: 'open' }));
  await flashSentSnippet(Promise.resolve(false), pane, () => pane);
  assert.equal(outline.matches('.snippet-injected'), false);
  visible = false;
  await flashSentSnippet(Promise.resolve(true), pane, () => pane);
  assert.equal(outline.matches('.snippet-injected'), false);
  visible = true;
  pane.motion.flushInjection();
  assert.ok(outline.matches('.snippet-injected'));
  pane.motion.dispose();
  assert.equal(f.timers.size, 0);
});

test('MCP prompt uses approval and danger states with a local 180-second meter and cleans up on cancellation', async (t) => {
  const f = environment(t);
  const fixture = { openings: [], answers: [] };
  globalThis.approvalMotionFixture = fixture;
  t.after(() => { delete globalThis.approvalMotionFixture; });
  const ui = moduleUrl(`
    export * from ${JSON.stringify(renderer.url('ui.js'))};
    export function modal(options) {
      const el = document.createElement('div');
      el.className = 'modal ' + options.size;
      document.body.append(el);
      globalThis.approvalMotionFixture.openings.push(el);
      return { el, close(value) { el.remove(); options.onClose(value); } };
    }
  `);
  const store = moduleUrl(`
    export const hostLabel = () => '';
    export const cfgOf = () => ({hosts: []});
    export const targetName = () => '测试';
    export const coreFor = (...args) => { globalThis.approvalMotionFixture.answers.push(args); return Promise.resolve(); };
  `);
  const { showPrompt, cancelPrompt } = await modules(new Map([['ui.js', ui], ['store.js', store]])).load('prompts.js');
  const approval = { kind: 'mcp', id: 'fixture', title: '审批', client: '测试', danger: true, machine: '本机' };
  showPrompt(approval);
  showPrompt(approval);
  const [dialog] = fixture.openings;
  assert.equal(fixture.openings.length, 1);
  assert.ok(dialog.matches('.modal.mcp-approval.is-danger'));
  const timer = dialog.querySelector('.approval-timer');
  assert.equal(timer.styles.get('--approval-duration'), '180000ms');
  assert.ok(dialog.querySelector('.approval-edge'));
  cancelPrompt(approval.id);
  assert.equal(dialog.isConnected, false);
  assert.equal(dialog.querySelector('.approval-timer'), null);
  assert.equal(fixture.answers.length, 0);
  showPrompt({ ...approval, id: 'ordinary', danger: false }, { timed: false });
  const replayed = fixture.openings.at(-1);
  assert.equal(replayed.matches('.is-danger'), false);
  assert.equal(replayed.querySelector('.approval-timer').styles.has('--approval-duration'), false);
  cancelPrompt('ordinary');
  assert.equal(f.timers.size, 0);
});

test('recent MCP marks are limited to open panes and expire at sixty seconds', async () => {
  const { agentDeadline } = await renderer.load('mcp-motion.js');
  const now = 90_000;
  assert.equal(agentDeadline([{ status: 'open', agentAt: 50_000 }, { status: 'closed', agentAt: now }], now), 110_000);
  assert.equal(agentDeadline([{ status: 'open', agentAt: 30_000 }], now), 0);
  assert.equal(agentDeadline([{ status: 'open', agentAt: now + 5001 }], now), 0);
});

test('terminal tab badges observe split panes, retain focus and expire without polling', async (t) => {
  const f = environment(t);
  const { terminalTabStrip } = await renderer.load('pages/terminal-tabs.js');
  const root = f.element('div');
  f.doc.body.append(root);
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const focused = { target: 'local', status: 'open' };
  const secondary = { target: 'local', status: 'open' };
  const tab = { id: 'tab', focus: focused, root: { a: { pane: focused }, b: { pane: secondary } } };
  const sessions = new Map([[focused, { status: 'open' }], [secondary, { status: 'open', agentAt: now }]]);
  const strip = terminalTabStrip(root, [tab], {
    hostOf: () => ({ name: '测试主机' }),
    sessionOf: (pane) => sessions.get(pane),
    refresh: () => strip.render(tab, false),
  });
  strip.render(tab, false);
  const row = root.children[0].children[0];
  const badge = row.querySelector('.mcp-motion-badge');
  assert.equal(badge.matches('.hidden'), false);
  const close = row.children.at(-1);
  close.focus();
  strip.render(tab, false);
  assert.equal(root.children[0].children[0], row);
  assert.equal(f.doc.activeElement, close);
  assert.equal(f.timers.size, 1);
  now += 60_000;
  f.advance(60_000);
  assert.ok(badge.matches('.hidden'));
  assert.equal(f.timers.size, 0);
  strip.dispose();
});

test('chart cursor finds the nearest valid sample and coalesces delegated pointer work', async (t) => {
  const { monitorChart, nearestSample } = await renderer.load('pages/monitor-chart.js');
  const f = environment(t);
  const p = { x: 10, y: 40, index: 0, value: 5 };
  const q = { x: 24, y: 20, index: 1, value: 10 };
  const r = { x: 24, y: 50, index: 1, value: 12 };
  assert.equal(nearestSample([[p, q], [null, r]], 23, 48), r);
  assert.equal(nearestSample([[null]], 12, 12), null);
  const save = Object.fromEntries(['Path2D', 'getComputedStyle'].map((name) => [name, globalThis[name]]));
  globalThis.Path2D = class { moveTo() {} lineTo() {} closePath() {} };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => 'gray' });
  t.after(() => {
    for (const [name, value] of Object.entries(save)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
  let paints = 0;
  const g = {
    measureText: () => ({ width: 20 }),
    createLinearGradient: () => ({ addColorStop() {} }),
    clearRect: () => paints++,
    setTransform() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {}, fill() {}, arc() {}, setLineDash() {},
  };
  const chart = monitorChart('负载', () => [[12, 34, 56]], () => [1, 2, 3]);
  const area = chart.el.children[0];
  const [canvas, halo] = area.children;
  Object.assign(canvas, { clientWidth: 210, clientHeight: 60, getContext: () => g });
  f.doc.body.append(chart.el);
  area.emit('pointermove', { target: canvas, offsetX: 30, offsetY: 24, pointerType: 'mouse' });
  area.emit('pointermove', { target: canvas, offsetX: 181, offsetY: 14, pointerType: 'mouse' });
  chart.redraw();
  assert.equal(f.frames.size, 1);
  f.paint();
  assert.equal(paints, 1);
  assert.equal(halo.styles.get('--chart-x'), '180px');
  assert.match(canvas.getAttribute('data-hover'), /最新样本 · 56\.0%/);
  area.emit('pointerleave', { target: canvas });
  f.paint();
  assert.ok(halo.matches('.hidden'));
  assert.equal(canvas.getAttribute('data-hover'), null);
});

test('reconnect binds a real wait duration, cancels it on retry, and hides after verified recovery', async (t) => {
  const { reconnectBanner } = await renderer.load('reconnect-banner.js');
  const f = environment(t);
  const banner = reconnectBanner(f.doc);
  f.doc.body.append(banner.el);
  banner.wait('5 秒后重试', 5000);
  const fill = banner.el.querySelector('.reconnect-fill');
  const [animation] = fill.animations;
  assert.equal(animation.options.duration, 5000);
  assert.equal(banner.el.getAttribute('data-reconnect'), 'waiting');
  banner.trying('正在重新连接…');
  assert.equal(animation.cancelled, true);
  assert.ok(banner.el.querySelector('.reconnect-meter').matches('.hidden'));
  banner.restore('连接已恢复');
  assert.equal(banner.el.getAttribute('data-reconnect'), 'restored');
  f.advance(640);
  assert.ok(banner.el.matches('.hidden'));
  assert.equal(f.timers.size, 0);
  banner.offline('远程连接已断开');
  assert.ok(banner.el.querySelector('.reconnect-meter').matches('.hidden'));
});

test('reduced motion keeps static progress and states without playing one-shot effects', async (t) => {
  const f = environment(t, true);
  const { bindHandshake, transientMotion } = await renderer.load('motion.js');
  const { transferProgress } = await renderer.load('pages/files-transfers.js');
  const { reconnectBanner } = await renderer.load('reconnect-banner.js');
  const status = f.element('div');
  const update = bindHandshake(status);
  update('waiting', 'local');
  assert.ok(status.matches('.is-handshaking'));
  update('ready', 'local');
  assert.equal(status.matches('.handshake-success'), false);
  const progress = transferProgress(status);
  progress.update('running');
  progress.update('done');
  assert.equal(status.getAttribute('data-transfer'), 'done');
  assert.equal(status.matches('.transfer-sweep'), false);
  transientMotion(status, 'snippet-injected', 280).play();
  assert.equal(status.matches('.snippet-injected'), false);
  const banner = reconnectBanner(f.doc);
  banner.wait('1 秒后重试', 1000);
  assert.equal(banner.el.querySelector('.reconnect-fill').animations.length, 0);
  banner.restore('连接已恢复');
  assert.ok(banner.el.matches('.hidden'));
  assert.equal(f.timers.size, 0);

  const stylesheet = readFileSync(join(js, '..', 'styles', 'motion.css'), 'utf8');
  const recent = stylesheet.slice(stylesheet.indexOf('/* SSH status and diagnostic route */'));
  for (const block of recent.split(/(?=^@media |^@keyframes )/m)) {
    if (/^@media \(prefers-reduced-motion: no-preference\)/.test(block)) continue;
    assert.doesNotMatch(block, /\banimation:(?!\s*none\b)/);
  }
});

test('approval clock keeps unlock replay static even when the renderer becomes visible first', async (t) => {
  const f = environment(t);
  const { approvalClock } = await renderer.load('mcp-motion.js');
  const replies = [];
  const clock = approvalClock(f.doc, () => new Promise((resolve) => replies.push(resolve)));
  const old = { id: 'cached', target: 'remote' };
  const live = { id: 'fresh', target: 'remote' };
  const initial = clock.refresh();
  assert.equal(clock.timed(live), false);
  replies.shift()([]);
  await initial;
  assert.equal(clock.timed(live), true);

  f.doc.visibilityState = 'hidden';
  f.doc.emit('visibilitychange');
  assert.equal(clock.timed(old), false);
  f.doc.visibilityState = 'visible';
  f.doc.emit('visibilitychange');
  assert.equal(clock.timed(old), false);
  replies.shift()([old]);
  await Promise.resolve();
  assert.equal(clock.timed(old), false);
  assert.equal(clock.timed(live), true);
  assert.equal(clock.timed({ id: old.id, target: 'local' }), true);
  const another = clock.refresh();
  clock.cancel(old);
  replies.shift()([old]);
  assert.deepEqual(await another, []);
  assert.equal(clock.timed(old), true);
  clock.dispose();
  assert.equal(f.doc.listeners.get('visibilitychange').size, 0);
  assert.equal(clock.timed(live), false);
});

test('MCP badges ignore API authentication failures while showing authenticated tool activity', async () => {
  const { isAgentActivity } = await renderer.load('mcp-motion.js');
  assert.equal(isAgentActivity({ tool: '（认证失败）', ok: false }), false);
  assert.equal(isAgentActivity({ cleared: true }), false);
  assert.equal(isAgentActivity({ tool: 'get_status', ok: true }), true);
  assert.equal(isAgentActivity({ tool: 'read_terminal', ok: false }), true);
});
