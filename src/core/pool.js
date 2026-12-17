'use strict';
// SSH connection pool: one ssh2 Client per default host route or explicit route prefix.
// Handles jump hosts, authentication (agent, keys, password,
// keyboard-interactive, with prompts routed to the GUI) and host-key verification.
const { Client, utils } = require('ssh2');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const log = require('./log');
const knownHosts = require('./knownhosts');
const { sshDir, mapSshPath } = require('../shared/ssh-locations');

const LINGER_MS = 8000;
const MAX_JUMP_DEPTH = 6;

function routePlan(host, key, parent, exclusive = false) {
  return { host, key, parent, exclusive, path: [...(parent?.path || []), host.id] };
}

function defaultAgent() {
  if (process.platform === 'win32') return '\\\\.\\pipe\\openssh-ssh-agent';
  return process.env.SSH_AUTH_SOCK || null;
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return mapSshPath(path.join(os.homedir(), p.slice(2)));
  return mapSshPath(p);
}

function defaultKeyFiles() {
  const dir = sshDir();
  return ['id_ed25519', 'id_ecdsa', 'id_rsa'].map((n) => mapSshPath(path.join(dir, n))).filter((f) => fs.existsSync(f));
}

function friendlyError(err, host) {
  const m = String((err && err.message) || err);
  const where = `${host.host}:${host.port || 22}`;
  let msg = m;
  if (err && err.code === 'ECONNREFUSED') msg = `连接被拒绝（${where}）：端口未开放或 sshd 未运行`;
  else if (err && err.code === 'ENOTFOUND') msg = `无法解析主机名 ${host.host}`;
  else if (err && (err.code === 'EHOSTUNREACH' || err.code === 'ENETUNREACH'))
    msg = `主机不可达（${where}）` + (process.platform === 'darwin' ? '。局域网或 ZeroTier 地址需在"系统设置 → 隐私与安全性 → 本地网络"中允许 Soleil' : '');
  else if (err && err.code === 'ETIMEDOUT') msg = `连接超时（${where}）`;
  else if (/Timed out while waiting for handshake/.test(m)) msg = `握手超时（${where}）`;
  else if (/All configured authentication methods failed/.test(m)) msg = `认证失败（${host.username || ''}@${where}）：密钥和密码均未通过`;
  else if (err && err.code === 'ECONNRESET') msg = `连接被重置（${where}）`;
  const e = new Error(msg);
  e.code = err && err.code;
  e.level = err && err.level;
  return e;
}

class AuthPlan {
  constructor(engine, conn, ctx) {
    this.engine = engine;
    this.conn = conn;
    this.host = conn.host;
    this.ctx = ctx;
    this.queue = null;
    this.remember = null; // secret to persist once auth succeeds
    this.username = this.host.username || os.userInfo().username;
    this.passwordTried = false;
    this.problem = null;
    this.used = new Set();
    this.current = null;
    this.partialUnknown = false;
  }

  build() {
    const h = this.host;
    const mode = h.auth || 'auto';
    const q = [];
    if ((mode === 'auto' || mode === 'agent') && !h.identitiesOnly && !/^none$/i.test(h.agentPath || '')) {
      const agent = h.agentPath || defaultAgent();
      if (agent) q.push({ kind: 'agent', agent });
    }
    if (mode === 'auto' || mode === 'key') {
      if (h.privateKey) q.push({ kind: 'key', material: h.privateKey });
      const files = h.identityFiles || (h.keyPath ? [expandHome(h.keyPath)] : (mode === 'auto' && !h.privateKey ? defaultKeyFiles() : []));
      for (const f of files) q.push({ kind: 'key', file: mapSshPath(f) });
    }
    if (mode === 'auto' || mode === 'password') {
      q.push({ kind: 'kbd' });
      q.push({ kind: 'password' });
    }
    this.queue = q;
  }

  async getPassword() {
    if (this.host.password) return this.host.password;
    if (this._askedPassword !== undefined) return this._askedPassword;
    if (!this.ctx.interactive || !this.engine.hasClients()) { this.problem = 'missing-password'; this._askedPassword = null; return null; }
    const ans = await this.engine.ask({
      kind: 'password', hostId: this.host.id,
      title: `登录 ${this.host.name || this.host.host}`,
      message: `${this.username}@${this.host.host} 的密码`,
      canRemember: true,
    });
    this._askedPassword = ans && typeof ans.value === 'string' ? ans.value : null;
    if (this._askedPassword !== null && ans.remember) this.remember = { field: 'password', value: this._askedPassword };
    return this._askedPassword;
  }

  async loadKey(file, material) {
    let data = material;
    if (data === undefined) {
      try { data = fs.readFileSync(file); } catch (e) { this.problem = 'unreadable-key'; if (!this.ctx.diagnostic) log.warn(`读取私钥失败 ${file}: ${e.message}`); return null; }
    }
    const label = file || '已导入私钥';
    let parsed = utils.parseKey(data);
    if (!(parsed instanceof Error)) return { key: data };
    if (!/encrypted|passphrase/i.test(parsed.message)) { this.problem = 'unreadable-key'; if (!this.ctx.diagnostic) log.warn(file ? `无法解析私钥 ${file}: ${parsed.message}` : '无法解析已导入私钥'); return null; }
    const tryPass = (p) => !(utils.parseKey(data, p) instanceof Error);
    if (this.host.passphrase && tryPass(this.host.passphrase)) return { key: data, passphrase: this.host.passphrase };
    if (!this.ctx.interactive || !this.engine.hasClients()) { this.problem = 'key-passphrase'; if (!this.ctx.diagnostic) log.warn(`私钥 ${label} 有口令，后台连接时无法输入`); return null; }
    for (let i = 0; i < 3; i++) {
      const ans = await this.engine.ask({
        kind: 'passphrase', hostId: this.host.id,
        title: '私钥口令',
        message: `${label} 的口令${i ? '（口令错误）' : ''}`,
        canRemember: true,
      });
      if (!ans || typeof ans.value !== 'string') return null;
      if (tryPass(ans.value)) {
        if (ans.remember) this.remember = { field: 'passphrase', value: ans.value };
        return { key: data, passphrase: ans.value };
      }
    }
    return null;
  }

  // ssh2 authHandler: (methodsLeft, partialSuccess, cb)
  handler = (methodsLeft, partial, cb) => {
    if (partial && this.current?.fingerprint) this.used.add(this.current.fingerprint);
    if (partial && this.current?.method === 'agent') this.partialUnknown = true;
    this.next(methodsLeft).then((attempt) => {
      this.current = null;
      if (attempt) {
        this.current = { method: attempt.type };
        if (attempt.type === 'publickey') {
          const parsed = utils.parseKey(attempt.key, attempt.passphrase);
          const key = Array.isArray(parsed) ? parsed[0] : parsed;
          if (key && !(key instanceof Error)) this.current.fingerprint = knownHosts.fingerprint(key.getPublicSSH());
        }
      }
      cb(attempt);
    }).catch((err) => { log.warn('认证过程出错：' + err.message); cb(false); });
  };

  authentication() {
    const method = this.current?.method;
    const fingerprints = [...this.used];
    if (this.current?.fingerprint) fingerprints.push(this.current.fingerprint);
    return { method, fingerprints, uncertain: this.partialUnknown };
  }

  async next(methodsLeft) {
    if (!this.queue) this.build();
    const allowed = (t) => !methodsLeft || methodsLeft.includes(t);
    while (this.queue.length) {
      const it = this.queue.shift();
      const username = this.username;
      if (it.kind === 'agent' && allowed('publickey')) return { type: 'agent', username, agent: it.agent };
      if (it.kind === 'key' && allowed('publickey')) {
        const k = await this.loadKey(it.file, it.material);
        if (k) return { type: 'publickey', username, key: k.key, passphrase: k.passphrase };
      }
      if (it.kind === 'kbd' && allowed('keyboard-interactive')) {
        return {
          type: 'keyboard-interactive', username,
          prompt: (name, instructions, _lang, prompts, finish) => this.kbd(name, instructions, prompts).then(finish, () => finish([])),
        };
      }
      if (it.kind === 'password' && allowed('password')) {
        const pw = await this.getPassword();
        if (pw !== null) { this.passwordTried = true; return { type: 'password', username, password: pw }; }
      }
    }
    return false;
  }

  async kbd(name, instructions, prompts) {
    if (!prompts.length) return [];
    if (prompts.length === 1 && !prompts[0].echo && /password|密码/i.test(prompts[0].prompt)) {
      const pw = await this.getPassword();
      if (pw !== null) return [pw];
      return [];
    }
    if (!this.ctx.interactive || !this.engine.hasClients()) return [];
    const ans = await this.engine.ask({
      kind: 'kbd', hostId: this.host.id,
      title: name || `登录 ${this.host.name || this.host.host}`,
      message: instructions || '',
      prompts: prompts.map((p) => ({ prompt: p.prompt, echo: !!p.echo })),
    });
    return ans && Array.isArray(ans.values) ? ans.values : [];
  }
}

class Conn extends EventEmitter {
  constructor(pool, plan, key = plan.key) {
    super();
    this.setMaxListeners(200);
    this.pool = pool;
    this.engine = pool.engine;
    this.plan = plan;
    this.key = key;
    this.host = plan.host;
    this.id = this.host.id;
    this.client = null;
    this.state = 'idle';
    this.refs = 0;
    this.jump = null;
    this.remoteForwards = new Map();
    this.sftpP = null;
    this.readyP = null;
    this.lingerTimer = null;
    this.endTimer = null;
    this.closing = false;
    this.hostKeyError = null;
    this.connectedAt = 0;
    this._onJumpClose = () => this.end();
  }

  ref() { this.refs++; clearTimeout(this.lingerTimer); this.lingerTimer = null; }

  unref() {
    this.refs = Math.max(0, this.refs - 1);
    if (this.refs === 0 && !this.closing && this.state !== 'closed') {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = setTimeout(() => { if (this.refs === 0) this.end(); }, LINGER_MS);
    }
  }

  end() {
    if (this.closing || this.state === 'closed') return;
    this.closing = true;
    if (!this.client) { this._onClose(); return; }
    this.endTimer = setTimeout(() => {
      try { this.client.destroy(); } catch {}
      this._onClose();
    }, 2000);
    try { this.client.end(); } catch { this._onClose(); }
  }

  ready(ctx) {
    if (this.closing || this.state === 'closed') return Promise.reject(new Error('SSH 连接已关闭'));
    if (this.state === 'ready') return Promise.resolve(this);
    if (this.state === 'connecting') return this.readyP;
    this.state = 'connecting';
    this.readyP = this._connect(ctx).catch((err) => {
      try { this.client?.destroy(); } catch {}
      this._onClose(err);
      throw err;
    });
    return this.readyP;
  }

  async _connect(ctx) {
    const h = this.host;
    const blockers = h.sshSource?.unsupported?.filter(name => name.toLowerCase() !== 'controlmaster');
    if (blockers?.length) throw new Error('含不支持项：'+blockers.join('、')+'。请使用系统终端执行 ssh '+h.alias);
    const port = h.port || 22;
    let sock;
    if (this.plan.parent) {
      const jump = await this.pool._acquire(this.plan.parent, ctx);
      if (this.closing) { jump.unref(); throw new Error('SSH 连接已关闭'); }
      this.jump = jump;
      jump.once('close', this._onJumpClose);
      try { sock = await jump.dial(h.host, port); }
      catch (err) { throw new Error(`经跳板机 ${jump.host.name || jump.host.host} 连接失败：${err.message}`); }
      if (this.closing) { sock.destroy(); throw new Error('SSH 连接已关闭'); }
    }
    const auth = new AuthPlan(this.engine, this, ctx);
    const client = new Client();
    this.client = client;
    log.info(`连接 ${h.name || h.host}（${auth.username}@${h.host}:${port}${this.jump ? '，经跳板机 ' + (this.jump.host.name || this.jump.host.host) : ''}）`);
    return new Promise((resolve, reject) => {
      let settled = false;
      client.on('ready', () => {
        if (this.closing) { settled = true; reject(new Error('SSH 连接已关闭')); return; }
        settled = true;
        this.state = 'ready';
        this.connectedAt = Date.now();
        this.authentication = auth.authentication();
        log.info(`已连接 ${h.name || h.host}`);
        if (auth.remember && (!h.id.startsWith('ssh-route-') || h.credentialId)) this.engine.emitEvent('secret.remember', { hostId: h.credentialId || h.id, field: auth.remember.field, value: auth.remember.value });
        this.engine.touchState();
        resolve(this);
      });
      client.on('error', (err) => {
        const e = this.hostKeyError || friendlyError(err, h);
        if (!settled) { settled = true; reject(e); }
        else { this.lastError = e; log.warn(`${h.name || h.host} 连接出错：${e.message}`); }
      });
      client.on('close', () => {
        if (!settled) { settled = true; reject(this.hostKeyError || new Error(`连接 ${h.host}:${port} 时被关闭`)); }
        this._onClose(this.lastError);
      });
      client.on('tcp connection', (info, accept, rejectConn) => {
        const handler = this.remoteForwards.get(info.destPort);
        if (handler) handler(info, accept, rejectConn); else rejectConn();
      });
      const cfg = {
        host: h.host,
        port,
        username: auth.username,
        readyTimeout: (h.readyTimeout ?? 20) * 1000,
        keepaliveInterval: (h.keepalive === 0 ? 0 : (h.keepalive || 20)) * 1000,
        keepaliveCountMax: h.keepaliveCountMax ?? 3,
        hostVerifier: (key, verify) => {
          this._verifyHostKey(key, ctx).then(verify, (err) => { this.hostKeyError = err; verify(false); });
        },
        authHandler: auth.handler,
      };
      if (sock) cfg.sock = sock;
      if (h.compress) cfg.compress = true;
      try {
        client.connect(cfg);
        // SSH packets often leave in more than one write; with Nagle on, each request then waits
        // for the server's delayed ACK (40 ms on Linux), which made SFTP calls 80 ms each.
        client.setNoDelay(true);
      } catch (err) {
        settled = true;
        sock?.destroy();
        reject(friendlyError(err, h));
      }
    });
  }

  async _verifyHostKey(blob, ctx) {
    const h = this.host;
    const port = h.port || 22;
    const type = knownHosts.keyTypeOf(blob);
    const b64 = blob.toString('base64');
    const fp = knownHosts.fingerprint(blob);
    const id = `${h.host}:${port}`;
    const saved = this.engine.knownHost(id);
    if (!h.sshTrust && saved?.key === b64) return true;
    const res = knownHosts.check(h.host, port, type, b64, h.sshTrust?.files, h.sshTrust?.portableRoot);
    if (res.status === 'revoked') { this.hostKeyError = new Error(id+' 的主机密钥已在 known_hosts 中被吊销'); return false; }
    if (res.status === 'mismatch' || saved && saved.type === type && saved.key !== b64) {
      const source = res.status === 'mismatch' ? res.file : '已保存的配置';
      this.hostKeyError = new Error('⚠ '+id+' 的主机密钥与'+source+'中的记录不一致（当前 '+fp+'），请核对服务器身份后再连接');
      this.engine.emitEvent('hostkey.mismatch', { hostId:h.id, id, fingerprint:fp, type });
      return false;
    }
    if (res.status === 'match') return true;
    if (h.sshTrust && saved?.key === b64) { knownHosts.append(h,type,b64); return true; }
    if (h.sshTrust?.requireKnown) {
      this.hostKeyError = new Error(id+' 的主机密钥尚未记录，StrictHostKeyChecking yes 要求先核对并加入 known_hosts');
      return false;
    }
    if (!ctx.interactive || !this.engine.hasClients()) {
      this.hostKeyError = new Error(`${id} 的主机密钥尚未确认（${fp}），请先在界面中手动连接一次`);
      return false;
    }
    const ans = await this.engine.ask({ kind: 'hostkey', hostId: h.id, host: h.host, port, keyType: type, fingerprint: fp });
    if (ans && ans.accept) {
      if (h.sshTrust) {
        knownHosts.append(h,type,b64);
        if (this.engine.store) this.engine.emitEvent('cfg.changed', this.engine.store.forRenderer());
        this.engine.emitEvent('knownhost.changed', { hostId:h.id });
      } else this.engine.addKnownHost(id, { type, key: b64, fingerprint: fp, added: Date.now() });
      return true;
    }
    this.hostKeyError = new Error('已拒绝该主机密钥');
    return false;
  }

  _onClose(err) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.closing = true;
    clearTimeout(this.lingerTimer);
    clearTimeout(this.endTimer);
    if (this.pool.conns.get(this.key) === this) this.pool.conns.delete(this.key);
    this.pool.connections.delete(this);
    if (this.jump) {
      const jump = this.jump;
      this.jump = null;
      jump.removeListener('close', this._onJumpClose);
      jump.unref();
    }
    this.sftpP = null;
    this.remoteForwards.clear();
    if (this.connectedAt) log.info(`已断开 ${this.host.name || this.host.host}${err ? '：' + err.message : ''}`);
    this.emit('close', err);
    this.engine.touchState();
  }

  dial(host, port, srcIP = '127.0.0.1', srcPort = 0) {
    return new Promise((resolve, reject) => {
      if (this.closing || this.state !== 'ready') { reject(new Error('SSH 连接未就绪')); return; }
      this.client.forwardOut(srcIP, srcPort, host, port, (err, ch) => {
        if (err) reject(new Error(`${host}:${port} ${err.message}`)); else resolve(ch);
      });
    });
  }

  forwardIn(bindHost, bindPort, handler) {
    return new Promise((resolve, reject) => {
      this.client.forwardIn(bindHost, bindPort, (err, port) => {
        if (err) { reject(new Error(`远端无法监听 ${bindHost}:${bindPort}（${err.message}）`)); return; }
        const actual = port || bindPort;
        this.remoteForwards.set(actual, handler);
        resolve(actual);
      });
    });
  }

  unforwardIn(bindHost, port) {
    this.remoteForwards.delete(port);
    if (this.state !== 'ready') return;
    try { this.client.unforwardIn(bindHost, port, () => {}); } catch {}
  }

  sftp() {
    if (this.sftpP) return this.sftpP;
    this.sftpP = new Promise((resolve, reject) => {
      this.client.sftp((err, s) => {
        if (err) {
          this.sftpP = null;
          // the server runs commands but has no sftp-server (not installed, or disabled)
          if (/establishing SFTP session|Unable to start subsystem/i.test(err.message)) {
            reject(Object.assign(new Error(`远程主机未提供 SFTP 服务（${err.message}）`), { code: 'NO_SFTP' }));
          } else reject(err);
          return;
        }
        s.on('close', () => { this.sftpP = null; });
        resolve(s);
      });
    });
    return this.sftpP;
  }

  // input: a Buffer or a readable stream sent to the command's stdin, then EOF.
  exec(command, { timeoutMs = 120000, maxBytes = 2 * 1024 * 1024, input = null } = {}) {
    return new Promise((resolve, reject) => {
      this.client.exec(command, (err, stream) => {
        if (err) { if (input && input.destroy) input.destroy(); reject(err); return; }
        const out = []; const errs = []; let size = 0; let truncated = false; let timedOut = false;
        const take = (arr) => (d) => { if (size + d.length > maxBytes) { truncated = true; return; } size += d.length; arr.push(d); };
        const timer = setTimeout(() => { truncated = true; timedOut = true; stream.close(); }, timeoutMs);
        stream.on('data', take(out));
        stream.stderr.on('data', take(errs));
        stream.on('error', () => {}); // e.g. writing stdin after the command already exited
        if (Buffer.isBuffer(input)) stream.end(input);
        else if (input) {
          input.on('error', () => stream.close());
          input.pipe(stream);
        }
        stream.on('close', (code, signal) => {
          clearTimeout(timer);
          if (input && input.unpipe) { input.unpipe(stream); input.destroy(); }
          resolve({ code, signal, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errs).toString('utf8'), truncated, timedOut });
        });
      });
    });
  }
}

class Pool {
  constructor(engine) {
    this.engine = engine;
    this.conns = new Map();
    this.connections = new Set();
  }

  _host(hostId) {
    const host = this.engine.host(hostId);
    if (!host) throw new Error('主机不存在（可能已被删除）');
    return host;
  }

  _legacyPlan(host, seen = new Set()) {
    if (seen.has(host.id)) throw new Error('跳板机配置存在循环引用');
    if (!host.jumpHostId) return routePlan(host, host.id, null);
    if (seen.size >= MAX_JUMP_DEPTH) throw new Error('跳板机层级过多');
    seen.add(host.id);
    return routePlan(host, host.id, this._legacyPlan(this._host(host.jumpHostId), seen));
  }

  // The default route follows the saved host's jumpHostId chain and keeps its host ID key.
  async acquire(hostId, ctx = {}) {
    return this._acquire(this._legacyPlan(this._host(hostId)), ctx);
  }

  // An explicit route overrides each host's default jump. Its direct first hop can
  // share the plain host key only when that default is also direct.
  async acquireRoute(hostIds, ctx = {}) {
    if (!Array.isArray(hostIds) || !hostIds.length || hostIds.length > MAX_JUMP_DEPTH ||
        [...hostIds].some((id) => typeof id !== 'string' || !id.trim())) throw new Error('中转链须包含 1–6 台主机');
    if (new Set(hostIds).size !== hostIds.length) throw new Error('中转链不能包含重复主机');
    let plan = null;
    const prefix = [];
    for (const id of hostIds) {
      const host = this._host(id);
      prefix.push(id.replace(/%/g, '%25').replace(/>/g, '%3E'));
      const exclusive = prefix.length > 1 || !!host.jumpHostId;
      const key = !exclusive ? id : prefix.length === 1 ? '>' + prefix[0] : prefix.join('>');
      plan = routePlan(host, key, plan, exclusive);
    }
    return this._acquire(plan, ctx);
  }

  async _acquire(plan, ctx) {
    let key = plan.key;
    let c = this.conns.get(key);
    if (plan.exclusive && (!c || !c.plan.exclusive)) {
      // Imported host IDs may contain separators. Keep the legacy ID usable as-is.
      c = [...this.conns.values()].find((entry) => entry.plan.exclusive && entry.plan.key === key);
      if (c) key = c.key;
      else if (this.engine.host(key)) key = Symbol(key);
    } else if (!plan.exclusive && c?.plan.exclusive) {
      this.conns.delete(key);
      c.key = Symbol(key);
      this.conns.set(c.key, c);
      c = null;
    }
    if (c?.closing) c = null;
    if (!c) {
      c = new Conn(this, plan, key);
      this.conns.set(key, c);
      this.connections.add(c);
    }
    c.ref();
    try {
      await c.ready(ctx);
      if (c.closing) throw new Error('SSH 连接已关闭');
      return c;
    } catch (err) {
      c.unref();
      throw err;
    }
  }

  // Log in once with a changed copy of a saved host (not shared, closed right away), to check
  // settings before they are saved.
  async probe(host, ctx = {}, withConn) {
    const c = new Conn(this, this._legacyPlan(host));
    this.connections.add(c);
    try {
      await c.ready(ctx);
      return withConn ? await withConn(c) : true;
    } finally { c.end(); }
  }

  // Host definition changed: new users get a fresh connection, existing ones keep theirs.
  invalidate(hostId) {
    for (const [key, c] of this.conns) {
      if (!c.plan.path.includes(hostId)) continue;
      this.conns.delete(key);
      if (c.refs === 0) c.end();
    }
  }

  closeHost(hostId) {
    for (const c of this.connections) if (c.plan.path.includes(hostId)) c.end();
  }

  list() {
    return [...this.conns.values()].map((c) => ({ hostId: c.id, state: c.state, refs: c.refs, since: c.connectedAt }));
  }

  closeAll() { for (const c of this.connections) c.end(); }
}

module.exports = { Pool, expandHome, AuthPlan, MAX_JUMP_DEPTH };
