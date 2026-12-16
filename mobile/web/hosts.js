// @ts-check
import { restoreLite } from './appearance.js';
import { call, haptic, isIOS } from './bridge.js';
import { supports, actions, button, byId, card, checkbox, connection, connectionNames, confirmAction, el, emptyState, iconButton, identifier, input, label, modal,
  muted, notice, searchField, select, setState, state, title } from './ui.js';

let query = '';
const list = el('div', { id: 'host-list', class: 'stack' });
const environmentNames = { prod: '生产', staging: '测试', dev: '实验' };

export function environmentBadge(host) {
  return Object.hasOwn(environmentNames, host.env)
    ? el('span', { class: 'env-badge', 'data-env': host.env }, environmentNames[host.env])
    : null;
}

export async function refreshConfig() {
  const config = await call('deck.config');
  if (supports('liteMode')) restoreLite(config.ui?.lite);
  setState('hosts', config.hosts);
  setState('tunnels', config.tunnels);
  if (config.notebook) setState('notebook', config.notebook);
}

function connectionInfo(host) {
  const status = connection(host.id)?.state;
  return [el('span', { class: 'dot ' + (Object.hasOwn(connectionNames, status) ? status : ''), 'aria-hidden': true }),
    connectionNames[status] || '未连接'];
}

const address = (host) => (host.username ? host.username + '@' : '') +
  (host.host.includes(':') ? '[' + host.host + ']' : host.host) + ':' + (host.port ?? 22);

export function hostHeader(host) {
  const [dot, label] = connectionInfo(host);
  return el('p', { class: 'muted host-state' }, dot, ' ', label, ' · ',
    el('span', { class: 'mono privacy-sensitive' }, address(host)), ' ', environmentBadge(host));
}

function avatar(host, dot) {
  const name = title(host);
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const node = el('span', { class: 'avatar', 'aria-hidden': 'true' },
    el('span', { class: host.name ? undefined : 'privacy-sensitive' }, Array.from(name)[0]?.toUpperCase() || '·'), dot);
  node.style.setProperty('--avatar-color', 'var(--avatar-' + hash % 8 + ')');
  return node;
}

export function renderHosts(navigate, connect, pair) {
  const needle = query.trim().toLocaleLowerCase();
  const groups = new Map();
  for (const host of state().hosts) {
    if (![host.name, host.host, host.username, host.group].some((field) => (field || '').toLocaleLowerCase().includes(needle))) continue;
    const group = host.group || '';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(host);
  }
  const rows = [...groups].sort(([a], [b]) => a && b ? a.localeCompare(b) : b.localeCompare(a)).map(([name, hosts]) =>
    el('section', { class: 'host-list' },
      name || groups.size > 1 ? el('h2', { class: 'host-group' }, name || '未分组') : null,
      hosts.map((host) => {
        const [dot, status] = connectionInfo(host);
        const badge = environmentBadge(host);
        const open = button([avatar(host, dot), el('span', null,
          el('span', { class: 'host-name' }, el('strong', { class: host.name ? undefined : 'privacy-sensitive' }, title(host)), badge),
          el('span', { class: 'mono muted host-address privacy-sensitive' }, address(host)))],
        () => navigate(host.id), '', { class: 'host-open', 'data-host': host.id,
          'aria-label': [title(host), badge?.textContent, status].filter(Boolean).join(' · ') });
        return el('article', { class: 'host-card card' }, open,
          iconButton('terminal', '连接终端 ' + title(host), () => { haptic(); return connect(host.id); }, 'quick-term'));
      })));
  list.replaceChildren(...(rows.length ? rows : [needle ? emptyState('search', '没有匹配主机', '试试其他名称或分组。') :
    emptyState('server', '添加第一台主机', '从电脑同步配置，或手动添加主机。',
      state().capabilities.qrPair ? button('扫码从电脑导入', pair, 'primary') : null,
      button('手动添加', () => hostEditor()))]));
}

export function mountHosts(navigate, connect, pair) {
  const search = input('search', query, { type: 'search', placeholder: '搜索主机', 'aria-label': '搜索主机' });
  search.addEventListener('input', () => { query = search.value; renderHosts(navigate, connect, pair); });
  byId('hosts-page').replaceChildren(searchField(search), list);
  renderHosts(navigate, connect, pair);
}

function normalText(text, name, value, max, attrs) {
  return label(text, input(name, value, { maxlength: max, spellcheck: 'false', autocapitalize: 'off', ...attrs }));
}

export function hostEditor(host = {}) {
  const auth = select('auth', [['password', '密码'], ['key', '私钥']], host.auth);
  const password = normalText('登录密码', 'password', '', 4096,
    { type: 'password', placeholder: host.hasPassword ? '留空保留已保存密码' : '可在连接时输入' });
  const passphrase = normalText('私钥口令', 'passphrase', '', 4096, { type: 'password', placeholder: '可选' });
  let keyText;
  const keyTextStatus = muted(host.hasPrivateKey ? '已保存私钥' : '尚未导入私钥');
  const pem = el('textarea', { class: 'input mono', name: 'pem', rows: 4, maxlength: 65536,
    placeholder: host.hasPrivateKey ? '留空保留已保存私钥' : '粘贴 PEM 或 OpenSSH 私钥', spellcheck: 'false', autocapitalize: 'off' });
  const keys = isIOS() ? el('div', { class: 'stack' }, label('私钥', pem), passphrase) :
    el('div', { class: 'stack' }, actions(button('从文件导入私钥', async () => {
    const result = await call('document.key');
    if (result) { keyText = result.text; keyTextStatus.textContent = result.name; }
  })), keyTextStatus, passphrase);
  const updateAuth = () => { password.hidden = auth.value !== 'password'; keys.hidden = auth.value !== 'key'; };
  auth.addEventListener('change', updateAuth);
  updateAuth();
  const others = state().hosts.filter((h) => h.id !== host.id);
  const form = el('div', { class: 'form' },
    normalText('名称', 'name', host.name, 100),
    normalText('分组', 'group', host.group, 100),
    label('环境', select('env', [['', '未指定'], ...Object.entries(environmentNames)], host.env)),
    normalText('主机地址', 'host', host.host, 255, { required: true }),
    label('SSH 端口', input('port', host.port ?? 22, { type: 'number', min: 1, max: 65535, required: true })),
    normalText('用户名', 'username', host.username, 100, { required: true }),
    label('认证方式', auth), password, keys,
    label('跳板机', select('jumpHostId', [['', '直接连接'], ...others.map((h) => [h.id, title(h)])], host.jumpHostId)),
    checkbox('使用 tmux 附着', 'tmux', host.tmux),
    normalText('tmux 会话名称', 'tmuxName', host.tmuxName, 40, { placeholder: 'sshdeck' }),
    !isIOS() && label('心跳间隔（秒）', input('keepalive', host.keepalive ?? '', { type: 'number', min: 0, max: 600, placeholder: '默认' })),
    !isIOS() && checkbox('启用压缩', 'compress', host.compress),
    label('备注', el('textarea', { class: 'input', name: 'notes', maxlength: 1000 }, host.notes || '')));
  const dialog = modal(host.id ? '编辑主机' : '添加主机', form, {
    id: 'edit-host',
    submit: async (data, _, root) => {
      const body = Object.fromEntries(data);
      if (isIOS()) {
        const { password, passphrase, pem, ...profile } = body;
        await call('host.save', { host: { ...host, ...profile, id: host.id || identifier(),
          port: Number(body.port), tmux: data.has('tmux') }, password: auth.value === 'password' && password || undefined,
        passphrase: auth.value === 'key' && passphrase || undefined, privateKey: auth.value === 'key' && pem || undefined });
      } else await call('host.save', { ...body, id: host.id, privateKey: auth.value === 'key' ? keyText : undefined,
        tmux: data.has('tmux'), compress: data.has('compress') });
      keyText = undefined;
      root.reset();
      await refreshConfig();
    },
  });
  dialog.addEventListener('close', () => { keyText = undefined; }, { once: true });
}

export async function importDesktop() {
  const file = await call('document.config');
  if (!file) return;
  const content = [muted('主机 ' + file.hosts + ' 台 · 隧道 ' + file.tunnels + ' 条'),
    muted('保留现有配置。导入的隧道可在编辑页启用自动启动。'),
    file.skipped ? muted('将跳过 ' + file.skipped + ' 项无效或不受支持的配置。') : null,
    file.encrypted ? normalText('配置文件口令', 'passphrase', '', 4096, { type: 'password', placeholder: '留空仅导入配置' }) : null];
  modal('导入桌面配置', content, { id: 'import-config', accept: '导入', submit: async (data, _, form) => {
    const result = await call('config.import', { token: file.token, passphrase: data.get('passphrase') });
    form.reset();
    await refreshConfig();
    notice('已导入主机 ' + result.hosts + ' 台、隧道 ' + result.tunnels + ' 条' +
      (result.skipped ? '。跳过 ' + result.skipped + ' 项。' : '。') +
      (result.invalidProxyCredentials ? '其中 ' + result.invalidProxyCredentials + ' 条代理有密码但缺少用户名。' : ''));
  } });
}

const keyNames = { first: '首次连接', match: '与记录一致', changed: '已变化', revoked: '已吊销' };
const authNames = { accepted: '通过', rejected: '未通过', partial: '部分通过', pending: '待确认' };

export function diagnose(host) {
  const result = el('div', { class: 'stack', id: 'diagnosis-result' }, muted('正在逐段检查连接'));
  modal('连接诊断', result, { close: '关闭' });
  void call('host.diagnose', { id: host.id }).then((r) => {
    if (isIOS()) {
      result.replaceChildren(muted('连接诊断通过'), muted(r.address, { class: 'mono muted privacy-sensitive' }));
      return;
    }
    const stages = r.stages.map((s) => card(el('h3', null, s.name),
      muted([s.address, s.tcpMs == null ? 'TCP 未连接' : 'TCP ' + s.tcpMs + ' ms', s.sshVersion].filter(Boolean).join(' · '), { class: 'muted privacy-sensitive' }),
      s.hostKey && muted('主机密钥 ' + (keyNames[s.hostKey] || s.hostKey) + ' · ' + s.fingerprint),
      s.allowed.length && muted('可用认证 ' + s.allowed.join('、')) || null,
      s.attempts.length && muted(s.attempts.map((a) => a.method + ' ' + (authNames[a.result] || a.result)).join(' · ')) || null,
      s.reason && muted(s.reason), s.advice && muted(s.advice)));
    result.replaceChildren(el('p', null, r.ok ? '连接诊断通过' : '连接诊断发现问题'),
      ...stages, r.reason ? muted(r.reason) : document.createTextNode(''), r.advice ? muted(r.advice) : document.createTextNode(''),
      muted([r.shell == null ? '' : '命令通道 ' + (r.shell ? '可用' : '失败'), r.sftp ? 'SFTP ' + (r.sftp === 'available' ? '可用' : '不可用') : ''].filter(Boolean).join(' · ')));
  }, (error) => { result.textContent = error.message; });
}

export function overviewActions(host, back) {
  return actions(button('编辑主机', () => hostEditor(host)), button('连接诊断', () => diagnose(host)),
    isIOS() && host.fingerprint ? button('移除主机密钥', () =>
      confirmAction('移除信任的主机密钥', host.fingerprint, async () => {
        await call('host.forgetPin', { id: host.id });
        await refreshConfig();
      })) : null,
    isIOS() ? button('删除主机', () => confirmAction('删除主机', '删除「' + title(host) + '」？', async () => {
      await call('host.remove', { id: host.id });
      back();
      await refreshConfig();
    }), 'ghost danger') : null);
}
