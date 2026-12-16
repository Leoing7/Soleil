// @ts-check
import { call, haptic, on } from './bridge.js';
import { button, bytes, el, modal, muted, state, title } from './ui.js';
import { icon } from './icons.js';

const kinds = { system: '系统盘', local: '本地磁盘', external: '外接磁盘', network: '网络共享' };
const verbs = { mount: '挂载', unmount: '卸载', eject: '推出' };

function capacity(disk) {
  if (!disk.size) return null;
  if (disk.available == null) return muted(bytes(disk.size));
  const used = Math.min(1, Math.max(0, 1 - disk.available / disk.size));
  return el('div', { class: 'metric', 'data-level': used > .90 ? 'high' : used > .75 ? 'warm' : null },
    el('progress', { value: used, max: 1, 'aria-label': '已用空间' }),
    muted('可用 ' + bytes(disk.available) + ' / ' + bytes(disk.size)));
}

export function openDisks(hostId, load) {
  let sequence = 0;
  let changing = false;
  let suspended = false;
  let refreshAfterChange = false;
  let confirmation;
  const host = state().hosts.find((item) => item.id === hostId);
  const status = muted('', { role: 'status', class: 'muted disk-status' });
  const list = el('div', { class: 'stack', role: 'list' });
  const reload = button([icon('refresh'), '刷新'], () => refresh(), 'sm');
  const header = el('div', { class: 'section-head' },
    el('h3', { class: host?.name ? '' : 'privacy-sensitive' }, title(host)), reload);
  const dialog = modal('磁盘', [header, status, list], { id: 'disks', size: 'half', close: '关闭' });

  function row(disk) {
    const action = disk.canMount && disk.device ? 'mount' : disk.release?.action;
    const kind = kinds[disk.kind];
    const info = [kind !== disk.name && kind, disk.mountPoint ? '已挂载' : '未挂载'].filter(Boolean).join(' · ');
    const path = disk.mountPoint && button([icon('folder'),
      el('span', { class: 'mono privacy-sensitive' }, disk.mountPoint), icon('chevronRight')], () => {
      if (changing || suspended) return;
      dialog.close();
      return load(disk.mountPoint);
    }, 'disk-open');
    const control = action && button(verbs[action], () => {
      if (changing || suspended) return;
      if (action === 'mount') return change(disk, action);
      const verb = verbs[action];
      const extra = action === 'eject' && disk.alsoEjects?.length
        ? '同一磁盘的其他卷也将一起推出（' + disk.alsoEjects.join('、') + '）。' : '';
      haptic('warning');
      confirmation = modal('确认' + verb, muted('确定要' + verb + '「' + disk.name + '」吗？请先结束相关文件操作。' + extra),
        { id: 'disk-confirm', accept: verb, danger: true, submit: () => {
          if (suspended || !dialog.open || !control.isConnected) throw new Error('磁盘状态已变化，请重新确认');
          return change(disk, action);
        } });
    }, action === 'mount' ? 'sm primary' : 'sm', { 'data-disk-action': action });
    return el('section', { class: 'card stack disk-row', role: 'listitem' },
      el('div', { class: 'section-head' }, el('div', null, el('h3', null, disk.name), muted(info)), control),
      capacity(disk), path);
  }

  function show(message) {
    status.textContent = message;
    status.hidden = !message;
  }

  function draw(disks, message = '') {
    list.replaceChildren(...disks.map(row));
    show(message || (!disks.length ? '没有可显示的磁盘' : ''));
  }

  async function refresh() {
    if (changing || suspended || !dialog.open) return;
    const request = ++sequence;
    show('正在读取磁盘列表…');
    try {
      const disks = await call('disks.list', { hostId });
      if (dialog.open && request === sequence) draw(disks);
    } catch (error) {
      if (dialog.open && request === sequence) show(error.message);
    }
  }

  async function change(disk, action) {
    if (changing || suspended || !dialog.open) return;
    // Supersede any earlier list request. Do not allow a refresh to race a write.
    const request = ++sequence;
    changing = reload.disabled = list.inert = true;
    const verb = verbs[action];
    show('正在' + verb + '「' + disk.name + '」…');
    try {
      const target = action === 'mount' ? disk.device : disk.release.target;
      const disks = await call('disks.' + action, { hostId, target, confirmed: action !== 'mount' });
      if (dialog.open && request === sequence) draw(disks, '已' + verb + '「' + disk.name + '」');
    } catch (error) {
      if (dialog.open && request === sequence) show(verb + '失败，' + error.message);
    } finally {
      changing = reload.disabled = list.inert = false;
      if (refreshAfterChange) { refreshAfterChange = false; void refresh(); }
    }
  }

  function suspend() {
    suspended = true;
    sequence++;
    confirmation?.close();
    list.replaceChildren();
  }
  const hide = on('deck.hidden', suspend);
  const showAgain = on('deck.visible', () => {
    if (!suspended) return;
    suspended = false;
    if (changing) refreshAfterChange = true;
    else void refresh();
  });
  const fail = on('deck.failed', () => { suspend(); dialog.close(); });
  dialog.addEventListener('close', () => { confirmation?.close(); hide(); showAgain(); fail(); }, { once: true });
  void refresh();
  return dialog;
}
