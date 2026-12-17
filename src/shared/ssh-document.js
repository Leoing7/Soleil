'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {decode} = require('./ssh-bytes');
const { mapSshPath } = require('./ssh-locations');
const { snapshot, hash, contained } = require('./ssh-files');

const BEGIN = '# >>> Soleil 生成，请勿手改 >>>', END = '# <<< Soleil <<<';
const INCLUDE = 'Include config.d/ssh-deck.conf';
// Client-only settings do not change an ssh2 destination. Flag settings that change trust,
// authentication, algorithms or routing, and report connection sharing as an advisory.
const restricted = new Set(('certificatefile pkcs11provider securitykeyprovider knownhostscommand hostkeyalias ' +
  'globalknownhostsfile revokedhostkeys ciphers macs kexalgorithms hostkeyalgorithms pubkeyacceptedalgorithms ' +
  'requiredrsasize').split(' '));
function unsupportedOption(key, value) {
  const v = value.toLowerCase();
  if (key === 'canonicalizehostname') return v === 'yes' || v === 'always';
  if (key === 'proxycommand') return v !== 'none';
  if (key === 'controlmaster') return v !== 'no';
  if (['hostbasedauthentication','gssapiauthentication','verifyhostkeydns'].includes(key)) return v !== 'no';
  return restricted.has(key) && v !== 'none';
}

function pattern(value) {
  return new RegExp('^' + value.replace(/[.+^${}()|\\[\]]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
}
function matches(list, alias) {
  const hit = item => pattern(item.replace(/^!/, '')).test(alias);
  return list.some(item => !item.startsWith('!') && hit(item)) && !list.some(item => item.startsWith('!') && hit(item));
}

function lex(raw, index) {
  const newline = raw.endsWith('\r\n') ? '\r\n' : raw.endsWith('\n') ? '\n' : '';
  const text = raw.slice(0, raw.length - newline.length);
  const head = /^([ \t]*)([A-Za-z][A-Za-z0-9]*)([ \t]*=[ \t]*|[ \t]+)/.exec(text);
  const rec = { raw, index, newline, text, key: '', args: [], prefix: '', suffix: '' };
  if (!head) return rec;
  rec.key = head[2].toLowerCase(); rec.spelling = head[2]; rec.prefix = head[0]; rec.indent = head[1];
  let word = '', quote = '', started = false, last = head[0].length;
  for (let i = last; i < text.length; i++) {
    const c = text[i];
    if (!quote && c === '#' && !started) break;
    if (!quote && /[ \t]/.test(c)) {
      if (started) rec.args.push(word);
      started = false; word = ''; continue;
    }
    started = true;
    if (c === '\\' && /["' \t#]/.test(text[i + 1] || '\0')) word += text[++i];
    else if (quote === c) quote = '';
    else if (!quote && (c === '"' || c === "'")) quote = c;
    else word += c;
    last = i + 1;
  }
  if (started) rec.args.push(word);
  rec.suffix = text.slice(last);
  return rec;
}

function absolute(value, base, home) {
  if (/^~(?:[\\/]|$)/.test(value)) value = path.join(home, value.slice(1));
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')) return path.win32.normalize(value);
  return path.resolve(base, value);
}

function glob(full, dirs, allowed) {
  const parent = path.dirname(full), name = path.basename(full);
  if (!/[*?]/.test(full)) { dirs.add(parent); return fs.existsSync(full) ? [full] : []; }
  const parents = /[*?]/.test(parent) ? glob(parent, dirs, allowed) : [parent];
  return parents.flatMap(dir => {
    if (!allowed(dir)) return [];
    dirs.add(dir);
    try { return fs.readdirSync(dir).filter(n => (!n.startsWith('.') || name.startsWith('.')) && pattern(name).test(n)).sort().map(n => path.join(dir, n)); }
    catch (err) { if (['ENOENT','ENOTDIR'].includes(err.code)) return []; throw err; }
  });
}

function readGraph({ home, root, managed, sshDir, portable, dir }) {
  const docs = new Map(), dirs = new Set([sshDir, path.dirname(managed)]), entries = [], prior = new Map();
  const allowed = file => !portable || contained(dir,file);
  if (!allowed(root) || !allowed(managed)) throw new Error('便携 SSH 配置指向数据目录之外');
  const names = new Map(), rootSnap = snapshot(root), managedSnap = snapshot(managed);
  let covered = false, oldRange, count = 0;
  function document(file) {
    if (docs.has(file)) return docs.get(file);
    const snap = file === root ? rootSnap : file === managed ? managedSnap : snapshot(file);
    const text = decode(snap.bytes);
    const lines = (text.match(/[^\n]*\n|[^\n]+$/g) || []).map(lex);
    const doc = { snap, lines, newline: text.includes('\r\n') ? '\r\n' : '\n' };
    if (snap.target) dirs.add(path.dirname(snap.target));
    docs.set(file, doc);
    let old = -1, block;
    for (const row of lines) {
      if (file === root && row.text === BEGIN) { if (old >= 0 || oldRange) throw new Error('SSH 导出标记重复'); old = row.index; }
      if (old >= 0) {
        row.legacy = true;
        if (row.key === 'host') {
          const id = /^# ssh-deck-host (.+)$/.exec(lines[row.index - 1]?.text || '');
          if (id) prior.set(decodeURIComponent(id[1]), row.args[0]);
        }
        if (row.text === END) { oldRange = [old, row.index + 1]; old = -1; }
        continue;
      }
      if (file === root && row.text === END) throw new Error('SSH 导出标记顺序错误');
      if (row.key === 'host' || row.key === 'match') {
        if (block) { block.end = row.index - (file === managed && lines[row.index-1]?.text.startsWith('# ssh-deck-host ') ? 1 : 0); if (row.key === 'match') block.hasMatch = true; }
        block = { row, file, end: lines.length, patterns: row.args };
        row.block = block;
        if (row.key === 'host') {
          const id = /^# ssh-deck-host (.+)$/.exec(lines[row.index - 1]?.text || '');
          if (file === managed && id) block.id = decodeURIComponent(id[1]);
        }
      }
      row.owner = block;
    }
    if (old >= 0) throw new Error('SSH 导出标记不完整');
    return doc;
  }
  function visit(file, stack = [], global = true) {
    const doc = document(file), real = doc.snap.target || file;
    if (stack.includes(real)) return [];
    if (++count > 4096 || stack.length >= 32) throw new Error('SSH Include 层级或数量过多');
    const nodes = [];
    for (const row of doc.lines) {
      if (!row.key || row.legacy) continue;
      const node = { row, file }; nodes.push(node);
      if (row.key === 'host' || row.key === 'match') global = false;
      if (row.key === 'host') for (const alias of row.args) {
        if (/[*?!]/.test(alias)) continue;
        const key = alias.toLowerCase();
        if (!names.has(key)) names.set(key, { alias, block: row.block });
      }
      if (row.key !== 'include') continue;
      node.children = [];
      for (const item of row.args) {
        const full = mapSshPath(absolute(item, sshDir, home), portable ? dir : null, home);
        if (portable && !(full.startsWith(sshDir + path.sep))) continue;
        if (global && pattern(full).test(managed)) covered = true;
        for (const match of glob(full, dirs, allowed)) {
          if (!allowed(match) || !fs.statSync(match).isFile()) continue;
          node.children.push(visit(match, [...stack, real], global));
        }
      }
    }
    return nodes;
  }
  document(managed);
  const rootNodes = visit(root);
  if (!covered) entries.push({row:{key:"include",args:[managed]},children:[visit(managed)]});
  entries.push(...rootNodes);
  const version = hash(Buffer.from(JSON.stringify([...docs].map(([file,d]) => [file,d.snap.exists,d.snap.target,hash(d.snap.bytes)]))));
  return { home, root, managed, sshDir, portable, dir, index:indexEntries(entries), names, docs, dirs, covered, oldRange, prior, version };
}

// Index exact Host blocks once. Wildcard and conditional Include records retain their
// original sequence, so lookups preserve OpenSSH's first-value rule on large inventories.
function indexEntries(entries) {
  const exact = new Map(), general = [];
  let sequence = 0;
  function visit(nodes, outer) {
    let gates = outer;
    for (const node of nodes) {
      const {row,children} = node;
      if (row.key === 'host') { gates = [...outer,row.args]; continue; }
      if (row.key === 'match') {
        general.push({...node,gates:outer,sequence:sequence++}); gates = null; continue;
      }
      if (!gates) continue;
      if (children) { for (const group of children) visit(group,gates); continue; }
      const rec = {...node,gates,sequence:sequence++};
      const fixed = gates.find(pats=>pats.every(p=>!/[!*?]/.test(p)));
      if (!fixed) general.push(rec);
      else for (const alias of new Set(fixed.map(v=>v.toLowerCase()))) {
        if (!exact.has(alias)) exact.set(alias,[]);
        exact.get(alias).push(rec);
      }
    }
  }
  visit(entries,[]);
  return {exact,general};
}
function resolve(graph, alias, own) {
  const opts = Object.create(null), origins = {}, identities = [], unsupported = new Set(), forwards = [];
  const {exact,general} = graph.index;
  const candidates = [...(exact.get(alias.toLowerCase()) || []),...general].sort((a,b)=>a.sequence-b.sequence);
  for (const {row,file,gates} of candidates) {
    if (!gates.every(list=>matches(list,alias))) continue;
    const k = row.key, v = row.args[0];
    if (k === 'match') { unsupported.add('Match'); continue; }
    if (v === undefined) continue;
    const origin = {file,line:row.index+1,value:v,inherited:row.owner !== own};
    if (k === 'identityfile') { identities.push(v); (origins[k] ||= []).push(origin); continue; }
    if (['localforward','remoteforward','dynamicforward'].includes(k)) { forwards.push([k,row.args]); continue; }
    if (opts[k] !== undefined || k === 'proxyjump' && opts.proxycommand !== undefined || k === 'proxycommand' && opts.proxyjump !== undefined) continue;
    opts[k] = k === 'userknownhostsfile' ? row.args : v; origins[k] = origin;
    if (unsupportedOption(k, v)) unsupported.add(row.spelling);
  }
  const port = +opts.port || 22;
  const values = { '%':'%', h:alias, n:alias, p:String(port), r:os.userInfo().username };
  const expand = text => text.replace(/%([%hnpr])/g, (_,code) => values[code]);
  const host = expand(opts.hostname || alias); values.h = host;
  const username = expand(opts.user || values.r); values.r = username;
  const filePath = v => mapSshPath(absolute(expand(v), graph.home, graph.home), graph.portable ? graph.dir : null, graph.home);
  let paths = [...new Set(identities.filter(v => !/^none$/i.test(v)).map(filePath))];
  if (!paths.length && !identities.length) paths = undefined;
  const mode = opts.preferredauthentications?.toLowerCase();
  if (mode && !['password,keyboard-interactive','publickey','password'].includes(mode)) unsupported.add('PreferredAuthentications');
  const auth = mode === 'publickey' ? 'key' : mode?.startsWith('password') ? 'password' : 'auto';
  const knownFiles = opts.userknownhostsfile?.filter(v => !/^none$/i.test(v)).map(filePath);
  const jump = opts.proxyjump && !/^none$/i.test(opts.proxyjump) ? expand(opts.proxyjump) : '';
  const reason = own?.row.args.length > 1 ? '一行包含多个别名' : own?.hasMatch ? '块中有 Match' :
    graph.docs.get(own?.file)?.snap.target ? '来源是符号链接' : '';
  const src = { kind: !own ? 'route' : own.file === graph.managed ? 'managed' : 'manual', file: own?.file || graph.root,
    line: own ? own.row.index + 1 : undefined, reason, origins, version: graph.version, unsupported: [...unsupported], forwards };
  return { alias, host, port, username, auth, keyPath: paths?.[0], identityFiles: paths,
    identitiesOnly: /^yes$/i.test(opts.identitiesonly), agentPath: opts.identityagent && (/^~[\\/]/.test(opts.identityagent) ? filePath(opts.identityagent) : expand(opts.identityagent)),
    keepaliveCountMax: /^\d+$/.test(opts.serveralivecountmax) ? +opts.serveralivecountmax : undefined,
    keepalive: +(opts.serveraliveinterval || 0), compress:/^yes$/i.test(opts.compression || ''),
    jump, sshSource: src, sshTrust: { requireKnown: /^yes$/i.test(opts.stricthostkeychecking || ''), ...(graph.portable ? {portableRoot:graph.dir} : {}), files: graph.portable ? [path.join(graph.sshDir,'known_hosts')] :
      knownFiles || ['known_hosts','known_hosts2'].map(f => path.join(graph.sshDir,f)), hashed: /^yes$/i.test(opts.hashknownhosts) } };
}

module.exports = { readGraph, resolve, absolute, pattern, lex, INCLUDE };
