// @ts-check
'use strict';
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { ConfigStore, DEFAULT_SETTINGS } = require('../src/shared/configstore');
const { applyImport, buildExport, parseFile } = require('../src/main/portable');
const { mkTmp } = require('./tmp');

const fixtureHost = (id) => ({ id, host: id + '.invalid' });
const localTunnel = { id: 'fixture', hostId: 'exit', type: 'local', bindPort: 18080, destHost: 'service.invalid', destPort: 80 };
const guardFields = ({ pasteConfirm, prodGuard }) => ({ pasteConfirm, prodGuard });
const tunnelOptions = ({ group, openScheme, viaHostIds }) => ({ group, openScheme, viaHostIds });

test('terminal guards default to enabled and keep explicit false settings across reopen', () => {
  const enabled = { pasteConfirm: true, prodGuard: true };
  const dir = mkTmp('v060-guard-defaults');
  const file = join(dir, 'config.json');
  assert.deepEqual(guardFields(DEFAULT_SETTINGS.terminal), enabled);
  writeFileSync(file, JSON.stringify({ settings: { terminal: { fontSize: 17 } } }));
  const store = new ConfigStore(dir);
  assert.deepEqual(guardFields(store.data.settings.terminal), enabled);
  store.setSettings({ terminal: { pasteConfirm: false, prodGuard: false } });
  store.setSettings({ terminal: { fontSize: 19 } });
  const reopened = new ConfigStore(dir);
  assert.equal(reopened.data.settings.terminal.fontSize, 19);
  assert.deepEqual(guardFields(reopened.data.settings.terminal), { pasteConfirm: false, prodGuard: false });
  reopened.setSettings({ terminal: { pasteConfirm: 'false', prodGuard: null } });
  assert.deepEqual(guardFields(new ConfigStore(dir).data.settings.terminal), enabled);
});

test('only the three supported host environments are persisted', () => {
  const store = new ConfigStore(mkTmp('v060-environments'));
  for (const env of ['prod', 'staging', 'dev']) {
    assert.equal(store.upsertHost({ ...fixtureHost(env), env }).env, env);
  }
  for (const [index, env] of ['', null, 'PROD', 'production', ' dev ', false].entries()) {
    const id = `invalid-${index}`;
    assert.equal(Object.hasOwn(store.upsertHost({ ...fixtureHost(id), env }), 'env'), false);
  }
  const persisted = JSON.parse(readFileSync(store.file, 'utf8'));
  assert.deepEqual(persisted.hosts.filter((h) => Object.hasOwn(h, 'env')).map((h) => h.env), ['prod', 'staging', 'dev']);
  store.upsertHost({ ...fixtureHost('prod'), env: '' });
  assert.equal(Object.hasOwn(new ConfigStore(store.dir).data.hosts.find((host) => host.id === 'prod'), 'env'), false);
});

test('tunnel fields trim, cap group labels and retain an ordered nonempty route', () => {
  const store = new ConfigStore(mkTmp('v060-tunnel-fields'));
  for (const id of ['exit', 'one', 'two', 'three', 'four', 'five']) store.upsertHost(fixtureHost(id));
  const route = ['five', 'one', 'three', 'two', 'four'];
  const group = '路'.repeat(60);
  const tunnel = store.upsertTunnel({ ...localTunnel, group: `  ${group}extra  `,
    openScheme: 'https', viaHostIds: [' ', 'five', '', ' one ', null, 'three', 'two', 'four'] });
  assert.deepEqual(tunnelOptions(tunnel), { group, openScheme: 'https', viaHostIds: route });
  assert.deepEqual(tunnelOptions(new ConfigStore(store.dir).data.tunnels[0]), tunnelOptions(tunnel));
  assert.equal(store.upsertTunnel({ ...localTunnel, openScheme: 'http' }).openScheme, 'http');
  const blank = store.upsertTunnel({ ...localTunnel, group: '\t  ', openScheme: 'ftp', viaHostIds: [' ', null, ''] });
  for (const key of ['group', 'openScheme', 'viaHostIds']) assert.equal(Object.hasOwn(blank, key), false);
  for (const type of ['dynamic', 'remote', 'rdynamic']) {
    assert.equal(Object.hasOwn(store.upsertTunnel({ ...localTunnel, type, openScheme: 'https' }), 'openScheme'), false);
  }
});

test('invalid tunnel routes are rejected before replacing the persisted tunnel', () => {
  const store = new ConfigStore(mkTmp('v060-invalid-route'));
  for (const id of ['exit', 'one', 'two', 'three', 'four', 'five', 'six']) store.upsertHost(fixtureHost(id));
  store.upsertTunnel({ ...localTunnel, viaHostIds: ['one', 'two'] });
  const before = readFileSync(store.file, 'utf8');
  for (const [viaHostIds, error] of [
    [['one', ' one '], /重复/],
    [['exit'], /出口/],
    [['missing'], /不存在/],
    [['one', 'two', 'three', 'four', 'five', 'six'], /5/],
    ['one,two', /无效/],
    [[42], /无效/],
  ]) {
    assert.throws(() => store.upsertTunnel({ ...localTunnel, viaHostIds }), error);
    assert.deepEqual(store.data.tunnels[0].viaHostIds, ['one', 'two']);
    assert.equal(readFileSync(store.file, 'utf8'), before);
  }
});

test('portable JSON round trip preserves host environments, guards and ordered tunnel options', () => {
  const source = new ConfigStore(mkTmp('v060-portable-source'));
  const hosts = [['edge-b', 'dev'], ['exit', 'prod'], ['edge-a', 'staging']];
  for (const [id, env] of hosts) source.upsertHost({ ...fixtureHost(id), env });
  const options = { group: '测试转发', openScheme: 'https', viaHostIds: ['edge-a', 'edge-b'] };
  source.upsertTunnel({ ...localTunnel, ...options });
  source.setSettings({ terminal: { pasteConfirm: false, prodGuard: false } });

  const exported = buildExport(source, { sections: ['hosts', 'tunnels', 'settings'] });
  const imported = parseFile(JSON.stringify(exported));
  exported.tunnels[0].viaHostIds.reverse();
  assert.deepEqual(source.data.tunnels[0].viaHostIds, options.viaHostIds);
  const destination = new ConfigStore(mkTmp('v060-portable-destination'));
  const result = applyImport(destination, imported, { mode: 'replace' });
  assert.equal(result.skipped, 0);
  const reopened = new ConfigStore(destination.dir);
  assert.deepEqual(reopened.data.hosts.map(({ id, env }) => [id, env]), hosts);
  assert.deepEqual(tunnelOptions(reopened.data.tunnels[0]), options);
  assert.deepEqual(guardFields(reopened.data.settings.terminal), { pasteConfirm: false, prodGuard: false });

  const invalid = { tunnels: [{ ...localTunnel, viaHostIds: ['missing'] }] };
  assert.equal(applyImport(reopened, invalid, { mode: 'overwrite' }).skipped, 1);
  assert.deepEqual(tunnelOptions(reopened.data.tunnels[0]), options);
});

const rendererSource = (file) => readFileSync(join(__dirname, '..', 'src', 'renderer', 'js', file), 'utf8');
const moduleUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
function rendererModule(file, dependencies = {}) {
  let source = rendererSource(file);
  for (const [specifier, url] of Object.entries(dependencies)) source = source.replace(`'${specifier}'`, JSON.stringify(url));
  return moduleUrl(source);
}
const uiUrl = rendererModule('ui.js', { './motion.js': rendererModule('motion.js'), './icons-extra.js': rendererModule('icons-extra.js') });
const shortcutsUrl = rendererModule('shortcuts.js', { './ui.js': uiUrl });
const guardModule = () => import(rendererModule('pages/terminal-guard.js', { '../ui.js': uiUrl }));
const drawerModule = () => import(rendererModule('pages/terminal-drawer.js', {
  '../ui.js': uiUrl, '../shortcuts.js': shortcutsUrl,
  // Only the follow controller is exercised, with injected RPC and time.
  '../store.js': moduleUrl('export const S = {}, coreFor = null, featuresOf = null, stateOf = null, subscribe = null;'),
  './files-dropzone.js': moduleUrl('export const bindDropzone = null, uploadHint = null;'),
  './files-path.js': moduleUrl('export const isDir = null, join = null, parent = null, v4 = null;'),
  './files-icons.js': moduleUrl('export const fileIconSpec = null;'),
  './files-inline-edit.js': moduleUrl('export const canInlineEdit = null, filePreviewKind = null, openRemotePreview = null;'),
}));

// Command-shaped strings are data for the detector and an in-memory fake terminal.
const dangerousText = 'rm -rf /';
test('dangerous-command detection returns a risk and the relevant fragment for every category', async () => {
  const { detectDangerousCommand } = await guardModule();
  const fixtures = [
    [dangerousText, /递归删除根目录/, /rm -rf \//],
    ['echo ok && sudo -u root /bin/rm -fr -- /*', /递归删除根目录/, /\/bin\/rm -fr \/\*/],
    ['rm --force --recursive ~', /递归删除主目录/, /rm --force --recursive ~/],
    ['rm -r -f ~/*', /递归删除主目录/, /rm -r -f ~\/\*/],
    ['rm --no-preserve-root /fixture', /根目录删除保护/, /--no-preserve-root/],
    ['sudo mkfs.ext4 /dev/fixture', /格式化文件系统/, /mkfs\.ext4/],
    ['dd if=fixture of=/dev/fixture', /向设备写入/, /of=\/dev\/fixture/],
    ['shutdown -h now', /关机或重启/, /shutdown/], ['ls; /sbin/reboot', /关机或重启/, /\/sbin\/reboot/],
    ['poweroff', /关机或重启/, /poweroff/], ['init 0', /关闭主机/, /init 0/],
    ['docker --context fixture system prune', /清理 Docker/, /docker system prune/],
    ['docker volume prune', /清理 Docker/, /docker volume prune/],
    ['dRoP DaTaBaSe fixture;', /删除数据库或表/, /drop database/i],
    ["psql -c 'DROP TABLE fixture'", /删除数据库或表/, /DROP TABLE/],
    ['select 1; TRUNCATE\nTABLE fixture', /清空数据库表/, /TRUNCATE\nTABLE/],
    [':(){ :|:& };:', /大量创建进程/, /:\(\)\{/],
  ];
  for (const [input, risk, fragment] of fixtures) {
    const hit = detectDangerousCommand(input);
    assert.ok(hit, input);
    assert.match(hit.risk, risk, input);
    assert.match(hit.match, fragment, input);
  }
});

test('command detection ignores harmless operations, comments and literal text', async () => {
  const { detectDangerousCommand } = await guardModule();
  const fixtures = [
    'rm -rf /tmp/fixture', 'rm -r /', 'rm -f /', "rm -rf '~/*'", 'rm -rf -- --no-preserve-root',
    'rm --help', 'mkfifo /tmp/fixture', 'mkfs.ext4 --help', 'dd if=fixture of=/dev/null',
    'dd if=/dev/fixture of=fixture.img', 'command -v poweroff', 'shutdown -c', 'reboot --help', 'init 3',
    'docker system df', 'docker volume prune --help', 'docker image prune', 'echo restart required',
    '# rm -rf /\n\nls', 'echo ok # ; rm -rf /', "printf '%s\\n' 'rm -rf /; poweroff'",
    "grep -F 'DROP TABLE' notes.sql", 'SELECT \'DROP DATABASE fixture\';', 'DROP TABLESPACE fixture',
    'TRUNCATE TABLES fixture', "psql -c 'SELECT \"DROP TABLE\"'", 'function safe() { printf safe; }',
  ];
  assert.deepEqual(fixtures.filter((input) => detectDangerousCommand(input)), []);
});

test('command detection ignores literal here-document bodies and resumes after the delimiter', async () => {
  const { detectDangerousCommand } = await guardModule();
  const documentation = "cat <<'DOC'\nrm -rf /\nDROP TABLE fixture;\nDOC\n";
  assert.equal(detectDangerousCommand(documentation), null);
  assert.equal(detectDangerousCommand("cat <<-'DOC'\n\tpoweroff\n\tDOC\n"), null);
  assert.equal(detectDangerousCommand(documentation + 'reboot')?.match, 'reboot');
});

test('paste classification and line stripping preserve content and internal line breaks', async () => {
  const { classifyPaste, isPasswordPrompt, stripTrailingLineBreaks } = await guardModule();
  assert.equal(classifyPaste(''), 'empty');
  assert.equal(classifyPaste('echo hello'), 'direct');
  for (const separator of ['\r', '\n', '\r\n']) assert.equal(classifyPaste('a' + separator + 'b'), 'preview');
  assert.equal(classifyPaste('a\nb', { pasteConfirm: false }), 'direct');
  assert.equal(classifyPaste('a\nb', { password: true }), 'direct');
  assert.equal(stripTrailingLineBreaks(' a\r\nb \r\n\r'), ' a\r\nb ');
  assert.equal(stripTrailingLineBreaks('\r\n\n'), '');
  assert.equal(stripTrailingLineBreaks('a\n '), 'a\n ');
  for (const prompt of ['Password: ', 'Enter passphrase for key: ', '口令：', 'Verification code:']) assert.ok(isPasswordPrompt(prompt), prompt);
  for (const line of ['fixture$ ', 'password accepted', 'Password: succeeded']) assert.equal(isPasswordPrompt(line), false, line);
});

class ElementStub {
  constructor(tag, ownerDocument) { this.tag = tag; this.ownerDocument = ownerDocument; }
  childNodes = [];
  parentNode = null;
  attrs = new Map();
  listeners = new Map();
  className = '';
  text = '';
  get textContent() { return this.text + this.childNodes.map((child) => child.textContent).join(''); }
  get isConnected() { return this === this.ownerDocument.body || !!this.parentNode?.isConnected; }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  addEventListener(name, listener) { this.listeners.set(name, [...(this.listeners.get(name) || []), listener]); }
  removeEventListener(name, listener) { this.listeners.set(name, this.listeners.get(name).filter((fn) => fn !== listener)); }
  dispatch(name, event) { for (const listener of this.listeners.get(name) || []) listener(event); }
  append(child) { this.childNodes.push(child); child.parentNode = this; }
  prepend(child) { this.childNodes.unshift(child); child.parentNode = this; }
  remove() {
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = this.ownerDocument.body;
    this.parentNode.childNodes = this.parentNode.childNodes.filter((child) => child !== this);
    this.parentNode = null;
  }
  contains(node) { return this === node || this.childNodes.some((child) => child.contains(node)); }
  focus() { this.ownerDocument.activeElement = this; }
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.childNodes) {
      const found = child.find(predicate);
      if (found) return found;
    }
    return null;
  }
  // The tested confirmation has no form fields to autofocus.
  querySelector() { return null; }
}

function fakeDocument() {
  const doc = {
    createElement: (tag) => new ElementStub(tag, doc),
    createElementNS: (_namespace, tag) => new ElementStub(tag, doc),
    createTextNode: (text) => Object.assign(new ElementStub('#text', doc), { text }),
    getElementById: () => null,
  };
  const body = doc.createElement('body');
  const events = doc.createElement('events');
  return Object.assign(doc, { body, activeElement: body, addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events) });
}

function fakeEvent(fields = {}) {
  return { prevented: false, stopped: false, ...fields,
    preventDefault() { this.prevented = true; },
    stopImmediatePropagation() { this.stopped = true; },
  };
}

async function guardFixture(t) {
  const doc = fakeDocument();
  const globals = { document: doc, HTMLElement: ElementStub, Node: ElementStub };
  const saved = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const { createTerminalGuard } = await guardModule();
  const el = doc.createElement('section');
  doc.body.append(el);
  const element = doc.createElement('textarea');
  el.append(element);
  const state = { prompt: 'fixture$ ', active: true, env: 'dev', settings: { pasteConfirm: true, prodGuard: true } };
  const sent = [];
  const errors = [];
  const terminal = {
    element, focus: () => element.focus(),
    paste: (text) => sent.push({ text, password: guard.pastingPassword() }),
    buffer: { active: { baseY: 0, cursorY: 0, get cursorX() { return state.prompt.length; },
      getLine: () => ({ translateToString: (_trim, start, end) => state.prompt.slice(start, end) }) } },
  };
  const pane = { el, term: terminal, sid: 'sid-fixture', status: 'open' };
  const originalPaste = terminal.paste;
  const guard = createTerminalGuard(pane, { host: () => ({ name: 'Fixture production host', env: state.env }),
    settings: () => state.settings, isActive: () => state.active, onError: (error) => errors.push(error) });
  t.after(() => guard.dispose());
  terminal.focus();
  const preview = () => el.find((child) => child.getAttribute('aria-label') === '多行粘贴确认');
  const modal = () => doc.body.find((child) => child.getAttribute('role') === 'dialog');
  const click = (root, label) => {
    const button = root?.find((child) => child.tag === 'button' && child.textContent === label);
    assert.ok(button, label);
    button.dispatch('click');
  };
  return { doc, el, element, state, sent, errors, terminal, originalPaste, pane, guard, preview, modal, click };
}

test('paste preview focuses the primary action, caps the preview at five lines and sends selected form', async (t) => {
  const f = await guardFixture(t);
  const text = 'first\r\nsecond\rthird\nfourth\nfifth\nsixth\r\n';
  const trim = f.guard.paste(text);
  const preview = f.preview();
  assert.ok(preview);
  assert.match(preview.textContent, /6 行待粘贴/);
  assert.equal(preview.find((child) => child.tag === 'pre').textContent, 'first\nsecond\nthird\nfourth\nfifth');
  assert.equal(f.doc.activeElement.textContent, '粘贴（去掉末尾回车）');
  assert.match(f.doc.activeElement.className, /\bprimary\b/);
  assert.deepEqual(f.sent, []);
  f.click(preview, '粘贴（去掉末尾回车）');
  assert.equal(await trim, true);
  assert.equal(f.preview(), null);
  assert.equal(f.doc.activeElement, f.element);
  const original = f.guard.paste(text);
  f.click(f.preview(), '原样粘贴');
  assert.equal(await original, true);
  assert.deepEqual(f.sent, [{ text: text.slice(0, -2), password: false }, { text, password: false }]);
});

test('Escape and the cancel button clear preview without sending and restore terminal focus', async (t) => {
  const f = await guardFixture(t);
  const text = 'alpha\nbeta\n';
  const pending = f.guard.paste(text);
  const composing = fakeEvent({ key: 'Escape', isComposing: true });
  f.el.dispatch('keydown', composing);
  assert.equal(composing.prevented, false);
  const escape = fakeEvent({ key: 'Escape' });
  f.el.dispatch('keydown', escape);
  assert.equal(escape.prevented && escape.stopped, true);
  assert.equal(await pending, false);
  assert.equal(f.preview(), null);
  assert.equal(f.doc.activeElement, f.element);

  const second = f.guard.paste(text);
  f.click(f.preview(), '取消');
  assert.equal(await second, false);
  assert.equal(f.doc.activeElement, f.element);
  assert.deepEqual(f.sent, []);
});

test('single-line, disabled preview and password input take the direct paste path', async (t) => {
  const f = await guardFixture(t);
  assert.equal(await f.guard.paste('single line'), true);
  f.state.settings.pasteConfirm = false;
  assert.equal(await f.guard.paste('first\nsecond\n'), true);
  f.state.settings.pasteConfirm = true;
  f.state.env = 'prod';
  f.state.prompt = 'Password: ';
  assert.equal(await f.guard.paste(dangerousText + '\n'), true);
  assert.equal(f.guard.pastingPassword(), false);
  assert.equal(f.preview(), null);
  assert.deepEqual(f.sent, [
    { text: 'single line', password: false }, { text: 'first\nsecond\n', password: false }, { text: dangerousText + '\n', password: true },
  ]);
});

test('native paste intercepts only the terminal and disposing restores xterm paste', async (t) => {
  const f = await guardFixture(t);
  const clipboardData = { getData: (format) => { assert.equal(format, 'text/plain'); return 'native\npaste'; } };
  const outside = fakeEvent({ target: f.el, clipboardData });
  f.el.dispatch('paste', outside);
  assert.equal(outside.prevented, false);
  assert.equal(f.preview(), null);
  const inside = fakeEvent({ target: f.element, clipboardData });
  f.el.dispatch('paste', inside);
  assert.equal(inside.prevented && inside.stopped, true);
  assert.ok(f.preview());
  f.click(f.preview(), '取消');
  f.terminal.paste('xterm\npaste');
  assert.ok(f.preview());
  f.guard.dispose();
  assert.equal(f.preview(), null);
  assert.equal(f.terminal.paste, f.originalPaste);
  assert.equal(f.el.listeners.get('paste').length, 0);
  assert.equal(f.el.listeners.get('keydown').length, 0);
});

test('production danger requires explicit confirmation after paste preview', async (t) => {
  const f = await guardFixture(t);
  f.state.env = 'prod';
  const denied = f.guard.paste(dangerousText + '\n');
  assert.equal(f.modal(), null);
  f.click(f.preview(), '粘贴（去掉末尾回车）');
  const dialog = f.modal();
  assert.ok(dialog);
  assert.match(dialog.textContent, /Fixture production host/);
  assert.match(dialog.textContent, /风险：递归删除根目录/);
  assert.equal(dialog.find((child) => child.tag === 'pre').textContent, dangerousText);
  assert.match(dialog.find((child) => child.textContent === '继续发送' && child.tag === 'button').className, /solid-danger/);
  assert.deepEqual(f.sent, []);
  f.click(dialog, '取消');
  assert.equal(await denied, false);

  const accepted = f.guard.paste(dangerousText);
  f.click(f.modal(), '继续发送');
  assert.equal(await accepted, true);
  f.state.env = 'staging';
  assert.equal(await f.guard.paste(dangerousText), true);
  f.state.env = 'prod';
  f.state.settings.prodGuard = false;
  assert.equal(await f.guard.paste(dangerousText), true);
  assert.equal(f.modal(), null);
  assert.deepEqual(f.sent, Array(3).fill({ text: dangerousText, password: false }));
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('paste ignores late clipboard and confirmation decisions and rechecks the password prompt', async (t) => {
  const f = await guardFixture(t);
  const read = deferred();
  const loading = f.guard.fromClipboard(() => read.promise);
  f.state.active = false;
  f.guard.sync();
  read.resolve('old\nclipboard');
  assert.equal(await loading, false);
  await flush();
  assert.equal(f.preview(), null);

  f.state.active = true;
  const promptChanged = f.guard.paste('first\nsecond');
  f.state.prompt = 'Password: ';
  f.click(f.preview(), '原样粘贴');
  assert.equal(await promptChanged, false);

  f.state.prompt = 'fixture$ ';
  f.state.env = 'prod';
  const confirming = f.guard.paste(dangerousText);
  f.pane.sid = 'replacement-session';
  f.click(f.modal(), '继续发送');
  assert.equal(await confirming, false);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.errors, []);
});

function fakeClock() {
  let now = 0;
  let next = 0;
  const timers = new Map();
  return {
    schedule(callback, delay) { timers.set(++next, { callback, time: now + delay }); return next; },
    cancel(id) { timers.delete(id); },
    async advance(ms) {
      const end = now + ms;
      while (true) {
        const due = [...timers].filter(([, timer]) => timer.time <= end).sort((a, b) => a[1].time - b[1].time)[0];
        if (!due) break;
        const [id, { callback, time }] = due;
        timers.delete(id);
        now = time;
        callback();
        await flush();
      }
      now = end;
    },
    pending: () => timers.size,
  };
}

const drawerPane = (id = 'a', status = 'open') => ({ target: 'fixture-core', hostId: 'host-' + id, sid: 'sid-' + id, status });
async function drawerFixture() {
  const { createDrawerFollow, DRAWER_FOLLOW_DELAY: delay } = await drawerModule();
  const clock = fakeClock();
  const calls = [];
  const responses = {
    capabilities: ['term.v4'], cwd: async () => ({ path: '/workspace' }), home: async () => '/home/fixture',
    list: async (path) => ({ path, entries: [{ name: 'project', type: 'd', size: 0 }] }),
  };
  const drawer = createDrawerFollow({
    ...clock, features: () => responses.capabilities, update: () => {},
    async call(target, method, params) {
      calls.push([target, method, params]);
      if (method === 'term.cwd') return responses.cwd(params.sid);
      if (method === 'sftp.home') return responses.home(params.hostId);
      if (method === 'sftp.list') return responses.list(params.path, params.hostId);
      assert.fail(method);
    },
  });
  return { drawer, clock, calls, methods: () => calls.map(([, method]) => method), responses, delay };
}

test('folded, disconnected or unfollowed drawers avoid cwd RPC and collapse cancels queued time', async () => {
  const { drawer, clock, calls, methods } = await drawerFixture();
  const pane = drawerPane('a', 'connecting');
  drawer.setPane(pane);
  drawer.refresh();
  drawer.entered(pane);
  await clock.advance(800);
  assert.deepEqual(calls, []);
  drawer.setExpanded(true);
  drawer.entered(pane);
  drawer.refresh();
  assert.deepEqual(calls, []);
  drawer.setFollowing(false);
  pane.status = 'open';
  drawer.setPane(pane);
  await flush();
  drawer.entered(pane);
  await clock.advance(800);
  assert.deepEqual(methods(), ['sftp.home', 'sftp.list']);
  drawer.setFollowing(true);
  await flush();
  drawer.entered(pane);
  assert.equal(clock.pending(), 1);
  drawer.setExpanded(false);
  drawer.refresh();
  drawer.entered(pane);
  await clock.advance(800);
  assert.equal(clock.pending(), 0);
  assert.deepEqual(methods(), ['sftp.home', 'sftp.list', 'term.cwd', 'sftp.list']);
});

test('drawer follows only 400 ms after the last Return and avoids listing an unchanged path', async () => {
  const { drawer, clock, calls, methods, responses, delay } = await drawerFixture();
  assert.equal(delay, 400);
  const pane = drawerPane();
  drawer.setPane(pane);
  drawer.setExpanded(true);
  await flush();
  assert.deepEqual(calls, [
    [pane.target, 'term.cwd', { sid: pane.sid }], [pane.target, 'sftp.list', { hostId: pane.hostId, path: '/workspace' }],
  ]);
  drawer.entered(drawerPane('other'));
  assert.equal(clock.pending(), 0);
  drawer.entered(pane);
  await clock.advance(399);
  assert.equal(calls.length, 2);
  drawer.entered(pane);
  await clock.advance(399);
  assert.equal(calls.length, 2);
  await clock.advance(1);
  assert.deepEqual(methods(), ['term.cwd', 'sftp.list', 'term.cwd']);
  await clock.advance(5000);
  assert.equal(calls.length, 3);

  responses.cwd = async () => ({ path: '/workspace/next' });
  drawer.entered(pane);
  await clock.advance(400);
  assert.equal(drawer.snapshot().path, '/workspace/next');
  assert.deepEqual(methods().slice(-2), ['term.cwd', 'sftp.list']);
  drawer.refresh();
  await flush();
  assert.deepEqual(methods().slice(-2), ['term.cwd', 'sftp.list']);
});

test('drawer discards late cwd and directory entries from an old pane or folded drawer', async () => {
  const { drawer, calls, responses } = await drawerFixture();
  const first = drawerPane('a');
  const second = drawerPane('b');
  const cwd = deferred();
  responses.cwd = async (sid) => sid === first.sid ? cwd.promise : { path: '/second' };
  drawer.setPane(first);
  drawer.setExpanded(true);
  drawer.setPane(second);
  await flush();
  assert.equal(drawer.snapshot().path, '/second');
  cwd.resolve({ path: '/first' });
  await flush();
  assert.equal(calls.some(([, , params]) => params.path === '/first'), false);

  const list = deferred();
  responses.list = () => list.promise;
  drawer.browse('/late');
  drawer.setExpanded(false);
  const closed = drawer.snapshot();
  list.resolve({ path: '/late', entries: [{ name: 'wrong', type: 'f', size: 1 }] });
  await flush();
  assert.equal(drawer.snapshot(), closed);
  assert.equal(drawer.snapshot().path, '/second');
});

test('drawer falls back to a cached SFTP home for old cores and unavailable cwd', async () => {
  for (const oldCore of [true, false]) {
    const { drawer, methods, responses } = await drawerFixture();
    if (oldCore) responses.capabilities = ['sftp'];
    responses.cwd = async () => { throw new Error('fixture cwd unavailable'); };
    drawer.setPane(drawerPane());
    drawer.setExpanded(true);
    await flush();
    assert.deepEqual(methods(), [...(oldCore ? [] : ['term.cwd']), 'sftp.home', 'sftp.list']);
    assert.equal(drawer.snapshot().path, '/home/fixture');
    assert.match(drawer.snapshot().notice, oldCore ? /更新远程核心/ : /无法获取终端目录/);
    assert.match(drawer.snapshot().notice, /主目录/);
    drawer.refresh();
    await flush();
    assert.equal(methods().filter((method) => method === 'sftp.home').length, 1);
    assert.equal(methods().filter((method) => method === 'sftp.list').length, 2);
  }
});

test('drawer shortcut uses KeyE even with a different key label and matches both reference tables', async () => {
  const { isTerminalDrawerShortcut, shortcutGroups } = await import(shortcutsUrl);
  for (const [platform, label] of [['darwin', '⌘⇧E'], ['win32', 'Ctrl+Shift+E']]) {
    const mac = platform === 'darwin';
    const event = { code: 'KeyE', key: 'Ж', shiftKey: true, ctrlKey: !mac, metaKey: mac, altKey: false, isComposing: false };
    assert.equal(isTerminalDrawerShortcut(event, platform), true);
    for (const patch of [
      { code: 'KeyR', key: 'E' }, { shiftKey: false }, { altKey: true }, { isComposing: true },
      { ctrlKey: mac, metaKey: !mac }, { ctrlKey: true, metaKey: true },
    ]) assert.equal(isTerminalDrawerShortcut({ ...event, ...patch }, platform), false);
    const terminal = shortcutGroups(platform).find(({ title }) => title === '终端');
    assert.deepEqual(terminal.rows.filter(([action]) => action === '目录'), [['目录', [label]]]);
  }
});
