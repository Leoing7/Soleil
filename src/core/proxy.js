'use strict';
// Proxy front-ends used by dynamic tunnels (-D) and reverse proxies (-R without a target):
// SOCKS5 (CONNECT, optional username/password), SOCKS4/4a, HTTP (CONNECT + absolute-URI
// requests) and a PAC file at /proxy.pac. "mixed" mode sniffs the first byte.
const { buildPacScript, proxyAuthority } = require('./pac');

const HANDSHAKE_TIMEOUT = 20000;

class Reader {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.waiter = null;
    this.err = null;
    this._onData = (d) => { this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d; this._wake(); };
    this._onEnd = () => { this.err = this.err || new Error('客户端提前关闭了连接'); this._wake(); };
    this._onErr = (e) => { this.err = e; this._wake(); };
    sock.on('data', this._onData);
    sock.on('end', this._onEnd);
    sock.on('close', this._onEnd);
    sock.on('error', this._onErr);
  }
  _wake() { const w = this.waiter; this.waiter = null; if (w) w(); }
  _wait() { return new Promise((res) => { this.waiter = res; }); }
  async peek(n) {
    while (this.buf.length < n) { if (this.err) throw this.err; await this._wait(); }
    return this.buf.subarray(0, n);
  }
  async exact(n) {
    const b = await this.peek(n);
    this.buf = this.buf.subarray(n);
    return Buffer.from(b);
  }
  async byte() { return (await this.exact(1))[0]; }
  async until(delim, max) {
    const d = Buffer.from(delim);
    for (;;) {
      const i = this.buf.indexOf(d);
      if (i >= 0) { const out = Buffer.from(this.buf.subarray(0, i + d.length)); this.buf = this.buf.subarray(i + d.length); return out; }
      if (this.buf.length > max) throw new Error('请求头过长');
      if (this.err) throw this.err;
      await this._wait();
    }
  }
  // Stop reading; return any bytes already buffered. The socket is left paused so that
  // nothing is lost before the caller pipes it.
  detach() {
    this.sock.pause();
    this.sock.removeListener('data', this._onData);
    this.sock.removeListener('end', this._onEnd);
    this.sock.removeListener('close', this._onEnd);
    this.sock.removeListener('error', this._onErr);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
}

function ipv6(b) {
  const parts = [];
  for (let i = 0; i < 16; i += 2) parts.push(b.readUInt16BE(i).toString(16));
  return parts.join(':');
}

function socksErrCode(err) {
  const m = String((err && err.message) || '');
  if (/refused/i.test(m)) return 0x05;
  if (/unreachable|no route/i.test(m)) return 0x04;
  if (/ENOTFOUND|not known|resolve|getaddrinfo|name/i.test(m)) return 0x04;
  if (/prohibited/i.test(m)) return 0x02;
  if (/time/i.test(m)) return 0x06;
  return 0x01;
}

async function socks5(sock, r, opts) {
  await r.byte(); // version 5
  const n = await r.byte();
  const methods = await r.exact(n);
  const needAuth = !!(opts.auth && opts.auth.username);
  const want = needAuth ? 0x02 : 0x00;
  if (!methods.includes(want)) { sock.end(Buffer.from([5, 0xff])); return null; }
  sock.write(Buffer.from([5, want]));
  if (needAuth) {
    await r.byte();
    const user = (await r.exact(await r.byte())).toString('utf8');
    const pass = (await r.exact(await r.byte())).toString('utf8');
    const ok = user === opts.auth.username && pass === (opts.auth.password || '');
    sock.write(Buffer.from([1, ok ? 0 : 1]));
    if (!ok) { sock.end(); return null; }
  }
  const head = await r.exact(4);
  const cmd = head[1];
  const atyp = head[3];
  let host;
  if (atyp === 1) host = Array.from(await r.exact(4)).join('.');
  else if (atyp === 3) host = (await r.exact(await r.byte())).toString('utf8');
  else if (atyp === 4) host = ipv6(await r.exact(16));
  else { sock.end(Buffer.from([5, 0x08, 0, 1, 0, 0, 0, 0, 0, 0])); return null; }
  const port = (await r.exact(2)).readUInt16BE(0);
  if (cmd !== 1) { sock.end(Buffer.from([5, 0x07, 0, 1, 0, 0, 0, 0, 0, 0])); return null; }
  let remote;
  try { remote = await opts.dial(host, port); } catch (err) {
    opts.log && opts.log(`SOCKS5 ${host}:${port} 失败：${err.message}`);
    sock.end(Buffer.from([5, socksErrCode(err), 0, 1, 0, 0, 0, 0, 0, 0]));
    return null;
  }
  sock.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
  return { remote, host, port };
}

async function socks4(sock, r, opts) {
  const head = await r.exact(8);
  const cmd = head[1];
  const port = head.readUInt16BE(2);
  let host = Array.from(head.subarray(4, 8)).join('.');
  await r.until('\0', 512); // user id, ignored
  if (head[4] === 0 && head[5] === 0 && head[6] === 0 && head[7] !== 0) {
    host = (await r.until('\0', 512)).subarray(0, -1).toString('utf8'); // SOCKS4a
  }
  const fail = Buffer.from([0, 0x5b, 0, 0, 0, 0, 0, 0]);
  if (cmd !== 1 || (opts.auth && opts.auth.username)) { sock.end(fail); return null; }
  let remote;
  try { remote = await opts.dial(host, port); } catch (err) {
    opts.log && opts.log(`SOCKS4 ${host}:${port} 失败：${err.message}`);
    sock.end(fail); return null;
  }
  sock.write(Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]));
  return { remote, host, port };
}

function splitHostPort(s, defPort) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (m) return [m[1], m[2] ? +m[2] : defPort];
  const i = s.lastIndexOf(':');
  if (i > 0 && s.indexOf(':') === i) return [s.slice(0, i), +s.slice(i + 1) || defPort];
  return [s, defPort];
}

function httpReply(sock, status, text, extra = '', body = '', headOnly = false) {
  const b = Buffer.from(body, 'utf8');
  sock.end(`HTTP/1.1 ${status} ${text}\r\n${extra}Content-Length: ${b.length}\r\nConnection: close\r\n\r\n` + (headOnly ? '' : body));
}

function servePac(sock, method, headers, opts) {
  if (method !== 'GET' && method !== 'HEAD') {
    httpReply(sock, 405, 'Method Not Allowed', 'Allow: GET, HEAD\r\n');
    return;
  }
  const hosts = headers.filter(([name]) => name.toLowerCase() === 'host');
  let address;
  try {
    if (hosts.length > 1) throw new Error('PAC 代理地址无效');
    address = proxyAuthority(hosts.length ? hosts[0][1] : '127.0.0.1', opts.port);
  } catch {
    httpReply(sock, 400, 'Bad Request');
    return;
  }
  let script;
  try { script = buildPacScript(opts.mode, address, opts); }
  catch { httpReply(sock, 500, 'Internal Server Error'); return; }
  httpReply(sock, 200, 'OK', 'Content-Type: application/x-ns-proxy-autoconfig\r\nCache-Control: no-store\r\n', script, method === 'HEAD');
}

async function http(sock, r, opts) {
  const head = (await r.until('\r\n\r\n', 64 * 1024)).toString('latin1');
  const lines = head.split('\r\n');
  const [method, target, version] = lines[0].split(' ');
  const headers = [];
  for (const l of lines.slice(1)) {
    if (!l) continue;
    const i = l.indexOf(':');
    if (i > 0) headers.push([l.slice(0, i).trim(), l.slice(i + 1).trim()]);
  }
  const get = (k) => { const h = headers.find(([n]) => n.toLowerCase() === k); return h ? h[1] : undefined; };

  if (!method || !target) { httpReply(sock, 400, 'Bad Request'); return null; }

  if (target === '/proxy.pac' || target === '/pac') {
    servePac(sock, method, headers, opts);
    return null;
  }
  if (opts.mode === 'socks5') { sock.destroy(); return null; }

  // Requests addressed to the proxy itself: PAC file and a status page.
  if (target.startsWith('/')) {
    httpReply(sock, 200, 'OK', 'Content-Type: text/plain; charset=utf-8\r\n',
      'Soleil 代理正在运行。PAC 文件：/proxy.pac\n');
    return null;
  }

  if (opts.auth && opts.auth.username) {
    const want = 'Basic ' + Buffer.from(`${opts.auth.username}:${opts.auth.password || ''}`).toString('base64');
    if (get('proxy-authorization') !== want) {
      httpReply(sock, 407, 'Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="Soleil"\r\n');
      return null;
    }
  }

  if (method.toUpperCase() === 'CONNECT') {
    const [host, port] = splitHostPort(target, 443);
    let remote;
    try { remote = await opts.dial(host, port); } catch (err) {
      opts.log && opts.log(`HTTP CONNECT ${host}:${port} 失败：${err.message}`);
      httpReply(sock, 502, 'Bad Gateway', 'Content-Type: text/plain; charset=utf-8\r\n', err.message + '\n');
      return null;
    }
    sock.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: Soleil\r\n\r\n');
    return { remote, host, port };
  }

  let url;
  try { url = new URL(target); } catch { httpReply(sock, 400, 'Bad Request'); return null; }
  if (url.protocol !== 'http:') { httpReply(sock, 400, 'Bad Request', '', '只支持 http:// 绝对地址，https 请用 CONNECT\n'); return null; }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = +url.port || 80;
  let remote;
  try { remote = await opts.dial(host, port); } catch (err) {
    opts.log && opts.log(`HTTP ${host}:${port} 失败：${err.message}`);
    httpReply(sock, 502, 'Bad Gateway', 'Content-Type: text/plain; charset=utf-8\r\n', err.message + '\n');
    return null;
  }
  const drop = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive']);
  const out = [`${method} ${url.pathname}${url.search} ${version || 'HTTP/1.1'}`];
  let hasHost = false;
  for (const [k, v] of headers) {
    const lk = k.toLowerCase();
    if (drop.has(lk)) continue;
    if (lk === 'host') hasHost = true;
    out.push(`${k}: ${v}`);
  }
  if (!hasHost) out.push(`Host: ${url.host}`);
  out.push('Connection: close', '', '');
  remote.write(out.join('\r\n'), 'latin1');
  return { remote, host, port };
}

// Wire two streams together, counting bytes (and, with conn, that connection's own bytes; see
// tunnel-live.js). Calls onClose once when both are done.
function bridge(client, remote, stats, onClose, conn = null) {
  let closed = false;
  stats.active++;
  stats.total++;
  client.on('data', (d) => { stats.up += d.length; if (conn) conn.up += d.length; });
  remote.on('data', (d) => { stats.down += d.length; if (conn) conn.down += d.length; });
  const done = () => {
    if (closed) return;
    closed = true;
    stats.active--;
    conn?.close();
    client.destroy();
    if (typeof remote.destroy === 'function') remote.destroy();
    onClose && onClose();
  };
  client.on('error', done);
  remote.on('error', done);
  client.on('close', done);
  remote.on('close', done);
  client.pipe(remote);
  remote.pipe(client);
  client.resume();
}

// opts: { mode, auth, dial(host, port) -> Promise<Duplex>, stats, log, port, pacMode, pacRules,
//   track(host, port) -> a connection record for the live view (optional) }
async function handleProxyClient(sock, opts) {
  const r = new Reader(sock);
  const timer = setTimeout(() => sock.destroy(), HANDSHAKE_TIMEOUT);
  let res = null;
  try {
    const first = (await r.peek(1))[0];
    const mode = opts.mode || 'mixed';
    if (first === 5 && mode !== 'http') res = await socks5(sock, r, opts);
    else if (first === 4 && mode !== 'http') res = await socks4(sock, r, opts);
    // SOCKS-only listeners still serve PAC over GET and HEAD.
    else if (first >= 0x41 && first <= 0x5a && (mode !== 'socks5' || first === 0x47 || first === 0x48)) res = await http(sock, r, opts);
    else { sock.destroy(); }
  } catch (err) {
    if (opts.log && !/提前关闭/.test(err.message)) opts.log(`代理握手失败：${err.message}`);
    sock.destroy();
  } finally {
    clearTimeout(timer);
  }
  if (!res) { r.detach(); sock.resume(); return; }
  const rest = r.detach();
  if (rest.length) res.remote.write(rest);
  bridge(sock, res.remote, opts.stats, null, opts.track ? opts.track(res.host, res.port) : null);
}

module.exports = { handleProxyClient, bridge, pacScript: buildPacScript, splitHostPort };
