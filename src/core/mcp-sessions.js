'use strict';
const crypto = require('crypto');
const { plainText, PW_PROMPT } = require('./activity');
const { switchOf } = require('./terminal');
const { ACTIONS, ID_RE } = require('./docker');
const { OUT_MAX, LIST_MAX, fmtBytes, hostTrustKey, ToolError } = require('./mcp-policy');

const TERM_OUT = 16 * 1024;
// special keys terminal_send understands (sent after `input`, in order)
const KEYS = {
  enter: '\r', tab: '\t', escape: '\x1b', backspace: '\x7f', space: ' ',
  up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D', home: '\x1b[H', end: '\x1b[F',
  'page-up': '\x1b[5~', 'page-down': '\x1b[6~',
  'ctrl-a': '\x01', 'ctrl-c': '\x03', 'ctrl-d': '\x04', 'ctrl-e': '\x05', 'ctrl-l': '\x0c', 'ctrl-r': '\x12', 'ctrl-u': '\x15', 'ctrl-w': '\x17', 'ctrl-z': '\x1a',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tailClip = (s, n = TERM_OUT) => (s.length > n ? `…（前面省略 ${s.length - n} 字符）\n${s.slice(-n)}` : s);
const oldTermCore = (tg) => `「${tg.name}」上的 Soleil 版本较旧，不支持终端操作，请先在 Soleil 里更新它。`;
// A terminal belongs to the MCP session that opened it (not to a client name, which any client can
// claim). Terminals keep a tag derived from the session id, so the id itself is not shown anywhere.
const ownerTag = (session) => (session.id ? crypto.createHash('sha256').update(`term-owner:${session.id}`).digest('hex').slice(0, 16) : null);
const isMine = (t, session) => t.origin === 'mcp' && !!t.owner && t.owner === ownerTag(session);

const portText = (p) => {
  const ip = p.ip && p.ip !== '0.0.0.0' ? (p.ip.includes(':') ? `[${p.ip}]:` : `${p.ip}:`) : '';
  const range = (a, b) => `${a}${b ? `-${b}` : ''}`;
  return `${p.host ? `${ip}${range(p.host, p.hostEnd)}->` : ''}${range(p.port, p.portEnd)}/${p.proto}`;
};

function ctrView(x) {
  return {
    name: x.name, id: x.short, image: x.image, state: x.state, status: x.status || undefined,
    health: x.health || undefined, restarts: x.restarts || undefined,
    exitCode: x.state === 'exited' && x.exitCode != null ? x.exitCode : undefined, oomKilled: x.oom || undefined,
    ports: x.ports && x.ports.length ? x.ports.map(portText) : undefined,
    compose: x.project ? `${x.project}${x.service ? `/${x.service}` : ''}` : undefined, pod: x.pod || undefined,
    cpu: x.cpu != null ? `${x.cpu}%` : undefined,
    memory: x.mem != null ? `${fmtBytes(x.mem)}${x.memLimit ? ` / ${fmtBytes(x.memLimit)}` : ''}` : undefined,
  };
}

module.exports = {
  // ---------- terminals ----------

  async _termCall(tg, method, params) {
    try { return await tg.call(method, params); } catch (err) {
      if (/未知方法/.test(err.message)) throw new ToolError(oldTermCore(tg));
      throw new ToolError(err.message);
    }
  },

  // the terminal `ref` on that machine, checked against the allowed hosts
  async _term(tg, ref) {
    const [cfg, st] = await Promise.all([tg.cfg(), tg.call('state.get')]);
    const t = (st.terms || []).find((x) => x.sid === String(ref || '').trim());
    if (!t) throw new ToolError(`找不到终端「${ref}」，先用 list_terminals 看看。`);
    const h = cfg.hosts.find((x) => x.id === t.hostId) || { id: t.hostId, name: t.title };
    this._hostOk(tg, h);
    return { t, h, cfg };
  },

  _termView(t, mine) {
    return {
      terminal: t.sid, host: t.title, status: t.status, openedBy: t.origin === 'mcp' ? `agent${t.agent ? ` (${t.agent})` : ''}` : 'user',
      yours: mine || undefined, openedAt: new Date(t.createdAt).toISOString(),
      loginCommands: t.startup ? `${t.startup.done}/${t.startup.total} sent` : undefined, error: t.error || undefined,
    };
  },

  // Wait until output has been quiet for idleMs (or waitMs passed), then return what came after `cursor`.
  async _settle(tg, sid, cursor, waitMs, idleMs) {
    const t0 = Date.now();
    let last = cursor;
    let changedAt = 0;
    let p = null;
    for (;;) {
      p = await this._termCall(tg, 'term.read', { sid, peek: true });
      if (p.cursor !== last) { last = p.cursor; changedAt = Date.now(); }
      if (p.status !== 'open') break;
      const now = Date.now();
      if (now - t0 >= waitMs) break;
      if (changedAt && now - changedAt >= idleMs) break;
      await sleep(Math.min(200, Math.max(50, idleMs / 4)));
    }
    const r = await this._termCall(tg, 'term.read', { sid, since: cursor, max: 256 * 1024 });
    const text = plainText(r.data || '');
    return {
      output: tailClip(text), cursor: r.cursor, status: r.status,
      stillRunning: r.status === 'open' && !!changedAt && Date.now() - changedAt < idleMs ? true : undefined,
      fullScreenProgram: r.alt ? 'A full-screen program (vim, less, top...) is running; its screen does not read well as text. Send keys such as "q" or "escape" to leave it.' : undefined,
      passwordPrompt: PW_PROMPT.test(p.screen || '') ? 'The terminal is asking for a password. Ask the user to type it in the Soleil window; do not type it yourself.' : undefined,
    };
  },

  async listTerminals(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const [cfg, st] = await Promise.all([tg.cfg(), tg.call('state.get')]);
    const allowed = this._agentHosts(tg);
    const terms = (st.terms || []).filter((t) => allowed.has(t.hostId) && t.status !== 'closed');
    return {
      machine: tg.name,
      terminals: terms.map((t) => this._termView(t, isMine(t, ctx.session))),
      hostsYouMayOpen: cfg.hosts.filter((h) => allowed.has(h.id)).map((h) => h.name),
    };
  },

  async openTerminal(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const h = this._find(cfg.hosts, args.host, '主机');
    this._hostOk(tg, h);
    // an older core opens the terminal but cannot read it back: ask before opening anything there
    if (!(await tg.features()).includes('term.read')) throw new ToolError(oldTermCore(tg));
    const switching = !!(h.suAuto && (h.startup || []).some((c) => switchOf(c)));
    await this._confirm(ctx, 'term', `在 ${h.name} 上打开终端`, [['主机', `${h.username ? h.username + '@' : ''}${h.host}:${h.port || 22}`], ['登录后执行', (h.startup || []).join('；')]],
      { danger: switching, note: switching ? '登录指令会切换用户，Soleil 将自动输入已保存的密码；智能体随后可以以该用户身份输入命令。' : '智能体可以向这个终端输入命令。', trustKey: switching ? undefined : hostTrustKey('term', tg.id, h.id) });
    const t = await this._termCall(tg, 'term.open', { hostId: h.id, cols: args.cols || 120, rows: args.rows || 32, origin: 'mcp', agent: ctx.session.client, owner: ownerTag(ctx.session) || undefined });
    let out;
    try { out = await this._settle(tg, t.sid, 0, args.waitMs === undefined ? 3000 : args.waitMs, 800); } catch (err) {
      tg.call('term.close', { sid: t.sid }).catch(() => {}); // the agent never got its id: do not leave it open
      throw err;
    }
    return { terminal: t.sid, host: h.name, ...out };
  },

  async terminalSend(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const { t, h } = await this._term(tg, args.terminal);
    if (t.status !== 'open') throw new ToolError('这个终端已经关闭。');
    const keys = String(args.keys || '').trim().split(/\s+/).filter(Boolean);
    for (const k of keys) if (!KEYS[k.toLowerCase()]) throw new ToolError(`不认识的按键 ${k}。可用：${Object.keys(KEYS).join(' ')}`);
    const input = args.input || '';
    if (!input && !keys.length) throw new ToolError('input 和 keys 至少给一个。');
    const enter = args.enter !== undefined ? args.enter : !!input;
    const data = input + (enter ? '\r' : '') + keys.map((k) => KEYS[k.toLowerCase()]).join('');
    const shown = [input, enter ? '⏎' : '', ...keys.map((k) => `[${k}]`)].filter(Boolean).join(' ');
    // switching user where Soleil types the saved password: asked every time. Only a line the
    // user saw whole here is armed (see TermSession.write): the first line of the input, plain
    // text, entered on an empty line; one finished by a later Enter is not.
    const first = input.split(/[\r\n]/)[0];
    // eslint-disable-next-line no-control-regex
    const switching = !!(h.suAuto && first && /[\r\n]/.test(data) && !/[\x00-\x1f\x7f]/.test(first) && switchOf(first));
    await this._confirm(ctx, 'term', `向 ${h.name} 的终端输入`, [['主机', h.name], ['终端', t.origin === 'mcp' ? '智能体打开的' : '用户打开的'], ['输入', shown]],
      { danger: true, note: switching ? '这一行会切换用户，Soleil 将自动输入已保存的密码。' : '输入会直接交给这台主机上的 shell 执行。', trustKey: switching ? undefined : hostTrustKey('term', tg.id, h.id) });
    const before = await this._termCall(tg, 'term.read', { sid: t.sid, peek: true });
    // typed at a password prompt: the audit keeps only that something was typed
    if (input && PW_PROMPT.test(before.screen || '')) ctx.entry.args = { ...ctx.entry.args, input: '***' };
    await this._termCall(tg, 'term.write', { sid: t.sid, data, source: 'mcp', agent: ctx.session.client, allowSwitch: switching || undefined });
    const out = await this._settle(tg, t.sid, before.cursor, args.waitMs === undefined ? 5000 : args.waitMs, args.idleMs || 800);
    return { terminal: t.sid, host: h.name, ...out };
  },

  async terminalRead(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const { t, h } = await this._term(tg, args.terminal);
    const r = await this._termCall(tg, 'term.read', { sid: t.sid, since: args.since, max: 256 * 1024 });
    let text = plainText(r.data || '');
    if (args.since === undefined) {
      const lines = text.split('\n');
      text = lines.slice(-(args.lines || 60)).join('\n');
    }
    return { terminal: t.sid, host: h.name, status: r.status, cursor: r.cursor, truncated: r.truncated || undefined, fullScreenProgram: r.alt || undefined, output: tailClip(text) };
  },

  async closeTerminal(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const { t, h } = await this._term(tg, args.terminal);
    if (!isMine(t, ctx.session)) {
      await this._confirm(ctx, 'term', `关闭 ${h.name} 的终端`, [['主机', h.name], ['终端', t.origin === 'mcp' ? '其它智能体会话打开的' : '用户打开的']], { danger: true });
    }
    await this._termCall(tg, 'term.close', { sid: t.sid });
    return { closed: t.sid, host: h.name };
  },

  // ---------- containers ----------
  async _ctrHost(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const h = this._find(cfg.hosts, args.host, '主机');
    this._hostOk(tg, h);
    if (tg.id !== 'local' && !(await tg.features()).includes('docker')) throw new ToolError(`「${tg.name}」上的 Soleil 版本较旧，不支持容器，请先在 Soleil 里更新它。`);
    if (args.sudo) await this._ctrSudo(ctx, tg, h);
    return { tg, h };
  },

  // sudo=true: asked once per agent session and host, since sudo then takes a saved password (or one
  // typed in the last 10 minutes) without asking. Actions are still confirmed one by one.
  async _ctrSudo(ctx, tg, h) {
    const done = ctx.session.ctrSudo || (ctx.session.ctrSudo = new Set());
    const key = `${tg.id}:${h.id}`;
    if (done.has(key)) return;
    await this._confirm(ctx, 'ctr', `以 root 身份访问「${h.name}」的容器`, [
      ['主机', `${h.username ? h.username + '@' : ''}${h.host}:${h.port || 22}`],
      ['权限', 'sudo（root），自动使用已存密码'],
      ['范围', '列出容器、读取日志、容器操作'],
    ], { note: '本会话内不再就此主机询问。启动、停止、删除等操作仍逐次确认。' });
    done.add(key);
  },

  async _ctrCall(tg, method, params) {
    try { return await tg.call(method, params); } catch (err) {
      throw new ToolError(String(err.message || err).replace(/可打开「root 模式」，用 sudo 运行/, '可加上 sudo=true 再试'));
    }
  },

  async listContainers(args, ctx) {
    const { tg, h } = await this._ctrHost(args, ctx);
    const r = await this._ctrCall(tg, 'docker.list', { hostId: h.id, stats: !!args.stats, sudo: !!args.sudo });
    const all = r.containers || [];
    return {
      host: h.name, engine: `${r.engine}${r.version ? ` ${r.version}` : ''}`, sudo: r.sudo || undefined,
      containers: all.slice(0, LIST_MAX).map(ctrView),
      more: all.length > LIST_MAX ? `${all.length - LIST_MAX} more containers not shown` : undefined,
      statsError: r.statsError || undefined,
    };
  },

  async containerLogs(args, ctx) {
    const { tg, h } = await this._ctrHost(args, ctx);
    const r = await this._ctrCall(tg, 'docker.logs', { hostId: h.id, id: args.container, lines: args.lines || 200, since: args.since || '', timestamps: !!args.timestamps, sudo: !!args.sudo });
    const text = plainText(r.text || '');
    return { host: h.name, container: args.container, truncated: r.truncated || text.length > OUT_MAX || undefined, log: tailClip(text, OUT_MAX) || '(no log lines)' };
  },

  // Asked every time. The container is looked up first, so the user sees what it is; the action then
  // names it by its exact name (docker matches exact names before id prefixes).
  async containerAction(args, ctx) {
    const { tg, h } = await this._ctrHost(args, ctx);
    const name = String(args.container).trim();
    if (!ID_RE.test(name)) throw new ToolError(`容器名称不对：${name.slice(0, 80)}`);
    const a = ACTIONS[args.action];
    const all = (await this._ctrCall(tg, 'docker.list', { hostId: h.id, sudo: !!args.sudo })).containers || [];
    const hits = all.filter((x) => x.name === name || (/^[0-9a-f]{4,64}$/.test(name) && x.id.startsWith(name)));
    const c = hits.find((x) => x.name === name) || (hits.length === 1 ? hits[0] : null);
    if (!c) throw new ToolError(hits.length > 1 ? `「${name}」对应多个容器，请用完整名称。` : `${h.name} 上没有容器「${name}」，先用 list_containers 看看。`);
    if (args.action === 'remove' && !args.force && ['running', 'paused', 'restarting'].includes(c.state)) {
      throw new ToolError(`容器「${c.name}」正在运行，删除需要 force=true（会先强制停止）。`);
    }
    await this._confirm(ctx, 'ctr', `${a.label}容器「${c.name}」`, [
      ['主机', `${h.username ? h.username + '@' : ''}${h.host}:${h.port || 22}`],
      ['容器', `${c.name}（${c.short}）`], ['镜像', c.image], ['状态', c.status || c.state],
      ['Compose', c.project ? `${c.project}${c.service ? ` / ${c.service}` : ''}` : ''],
      ['操作', `${a.label}${args.action === 'remove' && args.force ? '（强制）' : ''}`],
      ['权限', args.sudo ? 'sudo（root）' : ''],
    ], {
      danger: args.action !== 'start' && args.action !== 'unpause',
      note: args.action === 'remove' ? '删除后，容器里没有放在卷上的数据无法恢复。' : undefined,
    });
    await this._ctrCall(tg, 'docker.action', { hostId: h.id, ids: [ID_RE.test(c.name) ? c.name : c.id], action: args.action, force: !!args.force, sudo: !!args.sudo, source: 'mcp', agent: ctx.session.client });
    let after = null;
    try { after = ((await tg.call('docker.list', { hostId: h.id, sudo: !!args.sudo })).containers || []).find((x) => x.id === c.id) || null; } catch {}
    return { host: h.name, container: c.name, action: args.action, done: true, state: after ? after.state : args.action === 'remove' ? 'removed' : undefined, status: after ? after.status || undefined : undefined };
  },
};
