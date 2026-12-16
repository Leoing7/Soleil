'use strict';
// Parse ~/.ssh/config into hosts and tunnels for the import dialog.
// Supports Host blocks (wildcard patterns are skipped), Include, HostName, User, Port,
// IdentityFile, ProxyJump (first hop), ServerAliveInterval, Compression and
// Local/Remote/DynamicForward.
const fs = require('fs');
const os = require('os');
const path = require('path');

function expand(p) {
  if (p.startsWith('~')) return path.join(os.homedir(), p.slice(1));
  return path.isAbsolute(p) ? p : path.join(os.homedir(), '.ssh', p);
}

function globFiles(pattern) {
  const full = expand(pattern);
  if (!/[*?]/.test(path.basename(full))) return fs.existsSync(full) ? [full] : [];
  const dir = path.dirname(full);
  const re = new RegExp('^' + path.basename(full).replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
  try { return fs.readdirSync(dir).filter((n) => re.test(n)).sort().map((n) => path.join(dir, n)); } catch { return []; }
}

function tokens(line) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(line))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

function readLines(file, depth = 0, seen = new Set()) {
  if (depth > 8 || seen.has(file)) return [];
  seen.add(file);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const t = tokens(line.replace(/^(\S+)\s*=\s*/, '$1 '));
    if (!t.length) continue;
    if (t[0].toLowerCase() === 'include') {
      for (const pat of t.slice(1)) for (const f of globFiles(pat)) out.push(...readLines(f, depth + 1, seen));
    } else out.push(t);
  }
  return out;
}

// "[bind:]port" -> { bindHost, bindPort }
function parseBind(s) {
  const m = /^(?:\[([^\]]+)\]|([^:]*)):(\d+)$/.exec(s);
  if (m) return { bindHost: m[1] || m[2] || undefined, bindPort: +m[3] };
  return { bindPort: +s };
}
// "host:port" -> { destHost, destPort }
function parseDest(s) {
  const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(s);
  return m ? { destHost: m[1] || m[2], destPort: +m[3] } : null;
}

function parse(file = path.join(os.homedir(), '.ssh', 'config')) {
  const blocks = [];
  let cur = null;
  for (const t of readLines(file)) {
    const key = t[0].toLowerCase();
    const args = t.slice(1);
    if (key === 'host') { cur = { patterns: args, opts: [] }; blocks.push(cur); continue; }
    if (key === 'match') { cur = null; continue; }
    if (cur) cur.opts.push([key, args]);
  }
  const hosts = [];
  const tunnels = [];
  for (const b of blocks) {
    for (const alias of b.patterns) {
      if (/[*?!]/.test(alias)) continue;
      const h = { alias, name: alias, host: alias, port: 22 };
      const fw = [];
      for (const [k, a] of b.opts) {
        const v = a[0];
        if (v === undefined) continue;
        if (k === 'hostname' && h._hn === undefined) { h.host = v.replace(/%h/g, alias); h._hn = 1; }
        else if (k === 'user' && !h.username) h.username = v;
        else if (k === 'port' && h._p === undefined) { h.port = +v || 22; h._p = 1; }
        else if (k === 'identityfile' && !h.keyPath) h.keyPath = v;
        else if (k === 'proxyjump' && !h.jump && v.toLowerCase() !== 'none') h.jump = v.split(',')[0];
        else if (k === 'serveraliveinterval' && h.keepalive === undefined) h.keepalive = +v || 0;
        else if (k === 'compression' && h.compress === undefined) h.compress = /^yes$/i.test(v);
        else if (k === 'localforward' && a.length >= 2) { const d = parseDest(a[1]); if (d) fw.push({ type: 'local', ...parseBind(v), ...d }); }
        else if (k === 'remoteforward' && a.length >= 2) { const d = parseDest(a[1]); if (d) fw.push({ type: 'remote', ...parseBind(v), ...d }); }
        else if (k === 'remoteforward' && a.length === 1) fw.push({ type: 'rdynamic', ...parseBind(v), proxyMode: 'mixed' });
        else if (k === 'dynamicforward') fw.push({ type: 'dynamic', ...parseBind(v), proxyMode: 'mixed' });
      }
      delete h._hn; delete h._p;
      if (h.keyPath) h.auth = 'key';
      hosts.push(h);
      for (const f of fw) {
        const label = f.type === 'local' ? `${f.bindPort} → ${f.destHost}:${f.destPort}` : f.type === 'remote' ? `远端 ${f.bindPort} → ${f.destHost}:${f.destPort}` : `代理 ${f.bindPort}`;
        tunnels.push({ alias, name: `${alias} ${label}`, ...f });
      }
    }
  }
  return { file, hosts, tunnels };
}

module.exports = { parse, parseBind, parseDest };
