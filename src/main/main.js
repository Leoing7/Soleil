'use strict';
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, powerMonitor, clipboard, nativeImage, nativeTheme, net, systemPreferences } = require('electron');
const path = require('path');
const fs = require('fs');
if (process.platform === 'linux') require('./appimage-env').restoreHostEnv();
const { Store, notebookCodec } = require('./store');
const { importLegacy } = require('./migrate');
const { createDevices, registerDeviceIpc } = require('./devices');
const { CoreLink } = require('./core-link');
const { Notebook } = require('../shared/notebook');
const { tunnelBatchConfigOptions } = require('../shared/config-validators');
const { createTermLog, safeName } = require('./termlog');
const { createEdits } = require('./edits');
const { terminalLogDir } = require('./known-folders');
const { registerIpc } = require('./main-ipc');
const { createShareAccess } = require('./lan-share-ipc');
const { createLeaseTracker } = require('./main-leases');
const { AppLock } = require('./app-lock');
const { protectWindows } = require('./lock-windows');
const { runShots } = require('./main-smoke');
const { rememberCopiedSecret, clearCopiedSecret } = require('./copied-secret');
const { confirmQuit } = require('./quit-confirm');

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';
const ASSETS = path.join(__dirname, '..', 'assets');
const offscreenSmoke = !app.isPackaged && !!process.env.SSHDECK_SHOTS && process.env.SSHDECK_SHOTS_OFFSCREEN === '1';
// Lock smokes exercise native isVisible()/hide()/show() while keeping the fixture
// transparent, unfocusable and click-through on the user's desktop.
const visibilitySmoke = offscreenSmoke && process.env.SSHDECK_SHOTS_VISIBILITY === '1';
if (visibilitySmoke) app.on('browser-window-created', (_e,w) => {
  w.setFocusable(false); w.setIgnoreMouseEvents(true); w.setOpacity(0);
});

// Test hooks: separate profile, scripted screenshots.
if (process.env.SSHDECK_USERDATA) app.setPath('userData', process.env.SSHDECK_USERDATA);
else if (process.env.PORTABLE_EXECUTABLE_DIR) app.setPath('userData',path.join(process.env.PORTABLE_EXECUTABLE_DIR,'ssh-deck-data'));

if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}

// First start under the new name: bring over SSH Deck's profile (see migrate.js).
let legacyImport = { imported: false };
if (!process.env.SSHDECK_USERDATA && !process.env.PORTABLE_EXECUTABLE_DIR) {
  try { legacyImport = importLegacy({ appData: app.getPath('appData'), userData: app.getPath('userData') }); }
  catch (err) {
    if (isWin) { dialog.showErrorBox('无法导入 SSH Deck 配置', err.message); app.quit(); return; }
    console.warn('SSH Deck import failed:', err.message);
  }
}

// Settings that must be applied before the app is ready.
const early = (() => { try { return JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'config.json'), 'utf8')).settings || {}; } catch { return {}; } })();
if (early.hardwareAcceleration !== true) app.disableHardwareAcceleration();
if (isWin) app.setAppUserModelId('io.github.leoing7.soleil');

let store = null;
let core = null;
let win = null;
let notebook = null;
const auxWins = new Set(); // extra windows: file manager, system monitor, log viewer (w.kind)
let tray = null;
let quitting = false;
let lastState = null;
let traySig = '';
const pendingPrompts = new Map();
let edits = null;
let appLock = null;
let lockWindows = null;
let share = null;
let clearIpc = null;
let devices = null;
const termLog = createTermLog({
  getDir: () => terminalLogDir(app, store?.data.settings.terminal.logDir),
  onError: (msg) => notify(msg),
});
const callTarget = (target, method, params) => (!target || target === 'local' ? core.call(method, params) : core.call('remote.call', { id: target, method, params }));

const leases = createLeaseTracker((method, params) => core.call(method, params), callTarget);

const windowPalette = () => paletteFor(nativeTheme.shouldUseDarkColors);

function applyThemeSetting() {
  const mode = store.data.settings.ui.theme;
  if (nativeTheme.themeSource !== mode) nativeTheme.themeSource = mode;
}

function updateWindowTheme() {
  const { background, overlay } = windowPalette();
  for (const w of BrowserWindow.getAllWindows()) {
    w.setBackgroundColor(background);
    if (isWin && (w === win || auxWins.has(w))) w.setTitleBarOverlay(overlay);
  }
}

// A PDF from a host, shown in a window of its own (Chromium's viewer).
const previewDir = () => path.join(app.getPath('userData'), 'preview');
function openPdf(name, b64) {
  if (lockWindows?.showIfLocked()) throw new Error('应用已锁定');
  const dir = previewDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Date.now().toString(36)}-${safeName(name).replace(/\.pdf$/i, '')}.pdf`);
  fs.writeFileSync(file, Buffer.from(b64, 'base64'), { mode: 0o600 });
  const w = new BrowserWindow({ width: 900, height: 1000, show: false, title: `${name} — Soleil`, backgroundColor: windowPalette().background, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, plugins: true } });
  w.setMenuBarVisibility(false);
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.loadFile(file);
  lockWindows.reveal(w);
  w.on('closed', () => { try { fs.unlinkSync(file); } catch {} });
  return true;
}

// Events go to every window; terminal output and navigation only to the main one.
function send(ch, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(ch, ...args);
  if (ch === 'term:data' || ch === 'nav') return;
  for (const w of auxWins) if (!w.isDestroyed()) w.webContents.send(ch, ...args);
}

const senderWin = (e) => (e && BrowserWindow.fromWebContents(e.sender)) || win;

function launchedAtLogin() {
  if (process.argv.includes('--autostart')) return true;
  if (isMac) { try { return !!app.getLoginItemSettings().wasOpenedAtLogin; } catch { return false; } }
  return false;
}

async function pushConfig(options) {
  await core.call('config.set', { config: store.forCore(), ...options });
}

function cfgChanged() {
  applyThemeSetting();
  if (isWin) updateWindowTheme();
  send('cfg:changed', store.forRenderer());
  lockWindows?.syncLite();
  updateTray(true);
}

// ---------------- windows ----------------
const WEB_PREFS = {
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  spellcheck: false,
  ...(offscreenSmoke ? { offscreen: true, backgroundThrottling: false } : {}),
};

function guardContents(w) {
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (!appLock?.checkIdle() && /^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
}

const { AUX, paletteFor } = require('./aux-windows');

function createAuxWindow(kind, opts = {}, from) {
  if (lockWindows?.showIfLocked()) throw new Error('应用已锁定');
  const def = AUX[kind];
  if (!def) throw new Error('未知窗口');
  // one monitor window (a second request adds the host to it) and one settings window
  if (kind === 'monitor' || def.single) {
    const open = [...auxWins].find((w) => w.kind === kind && !w.isDestroyed());
    if (open) {
      if (open.isMinimized()) open.restore();
      if (!offscreenSmoke) { open.show(); open.focus(); }
      if (kind === 'monitor' && opts.hostId) open.webContents.send('nav', { add: { target: opts.target || 'local', hostId: opts.hostId, path: opts.path || '', tab: opts.tab || '' } });
      if (kind === 'settings') open.webContents.send('nav', { section: String(opts.section || ''), target: opts.target || 'local' });
      return open;
    }
  }
  if (!offscreenSmoke && isMac && app.dock) app.dock.show();
  const ref = from && !from.isDestroyed() ? from.getBounds() : null;
  const n = auxWins.size % 6;
  const { background, overlay } = windowPalette();
  const w = new BrowserWindow({
    width: def.width,
    height: def.height,
    minWidth: def.minWidth,
    minHeight: def.minHeight,
    ...(ref && def.child ? { x: Math.round(ref.x + (ref.width - def.width) / 2), y: ref.y + 48, parent: from } : ref ? { x: ref.x + 40 + n * 24, y: ref.y + 40 + n * 24 } : {}),
    show: false,
    title: `${def.title} — Soleil`,
    backgroundColor: background,
    titleBarStyle: 'hidden',
    ...(isMac ? { trafficLightPosition: { x: 18, y: 18 } } : {}),
    ...(isWin ? { titleBarOverlay: overlay } : {}),
    icon: isWin ? path.join(ASSETS, 'icon.png') : undefined,
    webPreferences: WEB_PREFS,
  });
  w.kind = kind;
  const query = {};
  for (const k of def.keys) if (opts[k]) query[k] = String(opts[k]).slice(0, 4096);
  w.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), { hash: kind, query });
  if (!offscreenSmoke || visibilitySmoke) w.once('ready-to-show', () => lockWindows.reveal(w));
  auxWins.add(w);
  w.on('closed', () => auxWins.delete(w));
  guardContents(w);
  return w;
}
const createFilesWindow = (opts, from) => createAuxWindow('files', opts, from);

function createWindow() {
  if (lockWindows?.showIfLocked()) return;
  if (win && !win.isDestroyed()) { showWindow(); return; }
  if (!offscreenSmoke && isMac && app.dock) app.dock.show();
  const { background, overlay } = windowPalette();
  win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 880,
    minHeight: 560,
    show: false,
    title: 'Soleil',
    backgroundColor: background,
    titleBarStyle: 'hidden',
    ...(isMac ? { trafficLightPosition: { x: 18, y: 18 }, titleBarOverlay: true } : {}),
    ...(isWin ? { titleBarOverlay: overlay } : {}),
    icon: isWin ? path.join(ASSETS, 'icon.png') : undefined,
    webPreferences: WEB_PREFS,
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (!offscreenSmoke || visibilitySmoke) win.once('ready-to-show', () => { if (win && !win.isDestroyed()) lockWindows.reveal(win); });
  if (process.env.SSHDECK_SHOTS) win.webContents.once('did-finish-load', () => runShots(process.env.SSHDECK_SHOTS,
    { win, auxWins, BrowserWindow, dialog, send, createAuxWindow, quitAll }));
  win.on('closed', () => { win = null; });
  guardContents(win);
}

function showWindow(page) {
  if (lockWindows?.showIfLocked()) return;
  if (!win || win.isDestroyed()) { createWindow(); if (page) win.webContents.once('did-finish-load', () => send('nav', page)); return; }
  if (win.isMinimized()) win.restore();
  if (!offscreenSmoke) { win.show(); win.focus(); }
  if (page) send('nav', page);
}

// ---------------- modes ----------------
// Light mode: only the core keeps running; the GUI process exits completely.
function enterLightMode(boot = false) {
  if (!boot && lockWindows?.showIfLocked()) return;
  quitting = true;
  share?.stopAll();
  clearIpc?.();
  appLock?.saveActivity();
  clearCopiedSecret();
  termLog.closeAll();
  if (edits) edits.closeAll();
  core.disconnect();
  if (tray) { tray.destroy(); tray = null; }
  for (const w of BrowserWindow.getAllWindows()) w.destroy();
  app.quit();
}

const askQuit = async () => { if (offscreenSmoke || await confirmQuit(dialog, lastState)) quitAll(); };
async function quitAll() {
  devices?.closeAll();
  share?.stopAll();
  clearIpc?.();
  appLock?.saveActivity();
  clearCopiedSecret();
  termLog.closeAll();
  if (edits) edits.closeAll();
  if (quitting && !core.connected) { app.exit(0); return; }
  quitting = true;
  try { await core.shutdownCore(); } catch {}
  if (tray) { tray.destroy(); tray = null; }
  app.exit(0);
}

function applyLoginItem() {
  if (!app.isPackaged) return; // a dev run would register the bare Electron binary
  const on = !!store.data.settings.launchAtLogin;
  try {
    if (isWin) app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: ['--autostart'] });
    else app.setLoginItemSettings({ openAtLogin: on });
  } catch (err) { console.error('login item', err); }
}

// ---------------- tray ----------------
function trayImage(active) {
  if (isMac) {
    const img = nativeImage.createFromPath(path.join(ASSETS, active ? 'trayActiveTemplate.png' : 'trayTemplate.png'));
    img.setTemplateImage(true);
    return img;
  }
  return nativeImage.createFromPath(path.join(ASSETS, active ? 'tray-active.png' : 'tray.png'));
}

const STATUS_TEXT = { running: '运行中', starting: '连接中', reconnecting: '重连中', error: '出错', stopped: '已停止' };

function updateTray(force) {
  if (!tray) return;
  if (appLock?.locked) {
    if (!force && traySig === 'locked') return;
    traySig = 'locked';
    tray.setImage(trayImage(false));
    tray.setToolTip('Soleil 已锁定');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '解锁', click: () => showWindow() },
      { label: '退出', click: () => quitAll() },
    ]));
    return;
  }
  const tunnelAction = (method, params) => {
    if (!appLock?.checkIdle()) core.call(method, params).catch((err) => notify('隧道操作失败：' + err.message));
  };
  const confirmStopAll = async (count) => {
    const { response } = await dialog.showMessageBox({ type: 'warning', buttons: ['全部停止', '取消'], defaultId: 1, cancelId: 1,
      message: `停止全部 ${count} 条运行中的隧道？`, detail: '正在使用的连接会立即断开。隧道设置不变，之后可再次启动。' });
    if (response === 0) tunnelAction('tunnel.stopAll');
  };
  const st = new Map(((lastState && lastState.tunnels) || []).map((t) => [t.id, t]));
  const tunnels = store.data.tunnels;
  const rows = tunnels.map((t) => [t.id, t.name, (st.get(t.id) || {}).status || 'stopped']);
  const sig = JSON.stringify(rows);
  if (!force && sig === traySig) return;
  traySig = sig;
  const running = rows.filter((r) => r[2] === 'running').length;
  tray.setImage(trayImage(running > 0));
  tray.setToolTip(`Soleil — ${running} 条隧道运行中`);
  const items = [
    { label: `Soleil · ${running}/${tunnels.length} 条隧道运行中`, enabled: false },
    { type: 'separator' },
  ];
  for (const [id, name, status] of rows) {
    const on = status !== 'stopped' && status !== 'error';
    items.push({
      label: `${name || id}  —  ${STATUS_TEXT[status] || status}`,
      type: 'checkbox',
      checked: on,
      click: () => tunnelAction(on ? 'tunnel.stop' : 'tunnel.start', { id }),
    });
  }
  if (!tunnels.length) items.push({ label: '暂无隧道', enabled: false });
  items.push(
    { type: 'separator' },
    { label: '全部启动', enabled: tunnels.length > 0, click: () => tunnelAction('tunnel.startAll') },
    { label: '全部停止', enabled: running > 0, click: () => confirmStopAll(running) },
    { type: 'separator' },
    { label: '打开主窗口', click: () => showWindow() },
    { label: '新建终端…', click: () => showWindow('terminal') },
    ...(appLock?.settings().enabled ? [{ label: '立即锁定', click: () => appLock.lock() }] : []),
    { type: 'separator' },
    { label: '进入轻量模式', click: () => enterLightMode() },
    { label: '完全退出', click: () => askQuit() },
  );
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

function createTray() {
  if (tray) return;
  tray = new Tray(trayImage(false));
  if (isWin) tray.on('click', () => showWindow());
  updateTray(true);
}

function notify(msg) {
  if (appLock?.locked) return;
  if (win && !win.isDestroyed()) send('core:event', 'toast', { message: msg, kind: 'error' });
  else dialog.showErrorBox('Soleil', msg);
}

// ---------------- core events ----------------
function onCoreEvent(name, data) {
  switch (name) {
    case 'state':
      lastState = data;
      termLog.sessions('local', data.terms);
      send('core:event', name, data);
      updateTray(false);
      return;
    case 'term.data': {
      const buf = Buffer.from(data.data, 'base64');
      termLog.data('local', data.sid, buf);
      send('term:data', data.sid, buf);
      return;
    }
    case 'term.exit':
      termLog.close(`local/${data.sid}`);
      send('core:event', name, data);
      return;
    case 'secret.remember':
      store.setSecret(`h:${data.hostId}:${data.field}`, data.value);
      pushConfig().catch(() => {});
      cfgChanged();
      return;
    case 'knownhost.changed': cfgChanged(); return;
    case 'knownhost.added':
      store.addKnownHost(data.id, data.entry);
      cfgChanged();
      return;
    case 'remote.event': {
      // events of a remote machine's core, relayed by the local core
      const { id, name: ev, data: d } = data;
      if (ev === 'term.data') { const buf = Buffer.from(d.data, 'base64'); termLog.data(id, d.sid, buf); send('term:data', `${id}/${d.sid}`, buf); return; }
      if (ev === 'state') termLog.sessions(id, d && d.terms);
      if (ev === 'term.exit') termLog.close(`${id}/${d.sid}`);
      if (ev === 'prompt') { onCoreEvent('prompt', { ...d, target: id }); return; }
      if (ev === 'prompt.cancel') { pendingPrompts.delete(`${id}/${d.id}`); send('core:event', 'prompt.cancel', { ...d, target: id }); return; }
      send('core:event', name, data);
      return;
    }
    case 'prompt':
      pendingPrompts.set(`${data.target || 'local'}/${data.id}`, data);
      if (!appLock?.checkIdle()) { showWindow(); send('core:event', name, data); }
      return;
    case 'prompt.cancel':
      pendingPrompts.delete(`local/${data.id}`);
      send('core:event', name, data);
      return;
    default:
      send('core:event', name, data);
  }
}

let reconnectTimer = null;
function onCoreDisconnected() {
  for (const { id, target } of pendingPrompts.values()) send('core:event', 'prompt.cancel', { id, target });
  pendingPrompts.clear();
  leases.clear(); // the core released them (a restarted core hands out the same ids again)
  send('core:status', { up: false });
  if (quitting || reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    if (quitting) return;
    try {
      await core.ensure();
      await pushConfig();
      send('core:status', { up: true });
    } catch { onCoreDisconnected(); }
  }, 800);
}

// ---------------- MCP ----------------
// The core asks the GUI to make configuration changes that MCP clients request.
function checkRotationSession(epoch) {
  lockWindows.activeSession()();
  if (!Number.isSafeInteger(epoch) || epoch !== appLock.epoch) throw new Error('应用会话已结束，请重新操作');
}
async function onCoreRequest(method, params) {
  if (method === 'gui.rotationCheck' || method === 'gui.rdpCheck') { checkRotationSession(params.sessionEpoch); return true; }
  if (method === 'gui.cfg') {
    if (params.name === 'rotateHostKey') checkRotationSession(params.args?.[0]?.sessionEpoch);
    const r = store.op(params.name, params.args || []);
    await pushConfig(params.name === 'batchUpdateTunnels' ? tunnelBatchConfigOptions(r, params.args?.[1]) : undefined);
    cfgChanged();
    return r;
  }
  throw new Error(`未知请求 ${method}`);
}

function setupMenu() {
  if (!isMac) { Menu.setApplicationMenu(null); return; }
  if (appLock?.locked) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: app.name, submenu: [
      { label: '退出 Soleil', accelerator: 'Cmd+Q', click: () => askQuit() },
    ] }]));
    return;
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about', label: '关于 Soleil' },
        { type: 'separator' },
        { label: '设置…', accelerator: 'Cmd+,', click: () => { try { createAuxWindow('settings', {}, win); } catch {} } },
        ...(appLock?.settings().enabled ? [{ label: '立即锁定', accelerator: 'Cmd+Shift+L', click: () => appLock.lock() }] : []),
        { type: 'separator' },
        { role: 'hide', label: '隐藏 Soleil' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { label: '进入轻量模式', click: () => enterLightMode() },
        { label: '完全退出', accelerator: 'Cmd+Q', click: () => askQuit() },
      ],
    },
    { role: 'editMenu', label: '编辑' },
    {
      label: '显示',
      submenu: [
        { role: 'reload', label: '重新载入' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
    // no Cmd+W here: in the terminal it closes the current tab instead of the window
    { label: '窗口', submenu: [{ role: 'minimize', label: '最小化' }, { role: 'zoom', label: '缩放' }, { type: 'separator' }, { role: 'front', label: '前置全部窗口' }] },
  ]));
}

// ---------------- lifecycle ----------------
app.on('second-instance', () => showWindow());
app.on('activate', () => { if (!quitting) showWindow(); });

app.on('window-all-closed', () => {
  if (quitting || appLock?.locked) return;
  const action = store.data.settings.closeAction;
  if (action === 'light') enterLightMode();
  else if (action === 'quit') quitAll();
  else if (isMac && store.data.settings.hideDockInTray && app.dock) app.dock.hide();
});

app.on('will-quit', () => { store?.ssh?.close(); devices?.closeAll(); });
app.on('before-quit', (e) => {
  if (quitting) return;
  e.preventDefault();
  quitAll();
});

app.whenReady().then(async () => {
  if (offscreenSmoke && isMac) app.setActivationPolicy('accessory');
  store = new Store(app.getPath('userData'));
  store.watchSsh(err => err ? console.warn(err.message) : pushConfig().then(cfgChanged).catch(e => console.warn(e.message)));
  notebook = new Notebook(app.getPath('userData'), notebookCodec(app.isPackaged));
  if (legacyImport.reseal || isWin) { try { notebook.resealRaw(); } catch (err) { console.warn(err.message); } }
  share = createShareAccess({ store, clipboard, send, notebook });
  applyThemeSetting();
  nativeTheme.on('updated', updateWindowTheme);
  const touchId = isMac && !process.env.SSHDECK_SHOTS ? {
    available: () => systemPreferences.canPromptTouchID(),
    prompt: () => systemPreferences.promptTouchID('解锁 Soleil'),
  } : null;
  appLock = new AppLock(store, {
    touchId, activityFile: path.join(app.getPath('userData'), 'app-lock-activity.json'),
    onError: (err) => console.warn('保存应用锁活动状态失败', err.code),
  });
  lockWindows = protectWindows({
    app, BrowserWindow, ipcMain, lock: appLock, windowPalette, quit: quitAll, showDock: !offscreenSmoke, getLite: () => store.data.settings.ui?.lite === true,
    onState: (state) => {
      if (state.locked) { share.stopAll(); clearCopiedSecret(); clearIpc?.(); }
      setupMenu();
      updateTray(true);
    },
    onUnlocked: () => {
      showWindow();
      for (const data of pendingPrompts.values()) send('core:event', 'prompt', data);
    },
  });
  setInterval(() => appLock.checkIdle(), 1000).unref();
  powerMonitor.on('lock-screen', () => appLock.systemLock());
  core = new CoreLink({ userData: app.getPath('userData'), version: app.getVersion() });
  core.on('event', onCoreEvent);
  core.requestHandler = onCoreRequest;
  core.on('disconnected', onCoreDisconnected);
  edits = createEdits({
    app, dialog, shell, call: callTarget, lock: appLock, activeSession: lockWindows.activeSession,
    getEditor: () => store.data.settings.files.editor,
    // save notices go to the window the file was opened from
    notify: (message, kind, w) => {
      if (w && !w.isDestroyed()) w.webContents.send('core:event', 'edit.toast', { message, kind });
      else send('core:event', 'toast', { message, kind });
      send('core:event', 'edit.changed', {});
    },
  });
  try { fs.rmSync(previewDir(), { recursive: true, force: true }); } catch {}
  clearIpc = registerIpc({
    app, ipcMain: lockWindows.ipc, dialog, shell, clipboard, net,
    appLock, activeSession: lockWindows.activeSession,
    core, store, notebook, edits, termLog, pendingPrompts, share,
    getWindow: () => win, getState: () => lastState,
    senderWin, showWindow, createFilesWindow, createAuxWindow, openPdf,
    pushConfig, cfgChanged, applyLoginItem, enterLightMode, quitAll, rememberCopiedSecret,
    callWithLease: leases.callWithLease, retireLeaseResult: leases.retireResult, send,
    takeLegacyImport: () => { const r = legacyImport.imported ? legacyImport : null; legacyImport = { imported: false }; return r; },
  });
  devices = createDevices({ dir: app.getPath('userData'), core, hosts: () => store.data.hosts, dialog, send,
    vault: process.platform === 'linux' ? notebookCodec(app.isPackaged) : null });
  registerDeviceIpc(lockWindows.ipc, devices, senderWin, lockWindows.activeSession);
  setupMenu();
  powerMonitor.on('resume', () => { if (core.connected) core.call('net.wake').catch(() => {}); });

  const auto = launchedAtLogin();
  const mode = auto ? store.data.settings.loginMode : 'window';
  // Show the window while the core starts (on Windows this took seconds after an install and looked
  // like a hang); core calls from the window wait for the first configuration (CoreLink.gate).
  const starting = core.ensure().then(() => pushConfig());
  core.gate = starting.catch(() => {});
  if (mode !== 'light') {
    if (!offscreenSmoke) createTray();
    if (mode === 'window') createWindow();
    else if (isMac && store.data.settings.hideDockInTray && app.dock) app.dock.hide();
  }
  try {
    await starting;
  } catch (err) {
    dialog.showErrorBox('Soleil', `无法启动后台核心进程：${err.message}`);
  } finally {
    core.gate = null;
  }
  applyLoginItem();

  if (mode === 'light') {
    // The core now owns the tunnels; nothing else needs to stay in memory.
    setTimeout(() => enterLightMode(true), 300);
  }
});
