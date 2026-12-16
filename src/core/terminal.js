'use strict';
// Interactive shell sessions. They live in the core, so closing the window (or switching to
// light mode) keeps them running; the last 256 KB of output is kept for re-attaching.
//
// A session can also: run the host's login commands one after another once the shell is ready,
// hand out its output from a cursor (MCP terminal tools), record the commands typed into it in the
// operation log, and remember which agent last drove it.
const { StringDecoder } = require('string_decoder');
const log = require('./log');
const { LineCapture, lastLine, plainText, PW_PROMPT, ANSI } = require('./activity');
const { shq, shScript } = require('./rexec');
const { detect } = require('./shellfs');
const { FIND, ID_RE, NO_WINDOWS } = require('./docker');

const SCROLLBACK_BYTES = 256 * 1024;
const FLUSH_MS = 8;
const STARTUP_MAX = 20;
let seq = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- tmux ----
// A host with "keep terminals in tmux" opens `tmux new -A -s <name>` instead of a plain shell, so a
// dropped connection (or closing the tab) leaves the session running on the server; reopening
// attaches to it again.
const TMUX_NAME = /^[A-Za-z0-9_-]{1,40}$/;
const tmuxName = (h, want) => {
  if (want === false) return null;
  if (typeof want === 'string' && TMUX_NAME.test(want)) return want;
  if (!h || !h.tmux) return null;
  return TMUX_NAME.test(h.tmuxName || '') ? h.tmuxName : 'sshdeck';
};
// OSC 7 (the shell reports its directory): ESC ] 7 ; file://host/path BEL|ST
const OSC7 = /\x1b\]7;file:\/\/[^/\x07\x1b]*(\/[^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const SHELLS = 'bash|zsh|sh|dash|fish|ksh|mksh|tcsh|csh|ash|busybox|-bash|-zsh|-sh|-fish';

// ---- switching user (sudo / su / doas) ----
// With the host's "type switch-user passwords" option on, a line that runs sudo, su or doas arms
// the session; the next password prompt from one of them (within SWITCH_MS) gets the saved
// password typed once. Any other password prompt disarms it, so a program started by sudo that
// asks for its own password (mysql -p, ...) never gets it.
const SWITCH_MS = 20000;
const SWITCH_WORD = /(?:^|[\s;&|(`]|\$\()(sudo|sudoedit|doas|su)(?=\s|$)/g;
const SU_ARG = new Set(['-c', '--command', '-s', '--shell', '-g', '--group', '-G', '--supp-group', '-w', '--whitelist-environment', '--session-command']);
const USER = /^[A-Za-z0-9_][A-Za-z0-9_.@$-]{0,63}$/;
// the bare prompt of su (and of sudo on macOS), in a few languages
const PLAIN_PROMPT = /^(password|passwort|mot de passe|contraseña|senha|密码|密碼|口令|パスワード)\s*[:：]\s*$/i;
// what sudo may print before its first prompt
const LECTURE = /lecture|administrator|boils down|privacy of others|think before you type|great power|^\s*#\d\)/i;

// ---- a shell inside a container ----
// `docker exec -it <name>` with bash when the image has it, else sh; through sudo in root mode.
// The script travels in the arguments, so the command's stdin stays the terminal.
const SUDO_PROMPT = '[sudo] password for %u: ';
function containerCmd(name, sudo) {
  const script = `${FIND}[ -n "$D" ] || { echo "服务器上没有找到 Docker 或 Podman"; exit 1; }
exec ${sudo ? `sudo -k -p ${shq(SUDO_PROMPT)} ` : ''}"$D" exec -it ${name} sh -c 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'`;
  return `sh -c 'exec sh -c "$(printf %s "$1" | base64 -d)"' sh ${Buffer.from(script).toString('base64')}`;
}
const containerOpt = (c) => (c && typeof c === 'object' && ID_RE.test(String(c.name || '')) ? { name: String(c.name), sudo: !!c.sudo } : null);

// The user `su` switches to, from what follows it on the line: 'root' when none is given, null
// when it cannot be told (a variable, say).
function suTarget(rest) {
  const toks = rest.match(/'[^']*'|"(?:\\.|[^"\\])*"|[;&|]+|[^\s;&|]+/g) || [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (/^[;&|]/.test(t)) break;
    if (SU_ARG.has(t)) { i++; continue; }
    if (t.startsWith('-')) continue;
    const u = t.replace(/^(['"])(.*)\1$/, '$2');
    return USER.test(u) ? u : null;
  }
  return 'root';
}

// { first: 'sudo' | 'su', su: <user> | null | undefined } for a line that switches user, else null
function switchOf(text) {
  const s = String(text || '');
  let first = null;
  let su;
  for (const m of s.matchAll(SWITCH_WORD)) {
    if (!first) first = m[1] === 'su' ? 'su' : 'sudo';
    if (m[1] === 'su' && su === undefined) su = suTarget(s.slice(m.index + m[0].length));
  }
  return first ? { first, su } : null;
}

// Whose password a prompt asks for, or null when it is not a sudo / su / doas prompt (or names
// nobody we know). login: the SSH login user; known: users with a saved password.
function promptUser(line, sw, login, known) {
  const p = String(line || '').trim();
  const named = (s) => [login, ...known].filter(Boolean).find((u) => new RegExp(`(^|[^\\w.@$-])${u.replace(/[.$]/g, '\\$&')}([^\\w.@$-]|$)`).test(s)) || null;
  if (/^\[sudo\]/i.test(p) || /^doas \(/i.test(p)) return named(p.replace(/^\[sudo\]|^doas/i, ''));
  if (!PLAIN_PROMPT.test(p)) return null;
  return sw.first === 'su' ? sw.su || null : login || null;
}

class TermSession {
  constructor(engine, { hostId, cols, rows, origin, agent, owner, container }) {
    this.engine = engine;
    this.id = `t${Date.now().toString(36)}${(++seq).toString(36)}`;
    this.hostId = hostId;
    this.cols = cols || 100;
    this.rows = rows || 30;
    this.status = 'connecting';
    this.error = null;
    this.stream = null;
    this.conn = null;
    this.chunks = [];
    this.size = 0;
    this.total = 0;            // bytes of output since the session opened (cursor for read())
    this.tail = '';            // the end of the output as text, for the current screen line
    this.alt = false;          // a full-screen program (alternate screen) is running
    this.decoder = new StringDecoder('utf8');
    this.lastDataAt = Date.now();
    this.pending = [];
    this.flushTimer = null;
    this.createdAt = Date.now();
    this.closedAt = 0;
    this.origin = origin === 'mcp' ? 'mcp' : 'user';
    this.agent = agent || null;          // MCP client that opened or last drove it
    this.agentAt = agent ? Date.now() : 0;
    this.owner = this.origin === 'mcp' && typeof owner === 'string' ? owner.slice(0, 64) : null; // tag of the MCP session that opened it
    this.startup = null;                 // { done, total } while login commands run
    this.enterWaiters = [];
    this.capture = new LineCapture((e) => this._recordLine(e));
    this.switching = null;               // { first, su, at, from } after a line that runs sudo / su / doas
    this.want = arguments[1].tmux;       // tmux session asked for (name, false = plain shell)
    this.tmux = null;                    // tmux session this terminal shows
    this.tmuxNote = null;                // why tmux was not used
    this.oscCwd = null;                  // directory the shell reported (OSC 7)
    this.container = containerOpt(container); // { name, sudo }: a shell inside that container
    if (container && !this.container) throw new Error('容器名称不对');
    this.autoPw = null;                  // { pw, at }: sudo's password, typed at its first prompt (root mode)
  }

  snapshot() {
    const h = this.engine.host(this.hostId);
    return {
      sid: this.id, hostId: this.hostId, title: h ? (h.name || h.host) : '已删除的主机',
      status: this.status, error: this.error, createdAt: this.createdAt, cols: this.cols, rows: this.rows,
      origin: this.origin, agent: this.agent || undefined, agentAt: this.agentAt || undefined, owner: this.owner || undefined,
      startup: this.startup || undefined,
      tmux: this.tmux || undefined, tmuxNote: this.tmuxNote || undefined, termLog: h && h.termLog ? true : undefined,
      container: this.container || undefined,
    };
  }

  // Is tmux there, and does the session exist already? 'new' | 'exists' | null (no tmux).
  async _tmuxProbe(name) {
    if (/windows/i.test(this.conn.client._remoteVer || '')) { this.tmuxNote = 'Windows 主机不支持 tmux'; return null; }
    const r = await this.conn.exec(shScript(`command -v tmux >/dev/null 2>&1 || { echo NOTMUX; exit 0; }
tmux has-session -t ${shq(`=${name}`)} 2>/dev/null && echo EXISTS || echo NEW`), { timeoutMs: 15000 }).catch(() => null);
    const out = r ? r.stdout : '';
    if (/EXISTS/.test(out)) return 'exists';
    if (/NEW/.test(out)) return 'new';
    this.tmuxNote = /NOTMUX/.test(out) ? '服务器上没有 tmux，已改用普通终端' : '无法检测 tmux，已改用普通终端';
    return null;
  }

  async open(ctx) {
    try {
      this.conn = await this.engine.pool.acquire(this.hostId, ctx);
      const pty = { term: 'xterm-256color', cols: this.cols, rows: this.rows };
      // marks the shell's processes, so its current directory can be found (sshd must accept LC_*)
      const env = { LC_SSHDECK: this.id };
      const name = this.container ? null : tmuxName(this.engine.host(this.hostId), this.want);
      const probe = name ? await this._tmuxProbe(name) : null;
      if (this.container) {
        if (await detect(this.conn) === 'windows') throw new Error(NO_WINDOWS);
        const pw = this.container.sudo ? (await this.engine.files._sudo(this.conn, this.hostId, '以 root 身份进入容器')).pw : null;
        this.stream = await new Promise((resolve, reject) => {
          this.conn.client.exec(containerCmd(this.container.name, this.container.sudo), { pty, env }, (err, s) => (err ? reject(err) : resolve(s)));
        });
        if (pw) this.autoPw = { pw, at: Date.now() };
        if (this.engine.activity) this.engine.activity.add({ kind: 'cmd', hostId: this.hostId, sid: this.id, text: `${this.container.sudo ? 'sudo ' : ''}docker exec -it ${this.container.name} sh`, source: 'docker' });
      } else if (probe) {
        this.tmux = name;
        this.tmuxExisted = probe === 'exists';
        this.stream = await new Promise((resolve, reject) => {
          this.conn.client.exec(`tmux new-session -A -s ${shq(name)}`, { pty, env }, (err, s) => (err ? reject(err) : resolve(s)));
        });
      } else {
        this.stream = await new Promise((resolve, reject) => {
          this.conn.client.shell(pty, { env }, (err, s) => (err ? reject(err) : resolve(s)));
        });
      }
    } catch (err) {
      if (this.conn) { this.conn.unref(); this.conn = null; }
      this.status = 'closed';
      this.error = err.message;
      this.closedAt = Date.now();
      this.engine.touchState();
      throw err;
    }
    this.status = 'open';
    const onData = (d) => this._data(d);
    this.stream.on('data', onData);
    this.stream.stderr.on('data', onData);
    this.stream.on('close', (code) => this._closed(code));
    this.stream.on('error', (err) => { this.error = err.message; });
    this.engine.touchState();
    const h = this.engine.host(this.hostId);
    const cmds = (h && Array.isArray(h.startup) ? h.startup : []).map((c) => String(c || '').trim()).filter(Boolean).slice(0, STARTUP_MAX);
    // a tmux session that was already there runs whatever it ran: no login commands typed into it;
    // nor into a container (they are the host's)
    if (cmds.length && !this.tmuxExisted && !this.container) this._runStartup(cmds).catch((err) => log.warn(`登录指令未执行完：${err.message}`));
  }

  // The shell's current directory: tmux's pane, what the shell reported (OSC 7), or the process
  // marked with LC_SSHDECK (Linux /proc, macOS ps + lsof). null when it cannot be told.
  async cwd() {
    if (!this.conn || this.status !== 'open') throw new Error('终端未连接');
    if (this.container) return { path: null, how: 'container' };
    if (this.tmux) {
      const r = await this.conn.exec(shScript(`tmux display-message -p -t ${shq(`=${this.tmux}`)} '#{pane_current_path}'`), { timeoutMs: 15000 });
      const p = r.stdout.trim().split('\n').pop();
      if (p && p.startsWith('/')) return { path: p, how: 'tmux' };
    }
    if (this.oscCwd) return { path: this.oscCwd, how: 'osc7' };
    if (/windows/i.test(this.conn.client._remoteVer || '')) return { path: null, how: 'none' };
    const m = shq(`LC_SSHDECK=${this.id}`);
    const r = await this.conn.exec(shScript(`m=${m}
if [ -r /proc/self/environ ]; then
  pids=$(grep -lsFxz -e "$m" /proc/[0-9]*/environ 2>/dev/null | sed 's#/proc/\\([0-9]*\\)/environ#\\1#')
  best=; any=
  for p in $pids; do
    [ "$p" = "$$" ] && continue
    c=$(cat /proc/$p/comm 2>/dev/null)
    any=$p
    case "$c" in ${SHELLS}) if [ -z "$best" ] || [ "$p" -gt "$best" ]; then best=$p; fi ;; esac
  done
  [ -n "$best" ] || best=$any
  [ -n "$best" ] && echo "CWD $(readlink /proc/$best/cwd)"
else
  best=$(ps -E -o pid=,command= -U "$(id -u)" 2>/dev/null | grep -F -- "$m" | grep -v grep | awk '{print $1}' | sort -n | tail -1)
  [ -n "$best" ] && echo "CWD $(lsof -a -d cwd -p "$best" -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
fi
exit 0`), { timeoutMs: 15000 });
    const line = r.stdout.split('\n').find((l) => l.startsWith('CWD /'));
    return line ? { path: line.slice(4).trim(), how: 'proc' } : { path: null, how: 'none' };
  }

  _data(d) {
    this.chunks.push(d);
    this.size += d.length;
    this.total += d.length;
    this.lastDataAt = Date.now();
    while (this.size > SCROLLBACK_BYTES && this.chunks.length > 1) this.size -= this.chunks.shift().length;
    const s = this.decoder.write(d);
    // escape sequences may arrive split over several chunks: look at the end of the earlier output too
    const probe = this.tail.slice(-12) + s;
    const last = (...seqs) => Math.max(...seqs.map((q) => probe.lastIndexOf(q)));
    const on = last('\x1b[?1049h', '\x1b[?47h', '\x1b[?1047h');
    const off = last('\x1b[?1049l', '\x1b[?47l', '\x1b[?1047l');
    if (on > off) this.alt = true; else if (off > on) this.alt = false;
    this.tail = (this.tail + s).slice(-4096);
    if (probe.includes('\x1b]7;')) {
      for (const m of probe.matchAll(OSC7)) { try { this.oscCwd = decodeURIComponent(m[1]); } catch {} }
    }
    if (this.switching) this._switchPrompt();
    if (this.autoPw) this._autoPw();
    if (!this.engine.hasClients()) return;
    this.pending.push(d);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this._flush(), FLUSH_MS);
  }

  _flush() {
    this.flushTimer = null;
    if (!this.pending.length) return;
    const data = Buffer.concat(this.pending).toString('base64');
    this.pending = [];
    this.engine.emitEvent('term.data', { sid: this.id, data });
  }

  _closed(code) {
    if (this.status === 'closed') return;
    this._flush();
    this.status = 'closed';
    this.closedAt = Date.now();
    if (this.conn) { this.conn.unref(); this.conn = null; }
    this.stream = null;
    for (const w of this.enterWaiters.splice(0)) w();
    this.engine.emitEvent('term.exit', { sid: this.id, code: code == null ? null : code });
    this.engine.touchState();
    log.info(`终端会话结束（${this.snapshot().title}）`);
  }

  // Flush first so every byte is either in the backlog or in an event the client ignores.
  backlog() { clearTimeout(this.flushTimer); this._flush(); return Buffer.concat(this.chunks).toString('base64'); }

  // Output after `since` (a value of `cursor` from an earlier call; omitted = the whole backlog),
  // at most the last `max` bytes of it.
  read(since, max) {
    const start = this.total - this.size;
    let from = since === undefined || since === null ? start : Math.max(0, +since || 0);
    let truncated = from < start;
    if (from < start) from = start;
    if (from > this.total) from = this.total;
    const lim = Math.max(0, +max || 0);
    if (lim && this.total - from > lim) { from = this.total - lim; truncated = true; }
    const all = Buffer.concat(this.chunks);
    return { data: all.subarray(from - start).toString('utf8'), cursor: this.total, truncated, status: this.status, alt: this.alt };
  }

  screenLine() { return lastLine(this.tail); }

  // source: user | mcp | startup | snippet | secret (never recorded). allowSwitch: an agent's
  // sudo / su / doas line the user confirmed (only such agent lines get a saved password typed).
  write(data, encoding = 'utf8', { source = 'user', agent, allowSwitch = false } = {}) {
    if (!this.stream) return;
    const buf = Buffer.from(data, encoding);
    const str = buf.toString('utf8');
    if (agent) { this.agent = agent; this.agentAt = Date.now(); this.engine.touchState(); }
    // The confirmed line counts only if it is what the shell runs: plain text, typed into a line
    // that held nothing else (an earlier write may have left "su leo; " there, or a paste a line).
    const first = str.split(/[\r\n]/)[0];
    const cap = this.capture;
    // eslint-disable-next-line no-control-regex
    this.switchLine = allowSwitch && !cap.started && !cap.touched && !cap.esc && !cap.paste && !/[\x00-\x1f\x7f]/.test(first) ? first.trim() : null;
    try { this.capture.feed(str, { source, screen: () => this.screenLine(), alt: this.alt }); } catch {}
    this.switchLine = null;
    if (this.autoPw && source !== 'secret' && String(data).replace(ANSI, '')) this.autoPw = null; // the user answers it
    // Someone typing (not the answer to a password prompt, nor the terminal's own replies to
    // queries, which are escape sequences only): the remaining login commands would land in the
    // middle of that line, so they are dropped.
    if (this.startup && !this.startup.stopped && source !== 'startup' && source !== 'secret'
      && String(data).replace(ANSI, '') && !PW_PROMPT.test(this.screenLine())) {
      this.startup.stopped = true;
    }
    this.stream.write(buf);
    if (source !== 'startup' && /[\r\n]/.test(data)) for (const w of this.enterWaiters.splice(0)) w();
  }

  _recordLine({ text, approx, source }) {
    const h = this.engine.host(this.hostId);
    // An agent's line arms it only when it is the very line the user confirmed: one sent in
    // pieces, recalled from history or added to what was in the line is never answered.
    const mine = source !== 'mcp' || (!!this.switchLine && !approx && text === this.switchLine);
    this.switchLine = null; // one line per confirmation
    // inside a container a sudo / su prompt is the container's: the host's passwords stay out of it
    const sw = h && h.suAuto && mine && !this.container ? switchOf(text) : null;
    this.switching = sw ? { ...sw, at: Date.now(), from: this.total } : null;
    const a = this.engine.activity;
    if (!a) return;
    a.add({ kind: 'cmd', hostId: this.hostId, sid: this.id, text, approx, source, client: source === 'mcp' ? this.agent || undefined : undefined });
  }

  _loginUser(h) {
    if (h.username) return h.username;
    const c = this.conn && this.conn.client && this.conn.client.config;
    return (c && c.username) || null;
  }

  // Output arrived while armed: answer a sudo / su / doas prompt with the saved password, once.
  _switchPrompt() {
    const sw = this.switching;
    if (Date.now() - sw.at > SWITCH_MS || this.alt) { this.switching = null; return; }
    const line = this.screenLine();
    if (!PW_PROMPT.test(line)) return;
    this.switching = null;
    const h = this.engine.host(this.hostId);
    if (!h || !h.suAuto) return;
    const saved = h.suPasswords || {};
    const login = this._loginUser(h);
    const user = promptUser(line, sw, login, Object.keys(saved));
    if (!user) return;
    // A bare "Password:" is su's (or macOS sudo's) only when the command printed nothing before
    // it; otherwise it may come from the program sudo started with cached credentials.
    if (!/^\s*(\[sudo\]|doas \()/i.test(line)) {
      const lines = plainText(this.read(sw.from, 64 * 1024).data).split('\n');
      lines.shift(); // the rest of the command line itself
      lines.pop();   // the prompt
      if (lines.some((l) => l.trim() && !LECTURE.test(l))) return;
    }
    const pw = saved[user] || (user === login ? h.password : undefined);
    if (!pw) return;
    // let the program finish switching the terminal to no-echo before typing
    setTimeout(() => {
      if (this.status !== 'open' || this.screenLine() !== line) return;
      this.write(`${pw}\r`, 'utf8', { source: 'secret' });
      log.info(`已自动输入 ${user} 的密码（${this.snapshot().title}）`);
      if (this.engine.activity) this.engine.activity.add({ kind: 'cmd', hostId: this.hostId, sid: this.id, text: `（自动输入 ${user} 的密码）`, source: 'autofill' });
      this.engine.emitEvent('term.autofill', { sid: this.id, user });
    }, 60);
  }

  // A container opened in root mode: sudo's prompt (ours, SUDO_PROMPT, the first thing the command
  // prints) gets the password that was checked when the terminal opened, once.
  _autoPw() {
    const a = this.autoPw;
    if (Date.now() - a.at > SWITCH_MS || this.alt) { this.autoPw = null; return; }
    const line = this.screenLine();
    if (!/^\[sudo\] password for /.test(line.trim()) || !PW_PROMPT.test(line)) return;
    if (plainText(this.read(0, 4096).data).trim() !== line.trim()) { this.autoPw = null; return; } // something came before it
    this.autoPw = null;
    setTimeout(() => {
      if (this.status !== 'open' || this.screenLine() !== line) return;
      this.write(`${a.pw}\r`, 'utf8', { source: 'secret' });
      if (this.engine.activity) this.engine.activity.add({ kind: 'cmd', hostId: this.hostId, sid: this.id, text: '（自动输入 sudo 密码）', source: 'autofill' });
    }, 60);
  }

  // Wait until the output has been quiet for `ms`, at most `max`.
  async _quiet(ms, max) {
    const t0 = Date.now();
    while (this.status === 'open' && Date.now() - t0 < max) {
      if (Date.now() - this.lastDataAt >= ms) return true;
      await sleep(50);
    }
    return false;
  }

  _waitEnter(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(() => { const i = this.enterWaiters.indexOf(done); if (i >= 0) this.enterWaiters.splice(i, 1); resolve(false); }, ms);
      const done = () => { clearTimeout(t); resolve(true); };
      this.enterWaiters.push(done);
    });
  }

  // The host's login commands, in order, each once the previous one has gone quiet. A password
  // prompt (sudo -i, su) waits for the user to answer it first.
  async _runStartup(cmds) {
    this.startup = { done: 0, total: cmds.length };
    this.engine.touchState();
    try {
      await this._quiet(400, 8000);
      for (const cmd of cmds) {
        if (this.status !== 'open') return;
        if (PW_PROMPT.test(this.screenLine())) {
          if (!(await this._waitEnter(3 * 60 * 1000))) { log.warn('等待输入密码超时，其余登录指令未执行'); return; }
          // the answer to the prompt first, then quiet
          const mark = this.total;
          for (let i = 0; i < 100 && this.total === mark && this.status === 'open'; i++) await sleep(50);
          await this._quiet(600, 15000);
          if (PW_PROMPT.test(this.screenLine())) { log.warn('密码提示仍在，其余登录指令未执行'); return; }
        }
        if (this.startup.stopped) { log.info(`已开始输入，其余 ${cmds.length - this.startup.done} 条登录指令未执行`); return; }
        const mark = this.total;
        this.write(`${cmd}\r`, 'utf8', { source: 'startup' });
        this.startup.done++;
        this.engine.touchState();
        for (let i = 0; i < 40 && this.total === mark && this.status === 'open'; i++) await sleep(50);
        await this._quiet(400, 15000);
      }
    } finally {
      this.startup = null;
      this.engine.touchState();
    }
  }

  resize(cols, rows) {
    if (!cols || !rows) return;
    this.cols = cols; this.rows = rows;
    if (this.stream) { try { this.stream.setWindow(rows, cols, 0, 0); } catch {} }
  }

  close() {
    if (this.stream) { try { this.stream.end(); this.stream.close(); } catch {} }
    else this._closed(null);
  }
}

class Terminals {
  constructor(engine) {
    this.engine = engine;
    this.sessions = new Map();
    // Drop sessions that ended long ago and were never dismissed.
    setInterval(() => {
      const cutoff = Date.now() - 30 * 60 * 1000;
      for (const [id, s] of this.sessions) if (s.status === 'closed' && s.closedAt < cutoff) this.sessions.delete(id);
    }, 60 * 1000).unref();
  }

  async open(params, context = { interactive: true }) {
    const s = new TermSession(this.engine, params);
    this.sessions.set(s.id, s);
    this.engine.touchState();
    try { await s.open(context); } catch (err) { this.sessions.delete(s.id); this.engine.touchState(); throw err; }
    return s.snapshot();
  }

  get(sid) {
    const s = this.sessions.get(sid);
    if (!s) throw new Error('终端会话不存在');
    return s;
  }

  dismiss(sid) {
    const s = this.sessions.get(sid);
    if (!s) return;
    s.close();
    this.sessions.delete(sid);
    this.engine.touchState();
  }

  list() { return [...this.sessions.values()].map((s) => s.snapshot()); }

  // tmux sessions on a host: [{ name, windows, attached, created }]
  async tmuxList(hostId) {
    const c = await this.engine.pool.acquire(hostId, { interactive: true });
    try {
      if (/windows/i.test(c.client._remoteVer || '')) throw new Error('Windows 主机不支持 tmux');
      const r = await c.exec(shScript(`command -v tmux >/dev/null 2>&1 || { echo NOTMUX; exit 0; }
tmux list-sessions -F 'S #{session_name}	#{session_windows}	#{session_attached}	#{session_created}' 2>/dev/null; exit 0`), { timeoutMs: 15000 });
      if (/NOTMUX/.test(r.stdout)) throw new Error('服务器上没有 tmux');
      return r.stdout.split('\n').filter((l) => l.startsWith('S ')).map((l) => {
        const [name, windows, attached, created] = l.slice(2).split('\t');
        return { name, windows: +windows || 0, attached: +attached || 0, created: +created || 0 };
      });
    } finally { c.unref(); }
  }

  // End a tmux session (and everything running in it).
  async tmuxKill(hostId, name) {
    if (!TMUX_NAME.test(String(name || ''))) throw new Error('tmux 会话名不对');
    const c = await this.engine.pool.acquire(hostId, { interactive: true });
    try {
      const r = await c.exec(shScript(`tmux kill-session -t ${shq(`=${name}`)} 2>&1; echo "RC $?"`), { timeoutMs: 15000 });
      if (!/RC 0/.test(r.stdout)) throw new Error(`结束 tmux 会话失败：${r.stdout.replace(/RC \d+/, '').trim().slice(0, 200)}`);
    } finally { c.unref(); }
    if (this.engine.activity) this.engine.activity.add({ kind: 'cmd', hostId, text: `（结束 tmux 会话 ${name}）`, source: 'user' });
    return true;
  }
  openCount() { let n = 0; for (const s of this.sessions.values()) if (s.status !== 'closed') n++; return n; }
  closeAll() { for (const s of this.sessions.values()) s.close(); }
}

module.exports = { Terminals, TermSession, switchOf, promptUser, tmuxName };
