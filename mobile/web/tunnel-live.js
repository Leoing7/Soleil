// @ts-check
import { call, on } from './bridge.js';
import { button, bytes, el, modal, muted } from './ui.js';
import { icon } from './icons.js';

const rate = (n) => bytes(n || 0) + '/s';
const pair = (down, up, format) => '↓ ' + format(down) + ' · ↑ ' + format(up);
const statusNames = { running: '运行中', starting: '正在连接', reconnecting: '正在重连', stopped: '已停止', error: '启动失败' };
const set = (node, text) => { if (node.textContent !== text) node.textContent = text; };

let foreground = true;
let timer;
let generation = 0;
function suspend() {
  foreground = false;
  generation++;
  clearTimeout(timer);
}
on('deck.hidden', suspend);
on('deck.failed', suspend);
on('deck.visible', () => { foreground = true; });

function updateSummary(node, live) {
  const current = live?.status === 'running' ? live.rate : null;
  set(node.firstElementChild, pair(current?.down, current?.up, rate));
  set(node.lastElementChild, '累计 ' + pair(live?.traffic?.down || 0, live?.traffic?.up || 0, bytes));
}

export function trafficSummary(id, name, live) {
  const counters = el('div', { class: 'live-counters' }, el('strong', null), muted('', { class: 'muted tunnel-traffic' }));
  updateSummary(counters, live);
  return el('div', { class: 'live-summary' }, counters,
    button([icon('activity'), '实时流量'], () => openTraffic(id, name), 'sm live-button', { 'aria-haspopup': 'dialog' }));
}

// The engine may coalesce state events when byte counters stop moving. Fetch a
// compact snapshot between events so even a short burst returns to zero promptly.
export function watchTraffic(root, byId) {
  const current = ++generation;
  clearTimeout(timer);
  const counters = [...root.querySelectorAll('[data-tunnel] .live-counters')].map((node) =>
    [node.closest('[data-tunnel]').dataset.tunnel, node]);
  const draw = (snapshot) => {
    for (const [id, node] of counters) updateSummary(node, snapshot.get(id));
  };
  draw(byId);
  if (![...byId.values()].some((t) => t.status === 'running')) return;
  const active = () => current === generation && foreground && !root.hidden && root.isConnected;
  async function poll() {
    if (!active()) return;
    try {
      const { tunnels } = await call('deck.status');
      if (active()) draw(new Map(tunnels.map((t) => [t.id, t])));
    } catch { /* The main page handles disconnection. */ }
    if (active()) timer = setTimeout(poll, 1000);
  }
  timer = setTimeout(poll, 1100);
}

function graph(key, title) {
  const speed = el('strong', { class: 'mono' });
  const peak = muted('');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const line = document.createElementNS(svg.namespaceURI, 'polyline');
  svg.setAttribute('viewBox', '0 0 150 54');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(line);
  const node = el('div', { class: 'live-graph ' + key }, el('h3', null, title), speed, svg, peak);
  function paint(snapshot) {
    const max = snapshot.peak[key];
    const series = snapshot.series;
    const span = Math.max(1, series.length - 1);
    const points = series.map((p, i) => (150 * i / span).toFixed(1) + ',' + (51 - 48 * p[key] / (max || 1)).toFixed(1));
    if (points.length === 1) points.push('150,' + points[0].split(',')[1]);
    line.setAttribute('points', points.join(' '));
    set(speed, rate(snapshot.rate[key]));
    set(peak, '峰值 ' + rate(max));
  }
  return { node, paint };
}

function connectionRow() {
  return el('div', { class: 'live-connection', role: 'listitem' },
    el('p', { class: 'mono privacy-sensitive' }), el('p', { class: 'mono' }), muted(''));
}

// Populate new rows before insertion. Keep existing rows, privacy holds and the
// drawer scroll position while the core reorders connections by transfer rate.
function reconcile(list, connections) {
  const rows = new Map([...list.children].map((node) => [node.dataset.connection, node]));
  const now = Date.now();
  let index = 0;
  for (const conn of connections) {
    const key = String(conn.id);
    const row = rows.get(key) || connectionRow();
    rows.delete(key);
    row.dataset.connection = key;
    const seconds = Math.max(0, Math.floor((now - conn.since) / 1000));
    const age = seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
    set(row.children[0], (conn.from || '—') + ' → ' + (conn.to || '—'));
    set(row.children[1], pair(conn.rateDown, conn.rateUp, rate));
    set(row.children[2], age + ' · 已传输 ' + bytes(conn.down + conn.up));
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
    index++;
  }
  for (const stale of rows.values()) stale.remove();
}

async function openTraffic(id, name) {
  const first = await call('traffic.live', { id });
  if (!foreground || document.getElementById('tunnels-page').hidden || document.querySelector('dialog[open]')) return;
  const down = graph('down', '↓ 下行');
  const up = graph('up', '↑ 上行');
  const status = muted('');
  const count = el('h3', null);
  const total = muted('');
  const list = el('div', { class: 'stack', role: 'list' });
  const empty = muted('暂无活跃连接');
  const error = muted('', { class: 'notice', role: 'status', hidden: true });
  function paint(snapshot) {
    set(status, [name, statusNames[snapshot.status] || snapshot.status,
      snapshot.series.length ? '最近 ' + snapshot.series.length + ' 秒' : '暂无采样'].join(' · '));
    down.paint(snapshot);
    up.paint(snapshot);
    set(count, '活跃连接 · ' + snapshot.active +
      (snapshot.active > snapshot.conns.length ? '（显示前 ' + snapshot.conns.length + ' 条）' : ''));
    set(total, '本次 ' + pair(snapshot.session.down, snapshot.session.up, bytes));
    reconcile(list, snapshot.conns);
    empty.hidden = !!snapshot.conns.length;
    error.hidden = true;
  }
  paint(first);
  const dialog = modal('实时流量', [status, el('div', { class: 'live-graphs' }, down.node, up.node),
    total, count, error, empty, list], { id: 'traffic-live', size: 'half', close: '关闭' });
  let request = 0;
  let refresh;
  async function poll() {
    if (!dialog.open || !foreground) return;
    const seq = ++request;
    try {
      const next = await call('traffic.live', { id });
      if (seq === request && dialog.open) paint(next);
    } catch (reason) {
      if (seq !== request || !dialog.open) return;
      error.textContent = reason.message;
      error.hidden = false;
    }
    if (seq === request && dialog.open) refresh = setTimeout(poll, 1000);
  }
  function pause() { clearTimeout(refresh); request++; }
  const hide = on('deck.hidden', pause);
  const show = on('deck.visible', () => { pause(); void poll(); });
  const fail = on('deck.failed', () => { pause(); dialog.close(); });
  dialog.addEventListener('close', () => { pause(); hide(); show(); fail(); }, { once: true });
  refresh = setTimeout(poll, 1000);
}
