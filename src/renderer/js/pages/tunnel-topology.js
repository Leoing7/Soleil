// @ts-check
import { btn, bytes, contextMenu, h, reconcile, setAttr, setText, toggleClass } from '../ui.js';
import { S, hostLabel } from '../store.js';
import { diagnoseHost } from './host-diagnostics.js';
import { HOST_ENVIRONMENTS } from './terminal-guard.js';
import { bindOf, isReverse, routeHosts, routeKey, TYPES } from './tunnel-route.js';

const columns = [
  { label: '当前机器', x: 22, width: 142 },
  { label: '中转主机', x: 216, width: 170 },
  { label: '出口 / 目标主机', x: 468, width: 176 },
  { label: '隧道端点', x: 700, width: 194 },
];
const top = 52;
const nodeHeight = 60;
const rowStep = 73;
const compactScale = 0.8;
const width = columns.at(-1).x + columns.at(-1).width + 22;
const statusNames = { running: '运行中', starting: '正在连接', reconnecting: '等待重连', error: '出错', stopped: '已停止' };

export const tunnelEnabled = (status) => status !== 'stopped' && status !== 'error';

/** @param {any} tunnel @param {any} state */
export function activeTunnelDefinition(tunnel, state) {
  if (!tunnelEnabled(state?.status || 'stopped') || !state?.appliedRoute) return tunnel;
  const { hostId, viaHostIds, direct } = state.appliedRoute;
  return { ...tunnel, hostId, viaHostIds, direct: direct === true };
}

/** @typedef {{ id: string, host: string, name?: string, env?: string, jumpHostId?: string }} Host */
/** @typedef {{ id: string, hostId: string, name?: string, bindHost?: string, bindPort?: number, type: string, viaHostIds?: string[], direct?: boolean }} Tunnel */
/** @typedef {{ status?: string, since?: number, remotePort?: number, appliedRoute?: any, stats?: {up: number, down: number} }} Runtime */
/** @typedef {{ hostId: string, state: string }} Connection */
/** @typedef {{ target: string, name: string, tunnels: Tunnel[], hosts: Host[], states?: Map<string, Runtime>, conns?: Connection[], rates?: Map<string, number>, online?: boolean, throughHostId?: string }} TopologyOptions */
/** @typedef {{ id: string, column: number, label: string, description: string, status: string, tunnelIds: Set<string>, running: number, x: number, y: number, width: number, hostId?: string, tunnelId?: string, badge?: string, environment?: string, rate?: number }} TopologyNode */
/** @typedef {{ id: string, from: string, to: string, tunnelIds: Set<string>, status: string, flowing: boolean, line: string }} TopologyEdge */

/** @param {TopologyNode} from @param {TopologyNode} to @param {boolean} relays */
function edgeLine(from, to, relays) {
  const x1 = from.x + from.width;
  const y1 = from.y + nodeHeight / 2;
  const x2 = to.x;
  const y2 = to.y + nodeHeight / 2;
  if (from.column === to.column) {
    const lane = x1 + (y2 > y1 ? 26 : 42);
    return ['M', x1, y1, 'C', lane, y1, lane, y2, x1, y2].join(' ');
  }
  if (from.column === 0 && to.column === 2 && relays) {
    // Direct paths bypass the relay column, including when its middle row aligns with the origin.
    const lane = top - 11;
    const turn = columns[1].x - 17;
    const exit = x2 - 17;
    return ['M', x1, y1, 'C', turn, y1, turn, lane, turn + 11, lane,
      'H', exit - 11, 'C', exit, lane, exit, y2, x2, y2].join(' ');
  }
  const center = (x1 + x2) / 2;
  return ['M', x1, y1, 'C', center, y1, center, y2, x2, y2].join(' ');
}

const edgePriority = { stopped: 0, starting: 1, reconnecting: 2, error: 2, running: 3 };

/** @param {TopologyOptions} options */
export function buildTunnelTopology({ target, name, tunnels, hosts, states = new Map(), conns = [], rates = new Map(), online = true, throughHostId = '' }) {
  /** @type {Map<string, TopologyNode>} */
  const nodes = new Map();
  /** @type {Map<string, TopologyEdge>} */
  const edges = new Map();
  /** @type {Map<string, Array<Host | undefined>>} */
  const routes = new Map();
  const connections = new Map();
  for (const { hostId, state } of conns) {
    if (state === 'ready' || (state === 'connecting' && !connections.has(hostId))) connections.set(hostId, state);
  }

  /** @param {number} column @param {string} key @param {string} label */
  function getNode(column, key, label) {
    const id = JSON.stringify([target, column, key]);
    if (!nodes.has(id)) nodes.set(id, { id, column, label, description: '', running: 0, tunnelIds: new Set(),
      status: 'stopped', x: columns[column].x, y: 0, width: columns[column].width });
    return nodes.get(id);
  }

  const machine = getNode(0, target, name);
  machine.status = online ? 'running' : 'error';
  machine.description = online ? '核心已连接' : '核心离线';
  for (const tunnel of tunnels) {
    const state = states.get(tunnel.id);
    const applied = activeTunnelDefinition(tunnel, state);
    const key = routeKey(applied);
    if (!routes.has(key)) routes.set(key, routeHosts(applied, hosts));
    const route = routes.get(key);
    if (throughHostId && !route.some((host) => host?.id === throughHostId)) continue;
    const runtimeStatus = state?.status || 'stopped';
    const status = !online && tunnelEnabled(runtimeStatus) ? 'reconnecting' : runtimeStatus;
    const chain = route.map((host, index) => {
      const exit = index === route.length - 1;
      const id = host?.id || (exit ? applied.hostId : applied.viaHostIds?.[index] || JSON.stringify([key, index]));
      const node = getNode(exit ? 2 : 1, id, hostLabel(host));
      node.hostId = host?.id;
      const env = HOST_ENVIRONMENTS.find(({ value }) => value === host?.env);
      node.badge = env?.label;
      node.environment = env?.value;
      if (status === 'running') node.running++;
      return node;
    });

    const type = TYPES[tunnel.type] || TYPES.local;
    const reverse = isReverse(tunnel.type);
    const port = (reverse ? state?.remotePort : undefined) || bindOf(tunnel).port;
    const endpoint = getNode(3, tunnel.id, tunnel.name || type.label);
    endpoint.tunnelId = tunnel.id;
    endpoint.status = status;
    endpoint.rate = rates.get(tunnel.id) || 0;
    endpoint.badge = type.label;
    endpoint.description = (reverse ? '远端 ' : '本机 ') + (port || '自动');

    const path = [machine, ...chain, endpoint];
    path.forEach((node) => node.tunnelIds.add(tunnel.id));
    for (let i = 1; i < path.length; i++) {
      const from = path[i - 1].id;
      const to = path[i].id;
      const id = JSON.stringify([from, to]);
      if (!edges.has(id)) edges.set(id, { id, from, to, tunnelIds: new Set(), status: 'stopped', flowing: false, line: '' });
      const edge = edges.get(id);
      edge.tunnelIds.add(tunnel.id);
      if (edgePriority[status] > edgePriority[edge.status]) edge.status = status;
      if (status === 'running' && endpoint.rate > 0) edge.flowing = true;
    }
  }

  const rows = columns.map((_, column) => [...nodes.values()].filter((node) => node.column === column));
  const maxRows = Math.max(...rows.map((list) => list.length));
  for (const list of rows) {
    const offset = (maxRows - list.length) * rowStep / 2;
    list.forEach((node, index) => {
      node.y = top + offset + index * rowStep;
      if (node.column !== 1 && node.column !== 2) return;
      const state = online && connections.get(node.hostId);
      node.status = node.running || state === 'ready' ? 'running' : state === 'connecting' ? 'starting' : 'stopped';
      node.description = node.running + ' 条运行中';
    });
  }
  for (const edge of edges.values()) edge.line = edgeLine(nodes.get(edge.from), nodes.get(edge.to), !!rows[1].length);
  const height = top + (maxRows - 1) * rowStep + nodeHeight + 18;
  return { nodes: [...nodes.values()], edges: [...edges.values()], width, height };
}

/** @typedef {{ up: number, down: number, since?: number, at: number, rate: number }} RateSample */
/** @param {Map<string, RateSample>} samples @param {Map<string, Runtime>} states @param {number} now */
function sampleRates(samples, states, now) {
  const rates = new Map();
  for (const [id, state] of states) {
    const { up, down } = state.stats || {};
    if (state.status !== 'running' || !Number.isFinite(up) || !Number.isFinite(down)) {
      samples.delete(id);
      continue;
    }
    const previous = samples.get(id);
    if (!previous || state.since !== previous.since || up < previous.up || down < previous.down) {
      samples.set(id, { up, down, since: state.since, at: now, rate: 0 });
    } else if (up !== previous.up || down !== previous.down) {
      const elapsed = Math.max(1, now - previous.at);
      const rate = ((up - previous.up) + (down - previous.down)) * 1000 / elapsed;
      samples.set(id, { ...previous, up, down, at: now, rate });
    } else if (now - previous.at >= 2200) {
      samples.set(id, { ...previous, at: now, rate: 0 });
    }
    rates.set(id, samples.get(id).rate);
  }
  for (const id of samples.keys()) if (!states.has(id)) samples.delete(id);
  return rates;
}

/**
 * @template {keyof SVGElementTagNameMap} Tag
 * @param {Tag} tag @param {string} [className] @param {Record<string, string | number>} [attrs]
 * @returns {SVGElementTagNameMap[Tag]}
 */
function svg(tag, className, attrs = {}) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  if (className) setAttr(el, 'class', className);
  for (const [key, value] of Object.entries(attrs)) setAttr(el, key, value);
  return el;
}

/** @param {string} label @param {number} width */
function shortLabel(label, width) {
  let used = 0;
  let result = '';
  for (const char of label) {
    used += char.codePointAt(0) > 0xFF ? 13 : 8;
    if (used > width - 9) return result + '…';
    result += char;
  }
  return result;
}

/** @param {TopologyNode} node */
function nodeView(node) {
  const el = svg('g', 'tunnel-network-node');
  const title = svg('title');
  const box = svg('rect', 'tunnel-network-box', { width: node.width, height: nodeHeight, rx: 8 });
  const dot = svg('circle', 'tunnel-network-dot', { cx: 13, cy: 17, r: 3.5 });
  const label = svg('text', 'tunnel-network-name', { y: 21 });
  const labelClip = svg('svg', '', { x: 24, width: node.width - 34, height: 26, overflow: 'hidden' });
  labelClip.append(label);
  const details = svg('text', 'tunnel-network-detail', { x: 12, y: 43 });
  const rate = svg('text', 'tunnel-network-rate', { x: 12, y: 53 });
  const badgeWidth = node.column === 3 ? 58 : 35;
  const badge = svg('g', 'tunnel-network-badge', { transform: 'translate(' + (node.width - badgeWidth - 9) + ' 32)' });
  const chip = svg('rect', '', { width: badgeWidth, height: 16, rx: 4 });
  const badgeText = svg('text', '', { x: badgeWidth / 2, y: 11.7, 'text-anchor': 'middle' });
  badge.append(chip, badgeText);
  el.append(title, box, dot, labelClip, details, rate, badge);
  return { el, title, label, details, rate, badge, badgeText };
}

/** @param {ReturnType<typeof nodeView>} view @param {TopologyNode} node */
function paintNode(view, node) {
  const { el, title, label, details, rate, badge, badgeText } = view;
  const actionable = !!(node.hostId || node.tunnelId);
  const tunnels = node.column === 3;
  const speed = tunnels && node.status === 'running' ? bytes(node.rate) + '/s' : '';
  const status = tunnels ? statusNames[node.status]
    : node.column === 0 ? '' : node.status === 'running' ? '已连接' : node.status === 'starting' ? '正在连接' : '未连接';
  const accessible = [node.label, node.description, node.badge, status, speed].filter(Boolean).join('，');
  setText(title, accessible);
  setText(label, shortLabel(node.label, node.width - 34));
  setText(details, node.description);
  setAttr(details, 'y', speed ? 37 : 43);
  setText(rate, speed);
  setText(badgeText, node.badge);
  toggleClass(badge, 'hidden', !node.badge);
  setAttr(badge, 'data-env', node.environment);
  setAttr(el, 'transform', 'translate(' + node.x + ' ' + node.y + ')');
  setAttr(el, 'data-status', node.status);
  setAttr(el, 'data-host-id', node.hostId);
  setAttr(el, 'data-tunnel-id', node.tunnelId);
  setAttr(el, 'role', actionable ? 'button' : null);
  setAttr(el, 'tabindex', actionable ? 0 : null);
  setAttr(el, 'aria-label', accessible);
  setAttr(el, 'aria-haspopup', actionable ? 'menu' : null);
  if (actionable && !el.hasAttribute('aria-expanded')) setAttr(el, 'aria-expanded', false);
  else if (!actionable) setAttr(el, 'aria-expanded', null);
}

/** @param {Set<string>} a @param {Set<string>} b */
function intersects(a, b) {
  if (a.size > b.size) [a, b] = [b, a];
  for (const id of a) if (b.has(id)) return true;
  return false;
}

/** @param {{ onToggle: (id: string, target: string, on: boolean) => void, onLocate: (id: string, target: string) => void, onFilter: () => void }} actions */
export function mountTunnelTopology({ onToggle, onLocate, onFilter }) {
  /** @type {TopologyOptions | null} */
  let options;
  let target;
  let throughHostId = '';
  let compact = false;
  /** @type {boolean | undefined} */
  let compactChoice;
  let hovered = '';
  let focused = '';
  /** @type {Map<string, RateSample>} */
  const samples = new Map();
  /** @type {Map<string, TopologyNode>} */
  let byId = new Map();
  /** @type {ReturnType<typeof buildTunnelTopology>} */
  let model;
  /** @type {{ anchor: SVGGElement, close: () => void } | null} */
  let menu;
  /** @type {Map<string, SVGGElement>} */
  let nodeEls = new Map(), edgeEls = new Map();
  /** @type {WeakMap<SVGGElement, ReturnType<typeof nodeView>>} */
  const views = new WeakMap();

  const filterText = h('span');
  const clear = btn(filterText, { sm: true, icon: 'x', onClick: () => {
    throughHostId = '';
    onFilter();
    scroll.focus({ preventScroll: true });
  } });
  const zoomLabel = h('span', '紧凑显示');
  const zoom = btn(zoomLabel, { sm: true, onClick: () => {
    compactChoice = !compact;
    size();
  } });
  setAttr(zoom, 'aria-pressed', false);
  const labels = svg('g', 'tunnel-network-headings', { 'aria-hidden': 'true' });
  for (const column of columns) {
    const label = svg('text', '', { x: column.x + 2, y: 26 });
    setText(label, column.label);
    labels.append(label);
  }
  const edges = svg('g', '', { 'aria-hidden': 'true' });
  const nodes = svg('g');
  const canvas = svg('svg', 'tunnel-network-map', { role: 'group', 'aria-label': '隧道链路' });
  canvas.append(labels, edges, nodes);
  const scroll = h('div.tunnel-network-scroll', { role: 'region', 'aria-label': '隧道链路拓扑', tabindex: 0 }, canvas);
  const el = h('section.tunnel-network.hidden', h('div.row.tunnel-network-tools', clear, zoom), scroll);

  const resize = new window.ResizeObserver(size);

  function size() {
    if (!options || !model?.edges.length) return;
    const available = scroll.clientWidth;
    const fit = compactChoice === undefined && available >= model.width * compactScale && available < model.width;
    const scale = fit ? available / model.width : compactChoice ? compactScale : 1;
    compact = scale < 1;
    setAttr(canvas, 'width', fit ? available : Math.ceil(model.width * scale));
    setAttr(canvas, 'height', Math.ceil(model.height * scale));
    setText(zoomLabel, compact ? '原始尺寸' : '紧凑显示');
    setAttr(zoom, 'aria-pressed', compact);
  }

  function highlight() {
    if (!model) return;
    const selected = byId.get(hovered) || byId.get(focused);
    let members = selected?.tunnelIds;
    if (selected?.hostId) {
      members = new Set(members);
      for (const node of model.nodes) {
        if (node.hostId === selected.hostId) for (const id of node.tunnelIds) members.add(id);
      }
    }
    for (const item of model.nodes) {
      const related = !!members && intersects(item.tunnelIds, members);
      toggleClass(nodeEls.get(item.id), 'is-related', related);
      toggleClass(nodeEls.get(item.id), 'is-dimmed', !!members && !related);
    }
    for (const item of model.edges) {
      const related = !!members && intersects(item.tunnelIds, members);
      toggleClass(edgeEls.get(item.id), 'is-related', related);
      toggleClass(edgeEls.get(item.id), 'is-dimmed', !!members && !related);
    }
  }

  /** @param {SVGGElement} anchor @param {string} id */
  function openNodeMenu(anchor, id) {
    const node = byId.get(id);
    const scope = options?.target;
    if (!node || scope !== S.target || (!node.hostId && !node.tunnelId)) return;
    const current = () => scope === S.target && options?.target === scope && byId.has(id);
    const rect = anchor.getBoundingClientRect();
    const on = !tunnelEnabled(node.status);
    const items = node.tunnelId ? [
      { label: on ? '启动隧道' : '停止隧道', icon: on ? 'play' : 'stop', onClick: () => { if (current()) onToggle(node.tunnelId, scope, on); } },
      { label: '在列表中查看', icon: 'list', onClick: () => { if (current()) onLocate(node.tunnelId, scope); } },
    ] : [
      { label: '打开终端', icon: 'terminal', onClick: () => { if (current()) window.__go('terminal', { hostId: node.hostId, target: scope }); } },
      { label: '连接诊断', icon: 'activity', onClick: () => { if (current()) diagnoseHost(node.hostId, scope); } },
      { label: '筛选经过此主机的隧道', icon: 'search', onClick: () => {
        if (!current()) return;
        throughHostId = node.hostId;
        onFilter();
        clear.focus({ preventScroll: true });
      } },
    ];
    // The shared menu uses focus and attribute methods, which SVG nodes also expose.
    const opener = /** @type {HTMLElement} */ (/** @type {unknown} */ (anchor));
    menu = { anchor, close: contextMenu(rect.left, rect.bottom + 4, items, opener) };
  }

  /** @param {TopologyNode} node */
  function createNode(node) {
    const view = nodeView(node);
    const { el: shape } = view;
    views.set(shape, view);
    shape.addEventListener('pointerenter', () => { hovered = node.id; highlight(); });
    shape.addEventListener('pointerleave', () => { if (hovered === node.id) hovered = ''; highlight(); });
    shape.addEventListener('focus', () => { focused = node.id; highlight(); });
    shape.addEventListener('blur', () => { if (focused === node.id) focused = ''; highlight(); });
    shape.addEventListener('click', () => openNodeMenu(shape, node.id));
    shape.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      if (!event.repeat) openNodeMenu(shape, node.id);
    });
    paintNode(view, node);
    return shape;
  }

  /** @param {SVGGElement} shape @param {TopologyEdge} edge */
  function paintEdge(shape, edge) {
    for (const path of shape.children) setAttr(path, 'd', edge.line);
    setAttr(shape, 'data-status', edge.status);
    toggleClass(shape, 'is-flowing', edge.flowing);
  }

  /** @param {TopologyOptions} next */
  function update(next) {
    if (target !== next.target) {
      menu?.close();
      menu = null;
      target = next.target;
      throughHostId = hovered = focused = '';
      samples.clear();
      scroll.scrollTop = scroll.scrollLeft = 0;
    }
    options = next;
    const host = next.hosts.find(({ id }) => id === throughHostId);
    if (!host) throughHostId = '';
    setText(filterText, host ? '经 ' + hostLabel(host) : '');
    setAttr(clear, 'aria-label', host ? '清除主机筛选 ' + hostLabel(host) : null);
    toggleClass(clear, 'hidden', !host);
    const rates = sampleRates(samples, next.states || new Map(), performance.now());
    model = buildTunnelTopology({ ...next, rates, throughHostId });
    if (menu && !model.nodes.some(({ id }) => nodeEls.get(id) === menu.anchor)) { menu.close(); menu = null; }
    const active = document.activeElement;
    const lostFocus = nodes.contains(active) && !model.nodes.some(({ id }) => nodeEls.get(id) === active);
    byId = new Map(model.nodes.map((node) => [node.id, node]));
    edgeEls = reconcile(edges, model.edges, {
      key: ({ id }) => id,
      create: (edge) => {
        const shape = svg('g', 'tunnel-network-edge');
        shape.append(svg('path', 'tunnel-network-wire'), svg('path', 'tunnel-network-signal'));
        paintEdge(shape, edge);
        return shape;
      },
      update: paintEdge,
    });
    nodeEls = reconcile(nodes, model.nodes, {
      key: ({ id }) => id, create: createNode,
      update: (shape, node) => paintNode(views.get(shape), node),
    });
    setAttr(canvas, 'viewBox', '0 0 ' + model.width + ' ' + model.height);
    const populated = model.edges.length > 0;
    toggleClass(scroll, 'hidden', !populated);
    toggleClass(zoom, 'hidden', !populated);
    if (populated) {
      size();
      resize.observe(scroll);
    } else resize.unobserve(scroll);
    highlight();
    if (lostFocus && (populated || host)) (populated ? scroll : clear).focus({ preventScroll: true });
    return populated;
  }

  return {
    el, update,
    hide() {
      if (el.classList.contains('hidden')) return;
      menu?.close();
      menu = null;
      options = null;
      resize.unobserve(scroll);
      hovered = focused = '';
      samples.clear();
      toggleClass(el, 'hidden', true);
    },
  };
}
