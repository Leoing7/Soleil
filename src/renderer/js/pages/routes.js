// @ts-check
// Routing tables and Soleil's route rules, for this computer (the selected machine's core) or a host.
import { h, icon, clear, btn, iconBtn, field, input, select, checkbox, toggle, seg, modal, confirmBox, toast, errToast, errMsg, reconcile, pager } from '../ui.js';
import { S, subscribe, coreFor, featuresOf, isRemote, targetName, hostLabel } from '../store.js';

const SELF = 'self';
const PLATFORM = { Darwin: 'macOS', Windows: 'Windows', Linux: 'Linux' };
const UPDATE = '请更新远程机器上的 Soleil 以管理路由';

/** @type {{ machine: string, target: string, data: any, error: string, loading: boolean, family: string, showLocal: boolean, busy: Set<string>, loadId: number }} */
const st = { machine: SELF, target: 'local', data: null, error: '', loading: false, family: 'all', showLocal: false, busy: new Set(), loadId: 0 };
/** @type {HTMLElement | null} */
let root = null;
let search = /** @type {HTMLInputElement | null} */ (null);

const supported = (target) => target === 'local' || !!featuresOf(target)?.includes('routes');
const selfName = () => (isRemote() ? `${targetName()}（远程机器本身）` : '本机');
const machineName = (id) => (id === SELF ? selfName() : hostLabel((S.cfg?.hosts || []).find((x) => x.id === id)));
const call = (method, params) => coreFor(st.target, method, params);

async function load() {
  const id = ++st.loadId;
  const { target, machine } = st;
  if (!supported(target)) { st.data = null; st.error = UPDATE; render(); return; }
  st.loading = true;
  st.error = '';
  render();
  try {
    const data = await call('routes.list', { machine });
    if (id !== st.loadId) return;
    st.data = data;
  } catch (err) {
    if (id !== st.loadId) return;
    st.data = null;
    st.error = /未知方法/.test(errMsg(err)) ? UPDATE : errMsg(err);
  }
  st.loading = false;
  render();
}

function firewallNote(result) {
  if (result.firewall === 'added') return '，已放行防火墙';
  return result.firewall === 'unavailable' ? '，未找到 iptables，防火墙未改' : '';
}

function addRoute() {
  const data = st.data;
  if (!data) return;
  const { platform } = data;
  const machine = st.machine;
  const target = st.target;
  const dest = input({ placeholder: '例如 10.8.0.0/24', mono: true });
  const gateway = input({ placeholder: '例如 192.168.1.1', mono: true });
  const ifaces = [...new Set(data.routes.map((r) => r.iface).filter(Boolean))].sort();
  const iface = select([{ value: '', label: platform === 'Windows' ? '按网关自动选择' : '不指定' }, ...ifaces.map((x) => ({ value: x, label: x }))], '');
  const metric = input({ placeholder: '可选', mono: true, inputmode: 'numeric' });
  const name = input({ placeholder: '可选，例如 实验室内网' });
  const firewall = checkbox('放行防火墙', data.firewall, data.firewall ? '允许与该网段之间的入站和出站连接，关闭或删除规则时一并移除' : 'macOS 防火墙按程序放行，不按网段，此项不适用');
  firewall.input.disabled = !data.firewall;
  modal({
    title: `新增路由 · ${machineName(machine)}`,
    body: h('div.form',
      field('目标网段', dest, '单个地址按主机路由处理'),
      h('div.grid2', field('网关', gateway), field('接口', iface, platform === 'Darwin' ? '仅在不填网关时使用' : undefined)),
      h('div.grid2', platform === 'Darwin' ? null : field('跃点数', metric), field('名称', name)),
      firewall,
      h('p.hint', '路由为临时路由，重启后失效；规则会保留，可随时重新打开。')),
    actions: [
      { label: '取消' },
      {
        label: '添加', kind: 'primary',
        onClick: async () => {
          try {
            const result = await coreFor(target, 'routes.add', {
              machine, dest: dest.value, gateway: gateway.value, iface: iface.value, metric: platform === 'Darwin' ? '' : metric.value,
              name: name.value, firewall: data.firewall && firewall.input.checked,
            });
            toast(`已添加路由 ${result.rule.dest}${firewallNote(result)}`, 'ok');
            if (st.target === target && st.machine === machine) load();
            return true;
          } catch (err) { errToast(err); return false; }
        },
      },
    ],
  });
  dest.focus();
}

async function act(rule, method) {
  if (st.busy.has(rule.id)) return;
  if (method === 'routes.remove') {
    const ok = await confirmBox({ title: '删除路由规则', message: `删除 ${rule.dest} 的规则？${rule.active ? '路由和对应的防火墙规则会一并移除。' : '对应的防火墙规则会一并移除。'}`, okText: '删除', danger: true });
    if (!ok) return;
  }
  st.busy.add(rule.id);
  render();
  try {
    const result = await call(method, { id: rule.id });
    const done = method === 'routes.enable' ? `已打开 ${rule.dest}${firewallNote(result)}` : method === 'routes.disable' ? `已关闭 ${rule.dest}` : `已删除 ${rule.dest}`;
    toast(done, 'ok');
  } catch (err) { errToast(err); }
  st.busy.delete(rule.id);
  await load();
}

function ruleCard(rule, platform) {
  const busy = st.busy.has(rule.id);
  const via = [rule.gateway ? `经 ${rule.gateway}` : null, rule.iface ? `接口 ${rule.iface}` : null, rule.metric != null ? `跃点 ${rule.metric}` : null].filter(Boolean).join(' · ');
  return h('div.card.item.route-rule',
    h('div.avatar', icon('route')),
    h('div.item-main',
      h('div.item-title', h('span.name.mono', rule.dest), rule.name ? h('span.muted', rule.name) : null,
        rule.active ? h('span.badge.green', '生效中') : h('span.badge.amber', rule.enabled ? '未生效（已重启或被移除）' : '已关闭'),
        rule.firewall && platform !== 'Darwin' ? h('span.badge', '防火墙放行') : null),
      h('div.item-line.mono.muted', via)),
    h('div.item-actions',
      toggle(rule.active, (on) => act(rule, on ? 'routes.enable' : 'routes.disable'), busy),
      iconBtn('trash', '删除规则', () => act(rule, 'routes.remove'))));
}

const routePaging = pager({ onChange: () => {
  const table = root?.querySelector('.route-table');
  if (table && st.data) table.replaceChildren(routeTable(st.data));
} });

function routeTable(data) {
  const term = (search?.value || '').trim().toLowerCase();
  const managed = new Set(data.rules.filter((r) => r.active).map((r) => r.dest));
  const shown = data.routes.filter((r) => (st.showLocal || !r.local)
    && (st.family === 'all' || String(r.family) === st.family)
    && (!term || [r.dest, r.gateway, r.iface, r.proto].some((v) => v && String(v).toLowerCase().includes(term))));
  const rows = h('tbody');
  reconcile(rows, routePaging.slice(shown), {
    key: (r) => `${r.dest}|${r.gateway}|${r.iface}|${r.metric}`,
    create: (r) => h('tr',
      h('td.mono', r.dest, r.isDefault ? h('span.badge.accent', '默认') : null, managed.has(r.dest) ? h('span.badge.green', 'Soleil') : null),
      h('td.mono', r.gateway || h('span.muted', '直连')), h('td.mono', r.iface || '—'),
      h('td.mono.num', r.metric ?? '—'), h('td.muted', r.proto || '—')),
    update: () => {},
  });
  const hidden = data.routes.length - shown.length;
  return h('div',
    shown.length ? h('div.route-scroll', h('table.route-t',
      h('thead', h('tr', ['目标', '网关', '接口', '跃点', '来源'].map((label) => h('th', { scope: 'col' }, label)))), rows))
      : h('p.muted.route-empty', term ? '没有匹配的路由' : '没有路由'),
    routePaging.bar,
    hidden && !term && !st.showLocal ? h('p.hint', `另有 ${hidden} 条本地、组播或回环路由未显示`) : null);
}

function render() {
  if (!root) return;
  clear(root);
  const hosts = S.cfg?.hosts || [];
  if (st.machine !== SELF && !hosts.some((x) => x.id === st.machine)) st.machine = SELF;
  const picker = select([{ value: SELF, label: selfName() }, ...hosts.map((x) => ({ value: x.id, label: hostLabel(x) }))], st.machine,
    { 'aria-label': '选择机器', onchange: (e) => { st.machine = e.target.value; st.data = null; load(); } });
  const data = st.data;
  const sub = data ? `${machineName(st.machine)} · ${PLATFORM[data.platform] || data.platform}` : machineName(st.machine);
  root.append(h('div.page-head',
    h('div', h('h1.page-title', '路由'), h('div.page-sub', sub)),
    h('div.page-actions', picker, iconBtn('refresh', '刷新', () => load()),
      btn('新增路由', { kind: 'primary', icon: 'plus', disabled: !data, onClick: addRoute }))));
  if (!data) {
    root.append(h('div.empty', st.loading ? '正在读取路由表…' : st.error || ''));
    return;
  }
  root.append(h('div.section-title', 'Soleil 路由规则'));
  if (data.rules.length) root.append(h('div.list', data.rules.map((rule) => ruleCard(rule, data.platform))));
  else root.append(h('div.callout', icon('info'), `新增的路由为临时路由，重启后失效；规则会保留，可随时重新打开。${data.firewall ? '关闭或删除规则时，对应的防火墙规则一并移除。' : ''}`));
  if (st.error) root.append(h('p.callout.route-error', icon('alert'), st.error));
  search ||= input({ type: 'search', placeholder: '搜索网段、网关或接口', 'aria-label': '搜索路由' });
  search.oninput = () => { routePaging.reset(); const table = root?.querySelector('.route-table'); if (table && st.data) table.replaceChildren(routeTable(st.data)); };
  const local = checkbox('显示本地和组播路由', st.showLocal, undefined, (on) => { st.showLocal = on; render(); });
  root.append(h('div.section-title.row', '路由表', h('span.muted', `${data.routes.length} 条`)),
    h('div.row.route-bar', search, seg([{ value: 'all', label: '全部' }, { value: '4', label: 'IPv4' }, { value: '6', label: 'IPv6' }], st.family, (v) => { st.family = v; render(); }), local),
    h('div.route-table', routeTable(data)));
}

export default {
  id: 'routes',
  title: '路由',
  icon: 'route',
  mount(el) {
    const scroll = h('div.page-scroll');
    root = h('div.page-inner');
    scroll.append(root);
    el.append(scroll);
    subscribe((kind) => {
      if (kind === 'target') {
        st.target = S.target;
        st.machine = SELF;
        st.data = null;
        if (S.page === 'routes') load();
      } else if (kind === 'cfg' && S.page === 'routes') render();
    });
  },
  show() {
    st.target = S.target;
    render();
    load();
  },
};

