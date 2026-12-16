'use strict';

const path = require('node:path');

function lockShortcut(platform, input) {
  return input.type === 'keyDown' && input.code === 'KeyL' && input.shift && !input.alt && !input.isAutoRepeat
    && (platform === 'darwin' ? input.meta && !input.control : platform === 'win32' && input.control && !input.meta);
}

function protectWindows({ app, BrowserWindow, ipcMain, lock, windowPalette, onState, onUnlocked, quit, getLite = () => false, showDock = true, platform = process.platform }) {
  let screen = null;
  let lockedBefore = lock.locked;
  const restore = new Set();

  function show() {
    if (screen && !screen.isDestroyed()) { screen.show(); screen.focus(); return; }
    if (showDock && platform === 'darwin') app.dock?.show();
    screen = new BrowserWindow({
      width: 440, height: 365, resizable: false, minimizable: false, fullscreenable: false,
      backgroundColor: windowPalette().background, title: 'Soleil', show: false,
      webPreferences: {
        contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false,
        preload: path.join(__dirname, 'preload-lock.js'),
      },
    });
    screen.kind = 'lock';
    screen.setMenuBarVisibility(false);
    screen.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    screen.webContents.on('will-navigate', (event) => event.preventDefault());
    screen.on('close', (event) => { if (lock.locked) event.preventDefault(); });
    screen.on('closed', () => { screen = null; });
    screen.once('ready-to-show', () => { if (lock.locked) screen.show(); });
    screen.loadFile(path.join(__dirname, '..', 'renderer', 'lock.html'));
  }

  function hide(w) {
    if (w.isDestroyed() || w === screen) return;
    if (w.isVisible()) restore.add(w);
    w.webContents.closeDevTools();
    w.setContentProtection(true);
    w.setSkipTaskbar(true);
    w.hide();
  }

  app.on('browser-window-created', (_event, w) => {
    const wc = w.webContents;
    wc.on('before-input-event', (event, input) => {
      if (w === screen) return;
      if (!lock.activity() || (lockShortcut(platform, input) && lock.lock())) event.preventDefault();
    });
    wc.on('before-mouse-event', (event) => {
      if (w !== screen && !lock.activity()) event.preventDefault();
    });
    wc.on('devtools-opened', () => { if (lock.locked) wc.closeDevTools(); });
    w.on('show', () => { if (lock.locked) hide(w); });
    w.on('closed', () => restore.delete(w));
  });

  lock.on('change', (state) => {
    onState(state);
    if (state.locked === lockedBefore) return;
    lockedBefore = state.locked;
    const windows = BrowserWindow.getAllWindows();
    if (state.locked) {
      const visible = windows.some((w) => w.isVisible() && !w.isMinimized());
      for (const w of windows) hide(w);
      if (visible) show();
    } else {
      const old = screen;
      for (const w of windows) {
        if (w === old || w.isDestroyed()) continue;
        w.setSkipTaskbar(false);
        w.setContentProtection(false);
        if (restore.has(w)) w.show();
      }
      restore.clear();
      onUnlocked();
      if (old && !old.isDestroyed()) old.destroy();
    }
  });

  function checkUnlocked(sender) {
    if (lock.checkIdle() || sender === screen?.webContents) throw new Error('应用已锁定');
  }

  function screenHandle(channel, fn) {
    ipcMain.handle('lock-screen:' + channel, (event, ...args) => {
      if (!lock.locked || event.sender !== screen?.webContents || event.senderFrame !== event.sender.mainFrame) {
        throw new Error('锁屏操作无效');
      }
      return fn(...args);
    });
  }
  screenHandle('status', () => ({ ...lock.view(), lite: getLite() }));
  screenHandle('password', (value) => lock.unlock(value));
  screenHandle('touch', () => lock.unlockTouch());
  screenHandle('quit', () => { setTimeout(quit, 50); return true; });

  function activeSession() {
    const epoch = lock.epoch;
    return () => {
      if (lock.checkIdle() || epoch !== lock.epoch) throw new Error('应用已锁定，请重新操作');
    };
  }

  return {
    syncLite() {
      if (screen && !screen.isDestroyed()) screen.webContents.send('lock-screen:lite', getLite());
    },
    showIfLocked() {
      if (!lock.checkIdle()) return false;
      show();
      return true;
    },
    reveal(w) {
      if (!lock.checkIdle()) w.show();
      else { restore.add(w); hide(w); show(); }
    },
    ipc: {
      handle(channel, fn) {
        ipcMain.handle(channel, (event, ...args) => {
          checkUnlocked(event.sender);
          const recheck = activeSession();
          const result = fn(event, ...args);
          if (!result?.then) return result;
          return Promise.resolve(result).then(
            (value) => { recheck(); return value; },
            (error) => { recheck(); throw error; },
          );
        });
      },
    },
    activeSession,
  };
}

module.exports = { protectWindows, lockShortcut };
