// @ts-check
import { checkbox, confirmBox, errMsg, field, h, modal, seg, select, setText, toast, toggleClass } from '../ui.js';
import { S, coreFor, subscribe } from '../store.js';
import { groupInput, hostOptions, isDirect, requireGroupScope, routePicker, supportsDirect, supportsGroupBatch, supportsRoute, tunnelConfig, UPDATE_DIRECT, UPDATE_ROUTE } from './tunnel-route.js';

const KEEP = { value: 'keep', label: '保持不变' };
const STALE_GROUP = '本组成员已变更，请关闭窗口并重新查看分组。';
const STALE_FILTER = '筛选范围内的隧道已变更，请关闭窗口并重新查看分组。';
const STALE_TARGET = '当前机器已切换，请在目标机器上重新打开分组。';
const LEGACY_RESTART = '旧版远程核心会自动重启路线有变更的运行中隧道。更新远程核心后可选择保留现有连接。';
const routeChanged = (patch) => patch.hostId !== undefined || patch.viaHostIds !== undefined || patch.direct !== undefined;
const restartingStatus = (status) => status === 'running' || status === 'reconnecting';
const activeStatus = (status) => restartingStatus(status) || status === 'starting';
const groupName = (tunnel) => tunnel.group || '';
const labelOf = (tunnel) => `「${tunnel.name || tunnel.id}」`;
const stateMap = (state) => new Map((state?.tunnels || []).map((tunnel) => [tunnel.id, tunnel]));

/**
 * @typedef {{ hostId?: string, viaHostIds?: string[], direct?: boolean, group?: string, autoStart?: boolean, openScheme?: string }} GroupPatch
 * @typedef {GroupPatch & { id: string, hostId: string, type?: string, name?: string }} GroupMember
 * @typedef {{ id: string, host?: string, name?: string, jumpHostId?: string }} Host
 * @typedef {{ hosts: Host[], tunnels: GroupMember[] }} TunnelConfig
 */

/** @param {GroupMember} member @param {GroupPatch} patch @returns {GroupPatch & { id: string }} */
function changesFor(member, patch) {
  const changed = { id: member.id };
  if (patch.hostId && patch.hostId !== member.hostId) Object.assign(changed, { hostId: patch.hostId });
  const previous = member.viaHostIds || [];
  if (patch.viaHostIds && (previous.length !== patch.viaHostIds.length || previous.some((id, i) => id !== patch.viaHostIds[i]))) {
    Object.assign(changed, { viaHostIds: [...patch.viaHostIds] });
  }
  const direct = patch.viaHostIds?.length ? false : patch.direct;
  if (direct !== undefined && direct !== isDirect(member)) Object.assign(changed, { direct });
  if (patch.group !== undefined) {
    const group = [...patch.group.trim()].slice(0, 60).join('');
    if (group !== groupName(member)) Object.assign(changed, { group });
  }
  if (patch.autoStart !== undefined && patch.autoStart !== !!member.autoStart) Object.assign(changed, { autoStart: patch.autoStart });
  if (member.type === 'local' && patch.openScheme !== undefined && patch.openScheme !== (member.openScheme || '')) {
    Object.assign(changed, { openScheme: patch.openScheme });
  }
  return changed;
}

/**
 * Returns only members with actual changes, with their full definitions and their minimal patches.
 * @template {GroupMember} Member
 * @param {Member[]} members @param {GroupPatch} patch @param {Host[]} hosts
 */
export function applyGroupPatch(members, patch, hosts) {
  const hostIds = new Set(hosts.map((host) => host.id));
  const updated = [];
  const changed = [];
  for (const member of members) {
    const diff = changesFor(member, patch);
    const next = { ...member, ...diff };
    const via = next.viaHostIds || [];
    const label = labelOf(member);
    if (!hostIds.has(next.hostId)) throw new Error(label + '的出口主机不存在');
    if (via.includes(next.hostId)) throw new Error(label + '的中转链不能包含出口主机');
    if (via.length > 5) throw new Error(label + '最多可配置 5 台中转主机');
    if (new Set(via).size !== via.length) throw new Error(label + '的中转链不能包含重复主机');
    if (via.some((id) => !hostIds.has(id))) throw new Error(label + '的中转主机不存在');
    if (Object.keys(diff).length > 1) { updated.push(next); changed.push(diff); }
  }
  return { updated, changed };
}

/**
 * Bind the operation to its original machine and member IDs. Completed legacy writes may
 * legitimately remove a member from that group while the rest of the operation is pending.
 * @param {string} target @param {string} name @param {GroupMember[]} members @param {GroupMember[]} selected
 * @param {{ expectedGroup: string, expectedHostId?: string, expectedRunning?: boolean }} conditions
 * @param {() => boolean} isCurrent @param {(tunnel: GroupMember, states?: Map<string, any>) => boolean} isVisible
 */
export function groupScope(target, name, members, selected, conditions, isCurrent, isVisible) {
  const original = new Set(members.map(({ id }) => id));
  const visibleIds = new Set(selected.map(({ id }) => id));
  const hidden = original.size - visibleIds.size;
  let switched = false;
  const close = subscribe((kind) => { if (kind === 'target' && S.target !== target) switched = true; });
  /** @param {TunnelConfig} config @param {Set<string>} completed @param {Map<string, any>} [states] */
  function verify(config, completed, states) {
    const current = config?.tunnels.filter((tunnel) => groupName(tunnel) === name) || [];
    if (current.some(({ id }) => !original.has(id)) ||
        current.filter(({ id }) => !completed.has(id)).length !== original.size - completed.size) {
      throw new Error(STALE_GROUP);
    }
    const remaining = current.filter(({ id }) => !completed.has(id));
    if (remaining.some((member) => isVisible(member, states) !== visibleIds.has(member.id))) throw new Error(STALE_FILTER);
    return { members: remaining.filter(({ id }) => visibleIds.has(id)), config };
  }
  /** @param {Set<string>} [completed] @param {Map<string, any>} [states] */
  function read(completed = new Set(), states) {
    if (switched || S.target !== target) throw new Error(STALE_TARGET);
    if (!isCurrent()) throw new Error(STALE_GROUP);
    requireGroupScope(target, conditions);
    return verify(S.cfg, completed, states);
  }
  /** @param {Set<string>} [completed] @param {Map<string, any>} [states] */
  async function reload(completed = new Set(), states) {
    read(completed, states);
    const config = await tunnelConfig(target, 'get');
    read(completed, states);
    return verify(config, completed, states);
  }
  return { target, name, hidden, conditions, read, reload, close };
}

/** @typedef {ReturnType<typeof groupScope>} GroupScope */

/** @param {string} target @param {GroupPatch[]} changed @param {GroupMember[]} updated */
function checkRouteSupport(target, changed, updated) {
  if (!supportsDirect(target) && (changed.some((diff) => diff.direct !== undefined) || updated.some(isDirect))) {
    throw new Error(UPDATE_DIRECT);
  }
  if (!supportsRoute(target) && changed.some((diff) => diff.group !== undefined || diff.viaHostIds !== undefined || diff.openScheme !== undefined)) {
    throw new Error(UPDATE_ROUTE);
  }
}

const batchLimit = (count) => {
  if (count > 500) throw new Error('一次最多可操作 500 条隧道');
};

/**
 * @param {GroupScope} scope @param {GroupPatch} patch @param {boolean} restartRoutes
 */
async function saveGroup(scope, patch, restartRoutes) {
  const { target } = scope;
  const { members, config } = await scope.reload();
  const { changed, updated } = applyGroupPatch(members, patch, config.hosts);
  if (!changed.length) throw new Error('未修改任何项');
  checkRouteSupport(target, changed, updated);
  if (supportsGroupBatch(target)) {
    batchLimit(changed.length);
    const saved = await tunnelConfig(target, 'batchUpdateTunnels', changed, { restartRoutes, ...scope.conditions });
    return saved.length;
  }
  if (!restartRoutes && changed.some(routeChanged)) throw new Error(LEGACY_RESTART);
  const completed = new Set();
  for (const { id } of changed) {
    let member;
    try {
      const latest = await scope.reload(completed);
      member = latest.members.find((tunnel) => tunnel.id === id);
      const next = applyGroupPatch(latest.members, patch, latest.config.hosts);
      checkRouteSupport(target, next.changed, next.updated);
      const update = next.updated.find((tunnel) => tunnel.id === id);
      if (!update) continue;
      const saved = await tunnelConfig(target, 'saveTunnel', update, {});
      if (saved?.id !== id) throw new Error('后台未确认已保存');
      completed.add(id);
    } catch (err) {
      const item = member ? labelOf(member) + '：' : '';
      throw new Error(`逐条保存已中止，已更新 ${completed.size}/${changed.length} 条隧道。 ${item}${errMsg(err)}`);
    }
  }
  if (!completed.size) throw new Error('未修改任何项');
  return completed.size;
}

/** @param {GroupScope} scope */
export function openGroupEdit(scope) {
  const { target, name, hidden } = scope;
  const { members, config } = scope.read();
  const group = groupInput(config.tunnels, name, '分组名称', '可输入已有分组名称以合并，或留空移至「未分组」。');
  group.input.setAttribute('aria-label', '分组名称');
  const exit = /** @type {HTMLSelectElement} */ (select([{ value: '', label: '保持不变' }, ...hostOptions(config.hosts)], '', { 'aria-label': '出口主机' }));
  const scheme = /** @type {HTMLSelectElement} */ (select([
    KEEP, { value: 'none', label: '无' }, { value: 'http', label: 'HTTP' }, { value: 'https', label: 'HTTPS' },
  ], 'keep', { 'aria-label': '浏览器打开（仅本地转发）' }));
  let viaMode = 'keep';
  let autoMode = 'keep';
  let saving = false;
  const notice = h('p.err.hidden', { role: 'alert' });
  const restart = checkbox('保存后自动重启组内运行中的隧道', true, undefined, undefined);
  const legacy = h('div.hint.hidden', LEGACY_RESTART);
  const compatibility = h('div.hint.hidden', '旧版远程核心会逐条保存。');
  const hops = routePicker({
    hosts: config.hosts, hostId: () => exit.value,
    excludeIds: () => exit.value ? [] : members.map((tunnel) => tunnel.hostId),
    allowDirect: false, focusFallback: () => exit.focus(), onChange: onInput,
  });
  const via = seg([KEEP, { value: 'clear', label: '清空（沿用出口主机跳板）' },
    ...(supportsDirect(target) ? [{ value: 'direct', label: '强制直连（忽略出口主机跳板）' }] : []), { value: 'set', label: '统一指定' }],
    viaMode, (value) => { viaMode = value; onInput(); });
  via.setAttribute('role', 'group');
  via.setAttribute('aria-label', '中转主机');
  const auto = seg([KEEP, { value: 'on', label: '全部开启' }, { value: 'off', label: '全部关闭' }],
    autoMode, (value) => { autoMode = value; onInput(); });
  auto.setAttribute('role', 'group');
  auto.setAttribute('aria-label', '启动时自动建立');
  const browser = field('浏览器打开（仅本地转发）', scheme, undefined);

  /** @returns {GroupPatch} */
  const currentPatch = () => {
    const selectedHops = hops.value();
    return {
      group: group.input.value, hostId: exit.value,
      viaHostIds: ['clear', 'direct'].includes(viaMode) ? [] : viaMode === 'set' && selectedHops.length ? selectedHops : undefined,
      direct: viaMode === 'keep' ? undefined : viaMode === 'direct',
      autoStart: autoMode === 'keep' ? undefined : autoMode === 'on',
      openScheme: scheme.value === 'keep' ? undefined : scheme.value === 'none' ? '' : scheme.value,
    };
  };

  function showNotice(message) {
    setText(notice, message);
    toggleClass(notice, 'hidden', !message);
  }

  function refresh() {
    toggleClass(hops.el, 'hidden', viaMode !== 'set');
    const modern = supportsGroupBatch(target);
    toggleClass(compatibility, 'hidden', modern);
    try {
      const latest = scope.read();
      const states = stateMap(S.state);
      const patch = currentPatch();
      const hasActiveChanges = latest.members.some((member) => restartingStatus(states.get(member.id)?.status) && routeChanged(changesFor(member, patch)));
      toggleClass(browser, 'hidden', !latest.members.some((member) => member.type === 'local'));
      toggleClass(restart, 'hidden', !hasActiveChanges);
      toggleClass(legacy, 'hidden', !hasActiveChanges || modern);
      if (!modern) restart.input.checked = true;
      restart.input.disabled = !modern;
    } catch (err) { showNotice(errMsg(err)); }
  }

  function onInput() { showNotice(''); refresh(); }
  group.input.addEventListener('input', onInput);
  exit.addEventListener('change', () => { hops.update(); onInput(); });
  scheme.addEventListener('change', onInput);
  const filtered = hidden ? `当前筛选的 ${members.length} 条` : '';
  const body = h('fieldset.form.tunnel-group-edit', group.el, field('出口主机', exit, undefined),
    field('中转主机', via, undefined), hops.el, field('启动时自动建立', auto, undefined),
    browser, restart, legacy, compatibility,
    filtered ? h('p.hint', `将修改${filtered}隧道（其余 ${hidden} 条隐藏隧道不受影响）。`) : null, notice);
  refresh();

  return new Promise((resolve) => {
    const unsubscribe = subscribe((kind) => {
      if (saving) return;
      if (kind === 'cfg') hops.update();
      if (['target', 'cfg', 'state', 'remote'].includes(kind)) refresh();
    });
    modal({
      title: `批量修改${name ? `分组「${name}」` : '「未分组」'}（${filtered || `共 ${members.length} 条`}）`,
      size: 'wide', body, dismissable: false,
      onClose: () => { unsubscribe(); resolve(undefined); },
      actions: [
        { label: '取消', onClick: () => !saving },
        { label: '保存', kind: 'primary', onClick: async () => {
          if (saving) return false;
          const patch = currentPatch();
          if (viaMode === 'set' && !patch.viaHostIds) {
            showNotice('请至少添加一台中转主机，或选择清空。');
            return false;
          }
          const restartRoutes = restart.input.checked;
          saving = true;
          body.disabled = true;
          try {
            const count = await saveGroup(scope, patch, restartRoutes);
            toast(`已更新 ${count} 条隧道`, 'ok');
            return true;
          } catch (err) {
            refresh();
            showNotice(errMsg(err));
            return false;
          } finally {
            body.disabled = false;
            saving = false;
          }
        } },
      ],
    });
  });
}

/** @param {GroupScope} scope */
export async function deleteGroup(scope) {
  const { target, name, hidden, conditions } = scope;
  const { members } = scope.read();
  const states = stateMap(S.state);
  const count = members.filter(({ id }) => activeStatus(states.get(id)?.status)).length;
  if (supportsGroupBatch(target)) batchLimit(members.length);
  const filtered = hidden ? `当前筛选的 ${members.length} 条` : '';
  const deleting = filtered
    ? `将删除「${name || '未分组'}」中${filtered}隧道（其余 ${hidden} 条隐藏隧道不受影响）`
    : `将删除「${name || '未分组'}」的全部 ${members.length} 条隧道`;
  const confirmed = await confirmBox({
    title: `删除${name ? `分组「${name}」` : '「未分组」'}${filtered ? `（${filtered}）` : ''}`,
    message: `${deleting}，其中 ${count} 条正在运行、连接或等待重连。运行中的隧道将先停止，此操作无法撤销，不影响其他分组。`,
    okText: '删除本组', danger: true,
  });
  if (!confirmed) return;
  scope.read();
  const initialStates = stateMap(await coreFor(target, 'state.get', {}));
  const latest = await scope.reload(undefined, initialStates);
  if (supportsGroupBatch(target)) batchLimit(latest.members.length);
  const active = latest.members.filter(({ id }) => activeStatus(initialStates.get(id)?.status));
  const stops = await Promise.allSettled(active.map(async ({ id }) => {
    const stopped = await coreFor(target, 'tunnel.stop', { id, ...conditions });
    if (stopped !== true) throw new Error(stopped?.error || '后台未确认停止');
  }));
  const failures = stops.flatMap((result, i) => result.status === 'rejected' ? [labelOf(active[i]) + '：' + errMsg(result.reason)] : []);
  const stopped = stops.length - failures.length;
  if (failures.length) throw new Error(`删除已取消，已停止 ${stopped} 条隧道。停止失败：${failures.join('；')}`);

  const ids = latest.members.map(({ id }) => id);
  const completed = new Set();
  let deleted = 0;
  try {
    // The operation's own stops change which cards match the running filter.
    scope.read(undefined, initialStates);
    const currentStates = stateMap(await coreFor(target, 'state.get', {}));
    await scope.reload(undefined, initialStates);
    if (ids.some((id) => activeStatus(currentStates.get(id)?.status))) {
      throw new Error('本组仍有正在运行、连接或等待重连的隧道，请重新确认后再删除。');
    }
    if (supportsGroupBatch(target)) {
      batchLimit(ids.length);
      const { expectedRunning: _stopped, ...deleteConditions } = conditions;
      const result = await tunnelConfig(target, 'batchDeleteTunnels', ids, deleteConditions);
      deleted = result.deleted;
      if (deleted !== ids.length) throw new Error('实际删除的条数与确认时不同，请重新检查分组。');
    } else {
      for (const id of ids) {
        const next = await scope.reload(completed, initialStates);
        const label = labelOf(next.members.find((member) => member.id === id) || { id });
        const currentStatus = stateMap(await coreFor(target, 'state.get', {})).get(id)?.status;
        scope.read(completed, initialStates);
        if (activeStatus(currentStatus)) throw new Error(label + '已重新启动，请重新确认删除。');
        const result = await tunnelConfig(target, 'deleteTunnel', id).catch((err) => {
          throw new Error(label + '：' + errMsg(err));
        });
        if (result !== true) throw new Error(`后台未确认已删除隧道 ${id}`);
        completed.add(id);
        deleted = completed.size;
      }
    }
  } catch (err) {
    throw new Error(`已停止 ${stopped} 条隧道，已确认删除 ${deleted}/${ids.length} 条。 ${errMsg(err)}`);
  }
  toast(`已删除 ${deleted} 条隧道`, 'ok');
}
