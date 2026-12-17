import { bindSlidingPills, bindSpotlight, enterOnce, setLiteUi, shakeElement } from './motion.js';
import { h, icon, btn, iconBtn, clear, put, toast, errToast, bytes, confirmBox, closeMenus, contextMenu, setAttr, setText, toggleClass } from './ui.js';
import { showShortcuts } from './shortcuts.js';
import { S, subscribe, notify, isRemote, targetName, remoteDef, linkOf } from './store.js';
import { showPrompt, cancelPrompt } from './prompts.js';
import { AGENT_LIVE_MS, agentDeadline, approvalClock, isAgentActivity, mcpBadge } from './mcp-motion.js';
import { reconnectBanner } from './reconnect-banner.js';
import { setTarget, switcherMenu, deployDialog, quickUpdate, openSettings } from './remotes.js';
import { nbLoad } from './notebook-data.js';
import tunnels from './pages/tunnels.js';
import hosts from './pages/hosts.js';
import terminal from './pages/terminal.js';
import files from './pages/files.js';
import notebook from './pages/notebook.js';
import activity from './pages/activity.js';
import keys from './pages/keys.js';
import settings from './pages/settings.js';
import monitor from './pages/monitor.js';
import logview from './pages/logview.js';
import routes from './pages/routes.js';
import desktops, { D } from './pages/desktops.js';

const deck = window.deck;
window.addEventListener('sshdeck-theme', () => notify('theme'));
// index.html#files / #monitor / #logview: an extra window with only that page
const AUX_PAGES = { files, monitor, logview, settings };
const AUX = Object.prototype.hasOwnProperty.call(AUX_PAGES, location.hash.slice(1)) ? location.hash.slice(1) : null;
const FILES_ONLY = !!AUX;
const PAGES = AUX ? [AUX_PAGES[AUX]] : [desktops, tunnels, hosts, terminal, files, notebook, activity, keys, routes];
// sidebar sections: the page id each one starts at
const SECTIONS = { desktops: '远程桌面', tunnels: 'SSH' };
let current = null;
const navButtons = new Map();
const res = { gui: h('b', '—'), core: h('b', '—') };
const sw = { name: h('span.ellipsis'), sub: h('small.ellipsis'), icon: h('span.sw-icon'), status: h('span.sw-status.dot', { 'aria-hidden': 'true' }) };
let targetBar = null;
let switcher = null;
let remoteReconnect;
let reconnectTarget;
let reconnectAttempt;
let toggleSidebar;
let fileDestination;

function go(id, arg) {
  const page = PAGES.find((p) => p.id === id) || PAGES[0];
  closeMenus();
  if (current && current !== page) { current.el.classList.add('hidden'); current.hide && current.hide(); }
  current = page;
  page.el.classList.remove('hidden');
  for (const [pid, b] of navButtons) {
    toggleClass(b, 'active', pid === page.id);
    setAttr(b, 'aria-current', pid === page.id ? 'page' : null);
  }
  S.page = page.id;
  page.show && page.show(arg);
}
window.__go = go;
window.__setTarget = setTarget;
window.__deploy = (id) => { const d = remoteDef(id); if (d) deployDialog(d); return !!d; }; // used by scripted UI runs

function counts() {
  const st = S.state || {};
  const running = (st.tunnels || []).filter((t) => t.status === 'running').length;
  const terms = (st.terms || []).filter((t) => t.status === 'open').length;
  const set = (id, text, on, status = text) => {
    const button = navButtons.get(id);
    if (!button) return;
    const c = button.querySelector('.count');
    setText(c, text);
    toggleClass(c, 'on', !!on);
    const title = button.querySelector('.nav-label').textContent;
    setAttr(button, 'title', status ? `${title}（${status}）` : title);
    setAttr(button, 'aria-label', button.title);
  };
  const live = D.sessions.length;
  set('desktops', live ? `${live}` : (D.devices.length || ''), live > 0, live ? `${live} 个会话` : (D.devices.length ? `${D.devices.length} 台` : ''));
  const tunnels = S.cfg?.tunnels.length;
  const hosts = S.cfg?.hosts.length;
  set('tunnels', tunnels ? `${running}/${tunnels}` : '', running > 0, tunnels ? `${running}/${tunnels} 运行中` : '');
  set('hosts', hosts || '', false, hosts ? `${hosts} 台` : '');
  set('terminal', terms || '', terms > 0, terms ? `${terms} 个会话` : '');
  const jobs = (st.jobs || []).filter((j) => j.status === 'running').length;
  set('files', jobs ? `${jobs} 传输中` : '', jobs > 0);
}

function renderSwitcher() {
  const remote = isRemote();
  if (sw.remote !== remote) {
    sw.remote = remote;
    sw.icon.replaceChildren(icon(remote ? 'server' : 'laptop'), sw.status);
  }
  setText(sw.name, targetName());
  const l = remote ? linkOf(S.target) : null;
  const connected = l?.status === 'connected';
  setText(sw.sub, remote ? (connected ? '远程机器 · 已连接' : '远程机器 · 未连接') : (S.local.cfg?.remotes?.length ? '切换到远程机器…' : '可添加远程机器'));
  toggleClass(switcher, 'is-remote', remote);
  toggleClass(sw.status, 'connected', connected);
  setAttr(switcher, 'title', `${sw.name.textContent}（${sw.sub.textContent}） · 切换机器`);
  setAttr(switcher, 'aria-label', switcher.title);
  if (targetBar) {
    targetBar.classList.toggle('hidden', !remote);
    if (remote) {
      const machine = S.cfg?.machine;
      const def = remoteDef(S.target);
      put(clear(targetBar), icon('server'),
        h('span', '当前操作 ', h('b', targetName()), machine ? h('span.muted', `（${machine.user}@${machine.host} · Node ${machine.node}）`) : null,
          ' · 隧道、代理和终端均运行于该机器'),
        l && l.info && l.info.outdated && def ? h('button.link', { type: 'button', onclick: () => quickUpdate(def) }, `更新后台（${l.info.version} → ${S.info.version}）`) : null,
        h('button.link', { type: 'button', onclick: () => setTarget('local') }, '切回本机'));
    }
  }
}

async function refreshMetrics() {
  try {
    const m = await deck.invoke('app:metrics');
    const gui = m.processes.reduce((a, p) => a + p.mem, 0);
    res.gui.textContent = `${bytes(gui)}`;
    res.gui.title = m.processes.map((p) => `${p.type} ${bytes(p.mem)}`).join('\n');
    const core = S.local.state?.core;
    if (core) res.core.textContent = bytes(core.mem || core.rss);
  } catch {}
}

async function lightMode() {
  const running = (S.local.state?.tunnels || []).filter((t) => t.status !== 'stopped' && t.status !== 'error').length;
  const core = S.local.state?.core;
  const coreMem = core ? (core.mem || core.rss) : 0;
  const ok = await confirmBox({
    title: '进入轻量模式',
    message: h('div',
      h('p', `关闭界面和托盘，仅保留后台核心${coreMem ? `（当前 ${bytes(coreMem)}）` : ''}维持隧道。`),
      h('p', running ? `${running} 条隧道及终端会话将保持运行。` : '当前无运行中的隧道，核心进程空闲 30 秒后自动退出。'),
      h('p.muted', '再次打开 Soleil 即可恢复，隧道不中断。远程后台不受影响。')),
    okText: '进入轻量模式',
  });
  if (ok) deck.invoke('app:lightMode');
}

function auxTitle() {
  if (AUX === 'files') return `文件 — ${targetName()}`;
  if (AUX === 'monitor') return '系统监控';
  if (AUX === 'settings') return '设置';
  return document.title;
}

// an extra window with one page: file manager, system monitor or log viewer
function buildFilesShell() {
  document.body.classList.add(`platform-${deck.platform}`, 'files-only', `aux-${AUX}`);
  const banner = h('div.core-banner.hidden', icon('loader', 'spin'), '正在重新连接后台核心…');
  const pages = h('div.pages');
  for (const p of PAGES) {
    p.el = h(`div.page.hidden.page-${p.id}`);
    pages.append(p.el);
    p.mount(p.el, { go });
  }
  remoteReconnect = buildRemoteReconnect();
  clear(document.getElementById('app')).append(h('main', h('div.topbar.drag'), banner, remoteReconnect.el, pages));
  subscribe((kind) => {
    if (kind === 'core') banner.classList.toggle('hidden', S.coreUp);
    if (kind === 'target') resetRemoteReconnect();
    if (kind === 'target' || kind === 'cfg') document.title = auxTitle();
  });
}

function wireSidebar(sidebar, button) {
  const saved = () => S.local.cfg?.settings.ui?.sidebarCollapsed === true;
  let widthChange = 0;
  let pendingWrite;
  const apply = (collapsed) => {
    const changed = sidebar.classList.contains('collapsed') !== collapsed;
    toggleClass(sidebar, 'collapsed', collapsed);
    setAttr(button, 'aria-expanded', !collapsed);
    setAttr(button, 'title', collapsed ? '展开侧栏' : '折叠侧栏');
    setAttr(button, 'aria-label', button.title);
    if (!changed) return;
    button.replaceChildren(icon(collapsed ? 'panelLeft' : 'panelLeftClose'));
    const version = ++widthChange;
    requestAnimationFrame(async () => {
      const transitions = sidebar.getAnimations().filter((animation) => animation.transitionProperty === 'width');
      await Promise.allSettled(transitions.map((animation) => animation.finished));
      if (version === widthChange) window.dispatchEvent(new Event('resize'));
    });
  };
  toggleSidebar = async () => {
    const collapsed = !sidebar.classList.contains('collapsed');
    apply(collapsed);
    const write = deck.invoke('cfg:setSettings', { ui: { sidebarCollapsed: collapsed } });
    pendingWrite = write;
    try {
      await write;
    } catch (err) {
      if (write === pendingWrite) apply(saved());
      errToast(err);
    } finally {
      if (write === pendingWrite) pendingWrite = null;
    }
  };
  apply(saved());
  subscribe((kind) => {
    if (!pendingWrite && (kind === 'cfg' || kind === 'local-cfg')) apply(saved());
  });
}

function wireMcpBadge(button) {
  const badge = mcpBadge(document);
  const events = new Map();
  let timer;
  button.append(badge);
  function refresh() {
    clearTimeout(timer);
    const now = Date.now();
    const terms = [S.local.state, ...Object.values(S.remotes).map((remote) => remote.state)].flatMap((state) => state?.terms || []);
    let deadline = agentDeadline(terms, now);
    for (const [id, until] of events) {
      if (until > now) deadline = Math.max(deadline, until);
      else events.delete(id);
    }
    const live = deadline > now;
    toggleClass(badge, 'hidden', !live);
    const label = live ? '设置（智能体有近期活动）' : '设置';
    setAttr(button, 'title', label);
    setAttr(button, 'aria-label', label);
    if (live) timer = setTimeout(refresh, deadline - now);
  }
  const unsubscribe = subscribe((kind, data) => {
    if (kind === 'mcp' || kind === 'remote-mcp') {
      const id = kind === 'mcp' ? 'local' : data.target;
      if (data?.cleared) events.delete(id);
      else if (isAgentActivity(data)) events.set(id, Date.now() + AGENT_LIVE_MS);
      else return;
    } else if (!['state', 'local-state', 'remote-state'].includes(kind)) return;
    refresh();
  });
  refresh();
  window.addEventListener('pagehide', () => { unsubscribe(); clearTimeout(timer); }, { once: true });
}

function resetRemoteReconnect() {
  if (!reconnectTarget || reconnectTarget === S.target) return;
  reconnectAttempt = null;
  reconnectTarget = null;
  remoteReconnect.hide();
}

function buildRemoteReconnect() {
  return reconnectBanner(document, async () => {
    const id = reconnectTarget;
    if (!id || id !== S.target) return;
    const attempt = { id };
    reconnectAttempt = attempt;
    remoteReconnect.trying('正在重新连接 ' + targetName(id) + '…');
    const ok = await setTarget(id, { reconnect: true });
    if (reconnectAttempt !== attempt) return;
    reconnectAttempt = null;
    if (reconnectTarget !== id || S.target !== id) return;
    if (ok) remoteReconnect.restore('与 ' + targetName(id) + ' 的连接已恢复');
    else remoteReconnect.offline('与 ' + targetName(id) + ' 的连接已断开');
  });
}

function buildShell() {
  if (FILES_ONLY) { buildFilesShell(); return; }
  document.body.classList.add(`platform-${deck.platform}`);
  const nav = h('nav.nav');
  for (const p of PAGES) {
    if (SECTIONS[p.id]) nav.append(h('div.nav-section', SECTIONS[p.id]));
    const b = h('button.nav-item', { type: 'button', title: p.title, 'aria-label': p.title, onclick: () => go(p.id) }, icon(p.icon), h('span.nav-label', p.title), h('span.count', { 'aria-hidden': 'true' }));
    navButtons.set(p.id, b);
    nav.append(b);
  }
  // settings open in their own window above this one
  const setButton = h('button.nav-item', { type: 'button', title: '设置', 'aria-label': '设置', onclick: () => openSettings() },
    icon('settings'), h('span.nav-label', '设置'), h('span.count', { 'aria-hidden': 'true' }));
  nav.append(h('div.nav-sep'), setButton);
  wireMcpBadge(setButton);
  switcher = h('button.target-switch', { type: 'button', title: '切换操作的机器' },
    sw.icon, h('div.sw-text', sw.name, sw.sub), icon('updown'));
  switcher.setAttribute('aria-haspopup', 'menu');
  switcher.setAttribute('aria-expanded', 'false');
  switcher.addEventListener('click', (e) => {
    e.stopPropagation();
    switcherMenu(switcher, (x, y, items) => contextMenu(x, y, items, switcher));
  });
  const collapsed = S.local.cfg?.settings.ui?.sidebarCollapsed === true;
  const sidebarButton = iconBtn(collapsed ? 'panelLeft' : 'panelLeftClose', '', () => toggleSidebar(), 'sidebar-toggle.nodrag');
  sidebarButton.setAttribute('aria-controls', 'deck-sidebar');
  const sidebar = h(`aside#deck-sidebar.sidebar${collapsed ? '.collapsed' : ''}`,
    h('div.sb-top.drag'),
    h('div.brand.drag', h('img.brand-mark', { src: '../assets/icon.png', alt: '', draggable: 'false' }), h('div.brand-name', 'Soleil')),
    switcher,
    nav,
    h('div.sb-foot',
      h('div.res', h('span', '界面进程'), res.gui, h('span', '后台核心'), res.core),
      h('button.light-btn', { type: 'button', onclick: lightMode, title: '进入轻量模式', 'aria-label': '进入轻量模式' }, icon('feather'), h('span', '进入轻量模式'))));
  const banner = h('div.core-banner.hidden', icon('loader', 'spin'), '正在重新连接后台核心…');
  targetBar = h('div.target-bar.hidden');
  remoteReconnect = buildRemoteReconnect();
  const pages = h('div.pages');
  for (const p of PAGES) {
    p.el = h(`div.page.hidden.page-${p.id}`);
    pages.append(p.el);
    p.mount(p.el, { go });
  }
  const app = document.getElementById('app');
  wireSidebar(sidebar, sidebarButton);
  const main = h('main', h('div.topbar.drag', sidebarButton), banner, remoteReconnect.el, targetBar, pages);
  clear(app).append(sidebar, main);
  enterOnce(sidebar, main);
  subscribe((kind) => {
    if (kind === 'core') banner.classList.toggle('hidden', S.coreUp);
    if (kind === 'target' || kind === 'remote' || kind === 'local-cfg' || kind === 'cfg') renderSwitcher();
    if (kind === 'target') {
      resetRemoteReconnect();
      if (current) { closeMenus(); current.show && current.show(); }
    }
    counts();
  });
  renderSwitcher();
}

// ---- events from the local core (and, relayed, from remote cores) ----
function onRemoteEvent({ id, name, data }) {
  const r = S.remotes[id] || (S.remotes[id] = { cfg: null, state: null, link: null });
  const active = S.target === id;
  switch (name) {
    case 'state':
      r.state = data;
      if (active) { S.state = data; notify('state'); } else notify('remote-state', id);
      break;
    case 'cfg.changed':
      r.cfg = { ...data, machine: r.cfg?.machine };
      if (active) { S.cfg = r.cfg; notify('cfg'); }
      break;
    case 'term.exit': notify('term.exit', { ...data, target: id }); break;
    case 'term.autofill': if (!FILES_ONLY) toast(`${targetName(id)}：已自动输入 ${data.user} 的密码`, 'ok'); break;
    case 'mon.sample': notify('mon', { ...data, target: id }); break;
    case 'tail.data': case 'tail.end': notify('tail', { ...data, ev: name, target: id }); break;
    case 'transfer.done':
      if (data.status === 'error' && !data.relay && !data.quiet && !FILES_ONLY) toast(`${targetName(id)}：${data.label}：${data.error}`, 'error');
      notify('transfer.done', { ...data, target: id });
      break;
    case 'hostkey.mismatch': toast(`${targetName(id)}：主机密钥不一致：${data.id}`, 'error'); break;
    case 'toast': if (!FILES_ONLY) toast(`${targetName(id)}：${data.message}`, data.kind); break;
    case 'activity': notify('activity', { ...data, target: id }); break;
    case 'mcp.activity': notify('remote-mcp', { ...data, target: id }); break;
    default: break;
  }
}

function onRemoteStatus(l) {
  const r = S.remotes[l.id] || (S.remotes[l.id] = { cfg: null, state: null, link: null });
  const was = linkOf(l.id)?.status;
  r.link = l;
  if (remoteReconnect && S.target === l.id && reconnectAttempt?.id !== l.id) {
    const restoring = reconnectTarget === l.id && remoteReconnect.active();
    if (l.status === 'connected' && restoring) remoteReconnect.restore('与 ' + targetName(l.id) + ' 的连接已恢复');
    else if (l.status === 'connecting' && restoring) remoteReconnect.trying('正在重新连接 ' + targetName(l.id) + '…');
    else if (l.status !== 'connected' && l.status !== 'connecting' && (was === 'connected' || restoring)) {
      reconnectTarget = l.id;
      remoteReconnect.offline('与 ' + targetName(l.id) + ' 的连接已断开');
    }
  }
  notify('remote', l);
}

// Keep the requested file destination separate from the initial local shell. A failed
// connection must not call files.show(), which can auto-select a sole local host.
function targetLost() {
  if (AUX !== 'files') { setTarget('local'); return; }
  if (current) { current.hide(); current.el.classList.add('hidden'); current = null; S.page = null; }
  fileDestination?.failed();
}

function openFileDestination(q) {
  const target = q.get('target') || 'local';
  const hostId = q.get('hostId') || '';
  let request = 0;
  const retry = btn('重试', { kind: 'primary', onClick: () => connect() });
  const local = btn('切回本机', { onClick: async () => {
    request++;
    await setTarget('local');
    history.replaceState(null, '', location.pathname + '#files');
    panel.remove();
    fileDestination = null;
    go('files');
  } });
  const message = h('p');
  const panel = h('div.empty.file-retry', icon('server'), message, h('div.row', retry, local));
  const failed = () => {
    request++;
    document.title = '文件 — ' + targetName(target);
    setText(message, `无法连接 ${targetName(target)}，未打开任何本机目录。`);
    retry.disabled = false;
    files.el.parentElement.append(panel);
  };
  async function connect() {
    const id = ++request;
    retry.disabled = true;
    setText(message, `正在连接 ${targetName(target)}…`);
    const ok = await setTarget(target, { reconnect: target !== 'local' && target === S.target });
    if (id !== request) return;
    if (!ok || S.target !== target) { failed(); return; }
    panel.remove();
    document.title = auxTitle();
    go('files', { target, hostId, path: q.get('path') || '' });
  }
  fileDestination = { failed };
  return connect();
}

async function init() {
  deck.on('cfg:changed', (cfg) => {
    S.local.cfg = cfg;
    setLiteUi(cfg?.settings.ui?.lite === true);
    if (!isRemote()) { S.cfg = cfg; notify('cfg'); } else notify('local-cfg');
    if (isRemote() && !remoteDef(S.target)) targetLost();
  });
  const initial = await deck.invoke('cfg:get');
  S.local.cfg ??= initial;
  S.cfg = S.local.cfg;
  setLiteUi(S.local.cfg?.settings.ui?.lite === true);
  S.info = await deck.invoke('app:info');
  const ready = await deck.invoke('app:ready');
  S.coreUp = ready.coreUp;
  S.local.state = ready.state || await deck.core('state.get').catch(() => null);
  S.state = S.local.state;
  buildShell();
  const legacy = S.info.legacyImport;
  if (legacy?.imported) toast(legacy.lost ? `已导入 SSH Deck 的配置，${legacy.lost} 项已保存密码未能导入` : '已导入 SSH Deck 的配置', legacy.lost ? 'error' : 'ok');
  const approvals = FILES_ONLY ? null : approvalClock(document, () => deck.invoke('app:pendingPrompts'));
  const app = document.getElementById('app');
  const pillSections = app.querySelectorAll('.sidebar, .page:not(.page-terminal, .page-logview)');
  const stopPills = bindSlidingPills(app, pillSections);
  const stopSpotlight = bindSpotlight(app,
    '.page-desktops .card.item, .page-hosts .card.item, .page-tunnels .card.item, .page-monitor .mon-card');
  window.addEventListener('pagehide', () => {
    stopPills();
    stopSpotlight();
    approvals?.dispose();
    reconnectAttempt = reconnectTarget = null;
    remoteReconnect?.hide();
  }, { once: true });
  document.addEventListener('invalid', ({ target }) => {
    if (target instanceof HTMLElement && target.matches('input, textarea, select')) shakeElement(target);
  }, true);

  document.addEventListener('keydown', (e) => {
    const mac = deck.platform === 'darwin';
    const shortcut = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey && !e.metaKey;
    if (!shortcut || e.altKey || e.isComposing) return;
    const help = mac ? e.key === '/' : e.code === 'Slash';
    const collapse = toggleSidebar && (mac ? e.key === '\\' : e.code === 'Backslash');
    if (!help && !collapse) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (help) showShortcuts();
    else toggleSidebar();
  }, true);

  deck.on('core:status', ({ up }) => {
    S.coreUp = up;
    notify('core');
    if (up) deck.core('state.get').then((st) => { S.local.state = st; if (!isRemote()) { S.state = st; notify('state'); } }).catch(() => {});
    if (!up && isRemote()) targetLost();
  });
  // a page id, or { page, arg } (e.g. a terminal inside a container, asked for by the monitor window)
  // { target } from the settings window switches the machine this window works on
  if (!AUX) {
    deck.on('nav', (page) => {
      if (page === 'settings') openSettings();
      else if (page && typeof page === 'object' && page.target) setTarget(page.target);
      else if (page && typeof page === 'object') go(page.page, page.arg);
      else go(page);
    });
  }
  deck.on('nb:changed', () => nbLoad().then(() => notify('nb')));
  deck.on('core:event', (name, data) => {
    switch (name) {
      case 'state':
        S.local.state = data;
        if (!S.coreUp) { S.coreUp = true; notify('core'); }
        if (!isRemote()) { S.state = data; notify('state'); } else notify('local-state');
        break;
      case 'prompt': if (approvals) showPrompt(data, { timed: approvals.timed(data) }); break;
      case 'prompt.cancel':
        if (approvals) { approvals.cancel(data); cancelPrompt(data.id, data.target || 'local'); }
        break;
      case 'term.exit': notify('term.exit', { ...data, target: 'local' }); break;
      case 'term.autofill': if (!FILES_ONLY) toast(`已自动输入 ${data.user} 的密码`, 'ok'); break;
      case 'transfer.done':
        if (!FILES_ONLY && !data.quiet && data.status === 'done') toast(`${data.label}：完成`, 'ok');
        else if (!FILES_ONLY && !data.quiet && data.status === 'error') toast(`${data.label}：${data.error}`, 'error');
        notify('transfer.done', data);
        break;
      case 'hostkey.mismatch': if (!FILES_ONLY) toast(`主机密钥不一致：${data.id}`, 'error'); break;
      case 'toast': if (!FILES_ONLY) toast(data.message, data.kind); break;
      case 'activity': notify('activity', { ...data, target: 'local' }); break;
      case 'mon.sample': notify('mon', { ...data, target: 'local' }); break;
      case 'tail.data': case 'tail.end': notify('tail', { ...data, ev: name, target: 'local' }); break;
      case 'edit.changed': notify('edit', data); break;
      case 'edit.toast': toast(data.message, data.kind); break;
      case 'remote.event': onRemoteEvent(data); break;
      case 'remote.status': onRemoteStatus(data); break;
      case 'mcp.activity': notify('mcp', data); break;
      default: break;
    }
  });

  if (AUX && AUX !== 'files') {
    const q = new URLSearchParams(location.search);
    notify('cfg');
    notify('state');
    document.title = auxTitle();
    go(AUX, { target: q.get('target') || 'local', hostId: q.get('hostId') || '', path: q.get('path') || '', tab: q.get('tab') || '', sudo: q.get('sudo') === '1' || q.get('sudo') === 'true', container: q.get('container') || '', unit: q.get('unit') || '', scope: q.get('scope') || '', section: q.get('section') || '' });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());
    return;
  }
  if (FILES_ONLY) {
    const q = new URLSearchParams(location.search);
    notify('cfg');
    notify('state');
    await openFileDestination(q);
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());
    return;
  }
  for (const p of await approvals.refresh()) showPrompt(p, { timed: false });
  nbLoad().then(() => notify('nb'));
  notify('cfg');
  notify('state');
  go('desktops');
  refreshMetrics();
  setInterval(refreshMetrics, 4000);

  document.addEventListener('keydown', (e) => {
    const mod = deck.platform === 'darwin' ? e.metaKey : e.ctrlKey;
    // Switching pages behind an open dialog would leave it acting on a page that is no longer shown.
    if (!mod || e.isComposing || document.querySelector('.modal-back')) return;
    if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key) && PAGES[+e.key - 1]) { go(PAGES[+e.key - 1].id); e.preventDefault(); }
    if (mod && e.key === ',') { openSettings(); e.preventDefault(); }
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
}

init().catch((err) => { errToast(err); console.error(err); });
