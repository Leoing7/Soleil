// @ts-check
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { relativeKey, portableRoot } = require('../shared/ssh-locations');
const { utils } = require('ssh2');
const { fingerprint } = require('./knownhosts');
const { expandHome, MAX_JUMP_DEPTH } = require('./pool');
const { rotationHostFields } = require('../shared/config-validators');
const keys = require('./keys');
const authorized = require('./authorized-keys');

const rotating = new WeakSet();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function routeOf(engine, host) {
  const route = [];
  const seen = new Set();
  while (host) {
    if (seen.has(host.id) || route.length >= MAX_JUMP_DEPTH) throw new Error('主机的跳板链无效');
    seen.add(host.id);
    route.push(rotationHostFields(host));
    if (!host.jumpHostId) return route;
    host = engine.host(host.jumpHostId);
  }
  throw new Error('主机或跳板配置已变化，请重新选择');
}

function sameRoute(engine, expected) {
  return expected.every((fields) => {
    const current = engine.host(fields.id);
    return current && same(rotationHostFields(current), fields);
  });
}

function pathKey(name) {
  const file = path.resolve(expandHome(name));
  return process.platform === 'win32' ? file.toLowerCase() : file;
}

function actualPath(name) {
  try { return pathKey(fs.realpathSync(expandHome(name))); } catch { return pathKey(name); }
}

function readMaterial(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 1024 * 1024) throw new Error('无法读取私钥文件');
    const bytes = Buffer.alloc(st.size);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error('私钥文件已变化');
    return bytes;
  } finally { fs.closeSync(fd); }
}

function parsedFingerprint(material, passphrase) {
  try {
    const parsed = utils.parseKey(material, passphrase || undefined);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!(key instanceof Error) && key?.isPrivateKey()) return fingerprint(key.getPublicSSH());
  } catch {}
  return null;
}

function sourceFingerprint(engine, file) {
  const material = readMaterial(file);
  try {
    const plain = parsedFingerprint(material);
    if (plain) return plain;
    const source = actualPath(file);
    for (const host of engine.config?.hosts || []) {
      if (!host.passphrase || !host.keyPath || actualPath(host.keyPath) !== source) continue;
      const old = parsedFingerprint(material, host.passphrase);
      if (old) return old;
    }
    return null;
  } finally { material.fill(0); }
}

function fileFingerprint(file, passphrase) {
  try {
    const material = readMaterial(expandHome(file));
    try { return parsedFingerprint(material, passphrase); } finally { material.fill(0); }
  } catch { return null; }
}

function confirmedIndependent(host, oldPath, oldFingerprint) {
  if (host.auth === 'password') return true;
  if (host.auth !== 'key') return false;
  const candidates = [];
  if (host.privateKey) candidates.push(parsedFingerprint(host.privateKey, host.passphrase));
  if (host.keyPath) {
    if (actualPath(host.keyPath) === oldPath) return false;
    candidates.push(fileFingerprint(host.keyPath, host.passphrase));
  }
  return candidates.length > 0 && candidates.every((fp) => fp && fp !== oldFingerprint);
}

async function checkSession(engine, { peer, sessionEpoch, rotationId }) {
  const ended = () => new Error('应用会话已结束，请重新操作');
  if (!peer || peer.closed || !engine.clients.has(peer)) throw ended();
  if (engine.store && typeof rotationId === 'string') {
    if (await peer.call('gui.remoteRotationCheck', { rotationId }, 10000) !== true) throw ended();
  } else {
    if (peer.role !== 'gui' || !Number.isSafeInteger(sessionEpoch) ||
        await peer.call('gui.rotationCheck', { sessionEpoch }, 10000) !== true) throw ended();
  }
}

function checkMaterial(file, material) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || (process.platform !== 'win32' && (st.mode & 0o077))) throw new Error('新私钥文件已变化');
  const current = readMaterial(file);
  try { if (!current.equals(material)) throw new Error('新私钥文件已变化'); } finally { current.fill(0); }
}

async function probeNew(engine, host, material, passphrase, expectedFingerprint, action) {
  const probe = { ...host, auth: 'key', keyPath: undefined, privateKey: material, passphrase, password: undefined, agentPath: undefined };
  let verified = false;
  await engine.pool.probe(probe, { interactive: false, diagnostic: true }, async (conn) => {
    const auth = conn.authentication;
    if (conn.host.id !== host.id || auth?.method !== 'publickey' || auth.uncertain ||
        auth.fingerprints?.length !== 1 || auth.fingerprints[0] !== expectedFingerprint) throw new Error('新公钥登录校验失败');
    verified = true;
    if (action) await action(conn);
  });
  if (!verified) throw new Error('未收到新公钥的登录验证结果');
}

async function saveHost(engine, change, peer) {
  if (engine.store) return engine._cfgCall('rotateHostKey', [change]);
  return engine.localCfgOp('rotateHostKey', [change], peer);
}

async function revokeOnConnection(host, conn, oldFingerprint, newFingerprint, authorizedFile, beforeRevoke) {
  const scope = {
    host: (id) => id === host.id ? host : undefined,
    pool: {
      acquire: async (id) => {
        await beforeRevoke();
        if (id !== host.id || conn.state !== 'ready') throw new Error('验证连接已关闭');
        conn.ref();
        return conn;
      },
    },
  };
  const versions = new Set();
  for (;;) {
    const view = await authorized.listAuthorized(scope, host.id);
    if (view.uncertain || view.file !== authorizedFile ||
        !view.rows.some((r) => r.kind === 'key' && r.fingerprint === newFingerprint && r.protected)) {
      throw new Error('无法确认同一份远端公钥文件包含已验证的新公钥');
    }
    const old = view.rows.find((r) => r.kind === 'key' && r.fingerprint === oldFingerprint);
    if (!old) return versions.size ? 'revoked' : 'absent';
    if (versions.has(view.version) || versions.size >= 100) throw new Error('远端公钥文件持续变化，请手动核对');
    versions.add(view.version);
    await authorized.revokeAuthorized(scope, host.id, { line: old.line, version: view.version }, beforeRevoke);
  }
}

function homeKey(file) {
  if (portableRoot()) return relativeKey(file);
  return '~/' + path.relative(os.homedir(), file).split(path.sep).join('/');
}

function rotationEvents(engine, requestId) {
  const visible = typeof requestId === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(requestId);
  return (step, status, hostId) => {
    if (visible) engine.emitEvent('keys.rotateProgress', { requestId, step, status, hostId });
  };
}

async function rotate(engine, { hostIds, oldPath, name, passphrase, revoke = false, requestId } = {}, session = {}) {
  if (rotating.has(engine)) throw new Error('已有密钥轮换正在进行');
  rotating.add(engine);
  let material;
  try {
    const old = typeof oldPath === 'string' && keys.list().keys.find((item) => !item.error && pathKey(item.path) === pathKey(oldPath));
    if (!old) throw new Error('请选择当前后台可用的私钥文件');
    if (typeof name !== 'string' || name.trim() !== name || (passphrase !== undefined && typeof passphrase !== 'string')) {
      throw new Error('新私钥文件名或口令格式无效');
    }
    const work = keys.configuredHosts(engine, hostIds).map((host) => ({
      host, expected: routeOf(engine, host), result: { hostId: host.id, status: 'pending' }, file: null,
    }));
    const report = rotationEvents(engine, requestId);
    const check = () => checkSession(engine, session);
    await check();
    const oldFingerprint = revoke === true ? sourceFingerprint(engine, old.path) : null;
    report('generate', 'running');
    const generated = keys.generate({ type: 'ed25519', name, passphrase });
    material = readMaterial(generated.path);
    const newFingerprint = parsedFingerprint(material, passphrase);
    if (!newFingerprint || newFingerprint === oldFingerprint ||
        newFingerprint !== authorized.parseAuthorized(Buffer.from(generated.publicKey))[0]?.fingerprint) throw new Error('无法验证新密钥对');
    const keyPath = homeKey(generated.path);
    report('generate', 'done');

    report('install', 'running');
    for (const item of work) {
      const { host, expected, result } = item;
      report('install', 'installing', host.id);
      try {
        await check();
        if (!sameRoute(engine, expected)) throw new Error('主机配置已变化');
        const installed = await keys.copyId(engine, host.id, generated.publicKey, async (conn) => {
          await check();
          if (!sameRoute(engine, expected) || !same(rotationHostFields(conn.host), expected[0])) throw new Error('主机配置已变化');
        });
        item.file = installed.file;
        result.install = installed.added ? 'added' : 'exists';
      } catch {
        Object.assign(result, { status: 'install_error', error: '未能安装新公钥，请检查连接和写入权限' });
        report('install', result.status, host.id);
        continue;
      }
      report('install', 'verifying', host.id);
      try {
        await check();
        if (!sameRoute(engine, expected)) throw new Error('主机配置已变化');
        await probeNew(engine, host, material, passphrase, newFingerprint);
        result.status = 'verified';
      } catch {
        Object.assign(result, { status: 'verify_error', error: '新密钥独立登录未通过' });
      }
      report('install', result.status, host.id);
    }
    report('install', 'done');

    report('migrate', 'running');
    // Store the destination first when a selected host also serves as its jump host.
    const byDepth = [...work].sort((a, b) => b.expected.length - a.expected.length);
    for (const { host, expected, result } of byDepth) {
      if (result.status !== 'verified') continue;
      report('migrate', 'saving', host.id);
      try {
        await check();
        checkMaterial(generated.path, material);
        if (!sameRoute(engine, expected)) throw new Error('主机配置已变化');
        await saveHost(engine, { hostId: host.id, expected, keyPath, passphrase: passphrase || null, sessionEpoch: session.sessionEpoch }, session.peer);
        result.status = 'migrated';
      } catch {
        Object.assign(result, { status: 'config_error', error: '无法保存主机配置，请检查当前配置' });
      }
      report('migrate', result.status, host.id);
    }

    let revokeReason;
    if (revoke === true) {
      const oldFile = actualPath(old.path);
      const selected = new Set(work.map(({ host }) => host.id));
      const updatedRoute = (expected) => expected.map((fields) => selected.has(fields.id) ? { ...fields, auth: 'key', keyPath } : fields);
      const dependenciesClear = () => Array.isArray(engine.config?.hosts) && engine.config.hosts.every((h) =>
        selected.has(h.id) || confirmedIndependent(h, oldFile, oldFingerprint));
      const verifiedConfigs = () => work.every(({ host, result, expected }) => {
        const current = engine.host(host.id);
        return result.status === 'migrated' && current && !current.privateKey &&
          (current.passphrase || null) === (passphrase || null) && sameRoute(engine, updatedRoute(expected));
      });
      if (!verifiedConfigs()) revokeReason = '部分主机尚未验证并迁移，已保留旧公钥';
      else if (!oldFingerprint) revokeReason = '无法确认旧密钥指纹，已保留旧公钥';
      else if (!dependenciesClear()) revokeReason = '其他配置可能仍依赖旧密钥，已保留旧公钥';
      if (revokeReason) {
        for (const { result } of work) result.revoke = 'retained';
      } else {
        const beforeRevoke = async () => {
          await check();
          checkMaterial(generated.path, material);
          if (!verifiedConfigs() || !dependenciesClear()) throw new Error('主机配置或密钥依赖已变化');
        };
        for (const { host, result, file } of work) {
          report('migrate', 'revoking', host.id);
          try {
            await beforeRevoke();
            if (!file) throw new Error('无法确认远端公钥文件');
            const current = engine.host(host.id);
            await probeNew(engine, current, material, current.passphrase, newFingerprint, async (conn) => {
              result.revoke = await revokeOnConnection(host, conn, oldFingerprint, newFingerprint, file, beforeRevoke);
            });
            report('migrate', result.revoke, host.id);
          } catch {
            result.revoke = 'error';
            result.error = '未能确认旧公钥吊销结果，请在远端授权公钥中核对';
            report('migrate', 'revoke_error', host.id);
          }
        }
      }
    }
    report('migrate', 'done');
    return { path: generated.path, results: work.map(({ result }) => result), revokeReason };
  } finally {
    material?.fill(0);
    rotating.delete(engine);
  }
}

module.exports = { rotate, rotationHostFields };
