'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const os = require('node:os');
const { join, posix } = require('node:path');
const { test } = require('node:test');
const { batchRows } = require('../src/shared/host-batch');
const { ConfigStore } = require('../src/shared/configstore');
const { environment } = require('./ui-motion-fixture');
const { mkTmp } = require('./tmp');

const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const dialogs = (doc) => doc.body.querySelectorAll('.modal');
const buttons = (el, label) => el.querySelectorAll('button').filter((node) => node.textContent === label);
const button = (el, label) => buttons(el, label)[0];
const field = (el, label, tag = 'input') => el.querySelectorAll(tag).find((node) => node.getAttribute('aria-label') === label);
const clickAway = (el) => el.parentElement.emit('mousedown');

let fixtureId = 0;
function rendererModules() {
  const urls = new Map();
  const nonce = ++fixtureId;
  function url(file) {
    if (!urls.has(file)) {
      const source = file === 'pages/terminal.js'
        ? 'export const activeTerminal = () => null; export const sendText = () => false;'
        : readFileSync(join(__dirname, '../src/renderer/js', file), 'utf8')
          .replace(/from '(\.[^']+)'/g, (_, spec) => 'from ' + JSON.stringify(url(posix.normalize(posix.join(posix.dirname(file), spec)))));
      urls.set(file, 'data:text/javascript;base64,' + Buffer.from('// host fixture ' + nonce + '\n' + source).toString('base64'));
    }
    return urls.get(file);
  }
  return (file) => import(url(file));
}

function inert(node) {
  for (let parent = node; parent; parent = parent.parentElement) if (parent.inert) return true;
  return false;
}

async function fixture(t, invoke = async () => undefined) {
  const f = environment(t);
  const { doc } = f;
  const create = doc.createElement;
  const previousHTMLElement = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
  globalThis.HTMLElement = doc.body.constructor;
  t.after(() => {
    if (previousHTMLElement) Object.defineProperty(globalThis, 'HTMLElement', previousHTMLElement);
    else delete globalThis.HTMLElement;
  });
  doc.activeElement = doc.body;
  doc.createElement = (tag) => {
    const el = create(tag);
    const emit = el.emit.bind(el);
    const remove = el.remove.bind(el);
    el.emit = (...args) => el.disabled || inert(el) ? undefined : emit(...args);
    el.remove = () => {
      if (el.contains(doc.activeElement)) doc.activeElement = doc.body;
      remove();
    };
    el.focus = () => { if (!el.disabled && !inert(el)) doc.activeElement = el; };
    el.prepend = (...nodes) => nodes.reverse().forEach((node) => el.insertBefore(node, el.children[0]));
    el.getClientRects = () => [el.rect];
    Object.defineProperties(el, {
      id: { get: () => el.getAttribute('id'), set: (value) => { el.setAttribute('id', value); } },
      firstChild: { get: () => el.children[0] },
      lastChild: { get: () => el.children.at(-1) },
      firstElementChild: { get: () => el.children.find((node) => node.nodeType === 1) },
      tagName: { get: () => tag.toUpperCase() },
    });
    let value;
    if (['input', 'textarea', 'select', 'option'].includes(tag)) Object.defineProperty(el, 'value', {
      get: () => value ?? el.children.find((option) => option.selected)?.value ?? el.children[0]?.value ?? '',
      set: (next) => { value = String(next); },
    });
    return el;
  };
  const app = create('div');
  const toasts = create('div');
  doc.body.append(app, toasts);
  f.identify('app', app);
  f.identify('toasts', toasts);
  f.view.deck = { invoke, core: async () => true };
  const load = rendererModules();
  const [{ S, notify }, ui] = await Promise.all([load('store.js'), load('ui.js')]);
  S.cfg = S.local.cfg = { hosts: [
    { id: 'jump', name: '跳板机', host: 'jump.fixture.invalid', group: '实验室' },
    { id: 'spare', name: '备用机', host: 'spare.fixture.invalid', group: '实验室' },
  ] };
  const key = (target, fields = {}) => doc.emit('keydown', { key: 'Enter', target, stopImmediatePropagation() {}, ...fields });
  return { doc, app, toasts, load, S, notify, ui, key };
}

test('structured batch parser normalizes data, defaults blank fields, and retains legacy parsing', () => {
  const locals = os.userInfo().username;
  const hosts = [{ id: 'jump', host: 'Existing.Invalid.', port: 22 }];
  const input = [
    { name: ' 说明 = 构建机 ', host: ' [2001:db8::5] ', username: '', port: ' ' },
    { host: '', port: '22' },
    { host: 'existing.invalid' },
    { host: 'example.invalid', port: 0 },
    { host: 'example.invalid', port: '1e2' },
    { host: 'example.invalid', port: '2.5' },
    { host: 'user@example.invalid' },
    { host: 'example.invalid', username: 'invalid user' },
    { username: 'alice' },
    { host: '主机.invalid', username: 'alice', port: '65535' },
    null,
  ];
  const defaults = { group: '实验室', auth: 'password', keyPath: 'ignored', jumpHostId: 'jump' };
  const rows = batchRows(hosts, input, defaults);
  assert.deepEqual(rows.map(({ line }) => line), [1, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.deepEqual(rows.map((row) => !!row.error), [false, true, true, true, true, true, true, true, false, true]);
  assert.deepEqual(rows[0].host, {
    name: '说明 = 构建机', host: '2001:db8::5', username: locals, port: 22,
    jumpHostId: 'jump', group: '实验室', auth: 'password', keyPath: undefined,
  });
  assert.equal(rows[8].host.port, 65535);
  assert.equal(batchRows([], '标签=bob@fixture.invalid:8222')[0].host.port, 8222);
  for (const size of [0, 101]) assert.throws(() => batchRows([], Array(size).fill({})), /1–100/);
});

test('modal shares one async lock across Enter and action buttons and preserves explicit cancel', async (t) => {
  const f = await fixture(t);
  const opener = f.ui.btn('打开');
  f.app.append(opener);
  opener.focus();
  const source = f.ui.input();
  let blocked = true;
  let submits = 0;
  let other = 0;
  const gate = deferred();
  const dialog = f.ui.modal({ title: '编辑', body: source, dismissable: false, actions: [
    { label: '保存并测试', left: true, onClick: () => { other++; } },
    { label: '取消' },
    { label: '保存', kind: 'primary', disabled: () => blocked, onClick: async () => { submits++; return gate.promise; } },
  ] });
  assert.equal(dialog.primaryBtn.disabled, true);
  f.key(source);
  assert.equal(submits, 0);
  blocked = dialog.primaryBtn.disabled = false;
  f.key(source, { isComposing: true });
  f.key(source, { repeat: true });
  assert.equal(submits, 0);
  f.key(source);
  assert.equal(dialog.primaryBtn.disabled, true);
  f.key(source);
  dialog.primaryBtn.emit('click');
  button(dialog.el, '保存并测试').emit('click');
  clickAway(dialog.el);
  f.key(source, { key: 'Escape' });
  assert.equal(submits, 1);
  assert.equal(other, 0);
  assert.deepEqual(dialogs(f.doc), [dialog.el]);
  blocked = true;
  gate.resolve(false);
  await tick();
  assert.equal(dialog.primaryBtn.disabled, true);
  assert.deepEqual(dialogs(f.doc), [dialog.el]);
  button(dialog.el, '取消').emit('click');
  assert.equal(f.doc.activeElement, opener);

  const pending = deferred();
  const second = f.ui.modal({ title: '校验', body: f.ui.input(), actions: [
    { label: '取消' }, { label: '保存', kind: 'primary', onClick: () => pending.promise },
  ] });
  second.primaryBtn.emit('click');
  button(second.el, '取消').emit('click');
  pending.resolve(true);
  await tick();
  assert.deepEqual(dialogs(f.doc), []);
});

test('batch preview keeps original DOM and defaults, retries failed saves, and applies only approved input once', async (t) => {
  const store = new ConfigStore(mkTmp('v061-structured-hosts'));
  store.upsertHost({ id: 'jump', host: 'jump.fixture.invalid' });
  const calls = [];
  const probe = deferred();
  const picker = deferred();
  const failedWrite = deferred();
  let reads = 0;
  let writes = 0;
  const f = await fixture(t, async (op, ...args) => {
    if (op === 'dlg:openFiles') return picker.promise;
    assert.equal(op, 'cfg:batchHosts');
    calls.push(structuredClone(args));
    if (!args[2] && reads++ === 0) await probe.promise;
    if (args[2] && writes++ === 0) await failedWrite.promise;
    return store.batchHosts(...args);
  });
  const { batchAddHosts } = await f.load('pages/host-batch.js');
  const opener = f.ui.btn('批量添加');
  f.app.append(opener);
  opener.focus();
  batchAddHosts();
  const [form] = dialogs(f.doc);
  const rows = () => form.querySelectorAll('fieldset');
  const [one, two] = rows();
  assert.equal(form.querySelector('textarea'), null);
  assert.deepEqual(form.querySelector('datalist').children.map(({ value }) => value), ['实验室']);
  const label = '主机地址（IP / 域名）';
  const host = field(one, label);
  const port = field(one, '端口');
  const group = form.querySelectorAll('input').find((el) => el.getAttribute('list'));
  const auth = field(form, '认证方式', 'select');
  const jump = field(form, '跳板机', 'select');
  const keyInput = field(form, '私钥文件');
  const previewButton = button(form, '预览');
  assert.equal(port.getAttribute('type'), 'number');
  assert.equal(port.value, '22');
  assert.equal(jump.value, '');
  assert.equal(auth.value, 'auto');
  auth.value = 'password';
  auth.emit('change');
  assert.equal(keyInput.parentElement.parentElement.matches('.hidden'), true);
  auth.value = 'key';
  auth.emit('change');
  assert.equal(keyInput.parentElement.parentElement.matches('.hidden'), false);
  button(form, '选择…').emit('click');
  assert.equal(previewButton.disabled, true);
  f.key(host);
  assert.deepEqual(calls, []);
  picker.resolve(['/fixture/identity']);
  await tick();
  assert.equal(keyInput.value, '/fixture/identity');

  field(one, '名称（可选）').value = ' 构建 = A ';
  host.value = '[::1]';
  port.value = '';
  field(two, label).value = 'malformed/path';
  group.value = '实验室';
  jump.value = 'jump';
  clickAway(form);
  assert.deepEqual(dialogs(f.doc), [form]);
  f.key(host);
  previewButton.emit('click');
  assert.equal(calls.length, 1);
  assert.equal(inert(host), true);
  probe.resolve();
  await tick();
  const [, preview] = dialogs(f.doc);
  assert.equal(inert(host), true);
  assert.match(preview.textContent, /可添加 1 台，跳过 1 行/);
  assert.match(preview.textContent, /构建 = A · .+@\[::1\]:22/);
  button(preview, '返回修改').emit('click');
  assert.deepEqual(dialogs(f.doc), [form]);
  assert.equal(f.doc.activeElement, previewButton);
  assert.equal(rows()[0], one);
  assert.equal(rows()[1], two);
  assert.equal(inert(host), false);
  assert.equal(host.value, '[::1]');
  assert.equal(port.value, '');
  assert.equal(group.value, '实验室');
  assert.equal(keyInput.value, '/fixture/identity');
  assert.equal(jump.value, 'jump');
  assert.equal(field(two, label).value, 'malformed/path');

  previewButton.emit('click');
  await tick();
  const next = dialogs(f.doc).at(-1);
  const confirm = button(next, '确认添加');
  confirm.emit('click');
  confirm.emit('click');
  button(next, '返回修改').emit('click');
  assert.equal(writes, 1);
  assert.deepEqual(dialogs(f.doc), [form, next]);
  assert.deepEqual(calls[2], [[calls[1][0][0]], calls[1][1], true]);
  failedWrite.reject(new Error('fixture save failure'));
  await tick();
  assert.match(f.toasts.textContent, /fixture save failure/);
  assert.deepEqual(dialogs(f.doc), [form, next]);
  confirm.emit('click');
  await tick();
  assert.equal(writes, 2);
  assert.deepEqual(dialogs(f.doc), []);
  assert.equal(f.doc.activeElement, opener);
  const saved = new ConfigStore(store.dir).data.hosts.at(-1);
  assert.equal(saved.host, '::1');
  assert.equal(saved.port, 22);
  assert.equal(saved.name, '构建 = A');
  assert.equal(saved.keyPath, '/fixture/identity');
  assert.equal(saved.jumpHostId, 'jump');
});

test('batch row controls enforce 1–100 rows and late preview responses cannot reopen a canceled form', async (t) => {
  const probe = deferred();
  const f = await fixture(t, async () => probe.promise);
  const { batchAddHosts } = await f.load('pages/host-batch.js');
  batchAddHosts();
  const [form] = dialogs(f.doc);
  const rows = () => form.querySelectorAll('fieldset');
  const add = button(form, '添加主机');
  button(rows()[1], '移除主机').emit('click');
  assert.equal(rows().length, 1);
  assert.equal(button(rows()[0], '移除主机').disabled, true);
  for (let i = 0; i < 100; i++) add.emit('click');
  assert.equal(rows().length, 100);
  assert.equal(add.disabled, true);
  const address = field(rows()[0], '主机地址（IP / 域名）');
  address.value = 'fixture.invalid';
  f.key(address);
  button(form, '取消').emit('click');
  probe.resolve({ rows: batchRows([], [{ host: 'fixture.invalid' }]), added: 0 });
  await tick();
  assert.deepEqual(dialogs(f.doc), []);
});

test('older remote peers retain host duplication support and get an upgrade prompt for structured batch entry', async (t) => {
  const f = await fixture(t);
  f.S.target = 'old';
  f.S.remotes.old = { link: { info: { features: ['cfg.batchHosts'] } } };
  const { batchAddHosts, hasHostBatch } = await f.load('pages/host-batch.js');
  assert.equal(hasHostBatch(), true);
  batchAddHosts();
  assert.deepEqual(dialogs(f.doc), []);
  assert.match(f.toasts.textContent, /更新远程机器/);
});

test('the remote key chooser lists key metadata on the chosen target and keeps the batch draft', async (t) => {
  const f = await fixture(t, async (op) => assert.fail('Unexpected local invocation: ' + op));
  const { batchAddHosts } = await f.load('pages/host-batch.js');
  f.S.local.cfg.remotes = [{ id: 'remote-fixture', name: '实验机' }];
  f.S.remotes['remote-fixture'] = {
    cfg: { hosts: f.S.cfg.hosts, machine: { user: 'fixture' } },
    link: { info: { features: ['cfg.batchHosts.structured'] } },
  };
  f.S.target = 'remote-fixture';
  const requests = [deferred(), deferred(), deferred(), deferred()];
  let listed = 0;
  f.S.cfg = f.S.remotes['remote-fixture'].cfg;
  const deck = globalThis.window.deck;
  deck.core = async (method, params) => {
    assert.equal(method, 'remote.call');
    assert.deepEqual(params, { id: 'remote-fixture', method: 'keys.list', params: {} });
    return requests[listed++].promise;
  };
  batchAddHosts();
  const [form] = dialogs(f.doc);
  const browse = button(form, '选择…');
  const keyPath = field(form, '私钥文件');
  const address = field(form, '主机地址（IP / 域名）');
  address.value = 'build.fixture.invalid';
  keyPath.value = '/custom/identity';
  const fixtureKeys = { keys: [{ name: 'build-identity', path: '/fixture/keyfiles/build-identity' }] };

  browse.emit('click');
  const [, loading] = dialogs(f.doc);
  assert.match(loading.textContent, /选择私钥文件（实验机）.*正在读取/);
  button(loading, '取消').emit('click');
  assert.equal(f.doc.activeElement, browse);
  button(form, '取消').emit('click');
  requests[0].resolve(fixtureKeys);
  await tick();
  assert.deepEqual(dialogs(f.doc), []);

  batchAddHosts();
  const [draft] = dialogs(f.doc);
  const draftBrowse = button(draft, '选择…');
  const draftKey = field(draft, '私钥文件');
  const draftAddress = field(draft, '主机地址（IP / 域名）');
  draftKey.value = '/custom/identity';
  draftAddress.value = 'build.fixture.invalid';
  draftBrowse.emit('click');
  requests[1].resolve({ keys: [] });
  await tick();
  const [, empty] = dialogs(f.doc);
  assert.match(empty.textContent, /手动输入私钥路径/);
  button(empty, '取消').emit('click');
  assert.equal(draftKey.value, '/custom/identity');

  draftBrowse.emit('click');
  requests[2].reject(new Error('fixture keys unavailable'));
  await tick();
  const [, failed] = dialogs(f.doc);
  assert.match(failed.textContent, /读取私钥文件列表失败.*fixture keys unavailable/);
  button(failed, '取消').emit('click');
  assert.equal(draftKey.value, '/custom/identity');
  draftBrowse.emit('click');
  requests[3].resolve(fixtureKeys);
  await tick();
  const [, picker] = dialogs(f.doc);
  assert.match(picker.textContent, /build-identity.*\/fixture\/keyfiles\/build-identity/);
  field(picker, '选择 build-identity', 'button').emit('click');
  assert.deepEqual(dialogs(f.doc), [draft]);
  assert.equal(f.doc.activeElement, draftBrowse);
  assert.equal(draftKey.value, '/fixture/keyfiles/build-identity');
  assert.equal(draftAddress.value, 'build.fixture.invalid');
});

test('batch and single host forms ignore malformed historical group values', async (t) => {
  const f = await fixture(t);
  const malformed = { trim: () => assert.fail('Malformed group was trimmed'), toString: () => assert.fail('Malformed group was coerced') };
  const numericHost = { id: 'legacy-number', host: 'legacy-number.fixture.invalid', group: 77 };
  const objectHost = { id: 'legacy-object', host: 'legacy-object.fixture.invalid', group: malformed };
  f.S.cfg.hosts.push(numericHost, objectHost,
    { id: 'spaced', host: 'spaced.fixture.invalid', group: ' 实验室 ' },
    { id: 'blank', host: 'blank.fixture.invalid', group: '  ' });
  const { batchAddHosts } = await f.load('pages/host-batch.js');
  const { editHost } = await f.load('pages/host-form.js');
  for (const open of [batchAddHosts, () => editHost(numericHost), () => editHost(objectHost)]) {
    open();
    const [form] = dialogs(f.doc);
    assert.deepEqual(form.querySelector('datalist').children.map(({ value }) => value), ['实验室']);
    assert.equal(form.querySelectorAll('input').find((el) => el.getAttribute('list')).value, '');
    button(form, '取消').emit('click');
  }
});

test('host form catches numeric and switch-user errors with clear focus, and protects entered data from click-away', async (t) => {
  const calls = [];
  const f = await fixture(t, async (...args) => { calls.push(args); return args[1]; });
  const { editHost } = await f.load('pages/host-form.js');
  editHost();
  const [form] = dialogs(f.doc);
  const save = button(form, '保存');
  const address = field(form, '地址');
  const port = field(form, '端口');
  const heartbeat = field(form, '心跳间隔（秒）');
  assert.deepEqual(form.querySelector('datalist').children.map(({ value }) => value), ['实验室']);
  assert.equal(port.value, '22');
  assert.equal(heartbeat.value, '20');
  address.value = 'build.fixture.invalid';
  clickAway(form);
  f.key(address, { key: 'Escape' });
  assert.deepEqual(dialogs(f.doc), [form]);
  for (const invalid of ['', '0', '65536', '22.5', '1e2']) {
    port.value = invalid;
    save.emit('click');
    await tick();
    assert.equal(port.getAttribute('aria-invalid'), 'true');
    assert.equal(f.doc.activeElement, port);
  }
  port.value = '2222';
  heartbeat.value = 'NaN';
  save.emit('click');
  await tick();
  assert.equal(port.getAttribute('aria-invalid'), null);
  assert.equal(heartbeat.getAttribute('aria-invalid'), 'true');
  assert.equal(f.doc.activeElement, heartbeat);
  heartbeat.value = '0';
  button(form, '切换用户').emit('click');
  button(form, '添加用户').emit('click');
  const switchUser = form.querySelectorAll('input').find((el) => el.getAttribute('placeholder') === '用户名，如 root');
  const password = form.querySelectorAll('input').find((el) => el.getAttribute('placeholder') === '密码');
  password.value = 'fixture-only';
  password.emit('input');
  save.emit('click');
  await tick();
  assert.equal(switchUser.getAttribute('aria-invalid'), 'true');
  assert.equal(f.doc.activeElement, switchUser);
  assert.match(f.toasts.textContent, /密码对应的切换用户名/);
  assert.deepEqual(calls, []);
  switchUser.value = 'fixture-user';
  switchUser.emit('input');
  save.emit('click');
  await tick();
  assert.equal(calls.length, 1);
  const [[op, payload, secrets]] = calls;
  assert.equal(op, 'cfg:saveHost');
  assert.equal(payload.port, 2222);
  assert.equal(payload.keepalive, 0);
  assert.equal(secrets.su['fixture-user'], 'fixture-only');
  assert.deepEqual(dialogs(f.doc), []);
});

test('notebook searches with the original input and caret through composition and data refresh', async (t) => {
  const notes = [
    { id: 'a', kind: 'note', title: '中文', text: '备忘' },
    { id: 'b', kind: 'note', title: 'English', text: 'check' },
  ];
  const f = await fixture(t, async (op) => { assert.equal(op, 'nb:list'); return notes; });
  const { default: notebook } = await f.load('pages/notebook.js');
  f.S.page = 'notebook';
  notebook.mount(f.app);
  notebook.show();
  await tick();
  const search = field(f.app, '搜索笔记本');
  search.focus();
  assert.equal(f.app.querySelectorAll('.nb-item').length, 2);
  search.emit('compositionstart');
  search.value = 'zh';
  search.selectionStart = 1;
  search.selectionEnd = 2;
  search.emit('input', { isComposing: true });
  assert.equal(f.app.querySelectorAll('.nb-item').length, 2);
  f.notify('cfg');
  assert.equal(field(f.app, '搜索笔记本'), search);
  assert.equal(f.doc.activeElement, search);
  search.value = '中文';
  search.emit('compositionend');
  const [item] = f.app.querySelectorAll('.nb-item');
  assert.match(item.textContent, /中文/);
  search.emit('input');
  assert.deepEqual(f.app.querySelectorAll('.nb-item'), [item]);
  assert.deepEqual([search.selectionStart, search.selectionEnd], [1, 2]);
  assert.equal(f.doc.activeElement, search);
  search.value = 'English';
  search.emit('input');
  assert.equal(field(f.app, '搜索笔记本'), search);
  assert.match(f.app.querySelector('.nb-item').textContent, /English/);
  button(f.app.querySelector('.page-head'), '新建').emit('click');
  const [edit] = dialogs(f.doc);
  clickAway(edit);
  assert.deepEqual(dialogs(f.doc), [edit]);
});
