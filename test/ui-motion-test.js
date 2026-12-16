'use strict';
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const source = (file) => readFileSync(join(__dirname, '..', 'src', 'renderer', 'js', file), 'utf8');
const moduleUrl = (js) => 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
const motionUrl = moduleUrl(source('motion.js'));
const motion = import(motionUrl);
const load = (file) => import(moduleUrl(source(file).replace("'./motion.js'", JSON.stringify(motionUrl))
  .replace("'./icons-extra.js'", JSON.stringify(moduleUrl(source('icons-extra.js'))))));
const nextTurn = () => new Promise(setImmediate);

const { environment } = require('./ui-motion-fixture');

test('sliding pills batch selection and resize, keep the same buttons, and fall back with no layout', async (t) => {
  const { bindSlidingPills, pillGeometry } = await motion;
  const f = environment(t);
  const control = f.element('div', 'seg');
  const a = f.element('button', 'on');
  const b = f.element('button');
  const section = f.element('section');
  const stream = f.element('section');
  control.append(a, b);
  section.append(control);
  f.doc.body.append(section, stream);
  Object.assign(a, { offsetParent: control, offsetWidth: 48, offsetHeight: 26, offsetLeft: 4, offsetTop: 3 });
  Object.assign(b, { offsetParent: control, offsetWidth: 72, offsetHeight: 26, offsetLeft: 54, offsetTop: 3 });
  assert.deepEqual(pillGeometry(control, a), { x: 4, y: 3, width: 48, height: 26 });
  assert.equal(pillGeometry(control, null), null);
  const stop = bindSlidingPills(f.doc.body, [section]);
  f.paint();
  const streamUpdate = f.element('div', 'seg');
  stream.append(streamUpdate);
  f.mutate('childList', stream, { addedNodes: [streamUpdate] });
  assert.equal(f.frames.size, 0);
  assert.ok(control.matches('.motion-pill-ready'));
  assert.equal(control.styles.get('--pill-width'), '48px');

  b.focus();
  a.classList.remove('on');
  b.classList.add('on');
  f.mutate('attributes', a);
  f.mutate('attributes', b);
  f.resize(control, b);
  assert.equal(f.frames.size, 1);
  f.paint();
  assert.equal(control.styles.get('--pill-x'), '54px');
  assert.equal(control.styles.get('--pill-width'), '72px');
  assert.deepEqual(control.children, [a, b]);
  assert.equal(f.doc.activeElement, b);

  b.offsetWidth = 0;
  f.resize(control, b);
  f.paint();
  assert.equal(pillGeometry(control, b), null);
  assert.equal(control.matches('.motion-pill-ready'), false);
  assert.ok(b.matches('.on'));
  b.offsetWidth = 72;
  f.view.emit('resize');
  f.paint();
  assert.ok(control.matches('.motion-pill-ready'));

  control.remove();
  f.mutate('childList', section, { removedNodes: [control] });
  assert.equal(f.observers[0].targets.size, 0);
  assert.equal(control.matches('.motion-pill-ready'), false);
  section.append(control);
  f.mutate('childList', section, { addedNodes: [control] });
  assert.equal(f.frames.size, 1);
  stop();
  assert.equal(f.frames.size, 0);
  assert.equal(f.observers[0].targets.size, 0);
});

test('spotlight uses the last pointer position per frame and cleans up after leave and disposal', async (t) => {
  const { bindSpotlight } = await motion;
  const f = environment(t);
  const first = f.element('div', 'card');
  const child = f.element('span');
  const second = f.element('div', 'card');
  first.append(child);
  f.doc.body.append(first, second);
  const root = f.doc.body;
  const stop = bindSpotlight(root, '.card');
  root.emit('pointermove', { target: child, clientX: 20, clientY: 40 });
  root.emit('pointermove', { target: child, clientX: 35, clientY: 65 });
  assert.equal(f.frames.size, 1);
  assert.equal(first.rectReads, 0);
  f.paint();
  assert.equal(first.rectReads, 1);
  assert.equal(first.styles.get('--mx'), '25px');
  assert.equal(first.styles.get('--my'), '45px');

  root.emit('pointerleave', { target: child });
  assert.equal(f.frames.size, 0);
  root.emit('pointerleave', { target: first });
  root.emit('pointermove', { target: second, clientX: 35, clientY: 65 });
  f.paint();
  assert.equal(first.matches('.motion-spotlight'), false);
  assert.equal(second.matches('.motion-spotlight'), true);
  root.emit('pointerleave', { target: root });
  f.paint();
  assert.equal(second.matches('.motion-spotlight'), false);
  assert.equal(second.styles.get('--mx'), '25px'); // The fade retains its last position.
  f.advance(160);
  assert.equal(second.styles.has('--mx'), false);
  assert.equal(first.styles.has('--my'), false);

  root.emit('pointermove', { target: second, clientX: 40, clientY: 70 });
  stop();
  assert.equal(f.frames.size, 0);
  assert.equal(root.listeners.get('pointerleave').size, 0);
  root.emit('pointermove', { target: first, clientX: 120, clientY: 60 });
  assert.equal(f.frames.size, 0);
});

test('list entrance delays only the first six visible cards and ordinary updates do not replay it', async (t) => {
  const { staggerCards, staggerList } = await motion;
  const f = environment(t);
  const list = f.element('div');
  f.doc.body.append(list);
  staggerList(list);
  const cards = Array.from({ length: 8 }, () => f.element('div', 'card'));
  list.append(f.element('button'), f.element('div', 'card', 'hidden'), ...cards);
  staggerList(list);
  assert.deepEqual(cards.map((card) => card.styles.get('--enter-delay')), ['0ms', '20ms', '40ms', '60ms', '80ms', '100ms', undefined, undefined]);
  cards[0].emit('animationcancel', { animationName: 'motion-card-enter' });
  cards.slice(1, 6).forEach((card) => card.emit('animationend', { animationName: 'motion-card-enter' }));
  assert.ok(cards.every((card) => !card.matches('.motion-stagger') && !card.styles.has('--enter-delay')));
  staggerList(list);
  assert.ok(cards.every((card) => !card.matches('.motion-stagger')));
  staggerCards(cards.slice(6));
  assert.equal(cards[6].styles.get('--enter-delay'), '0ms');
  assert.equal(cards[7].styles.get('--enter-delay'), '20ms');
});

test('error feedback restarts the current shake and cancels the previous cleanup', async (t) => {
  const { shakeElement } = await motion;
  const f = environment(t);
  const input = f.element('input');
  const animation = { animationName: 'motion-error-shake', currentTime: 240 };
  input.animations.push(animation);
  shakeElement(input);
  assert.ok(input.matches('.motion-shake'));
  f.advance(300);
  shakeElement(input);
  assert.equal(animation.currentTime, 0);
  assert.equal(f.timers.size, 1);
  f.advance(200);
  assert.ok(input.matches('.motion-shake'));
  f.advance(260);
  assert.equal(input.matches('.motion-shake'), false);
});

test('the copy check follows a successful write and repeated copies reset bubble cleanup', async (t) => {
  const { copyText } = await load('ui.js');
  const { flashCopied } = await motion;
  const f = environment(t);
  const button = f.element('button');
  const original = f.element('svg', 'i');
  const status = f.element('div');
  f.identify('copy-status', status);
  button.append(original);
  f.doc.body.append(button);
  button.focus();
  let written;
  f.view.deck = { invoke: (channel) => {
    assert.equal(channel, 'clip:write');
    return new Promise((resolve) => { written = resolve; });
  } };
  const copied = copyText('fixture', button);
  assert.equal(button.children[0], original);
  written();
  await copied;
  const [check, bubble] = button.children;
  assert.ok(check.matches('.motion-copy-check'));
  assert.equal(check.children[0].getAttribute('pathLength'), '1');
  assert.equal(status.textContent, '已复制');
  assert.equal(bubble.textContent, '已复制');
  assert.equal(f.doc.activeElement, button);

  f.advance(1000);
  assert.equal(flashCopied(button), true);
  f.advance(110);
  assert.equal(bubble.matches('.leaving'), false);
  assert.deepEqual(button.children, [check, bubble]);
  f.advance(990);
  assert.ok(bubble.matches('.leaving'));
  flashCopied(button);
  assert.equal(bubble.matches('.leaving'), false);
  f.advance(1100);
  assert.ok(bubble.matches('.leaving'));
  f.advance(160);
  assert.deepEqual(button.children, [original]);
  assert.equal(button.matches('.copied'), false);
});

test('reduced motion keeps static selection and copy feedback and suppresses pointer and list animation', async (t) => {
  const { bindSpotlight, bindSlidingPills, flashCopied, prefersReducedMotion, staggerList } = await motion;
  const f = environment(t, true);
  const root = f.doc.body;
  const pill = f.element('div', 'seg');
  const active = f.element('button', 'on');
  const card = f.element('div', 'card');
  const copy = f.element('button');
  copy.append(f.element('svg', 'i'));
  pill.append(active);
  root.append(pill, card, copy);
  Object.assign(active, { offsetParent: pill, offsetWidth: 40, offsetHeight: 22 });
  const stopPills = bindSlidingPills(root);
  const stopSpotlight = bindSpotlight(root, '.card');
  assert.equal(prefersReducedMotion(), true);
  root.emit('pointermove', { target: card, clientX: 30, clientY: 40 });
  assert.equal(f.frames.size, 0);
  assert.equal(pill.matches('.motion-pill-ready'), false);
  assert.ok(active.matches('.on'));
  staggerList(root);
  assert.equal(card.matches('.motion-stagger'), false);
  flashCopied(copy);
  assert.equal(copy.children.length, 2);
  f.advance(1100);
  assert.equal(copy.children.length, 1);
  assert.equal(f.timers.size, 0);

  f.media.matches = false;
  f.media.emit('change');
  f.paint();
  assert.ok(pill.matches('.motion-pill-ready'));
  staggerList(root);
  assert.equal(card.matches('.motion-stagger'), false);
  f.media.matches = true;
  f.media.emit('change');
  assert.equal(pill.matches('.motion-pill-ready'), false);
  stopPills();
  stopSpotlight();
});

function lockFixture(f, status, password) {
  const card = f.element('main', 'lock-card');
  const form = f.element('form');
  const passwordInput = f.element('input');
  const message = f.element('p');
  const unlock = f.element('button');
  const touch = f.element('button');
  const quit = f.element('button');
  form.querySelector = () => unlock;
  form.append(passwordInput, message, unlock, touch);
  card.append(form, quit);
  f.doc.body.append(card);
  for (const [id, node] of [['unlock', form], ['lock-password', passwordInput], ['lock-message', message], ['lock-touch', touch], ['lock-quit', quit]]) f.identify(id, node);
  return { card, form, passwordInput, message, unlock, touch, lock: { status, password, touch: async () => ({ locked: false }) } };
}

test('lock screen shakes empty or rejected submissions, respects cooldown, and reveals on an unlocked reply', async (t) => {
  const { mountLockScreen } = await load('lock-screen.js');
  const f = environment(t);
  let attempts = 0;
  let retryAfter = 0;
  let reply;
  const l = lockFixture(f, async () => ({ locked: true, touchAvailable: true, touchId: true, retryAfter }), () => {
    attempts++;
    if (attempts === 1) {
      retryAfter = 2100;
      return Promise.reject(new Error('解锁密码不正确'));
    }
    return new Promise((resolve) => { reply = resolve; });
  });

  mountLockScreen(l.lock, f.doc);
  assert.equal(l.unlock.disabled, true);
  await nextTurn();
  assert.equal(l.unlock.disabled, false);
  assert.equal(l.passwordInput.emit('invalid').defaultPrevented, true);
  assert.equal(attempts, 0);
  assert.equal(l.message.textContent, '请输入解锁密码');
  assert.ok(l.passwordInput.matches('.motion-shake'));
  assert.equal(l.passwordInput.getAttribute('aria-invalid'), 'true');

  l.passwordInput.value = 'fixture';
  l.passwordInput.emit('input');
  l.form.emit('submit');
  assert.equal(l.passwordInput.value, '');
  await nextTurn();
  assert.ok(l.passwordInput.matches('.motion-shake'));
  assert.equal(l.passwordInput.getAttribute('aria-invalid'), 'true');
  assert.equal(f.doc.activeElement, l.passwordInput);
  assert.equal(l.unlock.disabled, true);
  assert.equal(l.card.matches('.lock-revealing'), false);
  assert.match(l.message.textContent, /秒后重试/);
  l.form.emit('submit');
  assert.equal(attempts, 1);
  f.advance(2200);
  assert.equal(l.unlock.disabled, false);

  l.passwordInput.value = 'another fixture';
  l.form.emit('submit');
  assert.equal(l.card.matches('.lock-revealing'), false);
  reply({ locked: true });
  await nextTurn();
  assert.equal(l.card.matches('.lock-revealing'), false);
  assert.equal(l.unlock.disabled, false);

  l.passwordInput.value = 'another fixture';
  l.form.emit('submit');
  reply({ locked: false });
  await nextTurn();
  assert.ok(l.card.matches('.lock-revealing'));
  assert.equal(l.card.inert, true);
  assert.equal(l.unlock.disabled, true);
  l.card.emit('animationend', { target: l.passwordInput, animationName: 'lock-reveal' });
  assert.equal(l.card.matches('.hidden'), false);
  l.card.emit('animationend', { animationName: 'lock-reveal' });
  assert.ok(l.card.matches('.hidden'));
});

test('reduced motion unlock skips the animation and keeps the authenticated screen inert', async (t) => {
  const { mountLockScreen } = await load('lock-screen.js');
  const f = environment(t, true);
  const l = lockFixture(f, async () => ({ locked: true, touchId: true, touchAvailable: true, retryAfter: 0 }));
  mountLockScreen(l.lock, f.doc);
  await nextTurn();
  l.touch.emit('click');
  await nextTurn();
  assert.equal(l.card.matches('.lock-revealing'), false);
  assert.ok(l.card.matches('.hidden'));
  assert.equal(l.card.inert, true);
});

test('lock screen honors the lite flag and a new push takes precedence over pending status', async (t) => {
  const { mountLockScreen } = await load('lock-screen.js');
  const f = environment(t);
  const pending = Promise.withResolvers();
  const { lock } = lockFixture(f, () => pending.promise, () => {});
  let push;
  lock.onLite = (apply) => { push = apply; };
  mountLockScreen(lock, f.doc);
  push(true);
  pending.resolve({ locked: true, lite: false });
  await nextTurn();
  assert.ok(f.doc.documentElement.matches('.ui-lite'));
  push(false);
  assert.equal(f.doc.documentElement.matches('.ui-lite'), false);
});
