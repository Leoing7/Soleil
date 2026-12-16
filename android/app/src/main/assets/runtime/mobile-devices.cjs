'use strict';
const fs = require('node:fs');
const path = require('node:path');
const dgram = require('node:dgram');
const { isIPv4 } = require('node:net');

const MAX_APPS = 100;
class TooManyApps extends Error {
  constructor() { super('每台设备最多保存 100 条远程程序'); }
}
const MAX_PASSWORD = 4096;
const BROADCAST = '255.255.255.255';
const LOOPBACK = '127.0.0.1';
const deviceId = (id) => typeof id === 'string' && /^[a-f0-9]{16}$/.test(id);
const secretKey = (id) => 'd:' + id + ':password';
const deviceFile = (devices) => ({ version: 1, devices });
const record = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

function checkFields(row, fields) {
  if (!record(row) || Object.hasOwn(row, 'password') || Object.hasOwn(row, 'secret')) throw new Error('设备字段无效');
  for (const key of fields) {
    const value = row[key];
    // Check untrimmed input, including trailing line breaks and Unicode line separators.
    if (value !== undefined && (typeof value !== 'string' || /[\x00-\x1f\x7f-\x9f\u2028\u2029\ufeff]/.test(value))) {
      throw new Error('设备字段不能含有控制字符或换行');
    }
  }
}

function checkedDevice(raw, requireId = true) {
  const { cleanDevice } = require('./src/shared/rdp-device');
  checkFields(raw, ['id', 'name', 'host', 'username', 'group', 'notes', 'wolMac']);
  if ((requireId || raw.id !== undefined) && !deviceId(raw.id)) throw new Error('设备 ID 无效');
  if (raw.apps !== undefined && !Array.isArray(raw.apps)) throw new Error('远程程序列表无效');
  if (raw.apps?.length > MAX_APPS) throw new TooManyApps();
  for (const app of raw.apps || []) checkFields(app, ['id', 'name', 'program', 'args', 'workingDir']);
  if (raw.route !== undefined) {
    checkFields(raw.route, ['kind', 'hostId']);
    if (!['direct', 'ssh'].includes(raw.route.kind)) throw new Error('设备连接方式无效');
  }
  if (raw.port !== undefined && typeof raw.port !== 'number' &&
      (typeof raw.port !== 'string' || !/^\d{1,5}$/.test(raw.port))) throw new Error('端口无效');
  if (raw.host && /[\s\\/@?#%]/.test(raw.host.trim())) throw new Error('地址无效');
  const next = cleanDevice(raw);
  if (next.wolMac && !/^[\da-f]{2}([:-])[\da-f]{2}(?:\1[\da-f]{2}){4}$/i.test(next.wolMac)) {
    throw new Error('MAC 地址无效');
  }
  if (new Set(next.apps.map((app) => app.id)).size !== next.apps.length) throw new Error('远程程序 ID 重复');
  return next;
}

function checkedList(rows) {
  const { MAX_DEVICES } = require('./src/shared/rdp-device');
  if (!Array.isArray(rows) || rows.length > MAX_DEVICES) throw new Error('设备列表无效或超过 500 台');
  const result = rows.map((row) => checkedDevice(row));
  if (new Set(result.map((device) => device.id)).size !== result.length) throw new Error('设备 ID 重复');
  return result;
}

function parsePairDevices(rows, secrets = {}) {
  const devices = rows === undefined ? [] : checkedList(rows);
  const owners = new Set(devices.map((d) => secretKey(d.id)));
  const deviceSecrets = new Map();
  for (const [key, value] of Object.entries(secrets)) {
    if (!key.startsWith('d:')) continue;
    if (!owners.has(key) || typeof value !== 'string' || !value || value.length > MAX_PASSWORD) {
      throw new Error('设备凭据无效');
    }
    deviceSecrets.set(key, value);
  }
  return { devices, deviceSecrets };
}

function requireRoute(device, hosts) {
  if (device.route.kind === 'ssh' && !hosts.some((h) => h.id === device.route.hostId)) {
    throw new Error('请选择有效的 SSH 主机');
  }
}

function wake(mac, address = BROADCAST) {
  const { magicPacket } = require('./src/shared/rdp-device');
  if (!mac) throw new Error('请填写 MAC 地址');
  // A numeric, private destination only. Never resolve the device host or accept a caller's port.
  if (!isIPv4(address) || (address !== BROADCAST &&
      !/^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(address))) {
    throw new Error('仅允许局域网唤醒');
  }
  const bytes = magicPacket(mac);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      try { socket.close(); } catch {}
      if (error) reject(new Error('唤醒包发送失败，请检查局域网连接'));
      else resolve(true);
    };
    socket.once('error', finish);
    socket.bind(() => {
      try {
        socket.setTTL(1);
        if (address === BROADCAST) socket.setBroadcast(true);
        socket.send(bytes, 9, address, finish);
      } catch (error) { finish(error); }
    });
  });
}

function createDevices(engine, store) {
  const { RdpBridge } = require('./src/core/rdp-bridge');
  const { buildDeviceRdp, MAX_DEVICES } = require('./src/shared/rdp-device');
  const { writeJsonFiles } = require('./src/shared/config-files');
  const file = path.join(store.dir, 'devices.json');
  const bridges = new Map();
  let rows = [];
  let damaged = '';
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data?.version !== 1) throw new Error('设备列表版本无效');
    rows = checkedList(data.devices);
  } catch (error) {
    if (error.code !== 'ENOENT') damaged = error instanceof TooManyApps ? error.message : '设备列表文件已损坏，未覆盖原文件';
  }

  function checkStore() {
    if (damaged) throw new Error(damaged);
  }
  function get(id) {
    checkStore();
    const row = rows.find((device) => device.id === id);
    if (!row) throw new Error('设备不存在');
    return row;
  }
  const activePort = (id) => bridges.get(id)?.list()[0]?.localPort || 0;
  function view(row) {
    const port = activePort(row.id);
    return { ...row, hasPassword: row.savePassword && store.hasSecret(secretKey(row.id)), activePort: port, active: !!port };
  }
  function close({ id, port }) {
    const bridge = bridges.get(id);
    if (!bridge || (port !== undefined && port !== activePort(id))) return false;
    bridges.delete(id);
    const active = bridge.busy();
    bridge.closeAll();
    return active;
  }

  function commit(devices, changes = []) {
    // ConfigStore commits the auxiliary JSON file and Keystore-sealed changes together.
    store.commitImport(null, changes, false, { file, data: deviceFile(devices) });
    rows = devices;
  }

  function save({ device, password }) {
    checkStore();
    if (password !== undefined && (typeof password !== 'string' || password.length > MAX_PASSWORD)) {
      throw new Error('设备密码无效');
    }
    const previous = device?.id ? get(device.id) : null;
    if (!previous && rows.length >= MAX_DEVICES) throw new Error('最多保存 500 台设备');
    const next = checkedDevice(device, false);
    requireRoute(next, store.data.hosts);
    const sameTarget = previous && previous.host === next.host && previous.port === next.port &&
      previous.username === next.username && previous.route.kind === next.route.kind &&
      previous.route.hostId === next.route.hostId;
    const key = secretKey(next.id);
    const keep = sameTarget && previous.savePassword && store.hasSecret(key);
    next.savePassword = device.savePassword !== false && !!(password || keep);
    next.createdAt = previous?.createdAt ?? Date.now();
    next.lastConnectedAt = previous?.lastConnectedAt ?? 0;
    const value = next.savePassword ? password || undefined : null;
    commit(previous ? rows.map((d) => d === previous ? next : d) : [...rows, next], [[key, value]]);
    if (!sameTarget) close({ id: next.id });
    return view(next);
  }

  function remove({ id }) {
    const old = get(id);
    commit(rows.filter((d) => d !== old), [[secretKey(id), null]]);
    close({ id });
    return true;
  }

  async function open({ id, appId, directOnly }) {
    const row = get(id);
    requireRoute(row, store.data.hosts);
    const app = appId ? row.apps.find((candidate) => candidate.id === appId) : null;
    if (appId && !app) throw new Error('远程程序不存在');
    const forwarded = row.route.kind === 'ssh';
    if (forwarded && directOnly === true) return { needsForward: true };
    let address = row.host;
    let port = row.port;
    let bridge;
    const existingPort = activePort(id);
    if (forwarded) {
      // The persistent Engine intentionally has no desktop RemoteApp RPC. Use just its
      // loopback bridge, one per device so closing one never interrupts another device.
      bridge = bridges.get(id) || new RdpBridge(engine);
      if (bridge.busy() && !existingPort) throw new Error('设备转发正在建立，请稍候');
      bridges.set(id, bridge);
      const endpoint = await bridge.open(row.route.hostId, row.port, { remoteHost: row.host, bindHost: LOOPBACK });
      if (bridges.get(id) !== bridge) throw new Error('设备已更改，请重试');
      address = endpoint.localHost;
      port = endpoint.localPort;
    }
    const reused = forwarded && port === existingPort;
    try {
      if (get(id) !== row) throw new Error('设备已更改，请重试');
      const rdp = buildDeviceRdp(row, { address, port, app }).toString('utf8');
      commit(rows.map((d) => d === row ? { ...d, lastConnectedAt: Date.now() } : d));
      return { rdp, address, port, forwarded, reused };
    } catch (error) {
      if (bridge && !reused) close({ id, port });
      throw error;
    }
  }

  function planImport(incoming, deviceSecrets, hosts) {
    checkStore();
    const additions = incoming.filter(({ id }) => !rows.some((d) => d.id === id));
    if (additions.length + rows.length > MAX_DEVICES) throw new Error('最多保存 500 台设备');
    const changes = [];
    const added = additions.map((device) => {
      requireRoute(device, hosts);
      const key = secretKey(device.id);
      const password = deviceSecrets.get(key);
      changes.push([key, password || null]);
      return { ...device, savePassword: !!password };
    });
    return { added, changes, secrets: changes.filter(([, value]) => value).length };
  }

  function importWithConfig(plan, config, changes, notebookWrite) {
    const devices = [...rows, ...plan.added];
    const data = deviceFile(devices);
    const secrets = [...changes, ...plan.changes];
    if (!notebookWrite) store.commitImport(config, secrets, false, { file, data });
    else {
      // ConfigStore has one auxiliary slot. If the notebook needs it, publish the
      // credential-free device list first and restore it if the combined commit fails.
      const existed = fs.existsSync(file);
      writeJsonFiles([[file, data]]);
      try { store.commitImport(config, secrets, false, notebookWrite); }
      catch (error) {
        if (existed) writeJsonFiles([[file, deviceFile(rows)]]);
        else fs.unlinkSync(file);
        throw error;
      }
    }
    rows = devices;
  }

  return {
    planImport, importWithConfig,
    count: () => [...bridges.values()].filter((bridge) => bridge.busy()).length,
    closeAll() {
      for (const bridge of bridges.values()) bridge.closeAll();
      bridges.clear();
    },
    closeRoute: (hostId) => { for (const bridge of bridges.values()) bridge.closeRoute(hostId); },
    handlers: {
      'devices.list': () => { checkStore(); return rows.map(view); },
      'devices.save': save,
      'devices.delete': remove,
      'devices.wake': ({ id, address }) => wake(get(id).wolMac, address),
      'devices.close': close,
      'devices.open': open,
      'devices.readSecret': ({ id }) => {
        const password = get(id).savePassword && store.getSecret(secretKey(id));
        if (!password) throw new Error('没有可用的已存密码');
        return password;
      },
    },
  };
}

module.exports = { createDevices, parsePairDevices, TooManyApps };
