'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { localPathInfo, remotePathInfo, localPrefix, remotePrefix } = require('./file-integrity');

function invalid(file) { return new Error('传输路径包含链接或特殊文件：' + file); }

function locator(backends, point) {
  if (!point.hostId) return { stat: localPathInfo, prefix: localPrefix, remote: null };
  const remote = backends.find((item) => item.hostId === point.hostId);
  if (!remote) throw new Error('无法核验传输服务器');
  const { backend, conn } = remote;
  return { remote, stat: (file) => remotePathInfo(backend, conn, file),
    prefix: (file, length) => remotePrefix(backend, conn, file, length) };
}

async function checkTree(channel, file, required) {
  const root = await channel.stat(file);
  if (!root && required) throw new Error('找不到传输来源：' + file);
  if (!root || root.type === 'f') return;
  if (root.type !== 'd') throw invalid(file);
  if (channel.remote) {
    const entries = await channel.remote.backend.walk(file);
    for (const { rel } of entries) {
      if (!rel || rel.split('/').some((part) => part === '.' || part === '..' || !part)) throw invalid(rel);
      const item = file.replace(/\/?$/, '/') + rel;
      const info = await channel.stat(item);
      if (!info || !['f', 'd'].includes(info.type)) throw invalid(item);
    }
  } else {
    for (const name of fs.readdirSync(file)) await checkTree(channel, path.join(file, name), true);
  }
}

function connectionRoute(connections) {
  return JSON.stringify(connections.map((conn) => {
    const chain = [];
    for (let hop = conn; hop; hop = hop.jump) {
      const h = hop.host;
      chain.push([h.id, h.host, h.port || 22, h.username ?? null, h.auth ?? null, h.keyPath ?? null]);
    }
    return chain;
  }));
}

function entryPaths(job, item) {
  if (job.kind === 'upload') return [item.local, item.remote];
  if (job.kind === 'download') return [item.remote, item.local];
  return [item.src, item.dst];
}

async function checkPrefix(source, destination, job, item) {
  if (item.dir) return;
  const length = item.done ? item.size : item.off;
  if (!length) return;
  const [from, to] = entryPaths(job, item);
  const [a, b] = await Promise.all([source.stat(from), destination.stat(to)]);
  const [min, max] = [length, item.size];
  if (!Number.isSafeInteger(length) || length < 0 || a?.type !== 'f' || a.size !== max || b?.type !== 'f' ||
      b.size < min || b.size > max || (item.done && b.size !== max) ||
      (await source.prefix(from, length) !== await destination.prefix(to, length))) {
    throw new Error('断点前的数据或文件大小已变化，请重新开始传输：' + to);
  }
}

// Used by each real transfer step and again when manually checking a failed job before prompting.
function transferIntegrity(engine, { source, destination, route, check }) {
  const ids = [...new Set([source.hostId, destination.hostId].filter(Boolean))];
  const channels = (backends) => {
    if (connectionRoute(backends.map(({ conn }) => conn)) !== route) throw new Error('传输的实际 SSH 路由已变化');
    return [locator(backends, source), locator(backends, destination)];
  };
  const guard = async (job, acquired) => {
    const use = async (backends) => {
      const [reader, writer] = channels(backends);
      await checkTree(reader, source.path, true);
      await checkTree(writer, destination.path, false);
      for (const item of job._plan?.items || []) await checkPrefix(reader, writer, job, item);
      check();
    };
    check();
    if (acquired) return use(acquired);
    const acquire = (backends, index) => {
      if (index >= ids.length) return use(backends);
      const hostId = ids[index];
      return engine.files._with(hostId, (backend, conn) => acquire([...backends, { backend, conn, hostId }], index + 1));
    };
    return acquire([], 0);
  };
  guard.check = check;
  guard.item = async (job, item, backends) => {
    check();
    const [reader, writer] = channels(backends);
    if (item.dir) {
      const dest = await writer.stat(item.dir);
      if (dest && dest.type !== 'd') throw invalid(item.dir);
    } else {
      const [from, to] = entryPaths(job, item);
      const [src, dest] = await Promise.all([reader.stat(from), writer.stat(to)]);
      if (!src || src.type !== 'f' || src.size !== item.size) throw new Error('传输来源已变化：' + from);
      if (dest && dest.type !== 'f') throw invalid(to);
      await checkPrefix(reader, writer, job, item);
    }
    check();
  };
  return guard;
}

module.exports = { transferIntegrity };
