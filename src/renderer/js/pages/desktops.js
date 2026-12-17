// @ts-check
// 远程桌面: saved devices, opened with Windows' own Remote Desktop Connection.
import { staggerList } from '../motion.js';
import { h, icon, clear, btn, iconBtn, input, menuButton, toast, errToast, confirmBox, reconcile, setAttr, setText, toggleClass, duration, pager } from '../ui.js';
import { S, subscribe, notify, localHost, hostLabel } from '../store.js';
import { editDevice } from './device-form.js';
import { avatarInitial } from '../names.js';

const deck = window.deck;
const REACH_MS = 30000;
const ROUTE_SELF = ['127.0.0.1', 'localhost', '::1'];

export const D = { devices: [], sessions: [], reach: {}, error: '' };

export async function loadDevices() {
  const r = await deck.invoke('dev:list');
  D.devices = r.devices; D.sessions = r.sessions; D.error = r.error;
  notify('devices');
}

deck.on('dev:changed', (list) => { D.devices = list; notify('devices'); });
deck.on('dev:sessions', (list) => { D.sessions = list; notify('rdp-sessions'); });

const addrOf = (d) => `${d.username ? d.username + '@' : ''}${d.host}${d.port !== 3389 ? ':' + d.port : ''}`;

/** The SSH host that is this device itself: the route host when the device is its loopback, or a host with the same address. */
export function sshHostOf(d) {
  if (d.route.kind === 'ssh' && ROUTE_SELF.includes(d.host)) return localHost(d.route.hostId) || null;
  return (S.local.cfg?.hosts || []).find((x) => x.host === d.host) || null;
}

/** Devices that are a given SSH host. */
export const devicesOfHost = (host) => D.devices.filter((d) => sshHostOf(d)?.id === host.id);

/** Remote programs (RemoteApp): only from a Windows client to a Windows server. */
export const offersApps = (d) => deck.platform === 'win32' && (d.system ?? 'windows') === 'windows';

export async function connectDevice(d, app = null) {
  try {
    const r = await deck.invoke('dev:connect', { id: d.id, appId: app?.id });
    if (!r.tracked) toast(`已交给系统默认的远程桌面程序打开`, 'ok');
  } catch (err) { errToast(err); }
}

async function removeDevice(d) {
  if (await confirmBox({ title: '删除设备', message: `删除「${d.name}」${d.hasPassword ? '及其已保存的密码' : ''}？`, okText: '删除', danger: true })) {
    deck.invoke('dev:delete', d.id).catch(errToast);
  }
}

const cards = new WeakMap();

function createCard(initial) {
  let d = initial;
  const letter = h('span', { 'aria-hidden': 'true' });
  const dot = h('span.dev-reach.hidden');
  const avatar = h('div.avatar.dev-avatar', letter, dot);
  const name = h('span.name');
  const route = h('span.badge'), pw = h('span.badge', '已存密码'), full = h('span.badge', '全屏'), live = h('span.badge.green.hidden', '已连接');
  const address = h('span.mono');
  const notes = h('div.muted.dev-notes');
  const appsRow = h('div.dev-app-chips');
  const term = btn('终端', { sm: true, icon: 'terminal', onClick: () => { const x = sshHostOf(d); if (x) window.__go('terminal', { hostId: x.id, target: 'local' }); } });
  const files = btn('文件', { sm: true, icon: 'folder', onClick: () => { const x = sshHostOf(d); if (x) deck.invoke('app:openWindow', 'files', { hostId: x.id, target: 'local' }).catch(errToast); } });
  const card = h('div.card.item.dev-card', {
    ondblclick: (e) => { if (e.target instanceof Element && e.target.closest('button, a, input')) return; connectDevice(d); },
  },
  avatar,
  h('div.item-main',
    h('div.item-title', name, live, route, pw, full),
    h('div.item-line', address),
    notes, appsRow),
  h('div.item-actions',
    btn('连接', { sm: true, kind: 'primary', icon: 'play', onClick: () => connectDevice(d) }),
    term, files,
    iconBtn('edit', '编辑', () => editDevice(d)),
    menuButton(() => [
      { label: '复制设备', icon: 'copy', onClick: () => editDevice(d, { copy: true }) },
      d.route.kind === 'direct' ? { label: '导出 .rdp 文件', icon: 'exportFile', onClick: () => deck.invoke('dev:export', d.id).then((r) => { if (!r.canceled) toast('已导出', 'ok'); }).catch(errToast) } : null,
      d.wolMac ? { label: '唤醒', icon: 'power', onClick: () => deck.invoke('dev:wake', d.id).then(() => toast(`已向 ${d.name} 发送唤醒包`, 'ok')).catch(errToast) } : null,
      d.hasPassword ? { label: '清除已保存的密码', icon: 'key', onClick: () => deck.invoke('dev:forgetPassword', d.id).then(() => toast('已清除', 'ok')).catch(errToast) } : null,
      '-',
      { label: '删除', icon: 'trash', danger: true, onClick: () => removeDevice(d) },
    ])));
  const configure = (next) => {
    d = next;
    avatar.dataset.color = d.color;
    setText(letter, avatarInitial(d.name));
    setText(name, d.name);
    const via = d.route.kind === 'ssh' ? localHost(d.route.hostId) : null;
    toggleClass(route, 'hidden', d.route.kind !== 'ssh');
    setText(route, d.route.kind === 'ssh' ? `经 ${hostLabel(via)}` : '');
    toggleClass(pw, 'hidden', !d.hasPassword);
    toggleClass(full, 'hidden', d.display.mode !== 'fullscreen');
    setText(address, addrOf(d));
    toggleClass(notes, 'hidden', !d.notes);
    setText(notes, d.notes);
    const self = sshHostOf(d);
    toggleClass(term, 'hidden', !self);
    toggleClass(files, 'hidden', !self);
    clear(appsRow);
    toggleClass(appsRow, 'hidden', !d.apps.length || !offersApps(d));
    for (const a of offersApps(d) ? d.apps.slice(0, 12) : []) {
      appsRow.append(h('button.dev-app-chip', { type: 'button', title: `${a.program}${a.args ? ' ' + a.args : ''}`, onclick: () => connectDevice(d, a) }, icon('window'), a.name));
    }
  };
  const update = () => {
    const ms = D.reach[d.id];
    const known = ms !== undefined;
    toggleClass(dot, 'hidden', !known);
    toggleClass(dot, 'on', known && ms >= 0);
    setAttr(dot, 'title', !known ? null : ms >= 0 ? `可达 · ${ms} ms` : '不可达');
    toggleClass(live, 'hidden', !D.sessions.some((s) => s.deviceId === d.id));
  };
  configure(initial);
  cards.set(card, { configure, update });
  return card;
}

function sessionRow(s) {
  const since = h('span.muted.mono');
  const row = h('div.dev-session', icon(s.appId ? 'window' : 'monitor'), h('span.grow.ellipsis', s.title), since,
    deck.platform === 'win32' ? btn('切换', { sm: true, onClick: () => deck.invoke('dev:focus', s.id).catch(errToast) }) : null,
    btn('断开', { sm: true, onClick: () => deck.invoke('dev:disconnect', s.id).catch(errToast) }));
  row.tick = () => setText(since, duration(Date.now() - s.startedAt));
  row.tick();
  return row;
}

function mount(root) {
  const subtitle = h('div.page-sub');
  const add = () => btn('添加设备', { kind: 'primary', icon: 'plus', onClick: () => editDevice() });
  const head = h('div.page-head',
    h('div', h('h1.page-title', '远程桌面'), subtitle),
    h('div.page-actions',
      btn('导入 .rdp', { icon: 'importFile', onClick: () => deck.invoke('dev:import').then((r) => {
        if (r.added) toast(`已导入 ${r.added} 台设备`, 'ok');
        if (r.errors?.length) toast(r.errors.join('\n'), 'error');
      }).catch(errToast) }),
      add()));
  const sessionsTitle = h('div.group-title', '活动会话');
  const sessionList = h('div.card.dev-sessions');
  const sessionsBox = h('div.hidden', sessionsTitle, sessionList);
  const broken = h('div.callout.hidden');
  const empty = h('div.empty', h('div.glyph', icon('monitor')), h('h3', '暂无设备'), h('p', '添加一台远程桌面设备，或导入 .rdp 文件。'), h('div.row', add()));
  const search = input({ placeholder: '搜索设备或程序', 'aria-label': '搜索设备或程序' });
  const filter = h('div.row.host-filter', icon('search'), search);
  const list = h('div.list.host-list.dev-list');
  const noMatch = h('div.empty.hidden', h('h3', '没有匹配的设备'));
  const paging = pager({ onChange: () => { applyFilter(); list.scrollIntoView?.({ block: 'start' }); } });
  root.append(head, broken, sessionsBox, filter, empty, list, paging.bar, noMatch);

  let nodes = new Map();
  /** @type {any[]} the devices in display order */
  let ordered = [];
  const applyFilter = () => {
    const q = search.value.trim().toLocaleLowerCase();
    const hits = ordered.filter((d) => !q || [d.name, d.host, d.username, d.group, d.notes, ...d.apps.map((a) => a.name)].some((x) => String(x || '').toLocaleLowerCase().includes(q)));
    const shown = new Set(paging.slice(hits).map((d) => d.id));
    const any = hits.length > 0;
    for (const d of D.devices) toggleClass(nodes.get('dev:' + d.id), 'hidden', !shown.has(d.id));
    for (const [key, el] of nodes) {
      if (!key.startsWith('group:')) continue;
      const g = key.slice(6);
      toggleClass(el, 'hidden', !D.devices.some((d) => (d.group || '') === g && !nodes.get('dev:' + d.id)?.classList.contains('hidden')));
    }
    toggleClass(noMatch, 'hidden', any || !D.devices.length);
  };
  search.addEventListener('input', () => { paging.reset(); applyFilter(); });
  search.addEventListener('keydown', (e) => {
    if (e.isComposing || e.repeat || e.key !== 'Enter') return;
    const rank = new Map(ordered.map((d, i) => [d.id, i]));
    const first = D.devices.filter((d) => !nodes.get('dev:' + d.id)?.classList.contains('hidden'))
      .sort((a, b) => (rank.get(a.id) ?? ordered.length) - (rank.get(b.id) ?? ordered.length))[0];
    if (!first) return;
    const q = search.value.trim().toLocaleLowerCase();
    const app = q && offersApps(first) ? first.apps.find((a) => a.name.toLocaleLowerCase().includes(q)) : null;
    connectDevice(first, app && !first.name.toLocaleLowerCase().includes(q) ? app : null);
  });

  const configure = () => {
    setText(subtitle, D.devices.length ? `${D.devices.length} 台` : '远程桌面连接');
    toggleClass(broken, 'hidden', !D.error);
    setText(broken, D.error ? `设备列表无法读取：${D.error}` : '');
    toggleClass(empty, 'hidden', !!D.devices.length);
    toggleClass(filter, 'hidden', !D.devices.length);
    const groups = new Map();
    for (const d of D.devices) {
      const g = d.group || '';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(d);
    }
    const names = [...groups.keys()].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
    const rows = names.flatMap((g) => [...(names.length > 1 || g ? [{ key: 'group:' + g, g }] : []), ...groups.get(g).map((d) => ({ key: 'dev:' + d.id, d }))]);
    ordered = rows.filter((r) => r.d).map((r) => r.d);
    nodes = reconcile(list, rows, {
      key: (r) => r.key,
      create: (r) => (r.d ? createCard(r.d) : h('div.group-title', r.g || '未分组')),
      update: (el, r) => { if (r.d) cards.get(el)?.configure(r.d); },
    });
    applyFilter();
    staggerList(list);
    update();
  };
  const update = () => {
    for (const el of nodes.values()) cards.get(el)?.update();
  };
  const renderSessions = () => {
    toggleClass(sessionsBox, 'hidden', !D.sessions.length);
    reconcile(sessionList, D.sessions, { key: (s) => s.id, create: sessionRow, update: () => {} });
    update();
  };
  setInterval(() => { if (S.page === 'desktops') for (const row of sessionList.children) /** @type {any} */ (row).tick?.(); }, 1000);
  return { configure, update, renderSessions };
}

let reachTimer = 0;
let reachEpoch = 0;
async function refreshReach(view, epoch) {
  const current = () => epoch === reachEpoch && S.page === 'desktops';
  if (!current()) return;
  try {
    const reach = await deck.invoke('dev:reach');
    if (!current()) return;
    D.reach = reach;
    view.update();
  } catch {}
  if (current()) reachTimer = window.setTimeout(() => refreshReach(view, epoch), REACH_MS);
}

export default {
  id: 'desktops',
  title: '远程桌面',
  icon: 'monitor',
  mount(el) {
    const inner = h('div.page-inner');
    el.append(h('div.page-scroll', inner));
    this.view = mount(inner);
    subscribe((kind) => {
      if (kind === 'devices') this.view.configure();
      if (kind === 'rdp-sessions') this.view.renderSessions();
      if (kind === 'cfg' && S.page === 'desktops') this.view.configure();
    });
    loadDevices().then(() => this.view.renderSessions()).catch(errToast);
  },
  show() { window.clearTimeout(reachTimer); this.view.configure(); refreshReach(this.view, ++reachEpoch); },
  hide() { reachEpoch++; window.clearTimeout(reachTimer); },
};
