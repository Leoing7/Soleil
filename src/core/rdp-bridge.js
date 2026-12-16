// @ts-check
'use strict';
const net = require('node:net');
const { validPort } = require('../shared/rdp-input');

const LOOPBACK = '127.0.0.1';
const validRemoteHost = (value) => typeof value === 'string' && value.length >= 1 && value.length <= 253 &&
  /^[A-Za-z0-9._:[\]-]+$/.test(value) && !value.startsWith('-');

class RdpBridge {
  constructor(engine, { startupMs = 90000, idleMs = 60000 } = {}) {
    this.engine = engine;
    this.startupMs = startupMs;
    this.idleMs = idleMs;
    this.entries = new Map();
  }

  busy() { return this.entries.size > 0; }

  state(entry) {
    return { hostId: entry.hostId, localHost: entry.bindHost, localPort: entry.localPort, remoteHost: entry.remoteHost,
      remotePort: entry.remotePort, activeConnections: entry.sockets.size, since: entry.since };
  }

  list() { return [...this.entries.values()].filter((entry) => entry.localPort).map((entry) => this.state(entry)); }

  changed(entry) { this.engine.emitEvent('rdp.bridge', { hostId: entry.hostId }); }

  // remoteHost: where the SSH host dials (itself by default); bindHost: the loopback address the
  // local end listens on (a device of its own gets its own 127.x address, so saved credentials
  // for "TERMSRV/<address>" stay per device).
  async open(hostId, remotePort = 3389, { remoteHost = LOOPBACK, bindHost = LOOPBACK } = {}) {
    if (!validPort(remotePort)) throw new Error('RDP 端口无效');
    if (!validRemoteHost(remoteHost)) throw new Error('RDP 地址无效');
    if (!/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bindHost) || bindHost.split('.').some((n) => +n > 255)) throw new Error('本地地址无效');
    const key = remoteHost === LOOPBACK && bindHost === LOOPBACK ? hostId : [hostId, remoteHost, bindHost].join('\n');
    let entry = this.entries.get(key);
    if (entry && (entry.conn?.closing || (entry.conn && entry.conn.state !== 'ready'))) {
      this.drop(entry);
      entry = undefined;
    }
    if (entry && entry.remotePort !== remotePort) throw new Error('远端 RDP 端口已改变，请先断开旧通道');
    if (!entry) {
      entry = { key, hostId, remotePort, remoteHost, bindHost, localPort: 0, conn: null, server: null, cancelListen: null,
        timer: null, since: 0, sockets: new Map(), ready: null };
      this.entries.set(key, entry);
      entry.ready = this.start(entry).catch((err) => { this.drop(entry); throw err; });
    }
    await entry.ready;
    if (this.entries.get(key) !== entry) throw new Error('RDP 通道已关闭');
    this.arm(entry, this.startupMs);
    return this.state(entry);
  }

  async start(entry) {
    const conn = await this.engine.pool.acquire(entry.hostId, { interactive: true });
    if (this.entries.get(entry.key) !== entry || this.engine.pool.conns.get(conn.key) !== conn) {
      conn.unref();
      throw new Error('RDP 通道已关闭或主机连接已变更');
    }
    entry.conn = conn;
    entry.onDisconnect = () => this.drop(entry);
    conn.once('close', entry.onDisconnect);
    const server = net.createServer((socket) => this.accept(entry, socket));
    entry.server = server;
    await new Promise((resolve, reject) => {
      entry.cancelListen = () => reject(new Error('RDP 通道已关闭'));
      server.on('error', (err) => { reject(err); this.drop(entry); });
      server.once('listening', () => {
        if (this.entries.get(entry.key) !== entry) { server.close(); return; }
        const address = server.address();
        if (!address || typeof address === 'string') { reject(new Error('无法取得 RDP 通道本地端口')); return; }
        entry.localPort = address.port;
        entry.since = Date.now();
        entry.cancelListen = null;
        this.changed(entry);
        resolve(undefined);
      });
      server.listen({ host: entry.bindHost, port: 0 });
    });
  }

  arm(entry, ms) {
    clearTimeout(entry.timer);
    if (entry.sockets.size || this.entries.get(entry.key) !== entry) return;
    entry.timer = setTimeout(() => this.drop(entry), ms);
    entry.timer.unref();
  }

  async accept(entry, socket) {
    if (this.entries.get(entry.key) !== entry) { socket.destroy(); return; }
    socket.pause();
    const session = { channel: null };
    entry.sockets.set(socket, session);
    clearTimeout(entry.timer);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      session.channel?.destroy();
      entry.sockets.delete(socket);
      this.arm(entry, this.idleMs);
      if (this.entries.get(entry.key) === entry) this.changed(entry);
    });
    this.changed(entry);
    let channel;
    try { channel = await entry.conn.dial(entry.remoteHost, entry.remotePort); }
    catch { socket.destroy(); return; }
    channel.on('error', () => socket.destroy());
    if (socket.destroyed || this.entries.get(entry.key) !== entry) { channel.destroy(); return; }
    session.channel = channel;
    channel.once('close', () => socket.destroy());
    channel.pipe(socket);
    socket.pipe(channel);
    socket.resume();
  }

  drop(entry) {
    if (this.entries.get(entry.key) !== entry) return;
    this.entries.delete(entry.key);
    clearTimeout(entry.timer);
    entry.cancelListen?.();
    entry.server?.close();
    for (const [socket, session] of entry.sockets) {
      socket.destroy();
      session.channel?.destroy();
    }
    if (entry.conn) {
      entry.conn.removeListener('close', entry.onDisconnect);
      entry.conn.unref();
    }
    this.changed(entry);
  }

  close(hostId) {
    let found = false;
    for (const entry of [...this.entries.values()]) {
      if (entry.hostId === hostId) { this.drop(entry); found = true; }
    }
    return found;
  }

  closeRoute(hostId) {
    for (const entry of this.entries.values()) {
      if (entry.hostId === hostId || entry.conn?.plan.path.includes(hostId)) this.drop(entry);
    }
  }

  closeAll() { for (const entry of this.entries.values()) this.drop(entry); }
}

module.exports = { RdpBridge };
