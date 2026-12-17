// @ts-check
import { shakeElement } from '../motion.js';
import { h, btn, input, select, field, modal, toast, errMsg, errToast, setAttr, toggleClass } from '../ui.js';
import { S, cfgOf, coreFor, featuresOf, hostLabel, targetName } from '../store.js';

const deck = window.deck;
const UPDATE_REMOTE = '请更新远程机器上的 Soleil 以批量添加主机';
const MAX_HOSTS = 100;

export function hasHostBatch(target = S.target) {
  const features = featuresOf(target);
  return !features || features.includes('cfg.batchHosts');
}

export function hostConfig(target, op, ...args) {
  return target === 'local' ? deck.invoke('cfg:' + op, ...args) : coreFor(target, 'cfg.' + op, args);
}

/** @param {HTMLInputElement} control @param {{group?: string}[]} hosts */
export function hostGroupField(control, hosts) {
  const id = 'host-groups-' + crypto.randomUUID();
  const groups = [...new Set(hosts.map(({ group }) => typeof group === 'string' ? group.trim() : '').filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  setAttr(control, 'list', id);
  setAttr(control, 'id', id + '-input');
  const group = field('分组', control);
  setAttr(group.firstElementChild, 'for', control.id);
  group.append(h('datalist', { id }, groups.map((value) => h('option', { value }))));
  return group;
}

function hostRows(defaultUser) {
  const list = h('div.form');
  const rows = [];
  const addBtn = btn('添加主机', { icon: 'plus', onClick: () => addRow(true) });
  const sync = () => {
    addBtn.disabled = rows.length >= MAX_HOSTS;
    rows.forEach((row, i) => {
      row.legend.textContent = '主机 ' + (i + 1);
      row.removeBtn.disabled = rows.length === 1;
      setAttr(row.removeBtn, 'aria-label', '移除主机 ' + (i + 1));
    });
  };
  function addRow(focus) {
    if (rows.length >= MAX_HOSTS) return;
    const name = input({ 'aria-label': '名称（可选）' });
    const username = input({ mono: true, 'aria-label': '用户名', placeholder: defaultUser || '本机用户' });
    const host = input({ mono: true, 'aria-label': '主机地址（IP / 域名）', placeholder: 'host.example' });
    const port = input({ mono: true, 'aria-label': '端口', type: 'number', min: 1, max: 65535, step: 1, value: 22 });
    const legend = h('legend', '主机');
    const removeBtn = btn('移除主机', { sm: true, onClick: () => {
      if (rows.length <= 1) return;
      const index = rows.indexOf(row);
      rows.splice(index, 1);
      row.el.remove();
      sync();
      (rows[Math.min(index, rows.length - 1)]?.host || addBtn).focus();
    } });
    const el = h('fieldset.batch-host-row', legend, h('div.batch-host-fields',
      field('名称（可选）', name), field('用户名', username), field('主机地址（IP / 域名）', host), field('端口', port), removeBtn));
    const row = { el, legend, name, username, host, port, removeBtn };
    rows.push(row);
    list.append(el);
    sync();
    if (focus) host.focus();
  }
  addRow(false);
  addRow(false);
  return {
    el: h('div.form', h('p.muted', '用户名留空时使用本机用户，端口留空时使用 22。'), list, h('div', addBtn)),
    values: () => rows.map(({ name, username, host, port }) => ({ name: name.value, username: username.value, host: host.value, port: port.value })),
    invalidPort: () => rows.find(({ port }) => port.validity?.badInput)?.port,
    focus: () => { rows[0].host.focus(); shakeElement(rows[0].host); },
  };
}

function previewAddress({ host, raw }) {
  if (!host) return [raw.name, raw.username, raw.host, raw.port].filter(Boolean).join(' · ');
  const address = host.host.includes(':') ? '[' + host.host + ']' : host.host;
  return host.name + ' · ' + host.username + '@' + address + ':' + host.port;
}

function previewHosts(target, rows, proposed, defaults, onClose) {
  const approved = rows.filter((row) => !row.error).map((row) => proposed[row.line - 1]);
  const dialog = modal({
    title: '批量添加预览',
    size: 'wide',
    dismissable: false,
    onClose,
    body: h('div.form.batch-host-preview',
      h('p.muted', '可添加 ' + approved.length + ' 台，跳过 ' + (rows.length - approved.length) + ' 行'),
      h('table', h('thead', h('tr', ['行号', '主机', '结果'].map((t) => h('th', { scope: 'col' }, t)))),
        h('tbody', rows.map((row) => h('tr', { class: row.error ? 'err' : '' },
          h('td', String(row.line)), h('td.mono', previewAddress(row)), h('td', row.error || '可添加'))))),
    ),
    actions: [
      { label: '返回修改' },
      ...(approved.length ? [{ label: '确认添加', kind: 'primary', onClick: async () => {
        const back = /** @type {HTMLButtonElement} */ (dialog.el.querySelector('.modal-foot').querySelector('button'));
        back.disabled = true;
        try {
          const result = await hostConfig(target, 'batchHosts', approved, defaults, true);
          if (!result.added) throw new Error('主机列表已变更，请返回修改后重新预览');
          const skipped = approved.length - result.added;
          toast('已添加 ' + result.added + ' 台主机' + (skipped ? '，另有 ' + skipped + ' 台因列表变动未添加' : ''), 'ok');
          return true;
        } finally { back.disabled = false; }
      } }] : []),
    ],
  });
}

async function pickRemoteKey(target, keyPath, browse) {
  const body = h('div.form', h('p', { role: 'status' }, '正在读取私钥文件列表…'));
  let open = true;
  const dialog = modal({
    title: `选择私钥文件（${targetName(target)}）`,
    body,
    actions: [{ label: '取消' }],
    onClose: () => { open = false; browse.focus({ preventScroll: true }); },
  });
  try {
    const { keys } = await coreFor(target, 'keys.list', {});
    if (!open) return;
    const available = keys.filter((key) => typeof key?.path === 'string' && key.path);
    if (!available.length) {
      body.replaceChildren(h('p', { role: 'status' }, '此机器的密钥列表为空。可以返回手动输入私钥路径。'));
      return;
    }
    body.replaceChildren(h('div.list', available.map(({ name, path }) => {
      const label = typeof name === 'string' && name ? name : path;
      const choose = btn('选择', { sm: true, onClick: () => {
        keyPath.value = path;
        dialog.close();
      } });
      setAttr(choose, 'aria-label', '选择 ' + label);
      return h('div.card.item', h('div.item-main', h('div.item-title', label),
        h('div.mono', { style: { overflowWrap: 'anywhere' } }, path)), choose);
    })));
  } catch (err) {
    if (open) body.replaceChildren(h('p', { role: 'alert' }, '读取私钥文件列表失败：' + errMsg(err)));
  }
}

export function batchAddHosts() {
  const target = S.target;
  const features = featuresOf(target);
  if (features && !features.includes('cfg.batchHosts.structured')) { toast(UPDATE_REMOTE, 'error'); return; }
  const cfg = cfgOf(target);
  const hosts = cfg?.hosts || [];
  const remote = target !== 'local';
  const rows = hostRows(cfg?.machine?.user);
  const group = input({ placeholder: '可选' });
  const keyPath = input({ mono: true, 'aria-label': '私钥文件', placeholder: '~/.ssh/id_ed25519' });
  const auth = select([
    { value: 'auto', label: '自动' }, { value: 'key', label: '私钥' },
    { value: 'password', label: '密码' }, { value: 'agent', label: 'SSH Agent' },
  ], 'auto', { 'aria-label': '认证方式' });
  const jump = select([{ value: '', label: '无' }, ...hosts.map((host) => ({ value: host.id, label: hostLabel(host) }))],
    '', { 'aria-label': '跳板机' });
  let closed = false;
  const browse = btn('选择…', { onClick: async () => {
    if (remote) { await pickRemoteKey(target, keyPath, browse); return; }
    if (browse.disabled) return;
    browse.disabled = previewBtn.disabled = true;
    try {
      const defaultPath = S.info?.home ? `${S.info.home}/.ssh` : undefined;
      const paths = await deck.invoke('dlg:openFiles', { title: '选择私钥文件', single: true, hidden: true, defaultPath });
      if (!closed && paths[0]) keyPath.value = paths[0];
    } catch (err) { if (!closed) errToast(err); }
    finally { browse.disabled = false; previewBtn.disabled = false; }
  } });
  const key = field(remote ? `私钥文件（${targetName(target)} 路径）` : '私钥文件',
    h('div.input-group', keyPath, browse));
  const usesKey = () => auth.value === 'auto' || auth.value === 'key';
  auth.addEventListener('change', () => toggleClass(key, 'hidden', !usesKey()));
  const body = h('div.form', rows.el,
    h('div.grid2', hostGroupField(group, hosts), field('认证方式', auth)), key, field('跳板机', jump));
  const dialog = modal({
    title: '批量添加主机',
    size: 'wide',
    body,
    dismissable: false,
    onClose: () => { closed = true; },
    actions: [
      { label: '取消' },
      { label: '预览', kind: 'primary', onClick: async () => {
        const badPort = rows.invalidPort();
        if (badPort) {
          badPort.focus();
          shakeElement(badPort);
          toast('端口须为 1–65535 之间的整数', 'error');
          return false;
        }
        const proposed = rows.values();
        const defaults = { group: group.value.trim(), auth: auth.value, keyPath: usesKey() ? keyPath.value.trim() : '', jumpHostId: jump.value };
        body.inert = true;
        let preview;
        try { preview = await hostConfig(target, 'batchHosts', proposed, defaults, false); }
        finally { body.inert = false; }
        if (closed) return false;
        if (remote && preview.rows.some((row) => typeof row.raw === 'string')) throw new Error(UPDATE_REMOTE);
        if (!preview.rows.length) {
          rows.focus();
          toast('请输入要添加的主机', 'error');
          return false;
        }
        previewHosts(target, preview.rows, proposed, defaults, (saved) => {
          if (saved === true) dialog.close();
          else previewBtn.focus();
        });
        return false;
      } },
    ],
  });
  const { primaryBtn: previewBtn } = dialog;
}
