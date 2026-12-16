'use strict';
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

class ElementStub {
  childNodes = [];
  parentNode = null;
  insertions = 0;
  writes = 0;
  className = '';
  disabled = false;
  checked = false;
  attrs = new Map();
  style = {};
  classes = new Set();
  classList = {
    contains: (name) => this.classes.has(name),
    toggle: (name, on) => { this.writes++; if (on) this.classes.add(name); else this.classes.delete(name); },
  };
  events = new Map();
  get firstChild() { return this.childNodes[0] ?? null; }
  get nextSibling() { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
  get textContent() { return this.text ?? ''; }
  set textContent(value) { this.writes++; this.text = value; }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  setAttribute(name, value) { this.writes++; this.attrs.set(name, value); }
  removeAttribute(name) { this.writes++; this.attrs.delete(name); }
  addEventListener(name, listener) { this.events.set(name, listener); }
  click() { this.events.get('click')?.(); }
  querySelector(tag) {
    for (const child of this.childNodes) {
      if (child.tag === tag) return child;
      const match = child.querySelector(tag);
      if (match) return match;
    }
    return null;
  }
  focus() {}
  remove() { this.parentNode?.removeChild(this); }
  append(...nodes) { for (const node of nodes) this.insertBefore(node, null); }
  prepend(...nodes) {
    const first = this.firstChild;
    for (const node of nodes) this.insertBefore(node, first);
  }
  insertBefore(node, anchor) {
    node.parentNode?.removeChild(node);
    const index = anchor ? this.childNodes.indexOf(anchor) : this.childNodes.length;
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    this.insertions++;
  }
  removeChild(node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
  }
}

globalThis.Node = ElementStub;
globalThis.document = {
  createElement: (tag) => Object.assign(new ElementStub(), { tag }),
  createElementNS: () => new ElementStub(),
  createTextNode: (text) => Object.assign(new ElementStub(), { text }),
};
const rendererSource = (file) => readFileSync(join(__dirname, '..', 'src', 'renderer', 'js', file), 'utf8');
const moduleUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const motionUrl = moduleUrl(rendererSource('motion.js'));
const ui = rendererSource('ui.js').replace("'./motion.js'", JSON.stringify(motionUrl))
  .replace("'./icons-extra.js'", JSON.stringify(moduleUrl(rendererSource('icons-extra.js'))));
const helpers = import(moduleUrl(ui));

test('reconcile reuses, updates, reorders and removes nodes with the minimum moves', async () => {
  const { reconcile, setText } = await helpers;
  const parent = new ElementStub();
  const sync = (items) => reconcile(parent, items, {
    key: (item) => item[0],
    create: (item) => Object.assign(new ElementStub(), { textContent: item }),
    update: (node, item) => setText(node, item),
  });
  const first = sync(['a', 'b', 'c', 'd', 'e']);
  parent.insertions = 0;
  sync(['a', 'b', 'c', 'd', 'e']);
  assert.equal(parent.insertions, 0);
  const next = sync(['b updated', 'c', 'd', 'a', 'f']);
  assert.deepEqual(parent.childNodes.map((node) => node.textContent), ['b updated', 'c', 'd', 'a', 'f']);
  assert.equal(parent.insertions, 2);
  assert.equal(next.get('a'), first.get('a'));
  assert.equal(next.get('b'), first.get('b'));
  assert.equal(first.get('e').parentNode, null);
});

test('text, attribute and class setters skip same-value writes', async () => {
  const { setText, setAttr, toggleClass } = await helpers;
  const el = new ElementStub();
  setText(el, 3);
  setText(el, '3');
  setAttr(el, 'aria-pressed', false);
  setAttr(el, 'aria-pressed', 'false');
  toggleClass(el, 'on', true);
  toggleClass(el, 'on', true);
  assert.equal(el.writes, 3);
  setAttr(el, 'aria-pressed', null);
  setAttr(el, 'aria-pressed', undefined);
  assert.equal(el.writes, 4);
  assert.equal(el.getAttribute('aria-pressed'), null);
});

test('toggle button updates aria-pressed and reports each new state', async () => {
  const { toggleBtn } = await helpers;
  const changes = [];
  const button = toggleBtn('换行', false, (on) => changes.push(on));
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  button.click();
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  button.click();
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(changes, [true, false]);
});


test('MCP confirmation rows follow their permission switches without a page redraw', async () => {
  const originalWindow = globalThis.window;
  const { h } = await helpers;
  const settings = {
    enabled: true, requireKey: false, port: 47913, level: 'full', trustMinutes: 10,
    allowTerminal: true, confirmTerminal: false, allowFiles: false, confirmFiles: true,
  };
  const patches = [];
  const answers = [];
  const errors = [];
  let rejectSave = false;
  let pendingChild;
  globalThis.mcpSettingsFixture = { answers, errors };
  globalThis.window = { deck: {
    platform: 'darwin',
    async core(method) { assert.equal(method, 'mcp.activity'); return []; },
    async invoke(method, params) {
      if (method === 'cfg:mcpInfo') return {};
      assert.equal(method, 'cfg:setSettings');
      patches.push(params.mcp);
      if (rejectSave) throw new Error('fixture save failed');
      Object.assign(settings, params.mcp);
      if (params.mcp.confirmTerminal === true) await pendingChild;
      return { mcp: { ...settings } };
    },
  } };
  try {
    const uiStub = moduleUrl(`
      export * from ${JSON.stringify(moduleUrl(ui))};
      export const confirmBox = async () => globalThis.mcpSettingsFixture.answers.shift();
      export const errToast = (err) => { globalThis.mcpSettingsFixture.errors.push(err.message); };
    `);
    const storeUrl = moduleUrl(rendererSource('store.js') + '\n// MCP confirmation fixture');
    const { S } = await import(storeUrl);
    S.local.cfg = { settings: { mcp: settings }, hosts: [], remotes: [] };
    const trustUrl = moduleUrl(`
      import { h } from ${JSON.stringify(uiStub)};
      export const createTrustPanel = () => ({ element: h('div'), refresh() {}, dispose() {} });
    `);
    const source = rendererSource('mcp.js').replace("'./ui.js'", JSON.stringify(uiStub))
      .replace("'./store.js'", JSON.stringify(storeUrl)).replace("'./mcp-trusts.js'", JSON.stringify(trustUrl));
    const { mcpSection } = await import(moduleUrl(source));
    const rows = new Map();
    mcpSection((label, detail, control) => {
      const row = h('div.set-row', h('div.label', h('b', label), h('span', detail)), h('div.ctl', control));
      rows.set(label, row);
      return row;
    });
    const box = (label) => rows.get(label).querySelector('input');
    const change = (label, value) => {
      const input = box(label);
      assert.equal(input.disabled, false, label);
      input.checked = value;
      return input.events.get('change')();
    };
    const expect = (label, allowed, checked) => {
      assert.equal(box(label).disabled, !allowed, label);
      assert.equal(rows.get(label).classList.contains('disabled'), !allowed, label);
      assert.equal(box(label).checked, checked, label);
    };

    expect('终端操作需确认', true, false);
    expect('文件传输需确认', false, true);
    rejectSave = true;
    const failed = change('允许操作终端', false);
    expect('终端操作需确认', false, false);
    await failed;
    expect('终端操作需确认', true, false);
    assert.equal(box('允许操作终端').checked, true);
    assert.deepEqual(errors, ['fixture save failed']);
    rejectSave = false;

    answers.push(false);
    await change('允许传输文件', true);
    expect('文件传输需确认', false, true);
    assert.equal(box('允许传输文件').checked, false);
    answers.push(true);
    await change('允许传输文件', true);
    expect('文件传输需确认', true, true);
    await change('允许传输文件', false);
    expect('文件传输需确认', false, true);

    await change('允许操作终端', false);
    expect('终端操作需确认', false, false);
    answers.push(true, true);
    await change('允许操作终端', true);
    expect('终端操作需确认', true, false);
    assert.deepEqual(patches, [
      { allowTerminal: false }, { allowFiles: true }, { allowFiles: false },
      { allowTerminal: false }, { allowTerminal: true },
    ]);
    assert.equal(settings.confirmTerminal, false);
    assert.equal(settings.confirmFiles, true);

    let finishChild;
    pendingChild = new Promise((resolve) => { finishChild = resolve; });
    const child = change('终端操作需确认', true);
    await change('允许操作终端', false);
    finishChild();
    await child;
    expect('终端操作需确认', false, true);
  } finally {
    if (originalWindow) globalThis.window = originalWindow; else delete globalThis.window;
    delete globalThis.mcpSettingsFixture;
  }
});

test('shortcut reference uses real Mac and Windows combinations in all groups', async () => {
  const source = rendererSource('shortcuts.js').replace("'./ui.js'", JSON.stringify(moduleUrl(ui)));
  const { shortcutGroups } = await import(moduleUrl(source));
  const mac = shortcutGroups('darwin');
  const win = shortcutGroups('win32');
  for (const [groups, keyLabel] of [[mac, '⌘'], [win, 'Ctrl']]) {
    assert.deepEqual(groups.map(({ title }) => title), ['全局', '终端', '文件']);
    for (const { rows } of groups) {
      assert.ok(rows.length > 0 && rows.every(([name, keys]) => name && keys.length));
      assert.ok(rows.some(([, keys]) => keys.some((key) => key.includes(keyLabel))));
    }
  }
  const at = (groups, index, name) => new Map(groups[index].rows).get(name);
  assert.deepEqual(at(mac, 0, '切换页面'), ['⌘1–9']);
  assert.deepEqual(at(win, 0, '切换页面'), ['Ctrl+1–9']);
  assert.deepEqual(at(mac, 0, '快捷键速查'), ['⌘/']);
  assert.deepEqual(at(win, 0, '快捷键速查'), ['Ctrl+Shift+/']);
  assert.deepEqual(at(win, 1, '新建终端'), ['Ctrl+Shift+T']);
  assert.deepEqual(at(win, 1, '最大化窗格'), ['Ctrl+Shift+Z']);
  assert.deepEqual(at(win, 1, '增大字号'), ['Ctrl+=']);
  assert.deepEqual(at(mac, 1, '清屏'), ['⌘K']);
  assert.equal(at(win, 1, '清屏'), undefined);
  assert.deepEqual(at(win, 2, '过滤当前目录'), ['/', 'Ctrl+F']);
});

test('file icon selection handles every category and classifies links first', async () => {
  const { fileIconSpec } = await import(moduleUrl(rendererSource('pages/files-icons.js')));
  const samples = [
    ['projects', 'd', 'folder', 'dir'], ['projects.svg', 'l', 'link', 'sym'],
    ['cover.AVIF', 'f', 'fileImage', 'ft-img'], ['logs.tar.gz', 'f', 'fileArchive', 'ft-arc'],
    ['Dockerfile', 'f', 'fileCode', 'ft-code'], ['Makefile', 'f', 'fileCode', 'ft-code'],
    ['.env', 'f', 'fileTable', 'ft-data'], ['README.MD', 'f', 'fileText', 'ft-doc'],
    ['net.safetensors', 'f', 'fileBin', 'ft-bin'], ['default.unknown', 'f', 'file', ''],
  ];
  for (const [name, type, icon, cls] of samples) assert.deepEqual(fileIconSpec({ name, type }), { icon, cls });
});

test('directory filters support substring and escaped whole-name wildcards', async () => {
  const { nameMatcher } = await import(moduleUrl(rendererSource('pages/files-filter.js')));
  assert.equal(nameMatcher('readme')('notes-README.md'), true);
  assert.equal(nameMatcher('README[1].?d')('readme[1].md'), true);
  assert.equal(nameMatcher('README[1].?d')('readme[1]..md'), false);
  assert.equal(nameMatcher('README[1].?d')('readme1.md'), false);
  assert.equal(nameMatcher('d*1*1')('d101'), true);
  assert.equal(nameMatcher('d*1*1')('d01'), false);
  assert.equal(nameMatcher('**.CSV')('metrics.csv'), true);
  assert.equal(nameMatcher('*.csv')('metrics.csv.backup'), false);
});

test('terminal shortcuts respect composing input and toggle zoom once per hold', async () => {
  const store = moduleUrl("export const hostLabel = () => ''; export const targetName = () => ''; export function coreFor() {} export function featuresOf() {}");
  const source = rendererSource('pages/terminal-panes.js')
    .replace("'../ui.js'", JSON.stringify(moduleUrl(ui)))
    .replace("'../store.js'", JSON.stringify(store))
    .replace("'./terminal-paths.js'", JSON.stringify(moduleUrl('export function exportOutput() {} export function openCwd() {}')))
    .replace("'./terminal-search.js'", JSON.stringify(moduleUrl('export function resetHighlight() {} export function searchBar() {}')))
    .replace("'./terminal-tmux.js'", JSON.stringify(moduleUrl('export function tmuxDialog() {}')));
  const { handlePaneShortcut } = await import(moduleUrl(source));
  for (const isMac of [true, false]) {
    const actions = [];
    const key = (options) => {
      let prevented = false;
      const event = { metaKey: isMac, ctrlKey: !isMac, ...options, preventDefault: () => { prevented = true; } };
      const handled = handlePaneShortcut(event, isMac, (op) => actions.push(op), () => actions.push('zoom'));
      assert.equal(prevented, handled);
      return handled;
    };
    assert.equal(key({ key: 'Z', shiftKey: true, isComposing: true }), false);
    assert.equal(key({ key: '=', isComposing: true }), false);
    assert.equal(key({ key: 'Z', shiftKey: true }), true);
    assert.equal(key({ key: 'Z', shiftKey: true, repeat: true }), true);
    assert.equal(key({ key: '=', repeat: true }), true);
    assert.deepEqual(actions, ['zoom', 'increase']);
  }
});

test('terminal search follows xterm reflow and cancels a queued query on close', async (t) => {
  const { Terminal } = await import('../node_modules/@xterm/xterm/lib/xterm.mjs');
  const highlight = moduleUrl('export const rules = () => []; export const matches = () => [];');
  const source = rendererSource('pages/terminal-search.js')
    .replace("'../ui.js'", JSON.stringify(moduleUrl(ui)))
    .replace("'../highlight.js'", JSON.stringify(highlight));
  const { searchBar } = await import(moduleUrl(source));
  const term = new Terminal({ cols: 6, rows: 8, allowProposedApi: true });
  const pane = { term, el: new ElementStub(), search: null };
  const selections = [];
  term.getSelection = () => 'hit';
  term.select = (col, row, length) => selections.push([col, row, length]);
  term.focus = () => {};
  term.scrollToLine = () => {};
  const originalStyles = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '#333333' });
  try {
    await new Promise((resolve) => term.write('1234567890\r\n--hit\r\nlast', resolve));
    searchBar(pane);
    assert.deepEqual(selections.at(-1), [2, 2, 3]);
    assert.deepEqual(term.markers.map((marker) => marker.line), [2]);
    term.resize(12, 8);
    assert.deepEqual(selections.at(-1), [2, 1, 3]);
    assert.deepEqual(term.markers.map((marker) => marker.line), [1]);
    const { input } = pane.search;
    input.value = 'last';
    input.events.get('input')();
    const before = selections.length;
    input.events.get('keydown')({ key: 'Escape', preventDefault() {} });
    assert.equal(pane.search, null);
    assert.equal(term.markers.length, 0);
    await new Promise((resolve) => setTimeout(resolve, 160));
    term.resize(10, 8);
    assert.equal(selections.length, before);
    assert.equal(term.markers.length, 0);
    await t.test('wide terminal characters keep both cells in wrapped search matches', async () => {
      const widths = [];
      const decorate = term.registerDecoration.bind(term);
      term.registerDecoration = (options) => {
        widths.push([options.marker.line, options.x, options.width]);
        return decorate(options);
      };
      term.reset();
      term.resize(6, 8);
      term.getSelection = () => 'a界';
      await new Promise((resolve) => term.write('12345a界', resolve));
      searchBar(pane);
      assert.deepEqual(selections.at(-1), [5, 0, 3]);
      assert.deepEqual(widths, [[0, 5, 1], [1, 0, 2]]);
      const searchInput = pane.search.input;
      searchInput.value = '界';
      searchInput.events.get('input')();
      searchInput.events.get('keydown')({ key: 'Enter', preventDefault() {} });
      assert.deepEqual(selections.at(-1), [0, 1, 2]);
      assert.deepEqual(widths.at(-1), [1, 0, 2]);
    });
  } finally {
    pane.search?.close(false);
    term.dispose();
    if (originalStyles) globalThis.getComputedStyle = originalStyles;
    else delete globalThis.getComputedStyle;
  }
});

test('batch chmod uses the submitted plan throughout one in-flight operation', async (t) => {
  const fixture = { confirmations: [], reloads: 0, calls: [], notices: [] };
  let firstStarted;
  let releaseFirst;
  const firstCall = new Promise((resolve) => { firstStarted = resolve; });
  const unblock = new Promise((resolve) => { releaseFirst = resolve; });
  globalThis.chmodFixture = fixture;
  globalThis.window = { deck: { platform: 'darwin', async core(method, params) {
    assert.equal(method, 'sftp.chmod');
    fixture.calls.push(params);
    if (fixture.calls.length === 1) { firstStarted(); await unblock; }
  } } };
  try {
    const uiStub = moduleUrl(`
      export * from ${JSON.stringify(moduleUrl(ui))};
      export const modal = (options) => { globalThis.chmodFixture.modal = options; };
      export const confirmBox = async (options) => { globalThis.chmodFixture.confirmations.push(options.message); return true; };
      export const toast = (message) => { globalThis.chmodFixture.notices.push(message); };
      export const contextMenu = (_x, _y, items) => { globalThis.chmodFixture.menu = items.filter(Boolean); };
    `);
    const store = moduleUrl(rendererSource('store.js'));
    const filePath = moduleUrl(rendererSource('pages/files-path.js').replace("'../store.js'", JSON.stringify(store)));
    const icons = moduleUrl(rendererSource('pages/files-icons.js'));
    const preview = moduleUrl(rendererSource('pages/files-inline-edit.js')
      .replace("'../ui.js'", JSON.stringify(uiStub))
      .replace("'../store.js'", JSON.stringify(store))
      .replace("'./files-path.js'", JSON.stringify(filePath))
      .replace("'./files-icons.js'", JSON.stringify(icons)));
    const source = rendererSource('pages/files-actions.js')
      .replace("'../motion.js'", JSON.stringify(motionUrl))
      .replace("'../ui.js'", JSON.stringify(uiStub))
      .replace("'../store.js'", JSON.stringify(store))
      .replace("'./files-path.js'", JSON.stringify(filePath))
      .replace("'./files-icons.js'", JSON.stringify(icons))
      .replace("'./files-inline-edit.js'", JSON.stringify(preview));
    const { fileActions } = await import(moduleUrl(source));
    const tab = { target: 'local', hostId: 'fixture', path: '/fixture', sudo: true };
    let selected = [];
    const actions = fileActions({ activeTab: () => tab, load: () => fixture.reloads++, selected: () => selected });
    actions.chmod(['alpha', 'beta'].map((name) => ({ name, type: 'd', mode: 0o700 })));
    const [, field, recursive] = fixture.modal.body.childNodes;
    const octal = field.childNodes[1];
    octal.value = '0750';
    octal.events.get('input')();
    const submit = fixture.modal.actions[1].onClick;
    const pending = submit();
    await firstCall;
    const disabledWhilePending = octal.disabled && recursive.input.disabled;
    octal.value = '0777';
    octal.events.get('input')();
    recursive.input.checked = true;
    const duplicate = submit();
    releaseFirst();
    assert.deepEqual(await Promise.all([pending, duplicate]), [true, false]);
    assert.equal(disabledWhilePending, true);
    assert.equal(fixture.reloads, 1);
    assert.equal(fixture.confirmations.length, 1);
    assert.match(fixture.confirmations[0], /0750/);
    assert.deepEqual(fixture.calls, ['alpha', 'beta'].map((name) => ({
      hostId: 'fixture', sudo: true, path: '/fixture/' + name, mode: 0o750, recursive: false,
    })));
    await t.test('chmod rejects all symlinks and builds a mixed plan from non-links only', async () => {
      const links = [
        { name: 'file-link', type: 'l', target: 'f', mode: 0o777, size: 1 },
        { name: 'dir-link', type: 'l', target: 'd', mode: 0o777, size: 1 },
      ];
      fixture.calls.length = 0;
      fixture.modal = null;
      for (const selection of [[links[0]], [links[1]], links]) {
        selected = selection;
        actions.rowMenu({ clientX: 0, clientY: 0 }, selection[0]);
        assert.ok(fixture.menu.some(({ label, disabled }) => label === '软链接不支持修改权限' && disabled));
        actions.chmod(selection);
        assert.equal(fixture.modal, null);
        assert.equal(fixture.notices.at(-1), '软链接不支持修改权限');
      }
      assert.equal(fixture.calls.length, 0);
      const regular = { name: 'ordinary', type: 'f', mode: 0o640 };
      actions.chmod([links[0], regular, links[1]]);
      const { title, body, actions: dialogActions } = fixture.modal;
      const [, realField, notice] = body.childNodes;
      assert.equal(title, '修改权限 · ordinary');
      assert.equal(body.childNodes.length, 3);
      assert.equal(realField.childNodes[1].value, '0640');
      assert.equal(notice.className, 'hint');
      assert.equal(notice.childNodes[0].textContent, '已跳过 2 个软链接。');
      assert.equal(await dialogActions[1].onClick(), true);
      assert.deepEqual(fixture.calls, [{ hostId: 'fixture', sudo: true, path: '/fixture/ordinary', mode: 0o640, recursive: false }]);
    });
  } finally {
    releaseFirst();
    delete globalThis.chmodFixture;
    delete globalThis.window;
  }
});

test('the core IPC releases leases for retired renderers', async (t) => {
  const { EventEmitter } = require('node:events');
  const { createLeaseTracker } = require('../src/main/main-leases');
  const { registerIpc } = require('../src/main/main-ipc');
  function fixture() {
    const pending = [];
    const releases = [];
    const core = { call(method, params) {
      const op = method === 'remote.call' ? params.method : method;
      if (['mon.watch', 'tail.open', 'conn.hold'].includes(op)) {
        return new Promise((resolve) => pending.push(resolve));
      }
      releases.push([method, JSON.parse(JSON.stringify(params))]);
      return Promise.resolve(true);
    } };
    let coreHandler;
    const callTarget = (target, method, params) =>
      target === 'local' ? core.call(method, params) : core.call('remote.call', { id: target, method, params });
    const leases = createLeaseTracker(core.call, callTarget);
    registerIpc({
      app: { getPath: () => __dirname }, core, callWithLease: leases.callWithLease,
      ipcMain: { handle(name, handler) { if (name === 'core') coreHandler = handler; } },
    });
    const sender = new EventEmitter();
    let destroyed = false;
    sender.isDestroyed = () => destroyed;
    const send = (method, params) => coreHandler({ sender }, method, params);
    return {
      releases, send,
      start(method, params) {
        const result = send(method, params);
        const reply = pending.shift();
        assert.equal(typeof reply, 'function');
        return { result, reply };
      },
      destroy() { destroyed = true; sender.emit('destroyed'); },
      crash() { sender.emit('render-process-gone'); },
    };
  }

  await t.test('late monitor response after window destruction is immediately unwatched', async () => {
    const f = fixture();
    const watch = f.start('mon.watch', { hostId: 'fake' });
    f.destroy();
    watch.reply({ id: 'w1' });
    assert.deepEqual(await watch.result, { id: 'w1' });
    assert.deepEqual(f.releases, [['mon.unwatch', { id: 'w1' }]]);
  });

  await t.test('late first remote tail response after a crash is closed on its target', async () => {
    const f = fixture();
    const tail = f.start('remote.call', { id: 'relay', method: 'tail.open', params: {} });
    f.crash();
    tail.reply({ id: 'tail1' });
    assert.deepEqual(await tail.result, { id: 'tail1' });
    assert.deepEqual(f.releases, [['remote.call', { id: 'relay', method: 'tail.close', params: { id: 'tail1' } }]]);
  });

  await t.test('a replacement renderer on the same webContents keeps its own lease', async () => {
    const f = fixture();
    const previous = f.start('conn.hold', { hostId: 'fake' });
    previous.reply('before');
    assert.equal(await previous.result, 'before');
    const stale = f.start('remote.call', { id: 'relay', method: 'mon.watch', params: { hostId: 'fake' } });
    f.crash();
    const reopened = f.start('conn.hold', { hostId: 'fake' });
    reopened.reply('after');
    assert.equal(await reopened.result, 'after');
    stale.reply({ id: 'a-watch' });
    await stale.result;
    const retired = [
      ['conn.release', { id: 'before' }],
      ['remote.call', { id: 'relay', method: 'mon.unwatch', params: { id: 'a-watch' } }],
    ];
    assert.deepEqual(f.releases, retired);
    f.destroy();
    assert.deepEqual(f.releases, [...retired, ['conn.release', { id: 'after' }]]);
  });

  await t.test('an explicit release clears only the matching target and lease type', async () => {
    const f = fixture();
    const local = f.start('conn.hold', { hostId: 'fake' });
    local.reply('same');
    await local.result;
    const remote = f.start('remote.call', { id: 'relay', method: 'tail.open', params: {} });
    remote.reply({ id: 'same' });
    await remote.result;
    assert.equal(await f.send('conn.release', { id: 'same' }), true);
    f.destroy();
    assert.deepEqual(f.releases, [
      ['conn.release', { id: 'same' }],
      ['remote.call', { id: 'relay', method: 'tail.close', params: { id: 'same' } }],
    ]);
  });
});

// npm test runs this helper suite explicitly, so include the renderer motion cases here.
require('./ui-motion-test');
require('./ui-motion-stage2-test');

test('segmented controls keep the selected button and its focus target in place', async () => {
  const { seg } = await helpers;
  const changes = [];
  const control = seg([{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }], 'a', (v) => changes.push(v));
  const [a, b] = control.childNodes;
  b.click();
  assert.deepEqual(control.childNodes, [a, b]);
  assert.deepEqual(changes, ['b']);
  assert.equal(a.getAttribute('aria-pressed'), 'false');
  assert.equal(b.getAttribute('aria-pressed'), 'true');
  control.setValue('a');
  assert.equal(a.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(changes, ['b']);
});
