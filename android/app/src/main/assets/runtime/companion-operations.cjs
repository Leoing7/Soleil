'use strict';
const path = require('node:path');
const { stat } = require('node:fs/promises');
const { bounded } = require('./companion-config.cjs');

const actions = new Set(['start', 'stop', 'restart']);
const filePath = (value) => {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0')) throw new Error('文件路径无效');
  return value;
};
const part = (value) => {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || /[/\\\0]/.test(value) ||
      value.length > 240) throw new Error('文件名无效');
  return value;
};
const knownHost = (engine, id) => {
  if (!engine.host(id)) throw new Error('主机不存在');
  return id;
};
const approved = (p) => {
  if (p.confirmed !== true) throw new Error('请先确认操作');
};
const action = (p) => {
  approved(p);
  if (!actions.has(p.action)) throw new Error('操作无效');
  return p.action;
};
const scope = (value) => value === 'user' ? 'user' : 'system';

function localFile(transfer, name) {
  if (typeof transfer !== 'string' || !/^[0-9a-f-]{36}$/.test(transfer)) throw new Error('传输已失效');
  return path.join(process.env.TMPDIR, 'deck-transfers', transfer, part(name));
}

function createOperations(engine, visible, send = () => {}) {
  let logsGeneration = 0;
  const tails = new Set();
  const stopLogs = () => {
    logsGeneration++;
    for (const id of tails) engine.tails.close(id);
    tails.clear();
  };
  async function openLog(p, peer) {
    const id = knownHost(engine, p.hostId);
    const generation = logsGeneration;
    if (p.sudo === true) approved(p);
    const result = p.kind === 'service'
      ? await engine.handle('journal.open', { hostId: id, unit: p.name, scope: scope(p.scope), sudo: p.sudo === true,
        confirmed: p.confirmed, lines: 120 }, peer)
      : await engine.handle('tail.open', { hostId: id, container: bounded(p.name, 128), sudo: p.sudo === true, lines: 120 }, peer);
    if (!visible() || generation !== logsGeneration) {
      engine.tails.close(result.id);
      throw new Error('日志已关闭');
    }
    tails.add(result.id);
    return result;
  }

  function transfer(p, upload) {
    const hostId = knownHost(engine, p.hostId);
    const local = localFile(p.transfer, p.name);
    const remote = upload ? filePath(p.dir).replace(/\/+$/, '') + '/' + part(p.name) : filePath(p.path);
    const id = typeof p.progressId === 'string' && /^[0-9a-f-]{36}$/.test(p.progressId) ? p.progressId : '';
    return engine.files._with(hostId, async (backend) => {
      const source = upload ? await stat(local) : await backend.stat(remote);
      if (source.type === 'd') throw new Error('请选择文件');
      const total = source.size;
      let done = 0;
      let previous = -Infinity;
      function progress(bytes, force = false) {
        done = bytes;
        const now = performance.now();
        if (id && visible() && (force || now - previous >= 200)) {
          previous = now;
          send('transfer.progress', { id, done, total });
        }
      }
      progress(0, true);
      if (upload) await backend.put(local, remote, progress);
      else await backend.get(remote, local, progress);
      progress(done, true);
      return { size: done, mtime: source.mtime };
    });
  }
  function traffic(tunnel) {
    engine.traffic.observe(tunnel.id, tunnel.stats);
    return engine.traffic.display(tunnel.id);
  }

  // Only the open drawer needs the full series and individual endpoints. Engine events
  // and the foreground service get compact totals even for large tunnel collections.
  function tunnelStatus(tunnel) {
    const running = tunnel.status === 'running';
    const rate = running ? tunnel.live.snapshot().rate : { up: 0, down: 0 };
    return { ...tunnel.snapshot(), wanted: tunnel.want, traffic: traffic(tunnel), rate,
      active: running ? tunnel.stats.active : 0 };
  }

  async function liveTraffic({ id }) {
    const live = await engine.handle('traffic.live', { id });
    // The core keeps the last samples for display after stopping, and its peak
    // describes the busiest combined second. Show independent 150 s maxima.
    const peak = { up: 0, down: 0 };
    for (const sample of live.series) {
      peak.up = Math.max(peak.up, sample.up);
      peak.down = Math.max(peak.down, sample.down);
    }
    const tunnel = engine.tunnels.get(id);
    if (!tunnel) throw new Error('隧道不存在');
    const stopped = live.status === 'running' ? {} : { rate: { up: 0, down: 0 }, active: 0, conns: [] };
    return { ...live, peak, ...stopped, traffic: traffic(tunnel) };
  }

  const changing = new Set();
  async function changeDisk(p, action) {
    const hostId = knownHost(engine, p.hostId);
    if (action !== 'mount') approved(p);
    if (changing.has(hostId)) throw new Error('请等待当前磁盘操作完成');
    changing.add(hostId);
    try {
      // Never let a WebView submit an arbitrary device, including the system drive.
      const target = p.target;
      const disks = await engine.handle('disks.list', { hostId });
      const allowed = disks.some((disk) => disk.kind !== 'system' && (action === 'mount'
        ? disk.canMount && disk.device === target
        : disk.release?.action === action && disk.release.target === target));
      if (!allowed || !visible()) throw new Error('磁盘状态已变化，请刷新后重试');
      return await engine.handle('disks.action', { hostId, action, target });
    } finally { changing.delete(hostId); }
  }

  return {
    tunnelStatus,
    stopLogs,
    sendLog(event, data, send) {
      if (!tails.has(data.id)) return;
      if (visible()) send(event, data);
      if (event === 'tail.end') tails.delete(data.id);
    },
    handlers: {
      'traffic.live': liveTraffic,
      'disks.list': (p) => engine.handle('disks.list', { hostId: knownHost(engine, p.hostId) }),
      'disks.mount': (p) => changeDisk(p, 'mount'),
      'disks.unmount': (p) => changeDisk(p, 'unmount'),
      'disks.eject': (p) => changeDisk(p, 'eject'),
      'files.list': (p) => engine.handle('sftp.list', { hostId: knownHost(engine, p.hostId), path: p.path ? filePath(p.path) : undefined }),
      'files.text': (p) => engine.handle('sftp.readText', { hostId: knownHost(engine, p.hostId), path: filePath(p.path), max: 256 * 1024 }),
      'files.image': (p) => engine.handle('sftp.readBytes', { hostId: knownHost(engine, p.hostId), path: filePath(p.path), max: 4 * 1024 * 1024 }),
      'files.rename': (p) => {
        approved(p);
        return engine.handle('sftp.rename', { hostId: knownHost(engine, p.hostId), from: filePath(p.from), to: filePath(p.to) });
      },
      'files.remove': (p) => {
        approved(p);
        return engine.handle('sftp.remove', { hostId: knownHost(engine, p.hostId), paths: [filePath(p.path)] });
      },
      'transfer.download': (p) => transfer(p, false),
      'transfer.upload': (p) => transfer(p, true),
      'jobs.list': (p) => engine.handle('jobs.list', { hostId: knownHost(engine, p.hostId) }),
      'jobs.log': (p) => engine.handle('jobs.log', { hostId: knownHost(engine, p.hostId), id: p.id, bytes: 128 * 1024 }),
      'jobs.stop': (p) => {
        approved(p);
        return engine.handle('jobs.stop', { hostId: knownHost(engine, p.hostId), id: p.id });
      },
      'containers.list': (p) => engine.handle('docker.list', { hostId: knownHost(engine, p.hostId), sudo: p.sudo === true }),
      'containers.action': (p) => engine.handle('docker.action', {
        hostId: knownHost(engine, p.hostId), ids: [p.name], action: action(p), sudo: p.sudo === true,
      }),
      'services.list': (p) => engine.handle('services.list', { hostId: knownHost(engine, p.hostId), scope: scope(p.scope) }),
      'services.action': (p) => engine.handle('services.action', {
        hostId: knownHost(engine, p.hostId), name: p.name, scope: scope(p.scope), action: action(p), confirmed: true,
      }),
      'logs.open': openLog,
      'logs.close': ({ id }) => {
        if (tails.delete(id)) engine.tails.close(id);
        return true;
      },
    },
  };
}

module.exports = { createOperations };
