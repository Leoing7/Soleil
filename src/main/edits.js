'use strict';
// Editing remote files with an editor on this computer: the file is downloaded to a temporary
// folder and opened there; every time it is saved it goes back to the server. If the server's copy
// changed since it was downloaded, the user decides first. Files opened as root (sudo) ask before
// each upload.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

// The name of the local copy: the remote name without characters that are special to a file system
// or, on Windows, to cmd.exe (the name comes from the server).
const copyName = (remote) => path.posix.basename(remote).replace(/[\\/:*?"<>|%!^&\x00-\x1f]/g, '_') || 'file';
const EXECUTABLE_EXTENSIONS = new Set([
  'exe', 'bat', 'cmd', 'com', 'msi', 'msp', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh',
  'ps1', 'psm1', 'hta', 'scr', 'pif', 'lnk', 'reg', 'cpl', 'inf', 'msc', 'jar',
  'url', 'scf', 'appref-ms', 'application', 'appx', 'msix', 'appxbundle', 'msixbundle',
  'appinstaller', 'wsc', 'ws', 'gadget', 'settingcontent-ms',
  'app', 'command', 'tool', 'terminal', 'workflow', 'action', 'inetloc', 'webloc',
  'scpt', 'applescript', 'fileloc', 'dmg', 'pkg', 'sh', 'bash', 'zsh', 'csh', 'ksh', 'desktop',
  'py', 'pyw', 'rb', 'pl', 'lua', 'tcl',
]);
const EDITOR_GUIDANCE = '请用「原地快改」编辑此文件，或在「设置 → 文件 → 编辑器」中指定文本编辑器。';

function editCopyName(remote, editor) {
  const name = copyName(remote);
  if (editor) return name;
  // Windows ignores trailing spaces and dots when resolving a file name.
  const trimmed = name.replace(/[ .]+$/, '');
  const dot = trimmed.lastIndexOf('.');
  if (dot !== -1 && EXECUTABLE_EXTENSIONS.has(trimmed.slice(dot + 1).toLowerCase())) throw new Error(EDITOR_GUIDANCE);
  // Use only the system's plain-text association. The edit session keeps the original remote path.
  return /\.txt$/i.test(name) ? name : 'remote-file.txt';
}

// How to start the configured editor on `file`: { cmd, args, shell }. On Windows an editor that is
// not an .exe (code, a .cmd script, or a command line with options) runs through cmd.exe, which
// gets one command line: the file goes in double quotes there, since Node joins shell arguments
// unquoted (a space would split the path, an & would start another command).
function editorLaunch(ed, file, platform = process.platform, exists = fs.existsSync) {
  if (platform === 'darwin' && /\.app\/?$/.test(ed)) return { cmd: 'open', args: ['-a', ed, file], shell: false };
  if (platform !== 'win32' || /\.exe$/i.test(ed)) return { cmd: ed, args: [file], shell: false };
  // a bare path with spaces (…\Microsoft VS Code\bin\code.cmd) is quoted too; anything else is the
  // user's own command line
  const cmdline = /\s/.test(ed) && !ed.startsWith('"') && exists(ed) ? `"${ed}"` : ed;
  return { cmd: `${cmdline} "${file}"`, args: [], shell: true };
}

function createEdits({ app, dialog, shell, call, getEditor, notify, lock, activeSession = () => () => {} }) {
  const root = path.join(app.getPath('userData'), 'edit');
  const sessions = new Map();
  const pendingConfirmations = new Set();
  const deferred = new Map();
  const lockedPrompt = new Error('应用已锁定');
  lock?.on('change', (state) => {
    if (state.locked) {
      for (const control of pendingConfirmations) control.abort();
      return;
    }
    for (const [s, w] of deferred) setTimeout(() => upload(s, w), 0);
    deferred.clear();
  });
  // what an earlier run left behind (this app's own temporary copies)
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}

  function openWith(file) {
    const ed = String(getEditor() || '').trim();
    if (!ed) {
      if (!/\.txt$/i.test(path.basename(file))) throw new Error(EDITOR_GUIDANCE);
      return shell.openPath(file).then((err) => { if (err) throw new Error(`无法打开：${err}`); });
    }
    return new Promise((resolve, reject) => {
      const { cmd, args, shell: viaShell } = editorLaunch(ed, file);
      const p = spawn(cmd, args, { detached: true, stdio: 'ignore', shell: viaShell });
      p.once('error', (err) => reject(new Error(`无法启动编辑器 ${ed}：${err.message}`)));
      p.once('spawn', () => { p.unref(); resolve(); });
    });
  }

  async function confirm(win, options, recheck) {
    try { recheck(); } catch { throw lockedPrompt; }
    const control = new AbortController();
    pendingConfirmations.add(control);
    let answer;
    let failure;
    try {
      const opts = { ...options, signal: control.signal };
      answer = win && !win.isDestroyed?.() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    } catch (err) { failure = err; }
    finally { pendingConfirmations.delete(control); }
    try { recheck(); } catch { throw lockedPrompt; }
    if (failure) throw failure;
    return answer.response === 0;
  }

  async function upload(s, win) {
    if (!sessions.has(s.id)) return;
    if (s.busy) { s.again = true; return; }
    s.busy = true;
    try {
      const st = fs.statSync(s.local);
      if (st.mtimeMs === s.localMtime) return;
      const recheck = activeSession();
      let confirmed = false;
      if (s.sudo) {
        const accepted = await confirm(win, { type: 'question', buttons: ['上传', '跳过'], defaultId: 0, cancelId: 1, title: '以 root 身份写入', message: `以 root 身份把修改写入 ${s.remote}？`, detail: `${s.hostName}` }, recheck);
        if (!accepted) { s.localMtime = st.mtimeMs; return; }
        confirmed = true;
      }
      const cur = await call(s.target, 'sftp.stat', { hostId: s.hostId, path: s.remote, sudo: s.sudo }).catch(() => null);
      if (cur && s.remoteMtime && Math.abs(cur.mtime - s.remoteMtime) > 0 && cur.mtime !== s.remoteMtime) {
        const accepted = await confirm(win, {
          type: 'warning', buttons: ['覆盖服务器上的文件', '本次不上传'], defaultId: 1, cancelId: 1,
          title: '服务器上的文件已变化', message: `${path.basename(s.remote)} 在服务器上被修改过`,
          detail: `打开后服务器上的版本已更新（${new Date(cur.mtime * 1000).toLocaleString('zh-CN', { hour12: false })}）。覆盖会丢失那次修改。`,
        }, recheck);
        if (!accepted) { s.localMtime = st.mtimeMs; return; }
        confirmed = true;
      }
      if (!sessions.has(s.id)) return;
      if (confirmed) {
        try { recheck(); } catch { throw lockedPrompt; }
      }
      const r = await call(s.target, 'sftp.putFile', { hostId: s.hostId, local: s.local, path: s.remote, sudo: s.sudo, source: 'editor' });
      s.localMtime = st.mtimeMs;
      s.remoteMtime = r && r.mtime ? r.mtime : s.remoteMtime;
      s.saves++;
      s.savedAt = Date.now();
      notify(`已保存到服务器：${path.basename(s.remote)}`, 'ok', win);
    } catch (err) {
      if (err === lockedPrompt) {
        if (lock?.locked) deferred.set(s, win);
        else s.again = true;
        return;
      }
      notify(`上传 ${path.basename(s.remote)} 失败：${String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, 'error', win);
    } finally {
      s.busy = false;
      if (s.again) { s.again = false; setTimeout(() => upload(s, win), 300); }
    }
  }

  return {
    async open(target, hostId, remote, opts, win) {
      if (target && target !== 'local') throw new Error('本地编辑仅支持本机直接连接的主机');
      const recheck = activeSession();
      recheck();
      const existing = [...sessions.values()].find((x) => x.hostId === hostId && x.remote === remote && !!x.sudo === !!opts.sudo);
      if (existing) { await openWith(existing.local); return { id: existing.id, local: existing.local, again: true }; }
      const name = editCopyName(remote, String(getEditor() || '').trim());
      const id = crypto.randomBytes(6).toString('hex');
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const local = path.join(dir, name);
      let got;
      try {
        got = await call(target, 'sftp.getFile', { hostId, path: remote, local, sudo: !!opts.sudo });
        recheck();
      } catch (err) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
        throw err;
      }
      const s = { id, target: 'local', hostId, hostName: opts.hostName || '', remote, local, sudo: !!opts.sudo, remoteMtime: got.mtime, localMtime: fs.statSync(local).mtimeMs, saves: 0, savedAt: 0, busy: false, again: false, timer: null };
      sessions.set(id, s);
      // polling the path survives editors that save by writing a new file and renaming it
      fs.watchFile(local, { interval: 800 }, (cur) => {
        if (!cur.mtimeMs || cur.mtimeMs === s.localMtime) return;
        clearTimeout(s.timer);
        s.timer = setTimeout(() => upload(s, win), 400);
      });
      try { await openWith(local); } catch (err) { this.close(id); throw err; }
      return { id, local };
    },
    list() { return [...sessions.values()].map((s) => ({ id: s.id, hostId: s.hostId, remote: s.remote, local: s.local, sudo: s.sudo, saves: s.saves, savedAt: s.savedAt })); },
    close(id) {
      const s = sessions.get(id);
      if (!s) return false;
      sessions.delete(id);
      deferred.delete(s);
      fs.unwatchFile(s.local);
      clearTimeout(s.timer);
      try { fs.rmSync(path.dirname(s.local), { recursive: true, force: true }); } catch {}
      return true;
    },
    closeAll() { for (const id of [...sessions.keys()]) this.close(id); },
  };
}

module.exports = { createEdits, editorLaunch, copyName };
