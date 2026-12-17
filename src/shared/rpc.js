'use strict';
// Newline-delimited JSON messages over a duplex stream (unix socket / named pipe).
//   request:  { id, method, params }
//   response: { id, result } | { id, error: { message, code } }
//   event:    { event, data }
const { EventEmitter } = require('events');

const MAX_LINE = 64 * 1024 * 1024;

class Peer extends EventEmitter {
  constructor(sock) {
    super();
    this.sock = sock;
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => this._onData(chunk));
    sock.on('error', (err) => this.emit('sockerror', err));
    sock.on('close', () => this._onClose());
  }

  _onData(chunk) {
    this.buf += chunk;
    if (this.buf.length > MAX_LINE) { this.sock.destroy(); return; }
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      this._dispatch(msg);
    }
  }

  _dispatch(msg) {
    if (msg.event !== undefined) { this.emit('event', msg.event, msg.data); return; }
    if (msg.method !== undefined) { this.emit('request', msg); return; }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) {
      const err = new Error(msg.error.message || 'error');
      if (msg.error.code) err.code = msg.error.code;
      err.remote = true; // answered by the other side (not a closed connection or a timeout)
      p.reject(err);
    } else p.resolve(msg.result);
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('core 连接已断开')); }
    this.pending.clear();
    this.emit('close');
  }

  send(obj) {
    if (this.closed || this.sock.destroyed) return false;
    return this.sock.write(JSON.stringify(obj) + '\n');
  }

  call(method, params, timeoutMs = 0) {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new Error('core 未连接')); return; }
      const id = this.nextId++;
      const p = { resolve, reject, timer: null };
      if (timeoutMs > 0) p.timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 超时`)); }, timeoutMs);
      this.pending.set(id, p);
      this.send({ id, method, params });
    });
  }

  reply(id, result) { this.send({ id, result: result === undefined ? null : result }); }
  replyError(id, err) { this.send({ id, error: { message: String((err && err.message) || err), code: err && err.code } }); }
  notify(event, data) { this.send({ event, data }); }
  close() { try { this.sock.end(); } catch {} }
}

module.exports = { Peer };
