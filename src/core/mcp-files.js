'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LIST_MAX, fmtBytes, hostTrustKey, ToolError } = require('./mcp-policy');

// paths on hosts: '~' and '~/x' mean the home directory (SFTP resolves relative paths from there)
const remoteRel = (p) => { const s = String(p || '').trim(); return !s || s === '~' ? '.' : s.startsWith('~/') ? s.slice(2) || '.' : s; };
const rjoin = (a, b) => (a.endsWith('/') ? a + b : `${a}/${b}`);
// an absolute path on this computer ('~' allowed), or null
function localAbs(p) {
  const s = String(p || '').trim();
  const x = s === '~' ? os.homedir() : /^~[\\/]/.test(s) ? path.join(os.homedir(), s.slice(2)) : s;
  return x && path.isAbsolute(x) ? path.resolve(x) : null;
}
// key and credential folders: transfers touching them are confirmed every time
const SENSITIVE = /(^|[\\/])\.(ssh|ssh-deck|gnupg|aws|kube|docker)([\\/]|$)/i;
// a folder that is, or holds, a home directory (and so its key folders); `home` uses the same
// path style as `dir`
function holdsHome(dir, home, posix) {
  if (!home) return false;
  if (posix) { const d = dir.replace(/\/+$/, '') || '/'; return home === d || home.startsWith(d === '/' ? '/' : `${d}/`); }
  const rel = path.relative(dir, home);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

module.exports = {
  // ---------- files ----------
  async _fileHost(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const h = this._find(cfg.hosts, args.host, '主机');
    this._hostOk(tg, h);
    return { tg, h, configHosts: cfg.hosts };
  },

  async _fileCall(tg, method, params) {
    try { return await tg.call(method, params); } catch (err) { throw new ToolError(err.message); }
  },

  async listFiles(args, ctx) {
    const { tg, h } = await this._fileHost(args, ctx);
    const r = await this._fileCall(tg, 'sftp.list', { hostId: h.id, path: remoteRel(args.path) });
    const isDir = (e) => e.type === 'd' || (e.type === 'l' && e.target === 'd');
    const all = [...(r.entries || [])].sort((a, b) => (isDir(b) - isDir(a)) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      host: h.name, path: r.path,
      entries: all.slice(0, LIST_MAX).map((e) => ({
        name: e.name, type: e.type === 'l' ? `l${e.target ? `→${e.target}` : ' (broken)'}` : e.type,
        size: e.type === 'f' ? e.size : undefined, modified: e.mtime ? new Date(e.mtime * 1000).toISOString() : undefined,
      })),
      more: all.length > LIST_MAX ? `${all.length - LIST_MAX} more entries not shown` : undefined,
    };
  },

  // the login user's home directory on a host, as SFTP paths read ('' when it cannot be told)
  async _remoteHome(tg, h) {
    try { return ((await tg.call('sftp.list', { hostId: h.id, path: '.' })).path || '').replace(/\/+$/, ''); } catch { return ''; }
  },

  async _confirmXfer(ctx, tg, h, title, lines, notes, sensitive) {
    if (sensitive) notes.push('涉及密钥、凭据目录或整个主目录，每次都需确认。');
    await this._confirm(ctx, 'files', title, [['主机', `${h.username ? h.username + '@' : ''}${h.host}:${h.port || 22}`], ...lines], {
      danger: true, note: notes.join(' ') || undefined,
      trustKey: sensitive ? undefined : hostTrustKey('files', tg.id, h.id),
    });
  },

  async _startXfer(tg, kind, p, ctx) {
    const who = { source: 'mcp', agent: ctx.session.client };
    const opts = { pack: p.pack === true, integrity: p.integrity, ...p.archive };
    const e = this.engine;
    try {
      if (tg.id === 'local') {
        return (kind === 'upload' ? e.files.upload(p.hostId, p.paths, p.remoteDir, { ...who, ...opts }) : e.files.download(p.hostId, p.paths, p.localDir, { ...who, ...opts })).id;
      }
      // a host only that machine reaches: through it (the local paths stay on this computer)
      return (await (kind === 'upload' ? e.remotes.relayUpload(tg.id, { ...p, ...who, opts }) : e.remotes.relayDownload(tg.id, { ...p, ...who, opts }))).id;
    } catch (err) { throw new ToolError(err.message); }
  },

  async _xferWait(id, seconds) {
    let timer;
    await Promise.race([
      this.engine.files.wait(id).catch(() => null),
      new Promise((r) => { timer = setTimeout(r, seconds * 1000); }),
    ]);
    clearTimeout(timer);
    const j = this.engine.files.job(id);
    if (!j) throw new ToolError('传输任务不存在或已过期（完成的任务保留 10 分钟）。');
    return j;
  },

  _xferView(j, extra) {
    const relay = !!j.via; // both legs count in total/done
    return {
      transfer: j.id, ...extra, status: j.status,
      files: j.files, filesDone: j.filesDone, bytes: relay ? Math.round(j.total / 2) : j.total,
      progress: j.total ? `${Math.floor((j.done / j.total) * 100)}%` : undefined,
      via: j.viaName || undefined, error: j.error || undefined,
      skippedUnsafeNames: j.skipped || undefined,
      resumable: j.kind !== 'sync' && !!j.resumable && !j.pack || undefined,
      note: j.status === 'running' ? 'Still running in the background. Follow it with transfer_status; the user can cancel it in the Soleil window.' : undefined,
    };
  },

  async _xferDone(id, kind, waitSeconds, extra, rec) {
    const j = await this._waitTransfer(id, rec, waitSeconds === undefined ? 60 : waitSeconds);
    const hint = rec && rec.kind !== 'sync' && j.resumable && !j.pack ? '\n可在同一会话用 resume=' + id + ' 继续。' : '';
    if (j.status === 'error' || j.status === 'cancelled') throw new ToolError(`${kind === 'upload' ? '上传' : kind === 'sync' ? '同步' : '下载'}${j.status === 'cancelled' ? '已取消' : `失败：${j.error}`}${hint}`);
    return this._xferView(j, extra);
  },

  async uploadFile(args, ctx) {
    if (args.resume != null) return this._resumeTransfer(args, ctx, 'upload');
    if (args.pack === true) this._requireSession(ctx);
    if (args.fromHost != null) return this._copyTransfer(args, ctx, 'upload');
    if (!args.host || !args.localPath || !args.remoteDir || args.remotePath != null) {
      throw new ToolError('上传需要 host、localPath 和 remoteDir。服务器间直传请指定 fromHost 和 remotePath。');
    }
    const { tg, h, configHosts } = await this._fileHost(args, ctx);
    const local = localAbs(args.localPath);
    if (!local) throw new ToolError('localPath 要是本机上的绝对路径。');
    let st;
    try { st = fs.statSync(local); } catch { throw new ToolError(`本机没有 ${local}`); }
    if (!st.isFile() && !st.isDirectory()) throw new ToolError(`${local} 不是文件或文件夹`);
    const dir = await this._fileCall(tg, 'sftp.list', { hostId: h.id, path: remoteRel(args.remoteDir) });
    const name = path.basename(local);
    const to = rjoin(dir.path, name);
    const notes = (dir.entries || []).some((x) => x.name === name) ? ['目标位置已有同名项，将被覆盖。'] : [];
    const rec = { ...this._transferRoute(tg, configHosts, [h]), kind: 'upload', extra: { host: h.name, from: local, to }, local,
      localMark: this._localTransferMark(local, true), remotePath: { dir: dir.path, name, targetMark: this._entryTransferMark((dir.entries || []).find((x) => x.name === name)) } };
    await this._confirmXfer(ctx, tg, h, `上传到 ${h.name}`,
      [['本机', `${local}（${st.isDirectory() ? '文件夹' : fmtBytes(st.size)}）`], ['上传到', to]], notes,
      SENSITIVE.test(local) || SENSITIVE.test(to) || (st.isDirectory() && holdsHome(local, os.homedir(), false)));
    await this._checkTransfer(rec, ctx);
    await this._recheckTransferPaths(rec);
    await this._checkTransfer(rec, ctx);
    const integrity = tg.id === 'local' && ctx.session.initialized ? this._localTransferIntegrity(rec, ctx) : undefined;
    const id = await this._startXfer(tg, 'upload', { hostId: h.id, paths: [local], remoteDir: dir.path, pack: args.pack, integrity, archive: args.pack === true ? this._archiveRelayOptions(rec, ctx) : undefined }, ctx);
    this._rememberTransfer(id, rec, ctx);
    return this._xferDone(id, 'upload', args.waitSeconds, rec.extra, rec);
  },

  async downloadFile(args, ctx) {
    if (args.resume != null) return this._resumeTransfer(args, ctx, 'download');
    if (args.pack === true) this._requireSession(ctx);
    if (args.toHost != null) return this._copyTransfer(args, ctx, 'download');
    if (!args.host || !args.remotePath || !args.localDir || args.remoteDir != null) {
      throw new ToolError('下载需要 host、remotePath 和 localDir。服务器间直传请指定 toHost 和 remoteDir。');
    }
    const { tg, h, configHosts } = await this._fileHost(args, ctx);
    const localDir = localAbs(args.localDir);
    if (!localDir) throw new ToolError('localDir 要是本机上的绝对路径。');
    let st = null;
    try { st = fs.statSync(localDir); } catch {}
    if (!st || !st.isDirectory()) throw new ToolError(`本机没有文件夹 ${localDir}`);
    const rel = remoteRel(args.remotePath).replace(/\/+$/, '');
    const name = path.posix.basename(rel);
    if (!name || name === '.' || name === '..') throw new ToolError('remotePath 要指向一个文件或文件夹。');
    const parent = await this._fileCall(tg, 'sftp.list', { hostId: h.id, path: path.posix.dirname(rel) });
    const e = (parent.entries || []).find((x) => x.name === name);
    const from = rjoin(parent.path, name);
    if (!e) throw new ToolError(`${h.name} 上没有 ${from}`);
    const to = path.join(localDir, name);
    const notes = fs.existsSync(to) ? ['本机已有同名项，将被覆盖。'] : [];
    const isDir = e.type === 'd' || (e.type === 'l' && e.target === 'd');
    const rec = { ...this._transferRoute(tg, configHosts, [h]), kind: 'download', extra: { host: h.name, from, to }, local: localDir,
      localMark: this._localTransferMark(localDir, false), targetMark: this._ownLocalMark(to), remotePath: { dir: parent.path, name, sourceMark: this._entryTransferMark(e) } };
    await this._confirmXfer(ctx, tg, h, `从 ${h.name} 下载`,
      [['下载', `${from}（${isDir ? '文件夹' : fmtBytes(e.size || 0)}）`], ['保存到', to]], notes,
      SENSITIVE.test(from) || SENSITIVE.test(to) || (isDir && holdsHome(from, await this._remoteHome(tg, h), true)));
    await this._checkTransfer(rec, ctx);
    await this._recheckTransferPaths(rec);
    await this._checkTransfer(rec, ctx);
    const integrity = tg.id === 'local' && ctx.session.initialized ? this._localTransferIntegrity(rec, ctx) : undefined;
    const id = await this._startXfer(tg, 'download', { hostId: h.id, paths: [from], localDir, pack: args.pack, integrity, archive: args.pack === true ? this._archiveRelayOptions(rec, ctx) : undefined }, ctx);
    this._rememberTransfer(id, rec, ctx);
    return this._xferDone(id, 'download', args.waitSeconds, rec.extra, rec);
  },

  async transferStatus(args, ctx) {
    const id = String(args.transfer).trim();
    const rec = ctx.session.transfers?.get(id);
    if (rec) {
      this._ownedTransfer(id, ctx);
      await this._checkTransfer(rec, ctx);
      const result = await this._waitTransfer(id, rec, args.waitSeconds || 0);
      await this._checkTransfer(rec, ctx);
      return this._xferView(result, {});
    }
    const j = this.engine.files.job(id);
    this._checkTransferOwner(j, ctx);
    return this._xferView(await this._xferWait(j.id, args.waitSeconds || 0), {});
  },
};
