// @ts-check
import { contextMenu, errMsg, errToast, toast, promptBox, confirmBox } from '../ui.js';
import { S, cfgOf, coreFor, featuresOf, hostLabel } from '../store.js';
import { bookmarks, recent, addRecent, setBookmark, isBookmarked } from '../places.js';
import { lineText, cellPos, bufferText } from './terminal-search.js';

const deck = window.deck;
const hostOf = (v) => (cfgOf(v.target)?.hosts || []).find((x) => x.id === v.hostId);
const call = (v, method, params) => coreFor(v.target, method, params);
const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const newFeatures = (v) => { const f = featuresOf(v.target); return !f || f.includes('term.v4'); };

// ---------- paths printed in the terminal ----------
const PATH_RE = /(?:^|[\s'"(=:[])((?:~|\.{1,2})?\/(?!\/)[^\s'"()<>|;,`]*[^\s'"()<>|;,.:`\]]|[\w.-]+\/[\w./@+-]*[\w@+-])(?::\d+(?::\d+)?)?/g;

export function linkProvider(v) {
  return {
    provideLinks(y, cb) {
      const term = v.term;
      const row = y - 1;
      const line = term.buffer.active.getLine(row);
      if (!line || line.isWrapped || v.status !== 'open') { cb(undefined); return; }
      const t = lineText(term, row);
      const links = [];
      for (const m of t.text.matchAll(PATH_RE)) {
        const p = m[1];
        if (!p || p.length < 2 || /^[\w.-]+:\/\//.test(t.text.slice(m.index, m.index + m[0].length + 3))) continue;
        if (/^\d+(\.\d+)*\/\d/.test(p)) continue; // 1/2, 10.0/24 ...
        const start = m.index + m[0].indexOf(p);
        const a = t.cells[start]; const b = t.cells[start + p.length - 1];
        if (a === undefined || b === undefined) continue;
        const pa = cellPos(term, row, a); const pb = cellPos(term, row, b);
        links.push({
          range: { start: { x: pa.col + 1, y: pa.row + 1 }, end: { x: pb.col + 1, y: pb.row + 1 } },
          text: p,
          decorations: { pointerCursor: true, underline: true },
          activate: (e) => pathMenu(v, p, e),
        });
      }
      cb(links.length ? links : undefined);
    },
  };
}

async function resolvePath(v, p) {
  if (p.startsWith('/')) return p;
  if (p === '~' || p.startsWith('~/')) {
    const home = await call(v, 'sftp.home', { hostId: v.hostId });
    return p === '~' ? home : `${home.replace(/\/$/, '')}/${p.slice(2)}`;
  }
  const cwd = await currentDir(v, true);
  if (!cwd) throw new Error('无法得知终端的当前目录');
  const parts = `${cwd}/${p}`.split('/');
  const out = [];
  for (const x of parts) { if (!x || x === '.') continue; if (x === '..') out.pop(); else out.push(x); }
  return `/${out.join('/')}`;
}

async function pathMenu(v, p, e) {
  let full; let st;
  try {
    full = await resolvePath(v, p);
    st = await call(v, 'sftp.stat', { hostId: v.hostId, path: full });
  } catch (err) { toast(`${p}：${errMsg(err)}`, 'error'); return; }
  const dir = st.type === 'd';
  const parentDir = full.replace(/\/[^/]*$/, '') || '/';
  contextMenu(e.clientX, e.clientY, [
    { label: dir ? '在文件窗口打开' : '在文件窗口打开所在文件夹', icon: 'folder', onClick: () => deck.invoke('app:openFilesWindow', { target: v.target, hostId: v.hostId, path: dir ? full : parentDir }) },
    !dir ? { label: '下载', icon: 'download', onClick: () => downloadPath(v, full) } : null,
    !dir ? { label: '在日志窗口查看', icon: 'logs', onClick: () => deck.invoke('app:openWindow', 'logview', { target: v.target, hostId: v.hostId, path: full }) } : null,
    dir ? { label: '进入此目录', icon: 'terminal', onClick: () => call(v, 'term.write', { sid: v.sid, data: `cd ${shq(full)}\r`, source: 'snippet' }).catch(errToast) } : null,
    { label: '复制完整路径', icon: 'copy', onClick: () => deck.invoke('clip:write', full).then(() => toast('已复制', 'ok')) },
  ]);
}

async function downloadPath(v, full) {
  const dir = S.local.cfg?.settings?.downloadDir || S.info.downloads;
  try {
    if (v.target !== 'local') await deck.core('remote.relayDownload', { id: v.target, hostId: v.hostId, paths: [full], localDir: dir });
    else await call(v, 'sftp.download', { hostId: v.hostId, paths: [full], localDir: dir, verify: !!S.local.cfg?.settings?.files?.verify });
    toast(`开始下载到 ${dir}`, 'info', { label: '打开文件夹', onClick: () => deck.invoke('app:openPath', dir) });
  } catch (err) { errToast(err); }
}

// The shell's current folder (tmux, OSC 7 or the process marked with LC_SSHDECK); null if unknown.
async function currentDir(v, quiet) {
  if (v.status !== 'open' || !newFeatures(v)) return null;
  try {
    const r = await call(v, 'term.cwd', { sid: v.sid });
    if (r && r.path) { addRecent(v.target, v.hostId, r.path); return r.path; }
  } catch (err) { if (!quiet) errToast(err); }
  return null;
}

export async function changeDirectory(v, directory) {
  // PTYs can act on control bytes before the shell sees its quoted argument.
  // eslint-disable-next-line no-control-regex
  if (v.status !== 'open' || /[\x00-\x1f\x7f-\x9f]/.test(directory)) throw new Error('无法在当前终端进入此目录');
  await call(v, 'term.write', { sid: v.sid, data: 'cd -- ' + shq(directory) + '\r', source: 'snippet' });
}

export async function openCwd(v) {
  const cwd = await currentDir(v);
  if (!cwd) toast('无法得知终端的当前目录（服务器可能不接受 LC_* 环境变量），已打开主目录', 'info');
  deck.invoke('app:openFilesWindow', { target: v.target, hostId: v.hostId, path: cwd || '' }).catch(errToast);
}

export async function dropUpload(v, paths) {
  if (!paths.length || v.status !== 'open') return;
  let dir = await currentDir(v, true);
  if (!dir) {
    dir = await promptBox({ title: '上传到', label: '无法得知终端的当前目录，请填写服务器上的目标文件夹', value: '' });
    if (!dir) return;
  }
  const ok = await confirmBox({ title: '上传', message: `把 ${paths.length === 1 ? paths[0].split(/[\\/]/).pop() : `${paths.length} 项`}上传到 ${hostLabel(hostOf(v))}:${dir}？`, okText: '上传' });
  if (!ok) return;
  try {
    if (v.target !== 'local') await deck.core('remote.relayUpload', { id: v.target, hostId: v.hostId, paths, remoteDir: dir });
    else await call(v, 'sftp.upload', { hostId: v.hostId, paths, remoteDir: dir, verify: !!S.local.cfg?.settings?.files?.verify });
    toast(`正在上传到 ${dir}`, 'info');
  } catch (err) { errToast(err); }
}

export async function exportOutput(v) {
  try {
    const f = await deck.invoke('term:export', hostLabel(hostOf(v)), bufferText(v.term));
    if (f) toast('已导出', 'ok', { label: '显示', onClick: () => deck.invoke('app:showItem', f) });
  } catch (err) { errToast(err); }
}

// ---------- places (bookmarks, recent folders) ----------
export async function placesMenu(v, anchor) {
  const r = anchor.getBoundingClientRect();
  const marks = bookmarks(v.target, v.hostId);
  const rec = recent(v.target, v.hostId).filter((x) => !marks.includes(x)).slice(0, 8);
  const cd = (p) => call(v, 'term.write', { sid: v.sid, data: `cd ${shq(p)}\r`, source: 'snippet' }).then(() => v.term.focus()).catch(errToast);
  /** @type {import('../ui.js').MenuItems} */
  const items = [];
  for (const p of marks) items.push({ label: p, icon: 'book', onClick: () => cd(p) });
  if (marks.length && rec.length) items.push('-');
  for (const p of rec) items.push({ label: p, icon: 'history', onClick: () => cd(p) });
  if (!items.length) items.push({ label: '暂无收藏或最近目录', disabled: true, onClick: () => {} });
  items.push('-', {
    label: '收藏当前目录', icon: 'plus', onClick: async () => {
      const cwd = await currentDir(v);
      if (!cwd) { toast('无法得知当前目录', 'error'); return; }
      if (isBookmarked(v.target, v.hostId, cwd)) { toast('已在收藏中'); return; }
      setBookmark(v.target, v.hostId, cwd, true).then(() => toast(`已收藏 ${cwd}`, 'ok')).catch(errToast);
    },
  });
  contextMenu(r.left, r.bottom + 4, items, anchor);
}
