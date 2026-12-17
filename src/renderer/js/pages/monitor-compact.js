// @ts-check
import { h, bytes, reconcile, setAttr, setText, toggleClass } from '../ui.js';
import { updateMeter } from './monitor-samples.js';

/** @typedef {{index: number, name?: string, util?: number | null, memUsed?: number, memTotal?: number}} Gpu */
/** @typedef {{
 * target: string, hostId: string, status: string, error?: string,
 * s?: {cpu?: {total?: number | null}, mem?: {used: number, total: number},
 * disks?: Array<{used: number, size: number}>, gpus?: Gpu[], net?: {rx?: number | null, tx?: number | null}}
 * }} MonitorCard */

/** @param {Pick<MonitorCard, 'target' | 'hostId'>} card */
const cardKey = (card) => card.target + '|' + card.hostId;
/** @param {number | null | undefined} value */
const measured = (value) => Number.isFinite(value) ? Math.max(0, value) : null;
/** @param {number} used @param {number} total */
const ratio = (used, total) => total > 0 ? measured(used / total * 100) : null;
/** @param {number | null} value */
const pct = (value) => value === null ? '—' : Math.round(value) + '%';
/** @param {number | null} value */
const rate = (value) => value === null ? '—' : bytes(value) + '/s';

/** @param {MonitorCard} card */
export function compactMonitorData(card) {
  const s = card.status === 'online' ? card.s : undefined;
  const cpu = measured(s?.cpu?.total);
  const mem = ratio(s?.mem?.used, s?.mem?.total);
  /** @type {number | null} */
  let disk = null;
  for (const item of s?.disks || []) {
    const usage = ratio(item.used, item.size);
    if (usage !== null) disk = Math.max(disk ?? 0, usage);
  }
  const gpus = (s?.gpus || []).map(({ index, name, util, memUsed, memTotal }) => ({
    index, name, util: measured(util), mem: ratio(memUsed, memTotal), memUsed, memTotal,
  }));
  const high = [cpu, mem, disk].some((value) => value >= 90) || gpus.some((gpu) => gpu.util >= 90 || gpu.mem >= 90);
  return {
    key: cardKey(card), high, alert: card.status === 'offline' || high,
    cpu, mem, disk, gpus, rx: measured(s?.net?.rx), tx: measured(s?.net?.tx),
  };
}

function miniMeter() { return h('span.mbar', { 'aria-hidden': 'true' }, h('i')); }

/** @param {string} label @param {boolean} [bar] */
function metric(label, bar = false) {
  return h('span.mon-compact-metric', h('span.muted', label), h('b'), bar ? miniMeter() : null);
}

/** @param {Element} el @param {number | null} value */
function updateMetric(el, value) {
  setText(el.children[1], pct(value));
  if (el.children[2]) updateMeter(el.children[2], value);
  toggleClass(el, 'mon-metric-hot', value >= 90);
}

/** @typedef {ReturnType<typeof compactMonitorData>['gpus'][number]} GpuOverview */
/** @param {HTMLElement} el @param {GpuOverview} gpu */
function updateGpu(el, gpu) {
  const label = '#' + gpu.index + ' ' + pct(gpu.util) + ' / ' + pct(gpu.mem);
  const memory = gpu.mem === null ? '—' : bytes(gpu.memUsed) + ' / ' + bytes(gpu.memTotal);
  setText(el.firstElementChild, label);
  setAttr(el, 'title', 'GPU ' + gpu.index + (gpu.name ? ' · ' + gpu.name : '') + ' · 利用率 ' + pct(gpu.util) + ' · 显存 ' + memory);
  updateMeter(el.lastElementChild, gpu.util);
  toggleClass(el, 'mon-metric-hot', gpu.util >= 90 || gpu.mem >= 90);
}

/**
 * @template {MonitorCard} Card
 * @param {{nameOf: (card: Card) => string, targetName: (target: string) => string, open: (card: Card) => void}} options
 */
export function createCompactMonitor({ nameOf, targetName, open }) {
  const element = h('div.mon-compact');
  /** @type {Map<string, HTMLElement>} */
  let nodes = new Map();

  /** @param {HTMLElement} row @param {Card} card */
  function update(row, card) {
    const data = compactMonitorData(card);
    const [identity, cpu, mem, disk, gpu, net] = row.children;
    const [dot, name, status] = identity.children;
    const offline = card.status === 'offline';
    const online = card.status === 'online';
    const state = offline ? '离线' : card.status === 'reconnecting' ? '正在重连' : online ? (data.high ? '高负载' : '在线') : '正在连接';
    const host = nameOf(card);
    setAttr(dot, 'class', 'dot ' + (offline ? 'error' : online ? 'running' : 'connecting'));
    setText(name, host);
    setAttr(name, 'title', host);
    setText(status, state + (card.target === 'local' ? '' : ' · 经 ' + targetName(card.target)));
    setAttr(status, 'title', offline ? card.error || state : status.textContent);
    toggleClass(row, 'mon-compact-alert', data.alert);
    updateMetric(cpu, data.cpu);
    updateMetric(mem, data.mem);
    updateMetric(disk, data.disk);
    const [, placeholder, gpuRows] = gpu.children;
    toggleClass(placeholder, 'hidden', data.gpus.length > 0);
    reconcile(gpuRows, data.gpus, {
      key: (item) => item.index,
      create: (item) => {
        const el = h('span.mon-mini-gpu', h('span'), miniMeter());
        updateGpu(el, item);
        return el;
      },
      update: updateGpu,
    });
    setText(net.children[1], '↓ ' + rate(data.rx));
    setText(net.children[2], '↑ ' + rate(data.tx));
  }
  return {
    element,
    /** @param {Card[]} cards */
    render(cards) {
      nodes = reconcile(element, cards, {
        key: (card) => cardKey(card),
        create: (card) => {
          const row = h('button.mon-compact-row.card', { type: 'button', 'data-host-id': card.hostId, 'data-target': card.target, onclick: () => open(card) },
            h('span.mon-compact-host', h('span.dot', { 'aria-hidden': 'true' }), h('b.ellipsis'), h('span.muted.ellipsis')),
            metric('CPU', true), metric('内存', true), metric('磁盘'),
            h('span.mon-compact-gpu', h('span.muted', 'GPU 利用率 / 显存'), h('span', '—'), h('span.mon-mini-gpus')),
            h('span.mon-compact-net', h('span.muted', '网络'), h('span.mon-rx', { 'aria-label': '接收' }), h('span.mon-tx', { 'aria-label': '发送' })));
          update(row, card);
          return row;
        },
        update,
      });
    },
    /** @param {Card} card */
    refresh(card) {
      const row = nodes.get(cardKey(card));
      if (row) update(row, card);
    },
  };
}
