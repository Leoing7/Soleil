// @ts-check
import { call, on } from './bridge.js';
import { refreshConfig } from './hosts.js';
import { actions, button, card, el, label, modal, muted, notice, pre } from './ui.js';

function preview(...args) {
  const dialog = modal(...args);
  const close = () => dialog.close();
  const hide = on('deck.hidden', close);
  const fail = on('deck.failed', close);
  dialog.addEventListener('close', () => { hide(); fail(); }, { once: true });
  return dialog;
}

function importSnippet() {
  const source = el('textarea', { class: 'input mono', rows: 8, maxlength: 65536, required: true, autocorrect: 'off',
    spellcheck: 'false', autocapitalize: 'off', placeholder: 'Host lab\n  HostName 192.168.1.10\n  User dev' });
  const dialog = modal('导入 ssh_config 片段', [
    muted('仅粘贴主机和转发配置。请勿粘贴密码或私钥。不会读取文件或执行命令。'),
    label('配置内容', source),
  ], { id: 'ssh-import', accept: '预览', submit: async () => {
    const data = await call('sshConfig.preview', { text: source.value });
    preview('确认导入', [
      muted('新增 ' + data.hosts + ' 台主机和 ' + data.tunnels + ' 条隧道。重名主机将另存，隧道默认停止。'),
      data.ignored ? muted('已忽略 ' + data.ignored + ' 个通配符或不支持的选项。') : null,
      data.text.includes('RemoteForward *:') && el('p', { class: 'notice' }, '包含允许外部访问的反向隧道。'),
      pre(data.text),
    ], { id: 'ssh-preview', accept: '导入', submit: async () => {
      const result = await call('sshConfig.import', { token: data.token });
      await refreshConfig();
      notice('已导入 ' + result.hosts + ' 台主机和 ' + result.tunnels + ' 条隧道');
    } });
  } });
  dialog.addEventListener('close', () => { source.value = ''; }, { once: true });
}

async function exportSnippet() {
  const { text, omitted } = await call('sshConfig.export');
  if (!text) { notice('还没有可以导出的主机'); return; }
  preview('导出 ssh_config 片段', [
    muted('仅包含连接地址、用户名及兼容的 SSH 选项。分享前请核对内容。'),
    omitted ? muted('已排除 ' + omitted + ' 条含特殊路由、代理模式或认证的隧道。') : null,
    pre(text),
  ], { id: 'ssh-export', accept: '复制', submit: async () => { await call('clipboard.copy', { text }); notice('已复制 SSH 配置'); } });
}

export function sshSection() {
  return card(el('h2', null, 'SSH 配置'), muted('通过 ssh_config 片段与电脑互通，不包含密码或私钥。'),
    actions(button('导入片段', importSnippet, '', { 'aria-label': '导入 ssh_config 片段' }),
      button('导出片段', exportSnippet, '', { 'aria-label': '导出 ssh_config 片段' })));
}
