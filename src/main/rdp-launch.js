// @ts-check
'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { domainToASCII } = require('node:url');
const { randomUUID } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { writeJsonFiles } = require('../shared/config-files');
const { appFields, rdpText, validAlias, validPort, windowsPath } = require('../shared/rdp-input');
const { discoverClients, clientCommand, normalizeClientId, freerdpFile } = require('./rdp-handlers');

const SCALES = [100, 125, 150, 175, 200];
const MAX_AGE = 10 * 60 * 1000;

function readSettings(value) {
  const { clientId: savedClient, transport = 'ssh', clipboard = true, multimon = true, scale = 100 } = value ?? {};
  const clientId = normalizeClientId(savedClient);
  if (transport !== 'ssh' && transport !== 'direct') throw new Error('RDP 连接方式无效');
  if (typeof clipboard !== 'boolean' || typeof multimon !== 'boolean' || !SCALES.includes(scale)) throw new Error('RDP 显示选项无效');
  return { clientId, transport, clipboard, multimon, scale };
}

function rdpAddress(address, port) {
  rdpText(address, 'RDP 地址', 253, true);
  if (!validPort(port)) throw new Error('RDP 端口无效');
  const bare = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  if (net.isIP(bare) === 6) return `[${bare}]:${port}`;
  const domain = domainToASCII(address);
  if (!/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.?$/.test(domain) ||
      /[:/\\@?#%[\]\s]/.test(address)) throw new Error('RDP 地址无效');
  return `${domain}:${port}`;
}

function buildRdp({
  address, port, username = '', mode = 'desktop', appName = '', program = '',
  cmdline = '', workingDir = '', clipboard = true, multimon = true, scale = 100,
}) {
  const endpoint = rdpAddress(address, port);
  rdpText(username, 'RDP 用户名', 256);
  rdpText(appName, '应用名称', 256, mode === 'app');
  rdpText(program, '应用程序', 512, mode === 'app');
  rdpText(cmdline, '启动参数', 1024);
  rdpText(workingDir, '工作目录', 512);
  readSettings({ clipboard, multimon, scale });
  const lines = [
    `full address:s:${endpoint}`, ...(username ? [`username:s:${username}`] : []),
    'prompt for credentials:i:1', 'authentication level:i:2',
    `redirectclipboard:i:${clipboard ? 1 : 0}`, 'drivestoredirect:s:',
    `use multimon:i:${multimon ? 1 : 0}`, 'span monitors:i:0',
    `desktopscalefactor:i:${scale}`, 'audiomode:i:0',
  ];
  if (mode === 'app') {
    if (program.startsWith('||')) {
      if (!validAlias(program.slice(2))) throw new Error('RemoteApp 别名无效');
    } else windowsPath(program);
    if (workingDir) windowsPath(workingDir, false);
    lines.push('remoteapplicationmode:i:1', `remoteapplicationname:s:${appName}`, `remoteapplicationprogram:s:${program}`);
    if (cmdline) lines.push(`remoteapplicationcmdline:s:${cmdline}`);
    lines.push('disableremoteappcapscheck:i:1', 'alternate shell:s:rdpinit.exe');
    if (workingDir) lines.push(`shell working directory:s:${workingDir}`);
  } else if (mode === 'desktop') lines.push('remoteapplicationmode:i:0', 'smart sizing:i:1');
  else throw new Error('RDP 模式无效');
  return Buffer.from(`\ufeff${lines.join('\r\n')}\r\n`, 'utf8');
}

async function startClient(command, spawnProcess = spawn, execProcess = execFile) {
  const { file, args, detached } = command;
  if (detached) {
    const child = spawnProcess(file, args, { detached: true, stdio: 'ignore' });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(undefined); });
    });
  } else {
    await new Promise((resolve, reject) => execProcess(file, args, (err) => err ? reject(err) : resolve(undefined)));
  }
}

class TempRdpFiles {
  constructor(root = path.join(os.tmpdir(), 'ssh-deck-rdp-' + process.pid), maxAge = MAX_AGE) {
    this.root = root;
    this.maxAge = maxAge;
    this.timers = new Map();
    this.created = false;
  }

  statRoot() {
    const stat = fs.lstatSync(this.root);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('RDP 临时目录权限不安全');
    return stat;
  }

  write(bytes) {
    try { fs.mkdirSync(this.root, { mode: 0o700 }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
    this.statRoot();
    this.created = true;
    const file = path.join(this.root, randomUUID() + '.rdp');
    fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
    this.timers.set(file, setTimeout(() => this.discard(file), this.maxAge).unref());
    return file;
  }

  discard(file) {
    clearTimeout(this.timers.get(file));
    this.timers.delete(file);
    try { fs.unlinkSync(file); } catch {}
  }

  clear() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    if (!this.created) return;
    try { this.statRoot(); fs.rmSync(this.root, { recursive: true, force: true }); } catch {}
    this.created = false;
  }
}

function cleanPrefs(value = {}) {
  const { settings, customApps = [], favorites = [] } = value;
  if (!Array.isArray(customApps) || customApps.length > 100 || !Array.isArray(favorites) || favorites.length > 500) {
    throw new Error('自定义应用或收藏数量无效');
  }
  return {
    settings: readSettings(settings), customApps: customApps.map(appFields),
    favorites: [...new Set(favorites.map((key) => rdpText(key, '收藏标识', 4096, true)))],
  };
}

class RdpPreferences {
  constructor(dir) { this.file = path.join(dir, 'rdp-prefs.json'); }

  read() {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      throw new Error('RDP 偏好文件格式无效');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return {};
    }
  }

  get(id) {
    const data = this.read();
    return cleanPrefs(Object.hasOwn(data, id) ? data[id] : undefined);
  }

  save(id, value) {
    const prefs = cleanPrefs(value);
    writeJsonFiles([[this.file, { ...this.read(), [id]: prefs }]]);
    return prefs;
  }
}

function saveExport(file, bytes) {
  if (!path.isAbsolute(file) || path.extname(file).toLowerCase() !== '.rdp') throw new Error('请选择 .rdp 文件');
  const temporary = path.join(path.dirname(file), `.ssh-deck-${randomUUID()}.rdp.tmp`);
  fs.writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temporary, file); }
  finally { try { fs.unlinkSync(temporary); } catch {} }
}

function createRdpLauncher({
  core, store, dialog, activeSession, temp = new TempRdpFiles(), clients = discoverClients, launchClient = startClient,
}) {
  const prefs = () => new RdpPreferences(store.dir);
  const hostFor = (id) => {
    const host = typeof id === 'string' && store.data.hosts.find((item) => item.id === id);
    if (!host) throw new Error('主机不存在');
    return host;
  };
  const signature = (host) => JSON.stringify([host.host, host.port, host.username, host.jumpHostId]);
  function request(args) {
    const checkSession = activeSession();
    const host = hostFor(args?.hostId);
    const expected = signature(host);
    const recheck = () => {
      checkSession();
      if (signature(hostFor(host.id)) !== expected) throw new Error('主机连接已更改，请重新操作');
    };
    const settings = readSettings(args.settings);
    const mode = args.mode ?? 'desktop';
    if (mode !== 'app' && mode !== 'desktop') throw new Error('RDP 模式无效');
    const app = mode === 'app' ? appFields(args.app) : undefined;
    const alias = args.app?.alias;
    if (mode === 'app' && alias !== undefined && !validAlias(alias)) throw new Error('RemoteApp 别名无效');
    return { host, recheck, settings, mode, app, alias };
  }

  async function prepare({ host, recheck, settings, mode, app, alias }) {
    recheck();
    const status = await core.call('rdp.probe', { hostId: host.id });
    recheck();
    if (!status.readyForDesktop || (mode === 'app' && !status.readyForRemoteApp)) {
      throw new Error('远端 RDP 尚未就绪，请重新检测');
    }
    if (mode === 'app' && status.allowListMode !== 'disabled' && !validAlias(alias)) throw new Error('应用尚未加入 RemoteApp 白名单');
    const bridge = settings.transport === 'ssh' ? await core.call('rdp.bridgeOpen', { hostId: host.id, remotePort: status.rdpPort }) : null;
    recheck();
    const bytes = buildRdp({
      address: bridge?.localHost ?? host.host, port: bridge?.localPort ?? status.rdpPort,
      username: host.username, mode, appName: app?.name, cmdline: app?.args, workingDir: app?.workingDir,
      program: app && (status.allowListMode === 'disabled' ? app.path : '||' + alias),
      ...settings,
    });
    return { bytes, bridge };
  }

  return {
    async clients() {
      activeSession()();
      const list = await clients();
      return { ...list, clients: list.clients.map(({ id, name, available, isDefault }) => ({ id, name, available, isDefault })) };
    },
    getPrefs(id) { activeSession()(); return prefs().get(hostFor(id).id); },
    savePrefs(id, value) { activeSession()(); return prefs().save(hostFor(id).id, value); },
    async launch(args) {
      const req = request(args);
      const list = await clients();
      clientCommand(list, req.settings.clientId, '');
      const { bytes, bridge } = await prepare(req);
      req.recheck();
      const file = temp.write(list.platform === 'linux' ? freerdpFile(bytes) : bytes);
      try {
        const command = clientCommand(list, req.settings.clientId, file);
        try { await launchClient(command); }
        catch (err) {
          if (list.platform !== 'win32' || req.settings.clientId !== 'auto' || err.code !== 'ENOENT') throw err;
          const fallback = clientCommand({ platform: 'win32', clients: [] }, 'auto', file);
          if (fallback.file.toLowerCase() === command.file.toLowerCase()) throw err;
          req.recheck();
          await launchClient(fallback);
        }
      } catch (err) { temp.discard(file); throw err; }
      return { bridge };
    },
    async exportFile(parent, args) {
      const req = request(args);
      const name = (req.app?.name || req.host.name || 'remote-desktop').replace(/[^A-Za-z0-9\u3000-\u9fff._-]+/g, '-').slice(0, 64);
      const result = await dialog.showSaveDialog(parent, {
        title: '导出 RDP 连接文件', defaultPath: `${name || 'remote-desktop'}.rdp`,
        filters: [{ name: 'RDP', extensions: ['rdp'] }],
      });
      if (result.canceled || !result.filePath) return { canceled: true };
      const { bytes, bridge } = await prepare(req);
      req.recheck();
      saveExport(result.filePath, bytes);
      return { canceled: false, bridge };
    },
    clear() { temp.clear(); },
  };
}

module.exports = { buildRdp, discoverClients, clientCommand, startClient, TempRdpFiles, createRdpLauncher };
