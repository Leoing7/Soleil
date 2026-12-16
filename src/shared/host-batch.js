'use strict';

const net = require('node:net');
const os = require('node:os');

const authModes = new Set(['auto', 'key', 'password', 'agent']);
const addressName = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;
const controlChar = /\p{Cc}/u;
const bad = (text) => { throw new Error(text); };

function parse(text) {
  const m = /^(?:([^=]+)=)?([^\s=@/]+)@(\[[^\s]+\]|[^\s@]+)$/u.exec(text);
  if (!m || controlChar.test(text)) bad('格式应为 [名称=]用户@地址[:端口]');
  const [, name, username, endpoint] = m;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(endpoint);
  const simple = /^([^:]+)(?::(\d+))?$/.exec(endpoint);
  let host;
  let port;
  if (bracketed && net.isIP(bracketed[1]) === 6) [, host, port] = bracketed;
  else if (net.isIP(endpoint) === 6) host = endpoint;
  else if (simple && addressName.test(simple[1])) [, host, port] = simple;
  else bad('地址或端口格式不正确');
  port = port === undefined ? 22 : Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) bad('端口须在 1–65535 之间');
  return { name: name?.trim() || host, username, host, port };
}

function structuredText(value, label) {
  if (value == null) return '';
  if (typeof value !== 'string' || controlChar.test(value)) bad(label + '格式不正确');
  return value.trim();
}

function parseRow(raw, localUser) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('主机行格式不正确');
  const name = structuredText(raw.name, '名称');
  const username = structuredText(raw.username, '用户名');
  let host = structuredText(raw.host, '主机地址');
  if (!host && !name && !username && [null, undefined, '', 22, '22'].includes(raw.port)) return null;
  if (!host) bad('请填写主机地址');
  if (username && !/^[^\s=@/]+$/u.test(username)) bad('用户名格式不正确');
  if (host.startsWith('[') && host.endsWith(']') && net.isIP(host.slice(1, -1)) === 6) host = host.slice(1, -1);
  if (!net.isIP(host) && !addressName.test(host)) bad('主机地址须为 IP 或域名');
  const enteredPort = raw.port == null ? '' : structuredText(typeof raw.port === 'number' ? String(raw.port) : raw.port, '端口');
  const port = enteredPort === '' ? 22 : Number(enteredPort);
  if ((enteredPort && !/^\d+$/.test(enteredPort)) || !Number.isInteger(port) || port < 1 || port > 65535) {
    bad('端口须为 1–65535 之间的整数');
  }
  return { name: name || host, username: username || localUser, host, port };
}

function endpointKey(host, localUser) {
  let address = String(host.host).replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (net.isIP(address) === 6 && !address.includes('%')) address = new URL('http://[' + address + ']/').hostname;
  return JSON.stringify([host.username || localUser, address, +host.port || 22]);
}

function batchRows(hosts, input, defaults) {
  const { group, keyPath, jumpHostId, auth = 'auto' } = defaults || {};
  if (!authModes.has(auth)) bad('认证方式无效');
  if (jumpHostId && !hosts.some((h) => h.id === jumpHostId)) bad('所选跳板机已不存在');
  const common = { group, auth, keyPath: auth === 'auto' || auth === 'key' ? keyPath : undefined, jumpHostId };
  const localUser = os.userInfo().username;
  const seen = new Set(hosts.map((h) => endpointKey(h, localUser)));
  const rows = [];
  const structured = Array.isArray(input);
  if (structured && (input.length < 1 || input.length > 100)) bad('请填写 1–100 行主机');
  const lines = structured ? input : String(input ?? '').split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    if (!structured && !raw.trim()) continue;
    const base = { line: index + 1, raw };
    try {
      const parsed = structured ? parseRow(raw, localUser) : parse(raw.trim());
      if (!parsed) continue;
      const host = { ...parsed, ...common };
      const key = endpointKey(host, localUser);
      if (seen.has(key)) rows.push({ ...base, host, error: '与已有主机或本批次前一项重复' });
      else { seen.add(key); rows.push({ ...base, host }); }
    } catch (err) { rows.push({ ...base, error: err.message }); }
  }
  return rows;
}

module.exports = { batchRows };
