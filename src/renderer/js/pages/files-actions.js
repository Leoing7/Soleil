// @ts-check
import { shakeElement } from '../motion.js';
import { h, icon, clear, btn, iconBtn, select, modal, confirmBox, promptBox, contextMenu, toast, errToast, errMsg, bytes, permString, field, input, checkbox, seg } from '../ui.js';
import { S, hostById, hostLabel, cfgOf, coreFor, api, featuresOf } from '../store.js';
import { join, parent, baseName, entryName, isDir, canChmod, LINK_CHMOD_UNSUPPORTED, call, sudoP, v4, canSize, OLD_CORE } from './files-path.js';
import { fileIconSpec } from './files-icons.js';
import { canInlineEdit, filePreviewKind, openRemotePreview } from './files-inline-edit.js';

const deck = window.deck;
const verifyOn = () => !!S.local.cfg?.settings?.files?.verify;
const ext = (n) => { const m = String(n).toLowerCase().match(/\.([a-z0-9]+)$/); return m ? m[1] : ''; };
const ARCHIVE = /\.(zip|tar|tar\.gz|tgz|tar\.bz2|tbz2?|tar\.xz|txz)$/i;
const supports = (at, feature) => at.target === 'local' || !!featuresOf(at.target)?.includes(feature);
const canSymlink = (at) => supports(at, 'sftp.symlink');
const newFilePart = (raw) => {
  const checked = entryName(raw);
  // eslint-disable-next-line no-control-regex
  if ('name' in checked && /[\\\x00-\x1f\x7f-\x9f]/.test(checked.name)) return { error: '名称不能包含反斜线或控制字符' };
  return checked;
};
// In root mode every change is confirmed first.
async function rootOk(at, what) {
  if (!at.sudo) return true;
  return confirmBox({ title: '以 root 身份操作', message: `以 root 身份${what}？`, okText: '继续', danger: true });
}

export function fileActions({ activeTab, edits, load, refreshSizes, open, openTab, newWindow, selected }) {
  // ---------- where an action applies ----------
  // Taken when the action starts: while a confirm box, prompt or file dialog is open the listing can
  // move to another folder (a load that was already on its way) or another tab can come to the front.
  const here = (tab = activeTab()) => ({ tab, target: tab.target, hostId: tab.hostId, dir: tab.path, sudo: !!tab.sudo });
  const callAt = (at, method, params) => coreFor(at.target, method, { hostId: at.hostId, ...(at.sudo ? { sudo: true } : {}), ...params });
  // Show the result of a change, if the tab still shows that host.
  const reloadAt = (at) => { if (at.tab.hostId === at.hostId) load(undefined, at.tab); };

  // ---------- transfers ----------
  function downloadDir() { return S.local.cfg?.settings?.downloadDir || S.info.downloads; }

  // opts.pack: folders packed into one tar.gz on the server (much faster for many small files)
  async function download(entries, ask, at = here(), opts = {}) {
    if (!entries.length || !at.hostId) return;
    const paths = entries.map((e) => join(at.dir, e.name));
    let dir = downloadDir();
    if (ask) { dir = await deck.invoke('dlg:openDir', { title: '下载到…', defaultPath: dir }); if (!dir) return; }
    const x = v4(at.tab) ? { verify: verifyOn(), pack: !!opts.pack, ...(at.sudo ? { sudo: true } : {}) } : {};
    try {
      if (at.target !== 'local') await deck.core('remote.relayDownload', { id: at.target, hostId: at.hostId, paths, localDir: dir, ...x });
      else await callAt(at, 'sftp.download', { paths, localDir: dir, ...x });
      toast(`开始下载到 ${dir}`, 'info', { label: '打开文件夹', onClick: () => deck.invoke('app:openPath', dir) });
    } catch (err) { errToast(err); }
  }

  async function upload(paths, at = here(), opts = {}) {
    if (!paths || !paths.length || !at.hostId) return;
    if (!(await rootOk(at, `上传 ${paths.length} 项到 ${at.dir}`))) return;
    const x = v4(at.tab) ? { verify: verifyOn(), pack: !!opts.pack, ...(at.sudo ? { sudo: true } : {}) } : {};
    try {
      if (at.target !== 'local') await deck.core('remote.relayUpload', { id: at.target, hostId: at.hostId, paths, remoteDir: at.dir, ...x });
      else await callAt(at, 'sftp.upload', { paths, remoteDir: at.dir, ...x });
    } catch (err) { errToast(err); }
  }

  // ---------- file operations ----------
  // null when the prompt was cancelled or the name is not usable (the reason is shown).
  const askName = async (options) => {
    const raw = await promptBox(options);
    if (raw === null || (!raw.trim() && !options.value)) return null;
    if (options.value && raw === options.value) return raw; // unchanged, even with odd spacing
    const checked = entryName(raw);
    if ('error' in checked) { toast(checked.error, 'error'); return null; }
    return checked.name;
  };

  async function mkdir(at = here()) {
    const name = await askName({ title: '新建文件夹', label: `在 ${at.dir} 下新建`, value: '' });
    if (!name) return;
    if (!(await rootOk(at, `新建文件夹 ${join(at.dir, name)}`))) return;
    try { await callAt(at, 'sftp.mkdir', { path: join(at.dir, name) }); reloadAt(at); } catch (err) { errToast(err); }
  }

  async function rename(e, at = here()) {
    const name = await askName({ title: '重命名', label: e.name, value: e.name });
    if (!name || name === e.name) return;
    if (!(await rootOk(at, `把 ${e.name} 重命名为 ${name}`))) return;
    try { await callAt(at, 'sftp.rename', { from: join(at.dir, e.name), to: join(at.dir, name) }); reloadAt(at); } catch (err) { errToast(err); }
  }

  async function remove(entries, at = here()) {
    if (!entries.length) return;
    const paths = entries.map((e) => join(at.dir, e.name));
    const dirs = entries.filter(isDir).length;
    const ok = await confirmBox({
      title: at.sudo ? '以 root 身份删除' : '删除', danger: true, okText: '删除',
      message: `${at.sudo ? '以 root 身份' : ''}从服务器永久删除 ${entries.length === 1 ? `「${paths[0]}」` : `${at.dir} 下的 ${entries.length} 项`}${dirs ? '（含文件夹内全部内容）' : ''}？此操作不可撤销。`,
    });
    if (!ok) return;
    try { await callAt(at, 'sftp.remove', { paths }); reloadAt(at); } catch (err) { errToast(err); reloadAt(at); }
  }

  async function copyPaths(entries, at = here()) {
    if (!entries.length) return;
    try {
      await deck.invoke('clip:write', entries.map((entry) => join(at.dir, entry.name)).join('\n'));
      toast('已复制', 'ok');
    } catch (err) { errToast(err); }
  }

  let pendingQuickLook = null;
  async function quickLook(entry, wrap) {
    const at = here();
    if (pendingQuickLook?.entry === entry && pendingQuickLook.tab === at.tab) return;
    const request = { entry, tab: at.tab };
    const isCurrent = () => pendingQuickLook === request &&
      at.tab === activeTab() && at.tab.hostId === at.hostId && at.tab.path === at.dir &&
      at.tab.sel.size === 1 && at.tab.sel.has(entry.name) &&
      wrap === document.activeElement && !!wrap.getClientRects().length && !document.querySelector('.modal-back, .menu');
    pendingQuickLook = request;
    try { await preview(entry, at, { wrap, isCurrent }); }
    finally { if (pendingQuickLook === request) pendingQuickLook = null; }
  }

  async function preview(e, at = here(), quick = null) {
    const kind = filePreviewKind(e);
    if (!kind || (quick && (ext(e.name) === 'parquet' || ['ft-bin', 'ft-arc'].includes(fileIconSpec(e).cls)))) {
      if (quick) toast('该文件不支持预览', 'info');
      return;
    }
    await openRemotePreview({ target: at.target, hostId: at.hostId, path: join(at.dir, e.name), entry: e, sudo: at.sudo,
      wrap: quick?.wrap, isCurrent: quick?.isCurrent, strict: !!quick && at.tab.via === 'sftp', onSaved: () => reloadAt(at) });
  }

  const KIND = (e) => (isDir(e) ? (e.type === 'l' ? '文件夹链接' : '文件夹') : e.type === 'l' ? '链接' : '文件');
  const exact = (n) => `${n.toLocaleString('en-US')} 字节`;

  // 「显示简介」: sizes of folders are counted on the server.
  function info(entries) {
    if (!entries.length) return;
    const tab = activeTab();
    const one = entries.length === 1 ? entries[0] : null;
    const sizeEl = h('b', '计算中…');
    const countEl = h('b', '—');
    const rows = one ? [
      ['名称', h('b', one.name)],
      ['位置', h('b.mono', tab.path)],
      ['类型', h('b', KIND(one))],
      one.type === 'l' && one.link ? ['指向', h('b.mono', one.link)] : null,
      ['大小', sizeEl],
      isDir(one) ? ['包含', countEl] : null,
      ['修改时间', h('b', one.mtime ? new Date(one.mtime * 1000).toLocaleString() : '—')],
      ['权限', h('b.mono', `${permString(one.mode, one.type)}  ${(one.mode & 0o7777).toString(8).padStart(4, '0')}`)],
    ] : [
      ['已选', h('b', `${entries.length} 项（${entries.filter(isDir).length} 个文件夹）`)],
      ['位置', h('b.mono', tab.path)],
      ['大小', sizeEl],
      ['包含', countEl],
    ];
    modal({ title: one ? one.name : `${entries.length} 项`, size: 'narrow', body: h('div.kv.info-kv', ...rows.filter(Boolean).map(([k, v]) => h('div', h('span', k), v))), actions: [{ label: '关闭', kind: 'primary' }] });
    const { sizes, hostId, path: dir } = tab;
    const sudo = sudoP(tab);
    const sizable = canSize(tab);
    (async () => {
      let b = 0; let files = 0; let dirs = 0; let partial = false; let err = null;
      for (const e of entries) {
        if (!isDir(e)) { b += e.size; files++; continue; }
        if (!sizable) { err = OLD_CORE; continue; }
        const p = join(dir, e.name);
        try {
          const r = await call(tab, 'sftp.du', { hostId, path: p, ...sudo });
          sizes.set(p, r);
          b += r.bytes; files += r.files; dirs += r.dirs + (one ? 0 : 1); partial = partial || !!r.partial;
        } catch (x) { err = errMsg(x); }
      }
      sizeEl.textContent = err && !b ? err : `${bytes(b)}（${exact(b)}）${partial ? ' · 文件过多，仅统计了一部分' : ''}`;
      countEl.textContent = `${files.toLocaleString('en-US')} 个文件${dirs ? `，${dirs.toLocaleString('en-US')} 个文件夹` : ''}`;
      if (tab === activeTab()) refreshSizes();
    })();
  }

  // ---------- permissions, archives, other hosts ----------
  function chmod(entries, at = here()) {
    if (!entries.length) return;
    const targets = entries.filter(canChmod);
    if (!targets.length) { toast(LINK_CHMOD_UNSUPPORTED); return; }
    if (!v4(at.tab)) return;
    const skipped = entries.length - targets.length;
    const mask = 0o7777;
    const modes = targets.map((entry) => entry.mode & mask);
    const all = modes.reduce((common, mode) => common & mode, mask);
    const any = modes.reduce((union, mode) => union | mode, 0);
    let exactMode = null;
    let enabled = 0;
    let disabled = 0;
    const modeFor = (mode) => exactMode ?? ((mode | enabled) & ~disabled);
    const octal = input({ value: '', placeholder: '权限值不同', mono: true, style: { width: '110px' } });
    const boxes = [];
    const grid = h('div.perm-grid', h('span'), h('b', '读'), h('b', '写'), h('b', '执行'));

    function syncBoxes() {
      const common = modeFor(all);
      const union = modeFor(any);
      for (const [bit, cb] of boxes) {
        cb.checked = !!(common & bit);
        cb.indeterminate = (common & bit) !== (union & bit);
      }
    }

    function sync() {
      syncBoxes();
      const common = modeFor(all);
      octal.value = common === modeFor(any) ? common.toString(8).padStart(4, '0') : '';
    }

    /** @type {[string, number][]} */
    const permissionGroups = [['所有者', 6], ['所属组', 3], ['其他人', 0]];
    for (const [who, shift] of permissionGroups) {
      grid.append(h('span', who));
      for (const b of [4, 2, 1]) {
        const bit = b << shift;
        const cb = h('input', { type: 'checkbox', onchange: () => {
          if (exactMode !== null) exactMode = cb.checked ? exactMode | bit : exactMode & ~bit;
          else if (cb.checked) { enabled |= bit; disabled &= ~bit; }
          else { disabled |= bit; enabled &= ~bit; }
          sync();
        } });
        boxes.push([bit, cb]);
        grid.append(h('label.perm-cell', cb));
      }
    }
    octal.addEventListener('input', () => {
      if (octal.value && !/^[0-7]{3,4}$/.test(octal.value)) return;
      exactMode = octal.value ? parseInt(octal.value, 8) : null;
      syncBoxes();
    });
    sync();
    const label = targets.length === 1 ? targets[0].name : `${targets.length} 项`;
    const rec = targets.some(isDir) ? checkbox('同时修改其中所有文件和文件夹', false) : null;
    const controls = [octal, ...boxes.map(([, box]) => box), ...(rec ? [rec.input] : [])];
    let submitting = false;
    modal({
      title: `修改权限 · ${label}`, size: 'narrow',
      body: h('div.form', grid, field('八进制', octal), rec, skipped ? h('p.hint', `已跳过 ${skipped} 个软链接。`) : null),
      actions: [{ label: '取消' }, { label: '修改', kind: 'primary', onClick: async () => {
        if (submitting) return false;
        const value = octal.value;
        const mixed = !value && modeFor(all) !== modeFor(any);
        if (!mixed && !/^[0-7]{3,4}$/.test(value)) { toast('权限值不对', 'error'); return false; }
        const recursive = !!rec?.input.checked;
        const changes = targets.map((entry, i) => ({
          path: join(at.dir, entry.name), mode: modeFor(modes[i]), recursive: recursive && isDir(entry),
        }));
        const what = `修改 ${label} 的权限${value ? `为 ${value}` : ''}${recursive ? '（含子目录和文件）' : ''}`;
        submitting = true;
        for (const input of controls) input.disabled = true;
        try {
          if (!(await rootOk(at, what))) return false;
          try {
            for (const change of changes) await callAt(at, 'sftp.chmod', change);
          } finally { reloadAt(at); }
          toast('已修改权限', 'ok');
          return true;
        } finally {
          submitting = false;
          for (const input of controls) input.disabled = false;
        }
      } }],
    });
  }

  async function extract(e, at = here()) {
    if (!(await confirmBox({ title: '解压', message: `在服务器上把「${e.name}」解压到 ${at.dir}？同名文件会被覆盖。`, okText: '解压' }))) return;
    if (!(await rootOk(at, `解压 ${e.name}`))) return;
    const t = toast(`正在解压 ${e.name}…`, 'info');
    try { await callAt(at, 'sftp.extract', { path: join(at.dir, e.name), dest: at.dir }); t.remove(); toast('解压完成', 'ok'); reloadAt(at); } catch (err) { t.remove(); errToast(err); }
  }

  function archive(entries, at = here()) {
    if (!entries.length || !at.dir || !supports(at, 'sftp.archive')) return;
    const names = entries.map((entry) => entry.name);
    const name = input({ mono: true, value: `${names.length === 1 ? names[0] : '归档'}.tar.gz` });
    const format = select([{ value: 'tar.gz', label: 'tar.gz' }, { value: 'zip', label: 'ZIP' }], 'tar.gz');
    format.addEventListener('change', () => {
      name.value = name.value.replace(/\.(?:tar\.gz|zip)$/i, '') + '.' + format.value;
    });
    modal({
      title: '压缩打包', size: 'narrow',
      body: h('div.form', h('p.muted', `将 ${names.length} 项打包到当前文件夹`), field('格式', format), field('压缩包名称', name)),
      actions: [{ label: '取消' }, { label: '开始打包', kind: 'primary', onClick: async () => {
        const checked = newFilePart(name.value);
        if ('error' in checked) { toast(checked.error, 'error'); name.focus(); return false; }
        if (!(await rootOk(at, `压缩打包到 ${checked.name}`))) return false;
        const status = toast('正在打包…', 'info');
        try {
          await callAt(at, 'sftp.archive', { dir: at.dir, names, format: format.value, archiveName: checked.name, confirmed: at.sudo });
          reloadAt(at);
          toast('已在当前文件夹打包', 'ok');
          return true;
        } finally { status.remove(); }
      } }],
    });
  }

  function symlink(at = here()) {
    if (!at.dir || !canSymlink(at)) return;
    const name = input({ mono: true });
    const target = input({ mono: true, placeholder: '可填写绝对路径或相对于当前文件夹的路径' });
    modal({
      title: '创建软链接', size: 'narrow',
      body: h('div.form', field('链接名称', name), field('目标路径', target)),
      actions: [{ label: '取消' }, { label: '创建', kind: 'primary', onClick: async () => {
        const checked = newFilePart(name.value);
        if ('error' in checked) { toast(checked.error, 'error'); name.focus(); return false; }
        if (!target.value.trim()) { toast('请填写目标路径', 'error'); target.focus(); return false; }
        if (!(await rootOk(at, `创建软链接 ${checked.name}`))) return false;
        await callAt(at, 'sftp.symlink', { dir: at.dir, name: checked.name, target: target.value, confirmed: at.sudo });
        reloadAt(at);
        toast('已创建软链接', 'ok');
        return true;
      } }],
    });
  }

  async function followLink(entry, at) {
    const gen = at.tab.gen;
    try {
      const result = await callAt(at, 'sftp.readlink', { path: join(at.dir, entry.name) });
      if (at.tab.gen !== gen || at.tab.hostId !== at.hostId) return;
      if (result.type === 'd') { await load(result.path, at.tab); return; }
      at.tab.pendingReveal = { gen: gen + 1, name: baseName(result.path) };
      await load(parent(result.path), at.tab);
    } catch (err) { errToast(err); }
  }

  function directoryMenu(ev, anchor) {
    const at = here();
    if (!at.hostId || !at.dir) return;
    ev.preventDefault();
    contextMenu(ev.clientX, ev.clientY, [
      { label: '新建文件夹', icon: 'folderPlus', onClick: () => mkdir(at) },
      { label: canSymlink(at) ? '创建软链接…' : '创建软链接…（需更新后台）', icon: 'symlink', disabled: !canSymlink(at), onClick: () => symlink(at) },
    ], anchor);
  }

  // Straight from this host to another one (through this machine's core, nothing lands here).
  function copyToHost(entries, at = here(), destination = null) {
    const others = (cfgOf(at.target)?.hosts || []).filter((x) => x.id !== at.hostId);
    if (!others.length) { toast('没有其他主机', 'error'); return; }
    const hostSel = select(others.map((x) => ({ value: x.id, label: hostLabel(x) })), destination?.hostId || others[0].id);
    const dest = input({ value: destination?.dir || '', mono: true, placeholder: '留空：对方的主目录' });
    const pack = checkbox('打包传输', false, '两边都能执行命令时可用，适合大量小文件');
    modal({
      title: `复制到其他主机（${entries.length === 1 ? entries[0].name : `${entries.length} 项`}）`, size: 'narrow',
      body: h('div.form', field('目标主机', hostSel), field('目标文件夹', dest), pack, h('p.faint', { style: { fontSize: '12px' } }, '经由 Soleil 中转，两台服务器之间无需互通或互信。')),
      actions: [{ label: '取消' }, { label: '开始复制', kind: 'primary', onClick: async () => {
        let toDir = dest.value.trim();
        if (!toDir) toDir = await coreFor(at.target, 'sftp.home', { hostId: hostSel.value });
        await callAt(at, 'sftp.copy', { paths: entries.map((x) => join(at.dir, x.name)), toHostId: hostSel.value, toDir, pack: pack.input.checked, verify: verifyOn() });
        toast(`开始复制到 ${hostLabel(hostById(hostSel.value))}:${toDir}`, 'info');
        return true;
      } }],
    });
  }

  // ---------- local editor, log viewer, disk usage ----------
  async function editLocal(e, at = here()) {
    if (at.target !== 'local') { toast('本地编辑仅支持本机直接连接的主机', 'error'); return; }
    if (e.size > 50 * 1024 * 1024 && !(await confirmBox({ title: '文件较大', message: `${e.name} 有 ${bytes(e.size)}，仍要下载后编辑？`, okText: '继续' }))) return;
    try {
      const r = await deck.invoke('edit:open', at.target, at.hostId, join(at.dir, e.name), { sudo: at.sudo, hostName: hostLabel(hostById(at.hostId)) });
      if (!r.again) toast(`已用本地编辑器打开 ${e.name}，保存后自动传回服务器`, 'ok');
      renderEdits();
    } catch (err) { errToast(err); }
  }

  const logView = (e, at = here()) => deck.invoke('app:openWindow', 'logview', { target: at.target, hostId: at.hostId, path: join(at.dir, e.name), sudo: at.sudo ? '1' : '' }).catch(errToast);
  const diskUsage = (p, at = here()) => deck.invoke('app:openWindow', 'monitor', { target: at.target, hostId: at.hostId, path: p, tab: 'disk' }).catch(errToast);

  let editList = [];
  async function renderEdits() {
    if (!edits) return;
    try { editList = await deck.invoke('edit:list'); } catch { editList = []; }
    clear(edits);
    edits.classList.toggle('hidden', !editList.length);
    if (!editList.length) return;
    edits.append(btn(`正在编辑 ${editList.length} 个文件`, { sm: true, kind: 'ghost', icon: 'edit', onClick: () => {
      const anchor = edits.querySelector('button');
      const r = anchor.getBoundingClientRect();
      contextMenu(r.left, r.bottom + 4, [
        ...editList.map((x) => ({ label: `停止编辑 ${x.remote.split('/').pop()}（${hostLabel(hostById(x.hostId))}${x.sudo ? '，root' : ''}${x.saves ? `，已保存 ${x.saves} 次` : ''}）`, icon: 'x', onClick: async () => {
          if (await confirmBox({ title: '停止编辑', message: `停止同步 ${x.remote}？本机的临时副本会被删除，未保存的修改将丢失。`, okText: '停止' })) { await deck.invoke('edit:close', x.id); renderEdits(); }
        } })),
      ], anchor);
    } }));
  }

  // ---------- folder sync ----------
  const DEFAULT_IGNORE = ['.git/', '__pycache__/', 'node_modules/', '.DS_Store', '*.pyc', '.ipynb_checkpoints/', '.venv/', '.idea/', '.vscode/'].join('\n');

  function syncDialog(at = here()) {
    if (at.target !== 'local') { toast('文件夹同步仅支持本机直接连接的主机', 'error'); return; }
    const host = hostById(at.hostId);
    const saved = () => (hostById(at.hostId)?.syncs || []);
    const list = h('div.sync-list');
    const form = h('div.form');
    let cur = null; // the pair being edited (null: a new one)
    const localIn = input({ mono: true, placeholder: '本机文件夹' });
    const remoteIn = input({ mono: true, value: at.dir });
    let dir = 'push';
    const direction = seg([{ value: 'push', label: '本机 → 服务器' }, { value: 'pull', label: '服务器 → 本机' }], dir, (v) => { dir = v; delSync(); });
    const ignore = h('textarea.input.mono', { rows: 5, spellcheck: 'false' }, DEFAULT_IGNORE);
    const hash = checkbox('比较内容（SHA-256）', false, '较慢；默认比较大小和修改时间');
    const del = checkbox('删除服务器上多出的文件', false, '仅「本机 → 服务器」；执行前会列出');
    const delSync = () => { del.input.disabled = dir !== 'push'; if (dir !== 'push') del.input.checked = false; };
    const autoSel = select([{ value: 'off', label: '不自动' }, { value: 'push', label: '本机保存后自动推送' }, { value: 'pull', label: '定时从服务器拉回' }], 'off');
    const pullMin = input({ value: '10', type: 'number', min: 1, 'aria-label': '间隔（分钟）' });
    const interval = h('div.sync-interval.hidden', h('span.muted', '间隔'), pullMin, h('span.muted', '分钟'));
    const updateInterval = () => interval.classList.toggle('hidden', autoSel.value !== 'pull');
    autoSel.addEventListener('change', updateInterval);
    const pick = btn('选择…', { sm: true, onClick: async () => { const d = await deck.invoke('dlg:openDir', { title: '选择本机文件夹' }); if (d) localIn.value = d; } });
    const fill = (x) => {
      cur = x;
      localIn.value = x ? x.local : '';
      remoteIn.value = x ? x.remote : at.dir;
      ignore.value = x && x.ignore != null ? x.ignore : DEFAULT_IGNORE;
      hash.input.checked = !!(x && x.hash);
      autoSel.value = x ? x.auto || 'off' : 'off';
      updateInterval();
      pullMin.value = String((x && x.pullMin) || 10);
      dir = x?.direction ?? (x?.auto === 'pull' ? 'pull' : 'push');
      direction.setValue(dir);
      delSync();
      renderList();
    };
    const def = () => ({ id: cur ? cur.id : undefined, local: localIn.value.trim(), remote: remoteIn.value.trim(), direction: dir,
      ignore: ignore.value, hash: hash.input.checked, auto: autoSel.value, pullMin: +pullMin.value || 10 });
    const validate = (d) => {
      if (d.local && d.remote) return true;
      const missing = d.local ? remoteIn : localIn;
      missing.focus();
      shakeElement(missing);
      toast('请填写两边的文件夹', 'error');
      return false;
    };
    const savePair = async () => {
      const d = def();
      if (!validate(d)) return;
      const h0 = hostById(at.hostId);
      const syncs = saved().filter((x) => !cur || x.id !== cur.id).concat([d]);
      const next = { ...h0, syncs };
      for (const k of ['hasPassword', 'hasPassphrase', 'suUsers']) delete next[k];
      await api.cfg('saveHost', next, {});
      toast(d.auto === 'off' ? '已保存同步配置' : '已保存，自动同步已开启', 'ok');
      cur = (hostById(at.hostId)?.syncs || []).find((x) => x.local === d.local && x.remote === d.remote) || null;
      renderList();
    };
    function renderList() {
      clear(list);
      const pairs = saved();
      if (!pairs.length) { list.append(h('div.faint', { style: { fontSize: '12.5px' } }, '暂无保存的同步配置')); return; }
      for (const x of pairs) {
        list.append(h(`div.sync-row${cur && cur.id === x.id ? '.on' : ''}`, { onclick: () => fill(x) },
          icon('sync'), h('div.grow.ellipsis', h('span.mono', x.local), h('span.muted', '  ⇄  '), h('span.mono', x.remote)),
          h('span.muted', x.auto === 'push' ? '自动推送' : x.auto === 'pull' ? `每 ${x.pullMin} 分钟拉回` : ''),
          iconBtn('trash', '删除此配置', async (ev) => {
            ev.stopPropagation();
            if (!(await confirmBox({ title: '删除同步配置', message: '只删除配置，不动任何文件。', okText: '删除' }))) return;
            const h0 = hostById(at.hostId);
            const next = { ...h0, syncs: saved().filter((y) => y.id !== x.id) };
            for (const k of ['hasPassword', 'hasPassphrase', 'suUsers']) delete next[k];
            try { await api.cfg('saveHost', next, {}); } catch (err) { errToast(err); return; }
            if (cur && cur.id === x.id) cur = null;
            renderList();
          })));
      }
    }
    delSync();
    form.append(
      h('div.grid2', field('本机文件夹', h('div.row', localIn, pick)), field('服务器文件夹', remoteIn)),
      field('方向', direction),
      field('忽略规则', ignore, '与 .gitignore 写法相同；本机文件夹里的 .gitignore 也会读取'),
      h('div.row', hash, del),
      field('自动同步', h('div.sync-auto', autoSel, interval)));
    renderList();
    modal({
      title: `文件夹同步 · ${hostLabel(host)}`, size: 'wide', dismissable: false,
      body: h('div', h('div.sync-saved', h('div.muted', { style: { fontSize: '12px', marginBottom: '4px' } }, '已保存'), list), form),
      actions: [
        { label: '新建', left: true, onClick: () => { fill(null); return false; } },
        { label: '保存配置', left: true, onClick: async () => { await savePair(); return false; } },
        { label: '关闭' },
        { label: '预览', kind: 'primary', onClick: async () => {
          const d = def();
          if (!validate(d)) return false;
          const plan = await coreFor('local', 'sync.plan', { hostId: at.hostId, local: d.local, remote: d.remote, direction: d.direction, ignore: d.ignore, hash: d.hash, del: del.input.checked });
          syncPreview(plan);
          return false;
        } },
      ],
    });
  }

  function syncPreview(plan) {
    const rows = plan.items.slice(0, 400).map((x) => h('div.sync-item', h(`span.tag.${x.reason}`, x.reason === 'new' ? '新增' : x.reason === 'touch' ? '时间' : '修改'), h('span.mono.grow.ellipsis', x.rel), h('span.muted', x.reason === 'touch' ? '' : bytes(x.size))));
    const dels = plan.deletes.slice(0, 200).map((x) => h('div.sync-item', h('span.tag.del', '删除'), h('span.mono.grow.ellipsis', `${x.rel}${x.dir ? '/' : ''}`)));
    const empty = !plan.count && !plan.deletes.length && !plan.dirs.length;
    modal({
      title: `同步预览 · ${plan.direction === 'push' ? '本机 → 服务器' : '服务器 → 本机'}`, size: 'wide',
      body: h('div',
        h('p', empty ? '两边一致，无需同步。' : `${plan.count} 个文件（${bytes(plan.bytes)}）${plan.dirs.length ? `，${plan.dirs.length} 个新文件夹` : ''}${plan.deletes.length ? `，删除 ${plan.deletes.length} 项` : ''}。共比较 ${plan.total} 个文件，忽略 ${plan.ignored} 项。`),
        empty ? null : h('div.sync-items', ...dels, ...rows, plan.count > 400 ? h('div.faint', `…另有 ${plan.count - 400} 个文件`) : null)),
      actions: empty ? [{ label: '关闭', kind: 'primary' }] : [
        { label: '取消' },
        { label: plan.deletes.length ? '同步并删除' : '开始同步', kind: plan.deletes.length ? 'solid-danger' : 'primary', onClick: async () => {
          await coreFor('local', 'sync.run', { planId: plan.id });
          toast('同步已开始', 'info');
          return true;
        } },
      ],
    });
  }

  function rowMenu(ev, e, anchor) {
    const sel = selected();
    const at = here();
    const dirOne = isDir(e) && sel.length === 1;
    const fileOne = !isDir(e) && sel.length === 1;
    const anyDir = sel.some(isDir);
    const nv = v4(at.tab);
    const pk = filePreviewKind(e);
    const onlyLinks = sel.length > 0 && !sel.some(canChmod);
    contextMenu(ev.clientX, ev.clientY, [
      dirOne ? { label: '打开', icon: 'folder', onClick: () => open(e) } : null,
      dirOne ? { label: '在新标签页中打开', icon: 'plus', onClick: () => openTab(at.hostId, join(at.dir, e.name)) } : null,
      dirOne ? { label: '在新窗口中打开', icon: 'window', onClick: () => newWindow(at.hostId, join(at.dir, e.name)) } : null,
      sel.length === 1 && e.type === 'l' ? {
        label: canSymlink(at) ? '跳转到目标位置' : '跳转到目标位置（需更新后台）',
        icon: 'symlink', disabled: !canSymlink(at), onClick: () => followLink(e, at),
      } : null,
      { label: `下载${sel.length > 1 ? ` ${sel.length} 项` : ''}`, icon: 'download', onClick: () => download(sel, false, at) },
      { label: '下载到…', icon: 'download', onClick: () => download(sel, true, at) },
      anyDir && nv ? { label: '打包下载', icon: 'download', onClick: () => download(sel, false, at, { pack: true }) } : null,
      nv ? { label: '复制到其他主机…', icon: 'send', onClick: () => copyToHost(sel, at) } : null,
      fileOne && pk ? { label: pk === 'text' ? '预览文本' : pk === 'image' ? '预览图片' : pk === 'pdf' ? '预览 PDF' : '预览表格', icon: 'eye', onClick: () => preview(e, at) } : null,
      fileOne && e.type === 'f' ? {
        label: '原地快改', icon: 'edit', disabled: !canInlineEdit({ target: at.target, entry: e }),
        onClick: () => openRemotePreview({ target: at.target, hostId: at.hostId, path: join(at.dir, e.name),
          entry: e, sudo: at.sudo, startEditing: true, onSaved: () => reloadAt(at) }),
      } : null,
      fileOne && at.target === 'local' && nv ? { label: '用本地编辑器打开', icon: 'edit', onClick: () => editLocal(e, at) } : null,
      fileOne && nv ? { label: '在日志窗口查看', icon: 'logs', onClick: () => logView(e, at) } : null,
      fileOne && nv && ARCHIVE.test(e.name) ? { label: '解压到此处', icon: 'layers', onClick: () => extract(e, at) } : null,
      sel.length ? {
        label: supports(at, 'sftp.archive') ? '压缩打包…' : '压缩打包…（需更新后台）', icon: 'archive',
        disabled: !supports(at, 'sftp.archive'), onClick: () => archive(sel, at),
      } : null,
      dirOne && nv ? { label: '分析磁盘占用', icon: 'layers', onClick: () => diskUsage(join(at.dir, e.name), at) } : null,
      { label: '显示简介', icon: 'info', onClick: () => info(sel) },
      '-',
      sel.length === 1 ? { label: '重命名', icon: 'edit', onClick: () => rename(e, at) } : null,
      onlyLinks || (sel.length > 0 && nv) ? {
        label: onlyLinks ? LINK_CHMOD_UNSUPPORTED : '修改权限…', icon: 'lock', disabled: onlyLinks, onClick: () => chmod(sel, at),
      } : null,
      { label: '复制路径', icon: 'copy', onClick: () => copyPaths(sel, at) },
      '-',
      { label: '删除', icon: 'trash', danger: true, onClick: () => remove(sel, at) },
    ], anchor);
  }

  return { here, callAt, upload, download, mkdir, remove, copyPaths, chmod, quickLook, copyToHost, info, syncDialog, rowMenu, renderEdits, directoryMenu, symlink, canSymlink };
}
