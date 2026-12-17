'use strict';
const { INCLUDE } = require('./ssh-document');
const FIELDS = { Host:'alias', HostName:'host', Port:'port', User:'username', IdentityFile:'keyPath',
  IdentityAgent:'agentPath', ServerAliveInterval:'keepalive', Compression:'compress', ProxyJump:'jump',
  PreferredAuthentications:'auth', IdentitiesOnly:'identitiesOnly' };

function validAlias(alias) {
  if (typeof alias !== 'string' || !alias || alias.length > 255 || /^[-.]/.test(alias) || !/^[\p{L}\p{N}_.+-]+$/u.test(alias) ||
      // eslint-disable-next-line no-control-regex -- Reject control characters in SSH syntax.
      /[\s*?!#"'=\\/,:%@\x00-\x1f\x7f-\x9f]/.test(alias)) throw new Error('请输入合法的 SSH 别名');
  return alias;
}
function slug(h) {
  const src = String(h.name || h.host || '').normalize('NFC');
  return src.replace(/[^\p{L}\p{N}_.-]+/gu,'-').replace(/^[-.]+|[-.]+$/g,'').slice(0,120) || 'ssh-deck';
}
function word(v) {
  const s = String(v);
  // eslint-disable-next-line no-control-regex -- Reject control characters in SSH syntax.
  if (/["'\x00-\x1f\x7f-\x9f]/.test(s) || s.endsWith('\\')) throw new Error('SSH 配置值含引号或控制字符');
  return /[\s#=\\]/.test(s) ? '"' + s + '"' : s;
}
function options(host) {
  validAlias(host.alias);
  if (host.jump) for (const part of host.jump.split(',')) jumpParts(part);
  const auth = host.auth || 'auto';
  return { Host:host.alias, HostName:host.host, Port:host.port || 22, User:host.username,
    IdentityFile:host.keyPath, IdentitiesOnly:auth === 'key' && host.keyPath ? 'yes' : undefined,
    IdentityAgent:host.agentPath, ProxyJump:host.jump || 'none', ServerAliveInterval:host.keepalive,
    Compression:host.compress == null ? undefined : host.compress ? 'yes':'no',
    PreferredAuthentications:auth === 'password' ? 'password,keyboard-interactive' : auth === 'key' || auth === 'agent' ? 'publickey' : undefined };
}
function stanza(host) {
  const out = ['# ssh-deck-host ' + encodeURIComponent(host.id)];
  for (const [key,v] of Object.entries(options(host))) if (v !== undefined && v !== '') out.push((key === 'Host' ? '' : '  ') + key + ' ' + word(v));
  return out.join('\n') + '\n';
}
function diff(before, after) {
  const a = before.split(/\r?\n/), b = after.split(/\r?\n/);
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length-start && end < b.length-start && a[a.length-end-1] === b[b.length-end-1]) end++;
  return [...a.slice(start,a.length-end).map(v => '- '+v), ...b.slice(start,b.length-end).map(v => '+ '+v)].join('\n');
}
function includePlan(graph) {
  const doc = graph.docs.get(graph.root);
  const lines = doc.lines.map(l => l.raw);
  if (graph.oldRange) lines.splice(graph.oldRange[0], graph.oldRange[1]-graph.oldRange[0]);
  if (!graph.covered) {
    let index = 0;
    while (index < lines.length && /^\s*(?:#|$)/.test(lines[index])) index++;
    if (index && !lines[index-1].endsWith('\n')) lines[index-1] += doc.newline;
    lines.splice(index, 0, INCLUDE + doc.newline);
  }
  return lines.join('');
}

// Later edits to unrelated Host blocks survive reverting the migration.
function undoInclude(graph, state, original) {
  const doc = graph.docs.get(graph.root), lines = doc.lines.map(row => row.raw);
  if (state.inserted) {
    const scopes = doc.lines.findIndex(row => row.key === 'host' || row.key === 'match');
    const candidates = doc.lines.filter(row => row.text === INCLUDE && (scopes < 0 || row.index < scopes));
    if (candidates.length !== 1) throw new Error('迁移添加的 Include 已变更，请先在编辑器中核对');
    lines.splice(candidates[0].index,1);
  }
  if (state.removedLegacy) {
    if (graph.oldRange) throw new Error('已有外部恢复的旧导出块，请先在编辑器中核对');
    const [start,end] = state.removedLegacy, old = original.match(/[^\n]*\n|[^\n]+$/g) || [];
    const anchor = (row,after) => {
      const i = lines.indexOf(row);
      return i >= 0 && lines.lastIndexOf(row) === i ? i + Number(after) : -1;
    };
    let at = start === 0 ? 0 : anchor(old[start-1],true);
    if (at < 0) at = end === old.length ? lines.length : anchor(old[end],false);
    if (at < 0) throw new Error('旧导出块的位置已变更，请先在编辑器中核对');
    if (at && !lines[at-1].endsWith('\n')) lines[at-1] += doc.newline;
    const block = old.slice(start,end).join('');
    lines.splice(at,0,block + (at < lines.length && !block.endsWith('\n') ? doc.newline : ''));
  }
  return lines.join('');
}

function patchBlock(graph, old, next, block) {
  const doc = graph.docs.get(block.file), lines = doc.lines.slice(block.row.index,block.end);
  const values = options(next), previous = options(old);
  const edits = new Map();
  for (const [key,field] of Object.entries(FIELDS)) {
    if (key === 'IdentitiesOnly' || key === 'PreferredAuthentications' || key === 'ProxyJump') {
      if (previous[key] === values[key]) continue;
    } else if ((old[field] ?? '') === (next[field] ?? '')) continue;
    const k = key.toLowerCase(), src = old.sshSource, origin = src.origins[k];
    if (src.reason) throw new Error(src.reason + '，请在编辑器中打开');
    if ([origin].flat().some(x => x?.inherited)) throw new Error(key + ' 继承自其他块，请在编辑器中打开');
    edits.set(k,{ key, value:values[key] });
  }
  const changed = edits.size > 0;
  const out = [];
  for (const row of lines) {
    const item = edits.get(row.key);
    if (!item) { out.push(row.raw); continue; }
    if (!item.seen && item.value != null && item.value !== '') out.push(row.prefix + word(item.value) + row.suffix + row.newline);
    // IdentityFile is cumulative. An explicit replacement replaces the first identity only.
    else if (item.seen && row.key === 'identityfile' && item.value) out.push(row.raw);
    item.seen = true;
  }
  const indent = lines.find(row => row.indent)?.indent || '  ';
  for (const item of edits.values()) {
    if (item.seen || item.value == null || item.value === '') continue;
    if (out.length && !out[out.length-1].endsWith('\n')) out.push(doc.newline);
    out.push(indent + item.key + ' ' + word(item.value) + doc.newline);
  }
  return { changed, start:block.row.index, end:block.end, text:out.join('') };
}
function jumpParts(raw) {
  const match = /^(?:([^@,]+)@)?(\[[^\]]+\]|[^:@,]+)(?::(\d+))?$/.exec(raw);
  if (!match || /[\s#*?!"'\\]/.test(raw) || (match[3] && (+match[3] < 1 || +match[3] > 65535))) throw new Error('ProxyJump 地址无效：'+raw);
  return { user:match[1], host:match[2].replace(/^\[|\]$/g,''), port:match[3] ? +match[3] : undefined };
}
function renameJump(value, renames) {
  return value.split(',').map(raw => {
    if (!raw) return '';
    const {user,host,port} = jumpParts(raw), alias = renames.get(host.toLowerCase());
    return alias ? (user ? user+'@' : '')+alias+(port ? ':'+port : '') : raw;
  }).join(',');
}
module.exports = { validAlias, slug, stanza, includePlan, undoInclude, patchBlock, diff, jumpParts, renameJump };
