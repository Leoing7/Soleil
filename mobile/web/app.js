// @ts-check
import { call, haptic, isIOS, notify, on, setHapticAvailable } from './bridge.js';
import { deviceEditor, devicePage, hostTypes, supportsDevices } from './devices.js';
import { icon } from './icons.js';
import { button, byId, dismissModal, el, iconButton, muted, notice, report, setState, state, subscribe, title } from './ui.js';
import { diagnose, hostEditor, hostHeader, mountHosts, overviewActions, refreshConfig, renderHosts } from './hosts.js';
import { overview, patrolPage, portsPage, stopOverview } from './monitor.js';
import { notebookCreate, notebookPage, quickNotebook } from './notebook.js';
import { fileBrowser } from './files.js';
import { operationsPage } from './operations.js';
import { chooseHost, hideTerminal, openForHost, reattachTerminal, renderTerminal, setQuickNotebook, showTerminal, terminalAppearance } from './terminal.js';
import { renderTunnels, tunnelEditor } from './tunnel.js';
import { pairDesktop, pairOptions, refreshPreferences, settingsPage } from './settings.js';
import { privacyButton, restorePrivacy } from './privacy.js';
import { installSmoke } from './smoke.js';
import './prompts.js';

const pages = { hosts: '主机', devices: '远程桌面', detail: '', patrol: '紧凑巡检', terminal: '终端', notebook: '笔记本', tunnels: '隧道', settings: '设置' };
const navIcons = { hosts: 'server', terminal: 'terminal', notebook: 'book', tunnels: 'tunnel', settings: 'settings' };
const sections = { overview: '概览', ports: '端口', files: '文件', jobs: '任务', containers: '容器', services: '服务' };
const viewport = byId('viewport');
const nav = byId('bottom-nav');
const back = byId('go-back');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
let route = { page: 'hosts' };
let terminalParent = { page: 'hosts' };
let cleanup = () => {};
let ready = false;
let initializing = false;
let deferredStatus;
let failure = false;
let refreshVersion = 0;
let tunnelSnapshot;

for (const tab of nav.children) {
  const page = tab.dataset.page;
  tab.replaceChildren(el('span', { class: 'nav-icon' }, icon(navIcons[page])), el('span', null, pages[page]));
}
back.replaceChildren(icon('chevronLeft'), el('span', { class: 'sr-only' }, '返回'));

function showHost(id) {
  go({ page: 'detail', id, section: 'overview' });
}

function currentHost() { return state().hosts.find((h) => h.id === route.id); }
const pairFromHosts = () => pairDesktop('pair.scan');
const hostCards = () => renderHosts(showHost, connect, pairFromHosts);

function header() {
  const host = currentHost();
  const { capabilities } = state();
  back.hidden = !['detail', 'terminal', 'patrol'].includes(route.page);
  const stateName = byId('page-title');
  const bar = byId('header-actions');
  if (failure) {
    stateName.replaceChildren(el('h1', null, 'Soleil'), muted('本地核心已停止'));
    bar.replaceChildren(button('重启应用', () => call('app.restart'), 'primary'));
    return;
  }
  const label = el('h1', null, route.page === 'detail' ? title(host) : pages[route.page]);
  if (route.page === 'detail' && !host?.name) label.classList.add('privacy-sensitive');
  const status = route.page === 'detail' && host ? hostHeader(host) : ready ? null : muted('正在启动本地核心');
  stateName.replaceChildren(...[label, status].filter(Boolean));
  let controls = [];
  if (ready && route.page === 'hosts') controls = [privacyButton(),
    iconButton('activity', '巡检', () => go({ page: 'patrol' })),
    capabilities.qrPair && iconButton('qr', '配对', pairOptions, '', { 'aria-haspopup': 'dialog' }),
    iconButton('plus', '添加', () => hostEditor(), 'primary')];
  if (ready && route.page === 'devices') controls = [privacyButton(), iconButton('plus', '添加设备', () => deviceEditor(), 'primary')];
  if (ready && route.page === 'detail' && host) controls = [iconButton('terminal', '终端', () => connect(host.id), 'primary')];
  if (ready && route.page === 'terminal') controls = [iconButton('plus', '新建', () => chooseHost(connect), 'primary')];
  if (ready && route.page === 'notebook') controls = [iconButton('plus', '新建', () =>
    notebookCreate(async () => { await refreshConfig(); if (route.page === 'notebook') go(route); }), 'primary')];
  if (ready && route.page === 'tunnels') controls = [iconButton('plus', '添加', () => tunnelEditor(), 'primary')];
  bar.replaceChildren(...controls.filter(Boolean));
}

function detail() {
  const host = currentHost();
  if (!host) { go({ page: 'hosts' }); return; }
  const supported = Object.entries(sections).filter(([section]) => !isIOS() || !['jobs', 'services'].includes(section));
  byId('host-tabs').replaceChildren(...supported.map(([section, label]) =>
    button(label, () => go({ ...route, section }), 'sm', { 'aria-pressed': String(route.section === section), 'data-section': section })));
  const root = byId('detail-content');
  if (route.section === 'overview') {
    root.replaceChildren(...[overviewActions(host, () => go({ page: 'hosts' })), overview(host.id, viewport),
      host.notes ? muted(host.notes) : null].filter(Boolean));
    cleanup = stopOverview;
  } else if (route.section === 'ports') cleanup = portsPage(host.id, root, tunnelEditor);
  else if (route.section === 'files') cleanup = fileBrowser(host.id, root);
  else cleanup = operationsPage(route.section, host.id, root);
}

function refreshTunnels() {
  tunnelSnapshot = JSON.stringify(state().status.tunnels);
  renderTunnels(byId('tunnels-page'));
}

function updateNav() {
  const { status } = state();
  for (const tab of nav.children) {
    const page = tab.dataset.page;
    const active = page === route.page || (page === 'hosts' && ['detail', 'patrol', 'devices'].includes(route.page));
    if (active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
    tab.toggleAttribute('data-active', page === 'terminal' && status.terms.some((term) => term.status === 'open')
      || page === 'tunnels' && status.tunnels.some((tunnel) => tunnel.status === 'running'));
  }
}

const notebookHooks = {
  connect,
  openTerminal() {
    if (route.page === 'terminal') return;
    terminalParent = route;
    go({ page: 'terminal' });
  },
};
setQuickNotebook((target) => quickNotebook(target, notebookHooks));

function go(next) {
  cleanup();
  cleanup = () => {};
  if (route.page === 'terminal' && next.page !== 'terminal') hideTerminal();
  route = next;
  notice();
  for (const page in pages) byId(page + '-page').hidden = page !== next.page;
  updateNav();
  header();
  viewport.scrollTop = 0;
  document.querySelector('.app-header').removeAttribute('data-scrolled');
  if (next.page === 'hosts') {
    mountHosts(showHost, connect, pairFromHosts);
    if (supportsDevices()) byId('hosts-page').prepend(hostTypes('hosts', go));
  } else if (next.page === 'devices' && supportsDevices()) cleanup = devicePage(byId('devices-page'), go);
  else if (next.page === 'detail') detail();
  else if (next.page === 'patrol') cleanup = patrolPage(byId('patrol-page'), showHost);
  else if (next.page === 'terminal') showTerminal();
  else if (next.page === 'notebook') cleanup = notebookPage(byId('notebook-page'), notebookHooks);
  else if (next.page === 'tunnels') refreshTunnels();
  else settingsPage(byId('settings-page'));
}

async function connect(hostId) {
  notice();
  try {
    const session = await openForHost(hostId);
    if (route.page !== 'terminal') terminalParent = route;
    go({ page: 'terminal' });
    return session;
  } catch (error) {
    const host = state().hosts.find((entry) => entry.id === hostId);
    if (host && !isIOS()) diagnose(host);
    throw error;
  }
}

window.sshDeckBack = () => {
  if (dismissModal()) return true;
  if (route.page === 'hosts') return false;
  go(route.page === 'terminal' ? terminalParent : { page: 'hosts' });
  return true;
};
back.addEventListener('click', window.sshDeckBack);
viewport.addEventListener('scroll', () =>
  document.querySelector('.app-header').toggleAttribute('data-scrolled', viewport.scrollTop > 4), { passive: true });
nav.addEventListener('click', (event) => {
  const page = event.target.closest('button')?.dataset.page;
  if (!page || !ready || page === route.page) return;
  haptic();
  if (page === 'terminal') terminalParent = route;
  go({ page });
});
document.addEventListener('keydown', (event) => {
  if (!ready || !event.metaKey || event.ctrlKey || event.altKey || document.querySelector('dialog[open]')) return;
  const pages = Object.keys(navIcons);
  if (/^[1-5]$/.test(event.key)) {
    event.preventDefault();
    const page = pages[Number(event.key) - 1];
    if (page === 'terminal' && route.page !== 'terminal') terminalParent = route;
    go({ page });
  } else if (event.key.toLowerCase() === 'k') {
    event.preventDefault();
    chooseHost(connect);
  }
}, true);

function applyPreferences() {
  const p = state().preferences;
  const theme = p.theme === 'system' ? ((p.systemDark ?? systemTheme.matches) ? 'dark' : 'light') : p.theme;
  if (theme) document.documentElement.dataset.theme = theme;
  terminalAppearance();
  if (route.page === 'settings') settingsPage(byId('settings-page'));
}
systemTheme.addEventListener('change', applyPreferences);

subscribe((key) => {
  if (key === 'preferences') { applyPreferences(); return; }
  if (key === 'status') updateNav();
  if (ready && route.page === 'hosts' && (key === 'hosts' || key === 'status')) hostCards();
  if (route.page === 'detail' && (key === 'status' || key === 'hosts')) {
    const host = currentHost();
    const status = byId('page-title').querySelector('.host-state');
    if (host && status && key === 'status') status.replaceWith(hostHeader(host));
    else header();
  }
  if (route.page === 'terminal') renderTerminal();
  if (route.page === 'tunnels' && (key === 'tunnels' || key === 'hosts' ||
      key === 'status' && tunnelSnapshot !== JSON.stringify(state().status.tunnels))) refreshTunnels();
});
on('deck.state', (value) => setState('status', value));
on('deck.configChanged', () => {
  if (!ready) return;
  void refreshConfig().then(() => { if (route.page === 'notebook' && !document.querySelector('dialog[open]')) go(route); }, report);
});

on('deck.visible', ({ status }) => { void visible(status); });
async function visible(status) {
  if (initializing) { deferredStatus = status; return; }
  initializing = true;
  const version = refreshVersion;
  try {
    if (status) setState('status', status);
    if (!ready) {
      const value = await call('app.capabilities');
      setState('capabilities', value);
      setHapticAvailable(value.haptic);
    }
    const tasks = [refreshConfig(), refreshPreferences(), restorePrivacy()];
    if (!status) tasks.push(call('deck.status').then((value) => setState('status', value)));
    await Promise.all(tasks);
    if (version !== refreshVersion || failure) return;
    if (!ready) {
      ready = true;
      go({ page: 'hosts' });
      if (isIOS()) requestAnimationFrame(() => requestAnimationFrame(() => notify('app.rendered')));
    } else if (route.page === 'terminal') reattachTerminal();
    else if (route.page === 'devices' || route.page === 'patrol' || (route.page === 'detail' && route.section === 'overview' && !status?.monitoring)) go(route);
    else header();
  } catch (error) { if (!failure && version === refreshVersion) report(error); }
  finally {
    initializing = false;
    if (deferredStatus) {
      const next = deferredStatus;
      deferredStatus = undefined;
      void visible(next);
    }
  }
}
on('deck.failed', () => {
  ready = false;
  failure = true;
  cleanup();
  hideTerminal();
  viewport.inert = true;
  notice('本地核心已停止。请重启应用以恢复连接。');
  header();
});
on('deck.hidden', () => {
  refreshVersion++;
  deferredStatus = undefined;
  if (route.page === 'detail' && route.section === 'overview') stopOverview();
  if (route.page === 'patrol') cleanup();
  if (isIOS()) dismissModal();
});
go(route);
if (isIOS()) {
  installSmoke({ connect, go });
  void visible();
}
