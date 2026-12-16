'use strict';

const crypto = require('node:crypto');
const files = require('../shared/ssh-files');
const os = require('node:os');
const path = require('node:path');

const BEGIN = '# >>> Soleil 生成，请勿手改 >>>';
const END = '# <<< Soleil <<<';
const RECORD = '# ssh-deck-host ';
const stale = () => new Error('SSH 配置或主机列表已变化，请重新预览');

function snapshot(file) {
  const before = files.snapshot(file);
  if (before.target) throw new Error('SSH 配置是符号链接，目标为 '+before.target);
  return before;
}

function divide(bytes) {
  let begin = -1;
  let end = -1;
  for (let i = 0; i < bytes.length;) {
    const lf = bytes.indexOf(10, i);
    const limit = lf < 0 ? bytes.length : lf;
    const text = bytes.subarray(i, bytes[limit - 1] === 13 ? limit - 1 : limit).toString('utf8');
    if (text === BEGIN) {
      if (begin >= 0 || end >= 0) throw new Error('Soleil 导出标记重复，请检查 SSH 配置');
      begin = i;
    } else if (text === END) {
      if (begin < 0 || end >= 0) throw new Error('Soleil 导出标记顺序不正确，请检查 SSH 配置');
      end = limit;
      if (lf >= 0) end = bytes[limit - 1] === 13 ? limit - 1 : limit;
    }
    i = limit + 1;
  }
  if ((begin >= 0) !== (end >= 0)) throw new Error('Soleil 导出标记不完整，请检查 SSH 配置');
  return {
    before: bytes.subarray(0, begin < 0 ? bytes.length : begin),
    managed: begin < 0 ? '' : bytes.subarray(begin, end).toString('utf8'),
    after: begin < 0 ? Buffer.alloc(0) : bytes.subarray(end),
    newline: bytes.includes(Buffer.from('\r\n')) ? '\r\n' : '\n',
  };
}

function outsideAliases(before, after) {
  const names = new Set();
  for (const part of [before, after]) for (const line of part.toString('utf8').split(/\r?\n/)) {
    const m = /^\s*Host(?:\s*=\s*|\s+)(.*)$/i.exec(line);
    if (!m) continue;
    for (const token of m[1].match(/"[^"]*"|[^\t #]+|#/g) || []) {
      if (token === '#') break;
      names.add(token.replace(/^"|"$/g, '').toLowerCase());
    }
  }
  return names;
}

function records(managed) {
  return new Map(managed.replace(/\r\n/g, '\n').split('\n\n').flatMap((stanza) => {
    const [comment, host] = stanza.split('\n');
    if (!comment.startsWith(RECORD) || !host?.startsWith('Host ')) return [];
    try {
      return [[decodeURIComponent(comment.slice(RECORD.length)), { alias: host.slice(5), stanza }]];
    } catch { return []; }
  }));
}

function slug(host) {
  return String(host.name || host.host).normalize('NFC').replace(/[^\p{L}\p{N}_.-]+/gu, '-')
    .replace(/^[-.]+|[-.]+$/g, '').slice(0, 120) || 'ssh-deck';
}

function word(value) {
  const s = String(value);
  if (/[\p{Cc}"]/u.test(s) || s.endsWith('\\')) throw new Error('SSH 配置字段包含不能导出的字符');
  return /[\s#\\=]/u.test(s) ? '"' + s + '"' : s;
}

function entry(host, alias, jump) {
  const out = [RECORD + encodeURIComponent(host.id), 'Host ' + alias];
  const add = (key, val) => { if (val !== undefined && val !== null && val !== '') out.push('  ' + key + ' ' + word(val)); };
  add('HostName', host.host);
  add('User', host.username);
  add('Port', host.port || 22);
  if (!host.auth || host.auth === 'auto' || host.auth === 'key') add('IdentityFile', host.keyPath);
  if (!host.auth || host.auth === 'auto' || host.auth === 'agent') add('IdentityAgent', host.agentPath);
  if (jump) add('ProxyJump', jump);
  else add('ProxyCommand', 'none');
  add('ServerAliveInterval', host.keepalive);
  add('Compression', host.compress === undefined ? undefined : host.compress ? 'yes' : 'no');
  return out.join('\n');
}

function plan(current, hosts, ids) {
  const pieces = divide(current.bytes);
  const prior = records(pieces.managed);
  const used = outsideAliases(pieces.before, pieces.after);
  const byId = new Map(hosts.map((h) => [h.id, h]));
  const planned = new Map();
  const stack = new Set();
  const warnings = [];

  function visit(id) {
    if (planned.has(id)) return planned.get(id).alias;
    if (stack.has(id)) throw new Error('跳板机设置成了环');
    const host = byId.get(id);
    if (!host) throw new Error('要导出的主机或跳板机不存在');
    stack.add(id);
    const jump = host.jumpHostId ? visit(host.jumpHostId) : undefined;
    stack.delete(id);
    const base = slug(host);
    let alias = base;
    if (used.has(alias.toLowerCase())) {
      alias += '-sshdeck';
      for (let n = 2; used.has(alias.toLowerCase()); n++) alias = base + '-sshdeck-' + n;
      warnings.push({ id, name: host.name || host.host, original: base, alias });
    }
    used.add(alias.toLowerCase());
    planned.set(id, { id, alias, name: host.name || host.host, stanza: entry(host, alias, jump) });
    return alias;
  }

  const wanted = ids == null ? hosts.map((h) => h.id) : [...[...prior.keys()].filter((id) => byId.has(id)), ...ids];
  for (const id of wanted) visit(id);
  const { newline } = pieces;
  // OpenSSH takes the first value. A new block goes first, with its final Host * restoring
  // the original unrestricted scope before the existing file bytes.
  const block = [BEGIN, ...[...planned.values()].map((h) => '\n' + h.stanza), '\nHost *', END]
    .join('\n').replace(/\n/g, newline);
  const before = pieces.managed ? pieces.before : Buffer.alloc(0);
  const after = pieces.managed ? pieces.after : Buffer.concat([Buffer.from(newline), pieces.before]);
  const next = Buffer.concat([before, Buffer.from(block, 'utf8'), after]);
  const aliases = [...planned.values()].map(({ id, alias, name }) => ({ id, alias, name }));
  return { next, block, aliases, warnings, before, after, planned, prior };
}

function publish(before, draft) {
  const [backup] = files.publish([{before,bytes:draft.next,backup:true}]);
  return { backup:backup || null, aliases:draft.aliases };
}

function codeUri(alias, remotePath) {
  const raw = String(remotePath || '');
  const full = raw && (raw.startsWith('/') ? raw : '/' + raw);
  return 'vscode://vscode-remote/ssh-remote+' + encodeURIComponent(alias) + full.split('/').map(encodeURIComponent).join('/');
}

function createSshExport({ home = os.homedir(), getHosts, openExternal, hasCode = () => true, now = Date.now }) {
  const file = path.join(home, '.ssh', 'config');
  let pending;
  return {
    preview(ids) {
      if (ids !== undefined && (!Array.isArray(ids) || !ids.length)) throw new Error('请选择要导出的主机');
      const before = snapshot(file);
      const draft = plan(before, getHosts(), ids);
      const token = crypto.randomBytes(16).toString('hex');
      pending = { token, ids, before, draft, at: now() };
      return { token, block: draft.block, aliases: draft.aliases, warnings: draft.warnings };
    },
    apply(token) {
      if (!pending || pending.token !== token || now() - pending.at > 10 * 60 * 1000) throw stale();
      const { before, draft, ids } = pending;
      pending = null;
      const checked = plan(before, getHosts(), ids);
      if (!checked.next.equals(draft.next) || JSON.stringify(checked.aliases) !== JSON.stringify(draft.aliases)) throw stale();
      return publish(before, draft);
    },
    async open(id, remotePath, ensureActive = () => {}) {
      const primary = getHosts().find(h => h.id === id && h.sshSource);
      let alias = primary?.alias;
      if (!alias) {
        const before = snapshot(file);
        const { planned, prior } = plan(before, getHosts(), [id]);
        let current = id;
        const hosts = getHosts();
        while (current) {
          if (prior.get(current)?.stanza !== planned.get(current)?.stanza) return { needsExport: true };
          current = hosts.find((h) => h.id === current)?.jumpHostId;
        }
        alias = planned.get(id).alias;
      }
      const uri = codeUri(alias, remotePath);
      const unavailable = () => new Error('未检测到 VS Code。请安装 VS Code 和 Remote - SSH 扩展后重试');
      try { if (!await hasCode(uri)) throw unavailable(); } catch { throw unavailable(); }
      ensureActive();
      try { await openExternal(uri); } catch { throw unavailable(); }
      return { opened: true };
    },
  };
}

module.exports = { createSshExport };
