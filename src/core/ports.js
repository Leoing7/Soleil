// @ts-check
'use strict';

const { isIP } = require('node:net');
const { commandOk, serverPlatform } = require('./admin-host');
const { psScript, shScript } = require('./rexec');
const { sudoCmd } = require('./shellfs');

const LINUX = 'export LC_ALL=C; ss -tlnpH 2>/dev/null || exec netstat -tlnp';
const MAC = 'export LC_ALL=C; lsof -nP -iTCP -sTCP:LISTEN; rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 1 ]';
const WINDOWS = `
$processes = @{}
Get-Process | ForEach-Object { $processes[[int]$_.Id] = $_.ProcessName }
$rows = @(Get-NetTCPConnection -State Listen | ForEach-Object {
  @{ addr = $_.LocalAddress; port = $_.LocalPort; pid = $_.OwningProcess; process = $processes[[int]$_.OwningProcess] }
})
[Console]::Out.WriteLine((ConvertTo-Json -InputObject $rows -Compress))`;

/** @typedef {{ proto: 'tcp', addr: string, port: number, pid: number | null, process: string | null, localOnly: boolean }} Port */

function endpoint(value, ipv6 = false) {
  const split = value.lastIndexOf(':');
  if (split < 0 || !/^\d+$/.test(value.slice(split + 1))) return null;
  let addr = value.slice(0, split).replace(/^\[(.*)\]$/, '$1');
  if (addr === '*') addr = ipv6 ? '::' : '0.0.0.0';
  return { addr, port: Number(value.slice(split + 1)) };
}

function loopback(addr) {
  const ip = addr.split('%', 1)[0].toLowerCase();
  if (isIP(ip) === 4) return ip.startsWith('127.');
  return /^(?:::|(?:0:){7})1$/.test(ip) || /^(?:::|(?:0:){5})ffff:(?:127\.|7f[0-9a-f]{2}:)/.test(ip);
}

/** @returns {Port | null} */
function portRow(local, pid, process) {
  if (!local || !Number.isInteger(local.port) || local.port < 1 || local.port > 65535) return null;
  const unscoped = local.addr.split('%', 1)[0];
  const version = isIP(unscoped);
  if (!version) return null;
  const addr = version === 4 ? unscoped : local.addr;
  return {
    proto: 'tcp', addr, port: local.port,
    pid: Number.isSafeInteger(pid) && pid >= 0 ? pid : null,
    process: typeof process === 'string' && process && process !== '-' ? process.slice(0, 256) : null,
    localOnly: loopback(local.addr),
  };
}

/** @param {string} output @returns {Port[]} */
function parseLinuxPorts(output) {
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    const ss = line.match(/^\s*(?:(tcp6?)\s+)?LISTEN\s+\d+\s+\d+\s+(\S+)\s+\S+\s*(.*)$/);
    const ns = line.match(/^\s*(tcp6?)\s+\d+\s+\d+\s+(\S+)\s+\S+\s+LISTEN\s*(.*)$/);
    const hit = ss || ns;
    if (!hit) continue;
    const owners = ss ? [...hit[3].matchAll(/\("((?:[^"\\]|\\.)*)",pid=(\d+),fd=\d+/g)].map((m) => [Number(m[2]), m[1]]) : [];
    const netstatOwner = ns && hit[3].match(/^(\d+)\/(.+)$/);
    if (netstatOwner) owners.push([Number(netstatOwner[1]), netstatOwner[2]]);
    if (!owners.length) owners.push([null, null]);
    for (const [pid, process] of owners) {
      const row = portRow(endpoint(hit[2], hit[1] === 'tcp6'), pid, process);
      if (row) rows.push(row);
    }
  }
  return rows;
}

/** @param {string} output @returns {Port[]} */
function parseMacPorts(output) {
  const rows = [];
  for (const line of output.split(/\r?\n/)) {
    const hit = line.match(/^\s*(\S+)\s+(\d+)\s+\S+\s+\S+\s+(IPv[46])\s+.*?\sTCP\s+(\S+)\s+\(LISTEN\)\s*$/);
    if (!hit) continue;
    const row = portRow(endpoint(hit[4], hit[3] === 'IPv6'), Number(hit[2]), hit[1]);
    if (row) rows.push(row);
  }
  return rows;
}

/** @param {string} output @returns {Port[]} */
function parseWindowsPorts(output) {
  try {
    const entries = JSON.parse(output.trim().replace(/^\uFEFF/, ''));
    if (!Array.isArray(entries)) throw new Error();
    return entries.flatMap((entry) => {
      if (!entry || typeof entry.addr !== 'string' || typeof entry.port !== 'number') return [];
      const row = portRow({ addr: entry.addr, port: entry.port }, entry.pid, entry.process);
      return row ? [row] : [];
    });
  } catch { throw new Error('无法读取 Windows 监听端口信息'); }
}

class Ports {
  constructor(engine) { this.engine = engine; }

  async list(hostId, { sudo = false, confirmed = false } = {}) {
    if (typeof hostId !== 'string' || !hostId) throw new Error('主机无效');
    if (sudo === true && confirmed !== true) throw new Error('请先确认以 root 身份查看监听进程');
    const conn = await this.engine.pool.acquire(hostId, { interactive: true });
    try {
      const platform = await serverPlatform(conn);
      const script = platform === 'Linux' ? LINUX : platform === 'Darwin' ? MAC : platform === 'Windows' ? WINDOWS : null;
      if (!script) throw new Error('此主机系统不支持查询监听端口');
      if (platform === 'Windows' && sudo === true) throw new Error('Windows 主机不支持 sudo 查询');
      const opts = { timeoutMs: 20000, maxBytes: 4 * 1024 * 1024 };
      let command = platform === 'Windows' ? psScript(script) : shScript(script);
      if (sudo === true) {
        const { pw } = await this.engine.files._sudo(conn, hostId, '以 root 身份查看监听进程');
        command = sudoCmd(script);
        if (pw) opts.input = Buffer.from(`${pw}\n`);
      }
      const result = await conn.exec(command, opts);
      if (!commandOk(result)) throw new Error('无法查询监听端口，请确认主机有可用的端口查询工具');
      const parse = platform === 'Linux' ? parseLinuxPorts : platform === 'Darwin' ? parseMacPorts : parseWindowsPorts;
      const rows = parse(result.stdout);
      const unique = new Map(rows.map((row) => [`${row.addr}/${row.port}/${row.pid}`, row]));
      return [...unique.values()].sort((a, b) => a.port - b.port || (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0) || (a.pid ?? -1) - (b.pid ?? -1));
    } finally { conn.unref(); }
  }
}

module.exports = { Ports, parseLinuxPorts, parseMacPorts, parseWindowsPorts };
