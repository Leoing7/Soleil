'use strict';
// The core's state: config, connection pool, tunnels, terminals, SFTP jobs, GUI clients.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const log = require('./log');
const { Activity } = require('./activity');
const { footprints } = require('../shared/footprint');
const { Pool } = require('./pool');
const { RdpBridge } = require('./rdp-bridge');
const { Tunnel } = require('./tunnels');
const { TrafficHistory } = require('./tunnel-traffic');
const { Terminals } = require('./terminal');
const { Files } = require('./sftp');
const { Ports } = require('./ports');
const { Monitor } = require('./monitor');
const { BgJobs } = require('./bgjobs');
const { Tails } = require('./tail');
const { Docker } = require('./docker');
const { Services, validateJournal } = require('./services');
const { Crontabs, previewCron } = require('./crontab');
const { Sync } = require('./sync');
const keys = require('./keys');
const authKeys = require('./authorized-keys');
const { diagnose } = require('./connection-diagnostics');
const { Remotes } = require('./remote');
const { AgentCopies } = require('./agent-copies');
const { McpServer, checkPort } = require('./mcp');
const { ConfigStore } = require('../shared/configstore');
const { handleV7Rpc } = require('./engine-v7-rpc');
const { cleanRateLimit, tunnelBatchConfigOptions, expectedTunnelScope, expectedTunnelRunning, checkTunnelScope, checkTunnelRunning, assertTunnelsRunning, assertTunnelsStopped } = require('../shared/config-validators');

const IDLE_EXIT_MS = 30 * 1000;
const XFER_KEEP_MS = 24 * 60 * 60 * 1000;
// What this core can do beyond 0.2.x (a newer GUI checks before using it on a remote machine).
const FEATURES = ['xfer', 'sftp.agentCopy', 'sftp.agentArchive', 'term.read', 'activity', 'fs.du', 'keys.setup', 'fs.v4', 'term.v4', 'mon', 'mon.snapshot', 'tail', 'jobs', 'docker', 'host.diagnose', 'cfg.batchHosts', 'keys.authorized', 'traffic.history', 'traffic.live', 'services.list', 'journal.open', 'cron.list', 'ports', 'routes', 'sftp.writeText', 'tunnel.route', 'tunnel.groupBatch', 'tunnel.groupScope', 'tunnel.direct', 'cfg.batchHosts.structured',
  'pac.rules', 'sftp.archive', 'sftp.symlink', 'sftp.throttle', 'keys.batch', 'mcp.trusts', 'sftp.exclusiveUpload', 'disks', 'rdp.remoteapp'];
const sudoOpt = (p) => (p && p.sudo ? { sudo: true } : {});
const xferOpt = (p) => ({ sudo: !!p.sudo, verify: !!p.verify, pack: !!p.pack });
const PROMPT_TIMEOUT_MS = 3 * 60 * 1000;

class Engine {
  // store: a ConfigStore when the core runs in persistent mode (on a remote machine it owns its
  // own configuration); null when the GUI pushes the configuration in (config.set).
  // cfgDir: the GUI's configuration directory, written directly only while no GUI is connected
  // (light mode) when an MCP client changes the configuration.
  constructor({ build, version, onExit, store = null, logDir = null, cfgDir = null }) {
    this.store = store;
    this.cfgDir = cfgDir;
    this.build = build;
    this.version = version;
    this.onExit = onExit;
    this.startedAt = Date.now();
    this.config = { hosts: [], tunnels: [], knownHosts: {} };
    this.configured = false;
    this.pool = new Pool(this);
    this.rdp = store ? null : new RdpBridge(this);
    this.tunnels = new Map();
    this.traffic = new TrafficHistory(store?.dir || cfgDir, { onError: (err) => log.warn('隧道流量记录失败：' + err.message) });
    this.terms = new Terminals(this);
    this.files = new Files(this);
    this.ports = new Ports(this);
    this.agentCopies = new AgentCopies(this);
    this.monitor = new Monitor(this);
    this.bgjobs = new BgJobs(this);
    this.tails = new Tails(this);
    this.docker = new Docker(this);
    this.services = new Services(this);
    this.crontabs = new Crontabs(this);
    this.sync = new Sync(this);
    this.remotes = store ? null : new Remotes(this); // a remote core does not chain further
    this.mcp = store ? null : new McpServer(this, { logDir });
    this.activity = new Activity(this, logDir);
    this.features = this.rdp ? FEATURES : FEATURES.filter((name) => name !== 'rdp.remoteapp');
    this.clients = new Set();
    this.prompts = new Map();
    this.promptSeq = 0;
    this.leases = new Map();
    this.leaseSeq = 0;
    this.dirty = true;
    this.lastState = '';
    this.lastActive = Date.now();

    this.ticker = setInterval(() => this._tick(), 1000);
    this.lastTick = Date.now();
  }

  // ---------- clients / events ----------
  addClient(peer) {
    this.clients.add(peer);
    peer.leases = new Set();
    this.dirty = true;
    this.lastState = '';
  }

  removeClient(peer) {
    this.clients.delete(peer);
    if (peer.role === 'gui' && ![...this.clients].some((client) => client.role === 'gui')) this.rdp?.closeAll();
    for (const id of peer.leases || []) this.release(id);
    this.monitor.dropPeer(peer);
    this.tails.dropPeer(peer);
    if (!this.clients.size) {
      for (const [id, pr] of this.prompts) { pr.resolve(null); this.prompts.delete(id); }
      if (this.remotes) this.remotes.closeAll(); // nobody to relay to; the remote cores keep running
    }
    this.lastActive = Date.now();
  }

  hasClients() { return this.clients.size > 0; }

  emitEvent(event, data) {
    if (this.store && event === 'secret.remember') {
      this.store.setSecret(`h:${data.hostId}:${data.field}`, data.value);
      this.applyStore();
      return;
    }
    for (const c of this.clients) c.notify(event, data);
  }

  touchState() { this.dirty = true; }

  ask(payload) {
    if (!this.clients.size) return Promise.resolve(null);
    const id = `p${++this.promptSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.prompts.delete(id); resolve(null); this.emitEvent('prompt.cancel', { id }); }, PROMPT_TIMEOUT_MS);
      this.prompts.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); } });
      this.emitEvent('prompt', { id, ...payload });
    });
  }

  answer({ id, answer }) {
    const pr = this.prompts.get(id);
    if (!pr) return false;
    this.prompts.delete(id);
    pr.resolve(answer || null);
    this.emitEvent('prompt.cancel', { id });
    return true;
  }
  // ---------- config ----------
  host(id) { return this.config.hosts.find((h) => h.id === id) || this.config.sshRoutes?.find(h=>h.id===id); }
  knownHost(id) { return (this.config.knownHosts || {})[id]; }

  addKnownHost(id, entry) {
    this.config.knownHosts = this.config.knownHosts || {};
    this.config.knownHosts[id] = entry;
    if (this.store) { this.store.addKnownHost(id, entry); this.emitEvent('cfg.changed', this.store.forRenderer()); }
    this.emitEvent('knownhost.added', { id, entry });
  }
  // ---------- persistent mode ----------
  // Re-read the store into the running config and tell the GUIs.
  applyStore(options) {
    this.setConfig(this.store.forCore(), options);
    this._saveRunning();
    this.emitEvent('cfg.changed', this.store.forRenderer());
  }

  // Tunnels switched on by hand stay on across core restarts until switched off.
  _runningFile() { return path.join(this.store.dir, 'running.json'); }
  _saveRunning() {
    if (!this.store) return;
    const ids = [...this.tunnels.values()].filter((t) => t.want).map((t) => t.def.id);
    try { fs.writeFileSync(this._runningFile(), JSON.stringify(ids), { mode: 0o600 }); } catch {}
  }
  _loadRunning() {
    try { const ids = JSON.parse(fs.readFileSync(this._runningFile(), 'utf8')); return Array.isArray(ids) ? ids : []; } catch { return []; }
  }

  _checkGroupRuntime(name, args) {
    if (name === 'batchDeleteTunnels') {
      const { group, hostId } = expectedTunnelScope(args?.[1]);
      if (group !== undefined || hostId !== undefined) assertTunnelsStopped(args[0], this.tunnels.values());
    }
    if (name === 'batchUpdateTunnels' && expectedTunnelRunning(args?.[1])) {
      const patches = args[0];
      assertTunnelsRunning(Array.isArray(patches) ? patches.map((patch) => patch?.id) : patches, this.tunnels.values());
    }
  }

  _checkTunnelSelection(tunnel, params) {
    checkTunnelScope(tunnel.pendingDef || tunnel.def, expectedTunnelScope(params));
    if (expectedTunnelRunning(params)) checkTunnelRunning(tunnel);
  }

  startPersistent({ startTunnels = true } = {}) {
    const resume = startTunnels ? new Set(this._loadRunning()) : null;
    this.setConfig(this.store.forCore(), { resume, startTunnels });
    if (!startTunnels) this._saveRunning();
    this._xferPurge();
  }

  _cfgCall(name, args) {
    const st = this.store;
    if (!st) throw new Error('仅远程常驻模式的后台管理自身配置');
    const a = Array.isArray(args) ? args : [];
    this._checkGroupRuntime(name, a);
    let r;
    switch (name) {
      case 'get': return { ...st.forRenderer(), machine: { host: os.hostname(), user: os.userInfo().username, home: os.homedir(), platform: process.platform, arch: process.arch, node: process.versions.node, dataDir: st.dir } };
      case 'sshHostPreview': case 'sshIncludePreview': return st.op(name,a);
      case 'sshConfigPreview': return st.sshConfigPreview();
      case 'batchHosts': if (a[2] !== true) return st.batchHosts(a[0], a[1]); r = st.op(name, a); break;
      case 'proxyCredential': return st.proxyCredential(a[0]);
      default: r = st.op(name, a);
    }
    this.applyStore(name === 'batchUpdateTunnels' ? tunnelBatchConfigOptions(r, a[1]) : undefined);
    return r;
  }

  // A configuration change asked for by an MCP client on this computer. The GUI owns the
  // configuration (it seals passwords with the OS keychain), so it makes the change when it is
  // connected; in light mode the core writes the files itself and keeps the passwords it already
  // holds in memory for the entries it cannot unseal.
  async localCfgOp(name, args, requester) {
    this._checkGroupRuntime(name, args);
    const gui = requester || [...this.clients].find((c) => c.role === 'gui');
    if (gui && !gui.closed) return gui.call('gui.cfg', { name, args }, 60000);
    if (name === 'rotateHostKey') throw new Error('应用会话已结束，请重新操作');
    if (!this.cfgDir) throw new Error('界面未打开，无法保存配置');
    const st = new ConfigStore(this.cfgDir, undefined, { sshPrimary:!!this.config.sshPrimary });
    const r = st.op(name, args);
    const next = st.forCore();
    for (const h of [...next.hosts,...(next.sshRoutes || [])]) {
      const cur = this.host(h.id);
      if (!cur) continue;
      if (h.password === undefined && st.hasSecret(`h:${h.id}:password`)) h.password = cur.password;
      if (h.passphrase === undefined && st.hasSecret(`h:${h.id}:passphrase`)) h.passphrase = cur.passphrase;
      for (const [u, pw] of Object.entries(cur.suPasswords || {})) {
        if (h.suPasswords && h.suPasswords[u] === undefined && st.hasSecret(`h:${h.id}:su:${u}`)) h.suPasswords[u] = pw;
      }
    }
    for (const t of next.tunnels) {
      const cur = this.config.tunnels.find((x) => x.id === t.id);
      if (cur && t.proxyPass === undefined && st.hasSecret(`t:${t.id}:proxyPass`)) t.proxyPass = cur.proxyPass;
    }
    delete next.mcp; // the key is sealed on disk; keep the running MCP settings
    this.setConfig(next, name === 'batchUpdateTunnels' ? tunnelBatchConfigOptions(r, args?.[1]) : undefined);
    log.info(`界面未打开，配置改动（${name}）已直接写入`);
    return r;
  }

  // resume: ids of tunnels to start besides the autoStart ones (first configuration only)
  setConfig(cfg, { resume, startTunnels = true, batchRouteIds, restartRoutes = true } = {}) {
    const old = this.config;
    this.config = {
      sshPrimary:!!cfg.sshPrimary, sshRoutes:Array.isArray(cfg.sshRoutes) ? cfg.sshRoutes : [],
      hosts: Array.isArray(cfg.hosts) ? cfg.hosts : [],
      tunnels: Array.isArray(cfg.tunnels) ? cfg.tunnels : [],
      knownHosts: cfg.knownHosts || {},
      remotes: Array.isArray(cfg.remotes) ? cfg.remotes : [],
      settings: { files: { rateLimitKBps: cleanRateLimit(cfg.settings?.files?.rateLimitKBps) } },
    };
    if (this.remotes) this.remotes.sync();
    if (this.mcp && cfg.mcp) this.mcp.configure(cfg.mcp);
    if (cfg.activity) this.activity.configure(cfg.activity);
    this.sync.apply(this.config.hosts);
    // Hosts whose connection parameters changed get a fresh connection next time. Secrets are
    // left out on purpose: saving a password must not drop a connection that already works.
    const sig = (h) => JSON.stringify([h.host, h.port, h.username, h.auth, h.keyPath, h.jumpHostId, h.agentPath, h.keepalive, h.keepaliveCountMax, h.readyTimeout, h.compress, h.identityFiles, h.identitiesOnly, h.sshTrust, h.sshSource?.unsupported]);
    for (const h of [...old.hosts,...(old.sshRoutes || [])]) {
      const n = this.host(h.id);
      if (!n || sig(n) !== sig(h)) { this.pool.invalidate(h.id); this.rdp?.closeRoute(h.id); }
    }
    // Tunnels: remove, update (restart if running), add.
    const want = new Map(this.config.tunnels.map((t) => [t.id, t]));
    for (const [id, t] of this.tunnels) {
      if (!want.has(id)) { t.stop(); this.tunnels.delete(id); this.traffic.remove(id); }
    }
    const batch = new Set(Array.isArray(batchRouteIds) ? batchRouteIds : []);
    for (const def of this.config.tunnels) {
      const t = this.tunnels.get(def.id);
      if (!t) { this.tunnels.set(def.id, new Tunnel(this, def)); continue; }
      const deferRoute = batch.has(def.id) && (restartRoutes === false || t.status === 'starting');
      t.configure(def, deferRoute);
    }
    const first = !this.configured;
    this.configured = true;
    if (first) {
      this.traffic.keep([...want.keys()]);
      const auto = startTunnels ? this.config.tunnels.filter((d) => d.autoStart || resume?.has(d.id)) : [];
      if (auto.length) log.info(`自动建立 ${auto.length} 条隧道`);
      for (const d of auto) this.tunnels.get(d.id).start({ interactive: false });
    }
    this.dirty = true;
    return { autoStarted: first };
  }

  // ---------- relayed transfers (this core on a remote machine) ----------
  // A folder under the data directory where files coming from / going to the GUI's computer wait
  // for the second leg. Left-overs older than a day are removed.
  _xferDir() {
    if (!this.store) throw new Error('仅远程常驻模式的后台提供中转目录');
    return path.join(this.store.dir, 'xfer');
  }

  _xferPurge() {
    let dir;
    try { dir = this._xferDir(); } catch { return; }
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const n of names) {
      const p = path.join(dir, n);
      try { if (Date.now() - fs.statSync(p).mtimeMs > XFER_KEEP_MS) fs.rmSync(p, { recursive: true, force: true }); } catch {}
    }
  }

  xferPrepare() {
    this._xferPurge();
    const id = crypto.randomBytes(8).toString('hex');
    const dir = path.join(this._xferDir(), id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // the same folder as SFTP / the file page shows it (Windows: /C:/Users/...)
    const shown = process.platform === 'win32' ? `/${dir.replace(/\\/g, '/')}` : dir;
    return { id, dir, path: shown, sep: path.sep };
  }

  xferCleanup(id) {
    if (!/^[0-9a-f]{16}$/.test(String(id))) throw new Error('参数无效');
    fs.rmSync(path.join(this._xferDir(), id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return true;
  }

  // ---------- leases (keep a host connection open while a page uses it) ----------
  async hold(hostId, peer) {
    const c = await this.pool.acquire(hostId, { interactive: true });
    const id = `l${++this.leaseSeq}`;
    this.leases.set(id, c);
    if (peer && peer.leases) peer.leases.add(id);
    return id;
  }

  release(id) {
    const c = this.leases.get(id);
    if (!c) return;
    this.leases.delete(id);
    c.unref();
  }

  // ---------- state ----------
  snapshot() {
    const mem = process.memoryUsage();
    return {
      tunnels: [...this.tunnels.values()].map((t) => t.snapshot()),
      conns: this.pool.list(),
      terms: this.terms.list(),
      jobs: this.files.jobList(),
      remotes: this.remotes ? this.remotes.list() : [],
      mcp: this.mcp ? this.mcp.status() : null,
      core: { pid: process.pid, rss: mem.rss, mem: this.footprint || mem.rss, heap: mem.heapUsed, startedAt: this.startedAt, build: this.build, version: this.version },
    };
  }

  busy() {
    for (const t of this.tunnels.values()) if (t.want) return true;
    return !!this.rdp?.busy() || this.terms.openCount() > 0 || this.files.activeCount() > 0 || this.leases.size > 0 || !!(this.mcp && this.mcp.listening) || this.sync.autos.size > 0;
  }

  _tick() {
    const now = Date.now();
    const gap = now - this.lastTick;
    this.lastTick = now;
    for (const [id, tunnel] of this.tunnels) this.traffic.observe(id, tunnel.stats);
    if (gap > 30000) {
      log.info(`检测到系统休眠约 ${Math.round(gap / 1000)} 秒，检查连接`);
      this.onWake();
    }
    if (this.clients.size && now - (this._footAt || 0) > 15000) {
      // only measured while someone is looking; ~0.1 s of CPU every 15 s
      this._footAt = now;
      footprints([process.pid]).then((m) => {
        if (!m || !m[process.pid]) return;
        if (!this.footprint) this._lastCoreSent = 0; // first sample: send it right away instead of the RSS
        this.footprint = m[process.pid];
      });
    }
    if (this.clients.size) {
      let active = false;
      for (const t of this.tunnels.values()) if (t.stats.active) { active = true; break; }
      if (this.dirty || active || this.files.activeCount()) {
        this.dirty = false;
        const st = this.snapshot();
        const { core, ...rest } = st;
        const key = JSON.stringify(rest);
        if (key !== this.lastState || now - (this._lastCoreSent || 0) > 5000) {
          this.lastState = key;
          this._lastCoreSent = now;
          this.emitEvent('state', st);
        }
      } else if (now - (this._lastCoreSent || 0) > 5000) {
        this._lastCoreSent = now;
        this.emitEvent('state', this.snapshot());
      }
    }
    if (!this.clients.size && !this.busy() && now - this.lastActive > IDLE_EXIT_MS) {
      log.info('没有隧道、会话和界面连接，core 退出');
      this.shutdown();
    }
    if (this.clients.size || this.busy()) this.lastActive = now;
  }

  // After sleep or a network change: probe every live connection, reconnect tunnels now.
  onWake(connections = []) {
    const live = new Set([...connections, ...(this.pool.connections || this.pool.conns.values())]);
    for (const c of live) {
      if (c.state !== 'ready') continue;
      let answered = false;
      const timer = setTimeout(() => {
        if (!answered) { log.warn(`${c.host.name || c.host.host} 唤醒后无响应，重新连接`); try { c.client.destroy(); } catch {} }
      }, 8000);
      try {
        c.client.forwardOut('127.0.0.1', 0, '127.0.0.1', 9, (err, ch) => {
          answered = true; clearTimeout(timer);
          if (ch) ch.close();
        });
      } catch { clearTimeout(timer); }
    }
    for (const t of this.tunnels.values()) t.kick();
  }

  shutdown() {
    clearInterval(this.ticker);
    if (this.mcp) this.mcp.close();
    for (const t of this.tunnels.values()) t.stop();
    this.terms.closeAll();
    this.monitor.stopAll();
    this.tails.closeAll();
    this.sync.stopAll();
    this.rdp?.closeAll();
    this.pool.closeAll();
    setTimeout(() => this.onExit && this.onExit(), 300);
  }

  // ---------- RPC ----------
  async handle(method, params, peer) {
    const tunnel = (id) => { const t = this.tunnels.get(id); if (!t) throw new Error('隧道不存在'); return t; };
    switch (method) {
      case 'config.set':
        if (this.store) throw new Error('常驻模式的后台使用自己的配置');
        return this.setConfig(params.config || {}, { batchRouteIds: params.batchRouteIds, restartRoutes: params.restartRoutes });
      case 'state.get': return this.snapshot();
      case 'logs.get': return log.recent();
      case 'prompt.answer': return this.answer(params);
      case 'net.wake': this.onWake(); return true;
      case 'net.checkPort': return checkPort(params.host || '127.0.0.1', +params.port);
      case 'mcp.status': return this.mcp ? this.mcp.status() : null;
      case 'mcp.activity': return this.mcp ? this.mcp.activity(params.limit) : [];
      case 'mcp.clearActivity': return this.mcp ? this.mcp.clearActivity() : true;

      case 'tunnel.start': {
        const t = tunnel(params.id);
        this._checkTunnelSelection(t, params);
        const p = t.start({ interactive: true, noRetry: false });
        this._saveRunning();
        await p;
        this._saveRunning();
        return t.snapshot();
      }
      case 'tunnel.stop': {
        const t = tunnel(params.id);
        this._checkTunnelSelection(t, params);
        t.stop();
        this._saveRunning();
        return true;
      }
      case 'tunnel.startAll': for (const t of this.tunnels.values()) if (!t.want) t.start({ interactive: false }); this._saveRunning(); return true;
      case 'tunnel.stopAll': for (const t of this.tunnels.values()) t.stop(); this._saveRunning(); return true;

      case 'host.diagnose': return diagnose(this, params.id);
      case 'host.test': {
        const t0 = Date.now();
        const c = await this.pool.acquire(params.id, { interactive: true });
        try {
          const r = await c.exec('uname -a 2>/dev/null || ver', { timeoutMs: 15000 });
          return { ms: Date.now() - t0, info: (r.stdout || r.stderr).trim().split('\n')[0] };
        } finally { c.unref(); }
      }
      case 'host.exec': {
        const c = await this.pool.acquire(params.id, { interactive: true });
        this.activity.add({ kind: 'cmd', hostId: params.id, text: String(params.command || '').slice(0, 2000), source: params.source === 'mcp' ? 'mcp' : 'exec', client: params.agent || undefined });
        try { return await c.exec(params.command, { timeoutMs: (params.timeout || 120) * 1000 }); } finally { c.unref(); }
      }
      case 'host.disconnect': this.pool.closeHost(params.id); return true;
      case 'conn.hold': return this.hold(params.hostId, peer);
      case 'conn.release': this.release(params.id); if (peer && peer.leases) peer.leases.delete(params.id); return true;

      case 'term.open': return this.terms.open({ hostId: params.hostId, cols: params.cols, rows: params.rows, origin: params.origin, agent: params.agent, owner: params.owner, tmux: params.tmux, container: params.container });
      case 'term.cwd': return this.terms.get(params.sid).cwd();
      case 'term.tmuxList': return this.terms.tmuxList(params.hostId);
      case 'term.tmuxKill': return this.terms.tmuxKill(params.hostId, params.name);
      case 'term.write': this.terms.get(params.sid).write(params.data, params.encoding, { source: params.source, agent: params.agent, allowSwitch: !!params.allowSwitch }); return true;
      case 'term.read': {
        const t = this.terms.get(params.sid);
        if (params.peek) return { cursor: t.total, status: t.status, alt: t.alt, screen: t.screenLine().slice(-300) };
        return t.read(params.since, params.max);
      }
      case 'term.resize': this.terms.get(params.sid).resize(params.cols, params.rows); return true;
      case 'term.close': this.terms.dismiss(params.sid); return true;
      case 'term.backlog': return this.terms.get(params.sid).backlog();
      case 'routes.list': case 'routes.add': case 'routes.enable': case 'routes.disable': case 'routes.remove': return (this.routes ||= new (require('./routes').Routes)(this)).handle(method, params);
      case 'ports.list': return this.ports.list(params.hostId, { sudo: params.sudo === true, confirmed: params.confirmed === true });
      case 'sftp.home': return this.files.home(params.hostId);
      case 'sftp.list': return this.files.list(params.hostId, params.path, sudoOpt(params));
      case 'sftp.mkdir': return this.files.mkdir(params.hostId, params.path, sudoOpt(params));
      case 'sftp.rename': return this.files.rename(params.hostId, params.from, params.to, sudoOpt(params));
      case 'sftp.remove': return this.files.remove(params.hostId, params.paths, sudoOpt(params));
      case 'sftp.readText': return this.files.readText(params.hostId, params.path, Math.min(+params.max || 512 * 1024, 8 * 1024 * 1024), sudoOpt(params));
      case 'sftp.readTextForEdit': return this.files.readTextForEdit(params.hostId, params.path, { sudo: params.sudo === true });
      case 'sftp.writeText': return this.files.writeText(params.hostId, params.path, params.text, {
        expectedMtime: params.expectedMtime, expectedSize: params.expectedSize, expectedRevision: params.expectedRevision,
        force: params.force === true, sudo: params.sudo === true, confirmed: params.confirmed === true,
      });
      case 'sftp.readBytes': return this.files.readBytes(params.hostId, params.path, params.max, sudoOpt(params));
      case 'sftp.stat': return this.files.stat(params.hostId, params.path, sudoOpt(params));
      case 'sftp.hash': return this.files.hash(params.hostId, params.path, sudoOpt(params));
      case 'sftp.chmod': return this.files.chmod(params.hostId, params.path, params.mode, !!params.recursive, sudoOpt(params));
      case 'sftp.extract': return this.files.extract(params.hostId, params.path, params.dest, sudoOpt(params));
      case 'sftp.usage': return this.files.usage(params.hostId, params.path, sudoOpt(params));
      case 'sftp.getFile': return this.files.getFile(params.hostId, params.path, params.local, sudoOpt(params));
      case 'sftp.putFile': return this.files.putFile(params.hostId, params.local, params.path, { ...sudoOpt(params), source: params.source });
      case 'sftp.download': return this.files.download(params.hostId, params.paths, params.localDir, { relay: !!params.relay, ...xferOpt(params) });
      case 'sftp.upload': return this.files.upload(params.hostId, params.paths, params.remoteDir, { relay: !!params.relay, noClobber: params.noClobber === true, ...xferOpt(params) });
      case 'sftp.copy': return this.files.copy(params.hostId, params.paths, params.toHostId, params.toDir, xferOpt(params));
      case 'sftp.agentArchive': return this.agentCopies.archive(params);
      case 'sftp.agentCopy': return this.agentCopies.start(params);
      case 'sftp.agentCopyStatus': return this.agentCopies.status(params);
      case 'sftp.agentCopyResume': return this.agentCopies.resume(params);
      case 'sftp.resume': return this.files.resume(params.id);
      case 'sftp.counts': return this.files.counts(params.hostId, params.path, sudoOpt(params));
      case 'sftp.du': return this.files.du(params.hostId, params.path, sudoOpt(params));
      case 'mon.watch': return this.monitor.watch(params.hostId, params.interval, peer);
      case 'mon.unwatch': return this.monitor.unwatch(params.id);
      case 'mon.interval': return this.monitor.setInterval(params.hostId, params.interval);
      case 'mon.snapshot': return this.monitor.snapshot(params.hostId);
      case 'mon.info': return this.monitor.info(params.hostId, !!params.fresh);
      case 'jobs.start': return this.bgjobs.start(params.hostId, { cmd: params.cmd, cwd: params.cwd, name: params.name });
      case 'jobs.list': return this.bgjobs.list(params.hostId);
      case 'jobs.log': return this.bgjobs.log(params.hostId, params.id, params.bytes);
      case 'jobs.stop': return this.bgjobs.stop(params.hostId, params.id);
      case 'jobs.remove': return this.bgjobs.remove(params.hostId, params.id);
      case 'cron.preview': return previewCron(params);
      case 'cron.list': return this.crontabs.list(params.hostId, params);
      case 'cron.change': return this.crontabs.change(params.hostId, params);
      case 'services.list': return this.services.list(params.hostId, params);
      case 'services.action': return this.services.action(params.hostId, params);
      case 'journal.open': {
        const sudo = params.sudo === true;
        const journal = validateJournal(params.unit, params.scope, sudo, params.confirmed);
        return this.tails.open(params.hostId, '', { journal, lines: params.lines, sudo }, peer);
      }
      case 'tail.open': return this.tails.open(params.hostId, params.path, { lines: params.lines, sudo: !!params.sudo, container: params.container, timestamps: !!params.timestamps }, peer);
      case 'docker.list': return this.docker.list(params.hostId, { sudo: !!params.sudo, stats: !!params.stats });
      case 'docker.inspect': return this.docker.inspect(params.hostId, params.id, { sudo: !!params.sudo, reveal: !!params.reveal });
      case 'docker.top': return this.docker.top(params.hostId, params.id, { sudo: !!params.sudo });
      case 'docker.action': return this.docker.action(params.hostId, params.ids, params.action, { sudo: !!params.sudo, force: !!params.force, source: params.source, agent: params.agent });
      case 'docker.logs': return this.docker.logs(params.hostId, params.id, { sudo: !!params.sudo, lines: params.lines, since: params.since, timestamps: !!params.timestamps });
      case 'docker.images': return this.docker.images(params.hostId, { sudo: !!params.sudo, df: params.df !== false });
      case 'docker.rmi': return this.docker.removeImages(params.hostId, params.refs, { sudo: !!params.sudo, source: params.source, agent: params.agent });
      case 'tail.close': return this.tails.close(params.id);
      case 'sync.plan': return this.sync.plan(params);
      case 'sync.run': return this.sync.run(params.planId);
      case 'xfer.prepare': return this.xferPrepare();
      case 'xfer.cleanup': return this.xferCleanup(params.id);

      case 'activity.list': return this.activity.list(params);
      case 'activity.clear': return this.activity.clear();
      case 'sftp.cancel': this.files.cancel(params.id); return true;
      case 'sftp.clear': this.files.clearFinished(); return true;

      case 'keys.authorized': return authKeys.listAuthorized(this, params.hostId);
      case 'keys.revoke': return authKeys.revokeAuthorized(this, params.hostId, params);
      case 'keys.publicFiles': return authKeys.publicFiles(this, params.hostId);
      case 'keys.list': return keys.list();
      case 'keys.generate': return keys.generate(params);
      case 'keys.copyId': return keys.copyId(this, params.hostId, params.publicKey);
      case 'keys.setup': return keys.setup(this, params.hostId, { keyPath: params.keyPath, generate: !!params.generate });

      case 'traffic.history':
      case 'traffic.clear': {
        const t = this.tunnels.get(params.id);
        if (!t) throw new Error('隧道不存在');
        this.traffic.observe(t.id, t.stats);
        return method === 'traffic.clear' ? this.traffic.clear(t.id) : this.traffic.query(t.id, params.hours);
      }
      case 'traffic.display':
        return Object.fromEntries([...this.tunnels].map(([id, t]) => {
          this.traffic.observe(id, t.stats);
          return [id, this.traffic.display(id)];
        }));
      case 'core.info': return { pid: process.pid, build: this.build, version: this.version, platform: os.platform(), persistent: !!this.store, features: this.features };
      default:
        if (method.startsWith('cfg.')) return this._cfgCall(method.slice(4), params);
        if (method.startsWith('remote.') && this.remotes) return this.remotes.handle(method.slice(7), params, peer);
        return handleV7Rpc(this, method, params, peer);
      case 'core.shutdown': setTimeout(() => this.shutdown(), 50); return true;
    }
  }
}

module.exports = { Engine };
