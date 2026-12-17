import { bindHandshake, prefersReducedMotion, staggerList } from '../motion.js';
import { h, icon, btn, iconBtn, seg, toggle, copyChip, copyText, menuButton, toast, errToast, errMsg, bytes, duration, reconcile, setText, setAttr, toggleClass } from '../ui.js';
import { confirmTarget } from '../target-confirm.js';
import { S, subscribe, hostById, hostLabel, tunnelState, api, isRemote, coreFor, linkOf, targetName } from '../store.js';

import { hostConfig } from './host-batch.js';
import { supportsTraffic } from './tunnel-traffic.js';
import { openTraffic } from './tunnel-monitor.js';
import { tunnelMeter } from './tunnel-meter.js';
import { tunnelFlow } from './tunnels-circuit.js';

import { editTunnel, startTunnel } from './tunnel-editor.js';
import { pacBadge, pacWarning } from './tunnel-pac.js';
import { activeTunnelDefinition as activeDefinition, mountTunnelTopology, tunnelEnabled as enabled } from './tunnel-topology.js';
import { allInterfaces, bindOf, endpoint, here, localTunnelUrl, routeHosts, routeKey, routeWarning, setCircuitHops, sshCommand, supportsRoute, TYPES, UPDATE_ROUTE } from './tunnel-route.js';
import { matchesTunnel, mountTunnelGroups } from './tunnel-groups.js';
import { openTunnelBatch } from './tunnel-batch.js';

const STATUS = { running: '运行中', starting: '正在连接', reconnecting: '等待重连', error: '出错', stopped: '已停止' };

function usage(t, p, pacNote) {
  const b = bindOf(t);
  const host = allInterfaces(b.host) ? (b.host === '::' ? '::1' : '127.0.0.1') : b.host;
  const addr = endpoint(t.type === 'rdynamic' && host === 'localhost' ? '127.0.0.1' : host, p);
  const mode = t.proxyMode || 'mixed';
  const auth = t.proxyUser ? `${encodeURIComponent(t.proxyUser)}:***@` : '';
  // With proxy credentials the copied text gets the real password, fetched only on click.
  const credChip = (shown, build, label) => (!t.proxyUser ? copyChip(build('', ''), label)
    : copyChip(shown, label, async () => {
      const cr = await api.cfg('proxyCredential', t.id);
      return build(encodeURIComponent(cr.user), encodeURIComponent(cr.pass));
    }));
  const withAuth = (u, pw) => (u ? `${u}:${pw}@` : '');
  if (t.type === 'dynamic') {
    return h('div.item-line', { style: { marginTop: '4px' } },
      mode !== 'http' ? credChip(`socks5h://${auth}${addr}`, (u, pw) => `socks5h://${withAuth(u, pw)}${addr}`) : null,
      mode !== 'socks5' ? credChip(`http://${auth}${addr}`, (u, pw) => `http://${withAuth(u, pw)}${addr}`) : null,
      copyChip(`http://${addr}/proxy.pac`, 'PAC'), pacNote);
  }
  if (t.type === 'rdynamic') {
    const cmd = (a) => (mode === 'socks5'
      ? `export all_proxy=socks5h://${a}${addr}`
      : `export http_proxy=http://${a}${addr} https_proxy=http://${a}${addr} all_proxy=socks5h://${a}${addr}`);
    return h('div.item-line', { style: { marginTop: '4px' } }, h('span.muted', '服务器端执行'),
      credChip(cmd(auth), (u, pw) => cmd(withAuth(u, pw))));
  }
  if (t.type === 'local') return h('div.item-line', { style: { marginTop: '4px' } }, copyChip(addr, `${here(S.target)}地址 ${addr}`));
  return null;
}

async function toggleTunnel(t, on, target = S.target) {
  try {
    if (on) await startTunnel(t, target); else await coreFor(target, 'tunnel.stop', { id: t.id });
  } catch (err) { errToast(err); }
}

function removeTunnel(t) {
  confirmTarget('删除隧道', `删除「${t.name || '未命名隧道'}」？运行中的隧道将先停止。`, '删除',
    (target) => hostConfig(target, 'deleteTunnel', t.id));
}

export { editTunnel };

const routeNames = (chain) => chain.map(hostLabel).join(' → ');

export function liveTunnelRoute(tunnel, state, hosts) {
  const applied = activeDefinition(tunnel, state);
  const chain = routeHosts(applied, hosts);
  return { chain, next: routeKey(applied) !== routeKey(tunnel) ? routeNames(routeHosts(tunnel, hosts)) : '' };
}
const cards = new WeakMap();

function createTunnelCard(t, onClear) {
  const dot = h('span.dot');
  const handshake = bindHandshake(dot);
  const flow = tunnelFlow();
  const name = h('span.name');
  const type = h('span');
  const flag = h('span.mono');
  const auto = h('span.badge.accent', '自动');
  const badge = h('span.badge');
  const source = h('span.mono');
  const arrow = icon('right');
  const destination = h('span');
  const host = h('b.tunnel-host');
  const pendingRoute = h('div.tunnel-pending-route.hidden');
  const browse = btn('打开', { sm: true, icon: 'globe', onClick: () => {
    const url = localTunnelUrl(t, S.target);
    if (url && tunnelState(t.id)?.status === 'running') window.deck.invoke('app:openLocalTunnel', url).catch(errToast);
  } });
  const meter = tunnelMeter();
  const uptime = h('span.tunnel-uptime');
  const connections = h('span');
  const traffic = h('span.mono');
  const stats = h('div.item-meta.tunnel-stats', meter.el, connections, traffic, uptime);
  const notice = h('div');
  const chips = h('div.tunnel-usage');
  const pacNote = h('span.badge.accent.hidden');
  const control = toggle(false, (on) => toggleTunnel(t, on));
  const check = control.querySelector('input');
  const card = h('div.card.item', { 'data-tunnel-id': t.id },
    h('div', { style: { paddingTop: '6px' } }, dot),
    h('div.item-main',
      h('div.item-title', name, h('span.badge', type, flag), auto, badge),
      h('div.item-line', source, arrow, destination, h('span.muted', '经 ', host)),
      pendingRoute, flow.el, stats, notice, chips),
    h('div.item-actions',
      control, browse,
      btn('监控', { sm: true, icon: 'activity', onClick: () => {
        const target = S.target;
        openTraffic(t, target, { onClear: (id, result) => { if (target === S.target) onClear(id, result); } });
      } }),
      iconBtn('edit', '编辑', () => editTunnel(t, {}, flow)),
      menuButton(() => [
        { label: '复制等价 ssh 命令', icon: 'copy', onClick: () => copyText(sshCommand(activeDefinition(t, tunnelState(t.id)), S.cfg.hosts)) },
        { label: '创建副本', icon: 'layers', onClick: () => editTunnel(null, { ...t, id: undefined, name: `${t.name || ''} 副本`, bindPort: '' }) },
        (tunnelState(t.id)?.status || 'stopped') !== 'stopped' ? { label: '重新连接', icon: 'refresh', onClick: async () => {
          try { await api.core('tunnel.stop', { id: t.id }); } catch (err) { errToast(err); return; }
          toggleTunnel(t, true);
        } } : null,
        '-',
        { label: '删除', icon: 'trash', danger: true, onClick: () => removeTunnel(t) },
      ])));

  let chipKey;
  let previousStatus;
  let lastRouteKey;
  let lastState;
  function paintRoute(state, refresh = false) {
    const key = routeKey(activeDefinition(t, state));
    if (!refresh && key === lastRouteKey) return;
    lastRouteKey = key;
    const { chain, next } = liveTunnelRoute(t, state, S.cfg.hosts);
    const labels = routeNames(chain);
    setText(host, labels);
    setAttr(host, 'title', labels);
    setCircuitHops(flow.el, chain.length - 1);
    setText(pendingRoute, next ? '下次启动经 ' + next : '');
    toggleClass(pendingRoute, 'hidden', !next);
  }
  let sampleScope;
  const sample = (s, reading, source, now) => {
    const running = s?.status === 'running';
    const scope = JSON.stringify([S.target, s?.since, running, source]);
    if (sampleScope === scope && !(running && reading)) return;
    sampleScope = scope;
    flow.sample(running, reading, scope, now);
    meter.sample(running, reading, scope, now);
  };
  const updateState = (s, display) => {
    lastState = s;
    paintRoute(s);
    const status = s?.status || 'stopped';
    const on = enabled(status);
    const running = status === 'running';
    const retrying = status === 'reconnecting';
    const error = status === 'error';
    toggleClass(card, 'is-running', running);
    toggleClass(card, 'is-stopped', status === 'stopped');
    toggleClass(card, 'is-error', error);
    if (status !== previousStatus) {
      if (previousStatus) dot.classList.remove(previousStatus);
      dot.classList.add(status);
      previousStatus = status;
    }
    handshake(running ? 'ready' : status === 'starting' || retrying ? 'waiting' : 'idle', S.target);
    setAttr(dot, 'title', STATUS[status]);
    setAttr(badge, 'class', `badge ${error ? 'red' : retrying ? 'amber' : 'hidden'}`);
    setText(badge, error ? '出错' : retrying ? '重连中' : '');
    if (check.checked !== on) check.checked = on;
    toggleClass(control, 'busy', status === 'starting' || retrying);
    toggleClass(stats, 'hidden', !running);
    toggleClass(browse, 'hidden', !running || !localTunnelUrl(t, S.target));
    if (running) {
      setText(uptime, `已运行 ${duration(Date.now() - s.since)}`);
      setText(connections, `${s.stats.active} 个连接`);
      const counts = display || s.stats;
      setText(traffic, `已传输 ${bytes(counts.down + counts.up)}`);
      setAttr(traffic, 'title', `下行 ${bytes(counts.down)} · 上行 ${bytes(counts.up)} · 累计 ${counts.total} 次连接`);
    }
    if (retrying) {
      const secs = s.nextRetryAt ? Math.max(0, Math.round((s.nextRetryAt - Date.now()) / 1000)) : 0;
      setAttr(notice, 'class', 'warn');
      setText(notice, `${s.error ? s.error + ' · ' : ''}${secs ? secs + ' 秒后' : '立即'}重连（第 ${s.retry} 次）`);
    } else {
      // A running tunnel with a message: up, but not as asked (a reverse tunnel left on loopback).
      const warn = running && !!s.error;
      setAttr(notice, 'class', error ? 'err' : warn ? 'warn' : status === 'starting' ? 'item-meta' : 'hidden');
      setText(notice, error || warn ? s.error : status === 'starting' ? '正在连接…' : '');
    }
    const b = bindOf(t);
    const remoteSide = t.type === 'remote' || t.type === 'rdynamic';
    const port = remoteSide ? s?.remotePort || b.port : b.port;
    setText(source, remoteSide ? `远端 ${endpoint(b.host, port || '自动')}` : endpoint(b.host, port));
    const nextKey = running ? JSON.stringify([t.type, t.proxyMode, t.proxyUser, b.host, port, here(S.target), S.target]) : null;
    const marker = running ? pacBadge(t, S.target) : '';
    setText(pacNote, marker);
    toggleClass(pacNote, 'hidden', !marker);
    if (nextKey !== chipKey) {
      chipKey = nextKey;
      const line = running ? usage(t, port, pacNote) : null;
      chips.replaceChildren(...(line ? [line] : []));
    }
  };
  const configure = (next) => {
    t = next;
    const info = TYPES[t.type] || TYPES.local;
    setText(name, t.name || info.label);
    setAttr(check, 'aria-label', `启停 ${t.name || info.label}`);
    setText(type, info.label);
    setText(flag, info.flag);
    toggleClass(auto, 'hidden', !t.autoStart);
    setText(auto, t.autoStart ? '自动' : '');

    paintRoute(lastState, true);
    const forward = t.type === 'local' || t.type === 'remote';
    toggleClass(arrow, 'hidden', !forward);
    setAttr(destination, 'class', forward ? 'mono' : 'muted');
    const protocol = { http: 'HTTP', socks5: 'SOCKS5', mixed: 'SOCKS5 + HTTP' };
    setText(destination, forward ? `${t.type === 'remote' ? here(S.target) + '侧 ' : ''}${endpoint(t.destHost, t.destPort)}`
      : t.type === 'dynamic' ? protocol[t.proxyMode] || protocol.mixed : `经${isRemote() ? ' ' : ''}${here(S.target)}出口`);
  };
  configure(t);
  cards.set(card, { configure, updateState, sample, rate: () => (lastState?.status === 'running' ? meter.rate() : null), active: () => (lastState?.status === 'running' ? lastState.stats?.active || 0 : 0) });
  return card;
}

function mountList(root) {
  const subtitle = h('div.page-sub');
  const allIcon = h('span.tunnel-action-icon');
  const allLabel = h('span');
  let anyOn;
  const all = btn(h('span.tunnel-action', allIcon, allLabel), {
    onClick: () => {
      if (!anyOn) {
        const warning = tunnels.map((t) => routeWarning(t, S.target) || pacWarning(t, S.target)).find(Boolean);
        if (warning) { toast(warning, 'error'); return; }
      }
      if (anyOn) { stopAll(); return; }
      api.core('tunnel.startAll').catch(errToast);
    },
  });
  function stopAll() {
    const live = tunnels.filter((t) => enabled(states.get(t.id)?.status));
    const connections = live.reduce((n, t) => n + (states.get(t.id)?.stats?.active || 0), 0);
    confirmTarget('停止全部隧道', h('div',
        h('p', `将停止${isRemote() ? ` ${targetName()} 上` : ''} ${live.length} 条隧道：${live.slice(0, 6).map((t) => t.name || TYPES[t.type]?.label).join('、')}${live.length > 6 ? ' 等' : ''}。`),
        connections ? h('p', `${connections} 个正在使用的连接会立即断开。`) : null,
        h('p.muted', '隧道设置不变，之后可再次启动。')),
      '全部停止', (scope) => coreFor(scope, 'tunnel.stopAll'));
  }
  const newTunnel = () => btn('新建隧道', { kind: 'primary', icon: 'plus', onClick: () => editTunnel() });
  const batch = btn('批量新建隧道', { icon: 'layers', onClick: () => openTunnelBatch() });
  const head = h('div.page-head',
    h('div', h('h1.page-title', '隧道与代理'), subtitle), h('div.page-actions', all, batch, newTunnel()));
  const emptyText = h('p');
  const emptyNew = newTunnel();
  const addHost = btn('添加主机', { kind: 'primary', icon: 'server', onClick: () => window.__go('hosts') });
  const empty = h('div',
    h('div.empty', h('div.glyph', icon('tunnel')), h('h3', '暂无隧道'), emptyText, h('div.row', emptyNew, addHost)),
    h('div.section-title', '隧道类型'),
    h('div.list', { style: { marginTop: '8px' } }, Object.values(TYPES).map((v) =>
      h('div.card.item', icon(v.icon), h('div.item-main', h('div.item-title', v.label, h('span.badge', v.flag)), h('div.muted', v.desc))))));
  let runningOnly = false;
  let topologyMode = false;
  const runningCount = h('small');
  const allStates = h('button', { type: 'button', onclick: () => setRunning(false) }, '全部');
  const onlyRunning = h('button', { type: 'button', onclick: () => setRunning(true) }, '运行中', runningCount);
  const hostFilter = h('select.input', { 'aria-label': '筛选隧道主机', onchange: () => applyFilter() });
  const statusFilter = h('div.seg', { role: 'group', 'aria-label': '隧道状态' }, allStates, onlyRunning);
  const viewSwitch = seg([
    { value: 'list', label: '列表', icon: 'list' }, { value: 'topology', label: '拓扑', icon: 'topology' },
  ], 'list', setView);
  viewSwitch.classList.add('tunnel-view-switch');
  setAttr(viewSwitch, 'role', 'group');
  setAttr(viewSwitch, 'aria-label', '隧道视图');
  const filters = h('div.row.tunnel-filter', statusFilter, hostFilter, viewSwitch);
  const noMatches = h('div.empty.hidden', h('h3', '没有匹配的隧道'));
  const list = h('div.list.tunnel-groups');
  const groups = mountTunnelGroups(list, (tunnel) => createTunnelCard(tunnel, onClear),
    (card, tunnel) => cards.get(card).configure(tunnel));
  const topology = mountTunnelTopology({
    onToggle: (id, scope, on) => {
      const tunnel = tunnels.find((entry) => entry.id === id);
      if (scope === S.target && tunnel) toggleTunnel(tunnel, on, scope);
    },
    onLocate: locateTunnel,
    onFilter: () => applyFilter(),
  });
  root.append(head, filters, empty, list, groups.bar, topology.el, noMatches);

  let nodes = new Map();
  let tunnels = [];
  let states = new Map();
  let target;
  const applyFilter = () => {
    const hostId = hostFilter.value;
    const onlyRunning = runningOnly;
    const match = (id, tunnel, runtime) => matchesTunnel(tunnel, runtime.get(id)?.status, hostId, onlyRunning);
    const visible = groups.filter(match, { hostId, runningOnly: onlyRunning });
    const showTopology = topologyMode && S.page === 'tunnels' && tunnels.length > 0;
    toggleClass(list, 'hidden', topologyMode || !tunnels.length);
    if (topologyMode || !tunnels.length) toggleClass(groups.bar, 'hidden', true);
    let hasMatches = visible > 0;
    if (showTopology) {
      toggleClass(topology.el, 'hidden', false);
      hasMatches = topology.update({
        target, name: targetName(target), hosts: S.cfg.hosts,
        tunnels: tunnels.filter((tunnel) => match(tunnel.id, tunnel, states)), states, conns: S.state?.conns,
        online: target === 'local' ? S.coreUp : linkOf(target)?.status === 'connected',
      });
    } else topology.hide();
    toggleClass(noMatches, 'hidden', !tunnels.length || hasMatches);
  };
  function setView(view) {
    topologyMode = view === 'topology';
    viewSwitch.setValue(view);
    applyFilter();
  }

  function locateTunnel(id, scope) {
    const card = nodes.get(id);
    if (scope !== S.target || !card) return;
    if (card.classList.contains('hidden')) {
      hostFilter.value = '';
      setRunning(false);
    }
    setView('list');
    card.closest('.tunnel-group')?.querySelector('.tunnel-group-name[aria-expanded="false"]')?.click();
    setAttr(card, 'tabindex', -1);
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }

  function setRunning(value) {
    runningOnly = value;
    for (const [b, active] of [[allStates, !value], [onlyRunning, value]]) {
      toggleClass(b, 'on', active);
      setAttr(b, 'aria-pressed', active);
    }
    applyFilter();
  }
  let display = new Map();
  let displayEpoch = 0;
  let lastRequest = 0;
  let pending = null;
  const refreshDisplay = () => {
    if (!supportsTraffic() || pending !== null || !tunnels.length || Date.now() - lastRequest < 500) return;
    const epoch = displayEpoch;
    const started = new Map([...states].map(([id, s]) => [id, s.since]));
    lastRequest = Date.now();
    pending = epoch;
    coreFor(target, 'traffic.display', {}).then((values) => {
      if (epoch !== displayEpoch || target !== S.target) return;
      display = new Map(Object.entries(values).filter(([id]) => started.has(id) && started.get(id) === states.get(id)?.since));
      paintState(display);
    }).catch(() => {}).finally(() => { if (pending === epoch) pending = null; });
  };
  const onClear = (id, result) => {
    displayEpoch++;
    pending = null;
    display.set(id, result);
    paintState(new Map([[id, result]]));
  };

  // Only fresh display responses (or new state events on older cores) are samples.
  const paintState = (readings, freshState = false) => {
    const now = performance.now();
    const source = supportsTraffic() ? 'display' : 'state';
    states = new Map((S.state?.tunnels || []).map((s) => [s.id, s]));
    let running = 0;
    for (const [id, card] of nodes) {
      const state = states.get(id);
      const reading = source === 'display' ? readings?.get(id) : freshState ? state?.stats : undefined;
      const view = cards.get(card);
      view.sample(state, reading, source, now);
      view.updateState(state, display.get(id));
      if (state?.status === 'running') running++;
    }
    groups.update(states, display);
    setText(runningCount, running);
    let down = 0;
    let up = 0;
    let active = 0;
    for (const card of nodes.values()) {
      const c = cards.get(card);
      const r = c.rate();
      if (r) { down += r.down; up += r.up; }
      active += c.active();
    }
    setText(subtitle, nodes.size ? `${nodes.size} 条，${running} 条运行中${running ? ` · ↓ ${bytes(Math.round(down))}/s ↑ ${bytes(Math.round(up))}/s · ${active} 个连接` : ''}` : '端口转发、反向隧道、SOCKS/HTTP 代理');
    applyFilter();
    const next = [...states.values()].some((s) => enabled(s.status));
    if (anyOn !== next) {
      anyOn = next;
      allIcon.replaceChildren(icon(anyOn ? 'stop' : 'play'));
      setText(allLabel, anyOn ? '全部停止' : '全部启动');
    }
  };
  const updateState = (fresh = false) => { paintState(null, fresh); refreshDisplay(); };
  const configure = () => {
    tunnels = S.cfg.tunnels;
    const sameTarget = target === S.target;
    target = S.target;
    if (!sameTarget) { displayEpoch++; pending = null; display.clear(); lastRequest = 0; }
    const hostIds = [...new Set(tunnels.map((t) => t.hostId))];
    const hostId = sameTarget && hostIds.length >= 2 && hostIds.includes(hostFilter.value) ? hostFilter.value : '';
    const options = [{ id: '', label: '全部主机' }, ...hostIds.map((id) => ({ id, label: hostLabel(hostById(id)) }))];
    reconcile(hostFilter, options, {
      key: ({ id }) => id,
      create: ({ id, label }) => h('option', { value: id }, label),
      update: (el, { label }) => setText(el, label),
    });
    hostFilter.value = hostId;
    toggleClass(hostFilter, 'hidden', hostIds.length < 2);
    toggleClass(statusFilter, 'hidden', tunnels.length < 2);
    toggleClass(filters, 'hidden', !tunnels.length);
    const hasHosts = S.cfg.hosts.length > 0;
    toggleClass(all, 'hidden', !tunnels.length);
    toggleClass(batch, 'hidden', !hasHosts);
    setAttr(batch, 'title', supportsRoute(target) ? null : UPDATE_ROUTE);
    toggleClass(empty, 'hidden', !!tunnels.length);
    toggleClass(emptyNew, 'hidden', !hasHosts);
    toggleClass(addHost, 'hidden', hasHosts);
    setText(emptyText, hasHosts ? '可创建端口映射、反向隧道或代理。'
      : '请先在「主机」中添加服务器，或从 ~/.ssh/config 导入。');
    nodes = groups.configure(tunnels, target, sameTarget);
    setRunning(sameTarget && tunnels.length >= 2 && runningOnly);
    updateState(!sameTarget);
    for (const cards of list.querySelectorAll('.tunnel-group:not(.hidden) > .tunnel-group-list:not(.hidden)')) staggerList(cards);
  };
  return { configure, updateState, pause: () => { displayEpoch++; pending = null; topology.hide(); } };
}

export default {
  id: 'tunnels',
  title: '隧道',
  icon: 'tunnel',
  mount(el) {
    const inner = h('div.page-inner');
    el.append(h('div.page-scroll', inner));
    this.list = mountList(inner);
    const visible = () => S.page === 'tunnels' && S.cfg;
    subscribe((kind) => {
      if (!visible()) return;
      if (kind === 'cfg') this.list.configure();
      if (kind === 'state') this.list.updateState(true);
    });
    setInterval(() => { if (visible()) this.list.updateState(); }, 1000);
  },
  show() { if (S.cfg) this.list.configure(); },
  hide() { this.list.pause(); },
};

export { errMsg };
