'use strict';
// Only interpret pasted text. Never read Include, IdentityFile, the user's home or a shell.
const { randomUUID } = require('node:crypto');
const { isIP } = require('node:net');

const maxBytes = 64 * 1024;
const aliasPattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/;
const userPattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.@\\$-]{0,99}$/;
const kinds = { localforward: 'local', remoteforward: 'remote', dynamicforward: 'dynamic' };
function address(value) {
  if (typeof value !== 'string' || (!isIP(value) && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,252}$/.test(value))) throw new Error('SSH 地址格式无效');
  return value;
}
function number(value, min = 1, max = 65535) {
  if (!/^\d{1,5}$/.test(value) || Number(value) < min || Number(value) > max) throw new Error('端口或心跳间隔无效');
  return Number(value);
}
function forward(host, key, args) {
  const type = key === 'remoteforward' && args.length === 1 ? 'rdynamic' : kinds[key];
  const remote = type === 'remote' || type === 'rdynamic';
  const bind = /^(?:(localhost|127\.0\.0\.1|\*):)?(\d+)$/.exec(args[0]);
  if (!bind || (!remote && bind[1] === '*')) throw new Error('本地仅支持回环监听，反向可选 localhost 或 *');
  const item = { id: randomUUID(), hostId: host.id, type, bindHost: remote && bind[1] === '*' ? '*' : 'localhost',
    bindPort: number(bind[2], remote ? 0 : 1024), name: host.name + ' · ' + bind[2] };
  if (type === 'local' || type === 'remote') {
    const dst = /^(?:\[([:\da-f]+)\]|([^:]+)):(\d+)$/i.exec(args[1]);
    if (args.length !== 2 || !dst) throw new Error('目标地址无效');
    item.destHost = address(dst[1] || dst[2]);
    item.destPort = number(dst[3]);
  } else if (args.length !== 1) throw new Error('代理转发参数无效');
  else item.proxyMode = 'socks5';
  return item;
}

function parseSnippet(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > maxBytes) throw new Error('片段上限为 64 KiB');
  if (/private[ -]?key|^\s*(password|passphrase|proxyPass)\s*(?:=|\s)/im.test(text) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]|\r(?!\n)/.test(text)) throw new Error('请移除密钥、密码或控制字符');
  const hosts = [], tunnels = [], names = new Map();
  let group = [], seen = new Set(), ignored = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const [directive, ...args] = line.replace(/^([a-z]+)\s*=\s*/i, '$1 ').split(/\s+/);
    const key = directive.toLowerCase();
    if (key === 'host') {
      if (!args.length) throw new Error('缺少 Host 别名');
      seen = new Set();
      group = [];
      for (const name of args) {
        if (/[*?!]/.test(name)) { ignored++; continue; }
        if (!aliasPattern.test(name) || names.has(name.toLowerCase())) throw new Error('Host 别名无效或重复');
        if (hosts.length >= 500) throw new Error('最多导入 500 台主机');
        const host = { id: randomUUID(), alias: name, name, host: name, port: 22 };
        names.set(name.toLowerCase(), host);
        hosts.push(host);
        group.push(host);
      }
      continue;
    }
    if (key === 'match') { group = []; ignored++; continue; }
    if (!group.length) { ignored++; continue; }
    if (Object.hasOwn(kinds, key)) {
      if (tunnels.length + group.length > 500) throw new Error('最多导入 500 条隧道');
      for (const h of group) tunnels.push(forward(h, key, args));
      continue;
    }
    if (!['hostname', 'user', 'port', 'serveraliveinterval', 'compression', 'proxyjump'].includes(key) || seen.has(key)) {
      ignored++;
      continue;
    }
    seen.add(key);
    if (args.length !== 1) throw new Error('SSH 选项格式无效');
    const v = args[0].replace(/^"([^"]+)"$/, '$1');
    for (const host of group) {
      if (key === 'hostname') host.host = address(v.replace(/%h/g, host.name));
      if (key === 'user') {
        if (!userPattern.test(v) || v.endsWith('\\')) throw new Error('用户名格式无效');
        host.username = v;
      }
      if (key === 'port') host.port = number(v);
      if (key === 'serveraliveinterval') host.keepalive = number(v, 0, 600);
      if (key === 'compression') {
        if (!/^(yes|no)$/i.test(v)) throw new Error('Compression 仅支持 yes 或 no');
        host.compress = /^yes$/i.test(v);
      }
      if (key === 'proxyjump' && !/^none$/i.test(v)) host.jump = v;
    }
  }
  if (!hosts.length) throw new Error('请提供至少一个具体 Host 块');
  for (const host of hosts) {
    const path = new Set([host]);
    for (let h = host; h.jump;) {
      h = names.get(h.jump.toLowerCase());
      if (!h || path.has(h)) throw new Error('ProxyJump 需引用片段内唯一的非循环主机别名');
      path.add(h);
    }
    if (host.jump) host.jumpHostId = names.get(host.jump.toLowerCase()).id;
  }
  return { hosts, tunnels, ignored };
}

function exportSnippet({ hosts, tunnels }) {
  const aliases = new Map(), used = new Set();
  for (const h of hosts) {
    const base = [h.alias, h.name].find((v) => v && aliasPattern.test(v)) || 'host-' + (aliases.size + 1);
    let alias = base;
    for (let i = 2; used.has(alias.toLowerCase()); i++) alias = base.slice(0, 92) + '-' + i;
    aliases.set(h.id, alias);
    used.add(alias.toLowerCase());
  }
  let omitted = 0;
  const lines = [];
  for (const h of hosts) {
    lines.push('Host ' + aliases.get(h.id), '  HostName ' + address(h.host), '  Port ' + number(h.port ?? 22));
    if (h.username) {
      if (!userPattern.test(h.username) || h.username.endsWith('\\')) throw new Error('请检查用户名中的特殊字符');
      lines.push('  User ' + h.username);
    }
    if (h.jumpHostId) {
      if (!aliases.has(h.jumpHostId)) throw new Error('找不到跳板主机');
      lines.push('  ProxyJump ' + aliases.get(h.jumpHostId));
    }
    if (h.keepalive != null) lines.push('  ServerAliveInterval ' + number(h.keepalive, 0, 600));
    if (h.compress) lines.push('  Compression yes');
    for (const t of tunnels.filter((t) => t.hostId === h.id)) {
      // A plain OpenSSH forward cannot enforce proxy credentials, PAC rules or custom routing.
      if (t.proxyUser || t.viaHostIds?.length || t.direct || t.pacRules?.length ||
          (t.type.endsWith('dynamic') && t.proxyMode !== 'socks5')) { omitted++; continue; }
      const remote = t.type === 'remote' || t.type === 'rdynamic';
      const key = remote ? 'RemoteForward' : t.type === 'dynamic' ? 'DynamicForward' : 'LocalForward';
      const bind = remote ? (t.bindHost === '*' ? '*' : 'localhost') : '127.0.0.1';
      let spec = '  ' + key + ' ' + bind + ':' + number(t.bindPort, remote ? 0 : 1024);
      if (!t.type.endsWith('dynamic')) {
        const host = address(t.destHost);
        spec += ' ' + (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + number(t.destPort);
      }
      lines.push(spec);
    }
    lines.push('');
  }
  const text = lines.join('\n');
  if (Buffer.byteLength(text) > maxBytes || /private[ -]?key/i.test(text)) throw new Error('无法生成安全的 64 KiB 以内片段');
  return { text, omitted };
}

function sshConfigHandlers(config) {
  return {
    'sshConfig.preview': ({ text }) => {
      const data = parseSnippet(text);
      const preview = config.prepareImport(JSON.stringify({ app: 'ssh-deck', ...data }));
      if (preview.skipped) throw new Error('含有不支持的主机或隧道，请修改后重试');
      return { ...preview, ignored: data.ignored, text: exportSnippet(data).text };
    },
    'sshConfig.import': ({ token }) => config.import({ token }),
    'sshConfig.export': () => exportSnippet(config.view()),
  };
}
module.exports = { parseSnippet, exportSnippet, sshConfigHandlers };
