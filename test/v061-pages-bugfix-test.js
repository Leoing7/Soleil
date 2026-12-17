'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join, posix } = require('node:path');
const { test } = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');
const { ConfigStore } = require('../src/shared/configstore');
const { mkTmp } = require('./tmp');
const { environment } = require('./ui-motion-fixture');

const hostId = 'fixture';
const host = { id: hostId, host: 'server.fixture.invalid', name: '测试主机' };
const button = (el, label) => el.querySelectorAll('button').find((node) => node.textContent === label);
const press = (el, label) => { const node = button(el, label); assert.ok(node, label); node.click(); return node; };
const dialog = (f) => f.doc.body.querySelectorAll('.modal').at(-1);
const byLabel = (el, label) => el.querySelector('[aria-label="' + label + '"]');
const plainFile = { name: 'notes.txt', type: 'f', size: 10, mode: 0o644 };
const folder = { name: 'project', type: 'd', size: 0, mode: 0o755 };

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

let fixtureId = 0;
function rendererModules() {
  const urls = new Map();
  const nonce = ++fixtureId;
  function url(file) {
    if (!urls.has(file)) {
      const source = file === 'pages/tunnels.js'
        ? 'export const editTunnel = (...args) => window.deck.editTunnel(...args);'
        : readFileSync(join(__dirname, '../src/renderer/js', file), 'utf8')
          .replace(/(from |\bimport\()'(\.[^']+)'/g, (_, prefix, spec) =>
            prefix + JSON.stringify(url(posix.normalize(posix.join(posix.dirname(file), spec)))));
      urls.set(file, 'data:text/javascript;base64,' + Buffer.from('// pages fixture ' + nonce + '\n' + source).toString('base64'));
    }
    return urls.get(file);
  }
  return (file) => import(url(file));
}

function blocked(node) {
  for (let parent = node; parent; parent = parent.parentElement) {
    if (parent.inert || parent.disabled && (parent === node || parent.tag === 'fieldset')) return true;
  }
  return false;
}

function matches(node, selector) {
  const local = (target, part) => {
    if (!target || target.nodeType !== 1) return false;
    const excluded = [...part.matchAll(/:not\(([^)]+)\)/g)];
    if (excluded.some((match) => local(target, match[1]))) return false;
    part = part.replace(/:not\([^)]+\)/g, '');
    if (part.includes(':disabled') && !blocked(target)) return false;
    part = part.replace(':disabled', '');
    const attrs = [...part.matchAll(/\[([-\w]+)(?:="?([^"\]]+)"?)?\]/g)];
    if (attrs.some(([, key, value]) => key === 'inert' ? !target.inert
      : value === undefined ? !target.hasAttribute(key) : target.getAttribute(key) !== value)) return false;
    part = part.replace(/\[[^\]]+\]/g, '');
    const [tag, ...classes] = part.split('.');
    return (!tag || tag === '*' || tag === target.tag) && classes.every((name) => target.classList.contains(name));
  };
  return selector.split(/,\s*/).some((choice) => {
    const parts = choice.match(/(?:\[[^\]]*\]|[^\s[])+/g) || [];
    if (!local(node, parts.pop())) return false;
    let parent = node.parentElement;
    while (parts.length) {
      const part = parts.pop();
      while (parent && !local(parent, part)) parent = parent.parentElement;
      if (!parent) return false;
      parent = parent.parentElement;
    }
    return true;
  });
}

async function fixture(t, overrides = {}) {
  const f = environment(t);
  const { doc, view } = f;
  const create = doc.createElement;
  const intervals = new Map();
  let nextInterval = 0;
  const globals = {
    HTMLElement: doc.body.constructor, HTMLButtonElement: doc.body.constructor,
    getComputedStyle: () => ({ visibility: 'visible' }),
    Option: function (label, value) {
      const option = doc.createElement('option');
      option.textContent = label;
      option.value = value;
      return option;
    },
    crypto: { randomUUID },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: view.setTimeout, clearTimeout: view.clearTimeout,
    setInterval: (fn, delay) => { intervals.set(++nextInterval, { fn, delay }); return nextInterval; },
    clearInterval: (id) => intervals.delete(id),
  };
  const previous = Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  doc.activeElement = doc.body;
  doc.elementFromPoint = () => null;
  doc.querySelectorAll = (selector) => {
    const nodes = doc.body.querySelectorAll(selector);
    nodes.item = (i) => nodes[i] ?? null;
    return nodes;
  };
  doc.createElement = (tag) => {
    const el = create(tag);
    const emit = el.emit.bind(el);
    const remove = el.remove.bind(el);
    el.matches = (selector) => matches(el, selector);
    el.emit = (...args) => blocked(el) ? undefined : emit(...args);
    el.click = () => el.emit('click', { detail: 1, stopPropagation() {} });
    el.dispatchEvent = (event) => el.emit(event.type);
    el.remove = () => {
      if (el.contains(doc.activeElement)) doc.activeElement = doc.body;
      remove();
    };
    el.focus = () => { if (!blocked(el)) doc.activeElement = el; };
    el.prepend = (...nodes) => nodes.reverse().forEach((node) => el.insertBefore(node, el.children[0]));
    el.getClientRects = () => {
      for (let parent = el; parent; parent = parent.parentElement) {
        if (parent.hidden || parent.classList.contains('hidden')) return [];
      }
      return el.isConnected ? [el.rect] : [];
    };
    Object.assign(el, { dataset: {}, scrollTop: 0, clientHeight: 100, scrollHeight: 100 });
    Object.defineProperties(el, {
      id: { get: () => el.getAttribute('id'), set: (value) => { el.setAttribute('id', value); } },
      title: { get: () => el.getAttribute('title') || '' },
      tagName: { get: () => tag.toUpperCase() },
      firstChild: { get: () => el.children[0] || null },
      firstElementChild: { get: () => el.children.find((node) => node.nodeType === 1) || null },
      tabIndex: { get: () => Number(el.getAttribute('tabindex') ?? (['button', 'input', 'select', 'textarea'].includes(tag) ? 0 : -1)) },
    });
    if (['input', 'textarea', 'select', 'option'].includes(tag)) {
      let value;
      Object.defineProperty(el, 'value', {
        get: () => value ?? el.children.find((option) => option.selected)?.value ?? el.children[0]?.value ?? '',
        set: (next) => { value = String(next); },
      });
    }
    if (tag === 'textarea') {
      el.selectionStart = el.selectionEnd = 0;
      el.setRangeText = (text, start, end, mode) => {
        assert.equal(mode, 'end');
        el.value = el.value.slice(0, start) + text + el.value.slice(end);
        el.selectionStart = el.selectionEnd = start + text.length;
      };
    }
    Object.defineProperty(el, 'innerHTML', {
      set(value) {
        el.replaceChildren();
        if (value.startsWith('<svg')) el.append(doc.createElement('svg'));
      },
    });
    return el;
  };
  doc.createElementNS = (_ns, tag) => doc.createElement(tag);
  const app = doc.createElement('div');
  const toasts = doc.createElement('div');
  doc.body.append(app, toasts);
  f.identify('app', app);
  f.identify('toasts', toasts);
  view.innerWidth = 1000;
  view.innerHeight = 750;
  view.deck = {
    platform: 'linux',
    core: async (method) => assert.fail('Unexpected RPC ' + method),
    invoke: async (method) => assert.fail('Unexpected IPC ' + method),
    on(event, handler) {
      view.addEventListener(event, handler);
      return () => view.removeEventListener(event, handler);
    },
    ...overrides,
  };
  const load = rendererModules();
  const { S } = await load('store.js');
  S.cfg = S.local.cfg = { hosts: [host], tunnels: [], settings: {} };
  const key = (target, fields) => {
    const event = {
      target, ...fields,
      preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; },
    };
    for (const fn of doc.listeners.get('keydown')?.keys() || []) {
      fn(event);
      if (event.stopped) break;
    }
    return event;
  };
  return { ...f, app, load, S, key, intervals };
}

test('drawer refresh relists an unchanged cwd and preserves a forced request during Return coalescing', async (t) => {
  const calls = [];
  let cwdReply = null;
  let listReply = null;
  const f = await fixture(t, { core: async (method, args) => {
    calls.push([method, args]);
    if (method === 'term.cwd') {
      const d = cwdReply;
      cwdReply = null;
      return d ? d.promise : { path: '/work' };
    }
    assert.equal(method, 'sftp.list');
    const d = listReply;
    listReply = null;
    return d ? d.promise : { path: args.path, entries: args.path === '/work' ? [folder] : [] };
  } });
  const { createTerminalDrawer, DRAWER_FOLLOW_DELAY } = await f.load('pages/terminal-drawer.js');
  const drawer = createTerminalDrawer({ fit() {}, cd() {}, focus() {} });
  f.app.append(drawer.toggleButton, drawer.el);
  const pane = { target: 'local', hostId, sid: 'fixture-session', status: 'open' };
  const methods = () => calls.map(([method]) => method);
  const path = drawer.el.querySelector('.term-drawer-path');
  const following = button(drawer.el, '跟随终端');
  const refresh = byLabel(drawer.el, '刷新');
  drawer.setPane(pane);
  drawer.toggle();
  await tick();
  assert.equal(path.textContent, '/work');
  assert.equal(following.getAttribute('aria-pressed'), 'true');

  refresh.click();
  await tick();
  assert.deepEqual(methods().slice(-2), ['term.cwd', 'sftp.list']);

  const slow = cwdReply = deferred();
  drawer.entered(pane);
  f.advance(DRAWER_FOLLOW_DELAY);
  refresh.click();
  refresh.click();
  drawer.entered(pane);
  slow.resolve({ path: '/work' });
  await tick();
  assert.deepEqual(methods().slice(4), ['term.cwd', 'term.cwd', 'sftp.list']);
  f.advance(DRAWER_FOLLOW_DELAY);
  await tick();
  assert.deepEqual(methods().slice(7), ['term.cwd']);
  f.advance(5000);
  assert.equal(calls.length, 8);

  const oldListing = listReply = deferred();
  refresh.click();
  await tick();
  press(drawer.el, 'project');
  await tick();
  assert.equal(path.textContent, '/work/project');
  assert.equal(following.getAttribute('aria-pressed'), 'false');
  oldListing.resolve({ path: '/work', entries: [plainFile] });
  drawer.entered(pane);
  f.advance(5000);
  await tick();
  assert.equal(path.textContent, '/work/project');
  assert.deepEqual(calls.slice(8).map(([method, args]) => [method, args.path]), [
    ['term.cwd', undefined], ['sftp.list', '/work'], ['sftp.list', '/work/project'],
  ]);
  byLabel(drawer.el, '返回上级（..）').click();
  await tick();
  assert.equal(path.textContent, '/work');
  assert.equal(following.getAttribute('aria-pressed'), 'false');
  following.click();
  await tick();
  assert.equal(following.getAttribute('aria-pressed'), 'true');
  assert.equal(methods().at(-1), 'term.cwd');
  drawer.dispose();
});

test('paste preview counts CR, LF and CRLF and labels the action that strips trailing returns', async (t) => {
  const f = await fixture(t);
  const { createTerminalGuard } = await f.load('pages/terminal-guard.js');
  const el = f.doc.createElement('section');
  const terminal = f.doc.createElement('textarea');
  el.append(terminal);
  f.app.append(el);
  const sent = [];
  const guard = createTerminalGuard({
    el, sid: 'fixture-session', status: 'open',
    term: {
      element: terminal, focus: () => terminal.focus(), paste: (text) => sent.push(text),
      buffer: { active: { baseY: 0, cursorY: 0, cursorX: 1, getLine: () => ({ translateToString: () => '$' }) } },
    },
  }, { host: () => host, settings: () => ({}), isActive: () => true, onError: assert.fail });
  t.after(() => guard.dispose());

  for (const ending of ['\n', '\r', '\r\n']) {
    const pending = guard.paste('ls -la' + ending);
    const preview = el.querySelector('.term-paste-preview');
    assert.equal(preview.querySelector('b').textContent, '1 行待粘贴（末尾含回车，直接粘贴会立即执行）');
    assert.equal(preview.querySelector('pre').textContent, 'ls -la');
    assert.equal(f.doc.activeElement, button(preview, '粘贴（去掉末尾回车）'));
    press(preview, '粘贴（去掉末尾回车）');
    assert.equal(await pending, true);
    assert.equal(sent.at(-1), 'ls -la');
    assert.equal(f.doc.activeElement, terminal);
  }
  const multi = 'one\r\n\rthree\n';
  const pending = guard.paste(multi);
  const preview = el.querySelector('.term-paste-preview');
  assert.equal(preview.querySelector('b').textContent, '3 行待粘贴');
  assert.equal(preview.querySelector('pre').textContent, 'one\n\nthree');
  press(preview, '原样粘贴');
  assert.equal(await pending, true);
  assert.equal(sent.at(-1), multi);
});

const openEditor = (f) => f.load('pages/files-inline-edit.js').then(({ openRemotePreview }) =>
  openRemotePreview({ target: 'local', hostId, path: '/work/notes.txt', entry: plainFile, startEditing: true }));

test('quick edit renders load errors and indents through the modal Tab trap', async (t) => {
  const read = deferred();
  const conflict = deferred();
  let nextRead = read.promise;
  const writes = [];
  const f = await fixture(t, { core: async (method, args) => {
    if (method === 'sftp.readTextForEdit') return nextRead;
    assert.equal(method, 'sftp.writeText');
    writes.push(args);
    return conflict.promise;
  } });
  await openEditor(f);
  let editorDialog = dialog(f);
  assert.match(editorDialog.querySelector('.modal-body').textContent, /正在读取远端文件/);
  read.reject(new Error('远端拒绝读取'));
  await tick();
  assert.match(editorDialog.querySelector('.modal-body').textContent, /读取远端文件失败：远端拒绝读取/);
  press(editorDialog, '关闭');
  assert.equal(dialog(f), undefined);

  nextRead = Promise.resolve({ text: 'alpha\r\nbeta', mtime: 123, size: 11, revision: 'fixture-revision' });
  await openEditor(f);
  await tick();
  editorDialog = dialog(f);
  const editor = editorDialog.querySelector('textarea');
  editor.selectionStart = 0;
  editor.selectionEnd = 2;
  const tab = f.key(editor, { key: 'Tab' });
  assert.equal(tab.defaultPrevented, true);
  assert.equal(tab.stopped, true);
  assert.equal(f.doc.activeElement, editor);
  assert.equal(editor.value, '  pha\nbeta');
  assert.equal(editor.selectionStart, 2);
  assert.equal(button(editorDialog, '保存').disabled, false);
  assert.equal(f.key(editor, { key: 'Tab', shiftKey: true }).defaultPrevented, undefined);
  f.key(editor, { key: 'Tab', ctrlKey: true });
  assert.equal(editor.value, '  pha\nbeta');

  press(editorDialog, '保存');
  conflict.reject(Object.assign(new Error('远端文件已变更，请重新加载或确认覆盖'), { code: 'SFTP_TEXT_CONFLICT' }));
  await tick();
  assert.equal(writes[0].text, '  pha\r\nbeta');
  const force = button(editorDialog, '仍要覆盖');
  assert.equal(force.disabled, false);
  force.click();
  assert.equal(force.disabled, true);
  press(dialog(f), '取消');
  await tick();
  assert.equal(force.disabled, false);
  editor.value = 'alpha\nbeta';
  editor.emit('input');
  assert.equal(force.disabled, true);
  assert.equal(button(editorDialog, '保存').disabled, true);
  press(editorDialog, '关闭');
});

function fileActionsAt(f, fileActions) {
  const tab = { target: 'local', hostId, path: '/work', sudo: false, sizes: new Map() };
  let selection = [];
  const actions = fileActions({ activeTab: () => tab, selected: () => selection, load() {}, refreshSizes() {} });
  return {
    tab, actions,
    menu(entries) {
      selection = entries;
      actions.rowMenu({ clientX: 50, clientY: 50 }, entries[0]);
      return f.doc.querySelector('.menu');
    },
  };
}

test('file actions skip selected symbolic links, read root sizes, and expose quick edit directly', async (t) => {
  const calls = [];
  const f = await fixture(t, { core: async (method, args) => {
    calls.push([method, args]);
    if (method === 'sftp.du') return { bytes: 200, files: 5, dirs: 2 };
    if (method === 'sftp.readTextForEdit') return { text: 'fixture notes', mtime: 1, size: 13, revision: 'fixture' };
    assert.equal(method, 'sftp.chmod');
    return {};
  } });
  const { fileActions } = await f.load('pages/files-actions.js');
  const files = fileActionsAt(f, fileActions);
  const link = { name: 'linked.txt', type: 'l', size: 0, mode: 0o777 };
  const linksOnly = files.menu([link]);
  assert.equal(button(linksOnly, '软链接不支持修改权限').disabled, true);
  assert.equal(button(linksOnly, '原地快改'), undefined);

  press(files.menu([plainFile, folder, link]), '修改权限…');
  const permission = dialog(f);
  assert.match(permission.textContent, /已跳过 1 个软链接/);
  const octal = permission.querySelector('input.mono');
  octal.value = '600';
  octal.emit('input');
  press(permission, '修改');
  await tick();
  assert.deepEqual(calls.splice(0), [
    ['sftp.chmod', { hostId, path: '/work/notes.txt', mode: 0o600, recursive: false }],
    ['sftp.chmod', { hostId, path: '/work/project', mode: 0o600, recursive: false }],
  ]);

  files.tab.sudo = true;
  press(files.menu([folder]), '显示简介');
  await tick();
  assert.deepEqual(calls.pop(), ['sftp.du', { hostId, path: '/work/project', sudo: true }]);
  assert.match(dialog(f).textContent, /5 个文件，2 个文件夹/);
  press(dialog(f), '关闭');

  press(files.menu([plainFile]), '原地快改');
  await tick();
  assert.deepEqual(calls.pop(), ['sftp.readTextForEdit', { hostId, path: '/work/notes.txt', sudo: true }]);
  assert.equal(dialog(f).querySelector('textarea').value, 'fixture notes');
  press(dialog(f), '关闭');
});

test('manual pull stays selected after saving and reopening, with legacy auto-pull compatibility', async (t) => {
  const directory = mkTmp('v061-page-sync');
  const store = new ConfigStore(directory);
  store.upsertHost({ ...host, syncs: [{ id: 'legacypull', local: '/fixture/old-local', remote: '/old', auto: 'pull' }] });
  const calls = [];
  const f = await fixture(t, {
    async invoke(method, next, secrets) {
      assert.equal(method, 'cfg:saveHost');
      assert.deepEqual(secrets, {});
      store.upsertHost(next);
      f.S.cfg = f.S.local.cfg = new ConfigStore(directory).data;
    },
    async core(method, args) {
      assert.equal(method, 'sync.plan');
      calls.push(args);
      return { ...args, items: [], deletes: [], dirs: [], count: 0 };
    },
  });
  f.S.cfg = f.S.local.cfg = store.data;
  const { fileActions } = await f.load('pages/files-actions.js');
  const { actions } = fileActionsAt(f, fileActions);
  actions.syncDialog();
  let sync = dialog(f);
  sync.querySelector('.sync-row').click();
  assert.equal(button(sync, '服务器 → 本机').getAttribute('aria-pressed'), 'true');
  press(sync, '新建');
  await tick();
  sync.querySelectorAll('input.mono')[0].value = '/fixture/local';
  press(sync, '服务器 → 本机');
  sync.parentElement.emit('mousedown');
  assert.equal(dialog(f), sync);
  press(sync, '保存配置');
  await tick();
  const saved = new ConfigStore(directory).data.hosts[0].syncs.find((x) => x.remote === '/work');
  assert.equal(saved.auto, 'off');
  assert.equal(saved.direction, 'pull');
  press(sync, '关闭');

  actions.syncDialog();
  sync = dialog(f);
  sync.querySelectorAll('.sync-row')[1].click();
  assert.equal(button(sync, '服务器 → 本机').getAttribute('aria-pressed'), 'true');
  press(sync, '预览');
  await tick();
  assert.match(dialog(f).getAttribute('aria-label'), /同步预览 · 服务器 → 本机/);
  assert.equal(calls[0].direction, 'pull');
  assert.equal(calls[0].del, false);
  press(dialog(f), '关闭');
  press(sync, '关闭');
});

test('cron root refresh reuses its confirmation and manual expression edits clear the preset', async (t) => {
  const calls = [];
  const f = await fixture(t, { core: async (method, args) => {
    assert.equal(method, 'cron.list');
    calls.push(args);
    return { supported: true, present: true, offsetMinutes: 0, rows: [], version: 'fixture' };
  } });
  const { renderCron } = await f.load('pages/monitor-cron.js');
  renderCron({ target: 'local', hostId }, f.app);
  await tick();
  press(f.app, 'root');
  assert.equal(dialog(f).getAttribute('aria-label'), '查看 root 定时任务');
  press(dialog(f), '使用 sudo');
  await tick();
  press(f.app, '刷新');
  assert.equal(dialog(f), undefined);
  await tick();
  assert.deepEqual(calls, [
    { hostId, scope: 'user', confirmed: false },
    { hostId, scope: 'root', confirmed: true },
    { hostId, scope: 'root', confirmed: true },
  ]);

  press(f.app, '新增任务');
  const modal = dialog(f);
  const preset = byLabel(modal, '时间预设');
  const expression = byLabel(modal, '时间表达式');
  assert.equal(preset.value, '0 3 * * *');
  expression.value = '1 4 * * *';
  expression.emit('input');
  assert.equal(preset.value, '');
  preset.value = '@daily';
  preset.emit('change');
  assert.equal(expression.value, '@daily');
  press(modal, '取消');

  press(f.app, '当前用户');
  await tick();
  press(f.app, 'root');
  assert.equal(dialog(f).getAttribute('aria-label'), '查看 root 定时任务');
  press(dialog(f), '取消');
  await tick();
  assert.equal(calls.length, 4);
});

test('port forwarding prefills family-appropriate destinations, scoped IPv6 and the latest process name', async (t) => {
  let ports = [
    { proto: 'tcp', addr: '::', port: 8001, pid: 10, process: 'before-refresh' },
    { proto: 'tcp', addr: '0:0:0:0:0:0:0:0', port: 8002, pid: 11 },
    { proto: 'tcp', addr: '0.0.0.0', port: 8003, pid: 12 },
    { proto: 'tcp', addr: 'fe80::1%eth0', port: 8004, pid: 13, process: 'agent' },
  ];
  const edits = [];
  const checks = [];
  const f = await fixture(t, {
    async core(method, args) {
      if (method === 'ports.list') return ports;
      assert.equal(method, 'net.checkPort');
      checks.push(args);
      return args.port === 8001 ? { free: false, suggestion: 9001 } : { free: true };
    },
    editTunnel(...args) { edits.push(args); },
  });
  f.S.page = 'monitor';
  const { renderPorts } = await f.load('pages/monitor-ports.js');
  renderPorts({ target: 'local', hostId, tab: 'ports' }, f.app);
  await tick();
  const originalRow = f.app.querySelector('tbody').children[0];
  ports = [{ ...ports[0], process: 'after-refresh' }, ...ports.slice(1)];
  press(f.app, '刷新');
  await tick();
  const rows = f.app.querySelector('tbody').children;
  assert.equal(rows[0], originalRow);
  assert.match(originalRow.textContent, /after-refresh/);
  for (const row of rows) {
    press(row, '转发');
    await tick();
  }
  assert.deepEqual(checks, ports.map(({ port }) => ({ host: '127.0.0.1', port })));
  assert.deepEqual(edits, [
    { bindPort: 9001, destHost: '::1', destPort: 8001, name: 'after-refresh' },
    { bindPort: 8002, destHost: '::1', destPort: 8002, name: '' },
    { bindPort: 8003, destHost: '127.0.0.1', destPort: 8003, name: '' },
    { bindPort: 8004, destHost: 'fe80::1%eth0', destPort: 8004, name: 'agent' },
  ].map((details) => [null, { ...details, type: 'local', hostId, autoStart: false }, undefined, 'local']));
});

test('background log opens immediately, clears polling on close, and leaves job input intact on backdrop click', async (t) => {
  let request = deferred();
  let reads = 0;
  const f = await fixture(t, { core: async (method) => {
    if (method === 'mon.watch') return { id: 'fixture-watch', status: 'online' };
    if (method === 'jobs.list') return [{ id: 'job', name: 'Test job', cmd: 'fixture command', started: 1700000000, running: true }];
    assert.equal(method, 'jobs.log');
    reads++;
    return request.promise;
  } });
  const { default: monitor } = await f.load('pages/monitor.js');
  monitor.mount(f.app);
  await monitor.show({ hostId, tab: 'jobs' });
  await tick();
  press(f.app, '日志');
  const log = dialog(f);
  assert.equal(log.getAttribute('aria-label'), 'Test job · 输出');
  assert.equal(log.querySelector('.mon-log').textContent, '正在读取…');
  assert.equal(reads, 1);
  const poll = [...f.intervals.values()].find(({ delay }) => delay === 3000);
  assert.ok(poll);
  poll.fn();
  assert.equal(reads, 1);
  press(log, '关闭');
  assert.ok(![...f.intervals.values()].includes(poll));
  request.resolve({ text: 'late output', size: 11 });
  await tick();
  assert.equal(log.querySelector('.mon-log').textContent, '正在读取…');
  assert.equal(dialog(f), undefined);

  request = deferred();
  press(f.app, '日志');
  const second = dialog(f);
  request.resolve({ text: 'current output', size: 14, truncated: true });
  await tick();
  assert.equal(second.querySelector('.mon-log').textContent, 'current output');
  assert.match(second.querySelector('.modal-foot').textContent, /仅显示最后 256 KB/);
  press(second, '关闭');

  press(f.app, '新建任务');
  const editor = dialog(f);
  editor.querySelector('textarea').value = 'fixture unsaved input';
  editor.parentElement.emit('mousedown');
  assert.equal(dialog(f), editor);
  assert.equal(editor.querySelector('textarea').value, 'fixture unsaved input');
  press(editor, '取消');
});

test('phone share offers a visible footer action and discards pairing state on close', async (t) => {
  const starts = [];
  const stops = [];
  const watched = [];
  let start = deferred();
  const f = await fixture(t, {
    share: {
      async interfaces() { return [{ name: 'fixture', address: '127.0.0.1' }]; },
      async start(options) { starts.push(options); return start.promise; },
      async stop(id) { stops.push(id); },
      async status(id) { watched.push(id); return { id, state: 'ready' }; },
    },
  });
  const { openShareMobile } = await f.load('pages/share-mobile.js');
  openShareMobile();
  await tick();
  let shareDialog = dialog(f);
  let footer = shareDialog.querySelector('.modal-foot');
  let generate = button(footer, '生成配对二维码');
  assert.ok(generate);
  assert.ok(button(footer, '关闭'));
  assert.equal(button(shareDialog.querySelector('.modal-body'), '生成配对二维码'), undefined);
  assert.match(shareDialog.querySelector('.modal-body').textContent, /请至少勾选 1 台主机或隧道/);
  assert.equal(generate.disabled, true);
  generate.click();
  assert.equal(starts.length, 0);

  const hostChoice = byLabel(shareDialog, '主机').querySelector('input');
  hostChoice.checked = true;
  hostChoice.emit('change');
  assert.equal(generate.disabled, false);
  assert.doesNotMatch(shareDialog.querySelector('.modal-body').textContent, /请至少勾选/);
  hostChoice.checked = false;
  hostChoice.emit('change');
  assert.equal(generate.disabled, true);
  hostChoice.checked = true;
  hostChoice.emit('change');
  generate.click();
  generate.click();
  assert.equal(starts.length, 1);
  assert.equal(generate.disabled, true);
  press(footer, '关闭');
  const firstId = starts[0].id;
  assert.deepEqual(stops, [firstId]);
  start.resolve({ id: firstId, expiresAt: Date.now() + 60_000, uri: 'sshdeck://fixture' });
  await tick();
  assert.equal(dialog(f), undefined);
  assert.equal(watched.length, 0);
  assert.equal(f.timers.size, 0);
  assert.deepEqual(stops, [firstId, firstId]);

  start = deferred();
  openShareMobile({ hostIds: [hostId] });
  await tick();
  shareDialog = dialog(f);
  footer = shareDialog.querySelector('.modal-foot');
  generate = press(footer, '生成配对二维码');
  const secondId = starts[1].id;
  start.resolve({ id: secondId, expiresAt: Date.now() + 60_000, uri: 'sshdeck://fixture' });
  await tick();
  assert.equal(dialog(f), shareDialog);
  assert.equal(generate.hidden, true);
  const qr = shareDialog.querySelector('.modal-body svg');
  assert.ok(qr);
  assert.deepEqual(watched, [secondId]);
  assert.equal(f.timers.size, 1);
  press(footer, '关闭');
  assert.equal(qr.isConnected, false);
  assert.equal(qr.parentElement, null);
  assert.equal(f.timers.size, 0);
  assert.equal(stops.at(-1), secondId);
  f.advance(5000);
  assert.deepEqual(watched, [secondId]);
});

// ---------- 2026-11-26 review ----------

test('rename and new folder accept a single name and never move the item elsewhere', async (t) => {
  const calls = [];
  const f = await fixture(t, { core: async (method, args) => { calls.push([method, args]); return {}; } });
  const create = f.doc.createElement;
  f.doc.createElement = (tag) => Object.assign(create(tag), tag === 'input' ? { select() {} } : {});
  const { fileActions } = await f.load('pages/files-actions.js');
  const files = fileActionsAt(f, fileActions);
  const toasts = f.doc.body.querySelectorAll('.toast');
  for (const [typed, reason] of [['../notes.txt', /不能包含 \//], ['sub/notes.txt', /不能包含 \//], ['..', /不能是 \. 或 \.\./], ['   ', /不能为空/]]) {
    press(files.menu([plainFile]), '重命名');
    const prompt = dialog(f);
    prompt.querySelector('input').value = typed;
    press(prompt, '确定');
    await tick();
    assert.match(f.doc.body.querySelectorAll('.toast').at(-1).textContent, reason, typed);
  }
  assert.equal(f.doc.body.querySelectorAll('.toast').length, toasts.length + 4);
  assert.deepEqual(calls, []);

  press(files.menu([plainFile]), '重命名');
  dialog(f).querySelector('input').value = '  renamed.txt ';
  press(dialog(f), '确定');
  await tick();
  assert.deepEqual(calls.splice(0), [['sftp.rename', { hostId, from: '/work/notes.txt', to: '/work/renamed.txt' }]]);

  files.actions.mkdir();
  dialog(f).querySelector('input').value = 'a/b';
  press(dialog(f), '确定');
  await tick();
  assert.deepEqual(calls, []);
  files.actions.mkdir();
  dialog(f).querySelector('input').value = 'data';
  press(dialog(f), '确定');
  await tick();
  assert.deepEqual(calls.splice(0), [['sftp.mkdir', { hostId, path: '/work/data' }]]);
});

test('deleting a host names the hosts that jump through it, its remote machines and relay tunnels', async (t) => {
  const f = await fixture(t);
  const { hostDependents } = await f.load('pages/hosts.js');
  const cfg = {
    hosts: [host, { id: 'inner', host: 'inner.invalid', jumpHostId: hostId }, { id: 'other', host: 'other.invalid' }],
    tunnels: [
      { id: 'own', hostId, type: 'local' },
      { id: 'relay', hostId: 'other', viaHostIds: [hostId], type: 'local' },
      { id: 'plain', hostId: 'other', type: 'local' },
    ],
    remotes: [{ id: 'r1', name: '实验室', hostId }, { id: 'r2', name: '别处', hostId: 'other' }],
  };
  const found = hostDependents(cfg, hostId);
  assert.deepEqual(found.tunnels.map(({ id }) => id), ['own']);
  assert.deepEqual(found.relays.map(({ id }) => id), ['relay']);
  assert.deepEqual(found.jumpers.map(({ id }) => id), ['inner']);
  assert.deepEqual(found.remotes.map(({ id }) => id), ['r1']);
  assert.deepEqual(hostDependents({ hosts: cfg.hosts, tunnels: [] }, 'other').remotes, []);
});

test('a forced-direct tick is saved only while the exit host has a jump host to skip', async (t) => {
  const f = await fixture(t);
  const { routePicker } = await f.load('pages/tunnel-route.js');
  const hosts = [{ id: 'exit', host: 'exit.invalid', jumpHostId: 'jump' }, { id: 'jump', host: 'jump.invalid' }, { id: 'plain', host: 'plain.invalid' }];
  let exit = 'exit';
  const picker = routePicker({ hosts, hostId: () => exit, initialDirect: true });
  assert.equal(picker.direct(), true);
  exit = 'plain';
  picker.update();
  assert.equal(picker.direct(), false);
  exit = 'exit';
  picker.update();
  assert.equal(picker.direct(), true);
});
