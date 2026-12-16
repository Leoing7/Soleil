'use strict';
// Built-in MCP server, so other agents (Claude Code, Codex, Cursor, ...) can look at and change
// the SSH setup: Streamable HTTP with JSON responses and SSE notifications, on 127.0.0.1 by default.
// It lives in the core, so it keeps working in light mode.
//
// Safety, from the outside in: off by default; loopback only unless LAN access is switched on;
// Host / Origin checks against DNS rebinding; an API key (Bearer); a permission level
// (read < control < full); proxy tunnels and remote commands each behind their own switch;
// changes confirmed by the user in the GUI; every call written to an audit log.

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const log = require('./log');
const { DEFAULT_MCP_CONFIRMATION, cleanMcpConfirmation } = require('../shared/config-validators');
const { LEVELS, PROXY_TYPES, ToolError } = require('./mcp-policy');
const { TOOLS, TOOL_MAP, checkArgs, accessError, visibleTools } = require('./mcp-tools');
const { openEvents, closeEvents, notifyListChanged } = require('./mcp-events');
const { _target: resolveTarget, ...machines } = require('./mcp-machines');
const files = require('./mcp-files');
const sync = require('./mcp-sync');
const transfers = require('./mcp-transfers');
const sessions = require('./mcp-sessions');

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BODY = 1024 * 1024;
const AUDIT_RING = 300;
const AUDIT_FILE_MAX = 2 * 1024 * 1024;
const TRUST_SCOPE = {
  change: '该智能体的修改',
  term: '该智能体对此主机终端的操作',
  files: '该智能体对此主机的文件传输',
};
const DEFAULTS = { enabled: false, port: 47913, requireKey: true, level: 'full', allowProxy: false, allowExec: false, confirm: true, lan: false, allowTerminal: false, allowFiles: false, allowContainers: false, terminalHosts: {}, ...DEFAULT_MCP_CONFIRMATION };
const BOOLS = ['enabled', 'requireKey', 'allowProxy', 'allowExec', 'confirm', 'lan', 'allowTerminal', 'allowFiles', 'allowContainers'];
const SECRET_ARGS = new Set(['password', 'passphrase', 'proxyPass', 'privateKey']);
const isLoopback = (h) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(h || '');

class RpcError extends Error { constructor(code, message) { super(message); this.code = code; } }

function sessionTagOf(session) {
  if (!session.id) return null;
  if (!session.sessionTag) {
    const tag = crypto.createHash('sha256').update('mcp-view:' + session.id).digest('hex').slice(0, 12);
    Object.defineProperty(session, 'sessionTag', { value: tag });
  }
  return session.sessionTag;
}

function trustScope(key, hosts, localHosts) {
  const [scope, target, hostId] = key === 'change' ? ['change', null, null]
    : key.startsWith('[') ? JSON.parse(key) : key.split(':');
  const knownHosts = hosts || (target === 'local' ? localHosts : undefined);
  const host = hostId && knownHosts?.find((h) => h.id === hostId);
  const scopeLabel = { change: '主机和隧道改动', term: '终端操作', files: '文件传输' }[scope];
  return { scope, scopeLabel, target: target || null, hostId, hostName: host?.name || host?.host || hostId };
}

function scrubText(value, secrets) {
  let text = String(value ?? '');
  if (/-----BEGIN [^\r\n]*PRIVATE KEY-----/i.test(text)) return '***';
  for (const secret of secrets) if (secret) text = text.split(secret).join('***');
  return text;
}

function redact(args, schema, secrets) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (!Object.prototype.hasOwnProperty.call(schema.properties, k)) continue;
    if (SECRET_ARGS.has(k)) out[k] = v ? '***' : undefined;
    else if (typeof v === 'string') {
      const text = scrubText(v, secrets);
      out[k] = text.length > 300 ? text.slice(0, 300) + '…' : text;
    } else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

function checkPortFree(host, port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (err) => resolve({ free: false, code: err.code }));
    s.listen(port, host, () => s.close(() => resolve({ free: true })));
  });
}

async function checkPort(host, port) {
  const r = await checkPortFree(host, port);
  if (r.free) return { port, free: true };
  let suggestion = null;
  for (let p = port + 1; p < Math.min(port + 200, 65536); p++) {
    if ((await checkPortFree(host, p)).free) { suggestion = p; break; }
  }
  return { port, free: false, reason: r.code === 'EACCES' ? 'permission denied (ports below 1024 need admin rights)' : 'in use', suggestion };
}

const INSTRUCTIONS = `Soleil manages SSH hosts, tunnels (ssh -L / -R) and SSH proxies (SOCKS5/HTTP) on this computer and on remote machines that run an Soleil core.
- Call get_status first: it lists machines and what you are allowed to do (permission level, proxies, commands, confirmations).
- Omit machine to use this computer, or set it to local or a remote machine name or ID from get_status.
- Hosts and tunnels are referred to by name or id. Passwords are write-only and never returned.
- Before creating a local or dynamic tunnel, use check_port to pick a free port.
- Changes may wait for the user to confirm them in the Soleil window (up to 3 minutes). If a call is refused, tell the user what you wanted to do instead of retrying in a loop.
- Proxies route other traffic through a server; only create them when the user asked for one.
- Terminal tools (when the user allowed them, and only on the hosts they picked): open_terminal, then terminal_send to type and get the new output, terminal_read to look again. Prefer run_command for one-off commands. Never type passwords: when a password prompt appears, ask the user to answer it in the Soleil window. On hosts where the user saved switch-user passwords, Soleil answers sudo / su / doas prompts itself, but only for such a line sent whole with Enter in one terminal_send (the user confirms each one). Close terminals you opened when done.
- The file tools list_files, upload_file, download_file, sync_folder, and transfer_status require file access and are limited to hosts selected by the user. Local paths are on this computer, where Soleil runs. Existing items with the same name are overwritten, so check with list_files first.
- Use host_stats only on hosts selected by the user.
- Container tools (when the user allowed them, on the same picked hosts): list_containers, container_logs, container_action (each action is confirmed by the user). If docker says the user lacks permission, call again with sudo=true.`;

class McpServer {
  constructor(engine, { logDir } = {}) {
    this.engine = engine;
    this.opts = { ...DEFAULTS };
    this.key = '';
    this.server = null;
    this.listening = false;
    this.error = null;
    this.boundPort = 0;
    this.sessions = new Map();
    this.transferOwners = new WeakMap();
    this.ring = [];
    this.auditFile = logDir ? path.join(logDir, 'mcp-audit.log') : null;
    this.lastAuthFail = 0;
    this.calls = 0;
  }

  // ---------- settings ----------
  configure(o = {}) {
    const n = { ...DEFAULTS, ...o, ...cleanMcpConfirmation(o) };
    n.port = Number.isInteger(+n.port) && +n.port >= 1024 && +n.port <= 65535 ? +n.port : DEFAULTS.port;
    if (!LEVELS.hasOwnProperty(n.level)) n.level = DEFAULTS.level;
    for (const k of BOOLS) n[k] = !!n[k];
    n.terminalHosts = n.terminalHosts && typeof n.terminalHosts === 'object' && !Array.isArray(n.terminalHosts) ? n.terminalHosts : {};
    if (n.lan) n.requireKey = true; // never open to the network without a key
    const key = typeof o.key === 'string' ? o.key : '';
    const prev = this.opts;
    const relisten = !n.enabled || !this.server || n.port !== prev.port || n.lan !== prev.lan;
    if (key !== this.key || n.requireKey !== prev.requireKey || (prev.enabled && !n.enabled)) {
      for (const id of this.sessions.keys()) this._deleteSession(id);
    }
    if (n.trustMinutes !== prev.trustMinutes) {
      for (const session of this.sessions.values()) session.trusts = undefined;
    }
    const listChanged = !relisten && [...this.sessions.values()].some((s) => s.events)
      && JSON.stringify(visibleTools(prev)) !== JSON.stringify(visibleTools(n));
    this.opts = n;
    this.key = key;
    if (relisten) {
      this._close();
      if (n.enabled) this._listen();
    } else if (listChanged) notifyListChanged(this.sessions);
    this.engine.touchState();
  }

  status() {
    const o = this.opts;
    const trusts = this.listTrusts();
    return {
      enabled: o.enabled, listening: this.listening, error: this.error, port: o.port,
      url: `http://127.0.0.1:${o.port}/mcp`, lan: o.lan, requireKey: o.requireKey, hasKey: !!this.key,
      level: o.level, allowProxy: o.allowProxy, allowExec: o.allowExec, confirm: o.confirm,
      trustMinutes: o.trustMinutes, confirmTerminal: o.confirmTerminal, confirmFiles: o.confirmFiles,
      allowTerminal: o.allowTerminal, allowFiles: o.allowFiles, allowContainers: o.allowContainers, terminalHosts: o.terminalHosts,
      sessions: [...this.sessions.values()].filter((s) => Date.now() - s.lastSeen < 30 * 60 * 1000).map((s) => ({ sessionTag: sessionTagOf(s), client: s.client, lastSeen: s.lastSeen, calls: s.calls })),
      calls: this.calls, activeTrustCount: trusts.length, trusts,
    };
  }

  listTrusts() {
    const trusts = [];
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (!session.trusts?.size) continue;
      const sessionTag = sessionTagOf(session);
      for (const [key, grant] of session.trusts) {
        if (grant.expiresAt <= now) {
          if (!grant.pending) session.trusts.delete(key);
          continue;
        }
        const untilExit = grant.expiresAt === Infinity;
        trusts.push({
          grantId: sessionTag + '|' + key, sessionTag, client: session.client, ...grant.scope,
          expiresAt: untilExit ? null : grant.expiresAt, untilExit,
        });
      }
    }
    return trusts;
  }

  revokeTrust({ grantId, all } = {}) {
    if (all !== true && (typeof grantId !== 'string' || !grantId)) throw new ToolError('请选择要撤销的授权');
    const now = Date.now();
    let count = 0;
    let revoked;
    for (const session of this.sessions.values()) {
      const trusts = session.trusts;
      if (!trusts) continue;
      if (all === true) {
        for (const grant of trusts.values()) if (grant.expiresAt > now) count++;
        session.trusts = undefined;
        continue;
      }
      const sessionTag = sessionTagOf(session);
      const prefix = sessionTag + '|';
      if (!grantId.startsWith(prefix)) continue;
      const key = grantId.slice(prefix.length);
      const grant = trusts.get(key);
      if (!grant) continue;
      trusts.delete(key);
      count = grant.expiresAt > now ? 1 : 0;
      revoked = { grantId: prefix + key, sessionTag };
      break;
    }
    this._audit({ t: now, client: '用户', tool: 'revoke_trust', machine: '', args: { all: all === true, count, grantId: revoked?.grantId }, sessionTag: revoked?.sessionTag, ok: true, ms: 0 });
    this.engine.touchState();
    return { count, trusts: this.listTrusts() };
  }

  activity(limit = 100) { return this.ring.slice(-limit).reverse(); }
  clearActivity() { this.ring = []; this.engine.emitEvent('mcp.activity', { cleared: true }); return true; }

  _listen() {
    const host = this.opts.lan ? '0.0.0.0' : '127.0.0.1';
    const port = this.opts.port;
    const srv = http.createServer((req, res) => {
      this._onHttp(req, res).catch((err) => {
        log.warn(`MCP 请求出错：${err.message}`);
        if (!res.headersSent) this._json(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: err.message } });
      });
    });
    srv.requestTimeout = 10 * 60 * 1000; // a call may wait for the user's confirmation
    srv.headersTimeout = 15000;
    srv.keepAliveTimeout = 5000;
    srv.on('error', (err) => {
      this.listening = false;
      this.error = err.code === 'EADDRINUSE' ? `端口 ${port} 已被其它程序占用` : err.code === 'EACCES' ? `没有权限监听端口 ${port}` : err.message;
      log.warn(`MCP 服务启动失败：${this.error}`);
      if (this.server === srv) this.server = null;
      this.engine.touchState();
    });
    srv.listen(port, host, () => {
      this.listening = true;
      this.error = null;
      this.boundPort = port;
      log.info(`MCP 服务已启动：http://${host}:${port}/mcp${this.opts.requireKey ? '（需要 API Key）' : '（未设 API Key）'}`);
      this.engine.touchState();
    });
    this.server = srv;
  }

  _close() {
    for (const session of this.sessions.values()) closeEvents(session);
    if (this.server) {
      const s = this.server;
      this.server = null;
      s.close();
      if (s.closeAllConnections) s.closeAllConnections();
      if (this.listening) log.info('MCP 服务已关闭');
    }
    this.listening = false;
    this.error = null;
  }

  close() { this._close(); }

  _deleteSession(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    closeEvents(session);
    for (const planId of session.syncPlans?.keys() || []) this.engine.sync.plans.delete(planId);
    this.sessions.delete(id);
    session.trusts = undefined;
    this.engine.touchState();
  }

  _getEvents(req, res) {
    if (!String(req.headers.accept || '').split(',').some((type) => /^\s*text\/event-stream\s*(?:;|$)/i.test(type))) {
      return this._json(res, 406, { error: 'Accept must include text/event-stream' });
    }
    const sid = req.headers['mcp-session-id'];
    if (!sid) return this._json(res, 400, { error: 'Mcp-Session-Id required' });
    const session = this.sessions.get(sid);
    if (!session?.initialized) return this._json(res, 404, { error: 'MCP session not found' });
    session.lastSeen = Date.now();
    openEvents(session, res);
  }

  // ---------- HTTP ----------
  _json(res, code, body, headers = {}) {
    const data = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(data);
  }

  _authOk(req) {
    if (!this.opts.requireKey) return true;
    if (!this.key) return false;
    const auth = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    const got = (m ? m[1] : req.headers['x-api-key'] || '').trim();
    const a = Buffer.from(got);
    const b = Buffer.from(this.key);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async _onHttp(req, res) {
    // DNS rebinding: a web page must not be able to reach us through a name that resolves here.
    if (!this.opts.lan && !isLoopback(req.headers.host)) return this._json(res, 403, { error: 'host not allowed' });
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) return this._json(res, 403, { error: 'origin not allowed' });
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/' && req.method === 'GET') return this._json(res, 200, { service: 'ssh-deck-mcp', endpoint: '/mcp' });
    if (url.pathname !== '/mcp') return this._json(res, 404, { error: 'not found' });
    if (!this._authOk(req)) {
      const now = Date.now();
      if (now - this.lastAuthFail > 10000) {
        this.lastAuthFail = now;
        const client = scrubText(req.headers['user-agent'] || '未知', [req.headers['mcp-session-id'], this.key]).slice(0, 60);
        this._audit({ t: now, client, tool: '（认证失败）', machine: '', args: { from: req.socket.remoteAddress }, ok: false, error: this.key ? 'API Key 不对或缺失' : '还没有生成 API Key', ms: 0 });
      }
      return this._json(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Soleil：API Key 不对或缺失。请在请求头里带上 Authorization: Bearer <key>（在 Soleil → 设置 → 智能体接入 里复制）。' } });
    }
    if (req.method === 'GET') return this._getEvents(req, res);
    if (req.method === 'DELETE') {
      const sid = req.headers['mcp-session-id'];
      if (sid) this._deleteSession(sid);
      return this._json(res, 200, {});
    }
    if (req.method !== 'POST') return this._json(res, 405, { error: 'method not allowed' }, { Allow: 'GET, POST, DELETE' });

    let body = '';
    let size = 0;
    req.setEncoding('utf8');
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk);
      if (size > MAX_BODY) return this._json(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'request too large' } });
      body += chunk;
    }
    let msg;
    try { msg = JSON.parse(body); } catch { return this._json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }

    let sid = req.headers['mcp-session-id'];
    let session = sid ? this.sessions.get(sid) : null;
    const headers = {};
    const msgs = Array.isArray(msg) ? msg : [msg];
    if (msgs.some((m) => m && m.method === 'initialize')) {
      sid = crypto.randomBytes(16).toString('hex');
      session = null;
      headers['Mcp-Session-Id'] = sid;
    }
    if (!session) {
      // unknown or expired id (for example after the core restarted): carry on without complaining
      session = { id: sid || null, client: '未知客户端', createdAt: Date.now(), lastSeen: Date.now(), calls: 0 };
      if (sid) {
        sessionTagOf(session);
        this.sessions.set(sid, session);
        if (this.sessions.size > 64) this._deleteSession(this.sessions.keys().next().value);
      }
    }
    session.lastSeen = Date.now();
    session.remote = req.socket.remoteAddress;

    const replies = [];
    for (const m of msgs) {
      if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') { replies.push({ jsonrpc: '2.0', id: (m && m.id) ?? null, error: { code: -32600, message: 'Invalid Request' } }); continue; }
      if (m.method === undefined) continue; // a response from the client: we never ask anything
      const isNote = m.id === undefined || m.id === null;
      try {
        const result = await this._rpc(m, session);
        if (!isNote) replies.push({ jsonrpc: '2.0', id: m.id, result });
      } catch (err) {
        if (!isNote) replies.push({ jsonrpc: '2.0', id: m.id, error: { code: err.code || -32603, message: err.message } });
      }
    }
    if (!replies.length) { res.writeHead(202, headers); res.end(); return undefined; }
    return this._json(res, 200, Array.isArray(msg) ? replies : replies[0], headers);
  }

  async _rpc(m, session) {
    const p = m.params || {};
    switch (m.method) {
      case 'initialize': {
        const ci = p.clientInfo || {};
        session.initialized = true;
        session.client = scrubText([ci.title || ci.name || '未知客户端', ci.version].filter(Boolean).join(' '), [session.id, this.key]).slice(0, 80);
        return {
          protocolVersion: PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'ssh-deck', title: 'Soleil', version: this.engine.version },
          instructions: INSTRUCTIONS,
        };
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return {};
      case 'ping': return {};
      case 'tools/list':
        return { tools: visibleTools(this.opts) };
      case 'tools/call': return this._callTool(p, session);
      case 'resources/list': return { resources: [] };
      case 'resources/templates/list': return { resourceTemplates: [] };
      case 'prompts/list': return { prompts: [] };
      default:
        if (m.method.startsWith('notifications/')) return {};
        throw new RpcError(-32601, `Method not found: ${m.method}`);
    }
  }

  async _callTool(p, session) {
    const tool = TOOL_MAP.get(p.name);
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${p.name}`);
    const args = p.arguments && typeof p.arguments === 'object' ? p.arguments : {};
    const secrets = [session.id, this.key, ...[...SECRET_ARGS].map((k) => args[k])].filter((v) => typeof v === 'string' && v);
    const entry = {
      t: Date.now(), client: session.client, sessionTag: sessionTagOf(session), tool: tool.name,
      machine: typeof args.machine === 'string' ? scrubText(args.machine, secrets) : '',
      args: redact(args, tool.inputSchema, secrets), ok: false,
    };
    const ctx = { session, entry, tool, secrets };
    this.calls++;
    session.calls++;
    try {
      this._allowed(tool);
      checkArgs(args, tool.inputSchema);
      const out = await this[tool.run](args, ctx);
      entry.ok = true;
      return { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }] };
    } catch (err) {
      if (tool.name === 'terminal_send' && args.input) {
        entry.args.input = '***';
        if (typeof args.input === 'string') secrets.push(args.input);
      }
      entry.error = scrubText(err.message, secrets);
      return { content: [{ type: 'text', text: `错误：${err.message}` }], isError: true };
    } finally {
      entry.client = scrubText(entry.client, secrets);
      entry.machine = scrubText(entry.machine, secrets);
      entry.ms = Date.now() - entry.t;
      this._audit(entry);
    }
  }

  async _target(machine, ctx) {
    const target = await resolveTarget.call(this, machine, ctx);
    const cfg = target.cfg;
    target.cfg = async () => {
      const config = await cfg();
      ctx.scopeHosts = config.hosts;
      return config;
    };
    return target;
  }

  _allowed(tool) {
    const problem = accessError(tool, this.opts);
    if (problem) throw new ToolError(problem);
  }

  _requireSession(ctx) {
    const session = ctx.session;
    if (!session.initialized || !session.id || this.sessions.get(session.id) !== session) {
      throw new ToolError('找不到当前会话。请先初始化 MCP 会话，再继续此操作。');
    }
  }

  _proxyAllowed(type) {
    if (PROXY_TYPES.has(type) && !this.opts.allowProxy) {
      throw new ToolError('Soleil 没有允许智能体创建或启动代理（-D / 反向代理）。需要的话请用户在 设置 → 智能体接入（MCP）里打开「允许代理」。');
    }
  }

  _audit(entry) {
    this.ring.push(entry);
    if (this.ring.length > AUDIT_RING) this.ring.shift();
    this.engine.emitEvent('mcp.activity', entry);
    if (entry.tool !== 'get_status' || !entry.ok) {
      log[entry.ok ? 'info' : 'warn'](`MCP ${entry.client}：${entry.tool}${entry.machine ? ` @${entry.machine}` : ''}${entry.ok ? '' : ` 失败：${entry.error}`}`);
    }
    if (!this.auditFile) return;
    try {
      try { if (fs.statSync(this.auditFile).size > AUDIT_FILE_MAX) fs.renameSync(this.auditFile, `${this.auditFile}.1`); } catch {}
      fs.appendFileSync(this.auditFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {}
  }

  // Only ordinary terminal and file operations have a trustKey. Exceptions without one still ask
  // when the master switch is enabled, and force applies even when the master switch is disabled.
  async _confirm(ctx, kind, title, lines, { danger = false, note, trustKey, force = false } = {}) {
    const { confirm, confirmTerminal, confirmFiles, trustMinutes } = this.opts;
    const categoryOff = trustKey && ((kind === 'term' && !confirmTerminal) || (kind === 'files' && !confirmFiles));
    if (!force && (!confirm || categoryOff)) { ctx.entry.confirm = 'off'; return; }
    const session = ctx.session;
    const key = !force && session.id && this.sessions.get(session.id) === session && (kind === 'change' ? 'change' : trustKey);
    const trusts = key ? (session.trusts || (session.trusts = new Map())) : undefined;
    let grant = trusts?.get(key);
    if (grant?.expiresAt > Date.now()) { ctx.entry.confirm = 'trusted'; return; }
    if (![...this.engine.clients].some((c) => c.role === 'gui')) {
      ctx.entry.confirm = 'no-gui';
      throw new ToolError('这个操作要用户在 Soleil 窗口里确认，但界面现在没有打开（可能处于轻量模式）。请让用户打开 Soleil 后再试。');
    }
    const period = trustMinutes === 'exit' ? 'Soleil 退出前' : trustMinutes < 60 ? `${trustMinutes} 分钟内` : `${trustMinutes / 60} 小时内`;
    if (trusts && !grant) {
      grant = { expiresAt: 0, pending: 0 };
      trusts.set(key, grant);
    }
    if (grant) grant.pending++;
    const tidy = (value) => typeof value === 'string' ? scrubText(value, ctx.secrets || [session.id, this.key]) : value;
    try {
      const ans = await this.engine.ask({
        kind: 'mcp', client: tidy(session.client), title: tidy(title), machine: tidy(ctx.machineName || '本机'),
        lines: lines.filter((line) => line && line[1] !== undefined && line[1] !== '').map((line) => line.map(tidy)),
        danger, note: tidy(note), trustable: !!key,
        trustLabel: key ? period + '不再询问' + TRUST_SCOPE[kind] : undefined,
        trustHint: key && kind === 'change' ? '仅限新建、修改、删除主机和隧道。代理和执行命令仍需分别确认。' : undefined,
      });
      if (!ans || !ans.accept) { ctx.entry.confirm = 'denied'; throw new ToolError('用户拒绝了这个操作，或 3 分钟内没有回应。'); }
      ctx.entry.confirm = 'user';
      // A revoked grant, removed session or changed duration invalidates an older prompt's checkbox.
      if (grant && ans.trust && session.trusts === trusts && trusts.get(key) === grant) {
        grant.scope = trustScope(key, ctx.scopeHosts, this.engine.config?.hosts);
        grant.expiresAt = trustMinutes === 'exit' ? Infinity : Date.now() + trustMinutes * 60 * 1000;
        this.engine.touchState();
      }
    } finally {
      if (grant && --grant.pending === 0 && grant.expiresAt <= Date.now() && trusts.get(key) === grant) trusts.delete(key);
    }
  }
}

// Keep tool handlers on the same server prototype with the same method descriptors.
for (const group of [machines, files, transfers, sync, sessions]) {
  for (const [name, value] of Object.entries(group)) {
    Object.defineProperty(McpServer.prototype, name, { value, writable: true, configurable: true });
  }
}

module.exports = { McpServer, TOOLS, DEFAULTS, checkPort };
