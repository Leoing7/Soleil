import { h, modal, seg, bytes, errMsg, toast, cssColor, toggleClass } from '../ui.js';
import { S, subscribe, coreFor, featuresOf, stateOf } from '../store.js';
import { monitorChart } from './monitor-chart.js';

const update = '请更新远程机器上的 Soleil';
const periods = [{ value: '24', label: '最近 24 小时' }, { value: '168', label: '最近 7 天' },
  { value: '720', label: '最近 30 天' }];

const trafficTotals = (up, down) => [h('span', { style: { color: cssColor('blue') } }, '↓ ' + bytes(down)), ' · ',
  h('span', { style: { color: cssColor('green') } }, '↑ ' + bytes(up))];

function trafficChart(label, read) {
  const chart = monitorChart(label,
    () => [read().map((p) => p.down), read().map((p) => p.up)],
    () => read().map((p) => p.at / 1000), { colors: ['blue', 'green'], traffic: true });
  // monitorChart.redraw already coalesces calls into one animation frame.
  let off, resize;
  function show() {
    if (!off) {
      off = subscribe((kind) => { if (kind === 'theme') chart.redraw(); });
      resize = new ResizeObserver(chart.redraw);
      resize.observe(chart.el);
    }
    chart.redraw();
  }
  function hide() {
    off?.();
    off = null;
    resize?.disconnect();
    resize = null;
  }
  return { el: chart.el, show, hide };
}

/** @typedef {{at: number, up: number, down: number}} TrafficPoint */
/** @typedef {{id: string, name: string, points: TrafficPoint[]}} TunnelHistory */

/** @param {TunnelHistory[]} histories @param {number} [hours] */
export function aggregateGroupTraffic(histories, hours) {
  const bucketWidth = hours === 24 ? 15 * 60_000 : hours === 168 ? 2 * 3_600_000 : hours === 720 ? 6 * 3_600_000 : 0;
  /** @type {Map<number, TrafficPoint>} */
  const buckets = new Map();
  let up = 0;
  let down = 0;
  const contributions = histories.map(({ id, name, points }) => {
    let sent = 0;
    let received = 0;
    for (const point of points) {
      const at = bucketWidth ? Math.floor(point.at / bucketWidth) * bucketWidth : point.at;
      const merged = buckets.get(at) || { at, up: 0, down: 0 };
      merged.up += point.up;
      merged.down += point.down;
      buckets.set(at, merged);
      sent += point.up;
      received += point.down;
    }
    up += sent;
    down += received;
    return { id, name, up: sent, down: received, total: sent + received };
  });
  const total = up + down;
  const ranking = contributions.sort((a, b) => b.total - a.total)
    .map((item) => ({ ...item, share: total > 0 ? item.total / total : 0 }));
  return { points: [...buckets.values()].sort((a, b) => a.at - b.at), up, down, total, ranking };
}

export function supportsTraffic(target = S.target) {
  const features = featuresOf(target);
  return !features || features.includes('traffic.history');
}

const stamp = (at, hours) => new Date(at).toLocaleString('zh-CN', hours <= 24
  ? { hour12: false, hour: '2-digit', minute: '2-digit' }
  : { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

/** The long-range history of one tunnel (counts kept by the core), as a tab of the monitor. */
export function historyPanel(tunnel, target = S.target) {
  let points = [];
  let request = 0;
  let hours = '24';
  const summary = h('p.muted', '正在读取流量历史…');
  const chart = trafficChart('隧道上下行流量', () => points);
  const tileOf = (label, tone) => {
    const value = h('div.tm-value');
    const sub = h('div.tm-sub');
    return { el: h(`div.tm-tile${tone ? '.' + tone : ''}`, h('div.tm-label', label), value, sub), value, sub };
  };
  const down = tileOf('下行合计', 'down');
  const up = tileOf('上行合计', 'up');
  const peak = tileOf('最忙时段');
  const busy = tileOf('有流量的时段');
  const rows = h('tbody');
  const content = h('div.tm-live.hidden', h('div.tm-tiles', down.el, up.el, peak.el, busy.el),
    h('div.tm-chart', chart.el, h('div.tm-legend', h('span.down', '下行'), h('span.up', '上行'))),
    h('div.tm-table', h('table', h('thead', h('tr', [['时段', 'wider'], ['下行', 'num'], ['上行', 'num'], ['合计', 'num'], ['占比', 'num']]
      .map(([label, cls]) => h(`th.${cls}`, { scope: 'col' }, label)))), rows)));
  const range = seg(periods, hours, (v) => { hours = v; load(); });
  const el = h('div.tm-history', range, summary, content);

  function paint(result) {
    const total = result.up + result.down;
    const active = points.filter((p) => p.up + p.down > 0);
    const top = active.reduce((a, p) => (!a || p.up + p.down > a.up + a.down ? p : a), null);
    down.value.textContent = bytes(result.down);
    up.value.textContent = bytes(result.up);
    down.sub.textContent = total ? `占 ${Math.round(result.down / total * 100)}%` : '';
    up.sub.textContent = total ? `占 ${Math.round(result.up / total * 100)}%` : '';
    peak.value.textContent = top ? stamp(top.at, +hours) : '—';
    peak.sub.textContent = top ? bytes(top.up + top.down) : '暂无流量';
    busy.value.textContent = String(active.length);
    busy.sub.textContent = `共 ${points.length} 个时段`;
    rows.replaceChildren(...active.slice().reverse().map((p) => h('tr',
      h('td.mono', stamp(p.at, +hours)), h('td.num.down', bytes(p.down)), h('td.num.up', bytes(p.up)), h('td.num', bytes(p.up + p.down)),
      h('td.num', h('span.tm-bar', h('span', { style: { width: `${Math.max(2, Math.round((p.up + p.down) / (total || 1) * 100))}%` } }))))));
    if (!active.length) rows.append(h('tr', h('td.muted', { colSpan: 5 }, '该时间范围内没有流量')));
  }

  async function load() {
    if (!supportsTraffic(target)) { summary.textContent = update; return; }
    const current = ++request;
    try {
      const result = await coreFor(target, 'traffic.history', { id: tunnel.id, hours: +hours });
      if (!el.isConnected || current !== request) return;
      points = result.points;
      toggleClass(summary, 'hidden', true);
      toggleClass(content, 'hidden', false);
      paint(result);
      chart.show();
    } catch (err) {
      if (!el.isConnected || current !== request) return;
      chart.hide();
      toggleClass(content, 'hidden', true);
      toggleClass(summary, 'hidden', false);
      summary.textContent = target !== 'local' && /未知方法/.test(errMsg(err)) ? update : errMsg(err);
    }
  }
  return { el, load, hide() { request++; chart.hide(); } };
}

const statusLabels = { running: '运行中', starting: '正在连接', reconnecting: '等待重连', error: '出错', stopped: '已停止' };

export function openGroupTraffic(name, tunnels, target = S.target) {
  let points = [];
  let request = 0;
  let closed = false;
  const summary = h('p.muted', { role: 'status' });
  const chart = trafficChart('分组上下行流量', () => points);
  const rows = h('tbody');
  const table = h('div.tunnel-rank-scroll.hidden', h('table.tunnel-rank',
    h('thead', h('tr', ['隧道', '下行', '上行', '占比'].map((label) => h('th', { scope: 'col' }, label)))), rows));
  modal({
    title: `组流量 · ${name || '未分组'}`,
    size: 'wide', body: h('div.form.tunnel-traffic-panel', seg(periods, '24', load), summary, chart.el, table),
    actions: [{ label: '关闭' }], onClose: () => { closed = true; chart.hide(); },
  });
  load('24');

  function addRow(entry, status, failure = '') {
    const indicator = status === 'starting' || status === 'reconnecting' ? 'connecting' : status;
    const label = statusLabels[status] || statusLabels.stopped;
    const percent = failure ? '' : (entry.share * 100).toFixed(entry.share === 0 || entry.share === 1 ? 0 : 1) + '%';
    rows.append(h('tr',
      h('th', { scope: 'row', title: failure || undefined }, h(`span.dot.${indicator}`, { title: label, role: 'img', 'aria-label': label }), entry.name || '隧道'),
      h('td.mono', failure ? '—' : bytes(entry.down)), h('td.mono', failure ? '—' : bytes(entry.up)),
      h('td', failure ? '—' : h('div.tunnel-rank-share', h('progress', { max: 1, value: entry.share, 'aria-label': `${entry.name || '隧道'}流量占比` }), percent))));
  }

  async function load(hours) {
    const current = ++request;
    chart.hide();
    toggleClass(chart.el, 'hidden', true);
    toggleClass(table, 'hidden', true);
    if (!supportsTraffic(target)) { summary.textContent = update; return; }
    summary.textContent = '正在读取流量历史…';
    const results = await Promise.allSettled(tunnels.map(async ({ id, name }) => {
      const history = await coreFor(target, 'traffic.history', { id, hours: Number(hours) });
      return { id, name, points: history.points };
    }));
    if (closed || current !== request) return;
    const histories = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
    const failures = results.flatMap((result, i) => result.status === 'rejected' ? [{ tunnel: tunnels[i], error: errMsg(result.reason) }] : []);
    if (!histories.length && failures.length) {
      summary.textContent = target !== 'local' && /未知方法/.test(failures[0].error) ? update : failures[0].error;
      return;
    }
    const aggregate = aggregateGroupTraffic(histories, Number(hours));
    points = aggregate.points;
    summary.replaceChildren(...trafficTotals(aggregate.up, aggregate.down), ` · 合计 ${bytes(aggregate.total)}`,
      failures.length ? ` · ${failures.length} 条读取失败` : '');
    const statuses = new Map((stateOf(target)?.tunnels || []).map((t) => [t.id, t.status]));
    rows.replaceChildren();
    for (const item of aggregate.ranking) addRow(item, statuses.get(item.id) || 'stopped');
    for (const { tunnel, error } of failures) addRow(tunnel, statuses.get(tunnel.id) || 'stopped', error);
    toggleClass(chart.el, 'hidden', !points.length);
    toggleClass(table, 'hidden', !tunnels.length);
    if (points.length) chart.show();
  }
}

export async function clearTraffic(id, target = S.target) {
  if (!supportsTraffic(target)) { toast(update, 'error'); return null; }
  const result = await coreFor(target, 'traffic.clear', { id });
  toast('显示计数已清零，流量历史已保留', 'ok');
  return result;
}
