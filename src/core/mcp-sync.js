'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ToolError } = require('./mcp-policy');
const { routeStamp } = require('./mcp-file-route');

const MAX_PREVIEWS = 8;

function localSyncDir(localDir) {
  const value = String(localDir || '').trim();
  const local = value === '~' ? os.homedir() : /^~[\\/]/.test(value) ? path.join(os.homedir(), value.slice(2)) : value;
  if (!path.isAbsolute(local)) throw new ToolError('localDir 要是本机上的绝对文件夹路径。');
  try {
    const real = fs.realpathSync(local);
    const stat = fs.statSync(real);
    if (stat.isDirectory()) return { real, identity: [stat.dev, stat.ino].join(':') };
  } catch {}
  throw new ToolError('本机没有文件夹 ' + local);
}

function previewStamp(p) {
  const sort = (items) => [...items].sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
  const shape = [p.local, p.remote, p.direction, p.roots, p.directoryMarks, [...p.dirs].sort(), sort(p.items), sort(p.deletes)];
  return crypto.createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}

module.exports = {
  async syncFolder(args, ctx) {
    this._requireSession(ctx);
    if (args.planId !== undefined && args.planId !== null) return this._applySync(args, ctx);
    return this._previewSync(args, ctx);
  },

  async _previewSync(args, ctx) {
    if (!args.host || !args.localDir || !args.remoteDir || !args.direction) {
      throw new ToolError('预览需要 host、localDir、remoteDir 和 direction（push 或 pull）。执行时传入返回的 planId。');
    }
    const tg = await this._target(args.machine, ctx);
    if (tg.id !== 'local') throw new ToolError('文件夹同步只支持本机直接连接的主机。');
    if (args.deleteExtra === true && args.direction !== 'push') throw new ToolError('只有推送可以删除服务器上多余的文件。');
    const cfg = await tg.cfg();
    const h = this._find(cfg.hosts, args.host, '主机');
    this._hostOk(tg, h);
    const route = routeStamp(cfg.hosts, [h.id]);
    const local = localSyncDir(args.localDir);
    let remote = args.remoteDir.trim();
    if (remote === '~' || remote.startsWith('~/')) {
      const home = await this._remoteHome(tg, h);
      if (!home) throw new ToolError('无法确认服务器主目录，请使用绝对路径。');
      remote = home + remote.slice(1);
    }
    if (/^[A-Za-z]:[\\/]/.test(remote)) remote = remote.replace(/\\/g, '/');
    if (!remote.startsWith('/') && !/^[A-Za-z]:\//.test(remote)) throw new ToolError('remoteDir 要是服务器上的绝对文件夹路径。');
    remote = path.posix.normalize(remote);
    const planArgs = { hostId: h.id, local: local.real, remote, direction: args.direction, hash: args.hash === true,
      del: args.deleteExtra === true, fileDeletes: true, strict: true };
    const initial = await this.engine.sync.plan(planArgs);
    try {
      this._requireSession(ctx);
      this._allowed(ctx.tool);
      this._hostOk(tg, h);
      if (route !== routeStamp(this.engine.config.hosts, [h.id])) throw new ToolError('SSH 主机已变化，请重新预览。');
      const full = this.engine.sync.plans.get(initial.id);
      const plans = ctx.session.syncPlans || (ctx.session.syncPlans = new Map());
      while (plans.size >= MAX_PREVIEWS) {
        const oldest = plans.keys().next().value;
        plans.delete(oldest);
        this.engine.sync.plans.delete(oldest);
      }
      plans.set(initial.id, { tg, h, route, local, planArgs, stamp: previewStamp(full), busy: false });
    } catch (err) {
      this.engine.sync.plans.delete(initial.id);
      throw err;
    }
    return {
      planId: initial.id, host: h.name, localDir: initial.local, remoteDir: initial.remote, direction: initial.direction,
      changes: initial.items.map(({ marks: _marks, ...item }) => item), count: initial.count, more: initial.more, directories: initial.dirs,
      deletions: initial.deletes.slice(0, 5000).map(({ rel }) => rel), deleteCount: initial.deletes.length,
      bytes: initial.bytes, ignored: initial.ignored,
    };
  },

  async _applySync(args, ctx) {
    if (Object.keys(args).some((key) => !['planId', 'deleteExtra', 'waitSeconds'].includes(key))) {
      throw new ToolError('执行同步时请仅传入 planId、deleteExtra 和 waitSeconds。');
    }
    const plans = ctx.session.syncPlans;
    const rec = plans?.get(args.planId);
    const original = this.engine.sync.plans.get(args.planId);
    if (!rec || !original) throw new ToolError('找不到本会话的同步预览，或预览已过期。请重新预览。');
    if (rec.busy) throw new ToolError('此同步预览正在等待确认或执行。');
    if (rec.planArgs.del !== (args.deleteExtra === true)) throw new ToolError('删除服务器多余文件须在预览和执行时都显式指定 deleteExtra=true。');
    const { tg, h, route, local, planArgs } = rec;
    const check = () => {
      this._requireSession(ctx);
      this._allowed(ctx.tool);
      this._hostOk(tg, h);
      if (route !== routeStamp(this.engine.config.hosts, [h.id]) || local.identity !== localSyncDir(local.real).identity) {
        throw new ToolError('同步的主机或文件夹已变化，请重新预览。');
      }
    };

    rec.busy = true;
    let fresh;
    try {
      check();
      const host = h.name + ' (' + (h.username ? h.username + '@' : '') + h.host + ':' + (h.port || 22) + ')';
      const deletion = original.deletes.slice(0, 12).map(({ rel }) => rel).join('、');
      const more = original.deletes.length > 12 ? ' 等 ' + original.deletes.length + ' 项' : '';
      await this._confirm(ctx, 'files', '执行文件夹同步', [
        ['方向', planArgs.direction === 'push' ? '本机 → 服务器' : '服务器 → 本机'],
        ['本机文件夹', original.local], ['服务器文件夹', host + ' ' + original.remote],
        ['新增或更新', String(original.items.length)],
        ['删除服务器文件', planArgs.del ? (deletion + more || '0 项') : '关闭'],
      ], { force: true, danger: planArgs.del, note: planArgs.del ? '仅删除预览中的多余普通文件。' : undefined });
      check();
      fresh = await this.engine.sync.plan(planArgs);
      check();
      if (rec.stamp !== previewStamp(this.engine.sync.plans.get(fresh.id))) {
        plans.delete(args.planId);
        this.engine.sync.plans.delete(args.planId);
        throw new ToolError('同步内容在确认期间已变化，请重新预览。');
      }
      plans.delete(args.planId);
      this.engine.sync.plans.delete(args.planId);
      const { id } = this.engine.sync.run(fresh.id, { source: 'mcp', agent: ctx.session.client, fileDeletes: true, strict: true, check });
      const transfer = { tg, hosts: [h], route, relay: '', kind: 'sync', extra: { host: h.name,
        from: original.direction === 'push' ? original.local : original.remote,
        to: original.direction === 'push' ? original.remote : original.local } };
      this._rememberTransfer(id, transfer, ctx);
      return this._xferDone(id, 'sync', args.waitSeconds, transfer.extra, transfer);
    } finally {
      if (fresh) this.engine.sync.plans.delete(fresh.id);
      rec.busy = false;
    }
  },
};
