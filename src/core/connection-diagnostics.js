'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');
const { Client } = require('ssh2');
const { AuthPlan, MAX_JUMP_DEPTH } = require('./pool');
const knownHosts = require('./knownhosts');

const failure = (reason, advice) => Object.assign(new Error(reason), { reason, advice });
const timedOut = () => Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
const duration = (at) => Date.now() - at;
const probe = 'SSHDECK_DIAGNOSTIC';

function planRoute(engine, id) {
  const route = [];
  while (id) {
    const host = engine.host(id);
    if (!host) throw failure('跳板机或目标主机不存在', '请检查主机的跳板设置');
    if (route.length > MAX_JUMP_DEPTH || route.some((hop) => hop.id === id)) {
      throw failure('跳板机层级过多或存在循环', '请检查主机的跳板设置');
    }
    route.unshift(host);
    id = host.jumpHostId;
  }
  return route;
}

function bound(ms, start, dispose = () => {}) {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => { expired = true; reject(timedOut()); }, ms);
    const finish = (err, value) => {
      if (expired) { if (value) dispose(value); return; }
      clearTimeout(timer);
      if (err) reject(err); else resolve(value);
    };
    try { start(finish); } catch (err) { finish(err); }
  });
}

async function connectSocket(host, previous, row, ms) {
  const port = host.port || 22;
  let at = Date.now();
  if (previous) {
    try {
      const socket = await bound(ms, (done) => previous.forwardOut('127.0.0.1', 0, host.host, port, done), (s) => s.destroy());
      row.tcpMs = duration(at);
      return socket;
    } catch {
      throw failure('跳板转发失败', '请检查上一跳能否访问该地址和端口，以及 SSH 转发设置');
    }
  }
  let address;
  try {
    const resolved = await bound(ms, (done) => dns.lookup(host.host).then((r) => done(null, r), done));
    address = resolved.address;
  } catch {
    throw failure('无法解析主机地址', '请检查主机名和本机 DNS 设置');
  }
  row.address = address;
  at = Date.now();
  const socket = net.connect({ host: address, port });
  socket.pause();
  try {
    await bound(ms, (done) => { socket.once('connect', () => done(null, true)); socket.on('error', done); });
    row.tcpMs = duration(at);
    return socket;
  } catch (err) {
    socket.destroy();
    if (err.code === 'ECONNREFUSED') throw failure('端口未开放', '请检查端口和服务器的 SSH 服务');
    if (err.code === 'ETIMEDOUT') throw failure('TCP 连接超时', '请检查网络和防火墙');
    throw failure('无法建立 TCP 连接', '请检查地址、端口和网络');
  }
}

function captureIdentification(socket, row) {
  let banner = '';
  function read(data) {
    banner += data.toString('latin1');
    const ident = banner.match(/(?:^|\n)(SSH-[\x20-\x7e]{1,250})\r?\n/);
    if (ident) row.sshVersion = ident[1];
    if (ident || banner.length >= 8192) stop();
  }
  function stop() { socket.off('data', read); }
  socket.on('data', read);
  return stop;
}

function inspectKey(engine, host, blob) {
  const port = host.port || 22;
  const saved = engine.knownHost(host.host + ':' + port);
  const b64 = blob.toString('base64');
  const type = knownHosts.keyTypeOf(blob);
  const status = knownHosts.check(host.host, port, type, b64, host.sshTrust?.files, host.sshTrust?.portableRoot).status;
  if (status === 'revoked') return status;
  if (saved && saved.type === type && saved.key !== b64) return 'changed';
  if (saved?.key === b64 || status === 'match') return 'match';
  return saved || status === 'mismatch' ? 'changed' : 'first';
}

const keyFailure = {
  first: ['主机密钥尚未确认', '请先核对指纹并在正常连接中信任该主机，再运行诊断'],
  changed: ['主机密钥已变化', '请通过可信渠道核对指纹'],
  revoked: ['主机密钥已被吊销', '请向服务器管理员核对主机密钥'],
};

function authFailure(auth, row) {
  if (auth.problem === 'missing-password') return failure('密码未保存', '请在主机设置中保存密码，或在正常连接时输入');
  if (auth.problem === 'key-passphrase') return failure('私钥口令缺失或不正确', '请在主机设置中核对私钥口令');
  if (row.attempts.some((a) => a.method === 'publickey')) return failure('私钥被拒绝', '请检查用户名、私钥和服务器上的公钥');
  if (auth.problem === 'unreadable-key') return failure('无法读取私钥', '请检查私钥文件和权限');
  if (row.attempts.some((a) => a.method === 'password' || a.method === 'keyboard-interactive')) {
    return failure('密码认证未通过', '请检查用户名和保存的密码');
  }
  return failure('可用的认证方式未通过', '请检查主机的认证设置与服务器允许的方式');
}

async function authenticate(engine, host, client, socket, row, ms) {
  const auth = new AuthPlan(engine, { host }, { interactive: false, diagnostic: true });
  let last;
  let first = true;
  const record = (method) => { last = { method, result: 'pending' }; row.attempts.push(last); };
  const stop = captureIdentification(socket, row);
  try {
    await new Promise((resolve, reject) => {
      const fail = (err) => {
        if (err.level === 'agent') return; // ssh2 can still try another configured method.
        if (last?.result === 'pending') last.result = 'rejected';
        if (keyFailure[row.hostKey]) { reject(failure(...keyFailure[row.hostKey])); return; }
        if (err.level === 'client-authentication') { reject(authFailure(auth, row)); return; }
        reject(failure(row.sshVersion ? 'SSH 握手或连接中断' : '未收到 SSH 版本标识', '请检查端口上的 SSH 服务及连接超时设置'));
      };
      client.on('error', fail);
      client.once('close', () => fail({}));
      client.once('ready', () => {
        if (last) last.result = 'accepted';
        resolve();
      });
      try {
        client.connect({
          host: host.host, port: host.port || 22, sock: socket, username: auth.username, readyTimeout: ms,
          hostVerifier(blob) {
            row.fingerprint = knownHosts.fingerprint(blob);
            row.hostKey = inspectKey(engine, host, blob);
            return row.hostKey === 'match';
          },
          authHandler(methods, partial, done) {
            if (methods) row.allowed = [...new Set([...row.allowed, ...methods])];
            if (last?.result === 'pending') last.result = partial ? 'partial' : 'rejected';
            if (first) { first = false; record('none'); return { type: 'none', username: auth.username }; }
            auth.next(methods).then((attempt) => {
              if (attempt) record(attempt.type);
              done(attempt);
            }, () => done(false));
          },
        });
        socket.resume();
      } catch (err) { fail(err); }
    });
  } finally { stop(); }
}

function probeShell(client, ms) {
  return bound(ms, (done) => {
    let output = '';
    client.exec('echo ' + probe, (err, stream) => {
      if (err) { done(null, false); return; }
      stream.on('data', (data) => { if (output.length < 1024) output += data.toString('utf8').slice(0, 1024); });
      stream.on('error', () => done(null, false));
      stream.on('close', (code) => done(null, (code === 0 || code === undefined) && output.split(/\r?\n/).includes(probe)));
    });
  }).catch(() => false);
}

function probeSftp(client, ms) {
  return bound(ms, (done) => client.sftp(done), (s) => s.end()).then((s) => { s.end(); return 'available'; }, () => 'command');
}

async function diagnose(engine, hostId) {
  const stages = [];
  const clients = [];
  const sockets = [];
  let shell = null;
  let sftp = null;
  try {
    const route = planRoute(engine, hostId);
    if (!route.length) throw failure('主机不存在', '请选择要诊断的主机');
    let row;
    let ms;
    for (const host of route) {
      row = { hostId: host.id, name: host.name || host.host, port: host.port || 22, forwarded: clients.length > 0,
        tcpMs: null, sshVersion: '', hostKey: null, allowed: [], attempts: [] };
      stages.push(row);
      ms = (host.readyTimeout || 20) * 1000;
      const socket = await connectSocket(host, clients[clients.length - 1], row, ms);
      sockets.push(socket);
      const client = new Client();
      clients.push(client);
      await authenticate(engine, host, client, socket, row, ms);
    }
    const client = clients[clients.length - 1];
    shell = await probeShell(client, ms);
    sftp = await probeSftp(client, ms);
    if (!shell) throw failure('无法执行测试命令', '请检查该账号是否允许打开 SSH 命令通道');
    return { ok: true, stages, shell, sftp };
  } catch (err) {
    const reason = err.reason || '连接诊断未完成';
    const advice = err.advice || '请检查连接配置';
    const row = stages[stages.length - 1];
    if (row) Object.assign(row, { reason, advice });
    return { ok: false, stages, shell, sftp, reason, advice };
  } finally {
    for (const client of clients.reverse()) client.end();
    for (const socket of sockets.reverse()) socket.destroy();
  }
}

module.exports = { diagnose };
