// @ts-check
'use strict';
// Remote desktop devices: saved in <userData>/devices.json, opened with Windows' own Remote Desktop
// Connection (mstsc.exe). On macOS the generated .rdp goes to the system's default .rdp app.
// Saved passwords live only in Windows Credential Manager ("TERMSRV/<address>"), never here.

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { writeJsonFiles } = require('../shared/config-files');
const { cleanDevice, rdpHost, buildDeviceRdp, parseRdp, loopbackFor, magicPacket, offersRemoteApps, MAX_APPS, MAX_DEVICES } = require('../shared/rdp-device');
const { discoverClients, clientCommand, freerdpFile } = require('./rdp-handlers');

const PROBE_MS = 2500;

const { powershell, credentials, CRED_PS } = require('./windows-credentials');
const { TempRdpFiles } = require('./rdp-launch');
const targetFor = (d) => 'TERMSRV/' + (d.route.kind === 'ssh' ? loopbackFor(d.id) : d.host);

// ---- storage ----
class DeviceStore {
  constructor(dir) {
    this.file = path.join(dir, 'devices.json');
    this.devices = [];
    this.pending = null;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data.pendingCredential) {
        const { id, target } = data.pendingCredential;
        if (!/^[a-f0-9]{16}$/.test(id) || typeof target !== 'string' || !target.startsWith('TERMSRV/') || rdpHost(target.slice(8)) !== target.slice(8)) throw new Error('凭据恢复记录无效');
        this.pending = { id, target };
      }
      for (const raw of Array.isArray(data?.devices) ? data.devices : []) {
        try {
          const d = cleanDevice(raw);
          const credTarget = raw.credTarget === targetFor(d) ? raw.credTarget : '';
          const secret = typeof raw.secret === 'string' && raw.secret.length <= 8192 ? raw.secret : '';
          this.devices.push({ ...d, credTarget, secret, tagged: raw.tagged === true });
        }
        catch (err) {
          // Never silently discard an oversized saved list on the next unrelated write.
          if (Array.isArray(raw?.apps) && raw.apps.length > MAX_APPS) this.loadError = err.message;
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') this.loadError = err.message;
    }
  }

  get(id) { return this.devices.find((d) => d.id === id) || null; }

  commit(devices, pending = this.pending) {
    if (this.loadError) throw new Error('设备列表文件已损坏，未保存更改');
    writeJsonFiles([[this.file, { version: 1, devices, pendingCredential: pending || undefined }]]);
    this.pending = pending;
    this.devices = devices;
  }

  view() { return this.devices.map(({ credTarget, secret, tagged, ...d }) => ({ ...d, hasPassword: !!credTarget || !!secret })); }
}

// ---- reachability ----
// An X.224 Connection Request (TPKT, with an RDP negotiation request for TLS and CredSSP): an RDP
// server answers with a TPKT packet. A bare TCP connect is not enough, since a local proxy may
// accept any connection on behalf of an unreachable address.
const X224_CR = Buffer.from('030000130ee000000000000100080003000000', 'hex');
function probe(host, port, ms = PROBE_MS) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = net.connect({ host, port });
    let settled = false;
    const done = (ok) => { if (settled) return; settled = true; sock.destroy(); resolve(ok ? Date.now() - t0 : -1); };
    sock.setTimeout(ms, () => done(false));
    sock.once('connect', () => sock.write(X224_CR));
    sock.once('data', (buf) => done(buf[0] === 0x03 && buf[1] === 0x00));
    sock.once('error', () => done(false));
    sock.once('end', () => done(false));
  });
}

function wake(mac) {
  const packet = magicPacket(mac);
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    s.once('error', (err) => { s.close(); reject(err); });
    s.bind(() => {
      s.setBroadcast(true);
      s.send(packet, 9, '255.255.255.255', (err) => { s.close(); err ? reject(err) : resolve(true); });
    });
  });
}

/**
 * @param {{ dir: string, core: any, hosts: () => any[], dialog: any, send: (ch: string, ...a: any[]) => void,
 *   platform?: string, spawnClient?: typeof spawn, creds?: typeof credentials, activate?: typeof powershell, clients?: typeof discoverClients,
 *   vault?: { seal: (v: string) => string, open: (v: string) => string } | null }} o
 */
function createDevices({ dir, core, hosts, dialog, send, platform = process.platform, spawnClient = spawn, creds = credentials, activate = powershell, clients = discoverClients, vault = null }) {
  const store = new DeviceStore(dir);
  const temp = new TempRdpFiles(path.join(os.tmpdir(), 'soleil-rdp-' + crypto.randomUUID()));
  /** @type {Map<string, { id: string, deviceId: string, appId: string, title: string, pid: number, startedAt: number, child: any, file: string }>} */
  const sessions = new Map();
  const pushDevices = () => send('dev:changed', store.view());
  const sessionView = () => [...sessions.values()].map(({ child, file, ...s }) => s);
  const pushSessions = () => send('dev:sessions', sessionView());
  const isWin = platform === 'win32';
  // Linux keeps a device's password sealed by the system keyring (Electron safeStorage) in the
  // device list itself, and hands it to FreeRDP on stdin when connecting.
  const isLinux = platform === 'linux' && !!vault;

  // Journal only the destination of a new write. A crash between CredWrite and
  // publishing the device must not leave an unreferenced Windows credential.
  async function recover() {
    if (!isWin || !store.pending || store.loadError) return;
    const { target, id } = store.pending;
    if (!store.devices.some((d) => d.credTarget?.toLowerCase() === target.toLowerCase())) {
      await creds.remove(target, id);
    }
    store.commit(store.devices, null);
  }
  let recoveryError = '';
  let queue = recover().catch(() => { recoveryError = '未能清理中断保存的凭据，请检查 Windows 凭据管理器'; });
  const ready = queue;
  function serialize(fn) {
    return (...args) => {
      const result = queue.then(async () => {
        if (store.loadError) throw new Error('设备列表文件已损坏，未保存更改');
        await recover();
        recoveryError = '';
        return fn(...args);
      });
      queue = result.catch(() => {});
      return result;
    };
  }
  const shared = (id, target) => store.devices.some((d) => d.id !== id && d.credTarget?.toLowerCase() === target.toLowerCase());
  const drop = async (d) => {
    if (isWin && d?.credTarget && !shared(d.id, d.credTarget)) await creds.remove(d.credTarget, d.id, !d.tagged);
  };

  async function saveDevice(input, password) {
    const next = cleanDevice(input);
    if (next.route.kind === 'ssh' && !hosts().some((h) => h.id === next.route.hostId)) throw new Error('所选 SSH 主机不存在');
    const old = store.get(next.id);
    if (!old && store.devices.length >= MAX_DEVICES) throw new Error(`最多保存 ${MAX_DEVICES} 台设备`);
    const target = targetFor(next);
    const same = old?.credTarget?.toLowerCase() === target.toLowerCase();
    const writing = isWin && next.savePassword && typeof password === 'string' && !!password;
    const changed = old && (old.username !== next.username || old.port !== next.port ||
      old.route.hostId !== next.route.hostId || old.host !== next.host || old.route.kind !== next.route.kind);
    let credTarget = old?.credTarget || '';
    let secret = old?.secret || '';
    if (isLinux) {
      if (!next.savePassword || (changed && !(typeof password === 'string' && password))) secret = '';
      if (next.savePassword && typeof password === 'string' && password) secret = vault.seal(password);
    }
    try {
      if (writing) {
        if (shared(next.id, target)) throw new Error('另一台设备已保存同一地址的凭据，请先清除或取消保存密码');
        if (!same) store.commit(store.devices, { id: next.id, target });
        await creds.write(target, next.username, password, next.id, !!same && !old.tagged);
        credTarget = target;
      }
      if (isWin && old?.credTarget && (writing ? !same : !next.savePassword || changed)) {
        await drop(old);
        if (!writing) credTarget = '';
      }
      const record = { ...next, createdAt: old?.createdAt || next.createdAt, lastConnectedAt: old?.lastConnectedAt || 0,
        savePassword: isWin ? !!credTarget : isLinux ? !!secret : next.savePassword, credTarget, secret, tagged: writing || old?.tagged === true };
      store.commit(old ? store.devices.map((d) => (d.id === next.id ? record : d)) : [...store.devices, record], isWin ? null : store.pending);
    } catch (err) {
      await recover();
      throw err;
    }
    pushDevices();
    return store.view().find((d) => d.id === next.id);
  }

  async function removeDevice(id) {
    const d = store.get(id);
    if (!d) return false;
    await drop(d);
    store.commit(store.devices.filter((x) => x.id !== id));
    pushDevices();
    return true;
  }

  async function clearPassword(id) {
    const d = store.get(id);
    if (!d) throw new Error('设备不存在');
    await drop(d);
    store.commit(store.devices.map((x) => (x.id === id ? { ...x, credTarget: '', secret: '', savePassword: false } : x)));
    pushDevices();
  }

  const save = serialize(saveDevice);
  const remove = serialize(removeDevice);
  const forgetPassword = serialize(clearPassword);

  async function endpointFor(d) {
    if (d.route.kind !== 'ssh') return { address: d.host, port: d.port };
    if (!hosts().some((h) => h.id === d.route.hostId)) throw new Error('该设备所经的 SSH 主机已删除，请编辑设备');
    const bindHost = isWin ? loopbackFor(d.id) : '127.0.0.1';
    const bridge = await core.call('rdp.bridgeOpen', { hostId: d.route.hostId, remotePort: d.port, remoteHost: d.host, bindHost });
    return { address: bridge.localHost, port: bridge.localPort };
  }

  async function connect({ id, appId }) {
    await queue;
    const d = store.get(id);
    if (!d) throw new Error('设备不存在');
    const app = appId ? d.apps.find((a) => a.id === appId) : null;
    if (appId && !app) throw new Error('远程程序不存在');
    if (app && !offersRemoteApps(d, platform)) throw new Error('远程程序只支持 Windows 客户端连接 Windows 服务端');
    const { address, port } = await endpointFor(d);
    if (store.get(id) !== d) throw new Error('设备已变更，请重试');
    const bytes = buildDeviceRdp({ ...d, savePassword: (isWin && !!d.credTarget) || (isLinux && !!d.secret) }, { address, port, app });
    const file = temp.write(platform === 'linux' ? freerdpFile(bytes) : bytes);
    try {
      store.commit(store.devices.map((x) => (x.id === id ? { ...x, lastConnectedAt: Date.now() } : x)));
      pushDevices();
      if (platform === 'linux') return await startLinux(d, app, file);
      if (!isWin) {
        const cmd = clientCommand(await clients(), 'auto', file);
        await new Promise((resolve, reject) => execFile(cmd.file, cmd.args, (err) => (err ? reject(err) : resolve(undefined))));
        return { tracked: false };
      }
      const mstsc = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'mstsc.exe');
      const child = spawnClient(mstsc, [file], { stdio: 'ignore', windowsHide: false });
      return await track(d, app, file, child);
    } catch (err) { temp.discard(file); throw err; }
  }

  // FreeRDP's SDL client: it asks for a missing password and for an unknown certificate in its own
  // window. With /from-stdin it reads the saved password from stdin instead, when the server asks.
  async function startLinux(d, app, file) {
    const cmd = clientCommand(await clients(), 'auto', file);
    const password = d.secret && vault ? vault.open(d.secret) : '';
    const child = spawnClient(cmd.file, [...cmd.args, ...(password ? ['/from-stdin'] : [])], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin?.on('error', () => {});
    child.stdin?.end(password ? password + '\n' : '');
    return track(d, app, file, child);
  }

  async function track(d, app, file, child) {
    const sid = crypto.randomUUID();
    const end = () => {
      temp.discard(file);
      if (sessions.delete(sid)) pushSessions();
    };
    child.once('exit', end);
    child.once('close', end);
    await new Promise((resolve, reject) => {
      child.on('error', (err) => { if (!sessions.has(sid)) reject(err); });
      child.once('spawn', () => {
        sessions.set(sid, { id: sid, deviceId: d.id, appId: app?.id || '', title: app ? app.name + ' · ' + d.name : d.name,
          pid: child.pid, startedAt: Date.now(), child, file });
        pushSessions();
        resolve(undefined);
      });
    });
    return { tracked: sessions.has(sid), sessionId: sid };
  }

  async function focus(sessionId) {
    const s = sessions.get(sessionId);
    if (!s) throw new Error('会话已结束');
    if (!isWin) throw new Error('请从任务栏切换到远程桌面窗口');
    const result = await activate(`(New-Object -ComObject WScript.Shell).AppActivate(${Number(s.pid)})`, '');
    if (result !== 'True') throw new Error('无法切换到远程桌面窗口，请检查会话是否已结束');
    return true;
  }

  function disconnect(sessionId) {
    const s = sessions.get(sessionId);
    if (!s) return false;
    if (s.child.kill() === false) throw new Error('无法断开远程桌面会话');
    return true;
  }

  async function exportFile(parent, id) {
    const d = store.get(id);
    if (!d) throw new Error('设备不存在');
    if (d.route.kind === 'ssh') throw new Error('经 SSH 主机连接的设备无法导出');
    const r = await dialog.showSaveDialog(parent, { title: '导出 .rdp 文件', defaultPath: `${d.name.replace(/[\\/:*?"<>|]+/g, '-')}.rdp`, filters: [{ name: 'RDP', extensions: ['rdp'] }] });
    if (r.canceled || !r.filePath) return { canceled: true };
    fs.writeFileSync(r.filePath, buildDeviceRdp(d, { address: d.host, port: d.port }));
    return { canceled: false, file: r.filePath };
  }

  async function importFiles(parent) {
    const r = await dialog.showOpenDialog(parent, { title: '导入 .rdp 文件', properties: ['openFile', 'multiSelections'], filters: [{ name: 'RDP', extensions: ['rdp'] }] });
    if (r.canceled || !r.filePaths.length) return { added: 0 };
    let added = 0;
    const errors = [];
    for (const file of r.filePaths.slice(0, 50)) {
      try {
        await save(parseRdp(fs.readFileSync(file), path.basename(file, path.extname(file))));
        added++;
      } catch (err) { errors.push(`${path.basename(file)}：${err.message}`); }
    }
    return { added, errors };
  }

  async function reach(ids) {
    const out = {};
    await Promise.all(store.devices.filter((d) => (!ids || ids.includes(d.id)) && d.route.kind === 'direct').map(async (d) => {
      out[d.id] = await probe(d.host, d.port);
    }));
    return out;
  }

  async function wakeDevice(id) {
    const d = store.get(id);
    if (!d?.wolMac) throw new Error('该设备未设置 MAC 地址');
    await wake(d.wolMac);
    return true;
  }

  function closeAll() {
    temp.clear();
  }

  return {
    store, list: () => store.view(), sessions: sessionView, save, remove, forgetPassword, connect, focus, disconnect,
    exportFile, importFiles, reach, wake: wakeDevice, closeAll, ready, loadError: () => store.loadError || recoveryError,
  };
}

function registerDeviceIpc(ipcMain, devices, senderWin, activeSession = () => () => {}) {
  const guard = (fn) => async (e, ...args) => { activeSession()(); return fn(e, ...args); };
  ipcMain.handle('dev:list', guard(async () => { await devices.ready; return { devices: devices.list(), sessions: devices.sessions(), error: devices.loadError() }; }));
  ipcMain.handle('dev:save', guard((_e, device, password) => devices.save(device, password)));
  ipcMain.handle('dev:delete', guard((_e, id) => devices.remove(id)));
  ipcMain.handle('dev:forgetPassword', guard((_e, id) => devices.forgetPassword(id)));
  ipcMain.handle('dev:connect', guard((_e, args) => devices.connect(args || {})));
  ipcMain.handle('dev:focus', guard((_e, id) => devices.focus(id)));
  ipcMain.handle('dev:disconnect', guard((_e, id) => devices.disconnect(id)));
  ipcMain.handle('dev:reach', guard((_e, ids) => devices.reach(Array.isArray(ids) ? ids : undefined)));
  ipcMain.handle('dev:wake', guard((_e, id) => devices.wake(id)));
  ipcMain.handle('dev:export', guard((e, id) => devices.exportFile(senderWin(e), id)));
  ipcMain.handle('dev:import', guard((e) => devices.importFiles(senderWin(e))));
}

module.exports = { createDevices, registerDeviceIpc, DeviceStore, credentials, probe, CRED_PS };
