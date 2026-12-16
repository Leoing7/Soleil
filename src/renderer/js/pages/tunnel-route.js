// @ts-check
import { h, btn, checkbox, icon, iconBtn, input, field, select, setText, toggleClass } from '../ui.js';
import { coreFor, featuresOf, hostLabel, targetName } from '../store.js';

export const TYPES = {
  local: { label: '本地转发', flag: '-L', icon: 'right', desc: '将服务器可访问的端口映射到本机，如数据库、Jupyter、TensorBoard。' },
  remote: { label: '远程转发', flag: '-R', icon: 'tunnel', desc: '在服务器上监听端口，流量转发到本机或本机可达的地址。用于服务器访问本机服务、内网穿透。' },
  dynamic: { label: '代理', flag: '-D', icon: 'globe', desc: '在本机提供 SOCKS5 / HTTP 代理，流量经服务器出口。' },
  rdynamic: { label: '反向代理', flag: '-R', icon: 'shield', desc: '在服务器上提供代理，流量经本机出口。适用于无外网的服务器使用 pip / conda / git。' },
};
export const UPDATE_ROUTE = '请更新远程机器上的 Soleil 以使用中转链、分组及浏览器选项。';
export const UPDATE_DIRECT = '请更新远程机器上的 Soleil 以使用强制直连。';
export const supportsRoute = (target) => target === 'local' || featuresOf(target)?.includes('tunnel.route') === true;
export const supportsDirect = (target) => target === 'local' || featuresOf(target)?.includes('tunnel.direct') === true;
export const supportsGroupBatch = (target) => target === 'local' || featuresOf(target)?.includes('tunnel.groupBatch') === true;
/** @param {string} target @param {{ expectedHostId?: string, expectedRunning?: boolean }} options */
export function requireGroupScope(target, { expectedHostId, expectedRunning }) {
  if ((expectedHostId || expectedRunning) && target !== 'local' &&
      (!supportsGroupBatch(target) || featuresOf(target)?.includes('tunnel.groupScope') !== true)) {
    throw new Error('请更新远程机器上的 Soleil，以对筛选后的隧道执行分组操作。');
  }
}
export const isDirect = (tunnel) => !tunnel.viaHostIds?.length && tunnel.direct === true;
export const routeKey = (tunnel) => JSON.stringify([tunnel.hostId, tunnel.viaHostIds || [], isDirect(tunnel)]);
export const routeWarning = (tunnel, target) => {
  if (isDirect(tunnel) && !supportsDirect(target)) return UPDATE_DIRECT;
  if (tunnel.viaHostIds?.length && !supportsRoute(target)) return UPDATE_ROUTE;
  return '';
};
export const tunnelConfig = (target, name, ...args) => target === 'local'
  ? window.deck.invoke(`cfg:${name}`, ...args)
  : coreFor(target, `cfg.${name}`, args);

// A Latin machine name needs a space before the Chinese that follows.
export const here = (target) => {
  const name = targetName(target);
  return target === 'local' ? name : `${name}${/[\x21-\x7e]$/.test(name) ? ' ' : ''}`;
};
export const isReverse = (type) => type === 'remote' || type === 'rdynamic';
export const bindOf = (t) => ({ host: t.bindHost || (isReverse(t.type) ? 'localhost' : '127.0.0.1'), port: t.bindPort });
export const allInterfaces = (host) => ['0.0.0.0', '::', '*'].includes(host);

export function routeHosts(tunnel, hosts) {
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const exit = byId.get(tunnel.hostId);
  if (tunnel.viaHostIds?.length) return [...tunnel.viaHostIds.map((id) => byId.get(id)), exit];
  const route = [exit];
  if (isDirect(tunnel)) return route;
  const seen = new Set([tunnel.hostId]);
  let hop = exit;
  while (hop?.jumpHostId && !seen.has(hop.jumpHostId)) {
    seen.add(hop.jumpHostId);
    hop = byId.get(hop.jumpHostId);
    route.unshift(hop);
  }
  return route;
}

const address = (host) => host?.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
const unbracket = (host) => /^\[.*:.*\]$/.test(host) ? host.slice(1, -1) : host;
const userHost = (host, name) => `${host.username ? host.username + '@' : ''}${name}`;
export const endpoint = (host, port) => `${address(host)}:${port}`;

export function sshCommand(t, hosts) {
  const route = routeHosts(t, hosts);
  const exit = route.pop();
  if (!exit) return '';
  const b = bindOf(t);
  const port = b.port === '' || b.port == null ? '?' : b.port;
  const bind = b.host === '127.0.0.1' || b.host === 'localhost' ? port : endpoint(b.host, port);
  const dest = (fallback) => endpoint(t.destHost || fallback, t.destPort || '?');
  const forward = t.type === 'local' ? `-L ${bind}:${dest('localhost')}`
    : t.type === 'remote' ? `-R ${bind}:${dest('127.0.0.1')}`
      : t.type === 'dynamic' ? `-D ${bind}` : `-R ${bind}`;
  const hops = route.filter(Boolean).map((host) => userHost(host, address(host.host)) + (host.port && Number(host.port) !== 22 ? ':' + host.port : ''));
  const jump = hops.length ? ' -J ' + hops.join(',') : isDirect(t) ? ' -o ProxyJump=none -o ProxyCommand=none' : '';
  const sshPort = exit.port && exit.port !== 22 ? ` -p ${exit.port}` : '';
  return `ssh -N ${forward}${jump}${sshPort} ${userHost(exit, unbracket(exit.host))}`;
}

export function localTunnelUrl(t, target) {
  if (target !== 'local' || t.type !== 'local' || !['http', 'https'].includes(t.openScheme)) return null;
  const bind = bindOf(t);
  const host = allInterfaces(bind.host) ? '127.0.0.1' : bind.host;
  const port = Number(bind.port);
  if (!['127.0.0.1', 'localhost'].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `${t.openScheme}://${host}:${port}`;
}

export function drawRoute(el, t, hosts, target) {
  const chain = routeHosts(t, hosts);
  const exit = hostLabel(chain.at(-1));
  const hops = chain.slice(0, -1).map(hostLabel);
  const b = bindOf(t);
  const listener = endpoint(b.host, b.port || (isReverse(t.type) ? '自动' : '?'));
  const deck = targetName(target);
  const node = (main, sub, me = false) => h(`div.node${me ? '.me' : ''}`, main, h('small', sub));
  const arrow = (ssh = false) => h(`div.arrow${ssh ? '.ssh' : ''}`, ssh ? 'SSH' : '', icon('right'));
  const relay = (labels) => labels.flatMap((label) => [arrow(true), node(label, '中转')]);
  const reverse = isReverse(t.type);
  const dest = () => node(endpoint(t.destHost || (reverse ? '127.0.0.1' : 'localhost'), t.destPort || '?'), '目标');
  const reverseHops = () => relay([...hops].reverse());
  const parts = {
    local: () => [node(listener, deck, true), ...relay(hops), arrow(true), node(exit, '出口主机'), arrow(), dest()],
    remote: () => [node(listener, exit), ...reverseHops(), arrow(true), node(deck, 'Soleil', true), arrow(), dest()],
    dynamic: () => [node('应用', '设置代理'), arrow(), node(listener, deck, true), ...relay(hops), arrow(true), node(exit, '流量出口'), arrow(), node('互联网 / 内网', '')],
    rdynamic: () => [node('服务器上的应用', '设置代理'), arrow(), node(listener, exit), ...reverseHops(), arrow(true), node(deck, '流量出口', true), arrow(), node('互联网', '')],
  };
  el.replaceChildren(...parts[t.type]());
  return hops.length;
}

export function setCircuitHops(circuit, hops) {
  const children = 4 + hops; // Track plus one pin per endpoint and intermediate host.
  if (circuit.children.length === children) return;
  while (circuit.children.length > children) circuit.lastElementChild.remove();
  while (circuit.children.length < children) circuit.append(h('span.circuit-pin'));
  circuit.style.setProperty('--tunnel-hops', String(hops));
}

let groupFields = 0;
export function groupInput(tunnels, value = '', label = '分组', hint = undefined) {
  const id = 'tunnel-group-' + ++groupFields;
  const groups = [...new Set(tunnels.map((t) => t.group).filter(Boolean))];
  const el = /** @type {HTMLInputElement} */ (input({ value, list: id, maxlength: 60, placeholder: '如：实验室' }));
  const options = h('datalist', { id }, groups.map((g) => h('option', { value: g })));
  return { input: el, el: field(label, h('div', el, options), hint) };
}

export const hostOptions = (hosts) => hosts.map((host) => ({ value: host.id, label: `${hostLabel(host)}（${host.host}）` }));

/** @param {{ hosts: any[], hostId: () => string, excludeIds?: () => string[], initial?: string[], initialDirect?: boolean, allowDirect?: boolean, focusFallback?: () => void, onChange?: () => void }} options */
export function routePicker({ hosts, hostId, excludeIds = () => [], initial = [], initialDirect = false, allowDirect = true, focusFallback, onChange = () => {} }) {
  const hopLimit = 5;
  const ids = [...initial];
  const labels = new Map(hostOptions(hosts).map(({ value, label }) => [value, label]));
  const excluded = (exit) => new Set([exit, ...excludeIds()]);
  const empty = h('div.tunnel-hop-empty.muted');
  const list = h('ol.tunnel-hop-list');
  const next = /** @type {HTMLSelectElement} */ (select([], '', { 'aria-label': '选择中转主机' }));
  const direct = checkbox('强制直连（忽略出口主机跳板）', initialDirect && !ids.length, undefined, () => changed());
  const clearHops = /** @type {HTMLButtonElement} */ (btn('清空', { sm: true, onClick: () => {
    ids.length = 0;
    changed();
    focusChoice();
  } }));
  const el = h('div.tunnel-route-picker.form', { tabindex: '-1' }, empty, list, h('div.row', next, clearHops), allowDirect ? direct : null);
  next.addEventListener('change', () => {
    if (next.disabled || !next.value || !candidates().some(([id]) => id === next.value)) return;
    ids.push(next.value);
    direct.input.checked = false;
    changed();
    focusChoice();
  });

  function candidates() {
    const blocked = excluded(hostId());
    return ids.length >= hopLimit ? [] : [...labels].filter(([id]) => !blocked.has(id) && !ids.includes(id));
  }

  function focusChoice() {
    if (!next.disabled) next.focus();
    else if (ids.length) clearHops.focus();
    else if (allowDirect && !direct.classList.contains('hidden')) direct.input.focus();
    else if (focusFallback) focusFallback();
    else el.focus();
  }

  function emptyHint(exit) {
    if (!exit) return '当前未设置中转（直连或沿用各出口主机跳板）';
    if (direct.input.checked) return '将直接连接出口主机，忽略其默认跳板。';
    const jumps = routeHosts({ hostId: exit }, hosts).slice(0, -1);
    if (jumps.length) return `未额外指定中转，将沿用出口主机跳板：${jumps.map(hostLabel).join(' → ')}`;
    return '当前未设置中转（直连出口主机）';
  }

  function changed(focusAt = -1, action = '') {
    update();
    if (action) list.children[focusAt]?.querySelector(`button[data-hop-action="${action}"]`)?.focus();
    onChange();
  }
  function update() {
    list.replaceChildren(...ids.map((id, index) => {
      const actions = [
        ['up', '上移', index === 0, () => { [ids[index - 1], ids[index]] = [ids[index], ids[index - 1]]; changed(index - 1, index > 1 ? 'up' : 'down'); }],
        ['arrowDown', '下移', index === ids.length - 1, () => { [ids[index + 1], ids[index]] = [ids[index], ids[index + 1]]; changed(index + 1, index + 2 === ids.length ? 'up' : 'down'); }],
        ['x', '移除', false, () => { ids.splice(index, 1); changed(); focusChoice(); }],
      ];
      return h('li', h('span.ellipsis', { title: labels.get(id) }, labels.get(id) || '已删除的主机'),
        h('div.row', actions.map(([glyph, title, disabled, callback], i) => {
          const button = /** @type {HTMLButtonElement} */ (iconBtn(glyph, title, callback));
          button.disabled = !!disabled;
          button.setAttribute('data-hop-action', ['up', 'down', 'remove'][i]);
          return button;
        })));
    }));
    const exit = hostId();
    const hasJump = hosts.some((host) => host.id === exit && host.jumpHostId);
    const options = candidates();
    next.disabled = !options.length;
    next.replaceChildren(
      h('option', { value: '', disabled: next.disabled }, next.disabled ? '无可用中转主机'
        : ids.length ? '继续添加中转主机…' : hasJump ? '选择中转主机（留空沿用跳板）' : '选择中转主机（留空直连）'),
      ...options.map(([id, label]) => h('option', { value: id }, label)),
    );
    next.value = '';
    toggleClass(empty, 'hidden', ids.length > 0);
    if (!ids.length) setText(empty, emptyHint(exit));
    toggleClass(clearHops, 'hidden', !ids.length);
    toggleClass(direct, 'hidden', !allowDirect || ids.length > 0 || !hasJump);
  }
  update();
  // The box is only shown for an exit host with a jump host; a tick left from another exit host
  // must not be saved, or the tunnel would silently skip a jump host added to it later.
  const exitHasJump = () => hosts.some((host) => host.id === hostId() && host.jumpHostId);
  return {
    el, update, value: () => [...ids], direct: () => !ids.length && exitHasJump() && direct.input.checked,
    valid: () => {
      const blocked = excluded(hostId());
      return ids.length <= hopLimit && ids.length === new Set(ids).size && ids.every((id) => !blocked.has(id) && labels.has(id));
    },
  };
}
