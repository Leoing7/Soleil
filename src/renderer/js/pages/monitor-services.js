import { h, btn, input, seg, menuButton, confirmBox, toast, errMsg, duration, pager } from '../ui.js';
import { coreFor, featuresOf, targetName, cfgOf, hostLabel } from '../store.js';

const deck = window.deck;
const views = new WeakMap();
const labels = { start: '启动', stop: '停止', restart: '重启', enable: '设为开机启动', disable: '取消开机启动' };
const states = { enabled: '已启用', disabled: '未启用', 'enabled-runtime': '临时启用', static: '静态', masked: '已屏蔽', indirect: '间接启用', generated: '生成', alias: '别名' };

function servicePanel(card) {
  let scope = 'system';
  let filter = 'all';
  let result;
  let request = 0;
  let pending = false;
  const search = input({ placeholder: '搜索名称或描述', 'aria-label': '搜索服务' });
  const paging = pager({ onChange: () => paint() });
  search.addEventListener('input', () => { paging.reset(); paint(); });
  const status = h('p.mon-msg', '正在读取服务…');
  const heading = ['服务', '状态', '开机启动', '运行时长', ''];
  const table = h('tbody');
  const list = h('div.mon-scroll', h('table.mon-t.mon-services',
    h('thead', h('tr', heading.map((name) => h('th', { scope: 'col' }, name)))), table));
  const scopes = seg([{ value: 'system', label: '系统' }, { value: 'user', label: '用户' }], scope, (value) => {
    scope = value;
    paging.reset();
    load();
  });
  scopes.setAttribute('aria-label', '服务范围');
  const filters = seg([{ value: 'all', label: '全部' }, { value: 'running', label: '运行中' }, { value: 'failed', label: '失败' }],
    filter, (value) => { filter = value; paging.reset(); paint(); });
  filters.setAttribute('aria-label', '筛选服务状态');
  const refresh = btn('刷新', { sm: true, icon: 'refresh', onClick: () => load() });
  const el = h('section.mon-admin.mon-service-panel', h('div.row.mon-admin-bar', scopes, search, filters, refresh), status, list, paging.bar);
  list.classList.add('hidden');

  const call = (method, args) => coreFor(card.target, method, { hostId: card.hostId, ...args });
  const update = () => (card.target === 'local' ? '后台版本较旧，请先更新 Soleil' : '请更新远程机器上的 Soleil');

  async function load({ keep = false } = {}) {
    const id = ++request;
    if (!keep) result = null;
    status.textContent = '正在读取服务…';
    paint();
    const features = featuresOf(card.target);
    if (features && !features.includes('services.list')) { status.textContent = update(); return; }
    try {
      const response = await call('services.list', { scope });
      if (id !== request) return;
      result = response;
      status.textContent = response.supported ? '' : response.message;
      paint();
    } catch (err) {
      if (id !== request) return;
      result = null;
      status.textContent = /未知方法/.test(errMsg(err)) ? update() : errMsg(err);
      paint();
    }
  }

  function paint() {
    const q = search.value.trim().toLowerCase();
    const rows = (result?.services || []).filter((row) => (row.name + ' ' + row.description).toLowerCase().includes(q) &&
      (filter === 'all' || (filter === 'running' ? row.active === 'active' && row.sub === 'running' : row.active === 'failed')));
    table.replaceChildren(...paging.slice(rows).map(viewRow));
    list.classList.toggle('hidden', !rows.length);
    status.classList.toggle('hidden', !!rows.length);
    if (!rows.length && result?.supported) status.textContent = '没有匹配的服务';
  }

  function viewRow(row) {
    const selected = scope;
    const active = row.active === 'failed' ? 'mon-bad' : row.active === 'active' ? 'mon-run' : 'muted';
    const bootAction = row.enabled ? 'disable' : 'enable';
    const menu = menuButton(() => ['start', 'stop', 'restart', bootAction].map((action) => ({
      label: labels[action], danger: action === 'stop', disabled: pending, onClick: () => change(row, action, selected),
    })), '服务操作');
    const logs = btn('日志', { sm: true, icon: 'logs', onClick: () => deck.invoke('app:openWindow', 'logview',
      { target: card.target, hostId: card.hostId, unit: row.name, scope: selected }).catch((err) => toast(errMsg(err), 'error')) });
    return h('tr', { 'data-service': row.name },
      h('td', h('b.mono', row.name), row.description ? h('div.muted', row.description) : null),
      h('td', h('span.mono', { class: active }, row.active + ' / ' + row.sub)),
      h('td', { title: row.state }, states[row.state] || row.state || '—'),
      h('td', row.uptimeMs === null ? '—' : duration(row.uptimeMs)),
      h('td.mon-acts', logs, menu));
  }

  async function change(row, action, selected) {
    if (pending || selected !== scope) return;
    const elevate = selected === 'system' ? '此操作将通过 sudo 执行。' : '';
    const host = hostLabel(cfgOf(card.target)?.hosts.find((item) => item.id === card.hostId));
    const route = card.target === 'local' ? '' : '（经 ' + targetName(card.target) + '）';
    pending = true;
    try {
      const accept = await confirmBox({
        title: labels[action],
        message: '在 ' + host + route + ' 上' + labels[action] + '「' + row.name + '」？' + elevate,
        okText: labels[action], danger: action === 'stop',
      });
      if (!accept || card.stopped) return;
      await call('services.action', { scope: selected, name: row.name, action, confirmed: true });
      toast('已' + labels[action] + ' · ' + row.name, 'ok');
      if (scope === selected) await load({ keep: true });
    } catch (err) { toast(errMsg(err), 'error'); }
    finally { pending = false; }
  }

  return { el, load };
}

export function renderServices(card, mount) {
  if (!views.has(card)) views.set(card, servicePanel(card));
  const view = views.get(card);
  if (view.el.parentNode === mount) return;
  mount.replaceChildren(view.el);
  view.load();
}
