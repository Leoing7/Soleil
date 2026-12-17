// @ts-check
import { featuresOf } from '../store.js';
import { btn, field, h, input, seg, setAttr, setText, toggleClass } from '../ui.js';

export const UPDATE_PAC = '请更新远程机器上的 Soleil 以使用 PAC 分流。';
export const supportsPac = (target) => target === 'local' || featuresOf(target)?.includes('pac.rules') === true;
const hasSplitRules = (tunnel) => tunnel.type === 'dynamic' && ['include', 'exclude'].includes(tunnel.pacMode);
export const pacWarning = (tunnel, target) => hasSplitRules(tunnel) && !supportsPac(target) ? UPDATE_PAC : '';
export function pacBadge(tunnel, target) {
  if (!hasSplitRules(tunnel) || !supportsPac(target)) return '';
  const action = tunnel.pacMode === 'include' ? '仅匹配走代理' : '仅匹配直连';
  return 'PAC · ' + action + ' · ' + (tunnel.pacRules?.length || 0) + ' 条';
}

const options = [
  { value: 'global', label: '全局代理' },
  { value: 'include', label: '仅匹配规则走代理' },
  { value: 'exclude', label: '仅匹配规则直连' },
];
const privateNetworks = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
let panelId = 0;

export function mountTunnelPac(tunnel, target) {
  if (!supportsPac(target)) {
    const el = h('div.tunnel-pac.hidden', field('PAC 分流', h('div.hint', UPDATE_PAC)));
    return {
      el, show: (visible) => toggleClass(el, 'hidden', !visible),
      draft: () => ({}), dispose: () => {},
    };
  }
  const id = 'tunnel-pac-' + ++panelId;
  const savedRules = Array.isArray(tunnel.pacRules) ? tunnel.pacRules : [];
  let mode = options.some(({ value }) => value === tunnel.pacMode) ? tunnel.pacMode : 'global';
  let visible = false;
  let revision = 0;
  let timer = 0;
  const controls = seg(options, mode, (value) => {
    mode = value;
    paint();
  });
  setAttr(controls, 'role', 'group');
  setAttr(controls, 'aria-label', 'PAC 分流模式');

  const rules = /** @type {HTMLTextAreaElement} */ (h('textarea.input.mono.tunnel-pac-rules', {
    rows: 4, maxlength: 55000, spellcheck: 'false',
    'aria-label': 'PAC 规则（每行一条）', 'aria-describedby': id + '-error',
    placeholder: '*.lab.internal\n10.0.0.0/8', value: savedRules.join('\n'),
  }));
  const test = /** @type {HTMLInputElement} */ (input({
    mono: true, maxlength: 4096, 'aria-label': '规则测试', 'aria-describedby': id + '-result',
    placeholder: '如：https://git.lab.internal',
  }));
  const ruleMessage = h('div.tunnel-pac-error', { id: id + '-error', 'aria-live': 'polite' });
  const testMessage = h('div.tunnel-pac-result', { id: id + '-result', role: 'status' });
  const preset = btn('私网网段 10/172/192', { sm: true, onClick: () => {
    const existing = readRules();
    const seen = new Set(existing.map((line) => line.trim()));
    rules.value = [...existing, ...privateNetworks.filter((line) => !seen.has(line))].join('\n');
    rules.focus();
    schedule();
  } });
  const details = h('div.form',
    field('规则（每行一条）', rules), h('div.row.tunnel-pac-tools', preset, ruleMessage),
    field('规则测试', test), testMessage);
  const el = h('div.form.tunnel-pac.hidden', field('PAC 分流', controls), details);

  function readRules() {
    const text = rules.value.trimEnd();
    return text ? text.split(/\r\n?|\n/) : [];
  }

  function draft() {
    return supportsPac(target) ? { pacMode: mode, pacRules: mode === 'global' ? savedRules : readRules() } : {};
  }

  function cancel() {
    window.clearTimeout(timer);
    return ++revision;
  }

  async function preview(stamp) {
    try {
      const { ruleError, inputError, result } = await window.deck.core('pac.evaluate', { input: test.value.trim(), ...draft() });
      if (stamp !== revision) return;
      setText(ruleMessage, ruleError);
      setAttr(rules, 'aria-invalid', ruleError ? 'true' : null);
      setAttr(test, 'aria-invalid', inputError ? 'true' : null);
      toggleClass(testMessage, 'tunnel-pac-error', !!inputError);
      if (result) {
        const decision = result.decision === 'PROXY' ? '走代理' : '直连';
        setText(testMessage, '→ ' + decision + (result.matchedRule ? '（命中 ' + result.matchedRule + '）' : ''));
        setAttr(testMessage, 'title', result.reason);
      } else {
        setText(testMessage, inputError);
      }
    } catch {
      if (stamp !== revision) return;
      setText(ruleMessage, '暂时无法验证 PAC 规则');
    }
  }

  function schedule(immediate = false) {
    const stamp = cancel();
    setText(ruleMessage, '');
    setText(testMessage, '');
    setAttr(testMessage, 'title', null);
    setAttr(rules, 'aria-invalid', null);
    setAttr(test, 'aria-invalid', null);
    if (!visible || mode === 'global') return;
    if (immediate) void preview(stamp);
    else timer = window.setTimeout(() => { void preview(stamp); }, 180);
  }

  function paint() {
    toggleClass(el, 'hidden', !visible);
    toggleClass(details, 'hidden', mode === 'global');
    schedule();
  }

  function onTestEnter(event) {
    if (event.target !== test || event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    schedule(true);
  }

  test.addEventListener('input', () => schedule());
  rules.addEventListener('input', () => schedule());
  // The dialog handles Enter in capture phase. Keep Enter in the tester from saving the tunnel.
  document.addEventListener('keydown', onTestEnter, true);
  return {
    el, draft,
    show(next) {
      if (visible !== next) { visible = next; paint(); }
    },
    dispose() { cancel(); document.removeEventListener('keydown', onTestEnter, true); },
  };
}
