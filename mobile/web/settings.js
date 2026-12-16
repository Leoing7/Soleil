// @ts-check
import { bindLite } from './appearance.js';
import { sshSection } from './ssh-config.js';
import { call, isIOS, on } from './bridge.js';
import { importDesktop, refreshConfig } from './hosts.js';
import { supports, actionMenu, actions, button, card, checkbox, el, input, label, modal, muted, notice, setState, state } from './ui.js';

export const refreshPreferences = () => call('settings.get').then((p) => setState('preferences', p));

let pairing = false;
let pairDialog;
const closePairPreview = () => { if (pairDialog?.open) pairDialog.close(); };
on('deck.hidden', closePairPreview);
on('deck.failed', closePairPreview);

export async function pairDesktop(method) {
  if (isIOS()) return call(method);
  if (pairing) return;
  pairing = true;
  try {
    const preview = await call(method);
    if (!preview) return;
    const { pairId, source, hosts, newHosts, updatedHosts, existingHosts, tunnels, skipped, credentials, privateKeys, notebook,
      notebookCredentials } = preview;
    const dialog = modal('配对导入预览', [
      el('p', null, '来源电脑：' + (source || '未知')),
      muted('主机 ' + hosts + ' 台 · 新增 ' + newHosts + ' 台 · 更新 ' + updatedHosts + ' 台'),
      muted('隧道 ' + tunnels + ' 条'),
      preview.devices ? muted('远程桌面 ' + preview.devices + ' 台 · 加密密码：' + (preview.deviceCredentials ? '有' : '无')) : null,
      notebook ? muted('笔记本 ' + notebook + ' 条 · 加密密码：' + (notebookCredentials ? '有' : '无')) : null,
      muted('加密凭据：' + (credentials ? '有' : '无') + ' · 内联私钥：' + (privateKeys ? '有' : '无')),
      existingHosts ? muted('保留本机已有的 ' + existingHosts + ' 台同 ID 主机及其凭据。') : null,
      skipped ? muted('将跳过 ' + skipped + ' 项无效或不受支持的配置。') : null,
    ], { id: 'pair-preview', accept: '确认导入', submit: async () => {
      const result = await call('config.pairCommit', { pairId });
      await refreshConfig();
      notice('已导入主机 ' + result.hosts + ' 台、隧道 ' + result.tunnels + ' 条' +
        (result.devices ? '、远程桌面 ' + result.devices + ' 台' : '') +
        (result.notebook ? '、笔记本 ' + result.notebook + ' 条' : '') +
        (result.skipped ? '。跳过 ' + result.skipped + ' 项。' : '。'));
    } });
    pairDialog = dialog;
    dialog.addEventListener('close', () => {
      if (pairDialog === dialog) pairDialog = undefined;
      if (dialog.returnValue !== 'ok') void call('config.pairCancel', { pairId }).catch(() => {});
    }, { once: true });
  } finally {
    pairing = false;
  }
}

export function pairOptions() {
  if (isIOS()) return pairDesktop('pair.scan');
  return actionMenu('导入桌面配置', [
    ['qr', '扫码从电脑导入', () => pairDesktop('pair.scan')],
    ['copy', '粘贴配对链接导入', () => pairDesktop('pair.paste')],
    ['folder', '从文件导入', importDesktop],
  ], 'pair-options');
}

function editLock(p) {
  const enabled = checkbox('开启应用锁', 'enabled', p.lockEnabled);
  const password = label(p.lockEnabled ? '新密码' : '密码', input('password', '', { type: 'password', maxlength: 256,
    placeholder: p.lockEnabled ? '留空保留当前密码' : '至少 6 个字符' }));
  const current = label('当前密码', input('current', '', { type: 'password', maxlength: 256 }));
  const biometrics = checkbox('指纹或人脸解锁', 'biometric', p.biometric, !p.biometricAvailable);
  const timeout = label('后台自动锁定（秒）', input('timeout', p.timeout, { type: 'number', min: 0, max: 3600, required: true }));
  const hint = muted('此设备尚无可用的生物识别。可在系统设置中录入指纹或人脸。');
  const update = () => {
    const on = enabled.querySelector('input').checked;
    const other = password.querySelector('input').value;
    password.hidden = biometrics.hidden = timeout.hidden = !on;
    current.hidden = !p.lockEnabled || (on && !other);
    hint.hidden = !on || p.biometricAvailable;
  };
  enabled.addEventListener('change', update);
  password.addEventListener('input', update);
  update();
  modal('应用锁', [enabled, current, password, biometrics, hint, timeout], { id: 'app-lock', submit: async (values, _, form) => {
    const p = await call('lock.save', { enabled: values.has('enabled'), password: values.get('password'),
      current: values.get('current'), biometric: values.has('biometric'), timeout: Number(values.get('timeout')) });
    form.reset();
    setState('preferences', p);
    notice('应用锁设置已保存');
  } });
}

function toggleRow(title, text, target, action = '打开系统设置') {
  return el('div', { class: 'section-head' },
    el('div', { class: 'stack tight' }, el('h3', null, title), muted(text)),
    button(action, () => call('settings.open', { target }), 'ghost'));
}

function themeChoices(value) {
  const options = [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']];
  const current = input('theme', value, { type: 'hidden' });
  const choices = options.map(([theme, name]) => button(name, () => {
    current.value = theme;
    choices.forEach((choice) => choice.setAttribute('aria-pressed', String(choice.dataset.themeChoice === theme)));
  }, 'sm', { 'data-theme-choice': theme, 'aria-pressed': String(theme === value) }));
  return el('fieldset', { class: 'theme-field' }, el('legend', null, '界面主题'), current,
    el('div', { class: 'theme-choices' }, choices));
}

export function settingsPage(root) {
  const p = state().preferences;
  if (!p.theme) { root.replaceChildren(muted('正在读取本机设置')); return; }
  const font = input('font', p.font, { type: 'number', min: 10, max: 28, required: true });
  const canSimplify = supports('liteMode');
  const lite = checkbox('精简界面', 'lite');
  lite.classList.add('lite-toggle');
  if (canSimplify) bindLite(lite.querySelector('input'), (value) => call('ui.lite', value), notice);
  const appearance = el('form', { class: 'form' }, themeChoices(p.theme),
    canSimplify && el('div', { class: 'stack tight' }, lite, muted('关闭环境光晕、模糊和动画。')),
    label('终端字号', font),
    actions(el('button', { type: 'submit', class: 'btn primary' }, '保存显示设置')));
  appearance.addEventListener('submit', (event) => {
    event.preventDefault();
    void call('settings.save', { theme: new FormData(appearance).get('theme'), font: Number(font.value) })
      .then((p) => { setState('preferences', p); notice('显示设置已保存'); }, notice);
  });
  const sections = [card(el('h2', null, '外观'), appearance),
    supports('sshConfig') && sshSection(),
    state().capabilities.qrPair && card(el('h2', null, '导入桌面配置'), actions(
      button('扫码从电脑导入', () => pairDesktop('pair.scan')),
      button('粘贴配对链接导入', () => pairDesktop('pair.paste')),
      !isIOS() && button('从文件导入', importDesktop, 'ghost'))),
    card(el('div', { class: 'section-head' }, el('div', { class: 'stack tight' }, el('h2', null, '应用锁'),
      muted(p.lockEnabled ? (isIOS() ? '已启用' : '已启用 · 后台 ' + p.timeout + ' 秒后锁定') : '未启用')),
      actions(button('设置应用锁', () => isIOS() ? call('lock.setup') : editLock(p)),
        isIOS() && p.lockEnabled ? button('立即锁定', () => call('lock.now'), 'ghost') : null)),
      isIOS() && state().capabilities.biometrics && muted(p.biometricsAvailable ? '可使用 Face ID 或 Touch ID 解锁。' : '可设置密码解锁。')),
    isIOS() && card(el('h2', null, '连接'), actions(button('断开所有连接', () => call('deck.disconnect'), 'danger'))),
    state().capabilities.bgTunnels && card(el('h2', null, '保持连接'),
      muted('连接期间，Soleil 在通知栏显示会话和隧道数量，可全部断开。'),
      toggleRow('电池优化豁免', p.batteryExempt ? '已豁免' : '未豁免', 'battery'),
      toggleRow('通知权限', p.notifications ? '已允许' : '未允许或通知类别已关闭', 'notifications'),
      toggleRow('后台限制', p.backgroundRestricted === null ? '系统未提供状态' : p.backgroundRestricted ? '已限制' : '未限制', 'app'),
      el('h3', null, 'ColorOS'),
      muted('在系统设置中搜索：自启动 / 耗电 / 后台。检查允许后台行为、允许自启动和睡眠待机优化。也可在最近任务中锁定 Soleil。'),
      actions(button('打开应用详情', () => call('settings.open', { target: 'app' }), 'ghost')))];
  root.replaceChildren(...sections.filter(Boolean));
}
