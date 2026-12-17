import { h, icon, clear, put, btn, iconBtn, modal, confirmBox, contextMenu, toast, errToast, errMsg, bytes, duration, field, input, reconcile, setAttr, setText, toggleClass, pager } from './ui.js';
import { coreFor, cfgOf, featuresOf, targetName } from './store.js';

// The 容器 tab of a monitor card: the host's Docker / Podman containers grouped by compose
// project, with state, resource use and the GPUs they use; logs, a shell inside, start / stop /
// restart / pause / remove (each confirmed), details, images, and forwarding a published port to
// this computer. Card state lives in c.ct; c.ctrSudo is root mode (docker through sudo).
const deck = window.deck;
const REFRESH_MS = 10000;
const STATUS_FILTERS = [['all', '全部'], ['running', '运行中'], ['stopped', '已退出']];
const ACTIVE_STATES = new Set(['running', 'paused', 'restarting']);
const STOPPED_STATES = new Set(['exited', 'created', 'dead']);
const statusOf = (x) => ACTIVE_STATES.has(x.state) ? 'running' : STOPPED_STATES.has(x.state) ? 'stopped' : null;
const matchesText = (x, q) => !q || [x.name, x.image, x.project, x.service].some((v) => String(v || '').toLowerCase().includes(q));

const hostsOf = (target) => cfgOf(target)?.hosts || [];
const call = (c, method, params = {}) => coreFor(c.target, method, { hostId: c.hostId, sudo: !!c.ctrSudo, ...params });
const pct = (v) => (v == null ? '—' : `${v >= 10 ? Math.round(v) : v.toFixed(1)}%`);
const tcp = (p) => p.proto === 'tcp';

export function containerState(c) {
  if (!c.ct) c.ct = { list: null, err: null, busy: false, again: false, view: 'list', filter: '', statusFilter: 'all', collapsed: new Set(), images: null, df: null, imgErr: null, imgBusy: false, at: 0 };
  c.ct.statusFilter ??= 'all';
  c.ct.collapsed ??= new Set();
  return c.ct;
}

// Newer cores only.
function supported(c) { const f = featuresOf(c.target); return !f || f.includes('docker'); }

// Containers, then their resource use (a second or two later); later rounds with resource use.
export async function loadContainers(c, rerender) {
  const ct = containerState(c);
  if (ct.busy) { ct.again = true; return; }
  ct.busy = true;
  const sudo = !!c.ctrSudo;
  try {
    if (!ct.list) {
      const r = await call(c, 'docker.list');
      if (sudo !== !!c.ctrSudo) return;
      Object.assign(ct, { list: r.containers, engine: r.engine, version: r.version, err: null });
      rerender();
    }
    const r = await call(c, 'docker.list', { stats: true });
    if (sudo !== !!c.ctrSudo) return;
    Object.assign(ct, { list: r.containers, engine: r.engine, version: r.version, statsErr: r.statsError || null, err: null, at: Date.now() });
  } catch (err) {
    if (sudo === !!c.ctrSudo) { ct.err = errMsg(err); ct.list = null; }
  } finally {
    ct.busy = false;
    rerender();
    if (ct.again) { ct.again = false; loadContainers(c, rerender); }
  }
}

// Called every few seconds by the monitor: the list on screen is kept fresh.
export function containersTick(c, rerender) {
  const ct = c.ct;
  if (!ct || c.tab !== 'containers' || ct.view !== 'list' || !ct.list || ct.busy || document.visibilityState !== 'visible') return;
  if (Date.now() - ct.at >= REFRESH_MS) loadContainers(c, rerender);
}

// GPU use per container (short id) from the monitor's latest sample: { gpus: [index], mem }
export function gpuByContainer(s) {
  const out = new Map();
  for (const g of (s && s.gpus) || []) {
    for (const p of g.procs || []) {
      if (!p.ctr) continue;
      const e = out.get(p.ctr) || { gpus: [], mem: 0 };
      if (!e.gpus.includes(g.index)) e.gpus.push(g.index);
      e.mem += p.mem || 0;
      out.set(p.ctr, e);
    }
  }
  return out;
}

function stateText(x) {
  const now = Date.now();
  if (x.state === 'running') return [`运行 ${x.startedAt ? duration(now - x.startedAt) : ''}`.trim(), 'mon-run'];
  if (x.state === 'paused') return ['已暂停', 'ctr-warn'];
  if (x.state === 'restarting') return ['正在重启', 'ctr-warn'];
  if (x.state === 'exited') return [`已退出（${x.exitCode == null ? '?' : x.exitCode}）${x.finishedAt ? `· ${duration(now - x.finishedAt)}前` : ''}`, x.exitCode ? 'mon-bad' : 'muted'];
  if (x.state === 'created') return ['已创建，未启动', 'muted'];
  if (x.state === 'dead') return ['异常（dead）', 'mon-bad'];
  return [x.status || x.state, 'muted'];
}
const dotOf = (x) => (x.state === 'running' ? (x.health === 'unhealthy' ? 'error' : 'running') : x.state === 'paused' || x.state === 'restarting' ? 'connecting' : '');

const portText = (p) => (p.host ? `${p.ip && p.ip !== '0.0.0.0' ? `${p.ip}:` : ''}${p.host}${p.hostEnd ? `-${p.hostEnd}` : ''}→${p.port}${p.portEnd ? `-${p.portEnd}` : ''}` : `${p.port}${p.portEnd ? `-${p.portEnd}` : ''}`) + (p.proto !== 'tcp' ? `/${p.proto}` : '');

// ---------- actions ----------
const VERBS = { start: '启动', stop: '停止', restart: '重启', pause: '暂停', unpause: '恢复', kill: '强制停止', remove: '删除' };

async function act(c, xs, action, rerender) {
  if (!xs.length) { toast('没有可以这样操作的容器', 'error'); return; }
  const names = xs.map((x) => x.name);
  const one = names.length === 1 ? `「${names[0]}」` : `${names.length} 个容器（${names.slice(0, 5).join('、')}${names.length > 5 ? ' 等' : ''}）`;
  const running = xs.some((x) => x.state === 'running' || x.state === 'paused' || x.state === 'restarting');
  const ask = {
    stop: { message: `停止${one}？容器内的进程会收到停止信号，超时后被强制结束。`, danger: false },
    restart: { message: `重启${one}？服务会短暂中断。`, danger: false },
    pause: { message: `暂停${one}？其中的进程会被冻结，直到恢复。`, danger: false },
    kill: { message: `强制停止${one}？进程会被立即结束，来不及保存数据。`, danger: true },
    remove: { message: `删除${one}？${running ? '其中正在运行的会先被强制停止。' : ''}容器内未存放在卷或挂载目录中的数据会丢失，无法恢复。`, danger: true },
  }[action];
  if (ask && !(await confirmBox({ title: `${VERBS[action]}容器`, message: ask.message, okText: VERBS[action], danger: ask.danger }))) return;
  const t = toast(`正在${VERBS[action]}${one}…`);
  try {
    await call(c, 'docker.action', { ids: names, action, force: action === 'remove' && running });
    t.remove();
    toast(`已${VERBS[action]}${one}`, 'ok');
  } catch (err) { t.remove(); errToast(err); }
  loadContainers(c, rerender);
}

function openLogs(c, x) {
  deck.invoke('app:openWindow', 'logview', { target: c.target, hostId: c.hostId, container: x.name, sudo: c.ctrSudo ? '1' : '' }).catch(errToast);
}

function openShell(c, x) {
  if (x.state !== 'running') { toast('容器没有在运行', 'error'); return; }
  deck.invoke('app:focusMain', { page: 'terminal', arg: { target: c.target, hostId: c.hostId, container: { name: x.name, sudo: !!c.ctrSudo } } }).catch(errToast);
}

// A published port (or, unpublished, the container's own address) to a port on this computer:
// a local tunnel through the host.
async function forward(c, x, p) {
  if (!tcp(p)) { toast('只能转发 TCP 端口', 'error'); return; }
  let destHost; let destPort;
  if (p.host) { destHost = !p.ip || p.ip === '0.0.0.0' || p.ip === '::' ? '127.0.0.1' : p.ip; destPort = p.host; } else {
    try {
      const d = await call(c, 'docker.inspect', { id: x.name });
      destHost = (d.networks.find((n) => n.ip) || {}).ip;
    } catch (err) { errToast(err); return; }
    if (!destHost) { toast('容器没有可直接访问的 IP（可能使用 host 网络或未运行）', 'error'); return; }
    destPort = p.port;
  }
  const tunnels = cfgOf(c.target)?.tunnels || [];
  const same = tunnels.find((t) => t.type === 'local' && t.hostId === c.hostId && t.destHost === destHost && +t.destPort === +destPort);
  const local = input({ value: String(same ? same.bindPort : destPort >= 1024 ? destPort : 10000 + destPort), mono: true, inputmode: 'numeric' });
  const here = c.target === 'local' ? '本机' : targetName(c.target);
  const start = async (t) => {
    const r = await coreFor(c.target, 'tunnel.start', { id: t.id });
    if (r && r.status === 'error') throw new Error(r.error || '隧道启动失败');
    toast(`已转发：${here} 127.0.0.1:${t.bindPort} → ${x.name}:${p.port}`, 'ok', c.target === 'local' ? { label: '在浏览器打开', onClick: () => deck.invoke('app:openExternal', `http://127.0.0.1:${t.bindPort}/`) } : undefined);
  };
  modal({
    title: `转发端口 · ${x.name}:${p.port}`, size: 'narrow',
    body: h('div.form',
      h('p.muted', `${destHost}:${destPort} → ${here}`),
      same ? h('div.callout', icon('info'), h('span', `已有转发「${same.name || '未命名'}」`)) : field(`${here}端口`, local)),
    actions: [{ label: '取消' }, { label: same ? '启动' : '转发', kind: 'primary', onClick: async () => {
      if (same) { await start(same); return true; }
      const port = +local.value;
      if (!(port > 0 && port < 65536)) { toast('端口要在 1–65535 之间', 'error'); return false; }
      const def = { type: 'local', name: `容器 ${x.name}:${p.port}`, hostId: c.hostId, bindPort: port, destHost, destPort, autoStart: false };
      const cfgOp = (name, ...args) => (c.target === 'local' ? deck.invoke(`cfg:${name}`, ...args) : coreFor('local', 'remote.call', { id: c.target, method: `cfg.${name}`, params: args }));
      const saved = await cfgOp('saveTunnel', def, {});
      // a port already taken here: the new tunnel goes again, so another try does not leave one behind
      try { await start(saved); } catch (err) { await cfgOp('deleteTunnel', saved.id).catch(() => {}); throw err; }
      return true;
    } }],
  });
}

function portChips(c, item, ports) {
  const x = item();
  if (!ports.length) return h('span.faint', '—');
  return h('div.ctr-ports', ...ports.slice(0, 6).map((p) => h(`button.ctr-port${p.host ? '.pub' : ''}`, {
    type: 'button',
    title: p.host ? `已发布到服务器端口 ${p.host}（${p.ip || '所有地址'}）。点击转发到本机` : `未发布，只能经容器 IP 访问。点击转发到本机`,
    disabled: !tcp(p) || x.state !== 'running',
    onclick: () => forward(c, item(), p),
  }, portText(p))), ports.length > 6 ? h('span.faint', `+${ports.length - 6}`) : null);
}

function rowMenu(c, x, rerender, anchor) {
  const r = anchor.getBoundingClientRect();
  const on = x.state === 'running';
  const dir = x.labels && x.labels['com.docker.compose.project.working_dir'];
  contextMenu(r.left - 150, r.bottom + 4, [
    { label: '详情', icon: 'info', onClick: () => details(c, x, rerender) },
    { label: '日志', icon: 'logs', onClick: () => openLogs(c, x) },
    { label: '终端', icon: 'terminal', disabled: !on, onClick: () => openShell(c, x) },
    dir ? { label: '打开 compose 目录', icon: 'folder', onClick: () => deck.invoke('app:openFilesWindow', { target: c.target, hostId: c.hostId, path: dir }) } : null,
    '-',
    !on && x.state !== 'paused' ? { label: '启动', icon: 'play', onClick: () => act(c, [x], 'start', rerender) } : null,
    on || x.state === 'restarting' ? { label: '停止', icon: 'stop', onClick: () => act(c, [x], 'stop', rerender) } : null,
    on || x.state === 'exited' ? { label: '重启', icon: 'refresh', onClick: () => act(c, [x], 'restart', rerender) } : null,
    on ? { label: '暂停', icon: 'stop', onClick: () => act(c, [x], 'pause', rerender) } : null,
    x.state === 'paused' ? { label: '恢复', icon: 'play', onClick: () => act(c, [x], 'unpause', rerender) } : null,
    on || x.state === 'restarting' ? { label: '强制停止', icon: 'power', danger: true, onClick: () => act(c, [x], 'kill', rerender) } : null,
    '-',
    { label: '删除', icon: 'trash', danger: true, onClick: () => act(c, [x], 'remove', rerender) },
  ], anchor);
}

const rowViews = new WeakMap();

function containerRow(c, rerender) {
  const dot = h('span.dot'); const name = h('b.ellipsis'); const service = h('span.tag');
  const image = h('div.mono.faint.ellipsis.ctr-img');
  const state = h('div'); const flags = h('div.ctr-flags');
  const cpu = h('td.num'); const memory = h('span'); const ports = h('td');
  const row = { item: null, flagsKey: null, portsKey: null, dot, name, service, image, state, flags, cpu, memory, ports };
  const more = iconBtn('more', '更多', () => rowMenu(c, row.item, rerender, more));
  const primary = btn('', { sm: true, kind: 'ghost', onClick: () => {
    const x = row.item;
    if (x.state === 'running') openShell(c, x);
    else act(c, [x], x.state === 'paused' ? 'unpause' : 'start', rerender);
  } });
  const el = h('tr',
    h('td', h('div.ctr-name', dot, name, service), image),
    h('td', state, flags), cpu, h('td.num', memory), ports,
    h('td.mon-acts', btn('日志', { sm: true, kind: 'ghost', onClick: () => openLogs(c, row.item) }), primary, more));
  row.primary = primary;
  rowViews.set(el, row);
  return el;
}

function updateContainer(el, x, gpu, c) {
  const row = rowViews.get(el);
  row.item = x;
  const [st, cls] = stateText(x);
  const g = gpu.get(x.short);
  const running = x.state === 'running';
  const memPct = x.memPerc != null ? x.memPerc : x.mem && x.memLimit ? x.mem / x.memLimit * 100 : null;
  toggleClass(el, 'ctr-off', !running);
  setAttr(row.dot, 'class', `dot ${dotOf(x)}`);
  setAttr(row.name, 'title', `${x.name}
${x.id}`);
  setText(row.name, x.name);
  toggleClass(row.service, 'hidden', !x.service || x.service === x.name);
  setText(row.service, x.service);
  setAttr(row.image, 'title', `${x.image}
${x.command}`);
  setText(row.image, x.image);
  setAttr(row.state, 'class', cls);
  setText(row.state, st);
  const flagsKey = JSON.stringify([x.health, x.restarts, x.oom, g?.gpus, g?.mem]);
  if (row.flagsKey !== flagsKey) {
    row.flagsKey = flagsKey;
    put(clear(row.flags),
      x.health ? h(`span.badge${x.health === 'healthy' ? '.green' : x.health === 'unhealthy' ? '.red' : '.amber'}`, { title: '健康检查' }, x.health === 'healthy' ? '健康' : x.health === 'unhealthy' ? '不健康' : '检查中') : null,
      x.restarts ? h(`span.badge${x.restarts >= 5 ? '.amber' : ''}`, { title: 'Docker 自动重启的次数' }, `重启 ${x.restarts} 次`) : null,
      x.oom ? h('span.badge.red', { title: '上次因内存不足被结束' }, 'OOM') : null,
      g ? h('span.badge.accent', { title: `GPU ${g.gpus.join(', ')} 上有该容器的进程` }, `GPU ${g.gpus.join(',')}${g.mem ? ` · ${bytes(g.mem)}` : ''}`) : null);
  }
  setText(row.cpu, running ? pct(x.cpu) : '');
  setText(row.memory, running && x.mem != null ? bytes(x.mem) : '');
  setAttr(row.memory, 'title', running && x.mem != null && x.memLimit ? `上限 ${bytes(x.memLimit)}（${pct(memPct)}）` : null);
  const portsKey = JSON.stringify([running, x.ports]);
  if (row.portsKey !== portsKey) {
    row.portsKey = portsKey;
    row.ports.replaceChildren(portChips(c, () => row.item, x.ports));
  }
  setText(row.primary, running ? '终端' : x.state === 'paused' ? '恢复' : '启动');
}

function groupDirectory(xs) {
  return xs.map((x) => x.labels && x.labels['com.docker.compose.project.working_dir']).find(Boolean);
}

function groupRow(c, name, rerender) {
  const summary = h('span.muted');
  const directory = h('span.mono.faint.ellipsis');
  const arrow = h('span.ctr-group-arrow', { 'aria-hidden': 'true' }, icon('chevronDown'));
  const toggle = () => {
    const collapsed = c.ct.collapsed;
    if (collapsed.has(name)) collapsed.delete(name);
    else collapsed.add(name);
    rerender();
  };
  const expand = h('button.ctr-group-toggle', { type: 'button', onclick: toggle },
    arrow, icon(name ? 'layers' : 'box'), h('b.ellipsis', name || '独立容器'));
  const group = { items: [], filtered: false, dir: '', summary, directory, arrow, expand, menu: null };
  const menu = name ? iconBtn('more', '整组操作', () => {
    const xs = group.items;
    const on = xs.filter((x) => x.state === 'running').length;
    const { dir, filtered } = group;
    const scope = (verb) => filtered ? verb + '匹配容器' : '全部' + verb;
    const r = menu.getBoundingClientRect();
    contextMenu(r.left - 150, r.bottom + 4, [
      on < xs.length ? { label: scope('启动'), icon: 'play', onClick: () => act(c, xs.filter((x) => x.state !== 'running' && x.state !== 'paused'), 'start', rerender) } : null,
      on ? { label: scope('停止'), icon: 'stop', onClick: () => act(c, xs.filter((x) => x.state === 'running' || x.state === 'restarting'), 'stop', rerender) } : null,
      { label: scope('重启'), icon: 'refresh', onClick: () => act(c, xs.filter((x) => x.state !== 'paused' && x.state !== 'created'), 'restart', rerender) },
      dir ? '-' : null,
      dir ? { label: '打开 compose 目录', icon: 'folder', onClick: () => deck.invoke('app:openFilesWindow', { target: c.target, hostId: c.hostId, path: dir }) } : null,
    ], menu);
  }) : null;
  group.menu = menu;
  const el = h('tr.ctr-group', { onclick: (e) => { if (!e.target.closest('button')) toggle(); } },
    h('td', { colspan: 6 }, h('div.ctr-group-head', expand, summary, directory, h('span.grow'), menu)));
  rowViews.set(el, group);
  return el;
}

function updateGroup(el, { group: name, items, all, collapsed }) {
  const group = rowViews.get(el);
  group.items = items;
  group.filtered = items.length !== all.length;
  if (group.menu) setAttr(group.menu, 'title', group.filtered ? '筛选结果操作' : '整组操作');
  if (group.expand.getAttribute('aria-expanded') !== String(!collapsed)) {
    group.arrow.replaceChildren(icon(collapsed ? 'chevronRight' : 'chevronDown'));
    setAttr(group.expand, 'aria-expanded', !collapsed);
  }
  const dir = group.dir = name && groupDirectory(all);
  const running = all.filter((x) => x.state === 'running').length;
  setText(group.summary, `${name ? 'compose · ' : ''}${all.length} 个，运行 ${running} 个`);
  setText(group.directory, dir);
  setAttr(group.directory, 'title', dir);
  toggleClass(group.directory, 'hidden', !dir);
}

function makeList(c, rerender) {
  const body = h('tbody');
  const scroll = h('div.mon-scroll', h('table.mon-t.ctr-t',
    h('thead', h('tr', h('th', '容器'), h('th', '状态'), h('th.num', 'CPU'), h('th.num', '内存'), h('th', '端口'), h('th', ''))), body));
  const empty = h('div.mon-msg');
  const note = h('div.faint.ctr-note');
  let filterKey = '';
  const view = { el: null, update() {
    const ct = c.ct;
    const q = ct.filter.trim().toLowerCase();
    const key = JSON.stringify([q, ct.statusFilter]);
    if (key !== filterKey) { filterKey = key; paging.reset(); }
    const list = ct.list.filter((x) => matchesText(x, q) && (ct.statusFilter === 'all' || statusOf(x) === ct.statusFilter));
    setText(empty, ct.list.length ? '无匹配的容器' : '没有容器');
    toggleClass(empty, 'hidden', !!list.length);
    toggleClass(scroll, 'hidden', !list.length);
    toggleClass(note, 'hidden', !ct.statsErr);
    setText(note, ct.statsErr ? `资源占用：${ct.statsErr}` : '');
    const gpu = gpuByContainer(c.s);
    const groups = new Map();
    for (const x of ct.list) {
      const k = x.project || '';
      if (!groups.has(k)) groups.set(k, { all: [], items: [] });
      groups.get(k).all.push(x);
    }
    for (const x of list) groups.get(x.project || '').items.push(x);
    const keys = [...groups.keys()].sort((a, z) => (a === '' ? 1 : z === '' ? -1 : a.localeCompare(z)));
    const rows = [];
    for (const k of keys) {
      const { all, items } = groups.get(k);
      if (!items.length) continue;
      items.sort((a, z) => (z.state === 'running') - (a.state === 'running') || a.name.localeCompare(z.name));
      const collapsed = ct.collapsed.has(k);
      rows.push({ key: `group:${k}`, group: k, items, all, collapsed });
      for (const x of items) rows.push({ key: `container:${x.id}`, item: x, collapsed });
    }
    // One page holds a run of containers; a folded group takes one place.
    const units = rows.filter((row) => (row.item ? !row.collapsed : row.collapsed));
    const onPage = new Set(paging.slice(units));
    const pageItems = new Set([...onPage].filter((u) => u.item).map((u) => u.item));
    const shown = rows.filter((row) => onPage.has(row) || (!row.item && !row.collapsed && row.items.some((x) => pageItems.has(x))));
    const update = (el, row) => {
      if (row.item) {
        updateContainer(el, row.item, gpu, c);
        toggleClass(el, 'hidden', row.collapsed);
      } else updateGroup(el, row);
    };
    reconcile(body, shown, {
      key: (row) => row.key,
      create: (row) => {
        const el = row.item ? containerRow(c, rerender) : groupRow(c, row.group, rerender);
        update(el, row);
        return el;
      },
      update,
    });
  } };
  const paging = pager({ onChange: () => view.update() });
  view.el = h('div', note, scroll, paging.bar, empty);
  return view;
}

// ---------- details ----------
async function details(c, x, rerender, reveal = false) {
  let d;
  try { d = await call(c, 'docker.inspect', { id: x.name, reveal }); } catch (err) { errToast(err); return; }
  const kv = (rows) => h('div.kv.ctr-kv', ...rows.filter((r) => r && r[1] !== '' && r[1] != null && !(Array.isArray(r[1]) && !r[1].length)).map(([k, v]) => h('div', h('span', k), h('b', v))));
  const sec = (t, ...kids) => [h('div.mon-sec', t), ...kids];
  const [st] = stateText({ ...x, ...d });
  const lim = d.limits;
  const procs = h('div');
  const showProcs = btn('查看容器内进程', { sm: true, onClick: async () => {
    showProcs.disabled = true;
    try {
      const t = await call(c, 'docker.top', { id: d.name });
      put(clear(procs), h('div.mon-scroll', h('table.mon-t.ctr-top', h('thead', h('tr', ...t.titles.map((x2) => h('th', x2)))), h('tbody', ...t.rows.map((r) => h('tr', ...r.map((v, i) => h(`td${i === r.length - 1 ? '.mono.cmd.ellipsis' : ''}`, { title: i === r.length - 1 ? v : undefined }, v))))))));
    } catch (err) { put(clear(procs), h('div.mon-bad', errMsg(err))); }
    showProcs.disabled = false;
  } });
  const body = h('div.ctr-details',
    kv([
      ['状态', `${st}${d.health ? ` · ${d.health === 'healthy' ? '健康' : d.health === 'unhealthy' ? '不健康' : '检查中'}` : ''}${d.oom ? ' · 上次因内存不足被结束' : ''}`],
      ['镜像', d.image], ['镜像 ID', d.imageId.slice(0, 19)], ['容器 ID', d.id.slice(0, 19)],
      ['创建于', d.created ? new Date(d.created).toLocaleString('zh-CN', { hour12: false }) : ''],
      ['重启策略', d.restartPolicy ? `${d.restartPolicy}${d.restarts ? `（已自动重启 ${d.restarts} 次）` : ''}` : ''],
      d.project ? ['compose', `${d.project} / ${d.service}${d.composeDir ? `（${d.composeDir}）` : ''}`] : null,
      ['入口', [...d.entrypoint, ...d.cmd].join(' ')], ['工作目录', d.workingDir], ['用户', d.user || ''],
      ['GPU', d.gpus ? (d.gpus === 'all' ? '全部' : d.gpus.replace(/^count:/, '数量 ')) : ''],
      ['资源限制', [lim.cpus ? `CPU ${lim.cpus} 核` : '', lim.memory ? `内存 ${bytes(lim.memory)}` : '', lim.pids ? `进程数 ${lim.pids}` : '', lim.shm ? `共享内存 ${bytes(lim.shm)}` : ''].filter(Boolean).join('，') || '无'],
      ['特权模式', d.privileged ? '是' : ''], ['日志驱动', d.logDriver],
      d.error ? ['错误', d.error] : null,
    ]),
    ...sec('端口', d.ports.length ? h('div.ctr-ports', ...d.ports.map((p) => h(`button.ctr-port${p.host ? '.pub' : ''}`, { type: 'button', disabled: !tcp(p) || x.state !== 'running', onclick: () => forward(c, x, p), title: '转发到本机' }, portText(p)))) : h('div.faint', '无')),
    ...sec('网络', d.networks.length ? kv(d.networks.map((n) => [n.name, [n.ip, n.ip6, n.aliases.length ? `别名 ${n.aliases.join('、')}` : ''].filter(Boolean).join('  ') || '—'])) : h('div.faint', d.networkMode || '无')),
    ...sec('挂载', d.mounts.length ? h('div.mon-scroll', h('table.mon-t.ctr-mounts', h('tbody', ...d.mounts.map((m) => h('tr', h('td', m.type === 'volume' ? `卷 ${m.name}` : m.type), h('td.mono.ellipsis', { title: m.source }, m.source), h('td.mono.ellipsis', { title: m.dest }, `→ ${m.dest}`), h('td', m.rw ? '' : h('span.tag', '只读'))))))) : h('div.faint', '无')),
    ...sec(h('span', '环境变量 ', !reveal && d.env.some((e) => e.masked) ? h('a.ctr-link', { onclick: () => { m.close(); details(c, x, rerender, true); } }, '显示隐藏的值') : null),
      d.env.length ? h('div.code.ctr-env', d.env.map((e) => `${e.name}=${e.value}`).join('\n')) : h('div.faint', '无')),
    ...sec('进程', procs.childElementCount ? null : showProcs, procs),
    Object.keys(d.labels).length ? h('details.ctr-labels', h('summary', `标签（${Object.keys(d.labels).length}）`), h('div.code.ctr-env', Object.entries(d.labels).map(([k, v]) => `${k}=${v}`).join('\n'))) : null);
  const m = modal({
    title: `容器 · ${d.name}`, size: 'wide', body,
    actions: [
      { label: '日志', left: true, onClick: () => { openLogs(c, x); return false; } },
      { label: '终端', left: true, onClick: () => { openShell(c, x); return false; } },
      { label: '关闭', kind: 'primary' },
    ],
  });
}

// ---------- images ----------
async function loadImages(c, rerender) {
  const ct = c.ct;
  if (ct.imgBusy) return;
  ct.imgBusy = true; ct.imgErr = null;
  const sudo = !!c.ctrSudo;
  rerender();
  try {
    const r = await call(c, 'docker.images');
    if (sudo === !!c.ctrSudo) { ct.images = r.images; ct.df = r.df; }
  } catch (err) {
    if (sudo === !!c.ctrSudo) { ct.imgErr = errMsg(err); ct.images = null; }
  } finally {
    ct.imgBusy = false;
    rerender();
  }
}

async function removeImage(c, im, rerender) {
  const ref = im.ref || im.id;
  if (!(await confirmBox({ title: '删除镜像', message: `删除镜像「${im.ref || im.short}」${im.ref ? '（只删除这个标签；没有其他标签时连同镜像一起删除）' : ''}？之后需要时得重新拉取。`, okText: '删除', danger: true }))) return;
  try {
    const r = await call(c, 'docker.rmi', { refs: [ref] });
    if (r.failed.length) toast(r.failed[0].error, 'error'); else toast(`已删除 ${im.ref || im.short}`, 'ok');
  } catch (err) { errToast(err); }
  loadImages(c, rerender);
}

const DF_NAMES = { Images: '镜像', Containers: '容器', 'Local Volumes': '卷', 'Build Cache': '构建缓存', Volumes: '卷' };

function renderImages(c, b, rerender) {
  const ct = c.ct;
  if (ct.imgErr) { b.append(h('div.mon-msg', { style: { color: 'var(--red)' } }, ct.imgErr)); return; }
  if (!ct.images) { b.append(h('div.mon-msg', '正在读取…')); return; }
  if (ct.df && ct.df.length) {
    b.append(h('div.ctr-df', ...ct.df.map((d) => h('div', h('span.muted', DF_NAMES[d.type] || d.type), h('b', bytes(d.size)), h('span.faint', `${d.total} 个${d.active ? `，使用中 ${d.active}` : ''}${d.reclaimable ? `，可回收 ${bytes(d.reclaimable)}` : ''}`)))));
  }
  const q = ct.filter.trim().toLowerCase();
  const list = ct.images.filter((im) => !q || `${im.ref} ${im.id}`.toLowerCase().includes(q));
  if (!list.length) { b.append(h('div.mon-msg', ct.images.length ? '无匹配的镜像' : '没有镜像')); return; }
  b.append(h('div.mon-scroll', h('table.mon-t.ctr-images',
    h('thead', h('tr', h('th', '镜像'), h('th', 'ID'), h('th.num', '大小'), h('th', '创建'), h('th', '使用它的容器'), h('th', ''))),
    h('tbody', ...list.map((im) => h(`tr${im.containers.length ? '' : '.ctr-off'}`,
      h('td.mono.ellipsis', { title: im.ref || '（无标签）' }, im.ref || h('span.faint', '<none>')),
      h('td.mono.faint', im.short),
      h('td.num', bytes(im.size)),
      h('td.dim', { title: im.since || '' }, im.created ? `${duration(Date.now() - im.created)}前` : im.since || ''),
      h('td.ellipsis', { title: im.containers.join('\n') }, im.containers.length ? im.containers.join('、') : h('span.faint', '无')),
      h('td.mon-acts', iconBtn('trash', im.containers.length ? '有容器在使用，需先删除这些容器' : '删除', () => removeImage(c, im, rerender)))))))));
}

// ---------- the tab ----------
const containerViews = new WeakMap();

function makeContainerView(c, ct, b, rerender) {
  const filterIn = input({ value: ct.filter, class: 'ctr-filter' });
  filterIn.addEventListener('input', () => { ct.filter = filterIn.value; clearTimeout(ct.ft); ct.ft = setTimeout(rerender, 200); });
  const rootBtn = btn('root 模式', { sm: true, icon: 'shield', title: '用 sudo 运行 docker 命令（当前用户不在 docker 组时）', onClick: () => {
    c.ctrSudo = !c.ctrSudo;
    ct.list = null; ct.err = null; ct.images = null; ct.imgErr = null;
    c.saveCards();
    rerender();
  } });
  const load = () => ct.view === 'list' ? loadContainers(c, rerender) : loadImages(c, rerender);
  const refresh = btn('刷新', { sm: true, icon: 'refresh', onClick: () => { load(); rerender(); } });
  refresh.addEventListener('mousedown', (e) => { if (document.activeElement === filterIn) e.preventDefault(); });
  const refreshLabel = refresh.lastChild;
  const pick = (v, label) => h('button', { type: 'button', onclick: () => { ct.view = v; rerender(); } }, label);
  const listBtn = pick('list', '容器'); const imagesBtn = pick('images', '镜像');
  const status = h('div.seg.ctr-status-filter', { role: 'group', 'aria-label': '容器状态' });
  const statusBtns = STATUS_FILTERS.map(([key, label]) => {
    const count = h('small');
    const button = h('button', { type: 'button', 'data-status': key, onclick: () => { ct.statusFilter = key; rerender(); } }, label, count);
    status.append(button);
    return { key, button, count };
  });
  const summary = h('span.faint.ctr-sum');
  const bar = h('div.row.ctr-bar', h('div.seg', listBtn, imagesBtn), filterIn, status, refresh, rootBtn, h('span.grow'), summary);
  const content = h('div');
  const list = makeList(c, rerender);
  const message = h('div.mon-msg');
  const error = h('div.mon-off');
  const retrySudo = btn('以 root 模式重试', { sm: true, kind: 'primary', onClick: () => rootBtn.click() });
  const retry = h('div.mon-msg', error,
    h('div.row', { style: { justifyContent: 'center', marginTop: '10px' } }, retrySudo,
      btn('重试', { sm: true, onClick: () => { ct.err = null; load(); rerender(); } })));
  const images = h('div');
  let imageArgs = [];
  b.replaceChildren(bar, content);
  return { bar, c, update() {
    const enabled = supported(c);
    const inList = ct.view === 'list';
    const busy = ct.busy || ct.imgBusy;
    toggleClass(bar, 'hidden', !enabled);
    toggleClass(rootBtn, 'on', !!c.ctrSudo);
    toggleClass(listBtn, 'on', inList);
    toggleClass(imagesBtn, 'on', !inList);
    setAttr(filterIn, 'placeholder', inList ? '筛选：名称、镜像、项目' : '筛选镜像');
    setText(refreshLabel, busy ? '读取中…' : '刷新');
    if (refresh.disabled !== !!busy) refresh.disabled = !!busy;
    toggleClass(summary, 'hidden', !ct.list || !inList);
    toggleClass(status, 'hidden', !ct.list || !inList);
    if (ct.list && inList) {
      const counts = { all: 0, running: 0, stopped: 0 };
      const q = ct.filter.trim().toLowerCase();
      for (const x of ct.list) {
        if (!matchesText(x, q)) continue;
        counts.all++;
        const key = statusOf(x);
        if (key) counts[key]++;
      }
      for (const { key, button, count } of statusBtns) {
        toggleClass(button, 'on', ct.statusFilter === key);
        setAttr(button, 'aria-pressed', ct.statusFilter === key);
        setText(count, counts[key]);
      }
      const running = ct.list.filter((x) => x.state === 'running').length;
      setText(summary, `${ct.engine === 'podman' ? 'Podman' : 'Docker'}${ct.version ? ` ${ct.version}` : ''} · ${ct.list.length} 个容器，运行 ${running} 个`);
    }
    const display = (el) => { if (content.firstChild !== el) content.replaceChildren(el); };
    if (!enabled) {
      setText(message, `${targetName(c.target)} 上的后台版本较旧，不支持容器，请先更新`);
      display(message);
    } else if (!inList) {
      display(images);
      const next = [ct.images, ct.df, ct.imgErr, ct.filter];
      if (!ct.imgBusy && !ct.imgErr && !ct.images) loadImages(c, rerender);
      if (next.some((v, i) => v !== imageArgs[i])) {
        imageArgs = next;
        renderImages(c, clear(images), rerender);
      }
    } else if (ct.err) {
      setText(error, ct.err);
      toggleClass(retrySudo, 'hidden', !/root 模式/.test(ct.err) || !!c.ctrSudo);
      display(retry);
    } else if (!ct.list) {
      const host = hostsOf(c.target).find((x) => x.id === c.hostId);
      setText(message, `正在读取${host ? ` ${host.name || host.host} ` : ''}的容器…`);
      display(message);
      if (!ct.busy) { loadContainers(c, rerender); setText(refreshLabel, '读取中…'); refresh.disabled = true; }
    } else {
      display(list.el);
      list.update();
    }
  } };
}

export function renderContainers(c, b, rerender) {
  const ct = containerState(c);
  let view = containerViews.get(b);
  if (!view || view.c !== c || view.bar.parentNode !== b) {
    view = makeContainerView(c, ct, b, rerender);
    containerViews.set(b, view);
  }
  view.update();
}
