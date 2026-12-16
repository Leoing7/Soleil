import { prefersReducedMotion, shakeElement, staggerList } from '../motion.js';
import { h, icon, clear, put, btn, iconBtn, select, modal, confirmBox, toast, errToast, errMsg, copyText, bytes, duration, field, input, seg, reconcile, setAttr, setText, toggleClass } from '../ui.js';
import { subscribe, coreFor, cfgOf, targetName, remoteDefs, featuresOf, ensureRemote, hostAddr } from '../store.js';
import { makeSampleView, meter } from './monitor-samples.js';
import { createCompactMonitor } from './monitor-compact.js';
import { HISTORY_LENGTH } from './monitor-chart.js';
import { renderContainers, containersTick } from '../containers.js';
import { renderServices } from './monitor-services.js';
import { renderCron } from './monitor-cron.js';
import { renderPorts } from './monitor-ports.js';

// System monitor (a window of its own): one card per watched host with CPU, memory, disks,
// network, GPUs and processes, plus the host's containers, system details, background jobs started
// from here, and a disk usage scan. Samples come from one long-running command per host in the core.
const deck = window.deck;
const STORE = 'sshdeck.monitor.cards';
const VIEW_STORE = 'sshdeck.monitor.view';
let cards = [];
let gridEl;
let compact;
let viewMode;
let viewControl;
let emptyEl;

const hostsOf = (target) => cfgOf(target)?.hosts || [];
const hostIn = (target, id) => hostsOf(target).find((x) => x.id === id);
const nameOf = (c) => { const x = hostIn(c.target, c.hostId); return x ? x.name || x.host : '（已删除的主机）'; };
const can = (target) => { const f = featuresOf(target); return !f || f.includes('mon'); };

function save() {
  try { localStorage.setItem(STORE, JSON.stringify(cards.map((c) => ({ target: c.target, hostId: c.hostId, iv: c.iv, tab: c.tab, ctrSudo: c.ctrSudo || undefined })))); } catch {}
}

// ---------- a card ----------
function makeCard(def) {
  const c = {
    target: def.target || 'local', hostId: def.hostId, iv: def.iv || 2, tab: def.tab || 'overview', path: def.path || '',
    watch: null, stopped: false, status: 'connecting', error: null, s: null, hist: { times: [], cpu: [], mem: [], rx: [], tx: [], gpu: {} },
    info: null, infoErr: null, jobs: null, jobsErr: null, du: null, duBusy: false, duErr: null, duSeq: 0, procSort: 'cpu',
    ctrSudo: !!def.ctrSudo, saveCards: save,
  };
  c.el = h('div.card.mon-card', { tabindex: '-1', 'data-host-id': c.hostId, 'data-target': c.target });
  c.body = h('div.mon-body');
  c.head = h('div.mon-head');
  c.el.append(c.head, c.body);
  return c;
}

async function startWatch(c) {
  if (!can(c.target)) { c.status = 'offline'; c.error = '该机器上的后台版本较旧，不支持系统监控，请先更新'; refreshCard(c); return; }
  try {
    const r = await coreFor(c.target, 'mon.watch', { hostId: c.hostId, interval: c.iv });
    if (c.stopped) { await unwatch(c, r.id); return; }
    c.watch = r.id;
    c.status = r.status;
    c.error = r.error;
    if (r.s) onSample(c, r.s);
  } catch (err) {
    if (c.stopped) return;
    c.status = 'offline';
    c.error = errMsg(err);
  }
  refreshCard(c);
}

function unwatch(c, id) {
  return coreFor(c.target, 'mon.unwatch', { id }).catch(() => {});
}

function stopWatch(c) {
  c.stopped = true;
  c.duSeq++;
  c.headView?.resize?.disconnect();
  if (c.watch) unwatch(c, c.watch);
  c.watch = null;
}

function push(arr, v) { arr.push(v); if (arr.length > HISTORY_LENGTH) arr.shift(); }

function onSample(c, s) {
  if (c.s && s.t === c.s.t) return;
  c.s = s;
  if (c.status === 'online' && c.tab === 'gpu' && !s.gpus?.length) { c.tab = 'overview'; save(); }
  push(c.hist.times, s.t);
  push(c.hist.cpu, s.cpu ? s.cpu.total : null);
  push(c.hist.mem, s.mem && s.mem.total ? (s.mem.used / s.mem.total) * 100 : null);
  push(c.hist.rx, s.net ? s.net.rx : null);
  push(c.hist.tx, s.net ? s.net.tx : null);
  const gpu = new Map((s.gpus || []).map((g) => [g.index, g.util]));
  for (const index of gpu.keys()) c.hist.gpu[index] ||= [];
  for (const [index, history] of Object.entries(c.hist.gpu)) push(history, gpu.get(+index) ?? null);
}

const tabs = [['overview', '概览'], ['procs', '进程'], ['ports', '端口'], ['gpu', 'GPU'], ['containers', '容器'], ['services', '服务'], ['cron', '定时任务'], ['info', '系统'], ['jobs', '后台任务'], ['disk', '磁盘占用']];

function renderHead(c) {
  if (!c.headView) {
    const dot = h('span.dot');
    const name = h('b.mon-name');
    const relay = h('span.muted');
    const status = h('span');
    const tabBar = h('div.mon-tabs', { role: 'group', 'aria-label': '监控视图' });
    const tabFrame = h('div.mon-tabs-frame', tabBar);
    const syncEdges = () => {
      toggleClass(tabFrame, 'more-left', tabBar.scrollLeft > 1);
      toggleClass(tabFrame, 'more-right', tabBar.scrollWidth - tabBar.clientWidth - tabBar.scrollLeft > 1);
    };
    const reveal = () => {
      const active = tabBar.querySelector('button.on');
      if (!active || !tabBar.clientWidth) return;
      const start = active.offsetLeft - 6;
      const end = active.offsetLeft + active.offsetWidth + 6;
      if (start < tabBar.scrollLeft) tabBar.scrollLeft = Math.max(0, start);
      else if (end > tabBar.scrollLeft + tabBar.clientWidth) tabBar.scrollLeft = end - tabBar.clientWidth;
      syncEdges();
    };
    const resize = window.ResizeObserver ? new window.ResizeObserver(reveal) : null;
    resize?.observe(tabBar);
    tabBar.addEventListener('scroll', syncEdges, { passive: true });
    const ivSel = select([1, 2, 5, 10, 30].map((v) => ({ value: v, label: `${v} 秒` })), c.iv, { class: 'mon-iv', title: '采样间隔' });
    ivSel.addEventListener('change', async () => {
      if (ivSel.disabled) return;
      const interval = +ivSel.value;
      ivSel.disabled = true;
      try {
        const accepted = await coreFor(c.target, 'mon.interval', { hostId: c.hostId, interval });
        if (c.stopped) return;
        if (accepted !== true) throw new Error('未能更新采样间隔，请稍后重试');
        c.iv = interval;
        save();
      } catch (err) { if (!c.stopped) errToast(err); }
      finally { ivSel.value = String(c.iv); ivSel.disabled = false; }
    });
    c.head.append(h('div.mon-identity', dot, name, relay, status), tabFrame,
      h('div.mon-head-controls', ivSel, iconBtn('x', '移除', () => removeCard(c))));
    c.headView = { dot, name, relay, status, tabBar, syncEdges: reveal, resize };
  }
  const { dot, name, relay, status, tabBar, syncEdges } = c.headView;
  const offline = c.status === 'offline';
  setAttr(dot, 'class', `dot ${c.status === 'online' ? 'running' : offline ? 'error' : 'connecting'}`);
  setAttr(dot, 'title', offline ? c.error || '离线' : '');
  const label = nameOf(c);
  setText(name, label);
  setAttr(name, 'title', label);
  const remote = c.target !== 'local';
  toggleClass(relay, 'hidden', !remote);
  if (remote) setText(relay, `经 ${targetName(c.target)}`);
  const uptime = c.s?.uptime;
  toggleClass(status, 'mon-off', offline);
  toggleClass(status, 'muted', !offline);
  toggleClass(status, 'hidden', !offline && !uptime);
  setText(status, offline ? '离线' : uptime ? `已运行 ${duration(uptime * 1000)}` : '');
  const hasGpu = !!c.s?.gpus?.length;
  if (c.headView.hasGpu === hasGpu && c.headView.tab === c.tab) return;
  c.headView.hasGpu = hasGpu;
  c.headView.tab = c.tab;
  const update = (el, [k]) => {
    toggleClass(el, 'on', c.tab === k);
    setAttr(el, 'aria-pressed', c.tab === k);
  };
  reconcile(tabBar, tabs.filter(([k]) => k !== 'gpu' || hasGpu), {
    key: ([k]) => k,
    create: (item) => {
      const [k, label] = item;
      const el = h('button', { type: 'button', onclick: () => { c.tab = k; save(); render(c); } }, label);
      update(el, item);
      return el;
    },
    update,
  });
  syncEdges();
}

function refreshCard(c, sampleOnly = false) {
  if (viewMode === 'compact') compact.refresh(c);
  else render(c, sampleOnly);
}

function render(c, sampleOnly = false) {
  renderHead(c);
  const b = c.body;
  const sampled = c.tab === 'overview' || c.tab === 'procs' || c.tab === 'gpu';
  const view = sampled && !c.s ? 'waiting' : c.tab;
  if (view !== c.bodyView) {
    c.bodyView = view;
    c.sampleUpdate = null;
    clear(b);
    if (view === 'waiting') b.append(h('div.mon-msg'));
    if (sampled && c.s) c.sampleUpdate = makeSampleView(view, c, b, {
      refresh: () => render(c),
      inspectDisk: (mount) => { c.tab = 'disk'; save(); scanDisk(c, mount); },
    });
  }
  if (view === 'waiting') {
    setText(b.firstChild, c.status === 'offline' ? c.error || '离线' : '正在连接…');
    toggleClass(b.firstChild, 'mon-off', c.status === 'offline');
  } else if (c.sampleUpdate) c.sampleUpdate();
  else if (view === 'containers') renderContainers(c, b, () => { if (c.tab === 'containers') render(c); });
  else if (view === 'services') renderServices(c, b);
  else if (view === 'cron') renderCron(c, b);
  else if (view === 'ports') renderPorts(c, b);
  else if (!sampleOnly) {
    clear(b);
    if (view === 'info') renderInfo(c, b);
    if (view === 'jobs') renderJobs(c, b);
    if (view === 'disk') renderDisk(c, b);
  }
}

const INFO_ROWS = [
  ['hostname', '主机名'], ['os', '系统'], ['kernel', '内核'], ['arch', '架构'], ['model', '机型'], ['cpu', 'CPU'],
  ['cores', '逻辑核心'], ['physcores', '物理核心'], ['sockets', 'CPU 插槽'], ['mem', '内存'], ['swap', '交换区'],
  ['gpus', 'GPU'], ['driver', 'NVIDIA 驱动'], ['cuda', 'CUDA（驱动支持）'], ['nvcc', 'CUDA 工具包（nvcc）'],
  ['uptime', '开机时长'], ['virt', '虚拟化'], ['tz', '时区'], ['ips', 'IP 地址'], ['users', '登录用户数'], ['shell', '登录 shell'],
  ['glibc', 'glibc'], ['python', 'Python'], ['docker', 'Docker'], ['tmux', 'tmux'],
];

async function loadInfo(c, fresh) {
  c.infoErr = null;
  try { c.info = await coreFor(c.target, 'mon.info', { hostId: c.hostId, fresh: !!fresh }); } catch (err) { c.infoErr = errMsg(err); }
  if (c.tab === 'info') render(c);
}

function renderInfo(c, b) {
  if (!c.info && !c.infoErr) { b.append(h('div.mon-msg', '正在读取…')); loadInfo(c); return; }
  if (c.infoErr) { b.append(h('div.mon-msg', h('span', { style: { color: 'var(--red)' } }, c.infoErr), ' ', btn('重试', { sm: true, onClick: () => { c.infoErr = null; c.info = null; render(c); } }))); return; }
  const i = c.info;
  const val = (k) => {
    const v = i[k];
    if (v == null || v === '' || (Array.isArray(v) && !v.length)) return null;
    if (k === 'mem' || k === 'swap') return bytes(v);
    if (k === 'uptime') return duration(v * 1000);
    if (k === 'gpus') return v.map((g) => `${g.name}${g.mem ? `（${bytes(g.mem)}）` : ''}`).join('\n');
    if (k === 'virt' && v === 'none') return '无（物理机）';
    return String(v);
  };
  const copy = btn('复制', { sm: true, icon: 'copy', onClick: () => copyText(INFO_ROWS.map(([k, l]) => { const v = val(k); return v ? `${l}：${v.replace(/\n/g, '；')}` : null; }).filter(Boolean).join('\n'), copy) });
  b.append(h('div.kv.mon-info', ...INFO_ROWS.map(([k, l]) => { const v = val(k); return v ? h('div', h('span', l), h('b', { style: { whiteSpace: 'pre-line' } }, v)) : null; })),
    h('div.row', { style: { marginTop: '10px' } }, btn('刷新', { sm: true, icon: 'refresh', onClick: () => { c.info = null; render(c); loadInfo(c, true); } }),
      copy));
}

// ---------- background jobs ----------
async function loadJobs(c) {
  c.jobsErr = null;
  try { c.jobs = await coreFor(c.target, 'jobs.list', { hostId: c.hostId }); } catch (err) { c.jobsErr = errMsg(err); }
  if (c.tab === 'jobs' && !c.stopped) refreshCard(c);
}

function newJob(c, command = '') {
  const { target, hostId } = c;
  const host = hostIn(target, hostId);
  if (!host) { toast('这台主机已不可用', 'error'); return; }
  const endpoint = hostAddr(host);
  const cmd = h('textarea.input.mono', { rows: 4, spellcheck: 'false', value: command, placeholder: '例如：python train.py --epochs 100' });
  const cwd = input({ mono: true, placeholder: '留空：主目录' });
  const name = input({ placeholder: '可选' });
  modal({
    title: `新建后台任务 · ${nameOf(c)}${target === 'local' ? '' : `（经 ${targetName(target)}）`}`, size: 'wide', dismissable: false,
    body: h('div.form', field('命令', cmd, '以 nohup 方式在服务器上运行，断开连接后继续；输出写入任务自己的日志文件（~/.ssh-deck-jobs/）'), h('div.grid2', field('工作目录', cwd), field('名称', name))),
    actions: [{ label: '取消' }, { label: '启动', kind: 'primary', onClick: async () => {
      if (!cmd.value.trim()) {
        cmd.focus();
        shakeElement(cmd);
        toast('请填写命令', 'error');
        return false;
      }
      if (hostAddr(hostIn(target, hostId)) !== endpoint) {
        toast('主机连接信息已变更，请重新打开任务编辑器', 'error');
        return false;
      }
      const r = await coreFor(target, 'jobs.start', { hostId, cmd: cmd.value, cwd: cwd.value.trim(), name: name.value.trim() });
      toast(`已启动：${r.name}（PID ${r.pid}）`, 'ok', { label: '查看日志', onClick: () => jobLog(c, { ...r, running: true }) });
      if (c.el && !c.stopped && c.tab === 'jobs') loadJobs(c);
      return true;
    } }],
  });
}

export function openJobDraft({ target = 'local', hostId, command }) {
  newJob(cards.find((c) => c.target === target && c.hostId === hostId) || { target, hostId }, command);
}

function jobLog(c, j) {
  const pre = h('div.code.big.mon-log', '正在读取…');
  const meta = h('span.muted');
  let timer = null;
  let closed = false;
  let busy = false;
  let loaded = false;
  const refresh = async () => {
    if (closed || busy) return;
    busy = true;
    try {
      const r = await coreFor(c.target, 'jobs.log', { hostId: c.hostId, id: j.id, bytes: 256 * 1024 });
      if (closed) return;
      const atBottom = !loaded || pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
      pre.textContent = r.text || '（暂无输出）';
      meta.textContent = `${bytes(r.size)}${r.truncated ? ' · 仅显示最后 256 KB' : ''}`;
      if (atBottom) pre.scrollTop = pre.scrollHeight;
      loaded = true;
    } catch (err) { if (!closed) pre.textContent = errMsg(err); }
    finally { busy = false; }
  };
  const m = modal({
    title: `${j.name} · 输出`, size: 'wide', body: h('div', pre),
    actions: [{ label: '刷新', onClick: () => { void refresh(); return false; } }, { label: '关闭', kind: 'primary' }],
    onClose: () => { closed = true; clearInterval(timer); },
  });
  m.el.querySelector('.modal-foot .left').append(meta);
  void refresh();
  if (j.running) timer = setInterval(refresh, 3000);
}

function renderJobs(c, b) {
  if (!c.jobs && !c.jobsErr) { b.append(h('div.mon-msg', '正在读取…')); loadJobs(c); return; }
  b.append(h('div.row', { style: { marginBottom: '8px' } }, btn('新建任务', { sm: true, kind: 'primary', icon: 'plus', onClick: () => newJob(c) }), btn('刷新', { sm: true, icon: 'refresh', onClick: () => loadJobs(c) }), h('span.faint', { style: { fontSize: '12px' } }, '只列出 Soleil 启动的任务')));
  if (c.jobsErr) { b.append(h('div.mon-msg', { style: { color: 'var(--red)' } }, c.jobsErr)); return; }
  if (!c.jobs.length) { b.append(h('div.mon-msg', '暂无后台任务')); return; }
  b.append(h('div.mon-scroll', h('table.mon-t.mon-jobs', h('thead', h('tr', h('th', '任务'), h('th', '状态'), h('th', '开始'), h('th', '时长'), h('th', ''))),
    h('tbody', ...c.jobs.map((j) => {
      const now = Date.now() / 1000;
      const st = j.running ? h('span.mon-run', '运行中') : j.exit === null ? h('span.muted', '已结束（未知）') : j.exit === 0 ? h('span.mon-ok', '完成') : h('span.mon-bad', `退出码 ${j.exit}`);
      return h('tr',
        h('td', h('div', h('b', j.name)), h('div.mono.faint.ellipsis.cmd', { title: `${j.cmd}\n目录：${j.cwd}` }, j.cmd.split('\n')[0])),
        h('td', st),
        h('td.dim', new Date(j.started * 1000).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })),
        h('td.dim', duration(((j.ended || now) - j.started) * 1000)),
        h('td.mon-acts',
          btn('日志', { sm: true, kind: 'ghost', onClick: () => jobLog(c, j) }),
          j.running ? btn('停止', { sm: true, kind: 'ghost', onClick: async () => {
            if (!(await confirmBox({ title: '停止任务', message: `停止「${j.name}」（PID ${j.pid}）及其子进程？`, okText: '停止', danger: true }))) return;
            try { await coreFor(c.target, 'jobs.stop', { hostId: c.hostId, id: j.id }); setTimeout(() => loadJobs(c), 800); } catch (err) { errToast(err); }
          } }) : iconBtn('trash', '删除记录和日志', async () => {
            if (!(await confirmBox({ title: '删除任务记录', message: `删除「${j.name}」的记录和日志？`, okText: '删除', danger: true }))) return;
            try { await coreFor(c.target, 'jobs.remove', { hostId: c.hostId, id: j.id }); loadJobs(c); } catch (err) { errToast(err); }
          })));
    })))));
}

// ---------- disk usage ----------
async function scanDisk(c, p) {
  const path = p ?? c.path;
  if (c.duBusy && path === c.path) return;
  const seq = ++c.duSeq;
  c.path = path;
  c.duBusy = true;
  c.du = c.duErr = null;
  // renderDisk starts the initial scan itself. Only explicit path changes need another render.
  if (p !== undefined) refreshCard(c);
  try {
    const dir = path || await coreFor(c.target, 'sftp.home', { hostId: c.hostId });
    if (seq !== c.duSeq) return;
    const du = await coreFor(c.target, 'sftp.usage', { hostId: c.hostId, path: dir });
    if (seq !== c.duSeq) return;
    c.du = du;
    c.path = du.path || dir;
  } catch (err) {
    if (seq !== c.duSeq) return;
    c.duErr = errMsg(err);
  }
  c.duBusy = false;
  if (c.tab === 'disk') refreshCard(c);
}

function renderDisk(c, b) {
  if (!c.du && !c.duBusy && !c.duErr) scanDisk(c);
  const pathIn = input({ value: c.path, mono: true, placeholder: '留空：主目录' });
  pathIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) scanDisk(c, pathIn.value.trim()); });
  const up = () => { const t = (c.path || '/').replace(/\/+$/, ''); scanDisk(c, t.slice(0, t.lastIndexOf('/')) || '/'); };
  b.append(h('div.row', { style: { marginBottom: '8px' } }, iconBtn('up', '上一级', up), pathIn, btn(c.duBusy ? '扫描中…' : '分析', { sm: true, kind: 'primary', disabled: c.duBusy, onClick: () => scanDisk(c, pathIn.value.trim()) }),
    c.du ? btn('在文件窗口打开', { sm: true, kind: 'ghost', onClick: () => deck.invoke('app:openFilesWindow', { target: c.target, hostId: c.hostId, path: c.path }) }) : null));
  if (c.duErr) { b.append(h('div.mon-msg', { style: { color: 'var(--red)' } }, c.duErr)); return; }
  if (!c.du) { b.append(h('div.mon-msg', '正在扫描，大目录可能需要一段时间…')); return; }
  const items = c.du.items || [];
  const total = items.reduce((a, x) => a + x.bytes, 0) || 1;
  put(b, h('div.muted', { style: { fontSize: '12px', marginBottom: '6px' } }, `${c.du.path} · 共 ${bytes(total)}${c.du.partial ? '（部分目录无法读取）' : ''}`),
    h('div.mon-scroll.du', ...items.slice(0, 200).map((x) => h(`div.du-row${x.dir ? '.dir' : ''}`, { onclick: x.dir ? () => scanDisk(c, `${c.du.path.replace(/\/$/, '')}/${x.name}`) : undefined },
      icon(x.dir ? 'folder' : 'file'), h('span.ellipsis.mono', x.name), meter((x.bytes / total) * 100), h('span', bytes(x.bytes)), h('span.muted', `${((x.bytes / total) * 100).toFixed(1)}%`)))),
    (c.du.big || []).length ? h('div.mon-sec', '最大的文件') : null,
    (c.du.big || []).length ? h('div.mon-scroll.du.small', ...c.du.big.slice(0, 30).map((x) => h('div.du-row', icon('file'), h('span.ellipsis.mono', { title: x.path }, x.path), h('span', bytes(x.bytes))))) : null);
}

// ---------- cards ----------
function setView(mode) {
  if (mode === viewMode) return;
  viewMode = mode;
  viewControl.setValue(mode);
  try { localStorage.setItem(VIEW_STORE, mode); } catch {}
  const condensed = mode === 'compact';
  toggleClass(gridEl, 'hidden', condensed);
  toggleClass(compact.element, 'hidden', !condensed);
  if (condensed) compact.render(cards);
  else for (const c of cards) { render(c); c.headView.syncEdges(); }
}

function openCard(c) {
  setView('detail');
  c.el.focus({ preventScroll: true });
  c.el.scrollIntoView?.({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
}

function addCard(def) {
  const existing = cards.find((c) => c.target === (def.target || 'local') && c.hostId === def.hostId);
  if (existing) {
    if (def.tab) {
      existing.tab = def.tab;
      if (def.tab === 'disk' && def.path) scanDisk(existing, def.path);
      else refreshCard(existing);
    }
    return existing;
  }
  const c = makeCard(def);
  cards.push(c);
  gridEl.append(c.el);
  refreshCard(c);
  startWatch(c);
  return c;
}

function addCards(defs, stagger = true) {
  const added = defs.map(addCard);
  save();
  updateCards();
  if (stagger) staggerList(viewMode === 'compact' ? compact.element : gridEl);
  return added;
}

function removeCard(c) {
  stopWatch(c);
  c.el.remove();
  cards = cards.filter((x) => x !== c);
  save();
  updateCards();
}

function updateCards() {
  toggleClass(emptyEl, 'hidden', cards.length > 0);
  if (viewMode === 'compact') compact.render(cards);
}

function pickHost(anchor) {
  const choices = h('div.mon-host-choices');
  const content = modal({ title: '添加监控', body: choices, actions: [{ label: '取消' }], onClose: () => anchor.focus() });
  const renderChoices = () => {
    clear(choices);
    const targets = ['local', ...remoteDefs().map((d) => d.id)];
    const watched = new Set(cards.map((c) => c.target + '|' + c.hostId));
    const isWatched = (target, hostId) => watched.has(target + '|' + hostId);
    const groupChoices = h('div.mon-host-groups');
    const pick = (defs) => { content.close(); addCards(defs); };
    for (const target of targets) {
      const groups = new Map();
      for (const host of hostsOf(target)) {
        if (!host.group || isWatched(target, host.id)) continue;
        if (!groups.has(host.group)) groups.set(host.group, []);
        groups.get(host.group).push({ target, hostId: host.id });
      }
      for (const [group, defs] of groups) {
        const label = (target === 'local' ? '' : targetName(target) + ' ▸ ') + group + '（+' + defs.length + ' 台）';
        groupChoices.append(btn(label, { icon: 'layers', onClick: () => pick(defs) }));
      }
    }
    if (groupChoices.childElementCount) choices.append(h('div.mon-host-group-head', '按分组添加'), groupChoices);
    for (const target of targets) {
      if (target !== 'local' && !cfgOf(target)) {
        choices.append(btn(`${targetName(target)}：载入主机列表…`, {
          icon: 'server', onClick: () => ensureRemote(target).then(renderChoices, errToast),
        }));
        continue;
      }
      for (const x of hostsOf(target)) {
        const on = isWatched(target, x.id);
        choices.append(btn(`${target === 'local' ? '' : `${targetName(target)} ▸ `}${x.name || x.host}${on ? '（已在列表中）' : ''}`, {
          icon: 'server', disabled: on, onClick: () => pick([{ target, hostId: x.id }]),
        }));
      }
    }
    if (!choices.childElementCount) choices.append(h('p.muted', '暂无主机'));
  };
  renderChoices();
  (choices.querySelector('button:not(:disabled)') || content.el.querySelector('.modal-foot button')).focus();
}

export default {
  id: 'monitor',
  title: '系统监控',
  icon: 'zap',
  mount(el) {
    gridEl = h('div.mon-cards');
    compact = createCompactMonitor({ nameOf, targetName, open: openCard });
    viewControl = seg([{ value: 'detail', label: '详细', icon: 'list' }, { value: 'compact', label: '紧凑', icon: 'grid' }], 'detail', setView);
    setAttr(viewControl, 'role', 'group');
    setAttr(viewControl, 'aria-label', '监控布局');
    const addBtn = btn('添加监控', { icon: 'plus', kind: 'primary', onClick: () => pickHost(addBtn) });
    emptyEl = h('div.empty', h('div.glyph', icon('zap')), h('p', '选择主机后开始采样。'));
    el.append(h('div.monitor',
      h('div.mon-page-head', h('h1', '系统监控'), h('span.muted', 'CPU、内存、磁盘、网络、GPU 与进程'), h('span.grow'), viewControl, addBtn),
      emptyEl, gridEl, compact.element));
    viewMode = undefined;
    let savedView;
    try { savedView = localStorage.getItem(VIEW_STORE); } catch {}
    setView(savedView === 'compact' ? 'compact' : 'detail');
    window.addEventListener('resize', () => {
      if (viewMode === 'compact') return;
      for (const c of cards) { c.sampleUpdate?.(); c.headView?.syncEdges(); }
    });
    window.addEventListener('pagehide', () => { for (const c of cards) stopWatch(c); });
    subscribe((kind, data) => {
      if (kind === 'mon') {
        for (const c of cards) {
          if (c.target !== data.target || c.hostId !== data.hostId) continue;
          c.status = data.status; c.error = data.error;
          if (data.s) onSample(c, data.s);
          refreshCard(c, true);
        }
      }
      if (kind === 'theme' && viewMode === 'detail') for (const c of cards) c.sampleUpdate?.();
      if (kind === 'cfg' || kind === 'local-cfg' || kind === 'remote') {
        if (viewMode === 'compact') compact.render(cards);
        else for (const c of cards) { renderHead(c); c.headView.syncEdges(); }
      }
    });
    // a second "monitor" request while this window is open adds the host here
    deck.on('nav', async (arg) => {
      if (!arg?.add) return;
      const target = arg.add.target || 'local';
      try {
        if (target !== 'local' && !cfgOf(target)) await ensureRemote(target);
        const [c] = addCards([arg.add]);
        if (arg.add.tab || viewMode === 'detail') openCard(c);
      } catch (err) { errToast(err); }
    });
    // job lists of the cards on screen refresh by themselves
    setInterval(() => { for (const c of cards) if (viewMode === 'detail' && c.tab === 'jobs' && c.jobs && document.visibilityState === 'visible') loadJobs(c); }, 8000);
    // and so do container lists (every 10 seconds, with resource use)
    setInterval(() => { if (viewMode === 'detail') for (const c of cards) containersTick(c, () => { if (c.tab === 'containers') refreshCard(c); }); }, 2000);
  },
  async show(arg) {
    let saved = [];
    try { saved = JSON.parse(localStorage.getItem(STORE) || '[]'); } catch {}
    saved = (Array.isArray(saved) ? saved : []).filter((d) => d && d.hostId);
    // Merge a window-open request into a saved card before the first automatic scan.
    const want = saved;
    if (arg?.hostId) {
      const target = arg.target || 'local';
      const i = want.findIndex((d) => (d.target || 'local') === target && d.hostId === arg.hostId);
      const existing = i < 0 ? {} : want.splice(i, 1)[0];
      want.push({ ...existing, ...arg, target, tab: arg.tab || existing.tab });
    }
    // remote machines' host lists, without switching this window to them
    for (const t of new Set(want.map((d) => d.target || 'local'))) {
      if (t !== 'local' && remoteDefs().some((d) => d.id === t)) await ensureRemote(t).catch((err) => toast(`${targetName(t)}：${errMsg(err)}`, 'error'));
    }
    const added = addCards(want.filter((d) => hostIn(d.target || 'local', d.hostId)));
    if (arg?.tab && added.at(-1)?.hostId === arg.hostId && added.at(-1)?.target === (arg.target || 'local')) openCard(added.at(-1));
  },
};
