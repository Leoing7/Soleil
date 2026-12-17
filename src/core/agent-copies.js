'use strict';

const path = require('node:path');
const { routeStamp } = require('./mcp-file-route');
const { transferIntegrity } = require('./mcp-transfer-integrity');

class AgentCopies {
  constructor(engine) {
    this.engine = engine;
    this.owners = new WeakMap();
  }

  start({ hostId, toHostId, file, toDir, pack, owner, agent, expectedRoute }) {
    if (typeof owner !== 'string' || !/^[a-f0-9]{32}$/.test(owner)) throw new Error('缺少传输所有权凭据');
    const hosts = [hostId, toHostId];
    const route = routeStamp(this.engine.config.hosts, hosts);
    if (route !== expectedRoute) throw new Error('传输的 SSH 路由已变化');
    const check = () => {
      if (route !== routeStamp(this.engine.config.hosts, hosts)) throw new Error('传输的 SSH 路由已变化');
    };
    const destination = toDir.replace(/\/?$/, '/') + path.posix.basename(file);
    const integrity = transferIntegrity(this.engine, { source: { path: file, hostId },
      destination: { path: destination, hostId: toHostId }, route, check });
    const { id } = this.engine.files.copy(hostId, [file], toHostId, toDir, { pack: pack === true, source: 'mcp', agent, integrity });
    this.owners.set(this.engine.files.job(id), { owner, hosts, route });
    return { id };
  }

  archive({ hostId, paths, remoteDir, localDir, direction, expectedRoute, verify, agent }) {
    if (!['upload', 'download'].includes(direction) || !Array.isArray(paths) || paths.length !== 1 ||
        typeof paths[0] !== 'string' || (direction === 'upload' ? typeof remoteDir !== 'string' : typeof localDir !== 'string')) {
      throw new Error('归档中转文件参数无效');
    }
    const check = () => {
      if (expectedRoute !== routeStamp(this.engine.config.hosts, [hostId])) throw new Error('传输的 SSH 路由已变化');
    };
    check();
    const file = paths[0];
    const upload = direction === 'upload';
    const source = upload ? { path: file } : { path: file, hostId };
    const destination = upload ? { path: remoteDir.replace(/\/?$/, '/') + path.basename(file), hostId } :
      { path: path.join(localDir, path.posix.basename(file)) };
    const integrity = transferIntegrity(this.engine, { source, destination, route: expectedRoute, check });
    const opts = { relay: true, pack: true, verify: verify === true, integrity, source: 'mcp', agent };
    return upload ? this.engine.files.upload(hostId, paths, remoteDir, opts) : this.engine.files.download(hostId, paths, localDir, opts);
  }

  owned({ id, owner }) {
    const job = this.engine.files.job(id);
    const rec = job && this.owners.get(job);
    if (!rec || !owner || rec.owner !== owner) throw new Error('找不到此会话的远程传输任务');
    if (rec.route !== routeStamp(this.engine.config.hosts, rec.hosts)) throw new Error('传输的 SSH 路由已变化');
    return { job, rec };
  }

  status(params) {
    const { job } = this.owned(params);
    const { id, status, files, filesDone, total, done, error, skipped, resumable, pack } = job;
    return { id, status, files, filesDone, total, done, error, skipped, resumable, pack };
  }

  async resume(params) {
    const { job, rec } = this.owned(params);
    if (job.status !== 'error' || !job.resumable || job.pack) throw new Error('该服务器间传输无法从断点继续');
    if (job._integrity) await job._integrity(job);
    this.owned(params);
    const { id } = this.engine.files.resume(job.id);
    this.owners.set(this.engine.files.job(id), rec);
    return { id };
  }
}

module.exports = { AgentCopies };
