import { h, icon, clear, iconBtn, select, confirmBox, toast, errToast, errMsg, reconcile, setText, setAttr, toggleClass } from '../ui.js';
import { S, subscribe, cfgOf, hostById, hostLabel, coreFor, isRemote, targetName, stateOf, featuresOf } from '../store.js';
import { addRecent } from '../places.js';
import { join, baseName, isDir, call, mod, v4, sudoP, canSize, OLD_CORE } from './files-path.js';
import { fileActions } from './files-actions.js';
import { fileList, FILES_TYPE } from './files-list.js';
import { fileToolbar } from './files-toolbar.js';
import { transferQueue } from './files-transfers.js';

// File manager. Tabs belong to the machine they were opened on (this computer or a remote machine);
// a separate window (index.html#files) shows the same page on its own. On a remote machine,
// uploads and downloads go through that machine (relay).
const deck = window.deck;
let seq = 0;
const sets = {};      // machine -> { tabs, active }
let st = null;        // the tab on screen
const els = {};
let actions;
let list;
let toolbar;
let updateJobs;
let visible = false;
let lease = null;     // { id, target, hostId } keeps the connection of the tab on screen open
let holdSeq = 0;

function newTab(hostId = null, path = '') {
  return {
    id: ++seq, target: S.target, hostId, path, entries: [], sel: new Set(), sort: 'name', asc: true, loading: false, error: null,
    anchor: null, current: null, via: null, showHidden: false, counts: {}, calc: false, sizes: new Map(), gen: 0, scroll: 0, sudo: false,
    filter: '', filterOpen: false, unfilteredScroll: 0,
  };
}

function tabSet() {
  if (!sets[S.target]) { const t = newTab(); sets[S.target] = { tabs: [t], active: t.id }; }
  return sets[S.target];
}

// ---------- connection lease ----------
async function hold(hostId) {
  const target = S.target;
  if (hostId && visible && lease && lease.target === target && lease.hostId === hostId) return;
  const my = ++holdSeq;
  if (lease) { const l = lease; lease = null; coreFor(l.target, 'conn.release', { id: l.id }).catch(() => {}); }
  if (!hostId || !visible) return;
  try {
    const id = await coreFor(target, 'conn.hold', { hostId });
    if (my !== holdSeq) { coreFor(target, 'conn.release', { id }).catch(() => {}); return; }
    lease = { id, target, hostId };
  } catch { /* list() will surface the error */ }
}

// ---------- loading ----------
// keepSel: reloading the same folder (e.g. after an upload) keeps the selected names that are still there.
async function load(path, tab = st, { fresh = false, keepSel = false } = {}) {
  if (!tab || !tab.hostId) return;
  const gen = ++tab.gen;
  tab.loading = true;
  tab.error = null;
  if (fresh) tab.sizes = new Map(); // results still on their way go to the old map
  else clearPendingSizes(tab);
  if (tab === st) renderList();
  try {
    const r = await call(tab, 'sftp.list', { hostId: tab.hostId, path: path ?? tab.path ?? '', ...sudoP(tab) });
    if (gen !== tab.gen) return;
    addRecent(tab.target, tab.hostId, r.path);
    const same = r.path === tab.path;
    if (!same) {
      tab.scroll = 0;
      resetFilter(tab);
    }
    tab.path = r.path;
    tab.entries = r.entries;
    tab.via = r.via;
    tab.counts = {};
    const names = new Set(keepSel && same ? r.entries.map((e) => e.name) : []);
    for (const n of [...tab.sel]) if (!names.has(n)) tab.sel.delete(n);
    if (!names.has(tab.anchor)) tab.anchor = null;
    if (!names.has(tab.current)) tab.current = null;
  } catch (err) { if (gen !== tab.gen) return; tab.error = errMsg(err); }
  tab.loading = false;
  if (tab === st) { renderCrumbs(); renderList(); renderTabs(); renderTools(); }
  if (!tab.error) {
    loadCounts(tab, gen);
    if (tab.calc) calcSizes(tab, gen);
  }
}

// Older cores on a remote machine cannot count or size folders.

async function loadCounts(tab, gen) {
  const n = tab.entries.filter(isDir).length;
  if (!n || n > 5000 || !canSize(tab)) return;
  try {
    const c = await call(tab, 'sftp.counts', { hostId: tab.hostId, path: tab.path, ...sudoP(tab) });
    if (gen !== tab.gen) return;
    tab.counts = c || {};
    if (tab === st) list.refreshSizes();
  } catch { /* an older remote core has no counts */ }
}

function clearPendingSizes(tab) {
  for (const [path, result] of tab.sizes) if (result.busy) tab.sizes.delete(path);
}

async function calcSizes(tab, gen) {
  if (!canSize(tab)) {
    tab.calc = false;
    if (tab === st) { els.calc.input.checked = false; toast(OLD_CORE, 'error'); }
    return;
  }
  const { sizes, hostId, path } = tab;
  const pending = { busy: true };
  const todo = tab.entries.filter(isDir).map(({ name }) => ({ name, dir: join(path, name) }))
    .filter(({ dir }) => !sizes.has(dir));
  for (const { dir } of todo) sizes.set(dir, pending);
  if (tab === st) list.refreshSizes();
  let i = 0;
  const worker = async () => {
    while (i < todo.length && gen === tab.gen && tab.calc && sizes === tab.sizes) {
      const { name, dir } = todo[i++];
      let result;
      try { result = await call(tab, 'sftp.du', { hostId, path: dir, ...sudoP(tab) }); }
      catch (err) { result = { error: errMsg(err) }; }
      if (sizes.get(dir) !== pending) continue;
      sizes.set(dir, result);
      if (tab === st && tab.path === path && sizes === tab.sizes) list.refreshSizes(name, null);
    }
  };
  await Promise.all([worker(), worker()]);
}

const renderList = () => list.show(st);
const renderCrumbs = () => toolbar.renderPath();
function renderTools() {
  const filterFocused = toolbar.filter.contains(document.activeElement);
  toolbar.update();
  els.hidden.input.checked = st.showHidden;
  if (filterFocused && !st.filterOpen && visible) els.table.focus({ preventScroll: true });
}

function resetFilter(tab) {
  tab.filter = '';
  tab.filterOpen = false;
  tab.unfilteredScroll = 0;
}

function closeFilter() {
  st.filter = '';
  st.filterOpen = false;
  toolbar.renderFilter();
  renderList();
  els.table.focus({ preventScroll: true });
}

function filterShortcut(e) {
  if (!visible || e.defaultPrevented || e.altKey || e.isComposing || document.querySelector('.modal-back, .menu')) return;
  const target = e.target instanceof Element ? e.target : document.activeElement;
  const editing = (target instanceof HTMLElement && target.isContentEditable) || target?.closest('input, textarea, select, .term-view, .xterm');
  if (e.key === 'Escape' && st.filterOpen && (!editing || toolbar.filter.contains(target))) {
    e.preventDefault();
    e.stopPropagation();
    closeFilter();
    return;
  }
  const slash = e.key === '/' && !e.ctrlKey && !e.metaKey;
  const find = !e.shiftKey && e.key.toLowerCase() === 'f' && mod(e) && !(deck.platform === 'darwin' ? e.ctrlKey : e.metaKey);
  if (editing || (!slash && !find)) return;
  e.preventDefault();
  e.stopPropagation();
  st.filterOpen = true;
  toolbar.renderFilter();
  toolbar.filterInput.focus();
}

// ---------- tabs ----------
function switchTab(id, reset = false) {
  const set = tabSet();
  const t = set.tabs.find((x) => x.id === id);
  if (!t || (t === st && !reset)) return;
  if (st && t !== st && els.table) st.scroll = els.table.scrollTop;
  set.active = t.id;
  st = t;
  els.host.value = st.hostId || '';
  els.calc.input.checked = st.calc;
  renderTools();
  if (visible) hold(st.hostId);
  renderTabs();
  renderCrumbs();
  renderList();
  renderJobs();
  if (st.hostId && !st.entries.length && !st.loading && !st.error) load();
}

function openTab(hostId = st && st.hostId, path = st && st.path) {
  const set = tabSet();
  const t = newTab(hostId || null, path || '');
  set.tabs.splice(set.tabs.indexOf(st) + 1, 0, t);
  switchTab(t.id);
  return t;
}

function closeTab(id) {
  const set = tabSet();
  if (set.tabs.length === 1) {
    if (document.body.classList.contains('files-only')) window.close();
    return;
  }
  const i = set.tabs.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [t] = set.tabs.splice(i, 1);
  t.gen++;
  t.calc = false;
  if (st === t) { st = null; switchTab(set.tabs[Math.min(i, set.tabs.length - 1)].id); } else renderTabs();
}

function tabTitle(t) {
  if (!t.hostId) return '新标签页';
  const host = hostLabel(hostById(t.hostId));
  return t.path ? `${baseName(t.path)} · ${host}` : host;
}

const newTabKey = Symbol('new tab');
let hoverTab = null;
let tabTimer = 0;
function stopTabHover() {
  clearTimeout(tabTimer);
  hoverTab = null;
}

function renderTabs() {
  const set = tabSet();
  const update = (node, tab) => {
    if (tab.id === newTabKey) return;
    toggleClass(node, 'on', tab === st);
    setAttr(node.firstElementChild, 'aria-pressed', tab === st);
    setAttr(node, 'title', tab.hostId ? `${hostLabel(hostById(tab.hostId))}:${tab.path}` : null);
    setText(node.querySelector('.ellipsis'), tabTitle(tab));
    toggleClass(node.querySelector('.x'), 'hidden', set.tabs.length === 1);
  };
  reconcile(els.tabs, [...set.tabs, { id: newTabKey }], {
    key: (t) => t.id,
    create: (t) => {
      if (t.id === newTabKey) return iconBtn('plus', '新标签页', () => openTab());
      const node = h('div.tab', {
        onclick: () => switchTab(t.id),
        onauxclick: (e) => { if (e.button === 1) closeTab(t.id); },
        ondragover: (e) => {
          if (!e.dataTransfer?.types.includes(FILES_TYPE) || t === st) return;
          e.preventDefault();
          if (hoverTab === t) return;
          stopTabHover();
          hoverTab = t;
          tabTimer = setTimeout(() => { stopTabHover(); switchTab(t.id); }, 600);
        },
        ondragleave: (e) => { if (hoverTab === t && !node.contains(e.relatedTarget)) stopTabHover(); },
        ondrop: stopTabHover,
      }, h('button.file-tab-label', { type: 'button' }, icon('folder'), h('span.ellipsis')),
      iconBtn('x', '关闭标签页', (e) => { e.stopPropagation(); closeTab(t.id); }, 'x'));
      update(node, t);
      return node;
    },
    update,
  });
}

function newWindow(hostId = st.hostId, path = st.path) {
  deck.invoke('app:openFilesWindow', { target: S.target, hostId: hostId || '', path: path || '' }).catch(errToast);
}

// ---------- host ----------
function selectHost(id, path = '') {
  if (st.hostId === id) return;
  const tab = st;
  const gen = ++tab.gen;
  Object.assign(tab, { hostId: id || null, path: '', entries: [], loading: !!id, error: null, counts: {}, via: null, sudo: false, anchor: null, current: null, scroll: 0 });
  resetFilter(tab);
  renderTools();
  st.sizes = new Map(); // sizes of the previous host still on their way land in the old map
  st.sel.clear();
  els.host.value = id || '';
  renderTabs();
  renderCrumbs();
  renderList();
  hold(id).then(() => { if (tab.gen === gen && tab.hostId === id) load(path, tab); });
}

// ---------- selection & sorting ----------
function selected() { return st.entries.filter((e) => st.sel.has(e.name)); }

function open(e) {
  if (isDir(e)) load(join(st.path, e.name));
  else actions.download([e], false);
}

let moveNotices;

function refreshMovedDirectories({ target, hostId, directories }) {
  for (const tab of sets[target]?.tabs || []) {
    if (tab.hostId === hostId && directories.includes(tab.path)) {
      load(undefined, tab, { fresh: true, keepSel: true });
    }
  }
}

async function internalDrop(source, dir) {
  const at = actions.here();
  if (source.target !== at.target) { toast('不同机器之间不支持拖动复制', 'error'); return; }
  if (!cfgOf(source.target)?.hosts.some(({ id }) => id === source.hostId)) return;
  const from = { ...at, hostId: source.hostId, dir: source.path, sudo: source.sudo };
  if (source.hostId !== at.hostId) {
    if (!v4(at.tab)) { toast('该机器上的后台版本较旧，不支持此功能，请先更新', 'error'); return; }
    actions.copyToHost(source.names.map((name) => ({ name })), from, { hostId: at.hostId, dir });
    return;
  }
  if (source.path === dir) return;
  if (source.names.some((name) => {
    const sourcePath = join(source.path, name);
    return dir === sourcePath || dir.startsWith(`${sourcePath}/`);
  })) { toast('无法移动到该文件夹内', 'error'); return; }
  from.sudo ||= at.sudo;
  if (!(await confirmBox({
    title: from.sudo ? '以 root 身份移动' : '移动文件',
    message: `${from.sudo ? '以 root 身份' : ''}移动 ${source.names.length} 项到 ${dir}？`, okText: '移动',
  }))) return;
  try {
    for (const name of source.names) await actions.callAt(from, 'sftp.rename', { from: join(source.path, name), to: join(dir, name) });
  } catch (err) { errToast(err); }
  finally {
    const notice = { target: from.target, hostId: from.hostId, directories: [source.path, dir, at.dir] };
    refreshMovedDirectories(notice);
    moveNotices?.postMessage(notice);
  }
}

// Transfers of this machine; on a remote machine also this computer's relay transfers through it.
function jobsShown() {
  const own = (S.state?.jobs || []).filter((x) => !x.relay && (isRemote() || !x.via));
  const relayed = isRemote() ? (S.local.state?.jobs || []).filter((x) => x.via === S.target).map((x) => ({ ...x, local: true })) : [];
  return [...own, ...relayed].sort((a, b) => a.startedAt - b.startedAt)
    .filter((x) => !st.hostId || x.hostId === st.hostId || x.status === 'running');
}

function renderJobs() {
  updateJobs(jobsShown().reverse().map((job) => ({ ...job, target: job.local ? 'local' : S.target })));
}

function fillHosts() {
  const v = st.hostId || '';
  clear(els.host);
  els.host.append(h('option', { value: '' }, '选择主机…'));
  for (const x of S.cfg.hosts) els.host.append(h('option', { value: x.id, selected: x.id === v }, hostLabel(x)));
}

function applyTarget() {
  els.hint.textContent = isRemote()
    ? `经 ${targetName()} 中转：上传、下载先传到该机器，再转到主机`
    : '双击下载到「下载」文件夹 · 右键查看更多操作 · 拖入文件上传';
  setText(els.machine, targetName());
}

export default {
  id: 'files',
  title: '文件',
  icon: 'folder',
  mount(el) {
    // closing or reloading the window lets the connection go (the main process also drops what is left)
    moveNotices = new BroadcastChannel('ssh-deck-file-move');
    moveNotices.addEventListener('message', ({ data }) => {
      if (data && Array.isArray(data.directories)) refreshMovedDirectories(data);
    });
    window.addEventListener('pagehide', () => { visible = false; moveNotices.close(); list?.resetDrop(); updateJobs?.([]); hold(null); });
    els.host = select([], '', { onchange: (e) => selectHost(e.target.value) });
    els.table = h('div.file-table-wrap');
    const tableFrame = h('div.file-drop-frame', els.table);
    els.tabs = h('div.tabs.files-tabs');
    els.jobs = h('div.jobs.hidden');
    updateJobs = transferQueue(els.jobs, {
      canMeasure: (job) => job.target === 'local' || featuresOf(job.target)?.includes('sftp.throttle') === true,
      cancel: (job) => coreFor(job.target, 'sftp.cancel', { id: job.id }),
      resume: (job) => coreFor(job.target, 'sftp.resume', { id: job.id }),
      hostName: (job) => job.hostName || hostLabel(hostById(job.hostId)),
      clear: () => {
        call(st, 'sftp.clear').catch(() => {});
        if (isRemote()) deck.core('sftp.clear').catch(() => {});
      },
    });
    els.status = h('span.muted.files-status.ellipsis');
    els.machine = h('span.muted.files-machine.ellipsis');
    els.hidden = h('label.check', h('input', { type: 'checkbox', onchange: (e) => {
      st.showHidden = e.target.checked;
      renderList();
    } }), h('span', '显示隐藏文件'));
    els.hidden.input = els.hidden.querySelector('input');
    els.calc = h('label.check', { title: '在服务器上统计每个文件夹的总大小' },
      h('input', { type: 'checkbox', onchange: (e) => {
        st.calc = e.target.checked;
        if (st.calc) calcSizes(st, st.gen);
        else { clearPendingSizes(st); list.refreshSizes(); }
      } }), h('span', '计算文件夹大小'));
    els.calc.input = els.calc.querySelector('input');
    els.edits = h('span.files-edits.hidden');
    els.hint = h('span.faint.file-hint.ellipsis');
    actions = fileActions({ activeTab: () => st, edits: els.edits, load, refreshSizes: () => list.refreshSizes(), open, openTab, newWindow, selected });
    list = fileList(els.table, els.status, {
      hasHosts: () => !!S.cfg.hosts.length, load, open, rowMenu: actions.rowMenu, remove: actions.remove, info: actions.info,
      quickLook: actions.quickLook, directoryMenu: actions.directoryMenu,
      updateSelection: (count, hasChmodTarget) => {
        toolbar.updateSelection(count, hasChmodTarget);
        toggleClass(els.hint, 'hidden', !!count);
      },
      updateFilterCount: (matches, total) => toolbar.updateFilterCount(matches, total),
      internalDrop, externalDrop: (files, dir) => {
        actions.upload(files.map((file) => deck.pathForFile(file)).filter(Boolean), { ...actions.here(), dir });
      },
    }, tableFrame);
    toolbar = fileToolbar({
      host: els.host, hidden: els.hidden.input, calc: els.calc.input, activeTab: () => st, actions, load, selected, newWindow,
      onRoot: (tab) => { if (tab === st) renderTools(); load(undefined, tab, { fresh: true }); },
      onFilter: (query) => { st.filter = query; renderList(); },
      closeFilter,
    });
    el.append(h('div.files',
      h('div.page-head.files-head', h('h1.page-title', '文件'), els.machine, els.tabs, h('div.page-actions', els.status)),
      toolbar.bar, toolbar.filter, tableFrame,
      h('div.row.files-foot', els.hidden, els.calc, els.edits, els.hint, toolbar.selection),
      els.jobs));

    for (const event of ['dragend', 'drop']) document.addEventListener(event, stopTabHover);
    document.addEventListener('keydown', filterShortcut, true);
    document.addEventListener('keydown', (e) => {
      if (!visible || !mod(e) || e.altKey || document.querySelector('.modal-back')) return;
      const k = e.key.toLowerCase();
      if (k === 't' && !e.shiftKey) { e.preventDefault(); openTab(); }
      if (k === 'w' && !e.shiftKey) { e.preventDefault(); closeTab(st.id); }
      if (k === 'n' && !e.shiftKey) { e.preventDefault(); newWindow(); }
    });

    const resetMachine = () => {
      if (st) st.scroll = els.table.scrollTop;
      st = null;
      hold(null);
      const set = tabSet();
      st = set.tabs.find((x) => x.id === set.active) || set.tabs[0];
      fillHosts();
      switchTab(st.id, true);
      applyTarget();
    };
    subscribe((kind, data) => {
      if (kind === 'target') resetMachine();
      if (kind === 'cfg') {
        for (const t of tabSet().tabs) if (t.hostId && !hostById(t.hostId)) {
          t.gen++;
          Object.assign(t, { hostId: null, entries: [], path: '', sudo: false, sel: new Set(), anchor: null, current: null });
          resetFilter(t);
        }
        fillHosts();
        if (!st.hostId) { hold(null); renderList(); renderCrumbs(); }
        renderTabs();
        renderTools();
      }
      if ((kind === 'state' || kind === 'local-state') && visible) renderJobs();
      if (kind === 'edit') actions.renderEdits();
      // An upload to the host on screen refreshes the listing once, keeping the selection. A relayed
      // transfer ends with the job of this computer (which names the machine in `via`); the event of
      // its second leg on the remote machine is skipped.
      if (kind === 'transfer.done' && data.status === 'done' && visible && !data.relay) {
        const from = data.target || 'local';
        const job = (stateOf(from)?.jobs || []).find((x) => x.id === data.id);
        if ((job?.via || from) !== S.target) return;
        if (!job || (job.kind === 'upload' && job.hostId === st.hostId)) load(undefined, st, { keepSel: true });
      }
    });
    st = tabSet().tabs[0];
    fillHosts();
    applyTarget();
    renderTabs();
    renderCrumbs();
    renderTools();
    renderList();
  },
  show(arg) {
    if (arg?.target && arg.target !== S.target) return;
    visible = true;
    if (arg?.hostId && !hostById(arg.hostId)) {
      toast('该机器上已找不到指定主机，请重新选择', 'error');
      return;
    }
    // A tab already open on that host (and folder, when one is asked for) is reused instead of
    // adding another tab for every click on a host's 「文件」 button.
    const reuse = arg && arg.hostId && st.hostId !== arg.hostId &&
      tabSet().tabs.find((t) => t.hostId === arg.hostId && (!arg.path || t.path === arg.path));
    if (reuse) switchTab(reuse.id);
    else if (arg && arg.hostId) {
      if (st.hostId && st.hostId !== arg.hostId) openTab(arg.hostId, arg.path || '');
      else if (st.hostId === arg.hostId && arg.path) load(arg.path);
      else selectHost(arg.hostId, arg.path || '');
    } else if (st.hostId) hold(st.hostId);
    else if (S.cfg.hosts.length === 1) selectHost(S.cfg.hosts[0].id);
    renderJobs();
    actions.renderEdits();
  },
  hide() { visible = false; list.resetDrop(); hold(null); },
};
