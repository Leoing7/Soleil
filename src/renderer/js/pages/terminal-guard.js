// @ts-check
import { btn, confirmBox, h, setAttr, setText, toggleClass } from '../ui.js';

export const HOST_ENVIRONMENTS = [
  { value: 'prod', label: '生产' },
  { value: 'staging', label: '测试' },
  { value: 'dev', label: '实验' },
];

/** @param {HTMLElement} el @param {string | undefined} env */
export function updateEnvironmentBadge(el, env) {
  const choice = HOST_ENVIRONMENTS.find(({ value }) => value === env);
  toggleClass(el, 'hidden', !choice);
  setAttr(el, 'data-env', choice?.value);
  setText(el, choice?.label);
}

/** @param {HTMLElement} el @param {string | undefined} env */
export function updatePaneEnvironment(el, env) {
  setAttr(el, 'data-env', env === 'prod' ? env : null);
}

// Keep the terminal's rendered prompt check consistent with core/activity.js.
const PW_PROMPT = /(password|passphrase|passcode|密码|口令|verification code|otp)[^\n]*[:：?？]\s*$/i;

/** @param {string} line */
export function isPasswordPrompt(line) {
  return PW_PROMPT.test(line);
}

/** @param {string} text @param {{ pasteConfirm?: boolean, password?: boolean }} [settings] */
export function classifyPaste(text, { pasteConfirm = true, password = false } = {}) {
  if (!text) return 'empty';
  return pasteConfirm && !password && /[\r\n]/.test(text) ? 'preview' : 'direct';
}

/** @param {string} text */
export function stripTrailingLineBreaks(text) {
  let end = text.length;
  while (end && (text[end - 1] === '\r' || text[end - 1] === '\n')) end--;
  return text.slice(0, end);
}

/** @typedef {{ raw: string, value: string }} Word */
/** @typedef {{ risk: string, match: string }} Danger */

// Read command boundaries without treating quoted text or shell comments as instructions.
const SHELL_TOKEN = /[ \t\f\v]+|#[^\r\n]*|\r\n|[;\r\n&|()]|<<<|<<-?|<|(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\(?:\r\n|[\s\S])|[^\s'"\\;&|()<])+/gy;
const SHELL_SEPARATOR = /^[;\r\n&|()]+$/;
const SHELL_PREFIX = new Set(['{', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do']);
const WRAPPERS = new Set(['sudo', 'doas', 'command', 'env', 'exec', 'nohup', 'time']);
const OPTION_VALUE = new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt',
  '-C', '--close-from', '-R', '--chroot', '-D', '--chdir', '-a', '--argv0', '--unset', '-S']);
const WRAPPER_QUERY = {
  sudo: new Set(['-l', '--list', '-v', '--validate', '-V', '-h', '--help']),
  command: new Set(['-v', '-V']),
  doas: new Set(['-C']),
  env: new Set(['-0', '--null']),
};
const DOCKER_OPTION_VALUE = new Set(['-c', '--context', '-H', '--host', '--config', '-l', '--log-level',
  '--tlscacert', '--tlscert', '--tlskey']);
const SHELLS = new Set(['bash', 'sh', 'dash', 'zsh', 'ksh']);
const SQL_CLIENTS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3']);
const SQL_PATTERN = /(?:drop[ \t\r\n]+(?:database|table)|truncate[ \t\r\n]+table)(?=$|[\s;"'\x60])/iy;
const FORK_BOMB = /([:\w-]+)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*;?\s*\}\s*;\s*\1(?=$|[\s;&|()])/y;
const SAFE_DD_SINK = /^of=\/dev\/(?:null|zero|full|stdin|stdout|stderr|tty|fd\/[012]|pts\/\d+)$/;

/** @param {string} raw */
function unquote(raw) {
  return raw.replace(/'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\(\r\n|[\s\S])/g, (_, single, double, escaped) => {
    const literal = (/** @type {string} */ value) => /^[\r\n]/.test(value) ? '' : value;
    return single ?? double?.replace(/\\([$"\x60\\]|\r\n|[\r\n])/g, (_slash, value) => literal(value)) ?? literal(escaped);
  });
}

/** @param {string} path */
const commandName = (path) => path.split('/').at(-1);

/** @param {Word[]} words @param {number} start @param {Set<string>} optionValue @param {Set<string>} [query] */
function afterOptions(words, start, optionValue, query) {
  let i = start;
  for (; i < words.length; i++) {
    const arg = words[i].value;
    if (arg === '--') return i + 1;
    if (!arg.startsWith('-') || arg === '-') return i;
    if (arg === '--help' || arg === '--version' || query?.has(arg)) return words.length;
    if (optionValue.has(arg)) i++;
  }
  return i;
}

/** @param {Word[]} words */
function firstCommand(words) {
  let i = 0;
  while (i < words.length) {
    const word = words[i].value;
    if (SHELL_PREFIX.has(word) || /^[\w]+=.*/.test(word)) i++;
    else {
      const name = commandName(word);
      if (!WRAPPERS.has(name)) break;
      i = afterOptions(words, i + 1, OPTION_VALUE, WRAPPER_QUERY[name]);
    }
  }
  return i;
}

/** @param {Word} command @param {Word[]} args @returns {Danger | null} */
function dangerousRm(command, args) {
  let options = true;
  let recurse = false;
  let force = false;
  let target = null;
  let noPreserveRoot = null;
  for (const arg of args) {
    const { value, raw } = arg;
    if (options && value === '--') { options = false; continue; }
    if (options && value.startsWith('-')) {
      if (value === '--no-preserve-root') noPreserveRoot = raw;
      if (value === '--recursive' || (/^-[a-z]+$/i.test(value) && /[rR]/.test(value))) recurse = true;
      if (value === '--force' || (/^-[a-z]+$/i.test(value) && /f/.test(value))) force = true;
    } else if (/^\/+$/.test(value) || (raw === value && /^(?:\/+\*|~(?:\/\*?)?)$/.test(value))) {
      target = arg;
    }
  }
  if (noPreserveRoot) return { risk: '关闭根目录删除保护', match: command.raw + ' … ' + noPreserveRoot };
  if (!recurse || !force || !target) return null;
  const flags = args.filter(({ value }) => value === '--force' || value === '--recursive' || /^-[rRf]+$/.test(value)).map(({ raw }) => raw);
  return { risk: target.value.startsWith('~') ? '递归删除主目录' : '递归删除根目录', match: [command.raw, ...flags.slice(0, 4), target.raw].join(' ') };
}

/** @param {Word[]} words @param {number} depth @returns {Danger | null} */
function dangerousStatement(words, depth) {
  const i = firstCommand(words);
  const word = words[i];
  if (!word) return null;
  const cmd = commandName(word.value);
  const args = words.slice(i + 1);
  const values = args.map(({ value }) => value);
  const optionsEnd = values.indexOf('--');
  const options = optionsEnd < 0 ? values : values.slice(0, optionsEnd);
  if (cmd === 'rm') return options.some((arg) => arg === '--help' || arg === '--version') ? null : dangerousRm(word, args);
  if (/^mkfs(?:\.[\w-]+)?$/.test(cmd) && !options.some((arg) => ['--help', '--version', '-V'].includes(arg))) {
    return { risk: '格式化文件系统', match: word.raw };
  }
  if (cmd === 'dd' && !options.some((arg) => arg === '--help' || arg === '--version')) {
    const output = args.find(({ value }) => value.startsWith('of=/dev/') && !SAFE_DD_SINK.test(value));
    if (output) return { risk: '向设备写入原始数据', match: word.raw + ' … ' + output.raw };
  }
  if (['shutdown', 'reboot', 'poweroff'].includes(cmd)
      && !options.some((arg) => ['--help', '--version', '-w', '--wtmp-only'].includes(arg))
      && !(cmd === 'shutdown' && options.some((arg) => ['-c', '-k', '--cancel', '--show'].includes(arg)))) {
    return { risk: '关机或重启主机', match: word.raw };
  }
  if (cmd === 'init' && values[0] === '0') return { risk: '关闭主机', match: word.raw + ' ' + args[0].raw };
  if (cmd === 'docker') {
    const start = afterOptions(args, 0, DOCKER_OPTION_VALUE);
    if (['system', 'volume'].includes(values[start]) && values[start + 1] === 'prune' && !options.includes('--help')) {
      return { risk: '清理 Docker 资源或数据卷', match: [word.raw, args[start].raw, args[start + 1].raw].join(' ') };
    }
  }

  if (depth >= 2) return null;
  if (SHELLS.has(cmd)) {
    const flag = options.findIndex((arg) => /^-[a-z]*c[a-z]*$/i.test(arg));
    if (flag >= 0 && values[flag + 1]) return scanCommands(values[flag + 1], depth + 1);
  }
  if (SQL_CLIENTS.has(cmd)) {
    const flag = options.findIndex((arg) => /^(-[ce]|--command|--execute)(?:=|$)/.test(arg));
    if (flag >= 0) {
      const query = options[flag].includes('=') ? options[flag].slice(options[flag].indexOf('=') + 1) : values[flag + 1];
      if (query) return scanCommands(query, depth + 1, true);
    }
  }
  return null;
}

/** @typedef {{ marker: string, trimTabs: boolean }} HereDocument */

/** @param {string} text @param {number} offset @param {HereDocument[]} documents */
function skipHereDocuments(text, offset, documents) {
  const breaks = /\r\n|[\r\n]/g;
  breaks.lastIndex = offset;
  for (const { marker, trimTabs } of documents) {
    while (offset < text.length) {
      const match = breaks.exec(text);
      let line = text.slice(offset, match?.index ?? text.length);
      if (trimTabs) line = line.replace(/^\t+/, '');
      offset = match ? breaks.lastIndex : text.length;
      if (line === marker) break;
    }
  }
  return offset;
}

/** @param {string} text @param {number} depth @param {boolean} sqlOnly @returns {Danger | null} */
function scanCommands(text, depth, sqlOnly = false) {
  /** @type {Word[]} */
  let words = [];
  /** @type {HereDocument[]} */
  const documents = [];
  /** @type {boolean | null} */
  let trimDelimiter = null;
  let offset = 0;
  while (offset < text.length) {
    SHELL_TOKEN.lastIndex = offset;
    const token = SHELL_TOKEN.exec(text);
    if (!token) break;
    const raw = token[0];
    offset += raw.length;
    if (/^[ \t\f\v#]/.test(raw)) continue;
    if (SHELL_SEPARATOR.test(raw)) {
      const danger = !sqlOnly && dangerousStatement(words, depth);
      if (danger) return danger;
      words = [];
      trimDelimiter = null;
      if (documents.length && /^[\r\n]/.test(raw)) offset = skipHereDocuments(text, offset, documents.splice(0));
      continue;
    }
    if (trimDelimiter !== null) {
      documents.push({ marker: unquote(raw), trimTabs: trimDelimiter });
      trimDelimiter = null;
      continue;
    }
    if (!sqlOnly && (raw === '<<' || raw === '<<-')) { trimDelimiter = raw === '<<-'; continue; }
    if (!words.length) {
      SQL_PATTERN.lastIndex = token.index;
      const sql = SQL_PATTERN.exec(text);
      if (sql) return { risk: /^truncate/i.test(sql[0]) ? '清空数据库表' : '删除数据库或表', match: sql[0] };
      if (!sqlOnly) {
        FORK_BOMB.lastIndex = token.index;
        const fork = FORK_BOMB.exec(text);
        if (fork) return { risk: '大量创建进程，可能使主机失去响应', match: fork[0] };
      }
    }
    const value = unquote(raw);
    if (value) words.push({ raw, value });
  }
  return !sqlOnly && offset === text.length ? dangerousStatement(words, depth) : null;
}

/** @param {string} text @returns {Danger | null} */
export function detectDangerousCommand(text) {
  return scanCommands(text, 0);
}

/** @typedef {{ name?: string, host?: string, env?: string }} GuardHost */
/** @typedef {{ pasteConfirm?: boolean, prodGuard?: boolean }} GuardSettings */

/** @param {string} text @param {GuardHost | null | undefined} host @param {GuardSettings | undefined} [settings] */
export function confirmDangerousCommand(text, host, settings) {
  if (host?.env !== 'prod' || settings?.prodGuard === false) return true;
  const hit = detectDangerousCommand(text);
  if (!hit) return true;
  const match = hit.match.length > 200 ? hit.match.slice(0, 200) + '…' : hit.match;
  return confirmBox({
    title: '生产主机高危指令',
    message: h('div.form',
      h('p', '目标主机：' + (host.name || host.host || '生产主机')),
      h('p', '风险：' + hit.risk),
      h('pre.code.term-danger-match', match)),
    okText: '继续发送',
    danger: true,
  });
}

/** @param {string} text */
function pastePreview(text) {
  const lines = [];
  let count = 0;
  let start = 0;
  const previewLine = (/** @type {number} */ end) => text.slice(start, Math.min(end, start + 240)) + (end - start > 240 ? '…' : '');
  for (const separator of text.matchAll(/\r\n|[\r\n]/g)) {
    if (count < 5) lines.push(previewLine(separator.index));
    count++;
    start = separator.index + separator[0].length;
  }
  const trailing = start === text.length;
  if (!trailing) {
    if (count < 5) lines.push(previewLine(text.length));
    count++;
  }
  return { count, trailing, text: lines.join('\n') };
}

/** @typedef {Pick<import('@xterm/xterm').Terminal, 'buffer' | 'element' | 'focus' | 'paste'>} GuardTerminal */

/** @param {GuardTerminal} term */
function atPasswordPrompt(term) {
  const buffer = term.buffer.active;
  const row = buffer.baseY + buffer.cursorY;
  const line = buffer.getLine(row);
  let prompt = line?.translateToString(false, 0, buffer.cursorX) || '';
  if (line?.isWrapped) prompt = (buffer.getLine(row - 1)?.translateToString(false) || '') + prompt;
  return isPasswordPrompt(prompt);
}

/** @typedef {{ el: HTMLElement, term: GuardTerminal, sid: string | null, status: string }} GuardPane */
/** @typedef {{ host: () => GuardHost | null | undefined, settings: () => GuardSettings | undefined, isActive: () => boolean, onError: (error: unknown) => void, onEmpty?: (isCurrent: () => boolean) => Promise<boolean> }} GuardHooks */
/** @typedef {{ sid: string, text: string, preview: HTMLElement | null, resolve: (sent: boolean) => void }} PasteRequest */

/** @param {GuardPane} pane @param {GuardHooks} hooks */
export function createTerminalGuard(pane, hooks) {
  const { el, term } = pane;
  const originalPaste = term.paste;
  /** @type {PasteRequest | null} */
  let pending = null;
  let passwordPaste = false;
  let confirming = false;
  let disposed = false;
  const available = () => !disposed && !!pane.sid && pane.status === 'open' && el.isConnected && hooks.isActive();
  const current = (/** @type {PasteRequest} */ request) => pending === request && pane.sid === request.sid && available();

  /** @param {PasteRequest} request @param {boolean} restoreFocus */
  function removePreview(request, restoreFocus) {
    const previewFocused = request.preview?.contains(el.ownerDocument.activeElement);
    request.preview?.remove();
    request.preview = null;
    if (restoreFocus && previewFocused && current(request)) term.focus();
  }

  /** @param {PasteRequest} request @param {boolean} [sent] @param {boolean} [restoreFocus] */
  function settle(request, sent = false, restoreFocus = false) {
    if (pending !== request) return;
    removePreview(request, restoreFocus);
    pending = null;
    request.text = '';
    request.resolve(sent);
  }

  /** @param {PasteRequest} request @param {boolean} password */
  async function send(request, password) {
    if (!current(request) || !request.text || atPasswordPrompt(term) !== password) return settle(request);
    const decision = password || confirmDangerousCommand(request.text, hooks.host(), hooks.settings());
    if (decision !== true) {
      confirming = true;
      try { if (!(await decision)) return settle(request); } finally { confirming = false; }
    }
    if (!current(request) || atPasswordPrompt(term) !== password) return settle(request);
    passwordPaste = password;
    try { originalPaste.call(term, request.text); } finally { passwordPaste = false; }
    settle(request, true);
  }

  /** @param {PasteRequest} request @param {unknown} error */
  function failed(request, error) {
    if (current(request)) hooks.onError(error);
    settle(request);
  }

  /** @param {PasteRequest} request */
  function ask(request) {
    const preview = pastePreview(request.text);
    const apply = (/** @type {boolean} */ trim) => {
      if (!current(request) || !request.preview) return;
      removePreview(request, true);
      if (trim) request.text = stripTrailingLineBreaks(request.text);
      send(request, false).catch((error) => failed(request, error));
    };
    const primary = btn('粘贴（去掉末尾回车）', { kind: 'primary', sm: true, onClick: () => apply(true) });
    request.preview = h('div.term-paste-preview', { role: 'group', 'aria-label': '多行粘贴确认' },
      h('b', preview.count + ' 行待粘贴' + (preview.count === 1 && preview.trailing ? '（末尾含回车，直接粘贴会立即执行）' : '')),
      h('pre.mono', preview.text),
      h('div.term-paste-actions', primary,
        btn('原样粘贴', { sm: true, onClick: () => apply(false) }),
        btn('取消', { sm: true, onClick: () => settle(request, false, true) })));
    el.append(request.preview);
    primary.focus({ preventScroll: true });
  }

  /** @param {string | (() => string | Promise<string>)} source */
  function start(source, allowImage = false) {
    sync();
    if (pending || confirming || !available()) return Promise.resolve(false);
    return new Promise((resolve) => {
      const request = { sid: pane.sid, resolve, text: '', preview: null };
      pending = request;
      const read = async () => {
        request.text = typeof source === 'function' ? await source() : source;
        if (!current(request)) { request.text = ''; return settle(request); }
        const password = atPasswordPrompt(term);
        const action = classifyPaste(request.text, { ...hooks.settings(), password });
        if (action === 'preview') ask(request);
        else if (action === 'direct') return send(request, password);
        else {
          const uploaded = allowImage && !password && hooks.onEmpty
            ? await hooks.onEmpty(() => current(request) && !atPasswordPrompt(term))
            : false;
          settle(request, uploaded);
        }
      };
      read().catch((error) => failed(request, error));
    });
  }

  /** @param {string} text */
  function interceptedPaste(text) { start(text); }

  /** @param {ClipboardEvent} event */
  function onPaste(event) {
    if (!(event.target instanceof Node) || !term.element?.contains(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    start(event.clipboardData?.getData('text/plain') || '', true);
  }

  /** @param {KeyboardEvent} event */
  function onKey(event) {
    if (event.isComposing || event.key !== 'Escape' || !pending?.preview) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    settle(pending, false, true);
  }

  function cancel() { if (pending) settle(pending); }
  function sync() { if (pending && !current(pending)) cancel(); }
  term.paste = interceptedPaste;
  el.addEventListener('paste', onPaste, true);
  el.addEventListener('keydown', onKey, true);
  return {
    /** @param {string} text */
    paste: (text) => start(text),
    /** @param {() => string | Promise<string>} read */
    fromClipboard: (read) => start(read, true),
    pastingPassword: () => passwordPaste,
    cancel,
    sync,
    dispose() {
      cancel();
      disposed = true;
      el.removeEventListener('paste', onPaste, true);
      el.removeEventListener('keydown', onKey, true);
      if (term.paste === interceptedPaste) term.paste = originalPaste;
    },
  };
}
