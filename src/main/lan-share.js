// @ts-check
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { utils } = require('ssh2');
const { HOST_FIELDS, TUNNEL_FIELDS } = require('../shared/configstore');
const { buildExport } = require('./portable');
const { mapSshPath } = require('../shared/ssh-locations');

const PAIR_TTL_MS = 180_000;
const MAX_PAIR_BODY = 4 * 1024 * 1024;
const MAX_PRIVATE_KEY = 128 * 1024;
// The receiver limits the actual JSON envelope, including base64 expansion.
const envelopeOverhead = Buffer.byteLength(JSON.stringify({
  v: 1, cipher: 'aes-256-gcm', iv: 'A'.repeat(16), tag: 'A'.repeat(24), data: '',
}));
const maxPlaintext = 3 * Math.floor((MAX_PAIR_BODY - envelopeOverhead) / 4);
const MAX_ITEMS = 500;
const idPattern = /^[A-Za-z0-9_-]{1,96}$/;
const sessionPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const sizeError = () => new ShareError('发送配置超过 4 MiB，请减少发送内容');
const stopped = () => new ShareError('传输已停止');
const validId = (id) => typeof id === 'string' && id.match(idPattern)?.[0] === id;
class ShareError extends Error {}

/** Matches the receiver's numeric IPv4 allowlist; loopback is reserved for fixtures. */
function isPairIPv4(address, allowLoopback = false) {
  if (typeof address !== 'string' || net.isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (allowLoopback && address === '127.0.0.1');
}

function listPairInterfaces(interfaces, allowLoopback = false) {
  const seen = new Set();
  return Object.entries(interfaces).flatMap(([name, records]) => (records || []).flatMap((entry) => {
    const { address, internal, family } = entry;
    if ((family !== 'IPv4' && family !== 4) || (internal && !(allowLoopback && address === '127.0.0.1')) ||
        !isPairIPv4(address, allowLoopback) || seen.has(address)) return [];
    seen.add(address);
    return [{ name, address }];
  }));
}

function selectedIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ITEMS ||
      value.some((id) => !validId(id))) {
    throw new ShareError('所选配置无效或数量过多');
  }
  return [...new Set(value)];
}

function scalarFields(source, fields) {
  return Object.fromEntries(fields.flatMap((field) => {
    const value = source[field];
    return typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value) ? [[field, value]] : [];
  }));
}

function portableHost(host) {
  const result = scalarFields(host, HOST_FIELDS);
  for (const field of ['startup', 'bookmarks']) {
    if (Array.isArray(host[field])) result[field] = host[field].filter((value) => typeof value === 'string');
  }
  if (Array.isArray(host.syncs)) result.syncs = host.syncs.filter((sync) => sync && typeof sync === 'object')
    .map((sync) => scalarFields(sync, ['id', 'local', 'remote', 'ignore', 'hash', 'auto', 'pullMin']));
  if (typeof result.keyPath !== 'string') delete result.keyPath;
  return result;
}

function selectPairConfig(data, { hostIds, tunnelIds } = {}) {
  const requestedHosts = selectedIds(hostIds);
  const requestedTunnels = selectedIds(tunnelIds);
  if (!requestedHosts.length && !requestedTunnels.length) throw new ShareError('请选择要发送的主机或隧道');
  const hosts = new Map(data.hosts.map((host) => [host.id, host]));
  const tunnels = new Map(data.tunnels.map((tunnel) => [tunnel.id, tunnel]));
  const included = new Set();

  function includeHost(id) {
    const route = new Set();
    while (id && !included.has(id)) {
      if (route.has(id)) throw new ShareError('所选主机包含循环跳板机');
      if (route.size + included.size >= MAX_ITEMS) throw new ShareError('所选主机及关联主机超过 500 台');
      const host = hosts.get(id);
      if (!host || !validId(id)) throw new ShareError('所选主机或关联主机已失效，请重新选择');
      route.add(id);
      id = host.jumpHostId;
    }
    for (const hostId of route) included.add(hostId);
  }

  for (const id of requestedHosts) includeHost(id);
  const selectedTunnels = requestedTunnels.map((id) => {
    const tunnel = tunnels.get(id);
    if (!tunnel || !tunnel.hostId) throw new ShareError('所选隧道已失效，请重新选择');
    const selected = scalarFields(tunnel, TUNNEL_FIELDS);
    includeHost(tunnel.hostId);
    if (tunnel.viaHostIds != null) {
      const route = tunnel.viaHostIds;
      if (!Array.isArray(route) || route.length > 5 || new Set([tunnel.hostId, ...route]).size !== route.length + 1 ||
          route.some((hop) => typeof hop !== 'string' || !hop)) throw new ShareError('所选隧道的中转链无效');
      for (const hop of route) includeHost(hop);
      selected.viaHostIds = [...route];
    }
    return selected;
  });

  const selectedHosts = [...included].map((id) => portableHost(hosts.get(id)));
  const knownHosts = Object.create(null);
  for (const host of selectedHosts) {
    const address = `${host.host}:${host.port || 22}`;
    const pin = data.knownHosts?.[address];
    if (typeof pin?.type === 'string' && /^[a-zA-Z0-9@._+-]{1,80}$/.test(pin.type) &&
        typeof pin.key === 'string' && /^[A-Za-z0-9+/=]{1,32768}$/.test(pin.key)) {
      knownHosts[address] = scalarFields(pin, ['type', 'key', 'fingerprint', 'added']);
    }
  }
  return { hosts: selectedHosts, tunnels: selectedTunnels, knownHosts };
}

const keyHeader = /^(?:-----BEGIN (?:(?:OPENSSH|RSA|DSA|EC) )?PRIVATE KEY-----|PuTTY-User-Key-File-2: ssh-(?:rsa|dss))\r?\n/;
const pem = /^-----BEGIN ((?:OPENSSH |RSA |DSA |EC )?PRIVATE KEY)-----\r?\n(?:Proc-Type: 4,ENCRYPTED\r?\nDEK-Info: ([A-Z0-9-]+),([0-9A-Fa-f]+)\r?\n\r?\n)?([A-Za-z0-9+/=\r\n]+)\r?\n-----END \1-----$/;
const encryptedPem = new Map([['AES-128-CBC', 16], ['AES-192-CBC', 16], ['AES-256-CBC', 16], ['DES-EDE3-CBC', 8]]);
const ppk = /^PuTTY-User-Key-File-2: ssh-(?:rsa|dss)\r?\nEncryption: (aes256-cbc|none)\r?\nComment: [^\r\n]*\r?\nPublic-Lines: (\d+)\r?\n([A-Za-z0-9+/=\r\n]+)\r?\nPrivate-Lines: (\d+)\r?\n([A-Za-z0-9+/=\r\n]+)\r?\nPrivate-MAC: [a-f0-9]{40}$/;

function canonicalKeyBytes(base64) {
  const packed = base64.replace(/\r?\n/g, '');
  const bytes = Buffer.from(packed, 'base64');
  if (bytes.length && bytes.toString('base64') === packed) return bytes;
  bytes.fill(0);
  return null;
}

function readSshField(bytes, offset) {
  if (offset + 4 > bytes.length) return null;
  const end = offset + 4 + bytes.readUInt32BE(offset);
  return end <= bytes.length ? bytes.subarray(offset + 4, end) : null;
}

// Validate the whole encrypted OpenSSH envelope without a passphrase or running its KDF.
function encryptedOpenSsh(bytes) {
  if (bytes.toString('latin1', 0, 15) !== 'openssh-key-v1\0') return false;
  let offset = 15;
  const field = () => {
    const value = readSshField(bytes, offset);
    if (!value) throw new Error();
    offset += 4 + value.length;
    return value;
  };
  try {
    const cipher = field().toString('latin1');
    const kdf = field().toString('latin1');
    const options = field();
    const salt = readSshField(options, 0);
    if (kdf !== 'bcrypt' || !salt || salt.length < 8 || options.length !== salt.length + 8 ||
        !options.readUInt32BE(salt.length + 4) || offset + 4 > bytes.length || bytes.readUInt32BE(offset) !== 1) return false;
    offset += 4;
    const publicKey = field();
    const type = readSshField(publicKey, 0)?.toString('latin1');
    if (!type || publicKey.length > 16384 || !/^(?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp(?:256|384|521))$/.test(type)) return false;
    const parsed = utils.parseKey(type + ' ' + publicKey.toString('base64'));
    if (parsed instanceof Error) return false;
    const encrypted = field();
    const aes = /^aes(?:128|192|256)-(?:ctr|cbc)$/.test(cipher);
    const aead = /^aes(?:128|256)-gcm@openssh\.com$/.test(cipher) || cipher === 'chacha20-poly1305@openssh.com';
    const block = cipher === '3des-cbc' || cipher === 'chacha20-poly1305@openssh.com' ? 8 : 16;
    return (aes || aead || cipher === '3des-cbc') && encrypted.length >= block &&
      encrypted.length % block === 0 && bytes.length - offset === (aead ? 16 : 0);
  } catch { return false; }
}

function hasCompleteDerSequence(bytes) {
  if (bytes.length < 2 || bytes[0] !== 0x30) return false;
  if (bytes[1] < 0x80) return bytes.length === 2 + bytes[1];
  const width = bytes[1] & 0x7f;
  if (width < 1 || width > 3 || bytes.length < 2 + width || bytes[2] === 0) return false;
  const length = bytes.readUIntBE(2, width);
  return length >= 128 && bytes.length === 2 + width + length;
}

function isPrivateKey(text) {
  const frame = pem.exec(text);
  if (frame?.[0] === text) {
    const bytes = canonicalKeyBytes(frame[4]);
    if (!bytes) return false;
    try {
      if (frame[1] === 'OPENSSH PRIVATE KEY' && !frame[2] && encryptedOpenSsh(bytes)) return true;
      if (frame[2]) {
        const block = encryptedPem.get(frame[2]);
        return !!block && /^(RSA|DSA|EC) PRIVATE KEY$/.test(frame[1]) && frame[3].length === block * 2 &&
          bytes.length >= block && bytes.length % block === 0;
      }
      if (frame[1] === 'OPENSSH PRIVATE KEY') {
        const key = utils.parseKey(text);
        return !(key instanceof Error) && !Array.isArray(key) && key.isPrivateKey();
      }
      return hasCompleteDerSequence(bytes) && ['rsa', 'dsa', 'ec', 'ed25519'].includes(crypto.createPrivateKey(text).asymmetricKeyType);
    } catch { return false; }
    finally { bytes.fill(0); }
  }

  const putty = ppk.exec(text);
  if (!putty || putty[0] !== text) return false;
  const publicBytes = canonicalKeyBytes(putty[3]);
  const privateBytes = canonicalKeyBytes(putty[5]);
  try {
    if (!publicBytes || !privateBytes || putty[3].split('\n').length !== Number(putty[2]) ||
        putty[5].split('\n').length !== Number(putty[4])) return false;
    if (putty[1] === 'aes256-cbc') {
      const type = readSshField(publicBytes, 0)?.toString('latin1');
      return type === text.split(/[\r\n]/, 1)[0].slice('PuTTY-User-Key-File-2: '.length) &&
        !(utils.parseKey(type + ' ' + publicBytes.toString('base64')) instanceof Error) && privateBytes.length % 16 === 0;
    }
    const key = utils.parseKey(text);
    return !(key instanceof Error) && !Array.isArray(key) && key.isPrivateKey();
  } catch { return false; }
  finally { publicBytes?.fill(0); privateBytes?.fill(0); }
}

function sameKeyFile(a, b) {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Open only a configured local regular file, inspect its header and validate the bounded key. */
async function readPairPrivateKey(keyPath, home = os.homedir()) {
  const badKey = () => new ShareError('部分所选主机的私钥无法读取或格式不受支持，请检查主机设置');
  const expanded = /^~[/\\]/.test(keyPath) ? path.join(home, keyPath.slice(2)) : keyPath;
  const file = mapSshPath(expanded, undefined, home);
  if (!path.isAbsolute(file) || file.includes('\0') ||
      (process.platform === 'win32' && (!/^[a-z]:[/\\]/i.test(file) || file.slice(2).includes(':')))) throw badKey();
  let handle, bytes;
  try {
    const before = await fs.promises.lstat(file);
    if (!before.isFile() || before.size < 1 || before.size > MAX_PRIVATE_KEY) throw badKey();
    handle = await fs.promises.open(file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    if (!sameKeyFile(before, await handle.stat())) throw badKey();
    const header = Buffer.alloc(Math.min(before.size, 64));
    try {
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      if (!keyHeader.test(header.toString('latin1', 0, bytesRead))) throw badKey();
    } finally { header.fill(0); }

    bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== before.size || !sameKeyFile(before, await handle.stat())) throw badKey();
    const text = bytes.toString('utf8', 0, offset).trimEnd();
    if (!isPrivateKey(text)) throw badKey();
    return text + '\n';
  } catch { throw badKey(); }
  finally { bytes?.fill(0); await handle?.close().catch(() => {}); }
}

async function buildPairPayload(store, input, canContinue = () => {}, notebook = undefined) {
  const primary = store.ssh && !store.ssh.disabled;
  const routes = primary ? store.ssh.routes : [];
  const original = new Map(routes.map(h=>[h.id,h.credentialId]));
  const data = selectPairConfig(primary ? {
    ...store.data,hosts:[...store.data.hosts,...routes.map(h=>({...h,alias:h.id,name:h.name || h.host}))],
  } : store.data,input);
  if (primary) {
    const chosen = new Set(data.hosts.map(h=>h.id));
    const selected = [...store.data.hosts,...routes].filter(h=>chosen.has(h.id));
    data.knownHosts = require('../core/knownhosts').exportPins(selected,data.knownHosts);
  }
  const sections = ['hosts', 'tunnels', 'knownHosts'];
  if (input.includeNotebook === true && notebook) sections.push('notebook');
  const out = buildExport({ data }, { sections, notebook });
  let bytes = Buffer.byteLength(JSON.stringify(out));
  if (bytes > maxPlaintext) throw sizeError();
  const secrets = Object.create(null);
  function addSecret(key, value) {
    if (typeof value !== 'string' || !value) return;
    if (value.length > MAX_PRIVATE_KEY) throw sizeError();
    bytes += Buffer.byteLength(JSON.stringify(key)) + Buffer.byteLength(JSON.stringify(value)) + 2;
    if (bytes > maxPlaintext) throw sizeError();
    secrets[key] = value;
  }
  try {
    // Read notebook metadata and its selected secrets before awaiting the private key reads.
    if (out.notebook && input.includePasswords === true) notebook.forEachExportSecret(out.notebook, addSecret);
    for (const host of data.hosts) {
      const prefix = `h:${host.id}:`;
      if (input.includePasswords === true) {
        const owner = 'h:'+(original.get(host.id) || host.id)+':';
        addSecret(prefix + 'password', store.getSecret(owner + 'password'));
        addSecret(prefix + 'passphrase', store.getSecret(owner + 'passphrase'));
      }
      if (input.includePrivateKeys === true && host.keyPath && (!host.auth || host.auth === 'auto' || host.auth === 'key')) {
        const key = await readPairPrivateKey(host.keyPath);
        canContinue();
        addSecret(prefix + 'privateKey', key);
      }
    }
    if (input.includePasswords === true) {
      for (const { id } of data.tunnels) addSecret(`t:${id}:proxyPass`, store.getSecret(`t:${id}:proxyPass`));
    }
    if (Object.keys(secrets).length) out.secrets = secrets;
    const plain = Buffer.from(JSON.stringify(out), 'utf8');
    if (plain.length <= maxPlaintext) return plain;
    plain.fill(0);
    throw sizeError();
  } finally {
    // Secret strings cannot be cleared in JavaScript; keep them scoped to serialization.
    for (const key of Object.keys(secrets)) delete secrets[key];
  }
}

function encryptPairPayload(plain, key) {
  if (plain.length > maxPlaintext) throw sizeError();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = cipher.update(plain);
  const last = cipher.final();
  const tag = cipher.getAuthTag();
  const ciphertext = Buffer.concat([data, last]);
  try {
    return Buffer.from(JSON.stringify({
      v: 1, cipher: 'aes-256-gcm', iv: iv.toString('base64'),
      tag: tag.toString('base64'), data: ciphertext.toString('base64'),
    }));
  } finally { iv.fill(0); tag.fill(0); data.fill(0); last.fill(0); ciphertext.fill(0); }
}

function createLanShare({ store, notebook = undefined, networkInterfaces = os.networkInterfaces, now = Date.now, allowLoopback = false,
  onEnd = (_id) => {}, onState = (_status) => {} }) {
  let current;
  let last = { state: 'idle' };
  const fixtureLoopback = allowLoopback && networkInterfaces !== os.networkInterfaces;
  const interfaces = () => listPairInterfaces(networkInterfaces(), fixtureLoopback);
  const view = (session) => ({ id: session.id, state: session.state, expiresAt: session.expiresAt });

  function notify(session) {
    try { onState(view(session)); } catch {}
  }

  function clearClaim(session) {
    session.token?.fill(0);
    session.token = null;
    session.linkDigest?.fill(0);
    session.linkDigest = null;
    if (session.claimCleared) return;
    session.claimCleared = true;
    try { onEnd(session.id); } catch {}
  }

  function finish(session, state) {
    if (current !== session) return;
    current = null;
    session.state = state;
    last = view(session);
    clearTimeout(session.timer);
    session.cancelListen?.();
    session.server?.close();
    for (const socket of session.sockets) socket.destroy();
    session.sockets.clear();
    session.envelope?.fill(0);
    session.envelope = null;
    session.key?.fill(0);
    session.key = null;
    clearClaim(session);
    notify(session);
  }

  function check(session) {
    if (current !== session) return false;
    if (now() >= session.expiresAt) {
      finish(session, 'expired');
      return false;
    }
    try {
      if (session.canContinue() !== false) return current === session;
    } catch {}
    finish(session, 'stopped');
    return false;
  }

  function status(id) {
    const session = current;
    if (session && check(session) && (id === undefined || id === session.id)) return view(session);
    return id === undefined || id === last.id ? { ...last } : { state: 'idle' };
  }

  function stop(id) {
    if (current && (id === undefined || id === current.id)) finish(current, 'stopped');
    return status(id);
  }

  function canCopy(id, uri) {
    const session = current;
    if (!session || session.id !== id || session.state !== 'ready' || typeof uri !== 'string' ||
        uri.length > 256 || !check(session) || !session.linkDigest) return false;
    const digest = crypto.createHash('sha256').update(uri).digest();
    try { return crypto.timingSafeEqual(digest, session.linkDigest); }
    finally { digest.fill(0); }
  }

  function serve(session, req, res) {
    if (!check(session)) { req.socket.destroy(); return; }
    const valid = session.state === 'ready' && req.method === 'GET' && req.headers.host === session.authority &&
      !req.headers['transfer-encoding'] && (!req.headers['content-length'] || req.headers['content-length'] === '0') &&
      /^\/[A-Za-z0-9_-]{32}$/.test(req.url || '') && req.url.length === 33 &&
      crypto.timingSafeEqual(session.token, Buffer.from(req.url.slice(1), 'ascii'));
    if (!valid) {
      res.writeHead(404, { 'Connection': 'close', 'Cache-Control': 'no-store', 'Content-Length': 0 }).end();
      return;
    }

    session.state = 'sending';
    session.server.close();
    for (const socket of session.sockets) if (socket !== req.socket) socket.destroy();
    clearClaim(session);
    notify(session);
    if (current !== session) return;
    res.once('finish', () => finish(session, 'delivered'));
    res.once('close', () => finish(session, 'failed'));
    res.writeHead(200, {
      'Connection': 'close', 'Content-Type': 'application/json', 'Content-Length': session.envelope.length,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    }).end(session.envelope);
  }

  function listen(session, address) {
    const server = http.createServer({
      maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 10_000, connectionsCheckingInterval: 1000,
    }, (req, res) => serve(session, req, res));
    session.server = server;
    server.maxConnections = 32;
    server.setTimeout(10_000, (socket) => socket.destroy());
    server.on('clientError', (_err, socket) => socket.destroy());
    server.on('upgrade', (_req, socket) => socket.destroy());
    server.on('connect', (_req, socket) => socket.destroy());
    server.on('connection', (socket) => {
      if (!check(session) || session.state === 'sending') { socket.destroy(); return; }
      session.sockets.add(socket);
      socket.once('close', () => session.sockets.delete(socket));
    });
    return new Promise((resolve, reject) => {
      session.cancelListen = () => reject(stopped());
      server.on('error', () => {
        reject(new ShareError('无法在所选网卡启动传输，请重新选择'));
        finish(session, 'failed');
      });
      server.listen({ host: address, port: 0, exclusive: true }, () => {
        if (!check(session)) { server.close(); return; }
        session.cancelListen = null;
        const bound = server.address();
        resolve(bound && typeof bound === 'object' ? bound.port : 0);
      });
    });
  }

  async function start(input, canContinue = () => true) {
    if (current && check(current)) throw new ShareError('已有传输正在进行，请先停止');
    if (!input || !interfaces().some(({ address }) => address === input.address)) throw new ShareError('请选择可用的局域网网卡');
    const id = input.id === undefined ? crypto.randomUUID() : input.id;
    if (typeof id !== 'string' || id.length !== 36 || !sessionPattern.test(id) || id === last.id) throw new ShareError('传输编号无效');
    const session = { id, state: 'starting', expiresAt: now() + PAIR_TTL_MS, sockets: new Set(), canContinue,
      server: null, timer: null, token: null, linkDigest: null, envelope: null, cancelListen: null,
      authority: '', key: null, claimCleared: false };
    const ensureActive = () => { if (!check(session)) throw stopped(); };
    current = session;
    session.timer = setTimeout(() => finish(session, 'expired'), PAIR_TTL_MS);
    session.timer.unref();
    let plain;
    try {
      ensureActive();
      plain = await buildPairPayload(store, input, ensureActive, notebook);
      ensureActive();
      session.key = crypto.randomBytes(32);
      session.envelope = encryptPairPayload(plain, session.key);
      plain.fill(0);
      const port = await listen(session, input.address);
      ensureActive();
      if (!port) throw new ShareError('无法在所选网卡启动传输，请重新选择');
      const randomToken = crypto.randomBytes(24);
      const token = randomToken.toString('base64url');
      randomToken.fill(0);
      session.token = Buffer.from(token, 'ascii');
      session.authority = `${input.address}:${port}`;
      const uri = `sshdeck://pair?v=1&u=${encodeURIComponent(`http://${session.authority}/${token}`)}&k=${session.key.toString('base64url')}`;
      session.key.fill(0);
      session.key = null;
      session.linkDigest = crypto.createHash('sha256').update(uri).digest();
      clearTimeout(session.timer);
      session.expiresAt = now() + PAIR_TTL_MS;
      session.timer = setTimeout(() => finish(session, 'expired'), PAIR_TTL_MS);
      session.timer.unref();
      session.state = 'ready';
      return { ...view(session), uri };
    } catch (error) {
      finish(session, 'failed');
      if (error instanceof ShareError) throw error;
      throw new ShareError('无法准备所选配置，请重新选择');
    } finally { plain?.fill(0); }
  }
  return { interfaces, start, status, stop, canCopy };
}

module.exports = {
  createLanShare, isPairIPv4, listPairInterfaces, selectPairConfig, buildPairPayload, encryptPairPayload,
  readPairPrivateKey, MAX_PAIR_BODY, MAX_PRIVATE_KEY, PAIR_TTL_MS,
};
