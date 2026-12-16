// @ts-check
import { h, iconBtn, input, bytes, reconcile, setAttr, setText, toggleClass } from '../ui.js';

import { monitorChart } from './monitor-chart.js';

const pct = (v) => (v == null || Number.isNaN(v) ? '—' : `${Math.round(v)}%`);
const rate = (v) => (v == null ? '—' : `${bytes(v)}/s`);
const percent = (used, total) => total ? (used / total) * 100 : 0;
const gpuMemory = (g) => `${bytes(g.memUsed)} / ${bytes(g.memTotal)}`;
const setStyle = (el, prop, value) => { if (el.style[prop] !== value) el.style[prop] = value; };

function level(el, v) {
  toggleClass(el, 'hot', v >= 90);
  toggleClass(el, 'warm', v >= 70 && v < 90);
}

export function meter(value = 0) {
  const el = h('div.mbar', h('i'));
  updateMeter(el, value, false);
  return el;
}

export function updateMeter(el, v, color = true) {
  setStyle(el.firstElementChild, 'width', `${Math.max(0, Math.min(100, v || 0))}%`);
  if (color) level(el, v);
}

function rows(parent, items, key, make, update) {
  reconcile(parent, items, {
    key,
    create: (item) => {
      const el = make(item);
      update(el, item);
      return el;
    },
    update,
  });
}

function overview(c, b, inspectDisk) {
  const times = () => c.hist.times;
  const cpuChart = monitorChart('CPU 使用率历史', () => [c.hist.cpu], times);
  const memChart = monitorChart('内存使用率历史', () => [c.hist.mem], times, { colors: ['blue'] });
  const netChart = monitorChart('网络速率历史', () => [c.hist.rx, c.hist.tx], times, { network: true, colors: ['green', 'accent'] });
  const load = h('span.muted'); const cpu = h('div.mon-v'); const cores = h('div.mon-cores', { title: '各核心占用' });
  const memory = h('span.muted'); const mem = h('div.mon-v');
  const swapBar = meter(); const swapSize = h('span.muted');
  const swap = h('div.mon-sub', h('span.muted', '交换区'), swapBar, swapSize);
  const rx = document.createTextNode(''); const tx = document.createTextNode('');
  const net = h('div.mon-v.sm'); const ifs = h('div.mon-ifs');
  const gpuTitle = h('div.mon-sec', 'GPU'); const gpus = h('div.mon-gpus');
  const diskTitle = h('div.mon-sec', '磁盘'); const disks = h('div.mon-disks');
  b.append(h('div.mon-grid',
    h('div.mon-tile', h('div.mon-k', 'CPU', load), cpu, cpuChart.el, cores),
    h('div.mon-tile', h('div.mon-k', '内存', memory), mem, memChart.el, swap),
    h('div.mon-tile', h('div.mon-k', '网络', h('span.muted', h('span.mon-rx', '↓ '), rx, '  ', h('span.mon-tx', '↑ '), tx)), net, netChart.el, ifs)),
  gpuTitle, gpus, diskTitle, disks);
  return () => {
    const s = c.s;
    setText(load, s.load ? `负载 ${s.load.map((x) => x.toFixed(2)).join(' ')}` : '');
    setText(cpu, pct(s.cpu?.total));
    const coreValues = s.cpu?.cores || [];
    toggleClass(cores, 'hidden', !coreValues.length);
    rows(cores, coreValues.map((v, i) => ({ v, i })), ({ i }) => i, () => h('i'), (el, { v, i }) => {
      setAttr(el, 'title', `核心 ${i}：${pct(v)}`);
      setStyle(el, 'height', `${Math.max(4, v || 0)}%`);
      level(el, v);
    });
    const m = s.mem || {};
    setText(memory, `${bytes(m.used)} / ${bytes(m.total)}`);
    setText(mem, pct(percent(m.used, m.total)));
    toggleClass(swap, 'hidden', !m.swapTotal);
    updateMeter(swapBar, percent(m.swapUsed, m.swapTotal), false);
    setText(swapSize, `${bytes(m.swapUsed)} / ${bytes(m.swapTotal)}`);
    setText(rx, rate(s.net?.rx));
    setText(tx, rate(s.net?.tx));
    setText(net, `↓ ${rate(s.net?.rx)}`);
    rows(ifs, (s.net?.ifs || []).filter((x) => x.rx || x.tx || x.rxTotal).slice(0, 4), (x) => x.name,
      () => h('div', h('span.mono.ellipsis.mon-if-name'), h('span.muted.mon-if-rate')), (el, x) => {
        setText(el.children[0], x.name);
        setAttr(el.children[0], 'title', x.name);
        setText(el.children[1], `↓ ${rate(x.rx)} ↑ ${rate(x.tx)}`);
      });
    toggleClass(gpuTitle, 'hidden', !s.gpus?.length);
    rows(gpus, s.gpus || [], (g) => g.index, () => h('div.mon-gpu-row',
      h('span.mono'), h('span.ellipsis.mon-gpu-name'), h('span.muted', '利用率'), meter(), h('b'),
      h('span.muted', '显存'), meter(), h('b'), h('span.muted'), h('span.muted'), h('span.muted')), (el, g) => {
      const [id, name, , util, utilText, , memoryBar, memoryText, temp, power, procs] = el.children;
      setText(id, g.index);
      setText(name, g.name);
      setAttr(name, 'title', g.name);
      updateMeter(util, g.util);
      setText(utilText, pct(g.util));
      updateMeter(memoryBar, percent(g.memUsed, g.memTotal));
      setText(memoryText, gpuMemory(g));
      setText(temp, g.temp == null ? '' : `${g.temp}°C`);
      setText(power, g.power == null ? '' : `${Math.round(g.power)}${g.powerLimit ? `/${Math.round(g.powerLimit)}` : ''} W`);
      setText(procs, g.procs.length ? `${g.procs.length} 个进程` : '空闲');
    });
    toggleClass(diskTitle, 'hidden', !s.disks?.length);
    rows(disks, (s.disks || []).slice(0, 12), (d) => d.mount, (d) => h('div.mon-disk',
      h('span.mono.ellipsis'), meter(), h('span.mon-disk-percent'), h('span.muted.mon-disk-capacity'),
      iconBtn('layers', '分析此分区的占用', () => inspectDisk(d.mount))), (el, d) => {
      const [mount, bar, usage, capacity] = el.children;
      const p = percent(d.used, d.size);
      setAttr(el, 'title', `${d.dev}${d.type ? ` · ${d.type}` : ''}`);
      setAttr(mount, 'title', d.mount);
      setText(mount, d.mount);
      updateMeter(bar, p);
      setText(usage, pct(p));
      const amount = `${bytes(d.used)} / ${bytes(d.size)}，剩余 ${bytes(d.avail)}`;
      setText(capacity, amount);
      setAttr(capacity, 'title', amount);
    });
    cpuChart.redraw();
    memChart.redraw();
    netChart.redraw();
  };
}

function processTable(gpu = false) {
  const ctrHead = h('th.ctr-in', '容器');
  const body = h('tbody');
  const el = h('table.mon-t', h('thead', h('tr', h('th', 'PID'), h('th', '用户'), h('th.num', gpu ? '显存' : 'CPU'),
    gpu ? ctrHead : h('th.num', '内存'), gpu ? null : h('th.num', '常驻'), h('th', '命令'))), body);
  return {
    el,
    update(list) {
      const ctr = gpu && list.some((p) => p.ctr);
      toggleClass(ctrHead, 'hidden', !ctr);
      rows(body, list, (p) => p.pid, () => h('tr', h('td.mono'), h('td'), h('td.num'),
        gpu ? h('td.ctr-in') : h('td.num'), gpu ? null : h('td.num'), h('td.mono.ellipsis.cmd')), (row, p) => {
        const [pid, user, first, second, third] = row.children;
        setText(pid, p.pid);
        setText(user, p.user || '—');
        setText(first, gpu ? p.mem == null ? '—' : bytes(p.mem) : `${p.cpu.toFixed(1)}%`);
        if (gpu) {
          toggleClass(second, 'hidden', !ctr);
          toggleClass(second, 'faint', !p.ctr);
          toggleClass(second, 'mono', !!p.ctr && !p.ctrName);
          setAttr(second, 'title', p.ctr ? `容器 ${p.ctrName || ''}（${p.ctr}）` : '');
          setText(second, p.ctrName || p.ctr || '—');
        } else {
          setText(second, `${p.mem.toFixed(1)}%`);
          setText(third, bytes(p.rss));
        }
        setText(row.lastElementChild, p.cmd);
        setAttr(row.lastElementChild, 'title', p.cmd);
      });
    },
  };
}

/**
 * @template {{pid?: number | string, user?: string, cmd?: string}} Process
 * @param {Process[]} list
 * @param {string} query
 */
export function filterProcesses(list, query) {
  const needle = query.trim().toLowerCase();
  if (!needle) return list;
  return list.filter(({ pid, user, cmd }) => [pid, user, cmd].some((value) => String(value ?? '').toLowerCase().includes(needle)));
}

function processes(c, b, refresh) {
  const sort = (key, name) => h('button', { type: 'button', onclick: () => { c.procSort = key; refresh(); } }, name);
  const cpu = sort('cpu', '按 CPU'); const mem = sort('mem', '按内存');
  const table = processTable();
  const scroll = h('div.mon-scroll', table.el); const empty = h('div.mon-msg');
  const search = input({ type: 'search', value: c.procQuery || '', placeholder: '搜索 PID、用户或命令', 'aria-label': '搜索进程', class: 'mon-proc-search' });
  search.addEventListener('input', () => { c.procQuery = search.value; refresh(); });
  b.append(h('div.row.mon-proc-controls', h('div.seg', cpu, mem), search,
    h('span.faint', '只读，不提供结束进程')), scroll, empty);
  return () => {
    const list = filterProcesses(c.s.procs?.[c.procSort] || [], c.procQuery || '');
    toggleClass(cpu, 'on', c.procSort === 'cpu');
    toggleClass(mem, 'on', c.procSort === 'mem');
    toggleClass(scroll, 'hidden', !list.length);
    toggleClass(empty, 'hidden', !!list.length);
    setText(empty, c.procQuery?.trim() ? '无匹配进程' : '无数据');
    table.update(list);
  };
}

function gpuDetails(c, b) {
  const views = new WeakMap();
  return () => rows(b, c.s.gpus || [], (g) => g.index, (g) => {
    const name = h('span'); const meta = h('span.muted');
    const util = meter(); const utilText = h('b');
    const mem = meter(); const memText = h('b');
    const chart = monitorChart('GPU ' + g.index + ' 使用率历史', () => [c.hist.gpu[g.index] || []], () => c.hist.times, { colors: ['purple'] }, true);
    const table = processTable(true);
    const empty = h('div.faint.mon-gpu-empty', '无进程');
    const el = h('div.mon-gpu', h('div.mon-k', name, meta), h('div.mon-gpu-bars',
      h('span.muted', '利用率'), util, utilText, h('span.muted', '显存'), mem, memText), chart.el, table.el, empty);
    views.set(el, { name, meta, util, utilText, mem, memText, redraw: chart.redraw, table, empty });
    return el;
  }, (el, g) => {
    const { name, meta, util, utilText, mem, memText, redraw, table, empty } = views.get(el);
    setText(name, `GPU ${g.index} · ${g.name}`);
    setText(meta, `${g.temp != null ? `${g.temp}°C · ` : ''}${g.power != null ? `${Math.round(g.power)} W` : ''}${g.powerLimit ? ` / ${Math.round(g.powerLimit)} W` : ''}`);
    updateMeter(util, g.util);
    setText(utilText, pct(g.util));
    updateMeter(mem, percent(g.memUsed, g.memTotal));
    setText(memText, gpuMemory(g));
    toggleClass(table.el, 'hidden', !g.procs.length);
    toggleClass(empty, 'hidden', !!g.procs.length);
    table.update(g.procs);
    redraw();
  });
}

export function makeSampleView(view, c, body, { refresh, inspectDisk }) {
  if (view === 'procs') return processes(c, body, refresh);
  if (view === 'gpu') return gpuDetails(c, body);
  return overview(c, body, inspectDisk);
}
