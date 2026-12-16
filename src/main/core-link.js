'use strict';
// Finds or starts the core process and keeps an authenticated connection to it.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { Peer } = require('../shared/rpc');
const {
  corePaths, newSocketPath, savedSocketPath, savedLegacySocket, requireLegacyCoreStopped, legacyCoreRunning,
  connectCoreSocket, verifyCoreSocket, readCoreInfo, writeCoreInfo,
} = require('../shared/paths');

const CORE_ENTRY = path.join(__dirname, '..', 'core', 'index.js');

// Hash of the core sources: a GUI only talks to a core built from the same code.
function coreBuildId(version) {
  const h = crypto.createHash('sha1').update(version);
  for (const dir of [path.join(__dirname, '..', 'core'), path.join(__dirname, '..', 'shared')]) {
    for (const f of fs.readdirSync(dir).sort()) if (f.endsWith('.js')) h.update(f).update(fs.readFileSync(path.join(dir, f)));
  }
  return h.digest('hex').slice(0, 12);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function waitForReady(child, sock) {
  return new Promise((resolve, reject) => {
    function done(err, message) {
      clearTimeout(timeout);
      child.removeListener('error', failed);
      child.removeListener('exit', exited);
      child.removeListener('disconnect', exited);
      child.removeListener('message', ready);
      if (err) reject(err);
      else resolve(message);
    }
    const failed = () => done(new Error('无法启动 core 进程'));
    const exited = () => done(new Error('core 未能监听 IPC 地址，进程已退出'));
    const ready = (message) => {
      if (message?.ready !== true || message.sock !== sock || (process.platform !== 'win32' && typeof message.identity !== 'string')) return;
      done(null, message);
    };
    const timeout = setTimeout(() => done(new Error('core 进程启动超时（详见日志目录中的 core.log）')), 12000);
    child.once('exit', exited);
    child.once('disconnect', exited);
    child.once('error', failed);
    child.on('message', ready);
  });
}

async function authenticate(sock, token, requireProof, check = () => {}) {
  try {
    if (requireProof && !(await verifyCoreSocket(sock, token))) throw new Error('核心 IPC 身份校验失败');
    check();
    const peer = new Peer(sock);
    peer.on('sockerror', () => {});
    const hello = await peer.call('hello', { token, client: 'gui' }, 5000);
    return { peer, hello };
  } catch (err) {
    sock.destroy();
    throw err;
  }
}

class CoreLink extends EventEmitter {
  constructor({ userData, version }) {
    super();
    this.paths = corePaths(userData);
    this.userData = userData;
    this.version = version;
    this.build = coreBuildId(version);
    this.peer = null;
    /** @type {Promise<unknown> | null} */
    this.gate = null;
    this.info = null;
    this.stopping = false;
    this.connecting = null;
    this.requestHandler = null; // requests the core sends us (gui.cfg: a config change from an MCP client)
  }

  get connected() { return !!(this.peer && !this.peer.closed); }

  // Connect to a running core with the right build, or start one. Returns hello info.
  ensure() {
    if (this.connected) return Promise.resolve(this.info);
    if (!this.connecting) this.connecting = this._ensure().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async _ensure() {
    const saved = readCoreInfo(this.paths.info);
    const history = savedLegacySocket(this.paths, saved);
    if (history?.pipe) await requireLegacyCoreStopped(history);
    const legacy = history?.temp;
    const address = history && !history.pipe ? history.sock : savedSocketPath(this.paths, saved);
    if (address) {
      const sock = await connectCoreSocket(address, { legacy, strict: !!history }).catch((err) => {
        if (history) throw legacyCoreRunning(false);
        throw err;
      });
      if (sock) {
        const session = await authenticate(sock, saved.token, this.paths.pipePrefix || saved.proof === true).catch(() => null);
        if (session?.hello?.build === this.build) return this._attach(session);
        if (session) {
          // Old core from a different build: ask it to leave, then start ours.
          await session.peer.call('core.shutdown', {}, 3000).catch(() => {});
          session.peer.close();
          if (history) await this._waitGone(address, legacy).catch(() => { throw legacyCoreRunning(false); });
          else await this._waitGone(address, legacy);
        } else if (history) throw legacyCoreRunning(false);
      }
    }
    return this._spawnAndAttach();
  }

  async _waitGone(address, legacy) {
    for (let i = 0; i < 40; i++) {
      const socket = await connectCoreSocket(address, { timeoutMs: 300, legacy, strict: true });
      if (!socket) return;
      socket.destroy();
      await sleep(100);
    }
    throw new Error('旧 core 仍在运行，请退出后重试');
  }

  async _spawnAndAttach() {
    const token = crypto.randomBytes(24).toString('hex');
    const address = newSocketPath(this.paths);
    const args = ['--optimize-for-size', '--max-old-space-size=192', CORE_ENTRY];
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        SSHDECK_SOCK: address,
        SSHDECK_TOKEN: token,
        SSHDECK_BUILD: this.build,
        SSHDECK_VERSION: this.version,
        SSHDECK_LOGDIR: this.paths.logDir,
        SSHDECK_CFGDIR: this.userData,
      },
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    });
    // Keep a listener while the child and IPC channel are being torn down.
    child.on('error', () => {});
    const checkChild = () => {
      if (!child.connected || child.exitCode !== null || child.signalCode !== null) throw new Error('core 进程在连接前退出');
    };
    let socket;
    try {
      const { identity } = await waitForReady(child, address);
      checkChild();
      socket = await connectCoreSocket(address, { identity });
      if (!socket) throw new Error('无法连接刚启动的 core 进程');
      const session = await authenticate(socket, token, true, checkChild);
      if (session.hello?.pid !== child.pid || session.hello?.build !== this.build) throw new Error('核心 IPC 身份校验失败');
      checkChild();
      writeCoreInfo(this.paths.info, { token, pid: child.pid, build: this.build, sock: address, proof: true, startedAt: Date.now() });
      return this._attach(session);
    } catch (err) {
      socket?.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      throw err;
    } finally {
      if (child.connected) child.disconnect();
      child.unref();
    }
  }

  _attach({ peer, hello }) {
    this.peer = peer;
    peer.on('event', (name, data) => this.emit('event', name, data));
    peer.on('request', async (msg) => {
      try {
        if (!this.requestHandler) throw new Error('GUI 不处理这个请求');
        peer.reply(msg.id, await this.requestHandler(msg.method, msg.params || {}));
      } catch (err) { peer.replyError(msg.id, err); }
    });
    peer.on('close', () => {
      if (this.peer === peer) this.peer = null;
      this.emit('disconnected');
    });
    this.info = hello;
    this.emit('connected', hello);
    return hello;
  }

  _detach() { if (this.peer) { const p = this.peer; this.peer = null; p.removeAllListeners('close'); p.close(); } }

  async call(method, params, timeoutMs) {
    // At start the window opens before the first configuration reaches the core; calls wait for it.
    if (this.gate && method !== 'config.set') await this.gate;
    if (!this.connected) await this.ensure();
    return this.peer.call(method, params, timeoutMs);
  }

  // Leave the core running (light mode).
  disconnect() { this.stopping = true; this._detach(); }

  async shutdownCore() {
    this.stopping = true;
    if (!this.connected) return;
    await this.peer.call('core.shutdown', {}, 3000).catch(() => {});
    this._detach();
  }
}

module.exports = { CoreLink };
