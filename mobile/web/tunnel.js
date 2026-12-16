// @ts-check
import { call, haptic, isIOS } from './bridge.js';
import { supports, actionMenu, actions, button, bytes, card, checkbox, confirmAction, el, iconButton, identifier, input,
  label, modal, muted, notice, pre, select, state, title } from './ui.js';
import { icon } from './icons.js';
import { refreshConfig } from './hosts.js';
import { trafficSummary, watchTraffic } from './tunnel-live.js';

const kinds = { local: '本地端口转发', remote: '远程端口转发', dynamic: '本地代理', rdynamic: '反向代理' };
const protocols = [['mixed', 'SOCKS5 和 HTTP'], ['socks5', 'SOCKS5'], ['http', 'HTTP']];
const pacModes = [['global', '全部代理'], ['include', '仅代理匹配项'], ['exclude', '匹配项直连']];
const names = { running: '运行中', starting: '正在启动', reconnecting: '正在重连', retrying: '正在重连', stopped: '已停止', error: '启动失败' };
const pending = new Map();
const external = (host) => ['*', '0.0.0.0', '::'].includes(host);

export function tunnelEditor(def = {}) {
  const hosts = state().hosts;
  if (!hosts.length) { notice('请先添加主机'); return; }
  const type = def.type || 'local';
  const kind = select('type', isIOS() ? [[type, kinds[type]]] : Object.entries(kinds), type);
  const bindPort = input('bindPort', def.bindPort ?? (isIOS() ? 0 : ''), { type: 'number', min: 0, max: 65535, required: true });
  const location = el('span', null);
  const bindHost = select('bindHost', [['localhost', '仅远端本机（localhost）'], ['*', '允许外部访问（*）']],
    external(def.bindHost) ? '*' : 'localhost');
  const warning = muted('其他设备将可访问此端口。启动时，核心会检测并尝试开启服务器的 GatewayPorts。请先确认访问权限与防火墙。',
    { class: 'notice' });
  const scope = el('div', { class: 'stack' }, label('远端监听范围', bindHost), warning);
  const destHost = input('destHost', def.destHost || '127.0.0.1', { maxlength: 255, spellcheck: 'false' });
  const destPort = input('destPort', def.destPort ?? '', { type: 'number', min: 1, max: 65535 });
  const target = el('div', { class: 'stack' }, label('目标地址', destHost), label('目标端口', destPort));
  const proxy = el('div', { class: 'stack' }, label('代理协议', select('proxyMode', protocols, def.proxyMode)),
    label('代理用户名', input('proxyUser', def.proxyUser, { maxlength: 100 })),
    label('代理密码', input('proxyPass', '', { type: 'password', maxlength: 4096,
      placeholder: def.hasProxyPass ? '留空保留已保存密码' : '填写密码时也须填写用户名' })));
  const pac = el('div', { class: 'stack' }, label('PAC 模式', select('pacMode', pacModes, def.pacMode)),
    label('PAC 规则', el('textarea', { class: 'input mono', name: 'pacRules', rows: 3, maxlength: 30000,
      placeholder: '每行一个域名、IPv4 地址或 IPv4 网段', spellcheck: 'false' }, (def.pacRules || []).join('\n'))));
  const route = el('details', { class: 'stack', open: def.viaHostIds?.length || def.direct === true },
    el('summary', null, '多跳路由'),
    ...Array.from({ length: 5 }, (_, index) => label('中转 ' + (index + 1),
      select('viaHostId', [['', '无'], ...hosts.map((h) => [h.id, title(h)])], def.viaHostIds?.[index]))),
    !isIOS() && checkbox('直连出口（忽略主机的默认跳板）', 'direct', def.direct));
  function update() {
    const remote = kind.value === 'remote' || kind.value === 'rdynamic';
    const forward = kind.value === 'local' || kind.value === 'remote';
    bindPort.min = isIOS() || remote ? '0' : '1024';
    scope.hidden = bindHost.disabled = !remote;
    warning.hidden = bindHost.value !== '*';
    location.textContent = isIOS() ? '本地端口（0 自动分配）' : remote ? '远端监听端口（0 自动分配）' : '监听端口（本机 127.0.0.1）';
    destHost.required = destPort.required = forward;
    target.hidden = !forward;
    proxy.hidden = forward;
    pac.hidden = kind.value !== 'dynamic';
  }
  kind.addEventListener('change', update);
  bindHost.addEventListener('change', update);
  update();
  const form = el('div', { class: 'form' }, label('名称', input('name', def.name, { maxlength: 100 })),
    label('分组', input('group', def.group, { maxlength: 60, list: 'tunnel-groups' })),
    el('datalist', { id: 'tunnel-groups' }, [...new Set(state().tunnels.map(({ group }) => group).filter(Boolean))].map((group) =>
      el('option', { value: group }))),
    label('类型', kind), label('主机', select('hostId', hosts.map((h) => [h.id, title(h)]), def.hostId)),
    supports('gatewayPorts') && scope, el('label', { class: 'field' }, location, bindPort), target, !isIOS() && proxy, !isIOS() && pac, route, !isIOS() && checkbox('自动启动', 'autoStart', def.autoStart));
  modal(def.id ? '编辑隧道' : '添加隧道', form, { id: 'tunnel-edit', submit: async (data, _, form) => {
    const body = Object.fromEntries(data);
    delete body.viaHostId;
    const viaHostIds = data.getAll('viaHostId').filter(Boolean);
    if (isIOS()) {
      await call('tunnel.save', { tunnel: { ...def, ...body, id: def.id || identifier(), viaHostIds,
        bindHost: type === 'remote' ? def.bindHost : '127.0.0.1', bindPort: Number(body.bindPort), destPort: body.destPort ? Number(body.destPort) : undefined } });
    } else await call('tunnel.save', { ...body, id: def.id, autoStart: data.has('autoStart'),
      direct: data.has('direct'), viaHostIds,
      pacRules: data.get('pacRules').split(/\r?\n/).map((line) => line.trim()).filter(Boolean) });
    form.reset();
    await refreshConfig();
  } });
}

const endpoint = (addr, port) => (addr.includes(':') ? '[' + addr + ']' : addr) + ':' + (port ?? 0);

function copyEndpoint(value) {
  let expire;
  const marker = icon('copy');
  const node = button([el('span', { class: 'mono privacy-sensitive' }, value), marker], async () => {
    await call('clipboard.copy', { text: value });
    haptic('success');
    node.dataset.copied = '';
    node.lastElementChild.replaceWith(icon('check'));
    clearTimeout(expire);
    expire = setTimeout(() => {
      delete node.dataset.copied;
      node.lastElementChild.replaceWith(marker);
    }, 1500);
  }, '', { class: 'endpoint', 'aria-label': '复制 ' + value });
  return node;
}

function toggle(name, wanted, run, disabled) {
  const node = button('', async () => {
    haptic('medium');
    node.setAttribute('aria-checked', String(!wanted));
    try { await run(); }
    catch (error) {
      node.setAttribute('aria-checked', String(wanted));
      throw error;
    }
  }, '', { class: 'toggle', role: 'switch', 'aria-label': name, 'aria-checked': String(wanted), disabled });
  return node;
}

function wanted(live) {
  return live?.wanted ?? ['running', 'starting', 'reconnecting', 'retrying'].includes(live?.status);
}

function tunnelCard(def, live, hostById) {
  const running = wanted(live);
  const name = def.name || kinds[def.type] || '隧道';
  const showTraffic = supports('liveTraffic') && (state().capabilities.bgTunnels !== false || def.type === 'local');
  const status = live?.status || 'stopped';
  const address = endpoint(def.bindHost || '127.0.0.1', live?.localPort ?? live?.remotePort ?? def.bindPort);
  const hops = [...(def.viaHostIds || []), def.hostId].filter(Boolean).map((id, index) => {
    const host = hostById.get(id);
    return [index ? icon('chevronRight') : null, el('span',
      { class: 'hop' + (host?.name ? '' : ' privacy-sensitive') }, title(host))];
  });
  const pac = def.type === 'dynamic';
  const pacMode = pacModes.find(([mode]) => mode === (def.pacMode || 'global'))?.[1] || '';
  const menu = () => actionMenu(name, [
    ['edit', '编辑', () => tunnelEditor(def), { disabled: running }],
    pac ? ['shield', '查看 PAC 规则', () => modal('PAC 规则', [muted(pacMode),
      pre(def.pacRules?.join('\n') || '暂无规则')], { close: '关闭', id: 'tunnel-pac' })] : null,
    ['trash', '删除', () => confirmAction('删除隧道', '删除「' + name + '」？', async () => {
      await call('tunnel.remove', { id: def.id });
      await refreshConfig();
    }), { disabled: running, style: 'danger' }],
  ], 'tunnel-actions');
  return el('article', { class: 'card stack tunnel-card', 'data-tunnel': def.id,
    'data-running': status === 'running', 'data-error': status === 'error' },
  el('div', { class: 'tunnel-heading' }, el('h2', null, name), el('div', null,
    iconButton('more', '更多', menu, 'ghost', { 'aria-haspopup': 'dialog' }),
    toggle(name + '转发', running, () => call(running ? 'tunnel.stop' : 'tunnel.start', { id: def.id }),
      isIOS() && def.type !== 'local'))),
  el('div', { class: 'section-head tunnel-type' }, muted([
    kinds[def.type], !isIOS() ? def.autoStart ? '自动启动' : '手动启动' : def.type !== 'local' ? '可由远程核心运行' : '',
    pac && pacMode,
    supports('gatewayPorts') && external(def.bindHost) && '外部访问',
  ].filter(Boolean).join(' · ')), el('span', { class: 'muted' }, el('span', { class: 'dot ' + status, 'aria-hidden': 'true' }),
    ' ', names[status] || status)),
  hops.length ? el('div', { class: 'hops' }, hops) : null,
  el('div', { class: 'endpoints' }, copyEndpoint(address), def.destHost ? icon('chevronRight') : null,
    def.destHost ? el('span', { class: 'mono privacy-sensitive' }, endpoint(def.destHost, def.destPort)) : null,
    def.proxyUser ? muted(def.proxyUser, { class: 'muted privacy-sensitive' }) : null),
  showTraffic ? trafficSummary(def.id, name, live) : !isIOS() && muted('上行 ' + bytes(live?.traffic?.up || 0) + ' · 下行 ' + bytes(live?.traffic?.down || 0),
    { class: 'muted tunnel-traffic' }),
  live?.error ? muted(live.error, { class: 'muted privacy-sensitive' }) : null);
}

let coreHost;
let remote;
let remoteRequest = 0;
export async function refreshRemote(root, operation = 'remote.status', id) {
  if (!coreHost) return;
  const hostId = coreHost;
  const request = ++remoteRequest;
  const result = await call(operation, { hostId, id });
  if (hostId !== coreHost || request !== remoteRequest) return;
  remote = result;
  if (!root.hidden) renderTunnels(root);
}

function remotePanel(root, hosts) {
  if (!hosts.some((host) => host.id === coreHost)) {
    coreHost = hosts[0]?.id;
    remote = undefined;
  }
  const hostChoice = select('coreHost', hosts.map((host) => [host.id, title(host)]), coreHost);
  hostChoice.addEventListener('change', () => {
    coreHost = hostChoice.value;
    remote = undefined;
    remoteRequest++;
    renderTunnels(root);
  });
  const rows = remote?.tunnels?.map((tunnel) => el('article', { class: 'card stack tunnel-card',
    'data-remote-tunnel': tunnel.id, 'data-running': tunnel.status === 'running', 'data-error': tunnel.status === 'error' },
  el('div', { class: 'tunnel-heading' }, el('h2', null, tunnel.name || '隧道'),
    toggle(tunnel.name || '远程隧道', !!tunnel.want, () => refreshRemote(root,
      tunnel.want ? 'remote.tunnelStop' : 'remote.tunnelStart', tunnel.id))),
  muted([tunnel.group, names[tunnel.status] || tunnel.status].filter(Boolean).join(' · ')))) || [];
  return el('section', { class: 'stack', id: 'remote-core' },
    el('h2', null, '远程核心常驻隧道'),
    card(muted('通过 SSH 管理部署在电脑上的转发。切换应用或锁屏时，远程核心继续运行。'),
      hosts.length ? label('远程核心主机', hostChoice) : null,
      actions(button(remote ? '刷新状态' : '连接远程核心', () => refreshRemote(root), 'sm', { disabled: !coreHost }),
        remote?.version ? muted('核心 ' + remote.version) : null)),
    rows, remote && !rows.length ? muted('远程核心暂无隧道') : null);
}

let lastLayout;
export function renderTunnels(root) {
  const { capabilities, tunnels, hosts, status } = state();
  const liveById = new Map(status.tunnels.map((t) => [t.id, t]));
  // Byte counters can change every second. Preserve switches, focus and copy
  // feedback unless the configuration or a tunnel's control state changed.
  const layout = supports('liveTraffic') && JSON.stringify([coreHost, remote, tunnels, hosts.map((h) => [h.id, title(h), !!h.name]), [...pending],
    status.tunnels.map((t) => [t.id, t.status, t.error, t.wanted, t.localPort, t.remotePort])]);
  if (layout && layout === lastLayout && root.querySelector('#tunnel-list')) {
    watchTraffic(root, liveById);
    return;
  }
  lastLayout = layout;
  const hostById = new Map(hosts.map((h) => [h.id, h]));
  const groups = new Map();
  for (const tunnel of tunnels) {
    const group = tunnel.group || '';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(tunnel);
  }
  const rows = [...groups].map(([name, definitions]) => {
    const children = definitions.map((def) => tunnelCard(def, liveById.get(def.id), hostById));
    if (!name && groups.size === 1) return el('div', { class: 'stack' }, children);
    const supported = definitions.filter((def) => capabilities.bgTunnels || def.type === 'local');
    const selected = supported.filter(({ id }) => wanted(liveById.get(id)));
    const running = definitions.filter(({ id }) => liveById.get(id)?.status === 'running').length;
    async function change(start) {
      haptic('medium');
      pending.set(name, start);
      renderTunnels(root);
      try {
        let total, failed;
        if (capabilities.bgTunnels) {
          ({ total, failed } = await call(start ? 'tunnel.groupStart' : 'tunnel.groupStop', { group: name }));
        } else {
          const process = start ? supported.filter((definition) => !selected.includes(definition)) : selected;
          const results = await Promise.allSettled(process.map(({ id }) => call(start ? 'tunnel.start' : 'tunnel.stop', { id })));
          total = results.length;
          failed = results.filter(({ status }) => status === 'rejected').length;
        }
        notice((start ? '已启动 ' : '已停止 ') + (total - failed) + ' / ' + total + ' 条隧道');
      } finally {
        pending.delete(name);
        renderTunnels(root);
      }
    }
    return el('section', { class: 'stack tunnel-group', 'data-tunnel-group': name },
      el('header', { class: 'section-head' }, el('div', null, el('h2', null, name || '未分组'),
        muted('运行 ' + running + ' / ' + definitions.length)),
      supported.length && name ? actions(button('全部启动', () => change(true), 'sm', {
        disabled: selected.length === supported.length || pending.has(name),
      }), button('全部停止', () => change(false), 'sm', { disabled: !selected.length || pending.has(name) })) : null),
      children);
  });
  const foreground = capabilities.remoteCore ? el('div', { class: 'stack tight' },
    el('h2', null, '前台直连转发'), muted('监听本机回环地址。切换到后台时转发会暂停，回到应用后可重新启动。')) : null;
  const list = el('div', { class: 'stack', id: 'tunnel-list' }, rows.length ? rows : muted('尚未添加隧道'));
  root.replaceChildren(...[foreground, list, capabilities.remoteCore ? remotePanel(root, hosts) : null].filter(Boolean));
  if (supports('liveTraffic')) watchTraffic(root, liveById);
}
