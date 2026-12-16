'use strict';
// Soleil core: a plain Node process (Electron binary with ELECTRON_RUN_AS_NODE=1) that owns
// every SSH connection. The GUI talks to it over a unix socket / named pipe.
const net = require('net');
const fs = require('fs');
const crypto = require('crypto');
const log = require('./log');
const { Peer } = require('../shared/rpc');
const { assertSocketParent, socketIdentity, coreProof } = require('../shared/paths');
const { Engine } = require('./engine');

const SOCK = process.env.SSHDECK_SOCK;
const TOKEN = process.env.SSHDECK_TOKEN;
const tokenBytes = Buffer.from(TOKEN || '');
const BUILD = process.env.SSHDECK_BUILD || 'dev';
const VERSION = process.env.SSHDECK_VERSION || '0.0.0';
const LOGDIR = process.env.SSHDECK_LOGDIR;
// Persistent mode (a core deployed on a remote machine): it keeps its own configuration here.
const DATA = process.env.SSHDECK_DATA;

if (!SOCK || !TOKEN) {
  process.stderr.write('core: missing SSHDECK_SOCK / SSHDECK_TOKEN\n');
  process.exit(2);
}
// Don't keep the token around in the environment of anything we might spawn.
delete process.env.SSHDECK_TOKEN;

if (LOGDIR) log.init(LOGDIR);
process.title = 'ssh-deck-core';

let server = null;
let store = null;
if (DATA) {
  const { ConfigStore } = require('../shared/configstore');
  store = new ConfigStore(DATA, undefined, { sshPrimary:true });
}
const engine = new Engine({
  build: BUILD,
  version: VERSION,
  store,
  logDir: LOGDIR || null,
  cfgDir: process.env.SSHDECK_CFGDIR || null,
  onExit: () => {
    store?.ssh?.close();
    log.info('core 退出');
    if (server) server.close();
    setTimeout(() => process.exit(0), 100);
  },
});

store?.watchSsh(err => err ? log.warn(err.message) : engine.applyStore());

process.on('uncaughtException', (err) => { log.error(`未捕获的异常：${err.stack || err.message}`); });
process.on('unhandledRejection', (err) => { log.error(`未处理的 Promise 拒绝：${(err && err.stack) || err}`); });
process.on('SIGTERM', () => engine.shutdown());
process.on('SIGINT', () => engine.shutdown());
process.on('SIGHUP', () => {}); // the GUI that spawned us may go away; we stay

function onClient(sock) {
  const peer = new Peer(sock);
  let authed = false;
  let proved = false;
  const authTimer = setTimeout(() => { if (!authed) sock.destroy(); }, 5000);
  peer.on('sockerror', () => {});
  peer.on('request', async (msg) => {
    if (!authed) {
      const nonce = msg.params?.nonce;
      if (msg.method === 'core.prove' && !proved && typeof nonce === 'string' && nonce.length === 64 && /^[0-9a-f]+$/.test(nonce)) {
        proved = true;
        peer.reply(msg.id, coreProof(TOKEN, nonce));
        return;
      }
      const token = msg.params?.token;
      const bytes = typeof token === 'string' && token.length === TOKEN.length ? Buffer.from(token) : null;
      if (msg.method === 'hello' && bytes?.length === tokenBytes.length && crypto.timingSafeEqual(bytes, tokenBytes)) {
        authed = true;
        clearTimeout(authTimer);
        peer.role = msg.params.client || 'client'; // 'gui' = the desktop app's main process
        engine.addClient(peer);
        peer.reply(msg.id, { pid: process.pid, build: BUILD, version: VERSION, configured: engine.configured, startedAt: engine.startedAt, features: engine.features });
      } else {
        peer.replyError(msg.id, new Error('unauthorized'));
        sock.destroy();
      }
      return;
    }
    try {
      const result = await engine.handle(msg.method, msg.params || {}, peer);
      peer.reply(msg.id, result);
    } catch (err) {
      peer.replyError(msg.id, err);
    }
  });
  peer.on('close', () => { clearTimeout(authTimer); if (authed) engine.removeClient(peer); });
}

function listenFailed(err) {
  if (err.code === 'EADDRINUSE') log.warn('核心 IPC 地址已被占用，本进程退出');
  else log.error(`IPC 监听失败：${err.message}`);
  process.exit(1);
}

function listen() {
  server = net.createServer(onClient);
  server.on('error', listenFailed);
  const windows = process.platform === 'win32';
  const oldMask = windows ? null : process.umask(0o077);
  try {
    // Node binds Unix-domain sockets synchronously inside listen().
    server.listen(SOCK, () => {
      let identity;
      try {
        if (!windows) {
          fs.chmodSync(SOCK, 0o600);
          identity = socketIdentity(SOCK);
          if (!identity) throw new Error('核心 IPC socket 已消失');
        }
      } catch (err) { listenFailed(err); }
      log.info(`core 已启动 pid=${process.pid} build=${BUILD} node=${process.versions.node}${store ? ' 常驻模式' : ''}`);
      if (store) engine.startPersistent();
      if (process.send && process.connected) process.send({ ready: true, sock: SOCK, identity }, () => {});
    });
  } finally {
    if (!windows) process.umask(oldMask);
  }
}

function start() {
  assertSocketParent(SOCK);
  const existing = socketIdentity(SOCK);
  if (!existing) { listen(); return; }
  const occupied = () => listenFailed({ code: 'EADDRINUSE' });
  const probe = net.connect(SOCK);
  probe.once('connect', () => { probe.destroy(); occupied(); });
  probe.once('error', (err) => {
    try {
      // Only a confirmed stale socket owned by this account is removed.
      if (err.code !== 'ECONNREFUSED' && err.code !== 'ENOENT') throw err;
      reclaimStaleSocket(existing);
    } catch (err) { listenFailed(err); }
  });
}

function reclaimStaleSocket(existing) {
  // Two simultaneous starts can both probe the same stale inode. Serialize the final
  // identity check and removal so the second process cannot unlink the first's socket.
  const lock = `${SOCK}.reclaim`;
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const st = fs.lstatSync(lock);
    if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o777) !== 0o700
        || Date.now() - st.mtimeMs < 5000) throw Object.assign(new Error('核心 IPC 地址已被占用'), { code: 'EADDRINUSE' });
    fs.rmdirSync(lock);
    fs.mkdirSync(lock, { mode: 0o700 });
  }
  try {
    const now = socketIdentity(SOCK);
    if (now && now !== existing) throw Object.assign(new Error('核心 IPC 地址已被占用'), { code: 'EADDRINUSE' });
    if (now) fs.unlinkSync(SOCK);
    listen();
  } finally { fs.rmdirSync(lock); }
}

try { start(); } catch (err) { listenFailed(err); }
