'use strict';
const fs = require('fs');
const net = require('net');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const WIN = process.platform === 'win32';
const PRIVATE_TEMP = /^ssh-deck-\d+-[0-9a-f]{12}$/;
const TOKEN_LENGTH = 48;
const INFO_LIMIT = 4096;

function lstat(file) {
  try { return fs.lstatSync(file); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function directoryStat(dir, privateMode = false) {
  const st = lstat(dir);
  if (!st?.isDirectory() || (!WIN && (st.uid !== process.getuid() ||
      (privateMode ? (st.mode & 0o777) !== 0o700 : (st.mode & 0o022) !== 0)))) {
    throw new Error('核心 IPC 目录的所有者或权限不安全');
  }
  return st;
}

function isTrustedTempRoot(dir) {
  try {
    const st = fs.statSync(dir);
    return st.isDirectory() && (st.uid === 0 || st.uid === process.getuid())
      && (!(st.mode & 0o022) || !!(st.mode & 0o1000));
  } catch (err) { if (err.code === 'ENOENT') return false; throw err; }
}

function privateTempSocket(userData, remote) {
  const uid = process.getuid();
  const tag = crypto.createHash('sha1').update(userData).digest('hex').slice(0, 12);
  const roots = remote ? ['/tmp', os.tmpdir()] : [os.tmpdir(), '/tmp'];
  for (const root of new Set(roots)) {
    if (!isTrustedTempRoot(root)) continue;
    const dir = path.join(root, `ssh-deck-${uid}-${tag}`);
    const sock = path.join(dir, 'core.sock');
    if (Buffer.byteLength(sock) >= 100) continue;
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    directoryStat(dir, true);
    return sock;
  }
  throw new Error('无法找到可用的核心 IPC 临时目录');
}

function corePaths(userData, { remote = false } = {}) {
  let sock = null;
  let pipePrefix = null;
  const history = historicalCoreAddress(userData, { remote });
  if (WIN) {
    const label = remote ? 'remote' : (os.userInfo().username || 'user').replace(/[^A-Za-z0-9_.-]/g, '_');
    const tag = crypto.createHash('sha1').update(userData.toLowerCase()).digest('hex').slice(0, 12);
    pipePrefix = `\\\\.\\pipe\\ssh-deck-${label}-${tag}-`;
  } else {
    sock = path.join(userData, 'core.sock');
    if (Buffer.byteLength(sock) >= 100) sock = privateTempSocket(userData, remote);
  }
  return { sock, pipePrefix, history, info: path.join(userData, 'core.json'), logDir: path.join(userData, 'logs') };
}

function historicalCoreAddress(userData, { remote, platform = process.platform, username, temp = os.tmpdir() }) {
  if (platform === 'win32') {
    const name = remote ? path.win32.dirname(userData).toLowerCase() : userData;
    const tag = crypto.createHash('sha1').update(name).digest('hex').slice(0, remote ? 12 : 8);
    const label = remote ? 'remote' : ((username ?? os.userInfo().username) || 'user').replace(/[^A-Za-z0-9_.-]/g, '_');
    return { sock: `\\\\.\\pipe\\ssh-deck-${label}-${tag}`, remote, pipe: true };
  }
  let sock = path.join(userData, 'core.sock');
  if (Buffer.byteLength(sock) < (remote ? 101 : 100)) return { sock, remote };
  const tag = crypto.createHash('sha1').update(remote ? path.dirname(userData) : userData).digest('hex').slice(0, remote ? 10 : 12);
  sock = path.join(remote && fs.existsSync('/tmp') ? '/tmp' : temp, `ssh-deck-${tag}.sock`);
  return { sock, remote, temp: true };
}

function savedLegacySocket(paths, info) {
  if (!info || info.proof !== undefined) return null;
  const { history } = paths;
  return (history.remote ? info.sock === undefined : info.sock === history.sock) ? history : null;
}

function legacyCoreRunning(remote) {
  const guidance = remote ? '请用旧版启动器停止远程后台后重试' : '请用旧版 SSH Deck 退出后台后重试';
  return new Error(`无法确认旧版核心 IPC 已停止。${guidance}。`);
}

async function requireLegacyCoreStopped(history, dial = net.connect) {
  if (!history) return;
  let socket;
  try {
    socket = history.pipe
      ? await dialCoreSocket(history.sock, 1500, true, null, dial)
      : await connectCoreSocket(history.sock, { legacy: history.temp, strict: true });
  } catch { throw legacyCoreRunning(history.remote); }
  if (socket) {
    socket.destroy();
    throw legacyCoreRunning(history.remote);
  }
}

function newSocketPath(paths) {
  return paths.pipePrefix ? paths.pipePrefix + crypto.randomBytes(16).toString('hex') : paths.sock;
}

function savedSocketPath(paths, info) {
  if (!info) return null;
  if (!WIN) return info.sock === paths.sock ? paths.sock : null;
  const { sock } = info;
  return typeof sock === 'string' && sock.startsWith(paths.pipePrefix)
    && /^[0-9a-f]{32}$/.test(sock.slice(paths.pipePrefix.length)) && sock.length === paths.pipePrefix.length + 32 ? sock : null;
}

function assertSocketParent(sock) {
  if (WIN) return;
  const dir = path.dirname(sock);
  directoryStat(dir, PRIVATE_TEMP.test(path.basename(dir)));
}

function socketIdentity(sock, legacy = false) {
  if (WIN) return null;
  if (legacy) {
    if (!/^ssh-deck-[0-9a-f]{10}(?:[0-9a-f]{2})?\.sock$/.test(path.basename(sock)) || !isTrustedTempRoot(path.dirname(sock))) {
      throw new Error('旧核心 IPC 临时目录不安全');
    }
  } else assertSocketParent(sock);
  const st = lstat(sock);
  if (!st) return null;
  if (!st.isSocket() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
    throw new Error('核心 IPC socket 的类型、所有者或权限不安全');
  }
  return `${st.dev}:${st.ino}`;
}

async function connectCoreSocket(sock, { timeoutMs = 1500, identity, legacy = false, strict = false } = {}) {
  if (!sock) return null;
  const before = socketIdentity(sock, legacy);
  if (!WIN && (!before || (identity !== undefined && before !== identity))) return null;
  return dialCoreSocket(sock, timeoutMs, strict, WIN ? null : () => socketIdentity(sock, legacy) === before);
}

function dialCoreSocket(sock, timeoutMs, strict, unchanged, dial = net.connect) {
  return new Promise((resolve, reject) => {
    const s = dial(sock);
    function failed(err) {
      clearTimeout(timer);
      s.destroy();
      if (strict && err.code !== 'ENOENT' && err.code !== 'ECONNREFUSED') reject(err);
      else resolve(null);
    }
    const timer = setTimeout(() => failed(new Error('核心 IPC 连接超时')), timeoutMs);
    s.on('error', failed);
    s.once('connect', () => {
      clearTimeout(timer);
      try {
        if (unchanged && !unchanged()) failed(new Error('核心 IPC socket 已改变'));
        else resolve(s);
      } catch (err) { failed(err); }
    });
  });
}

function readCoreInfo(file) {
  const st = lstat(file);
  if (!st) return null;
  directoryStat(path.dirname(file));
  const trusted = (it) => it.isFile() && (WIN || (it.uid === process.getuid() && (it.mode & 0o077) === 0));
  if (!trusted(st)) throw new Error('核心 IPC 元数据的所有者或权限不安全');
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); }
  catch (err) {
    if (err.code === 'ENOENT') return null; // A concurrent bridge may retire its staging file.
    throw err;
  }
  try {
    if (!trusted(fs.fstatSync(fd))) throw new Error('核心 IPC 元数据的所有者或权限不安全');
    const bytes = Buffer.alloc(INFO_LIMIT + 1);
    const n = fs.readSync(fd, bytes);
    if (n > INFO_LIMIT) return null;
    const info = JSON.parse(bytes.toString('utf8', 0, n));
    if (typeof info?.token === 'string' && info.token.length === TOKEN_LENGTH && /^[0-9a-f]+$/.test(info.token)) return info;
  } catch (err) { if (!(err instanceof SyntaxError)) throw err; }
  finally { fs.closeSync(fd); }
  return null;
}

function restrictWindowsCoreInfo(location, run = execFileSync) {
  const system = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const opts = { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 4096 };
  try {
    const user = run(path.win32.join(system, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], opts);
    const sid = /,"(S-\d+(?:-\d+)+)"\s*$/.exec(user)?.[1];
    if (!sid) throw new Error();
    // A staging directory passes the ACE to its children. Make that ACE explicit on
    // the empty file as well so it remains owner-only when moved to the final path.
    const access = fs.lstatSync(location).isDirectory() ? '(OI)(CI)F' : 'F';
    const icacls = path.win32.join(system, 'icacls.exe');
    run(icacls, [location, '/grant:r', `*${sid}:${access}`, '/q'], opts);
    run(icacls, [location, '/inheritance:r', '/q'], opts);
  } catch { throw new Error('无法保护核心 IPC 元数据权限'); }
}

function writeCoreInfo(file, info, { exclusive = false, protect = WIN ? restrictWindowsCoreInfo : null } = {}) {
  directoryStat(path.dirname(file));
  const staging = protect ? fs.mkdtempSync(`${file}.`) : null;
  const tmp = staging ? path.join(staging, 'core.json') : `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  let opened = false;
  try {
    if (protect) protect(staging);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    opened = true;
    try {
      if (protect) protect(tmp);
      fs.writeFileSync(fd, JSON.stringify(info));
    } finally { fs.closeSync(fd); }
    if (exclusive) fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
  } finally {
    if (opened) { try { fs.unlinkSync(tmp); } catch {} }
    if (staging) { try { fs.rmdirSync(staging); } catch {} }
  }
}

function coreProof(token, nonce) {
  return crypto.createHmac('sha256', token).update('ssh-deck core IPC proof v1\0').update(nonce).digest('hex');
}

// Verify the listener before sending a token. This also works across the WMI launch path, where
// the remote bridge cannot share an inherited IPC channel with its persistent core.
function verifyCoreSocket(socket, token) {
  const nonce = crypto.randomBytes(32).toString('hex');
  const expected = Buffer.from(coreProof(token, nonce));
  return new Promise((resolve) => {
    let line = '';
    function done(ok) {
      clearTimeout(timer);
      socket.removeListener('data', read);
      socket.removeListener('error', failed);
      socket.removeListener('close', failed);
      resolve(ok);
    }
    const failed = () => done(false);
    function read(chunk) {
      line += chunk.toString('utf8');
      if (line.length > 512) { done(false); return; }
      if (!line.includes('\n')) return;
      try {
        const msg = JSON.parse(line);
        const proof = msg?.result;
        if (msg?.id !== 0 || typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof) || proof.length !== 64) {
          done(false);
        } else done(crypto.timingSafeEqual(Buffer.from(proof), expected));
      } catch { done(false); }
    }
    const timer = setTimeout(failed, 1500);
    socket.on('data', read);
    socket.once('error', failed);
    socket.once('close', failed);
    if (socket.destroyed) { done(false); return; }
    socket.write(JSON.stringify({ id: 0, method: 'core.prove', params: { nonce } }) + '\n');
  });
}

module.exports = {
  corePaths, newSocketPath, savedSocketPath, assertSocketParent, socketIdentity, connectCoreSocket,
  historicalCoreAddress, savedLegacySocket, requireLegacyCoreStopped, legacyCoreRunning,
  readCoreInfo, writeCoreInfo, restrictWindowsCoreInfo, coreProof, verifyCoreSocket,
};
