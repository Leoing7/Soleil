// @ts-check
// 磁盘: the server's disks. A row opens its folder; unmounted ones mount, external ones eject.
import { h, icon, btn, modal, confirmBox, toast, errMsg, bytes, setText } from '../ui.js';
import { hostById, hostLabel, coreFor } from '../store.js';

const KIND_ICON = { system: 'monitor', local: 'hardDrive', external: 'hardDrive', network: 'globe' };
const KIND_LABEL = { system: '系统盘', local: '本地磁盘', external: '外接磁盘', network: '网络共享' };

/** @param {{ at: { target: string, hostId: string }, load: (path: string) => void }} opts */
export function openDisks({ at, load }) {
  const call = (method, params = {}) => coreFor(at.target, method, { hostId: at.hostId, ...params });
  const list = h('div.disk-list', { role: 'list' });
  const status = h('div.disk-status.muted', '正在读取…');
  let busy = false;
  let refreshSeq = 0;
  const verbs = { mount: '挂载', unmount: '卸载', eject: '推出' };
  const m = modal({
    title: `磁盘 · ${hostLabel(hostById(at.hostId))}`,
    body: h('div.disk-body', status, list),
    actions: [{ label: '刷新', icon: 'refresh', left: true, disabled: () => busy, onClick: () => { refresh(); return false; } }, { label: '关闭', kind: 'primary' }],
    size: 'wide', onClose: () => { refreshSeq++; },
  });
  const refreshBtn = m.el.querySelector('.modal-foot .left button');

  function sub(d) {
    const parts = d.name === KIND_LABEL[d.kind] ? [] : [KIND_LABEL[d.kind]];
    if (d.mountPoint && d.kind !== 'system') parts.push(d.mountPoint);
    if (!d.mountPoint) parts.push('未挂载');
    if (d.size && d.available != null) parts.push(`可用 ${bytes(d.available)} / ${bytes(d.size)}`);
    else if (d.size) parts.push(bytes(d.size));
    return parts.join(' · ');
  }

  function meter(d) {
    if (!d.size || d.available == null) return null;
    const used = Math.min(1, Math.max(0, 1 - d.available / d.size));
    return h('div.disk-meter', { class: used > 0.9 ? 'red' : used > 0.75 ? 'amber' : '' }, h('i', { style: `width:${(used * 100).toFixed(1)}%` }));
  }

  async function act(d, action) {
    if (busy) return;
    busy = refreshBtn.disabled = true;
    refreshSeq++;
    const verb = verbs[action];
    try {
      if (action === 'eject' && d.alsoEjects?.length) {
        const ok = await confirmBox({ title: `推出「${d.name}」`, message: `同一块磁盘上的这些卷也会一起推出：${d.alsoEjects.join('、')}`, okText: '推出' });
        if (!ok || !list.isConnected) { status.classList.add('hidden'); return; }
      }
      setText(status, `正在${verb} ${d.name}…`);
      status.classList.remove('hidden');
      const target = action === 'mount' ? d.device : d.release.target;
      const disks = await call('disks.action', { action, target });
      if (list.isConnected) paint(disks);
      toast(`已${verb} ${d.name}`, 'ok');
    } catch (err) {
      status.classList.add('hidden');
      toast(errMsg(err), 'error');
    } finally { busy = refreshBtn.disabled = false; }
  }

  function row(d) {
    const actions = h('div.disk-actions');
    if (d.mountPoint) actions.append(btn('打开', { sm: true, icon: 'folderOpen', onClick: () => { if (!busy) { m.close(); load(d.mountPoint); } } }));
    if (d.canMount && d.device) actions.append(btn(verbs.mount, { sm: true, icon: 'upload', onClick: () => act(d, 'mount') }));
    if (d.release) {
      actions.append(btn(verbs[d.release.action], { sm: true, icon: 'eject', onClick: () => act(d, d.release.action) }));
    }
    return h('div.disk-row', { role: 'listitem', class: d.mountPoint ? '' : 'unmounted', ondblclick: (e) => {
      if (busy || e.target.closest('button, a, input') || !d.mountPoint) return;
      m.close();
      load(d.mountPoint);
    } },
      h('span.disk-icon', { class: `kind-${d.kind}` }, icon(KIND_ICON[d.kind] || 'hardDrive')),
      h('div.disk-main', h('div.disk-name', d.name), h('div.disk-sub.muted', sub(d)), meter(d)),
      actions);
  }

  function paint(disks) {
    list.replaceChildren(...disks.map(row));
    status.classList.toggle('hidden', !!disks.length);
    if (!disks.length) setText(status, '没有可显示的磁盘');
  }

  async function refresh() {
    if (busy) return;
    const seq = ++refreshSeq;
    setText(status, '正在读取…');
    status.classList.remove('hidden');
    try {
      const disks = await call('disks.list');
      if (seq === refreshSeq) paint(disks);
    } catch (err) { if (seq === refreshSeq) setText(status, errMsg(err)); }
  }
  refresh();
}
