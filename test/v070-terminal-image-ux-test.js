// @ts-check
'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const { basename, dirname, join, posix } = require('node:path');
const { test } = require('node:test');
const { createClipboardImages } = require('../src/main/clipboard-image');
const { environment } = require('./ui-motion-fixture');

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5p0AAAAASUVORK5CYII=', 'base64');
const DESTINATION = { target: 'local', hostId: 'fixture-host', remoteDir: '/home/fixture', name: 'clip-20261126-010203.png' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

class Sender extends EventEmitter {
  destroyed = false;
  isDestroyed() { return this.destroyed; }
  lose(event) {
    if (event === 'destroyed') this.destroyed = true;
    this.emit(event);
  }
}

function mainFixture(t) {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'sshdeck-v070-clip-test-'));
  t.mock.method(os, 'tmpdir', () => root);
  const write = t.mock.method(fs, 'writeFileSync');
  const state = {
    text: '', enabled: true, empty: false, size: PIXEL.length, imageReads: 0, png: null,
    epoch: 0, locked: false, listing: { path: DESTINATION.remoteDir, entries: [] },
    job: { id: 'fixture-job' }, outcome: { status: 'done' },
  };
  const calls = [];
  const images = createClipboardImages({
    enabled: () => state.enabled,
    activeSession() {
      const epoch = state.epoch;
      return () => { if (state.locked || epoch !== state.epoch) throw new Error('应用已锁定，请重新操作'); };
    },
    clipboard: {
      readText: () => state.text,
      readImage() {
        state.imageReads++;
        return {
          isEmpty: () => state.empty, getSize: () => ({ width: 1, height: 1 }),
          toPNG() { state.png = Buffer.alloc(state.size); PIXEL.copy(state.png); return state.png; },
        };
      },
    },
    core: { async call(method, args) {
      calls.push([method, args]);
      if (method === 'sftp.list' || method === 'remote.call') return state.listing;
      if (method === 'sftp.upload' || method === 'remote.relayUpload') return state.job;
      if (method === 'sftp.cancel') return true;
      assert.equal(method, 'xfer.waitResult');
      return state.outcome;
    } },
  });
  t.after(() => { images.clear(); fs.rmdirSync(root); });
  return { root, state, calls, images, write, empty: () => assert.deepEqual(fs.readdirSync(root), []) };
}

test('clipboard reads prefer text and retain only an opaque PNG ticket through the 10 MiB limit', (t) => {
  const { state, images, empty } = mainFixture(t);
  const sender = new Sender();
  state.text = ' ';
  assert.equal(images.read(sender), null);
  state.text = '';
  state.enabled = false;
  assert.equal(images.read(sender), null);
  assert.equal(state.imageReads, 0);
  state.enabled = true;
  state.empty = true;
  assert.equal(images.read(sender), null);
  state.empty = false;
  state.size = MAX_IMAGE_BYTES;
  const { id, ...metadata } = images.read(sender);
  assert.equal(typeof id, 'string');
  assert.deepEqual(metadata, { width: 1, height: 1, bytes: MAX_IMAGE_BYTES });
  empty();
  const retired = state.png;
  state.size++;
  assert.throws(() => images.read(sender), /10 MiB/);
  assert.equal(retired.some(Boolean), false);
  assert.equal(sender.listenerCount('destroyed'), 0);
});

test('PNG tickets are bound to the capturing window and lock epoch', async (t) => {
  const { state, calls, images, empty } = mainFixture(t);
  const sender = new Sender();
  const first = images.read(sender);
  const args = { ...DESTINATION, id: first.id };
  await assert.rejects(images.upload(new Sender(), args), /剪贴板图片已失效/);
  const next = images.read(sender);
  await assert.rejects(images.upload(sender, args), /剪贴板图片已失效/);
  state.epoch++;
  await assert.rejects(images.upload(sender, { ...args, id: next.id }), /应用已锁定/);
  const live = images.read(sender);
  sender.lose('render-process-gone');
  assert.equal(state.png.some(Boolean), false);
  await assert.rejects(images.upload(sender, { ...args, id: live.id }), /剪贴板图片已失效/);
  assert.deepEqual(calls, []);
  const listing = deferred();
  const closing = new Sender();
  state.listing = listing.promise;
  const invalid = assert.rejects(images.upload(closing, { ...args, id: images.read(closing).id }), /剪贴板图片已失效/);
  closing.lose('destroyed');
  listing.resolve({ path: args.remoteDir, entries: [] });
  await invalid;
  assert.deepEqual(calls.map(([method]) => method), ['sftp.list']);
  empty();
});

test('main validates upload paths, case-folds Windows collisions and keeps the ticket for retry', async (t) => {
  const { state, calls, images, empty } = mainFixture(t);
  const sender = new Sender();
  const args = { ...DESTINATION, id: images.read(sender).id };
  for (const invalid of [{ remoteDir: 'relative' }, { remoteDir: '/home/../outside' }, { remoteDir: '/path\nnext' },
    { remoteDir: 'C:\\Users' }, { name: 'picture.png' }, { name: args.name + '\n' }]) {
    await assert.rejects(images.upload(sender, { ...args, ...invalid }), /目标无效/);
  }
  assert.deepEqual(calls, []);
  const directory = '/C:/Users/fixture';
  state.listing = { path: directory, entries: [{ name: args.name.toUpperCase(), type: 'l' }] };
  await assert.rejects(images.upload(sender, { ...args, remoteDir: directory }), /图片文件名已存在/);
  empty();
  const result = await images.upload(sender, { ...args, remoteDir: directory, name: 'clip-20261126-010203-a1f0.png' });
  assert.equal(result.width, 1);
  empty();
});

test('local and relayed uploads use a private exclusive PNG and wait for actual transfer completion', async (t) => {
  const f = mainFixture(t);
  for (const target of ['local', 'fixture-remote']) {
    const local = target === 'local';
    const sender = new Sender();
    const transfer = deferred();
    f.calls.length = 0;
    f.state.outcome = transfer.promise;
    const args = { ...DESTINATION, target, id: f.images.read(sender).id };
    let finished = false;
    const running = f.images.upload(sender, args).then((result) => { finished = true; return result; });
    await tick();
    assert.equal(finished, false);
    const uploaded = f.calls[1][1];
    const file = uploaded.paths[0];
    const dir = dirname(file);
    assert.equal(basename(file), args.name);
    assert.equal(dirname(dir), f.root);
    assert.match(basename(dir), /^sshdeck-clip-/);
    assert.deepEqual(fs.readFileSync(file), PIXEL);
    assert.deepEqual(f.write.mock.calls.at(-1).arguments[2], { mode: 0o600, flag: 'wx' });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    const route = { hostId: args.hostId, path: args.remoteDir };
    assert.deepEqual(f.calls, [
      local ? ['sftp.list', route] : ['remote.call', { id: target, method: 'sftp.list', params: route }],
      [local ? 'sftp.upload' : 'remote.relayUpload', { hostId: args.hostId, paths: [file], remoteDir: args.remoteDir, noClobber: true, ...(local ? {} : { id: target }) }],
      ['xfer.waitResult', { id: 'fixture-job' }],
    ]);
    assert.equal(f.state.png.some(Boolean), false);
    transfer.resolve({ status: 'done' });
    assert.equal((await running).height, 1);
    f.empty();
  }
});

test('a canonical destination stays reserved across windows until transfer settles', async (t) => {
  const f = mainFixture(t);
  const a = new Sender();
  const b = new Sender();
  const waiting = deferred();
  f.state.outcome = waiting.promise;
  const original = { ...DESTINATION, id: f.images.read(a).id };
  const first = assert.rejects(f.images.upload(a, original), /图片文件名已存在/);
  await tick();
  const second = { ...DESTINATION, remoteDir: '/alias-to-home', id: f.images.read(b).id };
  await assert.rejects(f.images.upload(b, second), /图片文件名已存在/);
  assert.equal(f.calls.filter(([method]) => method === 'sftp.upload').length, 1);
  waiting.resolve({ status: 'error', conflict: true });
  await first;
  f.empty();
  f.state.outcome = { status: 'done' };
  await f.images.upload(a, { ...original, name: 'clip-20261126-010203-b2e1.png' });
  await f.images.upload(b, { ...second, name: 'clip-20261126-010203-a1f0.png' });
  f.empty();
});

test('a failed transfer releases its private file and destination reservation', async (t) => {
  const f = mainFixture(t);
  const sender = new Sender();
  const waiting = deferred();
  f.state.outcome = waiting.promise;
  const failed = assert.rejects(f.images.upload(sender, { ...DESTINATION, id: f.images.read(sender).id }), /图片上传失败/);
  await tick();
  assert.equal(fs.existsSync(f.calls[1][1].paths[0]), true);
  waiting.resolve({ status: 'error' });
  await failed;
  f.empty();
  f.state.outcome = { status: 'done' };
  await f.images.upload(sender, { ...DESTINATION, id: f.images.read(sender).id });
  f.empty();
});

test('locking or losing a window removes its temp PNG and retires late task results', async (t) => {
  const f = mainFixture(t);
  for (const event of ['lock', 'destroyed', 'render-process-gone']) {
    const sender = new Sender();
    const waiting = deferred();
    f.calls.length = 0;
    f.state.job = event === 'destroyed' ? waiting.promise : { id: 'fixture-job' };
    f.state.outcome = event === 'destroyed' ? { status: 'done' } : waiting.promise;
    const retired = assert.rejects(f.images.upload(sender, { ...DESTINATION, id: f.images.read(sender).id }), /图片上传失败/);
    await tick();
    assert.equal(fs.existsSync(f.calls[1][1].paths[0]), true);
    if (event === 'lock') {
      f.state.locked = true;
      f.state.epoch++;
      f.images.clear();
      f.state.locked = false;
    } else sender.lose(event);
    f.empty();
    waiting.resolve(event === 'destroyed' ? { id: 'fixture-job' } : { status: 'done' });
    await retired;
    assert.ok(f.calls.some(([method, args]) => method === 'sftp.cancel' && args.id === 'fixture-job'));
    assert.equal(sender.listenerCount('destroyed'), 0);
    assert.equal(sender.listenerCount('render-process-gone'), 0);
  }
});

const moduleUrl = (src) => 'data:text/javascript;base64,' + Buffer.from(src).toString('base64');
function loader() {
  const urls = new Map([
    ['store.js', moduleUrl(`export const { S, coreFor, featuresOf, subscribe } = globalThis.b3;
      export const hostLabel = (h) => h?.name || 'fixture', targetName = (name) => name;
      export const stateOf = () => null, cfgOf = () => null;`)],
    ['pages/notebook.js', moduleUrl(`export function openCommandDraft(args) { globalThis.b3.drafts.push(['nb', args]); }`)],
    ['pages/monitor.js', moduleUrl(`export function openJobDraft(args) { globalThis.b3.drafts.push(['job', args]); }`)],
  ]);
  function url(name) {
    if (!urls.has(name)) {
      const child = (path) => JSON.stringify(url(posix.normalize(posix.join(posix.dirname(name), path))));
      const source = fs.readFileSync(join(__dirname, '..', 'src', 'renderer', 'js', name), 'utf8')
        .replace(/from '(\.[^']+)'/g, (_text, path) => 'from ' + child(path))
        .replace(/import\('(\.\/(?:notebook|monitor)\.js)'\)/g, (_text, path) => 'import(' + child(path) + ')');
      urls.set(name, moduleUrl(source));
    }
    return urls.get(name);
  }
  return (name) => import(url(name));
}

function deferred() {
  let resolve;
  return { promise: new Promise((r) => { resolve = r; }), resolve: (x) => resolve(x) };
}

test('renderer image paste and terminal controls', async (t) => {
  const f = environment(t);
  const savedHTMLElement = globalThis.HTMLElement;
  globalThis.HTMLElement = globalThis.Element;
  t.after(() => { globalThis.HTMLElement = savedHTMLElement; });
  const trace = [];
  const drafts = [];
  const toasts = f.element('div');
  f.doc.body.append(toasts);
  f.identify('toasts', toasts);
  f.doc.elementFromPoint = () => null;
  const createElement = f.doc.createElement;
  f.doc.createElement = (tag) => {
    const element = createElement(tag);
    element.dataset = {};
    if (tag === 'input') element.select = () => { element.selected = true; };
    return element;
  };
  const term = { target: 'local', hostId: 'h1', sid: 's1', status: 'open' };
  const meta = { id: 'opaque-fixture', bytes: 12, width: 1280, height: 720 };
  const S = { local: { cfg: { settings: { terminal: {} } } }, target: 'local' };
  const settings = S.local.cfg.settings.terminal;
  const listeners = new Set();
  let cwd = "/path/it's current";
  let home = '/home/fixture';
  let clipboardText = '';
  let clipboardMeta = meta;
  let appConflict = false;
  let existing = [];
  let pendingUpload = null;
  let features = null;
  globalThis.b3 = {
    S, drafts, featuresOf: () => features,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async coreFor(target, method, args) {
      trace.push([method, args]);
      if (method === 'term.cwd') return { path: cwd };
      if (method === 'sftp.home') return home;
      if (method === 'sftp.list') return { path: args.path, entries: args.path === '/first' ? [{ name: 'other', type: 'd', size: 0 }] : [] };
      if (method === 'sftp.mkdir') {
        if (args.path.endsWith('/.clipboard')) throw new Error('已存在');
        return;
      }
      if (method === 'sftp.stat') {
        if (args.path.endsWith('/.clipboard')) return { type: 'd' };
        if (existing.some((pattern) => pattern.test(args.path))) return { type: 'f' };
        throw new Error(args.path + '：不存在');
      }
      assert.equal(method, 'term.write');
    },
  };
  t.after(() => { delete globalThis.b3; });
  f.view.deck = {
    platform: 'win32',
    async invoke(channel, args) {
      trace.push([channel, args]);
      if (channel === 'clip:read') return clipboardText;
      if (channel === 'clip:readImage') return clipboardMeta;
      if (channel === 'clip:uploadImage') {
        if (appConflict) { appConflict = false; throw new Error("Error invoking remote method 'clip:uploadImage': Error: 图片文件名已存在"); }
        return pendingUpload?.promise || meta;
      }
      assert.equal(channel, 'clip:write');
    },
  };
  const load = loader();
  const { pasteClipboardImage, quoteImagePath, validateImagePasteDir, clipboardImageName } = await load('pages/terminal-image-paste.js');
  const names = () => trace.map(([method]) => method);

  await t.test('file names, directory constraints and shell quoting', () => {
    const date = new Date(2026, 10, 26, 1, 2, 3);
    assert.equal(clipboardImageName(date), 'clip-20261126-010203.png');
    assert.equal(clipboardImageName(date, 'a1f0'), 'clip-20261126-010203-a1f0.png');
    assert.throws(() => clipboardImageName(date, 'not-a-hex-suffix'));
    assert.equal(validateImagePasteDir(' .clipboard/screenshots '), '.clipboard/screenshots');
    for (const bad of ['/folder', '..', 'nested/../parent', 'space /name', 'nested//file', 'name\rnext', 'C:\\dir']) assert.throws(() => validateImagePasteDir(bad));
    assert.equal(quoteImagePath("/home/it's mine/clip.png"), "'/home/it'\\''s mine/clip.png'");
    assert.throws(() => quoteImagePath('/home/file\nname'));
    assert.throws(() => quoteImagePath('/C:/Users/fixture/clip.png'));
  });

  await t.test('configured nested directory, existing file and main reservation retries', async () => {
    trace.length = 0;
    settings.imagePasteDir = '.clipboard/screenshots';
    existing = [/clip-\d{8}-\d{6}\.png$/];
    appConflict = true;
    assert.equal(await pasteClipboardImage(term, { isCurrent: () => true }), true);
    assert.deepEqual(names().slice(0, 5), ['clip:readImage', 'term.cwd', 'sftp.mkdir', 'sftp.stat', 'sftp.mkdir']);
    const uploads = trace.filter(([m]) => m === 'clip:uploadImage').map(([, args]) => args);
    assert.equal(uploads.length, 2);
    assert.ok(uploads.every(({ name }) => /-[0-9a-f]{8}\.png$/.test(name)));
    assert.notEqual(uploads[0].name, uploads[1].name);
    assert.equal(uploads[1].remoteDir, cwd + '/.clipboard/screenshots');
    assert.deepEqual(trace.at(-1), ['term.write', { sid: term.sid, data: quoteImagePath(uploads[1].remoteDir + '/' + uploads[1].name), source: 'snippet' }]);
    assert.doesNotMatch(trace.at(-1)[1].data, /[\r\n]/);
    assert.match(toasts.textContent, /1280×720/);
    delete settings.imagePasteDir;
    existing = [];
  });

  await t.test('old core, container and Windows remote fallbacks', async () => {
    for (const [pane, fallbackHome, supported, available] of [
      [{ ...term, target: 'older' }, '/home/fixture', true, []],
      [{ ...term, container: { name: 'fixture' } }, '/home/fixture', false, null],
      [{ ...term, target: 'older' }, '/C:/Users/fixture', false, []],
    ]) {
      trace.length = 0;
      features = available;
      home = fallbackHome;
      assert.equal(await pasteClipboardImage(pane, { isCurrent: () => true }), true);
      assert.equal(names().includes('term.cwd'), false);
      assert.equal(trace.find(([m]) => m === 'clip:uploadImage')[1].remoteDir, fallbackHome);
      assert.equal(names().includes('term.write'), supported);
    }
    features = null;
    home = '/home/fixture';
  });

  await t.test('drawer respects text, disabled and oversize input before any remote side effect', async () => {
    trace.length = 0;
    clipboardText = 'plain text';
    assert.equal(await pasteClipboardImage(term, { directory: '/drawer', isCurrent: () => true }), false);
    assert.deepEqual(names(), ['clip:read']);
    clipboardText = '';
    settings.imagePaste = false;
    assert.equal(await pasteClipboardImage(term, { isCurrent: () => true }), false);
    assert.deepEqual(names(), ['clip:read']);
    delete settings.imagePaste;
    clipboardMeta = { ...meta, bytes: (10 * 1024 * 1024) + 1 };
    await assert.rejects(pasteClipboardImage(term, { isCurrent: () => true }), /10 MiB/);
    assert.deepEqual(names(), ['clip:read', 'clip:readImage']);
    clipboardMeta = meta;
    let refreshed = 0;
    assert.equal(await pasteClipboardImage(term, { directory: '/drawer', isCurrent: () => true, onUploaded: () => { refreshed++; } }), true);
    assert.equal(trace.find(([m]) => m === 'clip:uploadImage')[1].remoteDir, '/drawer');
    assert.equal(names().includes('term.write'), false);
    assert.equal(refreshed, 1);
  });

  await t.test('pane guard reserves the image fallback for clipboard events outside a password prompt', async () => {
    const { createTerminalGuard } = await load('pages/terminal-guard.js');
    const el = f.element('div');
    const element = f.element('div');
    f.doc.body.append(el);
    el.append(element);
    let prompt = '$ ';
    let imageReads = 0;
    let waitForUpload = Promise.resolve();
    const sent = [];
    const pane = { ...term, el, term: {
      element, focus() { assert.fail('image paste does not move focus'); },
      buffer: { active: { baseY: 0, cursorY: 0, cursorX: 10, getLine: () => ({ translateToString: () => prompt }) } },
      paste(text) { sent.push({ text, password: guard.pastingPassword() }); },
    } };
    const guard = createTerminalGuard(pane, {
      host: () => null, settings: () => ({}), isActive: () => true, onError: assert.fail,
      async onEmpty(current) { imageReads++; await waitForUpload; return current(); },
    });
    assert.equal(await guard.paste(''), false);
    assert.equal(await guard.fromClipboard(() => 'fixture text'), true);
    prompt = 'Password: ';
    assert.equal(await guard.fromClipboard(() => ''), false);
    assert.equal(await guard.fromClipboard(() => 'fixture input'), true);
    assert.equal(imageReads, 0);
    assert.deepEqual(sent, [{ text: 'fixture text', password: false }, { text: 'fixture input', password: true }]);
    prompt = '$ ';
    const native = el.emit('paste', { target: element, clipboardData: { getData: () => '' }, stopImmediatePropagation() {} });
    await tick();
    assert.equal(native.defaultPrevented, true);
    assert.equal(imageReads, 1);
    const waiting = deferred();
    waitForUpload = waiting.promise;
    const pending = guard.fromClipboard(() => '');
    await tick();
    prompt = 'Password: ';
    waiting.resolve();
    assert.equal(await pending, false);
    guard.dispose();
  });

  await t.test('upload completion cannot write into a reopened session or changed target', async () => {
    for (const change of [() => { term.sid = 'new-session'; }, () => { S.target = 'other-target'; }]) {
      trace.length = 0;
      pendingUpload = deferred();
      const transfer = pasteClipboardImage(term, { isCurrent: () => true });
      await tick();
      assert.equal(names().at(-1), 'clip:uploadImage');
      change();
      pendingUpload.resolve(meta);
      assert.equal(await transfer, false);
      assert.equal(names().includes('term.write'), false);
      term.sid = 's1';
      S.target = 'local';
      pendingUpload = null;
    }
  });

  await t.test('tab inline edits coexist with reconcile, keyboard composition and dragging', async () => {
    const root = f.element('div');
    f.doc.body.append(root);
    const { terminalTabStrip } = await load('pages/terminal-tabs.js');
    const tab = { id: 'k1', focus: term, root: { pane: term } };
    const strip = terminalTabStrip(root, [tab], {
      hostOf: () => ({ name: 'fixture host' }), sessionOf: () => null,
      refresh: () => strip.render(tab, false), activate: () => strip.render(tab, false),
    });
    strip.render(tab, false);
    const row = root.children[0].children[0];
    const label = row.querySelector('.term-tab-title');
    const close = row.querySelector('button.x');
    close.emit('dblclick');
    assert.equal(row.querySelector('input'), null);
    label.emit('dblclick');
    const editor = row.querySelector('input');
    assert.equal(editor.value, 'fixture host');
    assert.equal(editor.selected, true);
    assert.equal(row.draggable, false);
    assert.equal(row.emit('dragstart', { dataTransfer: {} }).defaultPrevented, true);
    editor.value = '  窗格标题  ';
    strip.render(tab, false);
    assert.equal(root.children[0].children[0], row);
    assert.equal(row.querySelector('input'), editor);
    editor.emit('compositionstart');
    editor.emit('keydown', { key: 'Enter', stopPropagation() {} });
    assert.equal(row.querySelector('input'), editor);
    editor.emit('compositionend');
    editor.emit('keydown', { key: 'Enter', stopPropagation() {} });
    assert.equal(tab.customTitle, '窗格标题');
    assert.equal(label.textContent, '窗格标题');
    assert.equal(row.draggable, true);
    label.emit('dblclick');
    row.querySelector('input').value = 'discard';
    row.querySelector('input').emit('keydown', { key: 'Escape', stopPropagation() {} });
    assert.equal(tab.customTitle, '窗格标题');
    label.emit('dblclick');
    row.querySelector('input').value = '   ';
    row.querySelector('input').emit('blur');
    assert.equal(label.textContent, 'fixture host');
    strip.dispose();
  });

  await t.test('split restores only the divider being double-clicked and preserves panes', async () => {
    const { renderNode } = await load('pages/terminal-panes.js');
    for (const dir of ['h', 'v']) {
      const paneA = f.element('div');
      const paneB = f.element('div');
      const node = { ratio: 0.29, dir, a: { pane: { el: paneA } }, b: { pane: { el: paneB } } };
      let resized = 0;
      const split = renderNode(node, () => { resized++; }, f.element('div'));
      const [before, divider, after] = split.children;
      divider.emit('dblclick');
      assert.equal(node.ratio, 0.5);
      assert.equal(before.styles.get('--term-ratio'), 0.5);
      assert.equal(after.styles.get('--term-ratio'), 0.5);
      assert.equal(before.children[0], paneA);
      assert.equal(after.children[0], paneB);
      assert.equal(resized, 1);
    }
  });

  await t.test('selection passes the command and host to draft dialogs without starting anything', async () => {
    const { bindPaneMenu } = await load('pages/terminal-panes.js');
    const el = f.element('div');
    const menu = () => f.doc.body.querySelector('.menu');
    const option = (label) => menu()?.querySelectorAll('button').find((button) => button.textContent === label);
    let selection = '';
    let pasted = 0;
    bindPaneMenu({ ...term, el, term: { hasSelection: () => !!selection, getSelection: () => selection } }, {
      isMac: false, sessionOf: () => null, paste() { pasted++; },
      closePane() {}, split() {}, openNew() {}, reconnect() {},
    });
    el.emit('contextmenu', { clientX: 0, clientY: 0 });
    assert.equal(pasted, 1);
    assert.equal(menu(), null);
    selection = '  \n';
    el.emit('contextmenu', { clientX: 0, clientY: 0 });
    assert.ok(option('复制'));
    assert.equal(option('存为笔记本指令'), undefined);
    selection = ' printf fixture\n echo line ';
    trace.length = 0;
    el.emit('contextmenu', { clientX: 0, clientY: 0 });
    option('存为笔记本指令').emit('click');
    await tick();
    el.emit('contextmenu', { clientX: 0, clientY: 0 });
    option('作为后台任务运行…').emit('click');
    await tick();
    assert.deepEqual(drafts, [
      ['nb', { target: term.target, hostId: term.hostId, text: selection }],
      ['job', { target: term.target, hostId: term.hostId, command: selection }],
    ]);
    assert.deepEqual(trace, []);
  });

  await t.test('drawer refreshes the original listing and drops stale completion hooks', async () => {
    const { createTerminalDrawer } = await load('pages/terminal-drawer.js');
    let lastRequest;
    let pastes = 0;
    cwd = '/first';
    trace.length = 0;
    const drawer = createTerminalDrawer({
      fit() {}, cd() {}, focus() { assert.fail('image paste must not change focus'); },
      pasteImage(pane, options) {
        pastes++;
        lastRequest = { ...options, pane, done: deferred() };
        return lastRequest.done.promise;
      },
    });
    f.doc.body.append(drawer.el);
    drawer.setPane(term);
    drawer.toggle();
    await tick();
    drawer.el.emit('paste', { clipboardData: { getData: () => 'text' } });
    assert.equal(pastes, 0);
    drawer.el.emit('keydown', { key: 'v', ctrlKey: true, isComposing: true });
    assert.equal(pastes, 0);
    drawer.el.emit('keydown', { key: 'v', ctrlKey: true });
    assert.equal(lastRequest.directory, cwd);
    assert.equal(lastRequest.isCurrent(), true);
    lastRequest.onUploaded();
    lastRequest.done.resolve(true);
    await tick();
    assert.equal(names().filter((method) => method === 'sftp.list').length, 2);
    drawer.el.emit('paste', { clipboardData: { getData: () => '' } });
    const request = lastRequest;
    assert.equal(request.isCurrent(), true);
    drawer.el.querySelector('.term-drawer-item').emit('click', { detail: 1 });
    await tick();
    assert.equal(request.isCurrent(), false);
    trace.length = 0;
    request.onUploaded();
    request.done.resolve(true);
    await tick();
    assert.deepEqual(trace, []);
    drawer.dispose();
  });
});
