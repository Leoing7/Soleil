'use strict';
// Tunnel types:
//   local    ssh -L  bindHost:bindPort (here)   -> destHost:destPort (seen from the server)
//   remote   ssh -R  bindHost:bindPort (server) -> destHost:destPort (seen from here)
//   dynamic  ssh -D  proxy on bindHost:bindPort (here), traffic exits at the server
//   rdynamic ssh -R  proxy on bindHost:bindPort (server), traffic exits here
// Local listeners stay open while the SSH connection is re-established, so clients only
// see a short delay instead of "connection refused".
const net = require('net');
const { EventEmitter } = require('events');
const log = require('./log');
const { handleProxyClient, bridge } = require('./proxy');
const { wantsExternal, ensureExternal, listenScope, LOCAL_ONLY } = require('./gateway-ports');
const { LiveTraffic, endpoint } = require('./tunnel-live');

const BACKOFF = [1, 2, 5, 10, 20, 30, 60];
const WAIT_READY_MS = 15000;

function sameRoute(a, b) {
  return a.hostId === b.hostId && isDirect(a) === isDirect(b) &&
    JSON.stringify(a.viaHostIds || []) === JSON.stringify(b.viaHostIds || []);
}

const isDirect = (def) => !def.viaHostIds?.length && def.direct === true;

function runtimeOptions({ autoStart, name, group, openScheme, hostId, viaHostIds, direct, pacMode, pacRules, ...options }) {
  return JSON.stringify(Object.fromEntries(Object.keys(options).sort().map((key) => [key, options[key]])));
}

function describe(def) {
  const b = `${def.bindHost || (def.type === 'remote' || def.type === 'rdynamic' ? 'localhost' : '127.0.0.1')}:${def.bindPort}`;
  switch (def.type) {
    case 'local': return `本机 ${b} → ${def.destHost}:${def.destPort}`;
    case 'remote': return `远端 ${b} → 本机侧 ${def.destHost}:${def.destPort}`;
    case 'dynamic': return `本机代理 ${b}`;
    case 'rdynamic': return `远端代理 ${b}`;
    default: return def.type;
  }
}

function isFatal(err) {
  const m = String(err && err.message);
  return err && (err.code === 'EADDRINUSE' || err.code === 'EACCES' || err.code === 'EADDRNOTAVAIL' ||
    err.level === 'client-authentication' || /认证失败|主机密钥|主机不存在|已拒绝|中转链|循环引用|跳板机层级过多/.test(m));
}

function localDial(host, port) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const timer = setTimeout(() => { s.destroy(); reject(new Error(`连接 ${host}:${port} 超时`)); }, 15000);
    s.once('connect', () => { clearTimeout(timer); resolve(s); });
    s.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

class Tunnel extends EventEmitter {
  constructor(engine, def) {
    super();
    this.setMaxListeners(100);
    this.engine = engine;
    this.def = def;
    this.pendingDef = null;
    this.status = 'stopped';
    this.error = null;
    this.want = false;
    this.conn = null;
    this.server = null;
    this.pendingListen = null;
    this.runId = 0;
    this.connectingRun = null;
    this.remotePort = null;
    this.retry = 0;
    this.retryTimer = null;
    this.nextRetryAt = 0;
    this.since = 0;
    this.sockets = new Set();
    this.stats = { up: 0, down: 0, active: 0, total: 0 };
    this.live = new LiveTraffic();
    this._onConnClose = (err) => this._connLost(err);
  }

  get id() { return this.def.id; }
  get isRemote() { return this.def.type === 'remote' || this.def.type === 'rdynamic'; }

  snapshot() {
    const { hostId, viaHostIds } = this.def;
    return {
      id: this.id, status: this.status, error: this.error, since: this.since,
      remotePort: this.remotePort, nextRetryAt: this.nextRetryAt, retry: this.retry,
      stats: { ...this.stats },
      ...(this.want && { appliedRoute: {
        hostId: typeof hostId === 'string' ? hostId : '',
        viaHostIds: Array.isArray(viaHostIds) ? viaHostIds.filter((id) => typeof id === 'string') : [],
        direct: isDirect(this.def),
      } }),
    };
  }

  _set(status, error = null) {
    this.status = status;
    this.error = error;
    if (status === 'running') this.emit('running');
    this.engine.touchState();
  }

  configure(def, deferRoute) {
    const previous = this.pendingDef || this.def;
    const routeChanged = !sameRoute(this.def, def);
    const restart = this.want && (runtimeOptions(this.def) !== runtimeOptions(def) ||
      (routeChanged && !deferRoute && !sameRoute(previous, def)));
    if (restart) this.stop();
    // Keep the applied route for the current listener and its retries until this run ends.
    this.pendingDef = this.want && routeChanged ? def : null;
    this.def = this.pendingDef ? { ...def, hostId: this.def.hostId, viaHostIds: this.def.viaHostIds, direct: this.def.direct } : def;
    if (restart) this.start({ interactive: false });
  }

  _applyPendingDefinition() {
    if (this.pendingDef) this.def = this.pendingDef;
    this.pendingDef = null;
  }

  async start(ctx = {}) {
    if (this.want && (this.status === 'running' || this.status === 'starting')) return;
    if (!this.want) this._applyPendingDefinition();
    this.want = true;
    this.retry = 0;
    this.gatewayTried = false;
    this.live.start(this.stats);
    await this._up(ctx);
  }

  async _up(ctx) {
    if (!this.want || this.connectingRun === this.runId) return;
    const runId = this.runId;
    this.connectingRun = runId;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.nextRetryAt = 0;
    const current = () => this.want && runId === this.runId;
    const def = this.def;
    const remote = this.isRemote;
    this._set(this.status === 'reconnecting' ? 'reconnecting' : 'starting', this.error);
    let conn = null;
    try {
      if (!remote) await this._listen();
      if (!current()) return;
      const via = def.viaHostIds;
      if (via != null && !Array.isArray(via)) throw new Error('中转链无效');
      const acquire = () => (via?.length || isDirect(def)
        ? this.engine.pool.acquireRoute([...(via || []), def.hostId], ctx)
        : this.engine.pool.acquire(def.hostId, ctx));
      conn = await acquire();
      if (!current()) { conn.unref(); return; }
      let notice = null;
      if (remote) {
        const host = def.bindHost || 'localhost';
        const forward = async () => {
          const port = await conn.forwardIn(host, def.bindPort || 0, (info, accept, reject) => {
            if (current()) this._onRemoteConn(info, accept, reject); else reject();
          });
          if (!current()) { conn.unforwardIn(host, port); conn.unref(); return null; }
          return port;
        };
        let port = await forward();
        if (port == null) return;
        if (wantsExternal(def)) {
          // sshd binds loopback when GatewayPorts is off: switch it on once per start, then set the
          // forward up again on a new connection (an open one keeps the settings it started with).
          const r = this.gatewayTried ? await listenScope(conn, port).then((s) => (s.scope === 'local' ? { status: 'local', note: this.gatewayNote } : { status: 'ok' }))
            : await ensureExternal({ engine: this.engine, conn, hostId: def.hostId, port, interactive: ctx.interactive });
          if (!current()) { conn.unforwardIn(host, port); conn.unref(); return; }
          this.gatewayTried = true;
          this.gatewayNote = r.note || `${LOCAL_ONLY}：服务器 sshd 未开启 GatewayPorts`;
          if (r.status === 'fixed') {
            conn.unforwardIn(host, port);
            conn.unref();
            conn = null;
            this.engine.pool.invalidate(def.hostId);
            conn = await acquire();
            if (!current()) { conn.unref(); return; }
            port = await forward();
            if (port == null) return;
            if ((await listenScope(conn, port)).scope === 'local') notice = `${LOCAL_ONLY}：已开启 GatewayPorts，服务器仍只监听本机地址`;
            log.info(`隧道「${def.name || describe(def)}」：已开启服务器 sshd 的 GatewayPorts`);
          } else if (r.status === 'local') notice = this.gatewayNote;
          if (!current()) { conn.unforwardIn(host, port); conn.unref(); return; }
        }
        this.remotePort = port;
      }
      if (conn.closing || conn.state === 'closed') throw new Error('SSH 连接已关闭');
      this.conn = conn;
      conn.once('close', this._onConnClose);
      this.retry = 0;
      this.since = Date.now();
      log.info(`隧道「${this.def.name || describe(this.def)}」已建立${this.isRemote ? `（远端端口 ${this.remotePort}）` : ''}`);
      if (notice) log.warn(`隧道「${this.def.name || describe(this.def)}」${notice}`);
      this._set('running', notice);
    } catch (err) {
      if (conn && conn !== this.conn) conn.unref();
      if (!current()) return;
      log.warn(`隧道「${this.def.name || describe(this.def)}」失败：${err.message}`);
      if (isFatal(err) || ctx.noRetry) {
        this.want = false;
        this._closeServer();
        this._applyPendingDefinition();
        this._set('error', err.message);
      } else {
        this._scheduleRetry(err.message);
      }
    } finally {
      if (this.connectingRun === runId) this.connectingRun = null;
    }
  }

  _scheduleRetry(msg) {
    if (!this.want) return;
    const delay = BACKOFF[Math.min(this.retry, BACKOFF.length - 1)] * 1000;
    this.retry++;
    this.nextRetryAt = Date.now() + delay;
    this._set('reconnecting', msg);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._up({ interactive: false }), delay);
  }

  _connLost(err) {
    const conn = this.conn;
    this.conn = null;
    this.remotePort = this.isRemote ? null : this.remotePort;
    if (conn) conn.unref();
    if (!this.want) return;
    log.warn(`隧道「${this.def.name || describe(this.def)}」连接断开，准备重连`);
    this._scheduleRetry((err && err.message) || 'SSH 连接已断开');
  }

  // Reconnect immediately (after sleep / network change) instead of waiting for the backoff.
  kick() {
    if (this.want && this.status === 'reconnecting' && this.connectingRun !== this.runId) {
      this.retry = 0;
      this._up({ interactive: false });
    }
  }

  _waitReady() {
    if (this.conn && this.conn.state === 'ready' && this.status === 'running') return Promise.resolve(this.conn);
    if (!this.want) return Promise.reject(new Error('隧道已停止'));
    if (this.status === 'reconnecting') this.kick();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.removeListener('running', ok); reject(new Error('SSH 连接未就绪')); }, WAIT_READY_MS);
      const ok = () => { clearTimeout(t); resolve(this.conn); };
      this.once('running', ok);
    });
  }

  _track(s) {
    this.sockets.add(s);
    s.once('close', () => this.sockets.delete(s));
  }

  _listen() {
    if (this.pendingListen) return this.pendingListen.promise;
    if (this.server) return Promise.resolve();
    const def = this.def;
    const host = def.bindHost === '*' ? '0.0.0.0' : def.bindHost || '127.0.0.1';
    const server = net.createServer((sock) => {
      if (this.server === server && this.want) this._onLocalConn(sock); else sock.destroy();
    });
    let finish;
    let fail;
    const promise = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
    this.server = server;
    this.pendingListen = { promise, cancel: finish };
    const onErr = (err) => {
      if (this.server !== server) return;
      const error = new Error(err.code === 'EADDRINUSE' ? `本机端口 ${host}:${def.bindPort} 已被占用`
        : err.code === 'EACCES' ? `无权限监听 ${host}:${def.bindPort}（1024 以下端口需管理员权限）`
        : err.code === 'EADDRNOTAVAIL' ? `本机无地址 ${host}` : err.message);
      error.code = err.code;
      this.pendingListen = null;
      this._closeServer();
      fail(error);
    };
    server.once('error', onErr);
    try {
      server.listen({ host, port: def.bindPort }, () => {
        if (this.server !== server) { server.close(); return; }
        server.removeListener('error', onErr);
        server.on('error', (err) => log.warn(`监听出错：${err.message}`));
        this.pendingListen = null;
        finish();
      });
    } catch (err) { onErr(err); }
    return promise;
  }

  _onLocalConn(sock) {
    this._track(sock);
    sock.setNoDelay(true);
    sock.on('error', () => {});
    if (this.def.type === 'dynamic') {
      handleProxyClient(sock, {
        mode: this.def.proxyMode || 'mixed',
        auth: this.def.proxyUser ? { username: this.def.proxyUser, password: this.def.proxyPass || '' } : null,
        dial: (h, p) => this._waitReady().then((c) => c.dial(h, p)),
        stats: this.stats,
        track: (h, p) => this.live.open({ from: endpoint(sock.remoteAddress, sock.remotePort), to: endpoint(h, p) }),
        port: this.def.bindPort,
        pacMode: this.def.pacMode,
        pacRules: this.def.pacRules,
        log: (m) => log.info(`[${this.def.name || '代理'}] ${m}`),
      });
      return;
    }
    sock.pause();
    this._waitReady()
      .then((c) => c.dial(this.def.destHost || 'localhost', this.def.destPort, sock.remoteAddress || '127.0.0.1', sock.remotePort || 0))
      .then((ch) => {
        if (sock.destroyed) { ch.close(); return; }
        bridge(sock, ch, this.stats, null, this.live.open({ from: endpoint(sock.remoteAddress, sock.remotePort), to: endpoint(this.def.destHost || 'localhost', this.def.destPort) }));
      })
      .catch((err) => { log.warn(`[${this.def.name || '转发'}] ${err.message}`); sock.destroy(); });
  }

  _onRemoteConn(info, accept, reject) {
    if (!this.want) { reject(); return; }
    const ch = accept();
    if (!ch) return;
    this._track(ch);
    ch.on('error', () => {});
    if (this.def.type === 'rdynamic') {
      handleProxyClient(ch, {
        mode: this.def.proxyMode || 'mixed',
        auth: this.def.proxyUser ? { username: this.def.proxyUser, password: this.def.proxyPass || '' } : null,
        dial: localDial,
        stats: this.stats,
        track: (h, p) => this.live.open({ from: endpoint(info.srcIP, info.srcPort), to: endpoint(h, p) }),
        port: this.remotePort,
        log: (m) => log.info(`[${this.def.name || '反向代理'}] ${m}`),
      });
      return;
    }
    ch.pause();
    localDial(this.def.destHost || '127.0.0.1', this.def.destPort)
      .then((s) => {
        this._track(s);
        bridge(ch, s, this.stats, null, this.live.open({ from: endpoint(info.srcIP, info.srcPort), to: endpoint(this.def.destHost || '127.0.0.1', this.def.destPort) }));
      })
      .catch((err) => { log.warn(`[${this.def.name || '反向隧道'}] 连接本机侧 ${this.def.destHost}:${this.def.destPort} 失败：${err.message}`); ch.close(); });
  }

  _closeServer() {
    const server = this.server;
    const pending = this.pendingListen;
    this.server = null;
    this.pendingListen = null;
    pending?.cancel();
    server?.close();
  }

  stop() {
    this.want = false;
    this.runId++;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.nextRetryAt = 0;
    this._closeServer();
    for (const s of this.sockets) { try { s.destroy(); } catch {} }
    this.sockets.clear();
    const conn = this.conn;
    this.conn = null;
    if (conn) {
      conn.removeListener('close', this._onConnClose);
      if (this.isRemote && this.remotePort) conn.unforwardIn(this.def.bindHost || 'localhost', this.remotePort);
      conn.unref();
    }
    this.remotePort = null;
    this.since = 0;
    this.live.stop();
    if (this.status !== 'stopped') log.info(`隧道「${this.def.name || describe(this.def)}」已停止`);
    this._applyPendingDefinition();
    this._set('stopped');
  }
}

module.exports = { Tunnel, describe };
