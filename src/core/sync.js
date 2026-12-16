'use strict';
// Folder sync between a folder on this computer and one on a host. One way at a time: push (this
// computer → host) or pull (host → this computer). Only new and changed files move (size and
// modification time, or SHA-256 when asked); a moved file gets the source's modification time, so
// the next comparison sees it as unchanged. Files only on the receiving side stay unless the
// sync is told to delete them (push only). Ignore rules follow .gitignore syntax; .gitignore
// files in the local folder are read too.
//
// A host's saved sync pairs (host.syncs) can run by themselves: push a few seconds after files
// change here, or pull every N minutes. Only the core of this computer runs them.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const log = require('./log');
const { shScript, shq } = require('./rexec');
const { localName, remoteName } = require('./sftp');
const { deletePreviewFile } = require('./sync-delete-file');
const { remotePathInfo } = require('./file-integrity');
const { syncIntegrity, assertVersion } = require('./sync-integrity');

const DEFAULT_IGNORE = ['.git/', '__pycache__/', 'node_modules/', '.DS_Store', '*.pyc', '.ipynb_checkpoints/', '.venv/', '.idea/', '.vscode/'];
const MAX_FILES = 200000;
const PLAN_KEEP_MS = 30 * 60 * 1000;
const PUSH_DELAY_MS = 2500;
const rjoin = (a, b) => (a.endsWith('/') ? a + b : `${a}/${b}`);

// ---- .gitignore-style rules ----
function globRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else if (ch === '[') {
      const j = glob.indexOf(']', i + 1);
      if (j < 0) { re += '\\['; continue; }
      re += `[${glob.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
      i = j;
    } else if (ch === '\\' && i + 1 < glob.length) { i++; re += glob[i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); } else re += ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return re;
}

// One rule set: lines of .gitignore syntax, relative to `base` (a folder, '' = the sync root).
function compileRules(text, base = '') {
  const rules = [];
  for (let line of String(text || '').split(/\r?\n/)) {
    line = line.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    let neg = false;
    if (line.startsWith('!')) { neg = true; line = line.slice(1); }
    let dirOnly = false;
    if (line.endsWith('/')) { dirOnly = true; line = line.replace(/\/+$/, ''); }
    if (!line) continue;
    const anchored = line.startsWith('/') || line.slice(0, -1).includes('/');
    line = line.replace(/^\//, '');
    const body = globRe(line);
    const prefix = base ? `${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/` : '';
    const re = new RegExp(`^${prefix}${anchored ? '' : '(?:.*/)?'}${body}$`);
    rules.push({ re, neg, dirOnly });
  }
  return rules;
}

// Is `rel` (a/b/c) ignored? Later rules win; a negation re-includes. A path under an ignored
// folder stays ignored (the walk never enters it).
function ignored(rules, rel, isDir) {
  let out = false;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.re.test(rel)) out = !r.neg;
  }
  return out;
}

// ---- local folder walk ----
function walkLocal(root, rules, { readGitignore = true, strict = false } = {}) {
  const files = new Map(); // rel -> { size, mtime }
  const dirs = new Set();
  const gitignore = [];
  const skipped = new Set();
  let ignoredN = 0;
  const visit = (dir, rel, inherited) => {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (err) { if (strict) throw err; return; }
    let local = inherited;
    if (readGitignore && list.some((e) => e.name === '.gitignore' && e.isFile())) {
      try {
        const scoped = compileRules(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), rel);
        if (strict) gitignore.push(...scoped);
        local = inherited.concat(scoped);
      } catch (err) { if (strict) throw err; }
    }
    for (const e of list) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const isDir = e.isDirectory();
      if (!isDir && !e.isFile()) {
        if (strict) skipped.add(r);
        continue;
      }
      if (ignored(local, r, isDir)) { ignoredN++; continue; }
      if (isDir) { dirs.add(r); visit(path.join(dir, e.name), r, local); continue; }
      if (files.size >= MAX_FILES) throw new Error(`文件过多（超过 ${MAX_FILES} 个），请缩小范围或添加忽略规则`);
      try { const st = fs.statSync(path.join(dir, e.name)); files.set(r, { size: st.size, mtime: Math.floor(st.mtimeMs / 1000) }); }
      catch (err) { if (strict) throw err; }
    }
  };
  visit(root, '', rules);
  return { files, dirs, ignored: ignoredN, gitignore, skipped };
}

// A path from the server's listing that stays below both folders: every component a plain name
// (no '.', '..', separators or empty parts: a file name with a newline in it can forge a line of
// the listing), and for a pull one this computer can create as it is (on Windows no \ or :, which
// would leave the folder or write into an alternate stream).
function safeRel(rel, pull) {
  return String(rel).split('/').every((c) => remoteName(c) !== null && (!pull || localName(c) === c));
}

function walkRemoteList(list, rules, pull = false) {
  const files = new Map(); const dirs = new Set(); let ignoredN = 0;
  const skip = new Set();
  const unsafe = [];
  for (const e of list.sort((a, b) => String(a.rel).localeCompare(String(b.rel)))) {
    if (!safeRel(e.rel, pull)) { unsafe.push(e.rel); continue; }
    const parent = e.rel.includes('/') ? e.rel.slice(0, e.rel.lastIndexOf('/')) : '';
    if (parent && skip.has(parent)) { if (e.type === 'd') skip.add(e.rel); continue; }
    if (e.type === 'l') continue;
    const isDir = e.type === 'd';
    if (ignored(rules, e.rel, isDir)) { ignoredN++; if (isDir) skip.add(e.rel); continue; }
    if (isDir) dirs.add(e.rel); else files.set(e.rel, { size: e.size, mtime: e.mtime });
  }
  if (unsafe.length) log.warn(`同步：跳过服务器上 ${unsafe.length} 个无法安全使用的路径，例如 ${JSON.stringify(unsafe[0])}`);
  return { files, dirs, ignored: ignoredN + unsafe.length };
}

async function sha256Local(file) {
  const h = crypto.createHash('sha256');
  await new Promise((res, rej) => fs.createReadStream(file).on('error', rej).on('data', (d) => h.update(d)).on('end', res));
  return h.digest('hex');
}

// SHA-256 of many remote files in one command (POSIX), else one by one.
async function remoteHashes(files, c, b, dir, rels) {
  const out = new Map();
  if (!rels.length) return out;
  if (b.via === 'exec' || (c && !c._noExecFs)) {
    try {
      const list = Buffer.from(rels.map((r) => `${r}\0`).join(''));
      const r = await c.exec(shScript(`cd ${shq(dir)} || exit 1
if command -v sha256sum >/dev/null 2>&1; then h="sha256sum"; else h="shasum -a 256"; fi
xargs -0 $h --`), { input: list, timeoutMs: 30 * 60000, maxBytes: 64 * 1024 * 1024 });
      for (const l of r.stdout.split('\n')) {
        const m = l.match(/^([0-9a-f]{64}) [ *](.*)$/);
        if (m) out.set(m[2], m[1]);
      }
      if (out.size) return out;
    } catch (err) { log.warn(`批量校验失败（${err.message}），逐个计算`); }
  }
  for (const r of rels) { try { out.set(r, await files.hashWith(b, c, rjoin(dir, r))); } catch {} }
  return out;
}

function belowSkipped(rel, skipped) {
  let at = rel;
  while (at) {
    if (skipped.has(at)) return true;
    const slash = at.lastIndexOf('/');
    at = slash < 0 ? '' : at.slice(0, slash);
  }
  return false;
}

let planSeq = 0;

class Sync {
  constructor(engine) {
    this.engine = engine;
    this.plans = new Map();
    this.autos = new Map(); // pair id -> { watcher, timer, def, hostId, busy, again }
  }

  rules(ignoreText) {
    return compileRules(ignoreText == null ? DEFAULT_IGNORE.join('\n') : ignoreText);
  }

  // Compare both sides. opts: { hostId, local, remote, direction: 'push'|'pull', ignore, hash, del }
  async plan(opts) {
    const { hostId, direction = 'push' } = opts;
    const local = path.resolve(String(opts.local || ''));
    const remote = String(opts.remote || '').replace(/\/+$/, '') || '/';
    if (!opts.local || !fs.existsSync(local) || !fs.statSync(local).isDirectory()) throw new Error(`本机文件夹不存在：${opts.local || ''}`);
    if (!remote.startsWith('/') && !/^[A-Za-z]:/.test(remote)) throw new Error('服务器文件夹须为绝对路径');
    const rules = this.rules(opts.ignore);
    const files = this.engine.files;
    const plan = await files._with(hostId, async (b, c) => {
      const fileDeletes = opts.fileDeletes && opts.del && direction === 'push';
      const integrity = opts.strict ? syncIntegrity(files, b, c, local, remote, direction) : null;
      const roots = integrity ? await integrity.root() : null;
      const lw = walkLocal(local, rules, { readGitignore: opts.gitignore !== false, strict: !!integrity || fileDeletes });
      let rlist = [];
      try { rlist = await b.walk(remote); } catch (err) {
        // a server folder that does not exist yet is empty for a push
        const st = direction === 'push' ? await b.stat(remote).catch(() => null) : true;
        if (st) throw err;
      }
      const rw = walkRemoteList(rlist, rules.concat(lw.gitignore), direction === 'pull');
      const [src, dst] = direction === 'push' ? [lw, rw] : [rw, lw];
      const items = [];
      const same = [];
      // files the watcher saw change (automatic push): sent even when size and time look the same,
      // since a quick second save can keep both within the comparison's one-second tolerance
      const force = direction === 'push' && Array.isArray(opts.force) ? new Set(opts.force) : null;
      for (const [rel, f] of src.files) {
        const d = dst.files.get(rel);
        if (!d) items.push({ rel, size: f.size, mtime: f.mtime, reason: 'new' });
        else if (d.size !== f.size || (force && force.has(rel))) items.push({ rel, size: f.size, mtime: f.mtime, reason: 'changed' });
        else if (opts.hash) same.push({ rel, size: f.size, mtime: f.mtime });
        else if (Math.abs(d.mtime - f.mtime) > 1) items.push({ rel, size: f.size, mtime: f.mtime, reason: 'changed' });
      }
      if (integrity) {
        for (const x of same) {
          const marks = await integrity.sides(x.rel, 'f');
          if (marks[0]?.at(-1) !== marks[1]?.at(-1)) items.push({ ...x, reason: 'changed', marks });
          else if (Math.abs((dst.files.get(x.rel) || {}).mtime - x.mtime) > 1) items.push({ ...x, reason: 'touch', marks });
        }
      } else if (same.length) {
        const rh = await remoteHashes(files, c, b, remote, same.map((x) => x.rel));
        for (const x of same) {
          const lh = await sha256Local(path.join(local, ...x.rel.split('/'))).catch(() => null);
          const r = rh.get(x.rel);
          if (!lh || !r || lh !== r) items.push({ ...x, reason: 'changed' });
          else if (Math.abs((dst.files.get(x.rel) || {}).mtime - x.mtime) > 1) items.push({ ...x, reason: 'touch' });
        }
      }
      const deletes = [];
      if (fileDeletes) {
        for (const [rel, file] of rw.files) {
          if (!lw.files.has(rel) && !lw.dirs.has(rel) && !/[\r\n]/.test(rel) && !belowSkipped(rel, lw.skipped)) deletes.push({ rel, ...file });
        }
        for (let i = deletes.length - 1; i >= 0; i--) {
          const item = deletes[i];
          const info = await remotePathInfo(b, c, rjoin(remote, item.rel));
          if (info?.type !== 'f') {
            deletes.splice(i, 1);
            continue;
          }
          item.mark = await integrity.remoteFile(item.rel);
        }
      } else if (opts.del && direction === 'push') {
        const goneDirs = [...rw.dirs].filter((d) => !lw.dirs.has(d)).sort();
        const top = goneDirs.filter((d) => !goneDirs.some((o) => o !== d && d.startsWith(`${o}/`)));
        for (const d of top) deletes.push({ rel: d, dir: true });
        for (const rel of rw.files.keys()) {
          if (lw.files.has(rel)) continue;
          if (top.some((d) => rel.startsWith(`${d}/`))) continue;
          deletes.push({ rel });
        }
      }
      const dirs = [...src.dirs].filter((d) => !dst.dirs.has(d)).sort();
      if (!integrity) return { items, dirs, deletes, ignored: lw.ignored + rw.ignored, total: src.files.size };
      const directoryMarks = [];
      for (const dir of dirs) directoryMarks.push([dir, await integrity.sides(dir, 'd')]);
      for (const item of items) item.marks ||= await integrity.sides(item.rel, 'f');
      return { items, dirs, deletes, roots, directoryMarks, ignored: lw.ignored + rw.ignored, total: src.files.size };
    });
    const id = `s${++planSeq}`;
    const full = { id, hostId, local, remote, direction, at: Date.now(), ...plan, bytes: plan.items.reduce((a, x) => a + (x.reason === 'touch' ? 0 : x.size), 0) };
    this.plans.set(id, full);
    setTimeout(() => this.plans.delete(id), PLAN_KEEP_MS).unref();
    return { ...full, items: full.items.slice(0, 5000), more: Math.max(0, full.items.length - 5000), count: full.items.length };
  }

  // Run a plan as a transfer job.
  run(planId, opts = {}) {
    const p = this.plans.get(planId);
    if (!p) throw new Error('同步预览已过期，请重新预览');
    this.plans.delete(planId);
    const files = this.engine.files;
    const h = this.engine.host(p.hostId);
    const label = opts.label || `同步 ${path.basename(p.local)} ${p.direction === 'push' ? '→' : '←'} ${(h && (h.name || h.host)) || ''}:${p.remote}`;
    const job = files._job('sync', p.hostId, label, { names: [path.basename(p.local)], source: opts.source, agent: opts.agent, quiet: opts.quiet });
    job.direction = p.direction;
    job.total = p.bytes;
    job.files = p.items.length;
    job._plan = {
      items: [
        ...p.dirs.map((d) => ({ dir: d })),
        ...p.items.map((x) => ({ ...x, off: 0 })),
        ...p.deletes.map((x) => ({ ...x, del: true })),
      ],
    };
    let base = 0;
    for (const it of job._plan.items) if (it.size != null && !it.del) { it.base = base; base += it.reason === 'touch' ? 0 : it.size; }
    const directories = new Map(p.directoryMarks || []);
    const step = (j) => {
      opts.check?.();
      return files._with(p.hostId, async (b, c) => {
        const integrity = opts.strict ? syncIntegrity(files, b, c, p.local, p.remote, p.direction) : null;
        if (integrity) assertVersion(p.roots, await integrity.root(), p.remote);
        for (const it of j._plan.items) {
          if (j.cancelled) throw new Error('已取消');
          if (it.done) continue;
          const lp = path.join(p.local, ...(it.rel || it.dir).split('/'));
          const rp = rjoin(p.remote, it.rel || it.dir);
          opts.check?.();
          if (integrity && !it.del) {
            const rel = it.rel || it.dir;
            assertVersion(it.dir ? directories.get(rel) : it.marks, await integrity.sides(rel, it.dir ? 'd' : 'f'), rel);
            opts.check?.();
          }
          if (it.dir) {
            if (p.direction === 'push') await b.mkdirp(rp); else fs.mkdirSync(lp, { recursive: true });
            it.done = true;
            continue;
          }
          if (it.del) {
            j.current = `删除 ${it.rel}`;
            if (opts.fileDeletes) {
              integrity.missingLocal(it.rel);
              await deletePreviewFile(b, c, rp, it, () => integrity.remoteFile(it.rel), () => {
                integrity.missingLocal(it.rel);
                opts.check?.();
              });
            } else await b.remove(rp);
            it.done = true;
            continue;
          }
          j.current = it.rel;
          if (it.reason !== 'touch') {
            if (p.direction === 'push') {
              await b.mkdirp(rp.slice(0, rp.lastIndexOf('/')) || '/');
              let start = 0;
              if (it.off) { const have = await b.size(rp); start = have > 0 ? Math.min(it.off, have) : 0; }
              await b.put(lp, rp, (n) => { it.off = n; j.done = it.base + n; files._progress(j); }, start);
            } else {
              fs.mkdirSync(path.dirname(lp), { recursive: true });
              let start = 0;
              if (it.off) { try { start = Math.min(it.off, fs.statSync(lp).size); } catch {} }
              await b.get(rp, lp, (n) => { it.off = n; j.done = it.base + n; files._progress(j); }, start);
            }
          }
          // Recheck the path before touching metadata after a streamed write.
          if (integrity && it.reason !== 'touch') {
            await integrity.fileTypes(it.rel);
            opts.check?.();
          }
          // the receiving copy gets the source's modification time
          if (p.direction === 'push') { try { await b.setMtime(rp, it.mtime); } catch (err) { log.warn(`设置修改时间失败：${rp}（${err.message}）`); } } else { try { fs.utimesSync(lp, it.mtime, it.mtime); } catch {} }
          it.done = true;
          j.done = it.base + (it.reason === 'touch' ? 0 : it.size);
          j.filesDone++;
        }
      });
    };
    if (!opts.strict) job._resume = step;
    files._run(job, () => step(job));
    if (p.deletes.length) this.engine.activity && this.engine.activity.add({ kind: 'file', op: 'delete', hostId: p.hostId, paths: p.deletes.slice(0, 50).map((x) => rjoin(p.remote, x.rel)), source: 'sync' });
    return { id: job.id };
  }

  // ---- automatic sync of saved pairs ----
  apply(hosts) {
    if (this.engine.store) return; // a remote machine's core: its own folders are not ours to watch
    const want = new Map();
    for (const h of hosts || []) for (const s of h.syncs || []) if (s.auto === 'push' || (s.auto === 'pull' && s.pullMin > 0)) want.set(s.id, { ...s, hostId: h.id });
    for (const [id, a] of this.autos) {
      const w = want.get(id);
      if (!w || JSON.stringify(w) !== JSON.stringify(a.def)) { this._stopAuto(a); this.autos.delete(id); }
    }
    for (const [id, def] of want) if (!this.autos.has(id)) this._startAuto(id, def);
  }

  _startAuto(id, def) {
    const a = { def, watcher: null, timer: null, busy: false, again: false, touched: new Set() };
    this.autos.set(id, a);
    if (def.auto === 'push') {
      try {
        a.watcher = fs.watch(def.local, { recursive: true }, (_ev, name) => {
          if (name && /(^|[\\/])(\.git|node_modules|__pycache__)([\\/]|$)/.test(String(name))) return;
          if (name && a.touched.size < 5000) a.touched.add(String(name).split(path.sep).join('/'));
          clearTimeout(a.timer);
          a.timer = setTimeout(() => this._autoRun(a), PUSH_DELAY_MS);
        });
        a.watcher.on('error', (err) => log.warn(`自动同步监视出错（${def.local}）：${err.message}`));
        log.info(`自动同步：监视 ${def.local}`);
      } catch (err) { log.warn(`自动同步无法监视 ${def.local}：${err.message}`); }
    } else {
      a.timer = setInterval(() => this._autoRun(a), Math.max(1, def.pullMin) * 60 * 1000);
      a.timer.unref();
    }
  }

  _stopAuto(a) {
    if (a.watcher) { try { a.watcher.close(); } catch {} }
    clearTimeout(a.timer); clearInterval(a.timer);
  }

  async _autoRun(a) {
    if (a.busy) { a.again = true; return; }
    a.busy = true;
    const d = a.def;
    const force = [...a.touched];
    a.touched.clear();
    try {
      const p = await this.plan({ hostId: d.hostId, local: d.local, remote: d.remote, direction: d.auto === 'pull' ? 'pull' : 'push', ignore: d.ignore, hash: false, del: false, force });
      if (p.count) {
        const { id } = this.run(p.id, { label: `自动同步 ${path.basename(d.local)}（${p.count} 个文件）`, quiet: true, source: 'auto' });
        await this.engine.files.wait(id);
      } else this.plans.delete(p.id);
    } catch (err) {
      for (const f of force) a.touched.add(f);
      log.warn(`自动同步失败（${d.local}）：${err.message}`);
      this.engine.emitEvent('toast', { message: `自动同步失败：${path.basename(d.local)}：${err.message}`, kind: 'error' });
    } finally {
      a.busy = false;
      if (a.again) { a.again = false; setTimeout(() => this._autoRun(a), 500); }
    }
  }

  list() { return [...this.autos.entries()].map(([id, a]) => ({ id, hostId: a.def.hostId, auto: a.def.auto, busy: a.busy })); }
  stopAll() { for (const a of this.autos.values()) this._stopAuto(a); this.autos.clear(); }
}

module.exports = { Sync, compileRules, ignored, walkLocal, DEFAULT_IGNORE };
