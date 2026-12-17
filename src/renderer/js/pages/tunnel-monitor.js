// @ts-check
import { h, modal, seg, bytes, duration, errMsg, setAttr, setText, toggleClass, reconcile } from '../ui.js';
import { S, coreFor, featuresOf, tunnelState } from '../store.js';
import { monitorChart } from './monitor-chart.js';
import { historyPanel, clearTraffic, supportsTraffic } from './tunnel-traffic.js';
import { TYPES, bindOf, endpoint, here } from './tunnel-route.js';

// One tunnel's traffic, as a traffic monitor shows it: rates now and over the last couple of
// minutes, every open connection (where from, where to, how fast), the ones closed lately and the
// busiest destinations. Polls the core once a second while open; the long-range history is a tab.

const rate = (n) => `${bytes(n)}/s`;
const supportsLive = (target) => { const f = featuresOf(target); return !f || f.includes('traffic.live'); };
const STATUS = { running: '运行中', starting: '正在连接', reconnecting: '等待重连', error: '出错', stopped: '已停止' };

function tile(label, tone) {
  const value = h('div.tm-value');
  const sub = h('div.tm-sub');
  const el = h(`div.tm-tile${tone ? '.' + tone : ''}`, h('div.tm-label', label), value, sub);
  return { el, set: (v, s = '') => { setText(value, v); setText(sub, s); } };
}

// Each table has a distinct key space and a fixed six-cell layout.
export function paintTrafficRows(rows, table, items, now = Date.now()) {
  const targets = table === 'targets';
  const recent = table === 'recent';
  const total = targets ? items.reduce((sum, x) => sum + x.up + x.down, 0) || 1 : 1;
  const fill = (tr, x) => {
    const [first, second, third, down, up, last] = tr.children;
    setText(first, targets ? x.to : x.from || '—');
    setAttr(targets ? first : second, 'title', x.to);
    setText(second, targets ? x.conns : x.to || '—');
    setText(third, targets ? x.active : duration((recent ? x.closedAt : now) - x.since));
    setText(down, targets || recent ? bytes(x.down) : rate(x.rateDown));
    setText(up, targets || recent ? bytes(x.up) : rate(x.rateUp));
    if (targets) {
      const bar = last.firstElementChild.firstElementChild;
      const width = Math.max(2, Math.round((x.up + x.down) / total * 100)) + '%';
      if (bar.style.width !== width) bar.style.width = width;
    } else setText(last, recent ? new Date(x.closedAt).toLocaleTimeString() : bytes(x.up + x.down));
  };
  reconcile(rows, items, {
    key: (x) => table + ':' + (x.id ?? x.to),
    create: (x) => {
      const tr = h('tr', h('td.mono'), h(targets ? 'td.num' : 'td.mono'), h('td.num'),
        h('td.num.down'), h('td.num.up'), h('td.num', targets ? h('span.tm-bar', h('span')) : null));
      fill(tr, x);
      return tr;
    },
    update: fill,
  });
}

/**
 * @param {{ id: string, name?: string, type: string, destHost?: string, destPort?: number }} tunnel @param {string} [target]
 * @param {{ onClear?: (id: string, result: unknown) => void }} [hooks]
 */
export function openTraffic(tunnel, target = S.target, hooks = {}) {
  const info = TYPES[tunnel.type] || TYPES.local;
  const proxy = tunnel.type === 'dynamic' || tunnel.type === 'rdynamic';
  let live = null;
  let timer = 0;
  let closed = false;
  let request = 0;
  let view = 'live';
  let table = proxy ? 'targets' : 'conns';

  const state = h('span.tm-state');
  const route = h('span.mono.muted');
  const head = h('div.tm-head', state, route);
  const down = tile('下行速率', 'down');
  const up = tile('上行速率', 'up');
  const conns = tile('活跃连接');
  const session = tile('本次运行');
  const tiles = h('div.tm-tiles', down.el, up.el, conns.el, session.el);
  const times = () => (live?.series || []).map((p) => p.at / 1000);
  const chart = monitorChart('最近 150 秒上下行速率', () => [(live?.series || []).map((p) => p.down), (live?.series || []).map((p) => p.up)], times,
    { colors: ['blue', 'green'], network: true });
  const legend = h('div.tm-legend', h('span.down', '下行'), h('span.up', '上行'), h('span.muted', '最近 150 秒，每秒一个点'));
  const tabs = seg([
    { value: 'conns', label: '活跃连接' }, { value: 'recent', label: '最近关闭' }, { value: 'targets', label: '目标排行' },
  ], table, (v) => { table = v; paint(); });
  const rows = h('tbody');
  const thead = h('thead');
  const empty = h('div.tm-empty.hidden');
  const grid = h('div.tm-table', h('table', thead, rows), empty);
  const message = h('p.muted.hidden');
  const livePane = h('div.tm-live', tiles, h('div.tm-chart', chart.el, legend), h('div.tm-table-head', tabs), grid, message);
  const history = historyPanel(tunnel, target);
  history.el.classList.add('hidden');
  const views = seg([{ value: 'live', label: '实时' }, { value: 'history', label: '历史' }], 'live', (v) => {
    view = v;
    toggleClass(livePane, 'hidden', v !== 'live');
    toggleClass(history.el, 'hidden', v !== 'history');
    if (v === 'history') history.load();
    else { history.hide(); chart.redraw(); }
  });
  views.classList.add('tm-views');

  modal({
    title: `流量监控 · ${tunnel.name || info.label}`,
    size: 'wide.traffic-monitor',
    body: h('div.tm', h('div.tm-top', views, head), livePane, history.el),
    actions: [
      ...(supportsTraffic(target) ? [{ label: '清零计数', left: true, icon: 'refresh', onClick: async () => {
        const result = await clearTraffic(tunnel.id, target);
        if (result) hooks.onClear?.(tunnel.id, result);
        return false;
      } }] : []),
      { label: '关闭' },
    ],
    onClose: () => { closed = true; clearTimeout(timer); history.hide(); },
  });

  // [label, class]: wide columns take the spare room, num columns are right-aligned figures
  const columns = {
    conns: [['来源', 'wide'], ['目标', 'wide'], ['时长', 'num'], ['下行', 'num'], ['上行', 'num'], ['已传输', 'num']],
    recent: [['来源', 'wide'], ['目标', 'wide'], ['持续', 'num'], ['下行', 'num'], ['上行', 'num'], ['关闭于', 'num']],
    targets: [['目标', 'wider'], ['连接', 'num'], ['进行中', 'num'], ['下行', 'num'], ['上行', 'num'], ['占比', 'num']],
  };
  let headKey = '';
  function paint() {
    const st = live;
    const status = st?.status || tunnelState(tunnel.id)?.status || 'stopped';
    const running = status === 'running';
    setText(state, STATUS[status] || status);
    state.className = `tm-state ${status}`;
    const b = bindOf(tunnel);
    const port = st?.remotePort || b.port;
    setText(route, `${here(target)} ${endpoint(b.host, port || '自动')}${tunnel.type === 'local' || tunnel.type === 'remote' ? ' → ' + endpoint(tunnel.destHost, tunnel.destPort) : ''}${running && st?.since ? ' · 已运行 ' + duration(Date.now() - st.since) : ''}`);
    down.set(rate(running ? st?.rate?.down || 0 : 0), st?.peak?.down ? `峰值 ${rate(st.peak.down)}` : '');
    up.set(rate(running ? st?.rate?.up || 0 : 0), st?.peak?.up ? `峰值 ${rate(st.peak.up)}` : '');
    conns.set(String(st?.active || 0), `累计 ${st?.stats?.total || 0} 次`);
    session.set(`${bytes((st?.session.down || 0) + (st?.session.up || 0))}`, `↓ ${bytes(st?.session.down || 0)} · ↑ ${bytes(st?.session.up || 0)}`);
    chart.redraw();

    if (headKey !== table) {
      headKey = table;
      thead.replaceChildren(h('tr', columns[table].map(([label, cls]) => h(`th.${cls}`, { scope: 'col' }, label))));
    }
    /** @type {any[]} */
    const items = table === 'conns' ? st?.conns || [] : table === 'recent' ? st?.recent || [] : st?.targets || [];
    paintTrafficRows(rows, table, items);
    const counts = { conns: st?.active || 0, recent: st?.recent?.length || 0, targets: st?.targets?.length || 0 };
    tabs.querySelectorAll('button').forEach((button, i) => {
      const key = ['conns', 'recent', 'targets'][i];
      const label = ['活跃连接', '最近关闭', '目标排行'][i];
      setText(button, counts[key] ? `${label} ${counts[key]}` : label);
    });
    toggleClass(empty, 'hidden', items.length > 0);
    setText(empty, !running && table === 'conns' ? '隧道未运行' : table === 'conns' ? '当前没有连接' : table === 'recent' ? '暂无已关闭的连接' : '暂无流量');
  }

  async function poll() {
    if (closed) return;
    if (view === 'live') {
      const current = ++request;
      try {
        const next = await coreFor(target, 'traffic.live', { id: tunnel.id });
        if (closed || current !== request) return;
        live = next;
        toggleClass(message, 'hidden', true);
      } catch (err) {
        if (closed || current !== request) return;
        setText(message, errMsg(err));
        toggleClass(message, 'hidden', false);
      }
      paint();
    }
    timer = window.setTimeout(poll, 1000);
  }

  if (!supportsLive(target)) {
    setText(message, '远程机器上的 Soleil 版本较旧，实时监控需更新后使用；历史流量仍可查看。');
    toggleClass(message, 'hidden', false);
    paint();
    return;
  }
  paint();
  poll();
}
