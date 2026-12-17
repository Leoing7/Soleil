import { Terminal } from '../../../../node_modules/@xterm/xterm/lib/xterm.mjs';
import { FitAddon } from '../../../../node_modules/@xterm/addon-fit/lib/addon-fit.mjs';
import { h, icon, clear, btn, iconBtn, contextMenu, errMsg, errToast, toast, confirmBox } from '../ui.js';
import { S, subscribe, hostLabel, hostAddr, coreFor, cfgOf, stateOf, targetName, remoteDefs, featuresOf, ensureRemote } from '../store.js';
import { nbItems } from '../notebook-data.js';
import { askParams } from '../params.js';
import { rules as hlRules } from '../highlight.js';
import { scheduleHighlight, resetHighlight, searchBar } from './terminal-search.js';
import { linkProvider, dropUpload, placesMenu, changeDirectory } from './terminal-paths.js';
import { isTerminalDrawerShortcut } from '../shortcuts.js';
import { createTerminalDrawer } from './terminal-drawer.js';
import { confirmDangerousCommand, createTerminalGuard, updatePaneEnvironment } from './terminal-guard.js';
import { pasteClipboardImage } from './terminal-image-paste.js';
import { bindOscClipboard, readClipboardText } from './terminal-clipboard.js';
import { terminalTabStrip } from './terminal-tabs.js';
import { flashSentSnippet, paneMotion } from './terminal-motion.js';
import { bindPaneMenu, findParent, handlePaneShortcut, markFocus, nodeOf, paneBar, paneMenuItems, panesOf, renderNode, stopPaneDrag, updatePaneBar } from './terminal-panes.js';
import { terminalTheme } from './terminal-palettes.js';

import { connectionFailure } from './host-diagnostics.js';
const deck = window.deck;
const isMac = deck.platform === 'darwin';

const DIM = (s) => '\x1b[90m' + s + '\x1b[0m';
const RED = (s) => '\x1b[31m' + s + '\x1b[0m';

const tabs = [];           // { id, root: node, focus: pane, el }
const panes = [];          // every pane of every tab
const bySid = new Map();   // key(target, sid) -> pane
const key = (target, sid) => (target === 'local' ? sid : `${target}/${sid}`);
const hostOf = (v) => (cfgOf(v.target)?.hosts || []).find((x) => x.id === v.hostId);
const call = (v, method, params) => coreFor(v.target, method, params);
let active = null;         // the tab on screen
let tabsEl; let wrapEl; let emptyEl; let fontHud; let tabStrip; let drawer;
let baseFontSize; let fontSize; let fontHudTimer; let appliedPalette;
const dismissed = new Set(); // sessions closed here, so a late state update does not bring them back
const RECONNECT_S = [1, 3, 5, 10, 20, 30];

const sessionOf = (v) => (v.sid ? (stateOf(v.target)?.terms || []).find((x) => x.sid === v.sid) : null);
const focused = () => (active ? active.focus : null);
const terminalSettings = () => S.local.cfg?.settings?.terminal;
const terminalVisible = () => S.page === 'terminal' && !document.hidden;
const focusVisiblePane = (v) => {
  if (terminalVisible() && focused() === v && !document.activeElement?.classList.contains('term-tab-title-input')) v.term.focus();
};
const newFeatures = (v) => { const f = featuresOf(v.target); return !f || f.includes('term.v4'); };

// The terminal on screen (used by the notebook page).
export function activeTerminal() {
  const v = focused();
  return v && v.status === 'open' ? { target: v.target, sid: v.sid, hostId: v.hostId, name: hostLabel(hostOf(v)) } : null;
}

// Type text into a terminal (notebook commands); never logged as typed keys of the user.
export async function sendText(t, text, enter = true) {
  const attachedPane = () => bySid.get(key(t.target, t.sid));
  const pane = attachedPane();
  if (pane?.status !== 'open' || !(await confirmDangerousCommand(text, hostOf(pane), terminalSettings()))) return false;
  if (attachedPane() !== pane || pane.status !== 'open' || document.hidden) return false;
  const write = coreFor(t.target, 'term.write', { sid: t.sid, data: text.replace(/\r?\n/g, '\r') + (enter ? '\r' : ''), source: 'snippet' });
  await flashSentSnippet(write, pane, attachedPane);
  return true;
}

const configuredFontSize = () => Number(S.local.cfg?.settings?.terminal?.fontSize) || 13;
const paletteOf = () => S.local.cfg?.settings?.terminal?.palette || 'default';

function applyTheme() {
  appliedPalette = paletteOf();
  const theme = terminalTheme(appliedPalette);
  if (appliedPalette === 'default') wrapEl.style.removeProperty('--term-surface');
  else wrapEl.style.setProperty('--term-surface', theme.background);
  for (const v of panes) {
    v.term.options.theme = theme;
    resetHighlight(v);
    v.search?.repaint();
  }
}

function zoomFont(action) {
  const size = fontSize ?? configuredFontSize();
  fontSize = action === 'reset' ? configuredFontSize() : Math.min(28, Math.max(9, size + (action === 'increase' ? 1 : -1)));
  for (const v of panes) if (v.term.options.fontSize !== fontSize) v.term.options.fontSize = fontSize;
  fitActive();
  fontHud.textContent = `字号 ${fontSize}px`;
  fontHud.classList.remove('hidden');
  clearTimeout(fontHudTimer);
  fontHudTimer = setTimeout(() => fontHud.classList.add('hidden'), 1200);
}

function termOptions() {
  const t = S.local.cfg?.settings?.terminal || {};
  return {
    fontFamily: t.fontFamily || (isMac ? '"SF Mono", Menlo, Monaco, monospace' : '"Cascadia Mono", Consolas, "Courier New", monospace'),
    fontSize: fontSize ?? configuredFontSize(),
    lineHeight: 1.15,
    scrollback: t.scrollback || 5000,
    cursorBlink: t.cursorBlink !== false,
    theme: terminalTheme(paletteOf()),
    minimumContrastRatio: 4.5,
    allowProposedApi: true,
    macOptionIsMeta: true,
    rightClickSelectsWord: isMac,
  };
}

function fitPane(v) {
  if (!v || !v.el.offsetParent) return;
  try { v.fit.fit(); } catch {}
}
function fitActive() { if (active) for (const v of panesOf(active.root)) fitPane(v); }

// ---------- panes ----------
function makePane(hostId, target = S.target, opts = {}) {
  const el = h('div.term-view');
  const screen = h('div.term-screen');
  const bar = paneBar(() => toggleZoom(v), () => closePane(v));
  el.append(bar.el, screen);
  const term = new Terminal(termOptions());
  const fit = new FitAddon();
  term.loadAddon(fit);
  const v = {
    id: Math.random().toString(36).slice(2), hostId, target, el, bar, term, fit, sid: null, status: 'new', attaching: false,
    tab: null, want: opts.tmux, container: opts.container || null, search: null, hl: hlRules(), hlRow: 0, hlDecos: new Map(), hlQueued: false, retry: 0, retryTimer: null,
  };
  term.open(screen);
  v.guard = createTerminalGuard(v, { host: () => hostOf(v), settings: terminalSettings, onError: errToast,
    onEmpty: (isCurrent) => pasteClipboardImage(v, { isCurrent }),
    isActive: () => terminalVisible() && v.tab === active && focused() === v && (!active.zoomed || active.zoomed === v) });
  term.registerLinkProvider(linkProvider(v));
  bindOscClipboard(term);
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;
    const k = e.key.toLowerCase();
    if (!isMac && e.ctrlKey && !e.metaKey && !e.altKey && (k === 'v' || e.code === 'KeyV')) {
      e.preventDefault();
      if (!e.repeat && !e.isComposing) paste(v);
      return false;
    }
    if (handlePaneShortcut(e, isMac, zoomFont, () => toggleZoom(v))) return false;
    if (isMac) {
      if (e.metaKey && k === 't') { pickHost(); return false; }
      if (e.metaKey && k === 'w') { closePane(v); return false; }
      if (e.metaKey && k === 'k') { term.clear(); resetHighlight(v); return false; }
      if (e.metaKey && k === 'f') { searchBar(v); return false; }
      if (e.metaKey && k === 'd') { split(v, e.shiftKey ? 'v' : 'h'); return false; }
      if (e.metaKey && (k === '[' || k === ']')) { cycleFocus(k === ']' ? 1 : -1); return false; }
      if (e.metaKey && /^[1-9]$/.test(k)) return false;
      return true; // Cmd+C / Cmd+V go through the Edit menu
    }
    if (e.ctrlKey && e.shiftKey && k === 'c') { const s = term.getSelection(); if (s) deck.invoke('clip:write', s); return false; }
    if (e.ctrlKey && e.shiftKey && k === 't') { pickHost(); return false; }
    if (e.ctrlKey && e.shiftKey && k === 'w') { closePane(v); return false; }
    if (e.ctrlKey && e.shiftKey && k === 'f') { searchBar(v); return false; }
    if (e.ctrlKey && e.shiftKey && e.code === 'KeyD') {
      e.preventDefault();
      if (!e.isComposing && !e.repeat) split(v, e.altKey ? 'v' : 'h');
      return false;
    }
    if (e.ctrlKey && e.shiftKey && (k === '[' || k === ']' || k === '{' || k === '}')) { cycleFocus(k === ']' || k === '}' ? 1 : -1); return false; }
    if (e.ctrlKey && !e.shiftKey && k === 'c' && term.hasSelection()) { deck.invoke('clip:write', term.getSelection()); term.clearSelection(); return false; }
    return true;
  });
  const selectPane = () => {
    if (!v.tab || v.tab.focus === v) return;
    v.tab.focus = v;
    markFocus(v.tab);
    renderTabs();
  };
  el.addEventListener('mousedown', selectPane);
  screen.addEventListener('focusin', selectPane);
  bindPaneMenu(v, paneCommands);
  v.motion = paneMotion(v, (files) => dropUpload(v, files.map((f) => deck.pathForFile(f)).filter(Boolean)),
    () => S.page === 'terminal' && v.tab === active && (!active?.zoomed || active.zoomed === v));
  term.onSelectionChange(() => {
    if (S.local.cfg?.settings?.terminal?.copyOnSelect && term.hasSelection()) deck.invoke('clip:write', term.getSelection());
  });
  term.onData((d) => {
    if (v.status === 'open') {
      const source = v.guard.pastingPassword() ? 'secret' : undefined;
      call(v, 'term.write', { sid: v.sid, data: d, source }).catch(() => {});
      if (!source && /[\r\n]/.test(d)) drawer.entered(v);
    } else if ((v.status === 'closed' || v.status === 'failed') && (d === '\r' || d === '\n')) reconnect(v);
  });
  term.onBinary((d) => { if (v.status === 'open') call(v, 'term.write', { sid: v.sid, data: d, encoding: 'latin1' }).catch(() => {}); });
  term.onResize(({ cols, rows }) => { if (v.status === 'open') call(v, 'term.resize', { sid: v.sid, cols, rows }).catch(() => {}); });
  term.onTitleChange((t) => { v.title = t; renderTabs(); });
  panes.push(v);
  return v;
}

function paste(v) { return v.guard.fromClipboard(readClipboardText); }
const paneCommands = { isMac, sessionOf, paste, split, closePane, openNew, reconnect };

// ---------- layout ----------
function layout(tab) {
  stopPaneDrag(tab.el);
  clear(tab.el).append(renderNode(tab.root, fitActive, tab.el));
  markFocus(tab);
  requestAnimationFrame(fitActive);
}

function toggleZoom(v) {
  const tab = v.tab;
  if (!tab || panesOf(tab.root).length < 2) return;
  stopPaneDrag(tab.el);
  tab.zoomed = tab.zoomed === v ? null : v;
  tab.focus = v;
  markFocus(tab);
  renderTabs();
  fitActive();
  v.term.focus();
}

function newTab(v) {
  const tab = { id: Math.random().toString(36).slice(2), root: { pane: v }, focus: v, zoomed: null, el: h('div.term-tab.hidden') };
  v.tab = tab;
  wrapEl.append(tab.el);
  tabs.push(tab);
  layout(tab);
  return tab;
}

function split(v, dir) {
  const tab = v.tab;
  if (!tab) return;
  if (panesOf(tab.root).length >= 6) { toast('一个标签页最多 6 个窗格', 'error'); return; }
  const n = nodeOf(tab.root, v);
  const nv = makePane(v.hostId, v.target, v.container ? { container: v.container } : {});
  nv.tab = tab;
  const copy = { pane: v };
  n.pane = undefined;
  Object.assign(n, { dir, a: copy, b: { pane: nv }, ratio: 0.5 });
  delete n.pane;
  tab.zoomed = null;
  tab.focus = nv;
  layout(tab);
  renderTabs();
  requestAnimationFrame(() => { connect(nv); nv.term.focus(); });
}

function cycleFocus(dir) {
  if (!active) return;
  const list = panesOf(active.root);
  if (list.length < 2) return;
  const wasZoomed = !!active.zoomed;
  active.zoomed = null;
  const i = list.indexOf(active.focus);
  active.focus = list[(i + dir + list.length) % list.length];
  markFocus(active);
  if (wasZoomed) fitActive();
  active.focus.term.focus();
  renderTabs();
}

function activate(tab) {
  if (active && active !== tab) stopPaneDrag(active.el);
  if (active && active !== tab) for (const v of panesOf(active.root)) v.motion.resetDrop();
  active = tab;
  for (const t of tabs) t.el.classList.toggle('hidden', t !== tab);
  emptyEl.classList.toggle('hidden', !!tab);
  renderTabs();
  if (tab) requestAnimationFrame(() => { fitActive(); if (tab.focus) focusVisiblePane(tab.focus); });
}

function bind(v, sid) {
  v.sid = sid;
  v.status = 'open';
  bySid.set(key(v.target, sid), v);
  renderTabs();
}

async function connect(v) {
  const host = hostOf(v);
  v.status = 'connecting';
  v.motion.retry.trying('正在重新连接终端…');
  renderTabs();
  const via = v.target === 'local' ? '' : `，经由 ${targetName(v.target)}`;
  v.term.write(DIM(v.container ? `正在进入容器 ${v.container.name}（${hostLabel(host)}${v.container.sudo ? '，root 模式' : ''}${via}）…` : `正在连接 ${hostLabel(host)}（${hostAddr(host)}${via}）…`) + '\r\n');
  fitPane(v);
  try {
    const params = { hostId: v.hostId, cols: v.term.cols, rows: v.term.rows };
    if (v.container) {
      const f = featuresOf(v.target);
      if (f && !f.includes('docker')) throw new Error(`${targetName(v.target)} 上的后台版本较旧，不支持容器，请先更新`);
      params.container = v.container;
    } else if (v.want !== undefined && newFeatures(v)) params.tmux = v.want;
    const snap = await call(v, 'term.open', params);
    if (!panes.includes(v)) { await call(v, 'term.close', { sid: snap.sid }); return; }
    if (snap.tmux) v.want = snap.tmux; // a reconnect comes back to the same session
    bind(v, snap.sid);
    v.retry = 0;
    v.motion.retry.restore('终端连接已恢复');
    if (snap.tmuxNote) v.term.write(DIM(`[${snap.tmuxNote}]`) + '\r\n');
  } catch (err) {
    if (!panes.includes(v)) return;
    v.status = 'failed';
    connectionFailure(v.hostId, v.target, '终端连接失败', err);
    v.term.write(RED(`连接失败：${errMsg(err)}`) + '\r\n' + DIM('按回车重试') + '\r\n');
    renderTabs();
    if (v.autoRetry) scheduleReconnect(v);
    else v.motion.retry.hide();
  }
}

function openNew(hostId, target = S.target, opts = {}) {
  const v = makePane(hostId, target, opts);
  const tab = newTab(v);
  activate(tab);
  connect(v);
}

function reconnect(v) {
  if (v.status === 'connecting') return;
  clearTimeout(v.retryTimer);
  if (v.sid) { dismissed.add(key(v.target, v.sid)); call(v, 'term.close', { sid: v.sid }).catch(() => {}); bySid.delete(key(v.target, v.sid)); v.sid = null; }
  v.term.write('\r\n');
  connect(v);
}

// A tmux pane whose connection dropped comes back by itself.
function scheduleReconnect(v) {
  if (!panes.includes(v)) return;
  const s = RECONNECT_S[Math.min(v.retry, RECONNECT_S.length - 1)];
  v.retry++;
  if (v.retry > 30) {
    v.autoRetry = false;
    v.motion.retry.hide();
    v.term.write(DIM('[多次重连失败，已停止 · 按回车重试]') + '\r\n');
    return;
  }
  v.motion.retry.wait('连接中断，' + s + ' 秒后接回 tmux 会话', s * 1000);
  clearTimeout(v.retryTimer);
  v.retryTimer = setTimeout(() => { if (panes.includes(v) && v.status !== 'open') reconnect(v); }, s * 1000);
}

function disposePane(v) {
  clearTimeout(v.retryTimer);
  if (v.sid) { dismissed.add(key(v.target, v.sid)); call(v, 'term.close', { sid: v.sid }).catch(() => {}); bySid.delete(key(v.target, v.sid)); }
  v.search?.close(false);
  v.motion.dispose();
  v.guard.dispose();
  v.term.dispose();
  v.el.remove();
  const i = panes.indexOf(v);
  if (i >= 0) panes.splice(i, 1);
}

function closePane(v) {
  const tab = v.tab;
  if (!tab || panesOf(tab.root).length === 1) { closeTab(tab); return; }
  const n = nodeOf(tab.root, v);
  const { parent } = findParent(tab.root, n);
  const other = parent.a === n ? parent.b : parent.a;
  for (const k of ['pane', 'dir', 'a', 'b', 'ratio']) delete parent[k];
  Object.assign(parent, other);
  disposePane(v);
  if (tab.zoomed === v) tab.zoomed = null;
  if (tab.focus === v) tab.focus = panesOf(tab.root)[0];
  layout(tab);
  renderTabs();
  tab.focus.term.focus();
}

// from the tab strip: a tab split into several live sessions closes them all, so ask first
async function askCloseTab(tab) {
  const live = tab ? panesOf(tab.root).filter((v) => v.sid).length : 0;
  if (live > 1 && !(await confirmBox({ title: '关闭标签页', message: `此标签页的 ${live} 个终端会话将全部关闭。`, okText: '全部关闭', danger: true }))) return;
  if (tabs.includes(tab)) closeTab(tab);
}

function closeTab(tab) {
  if (!tab) return;
  stopPaneDrag(tab.el);
  for (const v of panesOf(tab.root)) disposePane(v);
  tab.el.remove();
  const i = tabs.indexOf(tab);
  tabs.splice(i, 1);
  if (active === tab) activate(tabs[Math.min(i, tabs.length - 1)] || null);
  else renderTabs();
}

// Re-attach to sessions that live in a core (after reopening the window or switching machines).
// Later on (`later`), only sessions an agent opened through MCP are picked up: the ones opened here
// are bound by connect() itself.
async function syncFromCore(target, later) {
  for (const s of stateOf(target)?.terms || []) {
    const k = key(target, s.sid);
    if (bySid.has(k) || dismissed.has(k)) continue;
    if (later && (s.origin !== 'mcp' || s.status === 'closed')) continue;
    const v = makePane(s.hostId, target, s.tmux ? { tmux: s.tmux } : s.container ? { container: s.container } : {});
    const tab = newTab(v);
    v.attaching = true;
    bind(v, s.sid);
    v.status = s.status === 'open' ? 'open' : 'closed';
    try {
      const b64 = await call(v, 'term.backlog', { sid: s.sid });
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      v.term.write(bytes, () => scheduleHighlight(v));
    } catch {}
    v.attaching = false;
    if (v.status === 'closed') v.term.write('\r\n' + DIM('[会话已结束 · 按回车重新连接]') + '\r\n');
    if (!active) activate(tab);
  }
  renderTabs();
}

// Notebook entries for the terminal on screen: commands are typed with Enter, passwords too
// (sent by the main process, never through this page). Commands with {{blanks}} ask first.
function snippetMenu(anchor) {
  const v = focused();
  const r = anchor.getBoundingClientRect();
  if (!v || v.status !== 'open') { toast('当前没有已连接的终端', 'error'); return; }
  const items = nbItems().filter((x) => x.kind !== 'note' && (!x.machine || (x.machine === v.target && x.hostId === v.hostId)));
  const t = { target: v.target, sid: v.sid };
  const focusSent = () => { if (v.sid === t.sid) focusVisiblePane(v); };
  const runCmd = async (x) => {
    const text = await askParams(x.text, { id: x.id, title: x.title || '填写参数' });
    if (text === null) return;
    sendText(t, text).then((sent) => { if (sent) focusSent(); }).catch(errToast);
  };
  const menu = items.slice(0, 40).map((x) => (x.kind === 'cmd'
    ? { label: x.title || x.text.split('\n')[0].slice(0, 60), icon: 'command', onClick: () => runCmd(x) }
    : { label: `${x.title}${x.user ? `（${x.user}）` : ''}`, icon: 'lock', disabled: !x.hasSecret, onClick: () => deck.invoke('nb:typeSecret', x.id, t.target, t.sid, true).then((res) => { if (!res || !res.enter) toast('不在密码提示处，未回车'); focusSent(); }).catch(errToast) }));
  if (!menu.length) menu.push({ label: '此主机暂无指令或密码', disabled: true, onClick: () => {} });
  menu.push('-', { label: '打开笔记本…', icon: 'book', onClick: () => window.__go('notebook', { hostId: v.hostId, target: v.target }) });
  contextMenu(r.left, r.bottom + 4, menu, anchor);
}

function pickHost(anchor) {
  const hosts = S.cfg.hosts;
  if (!hosts.length) { window.__go('hosts'); return; }
  const r = (anchor || tabsEl.lastChild).getBoundingClientRect();
  contextMenu(r.left, r.bottom + 4, hosts.map((x) => ({ label: `${hostLabel(x)}${x.tmux ? '（tmux）' : ''}`, icon: 'server', onClick: () => openNew(x.id) })), anchor);
}

function renderTabs() {
  if (!tabStrip) return;
  for (const v of panes) {
    const host = hostOf(v);
    updatePaneBar(v, host, sessionOf(v));
    updatePaneEnvironment(v.el, host?.env);
    v.guard.sync();
    v.motion.flushInjection();
  }
  drawer.setPane(terminalVisible() ? focused() : null);
  tabStrip.render(active, remoteDefs().length > 0 && panes.some((v) => v.target !== 'local'));
}

function makeTabs() {
  tabsEl = h('div.tabs');
  tabStrip = terminalTabStrip(tabsEl, tabs, { activate, closeTab: askCloseTab, hostOf, sessionOf, refresh: renderTabs });
  const plus = iconBtn('plus', `新终端（${isMac ? '⌘T' : 'Ctrl+Shift+T'}）`, () => pickHost(plus));
  const places = iconBtn('folder', '常用目录', () => { const v = focused(); if (v && v.status === 'open') placesMenu(v, places); else toast('当前没有已连接的终端', 'error'); });
  const snip = iconBtn('book', '指令与密码', () => snippetMenu(snip));
  const more = iconBtn('more', '更多', () => {
    const v = focused();
    if (!v) return;
    const r = more.getBoundingClientRect();
    contextMenu(r.left - 160, r.bottom + 4, paneMenuItems(v, paneCommands), more);
  });
  tabsEl.append(plus, h('span.grow'), drawer.toggleButton, places, snip, more);
}

function renderEmpty() {
  clear(emptyEl);
  const hosts = S.cfg?.hosts || [];
  emptyEl.append(h('div.empty',
    h('div.glyph', icon('terminal')),
    h('h3', '新建终端'),
    h('p', hosts.length ? '选择主机。关闭窗口或进入轻量模式后，会话在后台保持。' : '暂无主机，请先添加。'),
    hosts.length ? h('div.row', { style: { flexWrap: 'wrap', justifyContent: 'center', maxWidth: '640px' } },
      ...hosts.map((x) => btn(hostLabel(x), { icon: 'terminal', onClick: () => openNew(x.id) })))
      : btn('添加主机', { kind: 'primary', icon: 'server', onClick: () => window.__go('hosts') })));
}

export default {
  id: 'terminal',
  title: '终端',
  icon: 'terminal',
  mount(el) {
    drawer = createTerminalDrawer({ fit: fitActive, cd: changeDirectory, focus: focusVisiblePane, pasteImage: pasteClipboardImage });
    makeTabs();
    emptyEl = h('div.term-empty');
    fontHud = h('div.term-font-hud.hidden', { role: 'status' });
    wrapEl = h('div.term-wrap', emptyEl, fontHud);
    baseFontSize = configuredFontSize();
    applyTheme();
    el.append(h('div.term-page', tabsEl, h('div.term-workspace', wrapEl, drawer.el)));
    el.addEventListener('keydown', (e) => {
      if (!isTerminalDrawerShortcut(e, deck.platform)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) drawer.toggle();
    }, true);
    document.addEventListener('visibilitychange', renderTabs);
    renderTabs();
    let t = null;
    new ResizeObserver(() => { clearTimeout(t); t = setTimeout(fitActive, 30); }).observe(wrapEl);
    deck.on('term:data', (k, data) => {
      const v = bySid.get(k);
      if (v && !v.attaching) v.term.write(data, () => scheduleHighlight(v));
    });
    window.addEventListener('online', () => { for (const v of panes) if (v.autoRetry && v.status !== 'open' && v.status !== 'connecting') reconnect(v); });
    const synced = new Set();
    const signatures = new Map();
    window.addEventListener('pagehide', () => {
      tabStrip.dispose();
      drawer.dispose();
      document.removeEventListener('visibilitychange', renderTabs);
      for (const v of panes) { clearTimeout(v.retryTimer); v.motion.dispose(); v.guard.dispose(); }
    }, { once: true });
    subscribe((kind, data) => {
      if (kind === 'state' && S.state) {
        if (!synced.has(S.target)) { synced.add(S.target); syncFromCore(S.target); } else syncFromCore(S.target, true);
      }
      if (kind === 'local-state' && synced.has('local')) syncFromCore('local', true);
      if (kind === 'state' || kind === 'local-state' || kind === 'remote-state') {
        const target = kind === 'state' ? S.target : kind === 'local-state' ? 'local' : data;
        const sig = JSON.stringify((stateOf(target)?.terms || []).map((x) => [x.sid, x.status, x.agent, x.agentAt, x.startup?.done, x.tmux, x.termLog]));
        if (sig !== signatures.get(target)) { signatures.set(target, sig); renderTabs(); }
      }
      if (kind === 'target') { for (const v of panes) v.guard.cancel(); renderEmpty(); }
      if (kind === 'term.exit') {
        const v = bySid.get(key(data.target || 'local', data.sid));
        if (v && v.status === 'open') {
          v.status = 'closed';
          v.motion.resetDrop();
          v.motion.clearInjection();
          const s = sessionOf(v);
          // a tmux session whose connection dropped (no exit code) is attached again by itself
          if ((v.want || (s && s.tmux)) && data.code == null) { v.autoRetry = true; scheduleReconnect(v); } else v.term.write('\r\n' + DIM('[连接已关闭 · 按回车重新连接]') + '\r\n');
          renderTabs();
        }
      }
      if (kind === 'theme') applyTheme();
      if (kind === 'cfg' || kind === 'local-cfg') {
        const size = configuredFontSize();
        if (size !== baseFontSize) {
          baseFontSize = size;
          fontSize = undefined;
          clearTimeout(fontHudTimer);
          fontHud.classList.add('hidden');
        }
        if (paletteOf() !== appliedPalette) applyTheme();
        const o = termOptions();
        for (const v of panes) {
          for (const k of ['fontFamily', 'fontSize', 'scrollback', 'cursorBlink']) if (v.term.options[k] !== o[k]) v.term.options[k] = o[k];
          const next = hlRules();
          if (JSON.stringify(next.map((r) => [String(r.re), r.color])) !== JSON.stringify(v.hl.map((r) => [String(r.re), r.color]))) resetHighlight(v);
        }
        fitActive();
        renderTabs();
        if (!tabs.length) renderEmpty();
      }
    });
  },
  hide() {
    drawer.setPane(null);
    if (active) for (const v of panesOf(active.root)) { v.motion.resetDrop(); v.guard.cancel(); }
  },
  show(arg) {
    renderEmpty();
    if (arg && arg.container && arg.hostId) {
      // asked for by the monitor window: that machine's hosts may not be loaded in this window yet
      const t = arg.target || 'local';
      ensureRemote(t).then(() => openNew(arg.hostId, t, { container: arg.container }), errToast);
    } else if (arg && arg.hostId) openNew(arg.hostId, arg.target || S.target, arg.tmux ? { tmux: arg.tmux } : {});
    else if (!active && tabs.length) activate(tabs[0]);
    else activate(active);
  },
};
