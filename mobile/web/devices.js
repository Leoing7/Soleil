// @ts-check
import { call, on } from './bridge.js';
import { supports, actions, button, card, checkbox, confirmAction, el, emptyState, iconButton, input, label, modal, muted,
  notice, report, searchField, select, state, title } from './ui.js';
import { icon } from './icons.js';

export const supportsDevices = () => supports('devices');
export function hostTypes(page, go) {
  return el('nav', { class: 'theme-choices host-types', 'aria-label': '连接类型' },
    [['hosts', 'server', 'SSH 主机'], ['devices', 'desktop', '远程桌面']].map(([key, glyph, name]) =>
      button([icon(glyph), name], key === page ? null : () => go({ page: key }), '', {
        'aria-pressed': String(key === page), 'data-host-type': key,
      })));
}

function field(name, value, text, max, attrs = {}) {
  return label(text, input(name, value ?? '', { maxlength: max, spellcheck: 'false', autocapitalize: 'off', ...attrs }));
}

function programs(apps) {
  const rows = el('div', { class: 'stack' });
  function edit(app) {
    if (!app && apps.length >= 100) {
      modal('无法添加', muted('每台设备最多保存 100 条远程程序。'), { close: '知道了' });
      return;
    }
    modal(app ? '编辑远程程序' : '添加远程程序', [
      field('name', app?.name, '名称', 256, { required: true }),
      field('program', app?.program, '程序别名或路径', 512, { placeholder: '||alias 或 Windows 绝对路径', required: true }),
      field('args', app?.args, '启动参数', 1024),
      field('workingDir', app?.workingDir, '工作目录', 512),
    ], { id: 'edit-program', submit: (data) => {
      const next = Object.fromEntries(data);
      if (app) Object.assign(app, next);
      else apps.push(next);
      draw();
    } });
  }
  function draw() {
    rows.replaceChildren(el('div', { class: 'section-head' }, el('h3', null, '远程程序 · ' + apps.length),
      button('添加程序', () => edit(), 'sm')),
    ...apps.map((app, index) => el('div', { class: 'section-head' },
      button(app.name, () => edit(app), 'row'), iconButton('trash', '移除程序', () => { apps.splice(index, 1); draw(); }, 'danger ghost'))));
  }
  draw();
  return rows;
}

export function deviceEditor(device = {}) {
  const apps = (device.apps || []).map((app) => ({ ...app }));
  const hosts = state().hosts;
  const via = select('via', [['', '直接连接'], ...hosts.map((h) => [h.id, '经 SSH · ' + title(h)])], device.route?.hostId);
  if (device.route?.kind === 'ssh' && !via.value) {
    via.append(el('option', { selected: true, disabled: true, value: 'missing' }, '原主机不可用，请重新选择'));
  }
  const password = input('password', '', { maxlength: 4096, type: 'password', autocomplete: 'new-password',
    placeholder: device.hasPassword ? '目标和用户名不变时，留空保留密码' : '可选，仅存入本机加密存储' });
  const dialog = modal(device.id ? '编辑远程桌面' : '添加远程桌面', [
    field('name', device.name, '名称', 128, { required: true }),
    label('连接方式', via),
    field('host', device.host, '远程地址', 253, { required: true, placeholder: 'IP 或域名，SSH 主机自身填 127.0.0.1' }),
    label('RDP 端口', input('port', device.port ?? 3389, { type: 'number', min: 1, max: 65535, required: true })),
    field('username', device.username, '用户名', 256),
    label('密码', password),
    device.hasPassword && checkbox('清除已保存密码', 'clear'),
    muted('导出或打开的 .rdp 均不含密码。可在设备卡片上复制已保存的密码。'),
    field('group', device.group, '分组', 64),
    field('wolMac', device.wolMac, '局域网唤醒 MAC 地址', 17, { placeholder: '可选，六组十六进制数' }),
    field('notes', device.notes, '备注', 2000),
    programs(apps),
  ], { id: 'edit-device', submit: async (form) => {
    if (via.selectedOptions[0]?.disabled) throw new Error('请重新选择连接方式');
    if (form.has('clear') && password.value) throw new Error('不能同时设置和清除密码');
    const profile = { ...device, port: Number(form.get('port')), apps,
      route: via.value ? { kind: 'ssh', hostId: via.value } : { kind: 'direct' },
      savePassword: !form.has('clear') && !!(password.value || device.hasPassword) };
    for (const name of ['name', 'host', 'username', 'group', 'wolMac', 'notes']) profile[name] = form.get(name);
    await call('devices.save', { device: profile, password: password.value || undefined });
    password.value = '';
    await refreshDevices();
  } });
  const clear = () => { password.value = ''; };
  const hide = on('deck.hidden', clear);
  const fail = on('deck.failed', clear);
  dialog.addEventListener('close', () => { clear(); hide(); fail(); }, { once: true });
}

async function launch(device, appId, share = false) {
  if (launching) return;
  launching = true;
  try { await call('devices.open', { id: device.id, appId, share }); }
  finally { launching = false; }
}

function deviceCard(d, selections) {
  const { id } = d;
  const via = d.route.kind === 'ssh';
  const host = state().hosts.find((h) => h.id === d.route.hostId);
  const route = via ? '经 SSH · ' + (host ? title(host) : '主机不可用') : '直接连接';
  const endpoint = (d.username ? d.username + '@' : '') + (d.host.includes(':') ? '[' + d.host + ']' : d.host) + ':' + d.port;
  const programs = d.apps.length && select('appId', [['', '完整桌面'], ...d.apps.map((app) => [app.id, app.name])], selections.get(id));
  if (programs) {
    if (programs.selectedIndex < 0) programs.selectedIndex = 0;
    programs.setAttribute('aria-label', '连接桌面或远程程序');
    programs.addEventListener('change', () => selections.set(id, programs.value));
  }
  const start = (share) => launch(d, programs?.value || undefined, share);
  const node = card(el('div', { class: 'section-head' },
    el('div', { class: 'stack tight' }, el('h2', null, d.name), muted(route)),
    actions(iconButton('edit', '编辑设备', () => deviceEditor(d)), iconButton('trash', '删除设备',
      () => confirmAction('删除设备', '删除「' + d.name + '」及其已存密码，并断开临时转发？', async () => {
        await call('devices.delete', { id });
        await refreshDevices();
      }), 'ghost danger'))),
  muted(endpoint, { class: 'mono muted privacy-sensitive' }),
  d.notes && muted(d.notes, { class: 'muted privacy-sensitive' }),
  programs || null,
  actions(button('连接', () => start(false), 'primary'), button('分享 .rdp', () => start(true)),
    d.wolMac && button('唤醒', async () => { await call('devices.wake', { id }); notice('已向局域网发送唤醒包'); }),
    d.hasPassword && button('复制密码', async () => {
      if (await call('devices.copySecret', { id })) notice('已复制密码，45 秒后过期');
    }, 'ghost')),
  d.active && el('div', { class: 'section-head' }, muted('本机转发 · 127.0.0.1:' + d.activePort, { class: 'muted privacy-sensitive' }),
    button('关闭转发', async () => { await call('devices.close', { id, port: d.activePort }); await refreshDevices(); }, 'danger sm')));
  node.dataset.device = id;
  return node;
}

let launching = false;
on('devices.changed', () => { void refreshDevices().catch(report); });
let refreshDevices = async () => {};
export function devicePage(root, go) {
  const search = input('search', '', { type: 'search', placeholder: '搜索设备或分组', 'aria-label': '搜索设备或分组' });
  const list = el('div', { class: 'stack' }, muted('正在读取设备'));
  const selections = new Map();
  let rows = [], sequence = 0;
  const render = () => {
    const needle = search.value.trim().toLowerCase();
    const groups = new Map();
    for (const row of rows) {
      if (![row.name, row.host, row.username, row.group].some((value) => value.toLowerCase().includes(needle))) continue;
      if (!groups.has(row.group)) groups.set(row.group, []);
      groups.get(row.group).push(row);
    }
    list.replaceChildren(...(groups.size ? [...groups].map(([name, items]) =>
      el('section', { class: 'stack' }, name && el('h2', { class: 'host-group' }, name), items.map((d) => deviceCard(d, selections)))) :
      [needle ? emptyState('search', '没有匹配设备', '试试其他名称。') : emptyState('desktop', '添加远程桌面',
        '使用本机的远程桌面客户端连接，或分享无密码的 .rdp 文件。', button('添加设备', () => deviceEditor(), 'primary'))]));
  };
  search.addEventListener('input', render);
  root.replaceChildren(hostTypes('devices', go), searchField(search), list,
    muted(state().capabilities.remoteCore && !state().capabilities.bgTunnels
      ? '请用已安装的 RDP 客户端打开文件。SSH 转发仅在本机前台有效，切到后台或锁屏即关闭。'
      : '连接需要已安装的 RDP 客户端。通过 SSH 分享时，临时转发仅在本机有效。'));
  refreshDevices = async () => {
    const request = ++sequence;
    const data = await call('devices.list');
    if (request === sequence) { rows = data; render(); }
  };
  // A system share sheet can keep WebKit suspended past the native scene's
  // activation. Reconcile the port again when the document actually returns.
  const resume = () => {
    if (!document.hidden) void refreshDevices().catch(report);
  };
  document.addEventListener('visibilitychange', resume);
  void refreshDevices().catch(report);
  return () => {
    document.removeEventListener('visibilitychange', resume);
    sequence++;
    refreshDevices = async () => {};
    root.replaceChildren();
  };
}
