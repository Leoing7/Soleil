// SSH Deck desktop v0.7.0 terminal-guard.js, bd77d94. MIT.
// This copy contains only the command detector and its parser.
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
function detectDangerousCommand(text) {
  return scanCommands(text, 0);
}
