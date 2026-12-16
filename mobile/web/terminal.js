// @ts-check
import { call, haptic, isIOS, notify, on } from './bridge.js';
import { actions, button, byId, el, emptyState, fromBase64, iconButton, modal, muted, notice, report, select, setState, state, title } from './ui.js';
import { environmentBadge } from './hosts.js';
import { dangerOf, permitInput, previewPaste, withoutEnter } from './terminal-paste.js';

const mount = byId('terminal');
const keys = byId('terminal-keys');
const fit = new window.FitAddon.FitAddon();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
export const terminal = new window.Terminal({ fontSize: 14, scrollback: 1000, cursorBlink: !reducedMotion.matches,
  linkHandler: { activate() {} } });
terminal.loadAddon(fit);
reducedMotion.addEventListener('change', () => { terminal.options.cursorBlink = !reducedMotion.matches; });

let opened = false;
let showing = false;
let selected;
let session;
let subscribed;
let ctrl = false;
let alt = false;
let sendingPaste = false;
let checkingInput = false;
let showCommands;

export function setQuickNotebook(handler) { showCommands = handler; }
const modifiers = new Map();
const toolbar = [
  ['Esc', '\x1b'], ['Tab', '\t'], ['Ctrl'], ['Alt'],
  ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C]'], ['|', '|'], ['~', '~'], ['/', '/'],
];

function updateModifiers() {
  for (const [key, on] of [['Ctrl', ctrl], ['Alt', alt]]) modifiers.get(key).setAttribute('aria-pressed', String(on));
}

function sendInput(value) {
  if (session?.status !== 'open' || !value) return;
  if (value.length === 3 && value.startsWith('\x1b[') && 'ABCD'.includes(value[2]) && (alt || ctrl)) {
    value = '\x1b[1;' + (1 + (alt ? 2 : 0) + (ctrl ? 4 : 0)) + value[2];
  } else {
    if (ctrl && value.length === 1) {
      const code = value.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) value = String.fromCharCode(code - 64);
      else if (value === '?') value = '\x7f';
    }
    if (alt) value = '\x1b' + value;
  }
  ctrl = false;
  alt = false;
  updateModifiers();
  writeTerminal(session.sid, value);
}

function writeTerminal(sid, value) {
  for (let offset = 0; offset < value.length;) {
    let end = Math.min(value.length, offset + 8192);
    const last = value.charCodeAt(end - 1);
    if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
    notify('term.write', { sid, data: value.slice(offset, end) });
    offset = end;
  }
}

export function activeTerminal() {
  const target = state().status.terms.find((entry) => entry.sid === selected);
  if (target?.status !== 'open') return null;
  return { ...target, host: state().hosts.find(({ id }) => id === target.hostId) };
}

export async function sendNotebookCommand(target, text) {
  const current = activeTerminal();
  if (current?.sid !== target.sid) throw new Error('当前终端已切换或断开');
  if (atPasswordPrompt()) throw new Error('请离开密码提示后再发送指令');
  if (!await permitInput(text, current.host)) return false;
  if (activeTerminal()?.sid !== target.sid || atPasswordPrompt()) throw new Error('终端状态已变化');
  writeTerminal(target.sid, text.replace(/\r\n?|\n/g, '\r').replace(/\r+$/, '') + '\r');
  return true;
}

function promptLine() {
  const buffer = terminal.buffer.active;
  const row = buffer.baseY + buffer.cursorY;
  const line = buffer.getLine(row);
  const previous = line?.isWrapped ? buffer.getLine(row - 1)?.translateToString(true) || '' : '';
  return previous + (line?.translateToString(false, 0, buffer.cursorX) || '');
}

export function atPasswordPrompt() {
  return /(password|passphrase|passcode|密码|口令|verification code|otp)[^\n]*[:：?？]\s*$/i.test(promptLine());
}

async function checkEnter(current) {
  if (checkingInput) return;
  checkingInput = true;
  try {
    if (await permitInput(promptLine(), current.host) && activeTerminal()?.sid === current.sid) sendInput('\r');
  } finally { checkingInput = false; }
}

async function pasteTo(sid, value) {
  const current = activeTerminal();
  if (!showing || current?.sid !== sid || !value || checkingInput) return;
  if (value.length > 64 * 1024) throw new Error('粘贴内容超过 64 Ki 字符');
  checkingInput = true;
  try {
    const password = atPasswordPrompt();
    const choice = password ? 'password' : await previewPaste(value, terminal.modes.bracketedPasteMode);
    if (!choice || !showing || activeTerminal()?.sid !== sid) return;
    if (!password && !await permitInput(value, activeTerminal()?.host)) return;
    if (!showing || activeTerminal()?.sid !== sid || atPasswordPrompt() !== password) return;
    ctrl = alt = false;
    updateModifiers();
    const text = password ? value.replace(/[\r\n]+$/, '') :
      choice === 'no-enter' ? withoutEnter(value, terminal.modes.bracketedPasteMode) : value;
    if (password && /[\x00-\x1f\x7f-\x9f]/.test(text)) throw new Error('密码包含控制字符');
    sendingPaste = true;
    try { if (text) terminal.paste(text); } finally { sendingPaste = false; }
  } finally { checkingInput = false; }
}

mount.addEventListener('paste', (event) => {
  event.preventDefault();
  event.stopImmediatePropagation();
  const text = event.clipboardData?.getData('text/plain');
  void pasteTo(session?.sid, text).catch(report);
}, true);

const quick = iconButton('book', '快捷指令', () => {
  const target = activeTerminal();
  if (!target) throw new Error('请先连接终端');
  haptic();
  terminal.blur();
  return showCommands?.(target);
}, 'quick-book keycap', { 'aria-haspopup': 'dialog' });
quick.addEventListener('mousedown', (event) => event.preventDefault());
const keyScroll = el('div', { class: 'strip key-scroll' });
keys.append(quick, keyScroll);

for (const [label, code] of toolbar) {
  const key = button(label, () => {
    haptic();
    if (label === 'Ctrl') ctrl = !ctrl;
    else if (label === 'Alt') alt = !alt;
    else sendInput(code);
    updateModifiers();
    if (document.documentElement.hasAttribute('data-keyboard')) terminal.focus();
  }, 'keycap');
  key.addEventListener('mousedown', (event) => event.preventDefault());
  if (!code) modifiers.set(label, key);
  keyScroll.append(key);
}
updateModifiers();
terminal.onData((data) => {
  if (!sendingPaste && data.length > 1) {
    const bracketed = data.startsWith('\x1b[200~') && data.endsWith('\x1b[201~');
    const bulkText = !data.startsWith('\x1b') && (/\r|\n/.test(data) ||
      (activeTerminal()?.host?.env === 'prod' && !/[\x00-\x1f]/.test(data) && dangerOf(data)));
    if (bracketed || bulkText) {
      void pasteTo(session?.sid, bracketed ? data.slice(6, -6) : data).catch(report);
      return;
    }
  }
  const current = activeTerminal();
  if (!sendingPaste && data === '\r' && !ctrl && !alt && !atPasswordPrompt() && current?.host?.env === 'prod') {
    void checkEnter(current).catch(report);
  } else if (!checkingInput || sendingPaste) sendInput(data);
});
terminal.onResize(({ cols, rows }) => {
  if (showing && session?.status === 'open') notify('term.resize', { sid: session.sid, cols, rows });
});
new ResizeObserver(() => { if (opened && showing && !mount.hidden) fit.fit(); }).observe(mount);
on('deck.keyboard', ({ visible }) => {
  document.documentElement.toggleAttribute('data-keyboard', visible);
  if (visible && opened && showing) terminal.scrollToBottom();
});
if (isIOS()) window.visualViewport?.addEventListener('resize', () => {
  const viewport = window.visualViewport;
  const root = document.documentElement;
  const inset = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
  root.style.setProperty('--keyboard-inset', inset + 'px');
  root.style.setProperty('--visible-height', viewport.height + 'px');
  root.toggleAttribute('data-keyboard', inset > 100);
  if (opened && showing) terminal.scrollToBottom();
});
on('deck.hidden', () => {
  if (isIOS()) { attach(null); terminal.reset(); }
});
on('term.output', ({ sid, seq, data }) => {
  const ack = () => notify('term.ack', { seq });
  if (!opened || !showing || sid !== subscribed) { ack(); return; }
  terminal.write(fromBase64(data), ack);
});

export function terminalAppearance() {
  const css = getComputedStyle(document.documentElement);
  const colors = { background: '--bg-term', foreground: '--term-fg', cursor: '--term-fg', selectionBackground: '--selection' };
  for (const color of ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']) {
    colors[color] = '--term-' + color;
    colors['bright' + color[0].toUpperCase() + color.slice(1)] = '--term-bright-' + color;
  }
  terminal.options.theme = Object.fromEntries(Object.entries(colors).map(([color, variable]) =>
    [color, css.getPropertyValue(variable).trim()]));
  terminal.options.fontSize = state().preferences.font || 14;
  if (opened && showing && !mount.hidden) fit.fit();
}

function clipboard() {
  const current = session?.sid;
  const text = terminal.getSelection();
  const dialog = modal('终端剪贴板', [
    text ? muted('已选择 ' + text.length + ' 个字符') : muted('长按终端行可选择文本。'),
    actions(button('复制', async () => {
      await call('clipboard.copy', { text });
      terminal.clearSelection();
      dialog.close();
      notice('已复制到剪贴板');
    }, '', { disabled: !text }), button('粘贴', async () => {
      const value = await call('clipboard.paste');
      dialog.close();
      await pasteTo(current, value);
    }, '', { disabled: session?.status !== 'open' })),
  ], { close: '取消' });
}

let hold;
let point;
let pinch;
const distance = (touches) => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
function cancelHold() { clearTimeout(hold); point = null; }

mount.addEventListener('touchstart', (event) => {
  if (event.touches.length === 2) {
    cancelHold();
    pinch = { distance: distance(event.touches), font: terminal.options.fontSize };
    return;
  }
  if (event.touches.length !== 1) return;
  const { clientX, clientY } = event.touches[0];
  point = { clientX, clientY };
  hold = setTimeout(() => {
    const bounds = mount.querySelector('.xterm-screen')?.getBoundingClientRect();
    if (!bounds?.height || terminal.hasSelection()) { clipboard(); return; }
    const index = Math.max(0, Math.min(terminal.rows - 1, Math.floor((clientY - bounds.top) * terminal.rows / bounds.height)));
    const row = terminal.buffer.active.viewportY + index;
    const content = terminal.buffer.active.getLine(row)?.translateToString(true) || '';
    if (content) terminal.selectLines(row, row);
    clipboard();
  }, 520);
}, { passive: true });

mount.addEventListener('touchmove', (event) => {
  if (pinch && event.touches.length === 2) {
    event.preventDefault();
    const font = Math.min(28, Math.max(10, Math.round(pinch.font * distance(event.touches) / Math.max(1, pinch.distance))));
    if (font !== terminal.options.fontSize) {
      terminal.options.fontSize = font;
      fit.fit();
    }
  } else if (point && Math.hypot(point.clientX - event.touches[0].clientX, point.clientY - event.touches[0].clientY) > 9) cancelHold();
}, { passive: false });
mount.addEventListener('contextmenu', (event) => event.preventDefault());
function endTouch() {
  cancelHold();
  if (!pinch) return;
  pinch = null;
  const { theme } = state().preferences;
  if (theme) void call('settings.save', { theme, font: terminal.options.fontSize }).then((p) => setState('preferences', p), report);
}
mount.addEventListener('touchend', endTouch);
mount.addEventListener('touchcancel', endTouch);

const names = { open: '已连接', closed: '已断开', connecting: '正在连接', reconnecting: '正在自动重连' };
let listVersion;
function refreshTabs(terms) {
  const version = JSON.stringify(terms.map((t) => [t.sid, t.status, t.title, t.sid === selected]));
  if (version === listVersion) return;
  listVersion = version;
  const tabs = byId('sessions');
  tabs.replaceChildren(...terms.map((t) => {
    const current = t.sid === selected;
    const host = state().hosts.find(({ id }) => id === t.hostId);
    return el('div', { class: 'session-pill', 'data-selected': current },
      button([el('span', { class: 'dot ' + t.status, 'aria-hidden': 'true' }),
        el('span', { class: 'session-name' + (host?.name ? '' : ' privacy-sensitive') }, t.title)], () => { selected = t.sid; renderTerminal(); }, 'sm',
      { 'aria-pressed': String(current), 'aria-label': t.title + ' · ' + (names[t.status] || '已断开'), 'data-session': t.sid }),
      iconButton('x', '关闭 ' + t.title, () => call('term.close', { sid: t.sid }), 'ghost'));
  }));
  const active = tabs.querySelector('[aria-pressed="true"]');
  if (active) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function attach(next) {
  const target = next?.status === 'open' ? next.sid : undefined;
  if (target === subscribed) return;
  if (subscribed) notify('term.detach');
  subscribed = target;
  if (!target) return;
  // Drain writes queued for the previous terminal before resetting its display.
  terminal.write('', () => {
    if (!showing || subscribed !== target) return;
    terminal.reset();
    fit.fit();
    notify('term.attach', { sid: target });
    notify('term.resize', { sid: target, cols: terminal.cols, rows: terminal.rows });
  });
}

export function renderTerminal() {
  if (!showing) return;
  const terms = state().status.terms;
  session = terms.find((t) => t.sid === selected) || terms.at(-1);
  selected = session?.sid;
  refreshTabs(terms);
  const empty = byId('terminal-empty');
  const head = byId('terminal-head');
  const host = state().hosts.find(({ id }) => id === session?.hostId);
  byId('terminal-page').toggleAttribute('data-prod', host?.env === 'prod');
  empty.hidden = !!session;
  head.hidden = !session;
  mount.hidden = !session;
  keys.hidden = !session;
  if (!session) {
    empty.replaceChildren(emptyState('terminal', '尚无终端会话', '打开一个主机，或从顶栏新建终端。'));
    attach(null);
    return;
  }
  if (!opened) { terminal.open(byId('terminal-content')); terminalAppearance(); opened = true; }
  head.dataset.status = session.status;
  const status = session.lost && session.status === 'closed' ? '上次会话已断开' : names[session.status];
  const controls = actions(session.status === 'open' ? iconButton('copy', '剪贴板', clipboard) :
    iconButton('refresh', '重连', () => call('term.reconnect', { sid: session.sid }), 'primary',
      { disabled: session.status === 'connecting' }));
  head.replaceChildren(el('div', null, host ? environmentBadge(host) : null,
    el('span', { class: 'muted', id: 'terminal-state', title: session.error || status },
      status + (session.tmux ? ' · tmux ' + session.tmux : ''))), controls);
  attach(session);
}

export function showTerminal() {
  showing = true;
  renderTerminal();
}

export function hideTerminal() {
  showing = false;
  attach(null);
  terminal.blur();
}

export function reattachTerminal() {
  if (showing && session?.status === 'open') {
    subscribed = null;
    attach(session);
  }
}

export async function openForHost(hostId) {
  const result = await call('term.open', { hostId, cols: terminal.cols, rows: terminal.rows });
  selected = result.sid;
  const latest = state().status;
  if (!latest.terms.some((term) => term.sid === result.sid)) setState('status', { ...latest, terms: [...latest.terms, result] });
  return result;
}

export function chooseHost(open) {
  const hosts = state().hosts;
  if (!hosts.length) { notice('请先添加主机'); return; }
  const choice = select('hostId', hosts.map((host) => [host.id, title(host)]));
  modal('新建终端', choice, { accept: '连接', submit: (data) => open(data.get('hostId')) });
}
