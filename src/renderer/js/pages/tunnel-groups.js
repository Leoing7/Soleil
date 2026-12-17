// @ts-check
import { h, icon, btn, bytes, confirmBox, errMsg, errToast, reconcile, setAttr, setText, toast, toggleClass, pager } from '../ui.js';
import { coreFor } from '../store.js';
import { openGroupTraffic, supportsTraffic } from './tunnel-traffic.js';
import { requireGroupScope, routeWarning } from './tunnel-route.js';
import { deleteGroup, groupScope, openGroupEdit } from './tunnel-group-edit.js';

export function groupTunnels(tunnels) {
  const groups = new Map();
  for (const tunnel of tunnels) {
    const name = tunnel.group || '';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(tunnel);
  }
  const ungrouped = groups.get('');
  groups.delete('');
  if (ungrouped) groups.set('', ungrouped);
  return Array.from(groups, ([name, members]) => ({ name, members }));
}

export function matchesTunnel(tunnel, status, hostId, runningOnly) {
  return (!hostId || hostId === tunnel.hostId) && (!runningOnly || status === 'running');
}

export function eligibleForGroupAction(status, action) {
  return action === 'start'
    ? !status || status === 'stopped' || status === 'error'
    : status === 'running' || status === 'reconnecting' || status === 'starting';
}

export async function runGroupAction(members, stateById, action, call) {
  const selected = members.filter((t) => eligibleForGroupAction(stateById.get(t.id)?.status, action));
  const results = await Promise.allSettled(selected.map(async (tunnel) => {
    const result = await call(`tunnel.${action}`, { id: tunnel.id });
    if (action === 'start' && (result?.status === 'error' || result?.status === 'reconnecting')) {
      throw new Error(result.error || '正在等待重连');
    }
  }));
  return results.flatMap((result, i) => result.status === 'rejected'
    ? [{ tunnel: selected[i], error: errMsg(result.reason) }] : []);
}

function createGroup({ name, members }, target, pending, isCurrent, filterVersion, refresh) {
  const key = JSON.stringify([target, name]);
  let stateById = new Map();
  let display = new Map();
  /** @type {{ expectedHostId?: string, expectedRunning?: boolean }} */
  let filters = {};
  let isVisible = (_id, _tunnel, _states) => true;
  const visibleMembers = () => members.filter((tunnel) => isVisible(tunnel.id, tunnel, stateById));
  function expectedScope() {
    const options = { expectedGroup: name, ...filters };
    requireGroupScope(target, options);
    return options;
  }
  const body = h('div.list.tunnel-group-list');
  const counts = h('span.muted');
  const filterCount = h('span.tunnel-group-filter-count');
  const stats = h('span.muted.tunnel-group-stats');
  const fold = h('button.tunnel-group-name', {
    type: 'button', 'aria-expanded': 'true', onclick: () => {
      const collapsed = !body.classList.contains('hidden');
      toggleClass(body, 'hidden', collapsed);
      setAttr(fold, 'aria-expanded', !collapsed);
    },
  }, icon('chevronDown'), h('span.ellipsis', { title: name || '未分组' }, name || '未分组'));
  /** @returns {HTMLButtonElement} */
  const actionButton = (label, options) => /** @type {HTMLButtonElement} */ (btn(label, { sm: true, ...options }));
  const start = actionButton('启动本组', { icon: 'play', onClick: () => withBusy(() => run('start')) });
  const stop = actionButton('停止本组', { icon: 'stop', onClick: async () => {
    if (pending.has(key) || !isCurrent()) return;
    try { expectedScope(); } catch (err) { errToast(err); return; } // an old core can't act on a filtered group: say so before asking
    const live = visibleMembers().filter((t) => eligibleForGroupAction(stateById.get(t.id)?.status, 'stop'));
    const connections = live.reduce((n, t) => n + (stateById.get(t.id)?.stats?.active || 0), 0);
    const ok = await confirmBox({
      title: `停止分组「${name || '未分组'}」`,
      message: `将停止本组 ${live.length} 条隧道${connections ? `，${connections} 个正在使用的连接会立即断开` : ''}。隧道设置不变，之后可再次启动。`,
      okText: '停止本组', danger: true,
    });
    if (ok) withBusy(() => run('stop'));
  } });
  const history = actionButton('组流量', { icon: 'activity', onClick: () => {
    if (!pending.has(key) && isCurrent()) openGroupTraffic(name, members, target);
  } });
  const edit = actionButton('编辑本组', { icon: 'edit', onClick: () => manage(openGroupEdit) });
  const remove = actionButton('删除本组', { icon: 'trash', kind: 'danger', onClick: () => manage(deleteGroup) });
  const el = h('section.tunnel-group', h('header.tunnel-group-head', fold, counts, filterCount, stats,
    h('div.row.tunnel-group-actions', start, stop, history, edit, remove)), body);

  function paint() {
    let running = 0;
    let active = 0;
    let up = 0;
    let down = 0;
    const selected = visibleMembers();
    for (const tunnel of selected) {
      const state = stateById.get(tunnel.id);
      if (state?.status === 'running') running++;
      active += state?.stats?.active || 0;
      const counts = display.get(tunnel.id) || state?.stats;
      up += counts?.up || 0;
      down += counts?.down || 0;
    }
    setText(counts, `${running}/${selected.length} 运行中`);
    setText(filterCount, selected.length < members.length ? `已筛选 ${selected.length}/${members.length} 条` : '');
    toggleClass(filterCount, 'hidden', selected.length === members.length);
    setText(stats, `↓ ${bytes(down)} ↑ ${bytes(up)} · ${active} 个活跃连接`);
    const busy = pending.has(key);
    start.disabled = busy || !selected.some((t) => eligibleForGroupAction(stateById.get(t.id)?.status, 'start'));
    stop.disabled = busy || !selected.some((t) => eligibleForGroupAction(stateById.get(t.id)?.status, 'stop'));
    history.disabled = busy;
    edit.disabled = remove.disabled = busy || !selected.length;
    toggleClass(history, 'hidden', !supportsTraffic(target));
  }

  async function withBusy(action) {
    if (pending.has(key) || !isCurrent()) return;
    pending.add(key);
    paint();
    try { await action(); } catch (err) { errToast(err); }
    finally {
      pending.delete(key);
      refresh();
    }
  }

  const manage = (action) => withBusy(async () => {
    const selected = visibleMembers();
    if (!selected.length) return;
    const version = filterVersion();
    const match = isVisible;
    const scope = groupScope(target, name, members, selected, expectedScope(), () => isCurrent() && version === filterVersion(),
      (tunnel, states = stateById) => match(tunnel.id, tunnel, states));
    try { await action(scope); } finally { scope.close(); }
  });

  async function run(action) {
    const selected = visibleMembers();
    const scope = expectedScope();
    const warnings = new Map(action === 'start' ? selected.map((t) => [t.id, routeWarning(t, target)]) : []);
    const failed = await runGroupAction(selected, stateById, action, (method, params) => {
      if (warnings.get(params.id)) throw new Error(warnings.get(params.id));
      return coreFor(target, method, { ...params, ...scope });
    });
    for (const { tunnel, error } of failed) toast(`「${tunnel.name || '隧道'}」：${error}`, 'error');
  }

  return {
    el, body, paint,
    configure(group) { members = group.members; },
    update(states, counters) { stateById = states; display = counters; paint(); },
    filter(match, scope) {
      isVisible = match;
      filters = scope;
      const ids = new Set(visibleMembers().map(({ id }) => id));
      for (const card of body.children) toggleClass(card, 'hidden', !ids.has(card.getAttribute('data-tunnel-id')));
      toggleClass(el, 'hidden', !ids.size);
      paint();
      return ids.size;
    },
  };
}

export function mountTunnelGroups(list, createCard, updateCard) {
  const views = new WeakMap();
  const pending = new Set();
  let epoch = 0;
  let filterKey;
  let filterVersion = 0;
  let sections = new Map();
  let nodes = new Map();
  /** @type {[any, any] | null} */
  let lastFilter = null;
  const paging = pager({ onChange: () => { if (lastFilter) self.filter(...lastFilter); list.scrollIntoView?.({ block: 'start' }); } });

  // Folding a group changes what fits on a page.
  list.addEventListener('click', (e) => {
    if (e.target instanceof Element && e.target.closest('.tunnel-group-name') && lastFilter) self.filter(...lastFilter);
  });
  const self = {
    bar: paging.bar,
    configure(tunnels, target, sameTarget) {
      const groups = groupTunnels(tunnels);
      if (!sameTarget) {
        epoch++;
        // Give each machine its own cards and group state, even if an imported ID matches.
        reconcile(list, [], { key: () => '', create: () => h('div'), update: () => {} });
        nodes.clear();
      }
      const generation = epoch;
      sections = reconcile(list, groups, {
        key: ({ name }) => name,
        create: (group) => {
          const current = () => generation === epoch && sections.get(group.name) === view.el;
          const refresh = () => views.get(sections.get(group.name))?.paint();
          const view = createGroup(group, target, pending, current, () => filterVersion, refresh);
          views.set(view.el, view);
          return view.el;
        },
        update: (section, group) => views.get(section).configure(group),
      });
      const next = new Map();
      for (const { name, members } of groups) {
        const view = views.get(sections.get(name));
        const cards = reconcile(view.body, members, {
          key: (t) => t.id,
          create: (t) => {
            const card = nodes.get(t.id);
            if (card) { updateCard(card, t); return card; }
            return createCard(t);
          },
          update: updateCard,
        });
        for (const [id, card] of cards) next.set(id, card);
      }
      nodes = next;
      return nodes;
    },
    update(states, counters) {
      for (const section of sections.values()) views.get(section).update(states, counters);
    },
    filter(isVisible, { hostId = '', runningOnly = false } = {}) {
      const key = JSON.stringify([hostId, runningOnly]);
      if (key !== filterKey) { filterKey = key; filterVersion++; paging.reset(); }
      lastFilter = [isVisible, { hostId, runningOnly }];
      const scope = { ...(hostId && { expectedHostId: hostId }), ...(runningOnly && { expectedRunning: true }) };
      let count = 0;
      for (const section of sections.values()) count += views.get(section).filter(isVisible, scope);
      // Long lists are split into pages; group actions still cover every matching tunnel. A
      // folded group takes one place on a page, where its heading is.
      const items = [];
      const open = new Map();
      for (const section of sections.values()) {
        if (section.classList.contains('hidden')) continue;
        const body = views.get(section).body;
        if (body.classList.contains('hidden')) { items.push(section); continue; }
        const cards = [...body.children].filter((card) => !card.classList.contains('hidden'));
        open.set(section, cards);
        items.push(...cards);
      }
      const onPage = new Set(paging.slice(items));
      for (const section of sections.values()) {
        if (section.classList.contains('hidden')) continue;
        const cards = open.get(section);
        if (!cards) { toggleClass(section, 'hidden', !onPage.has(section)); continue; }
        for (const card of cards) if (!onPage.has(card)) toggleClass(card, 'hidden', true);
        if (!cards.some((card) => onPage.has(card))) toggleClass(section, 'hidden', true);
      }
      return count;
    },
  };
  return self;
}
