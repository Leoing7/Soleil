// @ts-check
'use strict';
// Remote desktop devices: the saved fields, their checks, the .rdp file Windows' own client
// (mstsc.exe) opens, and reading an existing .rdp file back into a device.

const net = require('node:net');
const crypto = require('node:crypto');
const { domainToASCII } = require('node:url');
const { rdpText, validPort, validAlias, windowsPath } = require('./rdp-input');

const COLORS = ['coral', 'jade', 'lilac', 'sky', 'amber', 'emerald', 'vermilion'];
const NETWORK = ['auto', 'lan', 'broadband', 'mobile'];
const AUDIO = ['local', 'remote', 'off'];
const SCALES = [0, 100, 125, 150, 175, 200, 250, 300];
const MAX_APPS = 100;
const MAX_DEVICES = 500;

const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const pick = (v, list, d) => (list.includes(v) ? v : d);
const int = (v, min, max, d) => (Number.isInteger(v) && v >= min && v <= max ? v : d);
const newId = () => crypto.randomBytes(8).toString('hex');

/** A host name, IPv4 or IPv6 address an RDP client can dial. */
function rdpHost(value, label = '地址') {
  rdpText(value, label, 253, true);
  const bare = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  if (net.isIP(bare)) return bare;
  if (/[:/\\@?#%[\]\s]/.test(value)) throw new Error(`${label}无效`);
  const domain = domainToASCII(value);
  if (!domain || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.?$/.test(domain)) throw new Error(`${label}无效`);
  return value;
}

function cleanApp(a) {
  const name = rdpText(String(a?.name ?? ''), '程序名称', 256, true).trim();
  const program = String(a?.program ?? '').trim();
  if (program.startsWith('||')) { if (!validAlias(program.slice(2))) throw new Error(`「${name}」的程序别名无效`); }
  else windowsPath(program);
  const args = rdpText(String(a?.args ?? ''), '启动参数', 1024);
  const workingDir = String(a?.workingDir ?? '').trim();
  if (workingDir) windowsPath(workingDir, false);
  return { id: typeof a?.id === 'string' && /^[a-f0-9]{16}$/.test(a.id) ? a.id : newId(), name, program, args, workingDir };
}

/** The RDP server's system. Remote programs (RemoteApp) exist only on Windows servers. */
const SYSTEMS = ['windows', 'macos', 'linux'];

/** Whether a device can open remote programs: a Windows client talking to a Windows server. */
function offersRemoteApps(device, platform = process.platform) {
  return platform === 'win32' && (device?.system ?? 'windows') === 'windows';
}

/** Validates and normalizes a device as the editor sends it. Throws on a field the user must fix. */
function cleanDevice(d) {
  if (!d || typeof d !== 'object') throw new Error('设备无效');
  const name = rdpText(String(d.name ?? '').trim(), '名称', 128, true);
  const route = d.route?.kind === 'ssh' ? { kind: 'ssh', hostId: rdpText(String(d.route.hostId ?? ''), 'SSH 主机', 128, true) } : { kind: 'direct' };
  const hostText = String(d.host ?? '').trim() || (route.kind === 'ssh' ? '127.0.0.1' : '');
  const host = rdpHost(hostText);
  const port = Number(d.port ?? 3389);
  if (!validPort(port)) throw new Error('端口无效');
  const username = rdpText(String(d.username ?? '').trim(), '用户名', 256);
  const display = d.display || {};
  const width = int(display.width, 0, 8192, 0), height = int(display.height, 0, 8192, 0);
  const experience = d.experience || {};
  const redirect = d.redirect || {};
  const wolMac = String(d.wolMac ?? '').trim();
  if (wolMac && !/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(wolMac)) throw new Error('MAC 地址无效');
  if (Array.isArray(d.apps) && d.apps.length > MAX_APPS) throw new Error(`每台设备最多保存 ${MAX_APPS} 个远程程序`);
  const apps = Array.isArray(d.apps) ? d.apps.map(cleanApp) : [];
  return {
    id: typeof d.id === 'string' && /^[a-f0-9]{16}$/.test(d.id) ? d.id : newId(),
    name, host, port, username,
    group: rdpText(String(d.group ?? '').trim(), '分组', 64),
    color: pick(d.color, COLORS, COLORS[parseInt(crypto.createHash('sha1').update(name).digest('hex').slice(0, 2), 16) % COLORS.length]),
    route,
    system: pick(d.system, SYSTEMS, 'windows'),
    display: {
      mode: pick(display.mode, ['window', 'fullscreen'], 'window'),
      width: width && height ? width : 0, height: width && height ? height : 0,
      multimon: bool(display.multimon, false),
      smartSizing: bool(display.smartSizing, true),
      dynamicResolution: bool(display.dynamicResolution, true),
      scale: SCALES.includes(display.scale) ? display.scale : 0,
    },
    experience: {
      network: pick(experience.network, NETWORK, 'auto'),
      wallpaper: bool(experience.wallpaper, true),
      fontSmoothing: bool(experience.fontSmoothing, true),
      bitmapCache: bool(experience.bitmapCache, true),
      reconnect: bool(experience.reconnect, true),
    },
    redirect: {
      clipboard: bool(redirect.clipboard, true),
      drives: bool(redirect.drives, false),
      audio: pick(redirect.audio, AUDIO, 'local'),
      microphone: bool(redirect.microphone, false),
      printers: bool(redirect.printers, false),
      smartcards: bool(redirect.smartcards, false),
    },
    savePassword: bool(d.savePassword, false),
    wolMac,
    notes: rdpText(String(d.notes ?? ''), '备注', 2000).replace(/\s+$/, ''),
    apps,
    createdAt: Number.isFinite(d.createdAt) ? d.createdAt : Date.now(),
    lastConnectedAt: Number.isFinite(d.lastConnectedAt) ? d.lastConnectedAt : 0,
  };
}

/** Per-device loopback address for a tunnelled device, so "TERMSRV/<address>" credentials stay apart. */
function loopbackFor(id) {
  const h = crypto.createHash('sha1').update(String(id)).digest();
  return `127.${1 + (h[0] % 250)}.${h[1]}.${1 + (h[2] % 250)}`;
}

function endpoint(address, port) {
  return net.isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`;
}

const CONNECTION_TYPE = { auto: 7, lan: 6, broadband: 4, mobile: 2 };

/**
 * The .rdp file for one connection. address/port: where the client dials (the device, or the local
 * end of an SSH tunnel). app: a RemoteApp program, or none for the whole desktop.
 */
function buildDeviceRdp(device, { address, port, app = null }) {
  const d = device;
  const user = d.username;
  const lines = [
    `full address:s:${endpoint(address, port)}`,
    ...(user ? [`username:s:${user}`] : []),
    'prompt for credentials:i:' + (d.savePassword ? 0 : 1),
    'promptcredentialonce:i:1',
    'authentication level:i:2',
    'enablecredsspsupport:i:1',
    `autoreconnection enabled:i:${d.experience.reconnect ? 1 : 0}`,
    `connection type:i:${CONNECTION_TYPE[d.experience.network]}`,
    `networkautodetect:i:${d.experience.network === 'auto' ? 1 : 0}`,
    `bandwidthautodetect:i:${d.experience.network === 'auto' ? 1 : 0}`,
    `disable wallpaper:i:${d.experience.wallpaper ? 0 : 1}`,
    `allow font smoothing:i:${d.experience.fontSmoothing ? 1 : 0}`,
    `bitmapcachepersistenable:i:${d.experience.bitmapCache ? 1 : 0}`,
    `redirectclipboard:i:${d.redirect.clipboard ? 1 : 0}`,
    `drivestoredirect:s:${d.redirect.drives ? '*' : ''}`,
    `audiomode:i:${{ local: 0, remote: 1, off: 2 }[d.redirect.audio]}`,
    `audiocapturemode:i:${d.redirect.microphone ? 1 : 0}`,
    `redirectprinters:i:${d.redirect.printers ? 1 : 0}`,
    `redirectsmartcards:i:${d.redirect.smartcards ? 1 : 0}`,
    `use multimon:i:${d.display.multimon ? 1 : 0}`,
  ];
  if (d.display.scale) lines.push(`desktopscalefactor:i:${d.display.scale}`);
  if (app) {
    lines.push('remoteapplicationmode:i:1', `remoteapplicationname:s:${app.name}`, `remoteapplicationprogram:s:${app.program}`);
    if (app.args) lines.push(`remoteapplicationcmdline:s:${app.args}`);
    if (app.workingDir) lines.push(`shell working directory:s:${app.workingDir}`);
    lines.push('disableremoteappcapscheck:i:1', 'alternate shell:s:rdpinit.exe');
  } else {
    lines.push(`screen mode id:i:${d.display.mode === 'fullscreen' ? 2 : 1}`,
      `smart sizing:i:${d.display.smartSizing ? 1 : 0}`,
      `dynamic resolution:i:${d.display.dynamicResolution ? 1 : 0}`);
    if (d.display.width && d.display.height) lines.push(`desktopwidth:i:${d.display.width}`, `desktopheight:i:${d.display.height}`);
  }
  return Buffer.from(`\ufeff${lines.join('\r\n')}\r\n`, 'utf8');
}

/** Reads a .rdp file (UTF-16 or UTF-8) into editor fields; unknown lines are ignored. */
function parseRdp(buf, fallbackName = '') {
  let text;
  if (buf[0] === 0xff && buf[1] === 0xfe) text = buf.subarray(2).toString('utf16le');
  else if (buf.length > 1 && buf[1] === 0 && buf[0] !== 0) text = buf.toString('utf16le');
  else text = buf.toString('utf8').replace(/^\ufeff/, '');
  const f = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([^:]+):([isb]):(.*)$/.exec(line.trim());
    if (m) f.set(m[1].trim().toLowerCase(), m[2] === 'i' ? Number(m[3]) : m[3]);
  }
  const full = String(f.get('full address') || '');
  if (!full) throw new Error('文件中没有连接地址');
  let host = full, port = Number(f.get('server port')) || 3389;
  const v6 = /^\[(.+)\](?::(\d+))?$/.exec(full);
  if (v6) { host = v6[1]; if (v6[2]) port = Number(v6[2]); }
  else if ((full.match(/:/g) || []).length === 1) { const [a, b] = full.split(':'); host = a; port = Number(b) || port; }
  const audio = { 0: 'local', 1: 'remote', 2: 'off' }[Number(f.get('audiomode'))] || 'local';
  const type = Number(f.get('connection type'));
  const device = {
    name: fallbackName || host, host, port, username: String(f.get('username') || ''),
    display: {
      mode: f.get('screen mode id') === 2 ? 'fullscreen' : 'window',
      width: Number(f.get('desktopwidth')) || 0, height: Number(f.get('desktopheight')) || 0,
      multimon: f.get('use multimon') === 1, smartSizing: f.get('smart sizing') !== 0,
      dynamicResolution: f.get('dynamic resolution') !== 0,
      scale: SCALES.includes(Number(f.get('desktopscalefactor'))) ? Number(f.get('desktopscalefactor')) : 0,
    },
    experience: {
      network: type === 6 ? 'lan' : type === 4 ? 'broadband' : type === 2 || type === 1 ? 'mobile' : 'auto',
      wallpaper: f.get('disable wallpaper') !== 1, fontSmoothing: f.get('allow font smoothing') !== 0,
      bitmapCache: f.get('bitmapcachepersistenable') !== 0, reconnect: f.get('autoreconnection enabled') !== 0,
    },
    redirect: {
      clipboard: f.get('redirectclipboard') !== 0, drives: !!String(f.get('drivestoredirect') || ''),
      audio, microphone: f.get('audiocapturemode') === 1, printers: f.get('redirectprinters') === 1,
      smartcards: f.get('redirectsmartcards') === 1,
    },
    apps: [],
  };
  if (f.get('remoteapplicationmode') === 1 && f.get('remoteapplicationprogram')) {
    device.apps.push({ name: String(f.get('remoteapplicationname') || f.get('remoteapplicationprogram')),
      program: String(f.get('remoteapplicationprogram')), args: String(f.get('remoteapplicationcmdline') || ''),
      workingDir: String(f.get('shell working directory') || '') });
  }
  return device;
}

/** Wake-on-LAN magic packet for a MAC address. */
function magicPacket(mac) {
  const bytes = Buffer.from(mac.replace(/[:-]/g, ''), 'hex');
  if (bytes.length !== 6) throw new Error('MAC 地址无效');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(bytes)]);
}

module.exports = { cleanDevice, cleanApp, offersRemoteApps, SYSTEMS, buildDeviceRdp, parseRdp, loopbackFor, magicPacket, rdpHost, COLORS, MAX_APPS, MAX_DEVICES };
