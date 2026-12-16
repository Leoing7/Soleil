import { h, modal, toast, errToast } from '../ui.js';

const deck = window.deck;

async function confirmExport(ids) {
  const preview = await deck.invoke('cfg:sshExportPreview', ids);
  return new Promise((resolve) => {
    modal({
      title: '导出到 ~/.ssh/config',
      size: 'wide',
      body: h('div.form.ssh-export',
        h('p.muted', '确认后将备份文件并更新 Soleil 生成的配置块。'),
        h('div', '主机别名：' + (preview.aliases.map((row) => row.alias).join('、') || '无')),
        ...preview.warnings.map((row) => h('div.warn', row.original + ' 已占用，改用 ' + row.alias)),
        h('pre.mono', preview.block)),
      actions: [
        { label: '取消' },
        { label: '确认写入', kind: 'primary', onClick: async () => {
          const result = await deck.invoke('cfg:sshExportApply', preview.token);
          toast(result.backup ? '已导出 SSH 配置，原文件已备份' : '已导出 SSH 配置', 'ok');
          return result;
        } },
      ],
      onClose: resolve,
    });
  });
}

export function exportSshConfig() { confirmExport().catch(errToast); }

/** @param {string} id @param {string} [remotePath] */
export async function openInCode(id, remotePath) {
  try {
    const result = await deck.invoke('app:openVscode', id, remotePath);
    if (!result.needsExport) return;
    const saved = await confirmExport([id]);
    if (saved) await deck.invoke('app:openVscode', id, remotePath);
  } catch (err) { errToast(err); }
}
