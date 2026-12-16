// @ts-check
'use strict';

// Addresses and routing tables: CIDR parsing and the three systems' route listings, as plain data.

const { isIP } = require('node:net');

/** @typedef {{ family: 4 | 6, dest: string, prefix: number, gateway: string | null, iface: string | null, metric: number | null, proto: string | null, isDefault: boolean, local: boolean }} Route */

/** @param {string} ip @returns {number[] | null} eight 16-bit groups */
function expand6(ip) {
  let text = ip.toLowerCase();
  /** @type {number[]} */
  let tail = [];
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const b = dotted[2].split('.').map(Number);
    tail = [(b[0] << 8) | b[1], (b[2] << 8) | b[3]];
    text = dotted[1].endsWith('::') ? dotted[1] : dotted[1].slice(0, -1);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const part = (/** @type {string} */ s) => (s ? s.split(':') : []);
  const head = part(halves[0]);
  const back = part(halves[1] ?? '');
  const fill = 8 - tail.length - head.length - back.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...back];
  const words = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : -1)).concat(tail);
  return words.length === 8 && words.every((w) => w >= 0) ? words : null;
}

/** @param {number[]} words */
function compress6(words) {
  let best = -1;
  let size = 0;
  for (let i = 0; i < 8;) {
    if (words[i]) { i++; continue; }
    let j = i;
    while (j < 8 && !words[j]) j++;
    if (j - i > size && j - i > 1) { best = i; size = j - i; }
    i = j;
  }
  const hex = words.map((w) => w.toString(16));
  return best < 0 ? hex.join(':') : `${hex.slice(0, best).join(':')}::${hex.slice(best + size).join(':')}`;
}

/** @param {string} ip @returns {number[] | null} */
function toBytes(ip) {
  const addr = String(ip).split('%', 1)[0];
  if (isIP(addr) === 4) return addr.split('.').map(Number);
  if (isIP(addr) !== 6) return null;
  const words = expand6(addr);
  return words && words.flatMap((w) => [w >> 8, w & 255]);
}

/** @param {number[]} bytes */
function fromBytes(bytes) {
  if (bytes.length === 4) return bytes.join('.');
  const words = [];
  for (let i = 0; i < 16; i += 2) words.push((bytes[i] << 8) | bytes[i + 1]);
  return compress6(words);
}

const masked = (/** @type {number[]} */ bytes, /** @type {number} */ prefix) =>
  bytes.map((b, i) => b & (0xff << (8 - Math.max(0, Math.min(8, prefix - i * 8)))) & 0xff);

/**
 * "10.1.2.3/8" -> { family: 4, addr: '10.0.0.0', prefix: 8, cidr: '10.0.0.0/8' }; a bare address is a host route.
 * @param {unknown} text
 */
function parseCidr(text) {
  const m = String(text ?? '').trim().match(/^([^/\s]+)(?:\/(\d{1,3}))?$/);
  const bytes = m && toBytes(m[1]);
  if (!m || !bytes) return null;
  const max = bytes.length * 8;
  const prefix = m[2] === undefined ? max : Number(m[2]);
  if (prefix > max) return null;
  const addr = fromBytes(masked(bytes, prefix));
  return { family: /** @type {4 | 6} */ (bytes.length === 4 ? 4 : 6), addr, prefix, cidr: `${addr}/${prefix}`, host: prefix === max };
}

/** Whether an address (IPv4, IPv6 or IPv4-mapped IPv6) lies in a network. */
function contains(cidr, ip) {
  const net = parseCidr(cidr);
  let bytes = toBytes(String(ip || '').trim());
  if (!net || !bytes) return false;
  if (bytes.length === 16 && net.family === 4 && bytes.slice(0, 10).every((b) => !b) && bytes[10] === 255 && bytes[11] === 255) bytes = bytes.slice(12);
  if ((bytes.length === 4 ? 4 : 6) !== net.family) return false;
  return fromBytes(masked(bytes, net.prefix)) === net.addr;
}

// Multicast, broadcast, loopback and link-local entries every system carries; hidden by default.
const NOISE = ['224.0.0.0/4', '255.255.255.255/32', '127.0.0.0/8', 'ff00::/8', 'fe80::/10', '::1/128'];

/** @returns {Route | null} */
function route(family, dest, { gateway = null, iface = null, metric = null, proto = null } = {}) {
  const net = dest === 'default' ? parseCidr(family === 6 ? '::/0' : '0.0.0.0/0') : parseCidr(dest);
  if (!net) return null;
  const hostOwn = net.host && /^(local|Local)$/.test(String(proto));
  return {
    family: net.family, dest: net.cidr, prefix: net.prefix,
    gateway: gateway || null, iface: iface ? String(iface).slice(0, 128) : null,
    metric: Number.isSafeInteger(metric) && metric >= 0 ? metric : null,
    proto: proto ? String(proto).slice(0, 40) : null,
    isDefault: net.prefix === 0,
    local: hostOwn || NOISE.some((n) => contains(n, net.addr) && parseCidr(n).prefix <= net.prefix),
  };
}

const LINUX_TYPES = new Set(['unicast', 'local', 'broadcast', 'multicast', 'throw', 'unreachable', 'prohibit', 'blackhole', 'nat', 'anycast']);

function linuxPairs(tokens) {
  /** @type {Record<string, string>} */
  const out = {};
  for (let i = 0; i < tokens.length - 1; i++) {
    const key = tokens[i];
    if (!['via', 'dev', 'metric', 'proto', 'src'].includes(key)) continue;
    if (key === 'via' && /^inet6?$/.test(tokens[i + 1])) i++;
    out[key] = tokens[++i];
  }
  return out;
}

/** `ip -4 route show` then a "@@SDV6" line then `ip -6 route show`. @param {string} output @returns {Route[]} */
function parseLinuxRoutes(output) {
  const rows = [];
  let family = 4;
  /** @type {{ dest: string, metric?: string, proto: string | null } | null} */
  let multipath = null;
  for (const line of output.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    if (tokens[0] === '@@SDV6') { family = 6; multipath = null; continue; }
    if (/^\s/.test(line) && tokens[0] === 'nexthop') {
      if (!multipath) continue;
      const hop = linuxPairs(tokens.slice(1));
      const row = route(family, multipath.dest, { gateway: hop.via, iface: hop.dev, metric: Number(multipath.metric), proto: multipath.proto });
      if (row) rows.push(row);
      continue;
    }
    const type = LINUX_TYPES.has(tokens[0]) ? tokens.shift() : null;
    const dest = tokens.shift() || '';
    const kv = linuxPairs(tokens);
    const proto = type && type !== 'unicast' ? type : kv.proto || null;
    if (!kv.via && !kv.dev && !type) { multipath = { dest, metric: kv.metric, proto }; continue; }
    multipath = null;
    const row = route(family, dest, { gateway: kv.via, iface: kv.dev, metric: Number(kv.metric), proto });
    if (row) rows.push(row);
  }
  return rows;
}

// macOS prints networks shortened: "10.20.30/24", "192.168.50" (a /24), "127" (a /8).
function macDest(dest, family) {
  if (dest === 'default') return dest;
  const [addr, prefix] = dest.split('/');
  if (family === 6) return addr.split('%', 1)[0] + (prefix ? `/${prefix}` : '');
  const parts = addr.split('.');
  if (parts.length > 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return '';
  const bits = prefix ?? String(parts.length * 8);
  while (parts.length < 4) parts.push('0');
  return `${parts.join('.')}/${bits}`;
}

/** `netstat -rn`. @param {string} output @returns {Route[]} */
function parseMacRoutes(output) {
  const rows = [];
  let family = 0;
  /** @type {string[] | null} */
  let columns = null;
  for (const line of output.split(/\r?\n/)) {
    if (/^Internet:/.test(line)) { family = 4; columns = null; continue; }
    if (/^Internet6:/.test(line)) { family = 6; columns = null; continue; }
    const tokens = line.trim().split(/\s+/).filter(Boolean);
    if (!family || !tokens.length) continue;
    if (tokens[0] === 'Destination') { columns = tokens; continue; }
    if (!columns) continue;
    const at = (/** @type {string} */ name) => { const i = columns?.indexOf(name) ?? -1; return i >= 0 ? tokens[i] : undefined; };
    const flags = at('Flags') || '';
    // W: entries cloned from a route for one neighbour (the ARP / neighbour cache), not routes anyone set up
    if (flags.includes('W')) continue;
    const gateway = tokens[1] || '';
    const direct = !gateway || /^link#\d+$/.test(gateway) || /^(?:[0-9a-f]{1,2}:){5}[0-9a-f]{1,2}$/i.test(gateway);
    const row = route(family, macDest(tokens[0], family), { gateway: direct ? null : gateway, iface: at('Netif'), proto: flags });
    if (row) rows.push(row);
  }
  return rows;
}

/** The JSON array the Windows listing script prints. @param {string} output @returns {Route[]} */
function parseWindowsRoutes(output) {
  let entries;
  try { entries = JSON.parse(output.trim().replace(/^\uFEFF/, '') || '[]'); } catch { throw new Error('无法读取 Windows 路由表'); }
  if (entries && !Array.isArray(entries)) entries = [entries];
  if (!Array.isArray(entries)) throw new Error('无法读取 Windows 路由表');
  return entries.flatMap((entry) => {
    if (!entry || typeof entry.dest !== 'string') return [];
    const hop = typeof entry.hop === 'string' && !/^(?:0\.0\.0\.0|::)$/.test(entry.hop) ? entry.hop : null;
    const row = route(entry.family === 'IPv6' ? 6 : 4, entry.dest, { gateway: hop, iface: entry.iface, metric: Number(entry.metric), proto: entry.proto });
    return row ? [row] : [];
  });
}

/** @param {Route[]} rows */
function sortRoutes(rows) {
  const key = (/** @type {Route} */ r) => toBytes(r.dest.split('/')[0]) || [];
  return rows.sort((a, b) => {
    if (a.family !== b.family) return a.family - b.family;
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    const x = key(a), y = key(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return a.prefix - b.prefix || (a.metric ?? 0) - (b.metric ?? 0);
  });
}

module.exports = { parseCidr, contains, parseLinuxRoutes, parseMacRoutes, parseWindowsRoutes, sortRoutes };
