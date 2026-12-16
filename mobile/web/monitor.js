// @ts-check
import { call, isIOS, notify, on } from './bridge.js';
import { actions, button, bytes, card, el, iconButton, input, muted, pre, searchField, state, title } from './ui.js';

let active;
let activePatrol;
const PATROL_SIZE = 6;
const percent = (n) => Number.isFinite(n) ? Math.round(n) + '%' : '—';
const ratio = (a, b) => b > 0 ? a / b * 100 : NaN;
const usage = (a, b) => b > 0 ? bytes(a) + ' / ' + bytes(b) : '—';
const names = { online: '监控已连接', ready: '监控已连接', error: '离线', reconnecting: '正在重连', connecting: '正在连接', offline: '离线' };

function metric(name, text, value) {
  return el('div', { class: 'metric' }, el('div', { class: 'section-head' }, el('span', null, name), muted(text)),
    Number.isFinite(value) ? el('progress', { 'aria-label': name, max: 100, value: Math.max(0, Math.min(100, value)) }) : null);
}

function display(ref, data) {
  if (active !== ref || data?.hostId !== ref.hostId) return;
  ref.status.textContent = data.error || names[data.status] || '等待采样';
  const s = data.s;
  if (!s) return;
  ref.processes = s.processes || [];
  showProcesses(ref);
  const mem = s.mem;
  const loads = (s.load || []).filter(Number.isFinite).map((value) => value.toFixed(2));
  ref.grid.replaceChildren(metric('CPU', percent(s.cpu?.total), s.cpu?.total),
    metric('内存', usage(mem?.used, mem?.total), ratio(mem?.used, mem?.total)),
    metric('负载（1 / 5 / 15 分钟）', loads.join(' / ') || '—'),
    ...(s.gpus || []).flatMap((gpu) => [
      metric('GPU ' + gpu.index + ' · ' + gpu.name, percent(gpu.util), gpu.util),
      metric('显存 ' + gpu.index, usage(gpu.memUsed, gpu.memTotal), ratio(gpu.memUsed, gpu.memTotal)),
    ]),
    ...(s.disks?.length ? s.disks.map((disk) =>
      metric('磁盘 ' + disk.mount, usage(disk.used, disk.size ?? disk.total), ratio(disk.used, disk.size ?? disk.total))) : [metric('磁盘', '—')]));
}

function showProcesses(ref) {
  const needle = ref.search.value.trim().toLowerCase();
  const filtered = (ref.processes || []).filter((row) =>
    [row.name, row.user, String(row.pid)].some((value) => value?.toLowerCase().includes(needle)));
  ref.results.replaceChildren(...(filtered.length ? filtered.map((row) => el('div', { class: 'section-head' },
    el('div', null, el('strong', null, row.name || '进程'), muted('PID ' + row.pid + (row.user ? ' · ' + row.user : ''), { class: 'muted privacy-sensitive' })),
    muted('CPU ' + percent(row.cpu) + ' · 内存 ' + percent(row.mem)))) : [muted('没有匹配的采样进程')]));
}

on('mon.sample', (data) => { if (active && data) display(active, data); });

async function sample(ref, refresh) {
  ref.status.textContent = refresh ? '正在刷新' : '正在连接';
  try { display(ref, await call('mon.watch', { hostId: ref.hostId, refresh })); }
  catch (error) { if (active === ref) ref.status.textContent = error.message; }
}

export function overview(hostId, viewport) {
  const ref = { hostId, grid: el('div', { class: 'metric-grid', id: 'monitor-metrics' }), status: muted('等待采样', { id: 'monitor-status' }) };
  ref.search = input('process', '', { id: 'process-search', type: 'search', placeholder: '搜索进程名称、PID 或用户', 'aria-label': '搜索进程' });
  ref.results = el('div', { id: 'process-results', class: 'stack process-results' }, muted('等待采样'));
  ref.search.addEventListener('input', () => showProcesses(ref));
  active = ref;
  const frame = card(el('div', { class: 'section-head' }, el('h2', null, '资源监控'), iconButton('refresh', '刷新', () => sample(ref, true))),
    ref.status, ref.grid, !isIOS() && el('h3', null, '采样进程'), !isIOS() && searchField(ref.search), !isIOS() && ref.results);
  let start;
  frame.addEventListener('touchstart', (event) => {
    start = event.touches.length === 1 && viewport.scrollTop === 0 ? event.touches[0].clientY : undefined;
  }, { passive: true });
  frame.addEventListener('touchend', (event) => {
    if (start !== undefined && event.changedTouches[0].clientY - start > 70 && viewport.scrollTop === 0) void sample(ref, true);
    start = undefined;
  }, { passive: true });
  void sample(ref, false);
  return frame;
}

export function stopOverview() {
  if (!active) return;
  active = null;
  notify('mon.unwatch');
}

function meter(label, value) {
  return el('span', { class: 'patrol-meter' },
    el('progress', { max: 100, value: Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0,
      'aria-label': label, 'data-level': value >= 90 ? 'high' : value >= 70 ? 'warm' : undefined }));
}

function patrolStat(label, value) {
  const available = Number.isFinite(value);
  return el('span', { class: 'patrol-stat' },
    el('span', null, label), el('strong', null, available ? Math.round(value) : '—', available && el('small', null, '%')),
    meter(label, value));
}

function patrolSample(ref, data) {
  if (activePatrol !== ref) return;
  const view = ref.rows.get(data?.hostId);
  if (!view) return;
  const { row, label, dot } = view;
  const summary = data.s;
  const cpu = summary?.cpu?.total;
  const memory = ratio(summary?.mem?.used, summary?.mem?.total);
  const online = data.status === 'ready' || data.status === 'online';
  const error = data.status === 'error' || data.status === 'offline';
  dot.className = 'dot ' + (online ? 'online' : error ? 'offline' : data.status);
  row.toggleAttribute('data-alert', error || cpu >= 90 || memory >= 90);
  row.setAttribute('aria-label', label + ' · ' + (names[data.status] || '等待采样'));
  view.stats.replaceChildren(patrolStat('CPU', cpu), patrolStat('内存', memory),
    ...(summary?.gpus || []).map((gpu) => el('span', { class: 'gpu-stat' },
      el('span', null, 'GPU ' + gpu.index, el('b', null, percent(gpu.util) + ' · ' + percent(ratio(gpu.memUsed, gpu.memTotal)))),
      meter('GPU ' + gpu.index, gpu.util))));
  const stamp = new Date();
  view.time.textContent = online ? stamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) :
    error ? '离线' : '—';
  view.time.dateTime = online ? stamp.toISOString() : '';
}

on('mon.patrolSample', (data) => { if (activePatrol) patrolSample(activePatrol, data); });

export function patrolPage(root, showHost) {
  const { hosts } = state();
  const ref = { rows: new Map() };
  activePatrol = ref;
  let page = 0;
  let request = 0;
  let timer;
  async function render() {
    clearTimeout(timer);
    const selected = hosts.slice(page * PATROL_SIZE, (page + 1) * PATROL_SIZE);
    const generation = ++request;
    ref.rows.clear();
    const rows = selected.map((host) => {
      const name = title(host);
      const dot = el('span', { class: 'dot connecting', 'aria-hidden': 'true' });
      const stats = el('span', { class: 'patrol-bars' }, patrolStat('CPU'), patrolStat('内存'));
      const time = el('time', { class: 'patrol-time' }, '—');
      const row = button([
        el('span', { class: 'patrol-name' }, dot, el('strong', null, name),
          host.env ? el('span', { class: 'dot', 'data-env': host.env, 'aria-hidden': 'true' }) : null),
        stats, time,
      ], () => showHost(host.id), '', { class: 'card patrol-host', 'data-patrol-host': host.id, 'aria-label': name + ' · 正在连接' });
      ref.rows.set(host.id, { row, label: name, stats, dot, time });
      return row;
    });
    const first = page === 0;
    const last = (page + 1) * PATROL_SIZE >= hosts.length;
    root.replaceChildren(el('div', { id: 'patrol-grid', class: 'patrol-grid' }, rows));
    if (!rows.length) root.append(muted('尚未添加主机'));
    if (!first || !last) root.append(actions(button('上一组', () => { page--; return render(); }, 'sm', { disabled: first }),
      button('下一组', () => { page++; return render(); }, 'sm', { disabled: last })));
    if (!selected.length) return;
    async function refresh() {
      try {
        const samples = await call(isIOS() ? 'mon.inspect' : 'mon.patrol', { hostIds: selected.map(({ id }) => id) });
        if (generation === request) samples.forEach((data) => patrolSample(ref, data));
      } catch {
        if (activePatrol === ref && generation === request) {
          selected.forEach(({ id }) => patrolSample(ref, { hostId: id, status: 'offline' }));
        }
      } finally {
        if (isIOS() && activePatrol === ref && generation === request) timer = setTimeout(refresh, 5000);
      }
    }
    await refresh();
  }
  void render();
  return () => {
    clearTimeout(timer);
    if (activePatrol !== ref) return;
    activePatrol = undefined;
    if (!isIOS()) notify('mon.stopPatrol');
  };
}

export function forwardForPort(hostId, row, tunnels = []) {
  const destHost = row.addr === '0.0.0.0' ? '127.0.0.1' : row.addr === '::' ? '::1' : row.addr;
  const busy = new Set(tunnels.filter(({ type }) => type === 'local' || type === 'dynamic').map(({ bindPort }) => bindPort));
  let bindPort = row.port < 1024 ? row.port + 10000 : row.port;
  for (let i = 0; busy.has(bindPort) && i < 64512; i++) bindPort = bindPort === 65535 ? 1024 : bindPort + 1;
  return { type: 'local', hostId, bindPort, destHost, destPort: row.port, name: 'TCP ' + row.port, autoStart: false };
}

export function portsPage(hostId, root, editTunnel) {
  let request = 0;
  const rows = el('div', { id: 'ports-list', class: 'stack' });
  root.replaceChildren(card(el('div', { class: 'section-head' }, el('h2', null, 'TCP 监听端口'),
    iconButton('refresh', '刷新', load)), rows));
  void load();
  async function load() {
    const generation = ++request;
    rows.replaceChildren(muted('正在查询端口'));
    try {
      const ports = await call('ports.list', { hostId });
      if (generation !== request) return;
      if (typeof ports === 'string') {
        const output = pre(ports.trim() || '没有 TCP 监听端口');
        output.classList.add('privacy-sensitive');
        rows.replaceChildren(output);
        return;
      }
      rows.replaceChildren(...(ports.length ? ports.map((row) => {
        const address = row.addr.includes(':') ? '[' + row.addr + ']' : row.addr;
        return el('div', { class: 'section-head', 'data-port': row.port },
          el('div', null, el('strong', { class: 'mono privacy-sensitive' }, address + ':' + row.port),
            muted([row.process, row.pid ? 'PID ' + row.pid : null, row.localOnly ? '回环' : null].filter(Boolean).join(' · '))),
          button('创建转发', () => editTunnel(forwardForPort(hostId, row, state().tunnels)), 'ghost'));
      }) : [muted('没有 TCP 监听端口')]));
    } catch (error) { if (generation === request) rows.replaceChildren(muted(error.message)); }
  }
  return () => { request++; };
}
