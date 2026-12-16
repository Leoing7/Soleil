'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ToolError } = require('./mcp-policy');
const { routeStamp } = require('./mcp-file-route');
const { requireFeature, observe } = require('./mcp-observe');
const { transferIntegrity } = require('./mcp-transfer-integrity');

const missingTransfer = () => new ToolError('找不到当前会话的传输任务，或任务已过期。');
const address = (host) => (host.username ? host.username + '@' : '') + host.host + ':' + (host.port || 22);
const sameEndpoint = (a, b) => a.host.toLowerCase() === b.host.toLowerCase() && (a.port || 22) === (b.port || 22)
  && (a.username || '') === (b.username || '') && a.jumpHostId === b.jumpHostId;
const entryStamp = (entry) => entry && [entry.type, entry.size, entry.mtime, entry.target];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function relayStamp(engine, tg) {
  if (tg.id === 'local') return '';
  const def = (engine.config.remotes || []).find((item) => item.id === tg.id);
  if (!def) throw new ToolError('远程机器已变化，请重新选择传输目标。');
  return def.hostId ? routeStamp(engine.config.hosts, [def.hostId]) : '';
}

module.exports = {
  _transferRoute(tg, configHosts, hosts) {
    return { tg, hosts, route: routeStamp(configHosts, hosts.map((host) => host.id)), relay: relayStamp(this.engine, tg) };
  },

  _assertTransferScope(rec, ctx, hosts) {
    if (ctx.session.initialized) this._requireSession(ctx);
    if (ctx.tool) this._allowed(ctx.tool);
    for (const h of rec.hosts) this._hostOk(rec.tg, h);
    if (rec.relay !== relayStamp(this.engine, rec.tg)) throw new ToolError('远程机器路由已变化，请重新选择传输目标。');
    if (hosts && rec.route !== routeStamp(hosts, rec.hosts.map((h) => h.id))) throw new ToolError('传输的 SSH 路由已变化，请重新选择传输目标。');
  },

  async _checkTransfer(rec, ctx) {
    this._assertTransferScope(rec, ctx);
    const cfg = await rec.tg.cfg();
    this._assertTransferScope(rec, ctx, cfg.hosts);
  },

  _localTransferIntegrity(rec, ctx) {
    const sourceHost = rec.copy || rec.kind === 'download' ? rec.hosts[0].id : undefined;
    const targetHost = rec.copy ? rec.hosts[1].id : rec.kind === 'upload' ? rec.hosts[0].id : undefined;
    return transferIntegrity(this.engine, {
      source: { path: rec.extra.from, hostId: sourceHost }, destination: { path: rec.extra.to, hostId: targetHost },
      route: rec.route, check: () => this._assertTransferScope(rec, ctx, this.engine.config.hosts),
    });
  },

  _localTransferMark(file, read) {
    try {
      const resolved = fs.realpathSync(file);
      const st = fs.statSync(resolved);
      return JSON.stringify([resolved, st.dev, st.ino, read && st.isFile() ? st.size : null, read && st.isFile() ? st.mtimeMs : null]);
    } catch { throw new ToolError('本机传输路径已变化：' + file); }
  },

  _archiveRelayOptions(rec, ctx) {
    if (rec.tg.id === 'local') return {};
    return {
      archiveRoute: rec.route,
      bridgeIntegrity: (hostId, staged) => {
        const upload = rec.kind === 'upload';
        const source = upload ? { path: rec.extra.from } : { path: staged, hostId };
        const destination = upload ? { path: staged, hostId } : { path: rec.extra.to };
        return transferIntegrity(this.engine, {
          source, destination, route: rec.relay, check: () => this._assertTransferScope(rec, ctx),
        });
      },
    };
  },

  _ownLocalMark(file) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    return st ? JSON.stringify([st.dev, st.ino, st.mode, st.size, st.mtimeMs]) : undefined;
  },

  async _recheckTransferPaths(rec) {
    await this._resumePaths(rec);
    if (rec.kind === 'download') {
      if (rec.targetMark !== this._ownLocalMark(rec.extra.to)) throw new ToolError('本机目标已变化，请重新确认传输。');
    } else {
      const { dir, name, targetMark } = rec.remotePath;
      const current = await this._fileCall(rec.tg, 'sftp.list', { hostId: rec.hosts[0].id, path: dir });
      if (current.path !== dir || targetMark !== this._entryTransferMark(current.entries.find((item) => item.name === name))) {
        throw new ToolError('服务器目标已变化，请重新确认传输。');
      }
    }
  },

  async _resumePaths(rec) {
    if (rec.local && rec.localMark !== this._localTransferMark(rec.local, rec.kind === 'upload')) {
      throw new ToolError('本机传输路径已变化，请重新开始传输。');
    }
    if (rec.copy) {
      const fresh = await this._copyEndpoints(rec.tg, rec.hosts[0], rec.hosts[1], rec.copy.remotePath, rec.copy.remoteDir);
      if (fresh.from !== rec.extra.from || fresh.to !== rec.extra.to || fresh.sourceMark !== rec.copy.sourceMark) {
        throw new ToolError('直传的来源或目标已变化，请重新开始传输。');
      }
    } else {
      const { dir, name, sourceMark } = rec.remotePath;
      const current = await this._fileCall(rec.tg, 'sftp.list', { hostId: rec.hosts[0].id, path: dir });
      const entry = current.entries.find((item) => item.name === name);
      if (current.path !== dir || (rec.kind === 'download' ? JSON.stringify(entryStamp(entry)) !== sourceMark : entry?.type === 'l')) {
        throw new ToolError('服务器上的传输路径已变化，请重新开始传输。');
      }
      if (rec.kind === 'download') {
        const local = fs.lstatSync(rec.extra.to, { throwIfNoEntry: false });
        if (local?.isSymbolicLink()) throw new ToolError('本机目标已变为符号链接，请重新开始传输。');
      }
    }
  },

  _entryTransferMark(entry) { return JSON.stringify(entryStamp(entry)); },

  _rememberTransfer(id, rec, ctx) {
    if (!ctx.session.initialized) return;
    const transfers = ctx.session.transfers || (ctx.session.transfers = new Map());
    // Reclaim entries for expired jobs when the client starts another transfer.
    for (const [key, tracked] of transfers) {
      if (!tracked.worker && !this.engine.files.job(key)) transfers.delete(key);
      if (tracked.finishedAt && Date.now() - tracked.finishedAt > 6 * 60 * 60000) transfers.delete(key);
    }
    transfers.set(id, rec);
    if (!rec.worker) {
      const job = this.engine.files.job(id);
      if (job) this.transferOwners.set(job, ctx.session);
    }
  },

  async _waitTransfer(id, rec, seconds) {
    if (!rec?.worker) return this._xferWait(id, seconds);
    const deadline = Date.now() + 1000 * seconds;
    for (;;) {
      const snapshot = await observe(rec.tg, 'sftp.agentCopyStatus', rec.worker, '查看服务器间传输');
      if (snapshot.status !== 'running') rec.finishedAt ||= Date.now();
      if (snapshot.status !== 'running' || Date.now() >= deadline) return { ...snapshot, id };
      await pause(Math.min(250, Math.max(0, deadline - Date.now())));
    }
  },

  async _copyEndpoints(tg, source, target, remotePath, remoteDir) {
    const leaf = String(remotePath || '').trim().replace(/\/+$/, '');
    const relative = leaf.startsWith('~/') ? leaf.slice(2) : leaf;
    const slashPath = /^[A-Za-z]:[\\/]/.test(relative) ? relative.replace(/\\/g, '/') : relative;
    const name = path.posix.basename(slashPath);
    if (!name || ['.', '..', '~'].includes(name) || /[\0\r\n]/.test(name) || !remoteDir?.trim()) {
      throw new ToolError('服务器直传需要 remotePath 指向文件或文件夹，以及已存在的 remoteDir。');
    }
    const toInput = remoteDir.trim();
    const opened = await Promise.all([
      this._fileCall(tg, 'sftp.list', { hostId: source.id, path: path.posix.dirname(slashPath) }),
      this._fileCall(tg, 'sftp.list', { hostId: target.id, path: toInput === '~' ? '.' : toInput.startsWith('~/') ? toInput.slice(2) : toInput }),
    ]);
    const [fromDir, intoDir] = opened;
    const before = fromDir.entries.find((entry) => entry.name === name);
    if (!before || !['f', 'd'].includes(before.type)) throw new ToolError('找不到可传输的普通文件或目录：' + remotePath);
    const existing = intoDir.entries.find((entry) => entry.name === name);
    if (existing?.type === 'l') throw new ToolError('目标是符号链接，请选择普通文件或目录作为目标。');
    const from = fromDir.path.replace(/\/?$/, '/') + name;
    const to = intoDir.path.replace(/\/?$/, '/') + name;
    return { from, to, into: intoDir.path, overwrite: !!existing, sourceMark: JSON.stringify(entryStamp(before)),
      stamp: JSON.stringify([from, to, entryStamp(before), entryStamp(existing)]) };
  },

  async _copyTransfer(args, ctx, kind) {
    if (args.localPath != null || args.localDir != null) throw new ToolError('服务器间直传不可同时提供本机路径。');
    this._requireSession(ctx);
    const tg = await this._target(args.machine, ctx);
    const { hosts } = await tg.cfg();
    const source = this._find(hosts, kind === 'upload' ? args.fromHost : args.host, '主机');
    const target = this._find(hosts, kind === 'upload' ? args.host : args.toHost, '主机');
    this._hostOk(tg, source);
    this._hostOk(tg, target);
    if (source.id === target.id || sameEndpoint(source, target)) throw new ToolError('请选择不同的源和目标服务器。');
    await requireFeature(tg, 'sftp.agentCopy', '服务器间直传');
    const rec = { ...this._transferRoute(tg, hosts, [source, target]), kind };
    const preview = await this._copyEndpoints(tg, source, target, args.remotePath, args.remoteDir);
    rec.extra = { host: (kind === 'upload' ? target : source).name, from: preview.from, to: preview.to, machine: tg.name };
    rec.copy = { remotePath: args.remotePath, remoteDir: args.remoteDir, sourceMark: preview.sourceMark };
    const label = '服务器间直传';
    await this._confirm(ctx, 'files', label, [
      ['来源', source.name + ' (' + address(source) + ') ' + preview.from],
      ['目标', target.name + ' (' + address(target) + ') ' + preview.to],
      ['传输方式', args.pack === true ? '打包' : '逐个文件'],
    ], { force: true, danger: preview.overwrite, note: preview.overwrite ? '目标已有同名项，将被覆盖。' : undefined });
    await this._checkTransfer(rec, ctx);
    const fresh = await this._copyEndpoints(tg, source, target, args.remotePath, args.remoteDir);
    if (fresh.stamp !== preview.stamp) throw new ToolError('来源或目标已变化，请重新确认直传。');
    await this._checkTransfer(rec, ctx);

    let id;
    const options = { pack: args.pack === true, source: 'mcp', agent: ctx.session.client };
    if (tg.id === 'local') {
      ({ id } = this.engine.files.copy(source.id, [preview.from], target.id, preview.into, { ...options, integrity: this._localTransferIntegrity(rec, ctx) }));
    } else {
      const owner = crypto.randomBytes(16).toString('hex');
      const result = await observe(tg, 'sftp.agentCopy', { hostId: source.id, toHostId: target.id,
        file: preview.from, toDir: preview.into, owner, expectedRoute: rec.route, ...options }, label);
      rec.worker = { id: result.id, owner };
      id = 'copy-' + crypto.randomBytes(16).toString('hex');
    }
    this._rememberTransfer(id, rec, ctx);
    return this._xferDone(id, kind, args.waitSeconds, rec.extra, rec);
  },

  async _resumeTransfer(args, ctx, kind) {
    if (Object.keys(args).some((key) => key !== 'resume' && key !== 'waitSeconds')) {
      throw new ToolError('继续传输时请仅传入 resume 和 waitSeconds。');
    }
    this._requireSession(ctx);
    const id = args.resume.trim();
    const rec = this._ownedTransfer(id, ctx);
    if (rec.kind !== kind) throw missingTransfer();
    if (rec.resuming) throw new ToolError('该传输正在等待继续操作。');
    const ready = async () => {
      await this._checkTransfer(rec, ctx);
      const job = rec.worker ? await this._waitTransfer(id, rec, 0) : this.engine.files.job(id);
      if (!job || job.status !== 'error' || !job.resumable || job.pack) throw new ToolError('该传输无法从断点继续。');
      if (!rec.worker && this.transferOwners.get(job) !== ctx.session) throw missingTransfer();
      await this._resumePaths(rec);
      if (!rec.worker && job._integrity) await job._integrity(job);
      await this._checkTransfer(rec, ctx);
    };
    rec.resuming = true;
    try {
      await ready();
      await this._confirm(ctx, 'files', '继续文件传输', [
        ['来源', rec.extra.from], ['目标', rec.extra.to], ['主机', rec.hosts.map((h) => h.name + ' (' + address(h) + ')').join(' → ')],
      ], { force: true, danger: true, note: '从中断处继续写入原目标。' });
      await ready();
      let next;
      if (rec.worker) {
        const result = await observe(rec.tg, 'sftp.agentCopyResume', rec.worker, '继续服务器间传输');
        rec.worker = { ...rec.worker, id: result.id };
        next = 'copy-' + crypto.randomBytes(16).toString('hex');
      } else ({ id: next } = this.engine.files.resume(id));
      delete rec.finishedAt;
      ctx.session.transfers.delete(id);
      this._rememberTransfer(next, rec, ctx);
      return this._xferDone(next, kind, args.waitSeconds, rec.extra, rec);
    } finally { rec.resuming = false; }
  },

  _ownedTransfer(id, ctx) {
    const rec = ctx.session.transfers?.get(id);
    if (!rec) throw missingTransfer();
    if (ctx.session.initialized) this._requireSession(ctx);
    return rec;
  },

  _checkTransferOwner(job, ctx) {
    if (!job || job.source !== 'mcp') throw missingTransfer();
    const owner = this.transferOwners.get(job);
    if (owner && owner !== ctx.session) throw missingTransfer();
  },
};
