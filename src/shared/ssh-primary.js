'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { snapshot, publish, hash, stale, stamp, backupPath } = require('./ssh-files');
const { readGraph, resolve, INCLUDE } = require('./ssh-document');
const { validAlias, slug, stanza, includePlan, undoInclude, patchBlock, diff, jumpParts, renameJump } = require('./ssh-edit');
const {decode,encode} = require('./ssh-bytes');
const { newId } = require('./config-validators');

const json = value => Buffer.from(JSON.stringify(value,null,2));
const noteFields = ['id','alias','name','group','env','notes','color','startup','suAuto','tmux','tmuxName','termLog','bookmarks','syncs','migrationAlias'];
function chain(id, byId) {
  const parts = [], seen = new Set();
  while (id) {
    if (seen.has(id)) throw new Error('跳板机设置成了环');
    seen.add(id);
    const next = byId.get(id);
    if (!next) throw new Error('跳板机不存在，请重新选择');
    parts.unshift(next.alias);
    if (next.jump) { parts.unshift(next.jump); break; }
    id = next.jumpHostId;
  }
  return parts.join(',');
}
const note = host => Object.fromEntries(noteFields.filter(k => host[k] !== undefined).map(k => [k,host[k]]));
function binding(host, previous) {
  return { ...note(host), alias:host.alias || previous?.alias || slug(host), origin:previous?.origin || 'managed',
    ...(host.auth === 'agent' ? { agentOnly:true } : {}) };
}
function editFile(graph, file, edits) {
  const doc = graph.docs.get(file), lines = doc.lines.map(l => l.raw);
  for (const edit of edits.sort((a,b) => b.start-a.start)) lines.splice(edit.start, edit.end-edit.start, edit.text);
  return lines.join('');
}
function migrationFiles(dir) {
  return { oldConfig:path.join(dir,'ssh-migration','config.before'), oldManaged:path.join(dir,'ssh-migration','managed.before'),
    state:path.join(dir,'ssh-migration.json'), disabled:path.join(dir,'ssh-primary-disabled') };
}
function entry(file, bytes, backup = false) { return { before:snapshot(file), bytes, backup }; }
function stableId(alias) { return 'ssh-' + hash(Buffer.from(alias.toLowerCase())).slice(0,20); }
function uniqueAlias(alias, used) {
  const base = alias;
  for (let n = 1; used.has(alias.toLowerCase()); n++) alias = base + '-sshdeck' + (n === 1 ? '' : '-' + n);
  used.add(alias.toLowerCase());
  return alias;
}

class SshPrimary {
  constructor(dir, options = {}) {
    this.dir = dir; this.home = options.home || os.homedir();
    this.portable = options.portable ?? !!(process.env.PORTABLE_EXECUTABLE_DIR || process.env.SSHDECK_PORTABLE === '1');
    this.sshDir = this.portable ? path.join(dir,'ssh') : path.join(this.home,'.ssh');
    this.root = path.join(this.sshDir,'config'); this.managed = path.join(this.sshDir,'config.d','ssh-deck.conf');
    this.file = path.join(dir,'config.json'); this.paths = migrationFiles(dir);
    this.disabled = fs.existsSync(this.paths.disabled); this.watchers = new Map(); this.previews = new Map();
  }

  load(data) {
    if (this.disabled) return data;
    this.graph = readGraph(this); this.configSnap = snapshot(this.file);
    // Never use a fallback empty configuration to overwrite malformed on-disk JSON.
    const disk = this.configSnap.exists ? JSON.parse(this.configSnap.bytes.toString()) : {};
    if (!disk.sshStorage) this.migrate(data);
    else this.disk = disk;
    this.graph = readGraph(this);
    return this.remember(this.hydrate());
  }

  remember(data) {
    if (JSON.stringify(this.notes) !== JSON.stringify(this.disk.hosts)) {
      const disk = {...this.disk,hosts:this.notes};
      publish([{before:this.configSnap,bytes:json(disk)}]);
      this.configSnap = snapshot(this.file); this.disk = disk;
    }
    return data;
  }

  migrate(data) {
    const g = this.graph, before = g.docs.get(this.managed).snap;
    const used = new Set(g.names.keys()), records = [];
    const owned = new Map([...g.names.values()].filter(v=>v.block.id).map(v=>[v.block.id,v.alias]));
    const notes = data.hosts.map(h => {
      if (owned.has(h.id)) return binding({...h,alias:owned.get(h.id)});
      const previous = g.prior.get(h.id) || slug(h);
      const alias = uniqueAlias(validAlias(previous),used);
      records.push({ ...h, alias });
      return binding({ ...h,alias, ...(alias !== previous ? {migrationAlias:previous} : {}) });
    });
    const byId = new Map(data.hosts.map((h,i) => [h.id,{...h,alias:notes[i].alias}]));
    const extra = records.map(h => stanza({ ...h, jump:chain(h.jumpHostId,byId) })).join('\n');
    const existing = decode(before.bytes), next = existing + (existing && extra ? '\n' : '') + extra;
    const disk = { ...data, hosts:notes, sshStorage:1 };
    const state = { pending:records.length > 0, hadConfig:this.configSnap.exists, hadManaged:before.exists,
      backup:this.paths.oldConfig, baselineManaged:hash(encode(next)) };
    publish([entry(this.paths.oldConfig,this.configSnap.bytes), entry(this.paths.oldManaged,before.bytes),
      entry(this.paths.state,json(state)), { before,bytes:encode(next),backup:true,reference:this.root },
      { before:this.configSnap,bytes:json(disk),backup:true }]);
    this.configSnap = snapshot(this.file); this.disk = disk;
  }

  hydrate() {
    const g = this.graph, disk = this.disk;
    const byAlias = new Map(), byId = new Map();
    for (const {alias,block} of g.names.values()) {
      const rec = { alias,block };
      byAlias.set(alias.toLowerCase(),rec);
      if (block.id) byId.set(block.id,rec);
    }
    const claimed = new Set(), hosts = [], notes = [];
    for (const n of disk.hosts) {
      const rec = n.origin === 'managed' ? byId.get(n.id) : byAlias.get(n.alias.toLowerCase());
      if (rec && !claimed.has(rec) && (n.origin === 'manual') === (rec.block.file !== this.managed)) {
        hosts.push(this.host(rec,n)); claimed.add(rec); notes.push({...n,alias:rec.alias});
      } else { hosts.push({ ...n, name:n.name || n.alias, host:'', sshSource:{kind:'missing',file:n.origin === 'managed' ? this.managed : this.root} }); notes.push(n); }
    }
    const ids = new Set(notes.map(n => n.id));
    for (const rec of byAlias.values()) if (!claimed.has(rec)) {
      let id = rec.block.id || stableId(rec.alias);
      if (ids.has(id)) id = newId();
      ids.add(id);
      const n = {id, alias:rec.alias, origin:rec.block.file === this.managed ? 'managed':'manual'};
      hosts.push(this.host(rec,n)); notes.push(n);
    }
    this.notes = notes;
    const indexed = new Map(hosts.filter(h => h.host).map(h => [h.alias.toLowerCase(),h]));
    const routes = new Map(), done = new Set();
    const link = (host, trail) => {
      if (!host.jump || done.has(host.id)) return host.jumpHostId;
      const seen = new Set(trail);
      seen.add(host.alias.toLowerCase());
      let parent;
      for (const [i,raw] of host.jump.split(',').entries()) {
        const p = jumpParts(raw), key = p.host.toLowerCase();
        if (seen.has(key) || seen.size > 32) throw new Error('ProxyJump 循环或层级过多');
        const known = indexed.get(key);
        const base = known || resolve(g,p.host);
        if (!parent && known && !p.user && !p.port) {
          link(known,seen);
          parent = known.id;
        } else {
          const id = 'ssh-route-'+host.id+'-'+i;
          const hop = { ...base, id, credentialId:known?.id, username:p.user || base.username, port:p.port || base.port };
          hop.jumpHostId = parent || (known ? link(known,seen) : link(hop,seen));
          routes.set(id,hop); parent = id;
        }
        seen.add(key);
      }
      done.add(host.id);
      host.jumpHostId = parent;
      return parent;
    };
    for (const h of hosts) {
      try { link(h,[]); }
      catch (err) { h.sshSource.unsupported.push(err.message); }
    }
    this.routes = [...routes.values()];
    this.hosts = hosts;
    return { ...disk, hosts };
  }

  host(rec,n) {
    const h = resolve(this.graph,rec.alias,rec.block);
    return { ...n, ...h, name:n.name || rec.alias, auth:n.agentOnly && h.auth === 'key' ? 'agent' : h.auth };
  }
  state() {
    const s = snapshot(this.paths.state);
    return s.exists ? JSON.parse(s.bytes.toString()) : {};
  }
  status() {
    if (this.disabled) return { enabled:false };
    const s = this.state(), g = this.graph;
    return { enabled:true, root:this.root, managed:this.managed, covered:g.covered, legacy:!!g.oldRange, pending:s.pending,
      backup:s.recentBackup || this.lastBackup || s.backup, include:INCLUDE, link:g.docs.get(this.root).snap.target, portable:this.portable };
  }
  check() {
    const fresh = readGraph(this);
    const disk = snapshot(this.file);
    if (disk.target !== this.configSnap.target || disk.exists !== this.configSnap.exists ||
        !disk.bytes.equals(this.configSnap.bytes) || this.graph.version !== fresh.version) throw stale();
    this.configSnap = disk; this.graph = fresh;
  }
  plan(data) {
    this.check();
    const g = this.graph, changes = new Map(), warnings = [], notes = [], renames = new Map(), used = new Set();
    const oldById = new Map(this.hosts.map(h => [h.id,h])), oldNotes = new Map(this.notes.map(n => [n.id,n]));
    const merged = data.hosts.map(h => {
      const old = oldById.get(h.id), n = binding(h,oldNotes.get(h.id));
      if (old?.migrationAlias && n.alias === old.alias) n.migrationAlias = old.migrationAlias;
      else delete n.migrationAlias;
      if (old?.sshSource.kind !== 'missing') {
        if (!old || old.alias !== n.alias) validAlias(n.alias);
        if (used.has(n.alias.toLowerCase())) throw new Error('SSH 别名已存在：'+n.alias);
        used.add(n.alias.toLowerCase());
      }
      if (old && old.alias !== n.alias) renames.set(old.alias.toLowerCase(),n.alias);
      notes.push(n);
      return { ...h,alias:n.alias };
    });
    const byId = new Map(merged.map(h => [h.id,h]));
    const add = (file,edit) => { if (!changes.has(file)) changes.set(file,[]); changes.get(file).push(edit); };
    const added = [];
    for (const h of merged) {
      const old = oldById.get(h.id);
      if (!old) { added.push(stanza({...h,jump:h.sshJump ?? chain(h.jumpHostId,byId)})); continue; }
      if (old.sshSource.kind === 'missing') continue;
      const block = g.names.get(old.alias.toLowerCase()).block;
      const savedJump = block.file === this.managed ? renameJump(old.jump || '',renames) : old.jump;
      const jump = h.sshJump ?? (h.jumpHostId === old.jumpHostId ? savedJump : chain(h.jumpHostId,byId));
      if (['alias','host','port','username','auth','keyPath','agentPath','keepalive','compress'].every(k=>(old[k] ?? '') === (h[k] ?? '')) && (jump || '') === (old.jump || '')) continue;
      const edit = patchBlock(g,old,{...h,jump},block);
      if (edit.changed) add(block.file,edit);
    }
    for (const old of this.hosts) if (!byId.has(old.id) && old.sshSource.kind !== 'missing') {
      if (old.sshSource.kind === 'manual') throw new Error('请在来源文件中删除手写主机');
      const block = g.names.get(old.alias.toLowerCase()).block;
      let end = block.end;
      if (g.docs.get(block.file).lines[end-1]?.text.startsWith('# ssh-deck-host ')) end--;
      add(block.file,{start:block.row.index-(block.id ? 1 : 0),end,text:''});
    }
    if (renames.size) for (const [file,doc] of g.docs) {
      if (file === this.managed) continue;
      for (const row of doc.lines) if (!row.legacy && row.key === 'proxyjump' && row.args[0] && renameJump(row.args[0],renames) !== row.args[0]) warnings.push(file+':'+(row.index+1));
    }
    if (added.length && !changes.has(this.managed)) changes.set(this.managed,[]);
    const files = [...changes].map(([file,edits]) => {
      let text = editFile(g,file,edits);
      if (file === this.managed && added.length) text += (text && !text.endsWith('\n\n') ? (text.endsWith('\n') ? '\n' : '\n\n') : '')+added.join('\n');
      return { before:g.docs.get(file).snap,bytes:encode(text),backup:true,reference:this.root };
    });
    const manual = files.some(item => item.before.file !== this.managed);
    const difference = files.map(item => diff(decode(item.before.bytes),decode(item.bytes))).join('\n');
    const signature = hash(Buffer.from(JSON.stringify([g.version,files.map(f=>[f.before.file,hash(f.bytes)]),warnings])));
    return {files,warnings,manual,diff:difference,signature,disk:{...data,hosts:notes,sshStorage:1}};
  }

  commit(data,entries,token) {
    const plan = data && this.plan(data);
    if (plan && (plan.manual || plan.warnings.length)) {
      const preview = this.previews.get(token);
      if (!preview || Date.now()-preview.time > 600000) throw new Error('请重新预览并确认手写配置改动及跳板引用');
      if (preview.signature !== plan.signature) throw new Error('改动与预览不一致，请重新预览并确认');
    }
    const files = plan ? [...plan.files] : [];
    for (const [file,value] of entries) files.push(file === this.file
      ? {before:this.configSnap,bytes:json(plan.disk)} : entry(file,json(value)));
    const managed = plan?.files.find(f=>f.before.file === this.managed);
    const backed = plan?.files.find(f=>f.before.exists), revision = stamp();
    if (managed || backed) {
      const state = this.state();
      if (managed && hash(managed.before.bytes) === state.baselineManaged) state.baselineManaged = hash(managed.bytes);
      if (backed) state.recentBackup = backupPath(backed.before.file,revision);
      files.push(entry(this.paths.state,json(state)));
    }
    const backups = publish(files,revision);
    if (backups.length) this.lastBackup = backups[backups.length-1];
    if (!plan) return;
    this.previews.delete(token); this.configSnap = snapshot(this.file);
    this.disk = plan.disk; this.graph = readGraph(this);
    this.watchDirs();
    return this.hydrate();
  }

  previewHost(hosts) {
    const plan = this.plan({...this.disk,hosts});
    const token = newId(); this.previews.set(token,{signature:plan.signature,time:Date.now()});
    if (this.previews.size > 64) this.previews.delete(this.previews.keys().next().value);
    return {token, diff:plan.diff, warnings:plan.warnings, confirm:plan.manual || plan.warnings.length > 0};
  }

  include(applyToken) {
    this.check();
    const doc = this.graph.docs.get(this.root), text = includePlan(this.graph);
    if (!applyToken) {
      const token = newId(); this.includeToken = {token,version:this.graph.version};
      return { token, diff:diff(decode(doc.snap.bytes),text), line:INCLUDE, target:doc.snap.target };
    }
    if (this.includeToken?.token !== applyToken || this.includeToken.version !== this.graph.version) throw stale();
    const s = this.state();
    const files = [{before:doc.snap,bytes:encode(text),backup:true,reference:this.root}];
    if (!s.includeAfter && text !== decode(doc.snap.bytes)) Object.assign(s,{
      includeBefore:doc.snap.bytes.toString('base64'), includeAfter:hash(encode(text)),hadRoot:doc.snap.exists, inserted:!this.graph.covered, removedLegacy:this.graph.oldRange });
    const revision = stamp();
    if (doc.snap.exists && !doc.snap.bytes.equals(encode(text))) s.recentBackup = backupPath(this.root,revision);
    files.push(entry(this.paths.state,json({...s,pending:false})));
    this.lastBackup = publish(files,revision)[0] || this.lastBackup;
    this.includeToken = null; this.graph = readGraph(this); this.watchDirs();
    return this.hydrate();
  }

  undo() {
    this.check();
    const s = this.state(), files = [];
    if (!s.backup) throw new Error('没有迁移备份');
    if (hash(this.graph.docs.get(this.managed).snap.bytes) !== s.baselineManaged) throw new Error('受管文件含外部修改，请先备份并处理后再回退');
    if (s.includeAfter) {
      const before = this.graph.docs.get(this.root).snap;
      const original = Buffer.from(s.includeBefore,'base64');
      const restored = hash(before.bytes) === s.includeAfter ? original : encode(undoInclude(this.graph,s,decode(original)));
      files.push({before,bytes:s.hadRoot || restored.length ? restored : null,backup:true});
    }
    files.push({before:this.graph.docs.get(this.managed).snap,bytes:s.hadManaged ? snapshot(this.paths.oldManaged).bytes : null,backup:true},
      {before:this.configSnap,bytes:s.hadConfig ? snapshot(this.paths.oldConfig).bytes : null,backup:true},
      entry(this.paths.disabled,Buffer.from('disabled\n')));
    publish(files); this.disabled = true; this.close();
  }

  watch(callback) { this.onChange = callback; this.watchDirs(); }
  watchDirs() {
    if (!this.onChange || this.disabled) return;
    const wanted = new Set([...this.graph.dirs].map(dir => {
      while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
      return dir;
    }));
    for (const [dir,w] of this.watchers) if (!wanted.has(dir)) { w.close(); this.watchers.delete(dir); }
    const changed = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        try {
          const graph = readGraph(this);
          if (graph.version === this.graph.version) { this.graph = graph; this.watchDirs(); return; }
          this.graph = graph; const data = this.hydrate(); this.watchDirs();
          this.onChange(data);
        } catch (err) { this.onChange(null,err); }
      },300); this.timer.unref();
    };
    let attached = false;
    for (const dir of wanted) if (!this.watchers.has(dir)) {
      const w = fs.watch(dir,{persistent:false},changed); w.on('error',changed); this.watchers.set(dir,w);
      attached = true;
    }
    // A rename between the first snapshot and OS watch registration may have no event.
    if (attached) changed();
  }
  close() { clearTimeout(this.timer); for (const w of this.watchers.values()) w.close(); this.watchers.clear(); }
}

module.exports = { SshPrimary };
