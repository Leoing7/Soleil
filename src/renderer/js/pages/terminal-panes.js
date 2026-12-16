// @ts-check
import { confirmBox, contextMenu, copyText, errToast, h, icon, iconBtn, setAttr, setText, toggleClass } from '../ui.js';
import { coreFor, featuresOf, hostLabel, targetName } from '../store.js';
import { exportOutput, openCwd } from './terminal-paths.js';
import { resetHighlight, searchBar } from './terminal-search.js';
import { tmuxDialog } from './terminal-tmux.js';

// A tab retains its split tree while a single pane fills it.
// node: { pane } | { dir: 'h' | 'v', a, b, ratio }
export function panesOf(n) { return !n ? [] : n.pane ? [n.pane] : [...panesOf(n.a), ...panesOf(n.b)]; }

export function findParent(n, target, parent = null) {
  if (!n) return null;
  if (n === target) return { parent };
  if (n.pane) return null;
  return findParent(n.a, target, n) || findParent(n.b, target, n);
}

export function nodeOf(n, v) {
  if (!n || n.pane === v) return n;
  if (n.pane) return null;
  return nodeOf(n.a, v) || nodeOf(n.b, v);
}

const paneDrags = new WeakMap();

export function stopPaneDrag(owner) { paneDrags.get(owner)?.(); }

export function renderNode(n, onResize, owner) {
  if (n.pane) return n.pane.el;
  const wrap = h(`div.term-split.${n.dir}`);
  const a = h('div.term-cell', renderNode(n.a, onResize, owner));
  const b = h('div.term-cell', renderNode(n.b, onResize, owner));
  const set = () => {
    a.style.setProperty('--term-ratio', n.ratio);
    b.style.setProperty('--term-ratio', 1 - n.ratio);
  };
  set();
  const bar = h('div.term-divider', { title: '双击恢复等分' });
  bar.addEventListener('dblclick', () => {
    stopPaneDrag(owner);
    n.ratio = 0.5;
    set();
    onResize();
  });
  bar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    stopPaneDrag(owner);
    const r = wrap.getBoundingClientRect();
    const id = e.pointerId;
    const events = new AbortController();
    const { signal } = events;
    const cleanup = () => {
      paneDrags.delete(owner);
      events.abort();
      if (bar.hasPointerCapture(id)) bar.releasePointerCapture(id);
    };
    const end = (ev) => {
      if (ev.type !== 'blur' && ev.pointerId !== id) return;
      cleanup();
      onResize();
    };
    const move = (ev) => {
      if (ev.pointerId !== id) return;
      const x = n.dir === 'h' ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height;
      n.ratio = Math.max(0.12, Math.min(0.88, x));
      set();
    };
    paneDrags.set(owner, cleanup);
    try { bar.setPointerCapture(id); } catch { /* A synthetic event can have no active pointer. */ }
    bar.addEventListener('lostpointercapture', end, { signal });
    window.addEventListener('pointermove', move, { signal });
    window.addEventListener('pointerup', end, { signal });
    window.addEventListener('pointercancel', end, { signal });
    window.addEventListener('blur', end, { signal });
  });
  wrap.append(a, bar, b);
  return wrap;
}

export function markFocus(tab) {
  const list = panesOf(tab.root);
  const many = list.length > 1;
  toggleClass(tab.el, 'is-zoomed', !!tab.zoomed);
  for (const v of list) {
    const zoomed = v === tab.zoomed;
    toggleClass(v.el, 'focus', many && v === tab.focus);
    toggleClass(v.el, 'is-zoomed', zoomed);
    toggleClass(v.bar.el, 'hidden', !many);
    const label = zoomed ? '还原窗格' : '最大化窗格';
    if (v.bar.zoom.title !== label) v.bar.zoom.replaceChildren(icon(zoomed ? 'minimize' : 'maximize'));
    setAttr(v.bar.zoom, 'title', label);
    setAttr(v.bar.zoom, 'aria-label', label);
    setAttr(v.bar.zoom, 'aria-pressed', zoomed);
  }
}

export function paneDot(status) {
  return status === 'open' ? 'running' : status === 'connecting' ? 'connecting' : status === 'failed' || status === 'closed' ? 'error' : '';
}

export function paneBar(onZoom, onClose) {
  const dot = h('span.dot');
  const name = h('span.ellipsis');
  const tmux = h('span.term-pane-tmux.ellipsis.hidden');
  const zoom = iconBtn('maximize', '最大化窗格', onZoom, 'term-pane-zoom');
  const close = iconBtn('x', '关闭窗格', onClose, 'term-pane-close');
  setAttr(close, 'aria-label', '关闭窗格');
  const spacer = h('span.grow');
  const el = h('div.term-pane-bar.hidden', dot, name, tmux, spacer, zoom, close);
  el.addEventListener('dblclick', (e) => { if (e.target === spacer || e.target === el) onZoom(); });
  return { el, dot, name, tmux, zoom };
}

export function updatePaneBar(v, host, session) {
  const bar = v.bar;
  const label = (v.target === 'local' ? '' : `${targetName(v.target)} ▸ `) + (v.container?.name || hostLabel(host));
  const tmux = session?.tmux || (typeof v.want === 'string' ? v.want : '');
  setAttr(bar.dot, 'class', `dot ${paneDot(v.status)}`.trim());
  setText(bar.name, label);
  setAttr(bar.name, 'title', label);
  setText(bar.tmux, tmux ? `tmux · ${tmux}` : '');
  setAttr(bar.tmux, 'title', tmux ? `tmux 会话：${tmux}` : null);
  toggleClass(bar.tmux, 'hidden', !tmux);
}

/** @typedef {{ el: HTMLElement, term: import('@xterm/xterm').Terminal, target: string, hostId: string, status: string, container?: unknown, tab?: { root: unknown } }} MenuPane */
/** @typedef {{
 *   isMac: boolean,
 *   sessionOf: (pane: MenuPane) => { tmux?: string } | null | undefined,
 *   paste: (pane: MenuPane) => unknown,
 *   split: (pane: MenuPane, direction: 'h' | 'v') => void,
 *   closePane: (pane: MenuPane) => void,
 *   openNew: (hostId: string, target: string, options: { tmux: string }) => void,
 *   reconnect: (pane: MenuPane) => void,
 * }} PaneMenuCommands */

/** @param {MenuPane} pane @param {PaneMenuCommands} commands @returns {Parameters<typeof contextMenu>[2]} */
export function paneMenuItems(pane, { isMac, sessionOf, split, closePane, openNew, reconnect }) {
  const open = pane.status === 'open';
  const session = sessionOf(pane);
  const features = featuresOf(pane.target);
  const can = !features || features.includes('term.v4');
  const many = pane.tab && panesOf(pane.tab.root).length > 1;
  return [
    { label: `搜索（${isMac ? '⌘F' : 'Ctrl+Shift+F'}）`, icon: 'search', onClick: () => searchBar(pane) },
    { label: `左右分屏（${isMac ? '⌘D' : 'Ctrl+Shift+D'}）`, icon: 'layers', onClick: () => split(pane, 'h') },
    { label: `上下分屏（${isMac ? '⇧⌘D' : 'Ctrl+Alt+Shift+D'}）`, icon: 'layers', onClick: () => split(pane, 'v') },
    many ? { label: '关闭此窗格', icon: 'x', onClick: () => closePane(pane) } : null,
    '-',
    { label: '在新文件窗口打开当前目录', icon: 'window', disabled: !open || !can || !!pane.container, onClick: () => openCwd(pane) },
    { label: '导出输出…', icon: 'download', onClick: () => exportOutput(pane) },
    { label: '清屏', icon: 'refresh', onClick: () => { pane.term.clear(); resetHighlight(pane); } },
    '-',
    { label: 'tmux 会话…', icon: 'layers', disabled: !can || !!pane.container, onClick: () => tmuxDialog(pane, openNew) },
    session?.tmux ? { label: `结束 tmux 会话「${session.tmux}」`, icon: 'trash', danger: true, onClick: async () => {
      if (!(await confirmBox({ title: '结束 tmux 会话', message: `结束会话「${session.tmux}」？其中运行的程序会一并结束。`, okText: '结束', danger: true }))) return;
      coreFor(pane.target, 'term.tmuxKill', { hostId: pane.hostId, name: session.tmux }).catch(errToast);
    } } : null,
    { label: '重新连接', icon: 'refresh', onClick: () => reconnect(pane) },
  ];
}

/** @param {MenuPane} pane @param {PaneMenuCommands} commands */
export function bindPaneMenu(pane, commands) {
  pane.el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const selection = pane.term.hasSelection() ? pane.term.getSelection() : '';
    if (!commands.isMac && !selection) { commands.paste(pane); return; }
    const { target, hostId } = pane;
    const hasCommand = !!selection.trim();
    contextMenu(e.clientX, e.clientY, [
      { label: '复制', icon: 'copy', disabled: !selection, onClick: () => copyText(selection) },
      { label: '粘贴', icon: 'importFile', onClick: () => commands.paste(pane) },
      hasCommand ? { label: '存为笔记本指令', icon: 'book', onClick: () => import('./notebook.js').then(({ openCommandDraft }) => openCommandDraft({ target, hostId, text: selection })).catch(errToast) } : null,
      hasCommand ? { label: '作为后台任务运行…', icon: 'command', onClick: () => import('./monitor.js').then(({ openJobDraft }) => openJobDraft({ target, hostId, command: selection })).catch(errToast) } : null,
      '-',
      ...paneMenuItems(pane, commands),
    ]);
  });
}

/** @param {KeyboardEvent} e */
function fontShortcut(e, isMac) {
  const modifier = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!modifier || e.altKey) return null;
  if (e.key === '+' || (e.key === '=' && !e.shiftKey)) return 'increase';
  if (e.shiftKey) return null;
  if (e.key === '-') return 'decrease';
  if (e.key === '0') return 'reset';
  return null;
}


/** @param {KeyboardEvent} e */
export function handlePaneShortcut(e, isMac, zoomFont, zoomPane) {
  if (e.isComposing) return false;
  const font = fontShortcut(e, isMac);
  const zoom = e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' &&
    (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
  if (!font && !zoom) return false;
  e.preventDefault();
  if (font) zoomFont(font);
  else if (!e.repeat) zoomPane();
  return true;
}
