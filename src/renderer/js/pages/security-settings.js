import { shakeElement } from '../motion.js';
import { h, btn, modal, input, field, checkbox, toast, errToast, toggleClass } from '../ui.js';

const deck = window.deck;

export function securitySection(settings, row) {
  const status = h('div.card.set-card.set-section', { id: 'set-security' });
  const draw = (state) => status.replaceChildren(h('div.set-title', '安全'),
    row('应用锁', state?.enabled ? '已启用 · 空闲 ' + state.idleMinutes + ' 分钟后锁定' : '已关闭',
      h('div.row',
        btn(state?.enabled ? '修改…' : '启用…', { onClick: () => configure(draw).catch(errToast) }),
        state?.enabled ? btn('立即锁定', { onClick: () => deck.invoke('security:lock').catch(errToast) }) : null)),
    h('p.muted', '应用锁保护 Soleil 界面。磁盘上的配置文件仍可直接读取。'));
  draw(settings);
  return status;
}

async function configure(onSaved) {
  const settings = await deck.invoke('security:status');
  const enabled = checkbox('启用应用锁', true);
  const lockOnSystem = checkbox('系统锁屏时一并锁定', settings.lockOnSystem);
  const touchId = checkbox('允许 Touch ID 解锁', settings.touchId);
  const idle = input({ type: 'number', min: 1, max: 240, value: settings.idleMinutes, inputmode: 'numeric' });
  const current = input({ type: 'password', autocomplete: 'off' });
  const password = input({ type: 'password', autocomplete: 'new-password' });
  const repeat = input({ type: 'password', autocomplete: 'new-password' });
  const prefs = h('div.form', field('空闲时间（分钟）', idle, '1–240 分钟'), lockOnSystem,
    settings.touchAvailable ? touchId : null, field(settings.enabled ? '新密码（选填）' : '解锁密码', password),
    field('再次输入解锁密码', repeat));
  enabled.input.addEventListener('change', () => toggleClass(prefs, 'hidden', !enabled.input.checked));
  const invalid = (el, message) => {
    el.focus();
    shakeElement(el);
    toast(message, 'error');
    return false;
  };
  modal({
    title: settings.enabled ? '修改应用锁' : '启用应用锁',
    body: h('div.form.security-form', enabled, settings.enabled ? field('当前密码', current) : null, prefs),
    actions: [
      { label: '取消' },
      { label: '保存', kind: 'primary', onClick: async () => {
        if (settings.enabled && !current.value) return invalid(current, '请输入当前密码');
        if (enabled.input.checked) {
          if (!settings.enabled && !password.value) return invalid(password, '请输入解锁密码');
          if (password.value !== repeat.value) return invalid(repeat, '两次输入的密码不一致');
        }
        const next = await deck.invoke('security:save', {
          enabled: enabled.input.checked,
          idleMinutes: enabled.input.checked ? Number(idle.value) : settings.idleMinutes,
          lockOnSystem: lockOnSystem.input.checked,
          touchId: touchId.input.checked,
          current: current.value, password: enabled.input.checked ? password.value : '', repeat: enabled.input.checked ? repeat.value : '',
        });
        onSaved(next);
        toast(next.enabled ? '已保存应用锁设置' : '已关闭应用锁', 'ok');
      } },
    ],
  });
}
