'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { mkTmp } = require('./tmp');

const minute = 60_000;

function lockStore() {
  const secrets = new Map();
  const data = { settings: { security: { enabled: false, idleMinutes: 10, lockOnSystem: true, touchId: true } } };
  return {
    data,
    getSecret: (key) => secrets.get(key),
    setLocalSecurity(settings, digest) {
      data.settings.security = { ...settings };
      if (digest === null || digest === '') secrets.delete('lock:hash');
      else if (digest !== undefined) secrets.set('lock:hash', digest);
    },
  };
}

const appPassword = 'temporary test-only unlock choice';

test('app lock validates configuration, stores only a digest and follows idle and system lock', async () => {
  const { AppLock } = require('../src/main/app-lock');
  const store = lockStore();
  const activityFile = path.join(mkTmp('v050-lock-idle'), 'activity.json');
  let now = Date.UTC(2025, 0, 1);
  const lock = new AppLock(store, { now: () => now, activityFile });

  await assert.rejects(async () => lock.configure({
    enabled: true, idleMinutes: 1, password: appPassword, repeat: 'does not match',
  }));
  assert.equal(store.data.settings.security.enabled, false);
  assert.equal(store.getSecret('lock:hash'), undefined);

  await lock.configure({
    enabled: true, idleMinutes: 1, lockOnSystem: true, touchId: false,
    password: appPassword, repeat: appPassword,
  });
  assert.equal(store.data.settings.security.enabled, true);
  const digest = store.getSecret('lock:hash');
  assert.equal(typeof digest, 'string');
  assert.ok(!digest.includes(appPassword));

  now += minute - 1;
  lock.checkIdle();
  assert.equal(lock.view().locked, false);
  lock.activity();
  now += minute - 1;
  lock.checkIdle();
  assert.equal(lock.view().locked, false);
  now += 1;
  lock.checkIdle();
  assert.equal(lock.view().locked, true);
  await lock.unlock(appPassword);
  assert.equal(lock.view().locked, false);
  lock.systemLock();
  assert.equal(lock.view().locked, true);

  const before = JSON.stringify(store.data);
  await assert.rejects(async () => lock.configure({ enabled: false, current: 'incorrect' }));
  assert.equal(JSON.stringify(store.data), before);
  assert.equal(store.getSecret('lock:hash'), digest);
});

test('app lock throttles password failures across unlock attempts', async () => {
  const { AppLock } = require('../src/main/app-lock');
  const store = lockStore();
  let now = Date.UTC(2025, 0, 1);
  const activityFile = path.join(mkTmp('v050-lock-throttle'), 'activity.json');
  let lock = new AppLock(store, { now: () => now, activityFile });
  await lock.configure({ enabled: true, idleMinutes: 1, password: appPassword, repeat: appPassword });
  lock.lock();
  assert.equal(lock.view().locked, true);
  for (let i = 0; i < 5; i++) {
    try { await lock.unlock('incorrect'); } catch {}
    assert.equal(lock.view().locked, true);
  }
  lock = new AppLock(store, { now: () => now, activityFile });
  assert.equal(lock.view().locked, true);
  now += 29_999;
  try { await lock.unlock(appPassword); } catch {}
  assert.equal(lock.view().locked, true);
  now += 1;
  await lock.unlock(appPassword);
  assert.equal(lock.view().locked, false);
});

test('application lock settings and digest stay local to the current profile', async () => {
  const { AppLock } = require('../src/main/app-lock');
  const { ConfigStore } = require('../src/shared/configstore');
  const portable = require('../src/main/portable');
  const dir = mkTmp('v050-lock-profile');
  const store = new ConfigStore(dir);
  const lock = new AppLock(store, { activityFile: path.join(dir, 'activity.json') });
  await lock.configure({
    enabled: true, idleMinutes: 3, lockOnSystem: true, touchId: false,
    password: appPassword, repeat: appPassword,
  });
  const digest = store.getSecret('lock:hash');
  assert.equal(typeof digest, 'string');
  assert.ok(!digest.includes(appPassword));
  for (const exposed of [store.forCore(), store.forRenderer(), portable.buildExport(store, {})]) {
    const serialized = JSON.stringify(exposed);
    assert.ok(!serialized.includes(digest));
    assert.ok(!serialized.includes(appPassword));
  }

  store.setSettings({ security: { enabled: false, idleMinutes: 240 } });
  portable.applyImport(store, {
    hosts: [{ id: 'hash', host: 'fixture only' }],
    settings: { security: { enabled: false, idleMinutes: 240, lockOnSystem: false, touchId: true } },
    secrets: portable.encryptSecrets({ 'lock:hash': 'different fixture verifier' }, 'fixture bundle'),
  }, { sections: ['hosts', 'settings'], passphrase: 'fixture bundle' });
  assert.equal(store.data.settings.security.enabled, true);
  assert.equal(store.data.settings.security.idleMinutes, 3);
  assert.equal(store.getSecret('lock:hash'), digest);
  const reopened = new ConfigStore(dir);
  assert.equal(reopened.getSecret('lock:hash'), digest);
});

test('app lock configuration leaves its state unchanged after persistence fails', async () => {
  const { AppLock } = require('../src/main/app-lock');
  const store = lockStore();
  const dir = mkTmp('v050-lock-write-failure');
  const original = store.setLocalSecurity;
  store.setLocalSecurity = () => { throw new Error('fixture storage failure'); };
  const lock = new AppLock(store, { activityFile: path.join(dir, 'activity.json') });
  await assert.rejects(async () => lock.configure({
    enabled: true, idleMinutes: 4, password: appPassword, repeat: appPassword,
  }), /fixture storage failure/);
  assert.equal(store.data.settings.security.enabled, false);
  assert.equal(store.getSecret('lock:hash'), undefined);
  assert.equal(lock.view().locked, false);
  store.setLocalSecurity = original;
  await lock.configure({ enabled: true, idleMinutes: 4, password: appPassword, repeat: appPassword });
  assert.equal(store.data.settings.security.enabled, true);
});


test('app lock rejects a stale Touch ID result and supports password fallback', async () => {
  const { AppLock } = require('../src/main/app-lock');
  const store = lockStore();
  let accept;
  let reject;
  const touchId = {
    available: () => true,
    prompt: () => new Promise((resolve, failure) => { accept = resolve; reject = failure; }),
  };
  const lock = new AppLock(store, { touchId });
  await lock.configure({ enabled: true, touchId: true, password: appPassword, repeat: appPassword });
  lock.lock();
  const previous = lock.unlockTouch();
  await assert.rejects(lock.unlockTouch(), /正在进行/);
  lock.unlock(appPassword);
  lock.lock();
  accept();
  await previous;
  assert.equal(lock.view().locked, true);

  const cancelled = lock.unlockTouch();
  reject(new Error('fixture Touch ID cancelled'));
  await assert.rejects(cancelled, /请使用应用锁密码/);
  assert.equal(lock.view().locked, true);
  lock.unlock(appPassword);
  assert.equal(lock.view().locked, false);
  lock.lock();
  const fresh = lock.unlockTouch();
  accept();
  await fresh;
  assert.equal(lock.view().locked, false);
});

test('app lock covers application windows and rejects IPC from the wrong page', async () => {
  const { EventEmitter } = require('node:events');
  const { AppLock } = require('../src/main/app-lock');
  const { protectWindows } = require('../src/main/lock-windows');
  const { registerIpc } = require('../src/main/main-ipc');
  const app = new EventEmitter();
  app.getPath = () => '/fixture';
  const windows = [];
  class WindowStub extends EventEmitter {
    constructor(options = {}) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {}, setWindowOpenHandler() {}, closeDevTools: () => { this.devToolsClosed = true; },
      });
      this.visible = false;
      this.destroyed = false;
      windows.push(this);
      app.emit('browser-window-created', {}, this);
    }
    static getAllWindows() { return windows.filter((w) => !w.destroyed); }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    isVisible() { return this.visible; }
    show() { this.visible = true; this.emit('show'); }
    hide() { this.visible = false; }
    focus() { this.focused = true; }
    setSkipTaskbar(value) { this.skipTaskbar = value; }
    setContentProtection(value) { this.protected = value; }
    setMenuBarVisibility() {}
    loadFile(file) { this.file = file; }
    destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  }

  const lock = new AppLock(lockStore());
  const handlers = new Map();
  let unlocks = 0;
  let calls = 0;
  const protection = protectWindows({
    app, BrowserWindow: WindowStub, lock, platform: 'darwin',
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    windowPalette: () => ({ background: '#000000' }),
    onState() {}, onUnlocked: () => { unlocks++; }, quit() {},
  });
  const invoke = (name, window, senderFrame = window.webContents.mainFrame, ...args) =>
    handlers.get(name)({ sender: window.webContents, senderFrame }, ...args);
  protection.ipc.handle('fixture:access', () => ++calls);
  let returnSlow;
  let failSlow;
  protection.ipc.handle('fixture:slow', () => new Promise((resolve) => { returnSlow = resolve; }));
  protection.ipc.handle('fixture:late-error', () => new Promise((_resolve, reject) => { failSlow = reject; }));
  let finishPeek;
  const rpcCalls = [];
  registerIpc({
    app, ipcMain: protection.ipc, appLock: lock, activeSession: protection.activeSession,
    core: { call(method) {
      rpcCalls.push(method);
      assert.equal(method, 'term.read');
      return new Promise((resolve) => { finishPeek = resolve; });
    } },
  });
  await lock.configure({ enabled: true, idleMinutes: 10, password: appPassword, repeat: appPassword });

  const main = new WindowStub();
  const auxiliary = new WindowStub();
  main.show();
  auxiliary.show();
  assert.equal(invoke('fixture:access', main), 1);
  const active = protection.activeSession();
  const pendingResult = invoke('fixture:slow', main);
  const pendingError = invoke('fixture:late-error', main);
  const pendingSecret = invoke('nb:typeSecret', main, undefined, 'fixture', 'local', 'fixture-terminal', true);
  assert.deepEqual(rpcCalls, ['term.read']);
  const keyboard = { prevented: false, preventDefault() { this.prevented = true; } };
  auxiliary.webContents.emit('before-input-event', keyboard, { type: 'keyDown', code: 'KeyL', shift: true, meta: true });
  assert.equal(keyboard.prevented, true);
  assert.equal(lock.view().locked, true);
  for (const window of [main, auxiliary]) {
    assert.equal(window.visible, false);
    assert.equal(window.protected, true);
    assert.equal(window.skipTaskbar, true);
    assert.equal(window.devToolsClosed, true);
  }
  const lockScreen = windows.find((window) => window.kind === 'lock');
  assert.ok(lockScreen?.file.endsWith('lock.html'));
  assert.equal(lockScreen.options.webPreferences.devTools, false);
  const late = new WindowStub();
  protection.reveal(late);
  assert.equal(late.visible, false);
  const mouse = { prevented: false, preventDefault() { this.prevented = true; } };
  late.webContents.emit('before-mouse-event', mouse);
  assert.equal(mouse.prevented, true);

  assert.throws(() => invoke('fixture:access', main), /应用已锁定/);
  assert.throws(() => invoke('fixture:access', lockScreen), /应用已锁定/);
  assert.throws(() => invoke('cfg:get', auxiliary), /应用已锁定/);
  assert.throws(() => invoke('nb:reveal', auxiliary, undefined, 'fixture'), /应用已锁定/);
  assert.throws(() => invoke('lock-screen:password', auxiliary, undefined, appPassword), /锁屏操作无效/);
  assert.throws(() => invoke('lock-screen:password', lockScreen, {}, appPassword), /锁屏操作无效/);
  assert.equal(invoke('lock-screen:status', lockScreen).locked, true);
  assert.equal(invoke('lock-screen:password', lockScreen, undefined, appPassword).locked, false);
  assert.equal(unlocks, 1);
  assert.equal(lockScreen.destroyed, true);
  for (const window of [main, auxiliary, late]) {
    assert.equal(window.visible, true);
    assert.equal(window.protected, false);
  }
  assert.throws(active, /重新操作/);
  returnSlow('fixture result from the previous session');
  await assert.rejects(pendingResult, /重新操作/);
  failSlow(new Error('private fixture path from the previous session'));
  await assert.rejects(pendingError, /重新操作/);
  finishPeek({ screen: 'Password: ' });
  await assert.rejects(pendingSecret, /重新操作/);
  assert.deepEqual(rpcCalls, ['term.read']);
  assert.equal(invoke('fixture:access', auxiliary), 2);
});

test('a file download completed across a lock cannot launch its local editor', async () => {
  const fs = require('node:fs');
  const { AppLock } = require('../src/main/app-lock');
  const { createEdits } = require('../src/main/edits');
  const dir = mkTmp('v050-edit-launch-lock');
  const lock = new AppLock(lockStore(), { activityFile: path.join(dir, 'activity.json') });
  lock.configure({ enabled: true, password: appPassword, repeat: appPassword });
  let deliver;
  let opened = 0;
  const edits = createEdits({
    app: { getPath: () => dir }, lock,
    getEditor: () => '', notify: () => {},
    shell: { openPath: async () => { opened++; } },
    activeSession() {
      const epoch = lock.epoch;
      return () => { if (lock.checkIdle() || lock.epoch !== epoch) throw new Error('应用已锁定'); };
    },
    call(_target, _method, { local }) {
      return new Promise((resolve) => {
        deliver = () => { fs.writeFileSync(local, 'synthetic editor fixture'); resolve({ mtime: 1 }); };
      });
    },
  });
  const pending = edits.open('local', 'fixture', '/var/fixture.txt', {});
  lock.lock();
  lock.unlock(appPassword);
  deliver();
  await assert.rejects(pending, /应用已锁定/);
  assert.equal(opened, 0);
  assert.deepEqual(edits.list(), []);
});
