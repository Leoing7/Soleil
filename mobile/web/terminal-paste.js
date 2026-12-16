// @ts-check
import { call, haptic, isIOS } from './bridge.js';
import { actions, button, el, modal, muted, pre } from './ui.js';

const controls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]/g;
export function dangerOf(text) {
  const searchable = text.replace(ansi, '').replace(/\\\r?\n/g, '').replace(/\\([^\r\n])/g, '$1').replace(/['"]/g, '');
  if (/\b(?:drop\s+(?:database|table)|truncate\s+table)\b/i.test(searchable)) return '删除数据库对象';
  if (/\bmkfs(?:\.[a-z0-9_-]+)?(?=$|[\s;&|()])/i.test(searchable)) return '格式化文件系统';
  if (/\b(?:shutdown|reboot|poweroff|halt)(?=$|[\s;&|()])/i.test(searchable)) return '停止或重启系统';
  for (const part of searchable.split(/[;&|\r\n]/)) {
    if (/\brm\s/.test(part) && /(?:^|\s)(?:--recursive|-[A-Za-z]*[rR][A-Za-z]*)(?=\s|$)/.test(part)) return '递归删除';
    if (/\bdd(?:\s|$)/.test(part) && /\bof\s*=\s*\/dev\//.test(part)) return '写入设备';
    if (/\bdocker\s/.test(part) && /\bsystem\s+prune\b/.test(part)) return '清理 Docker 资源';
  }
  return text.replace(controls, '') !== text ? '发送终端控制字符' : '';
}

export function withoutEnter(text, bracketed) {
  const clean = text.replace(ansi, '').replace(controls, '').replace(/[\r\n]+$/, '');
  return bracketed ? clean : clean.replace(/\r\n?|\n/g, ' ');
}

function decision(title, content, buttons, id) {
  return new Promise((resolve) => {
    const dialog = modal(title, [...content, actions(...buttons.map(([label, value, style]) =>
      button(label, () => { resolve(value); dialog.close(); }, style)))], { id });
    dialog.addEventListener('close', () => resolve(null), { once: true });
  });
}

export async function previewPaste(text, bracketed) {
  if (!/[\r\n]/.test(text)) return text ? 'literal' : null;
  return decision('多行粘贴预览', [
    pre(text),
    bracketed ? null : muted('选择「粘贴不回车」时，行间换行会替换为空格。'),
  ], [
    ['粘贴不回车', 'no-enter', 'primary'],
    ['原样粘贴', 'literal', ''],
  ], 'paste-preview');
}

export async function permitInput(text, host) {
  if (host?.env !== 'prod') return true;
  const risk = isIOS() ? (await call('guard.detect', { text }))?.risk : dangerOf(text);
  if (!risk) return true;
  haptic('warning');
  return (await decision('生产主机危险确认', [
    el('p', null, (host.name || host.host) + ' · ' + risk),
    pre(text),
  ], [['确认发送', true, 'danger']], 'prod-guard')) === true;
}
