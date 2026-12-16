'use strict';

const MAX_PATROL_HOSTS = 6;

function monitorView({ hostId, status, error, s }, detail) {
  const summary = s ? { cpu: s.cpu, mem: s.mem, gpus: s.gpus?.map(({ index, name, util, memUsed, memTotal }) =>
    ({ index, name, util, memUsed, memTotal })) } : null;
  if (summary && detail) {
    const processes = new Map();
    for (const row of [...(s.procs?.cpu || []), ...(s.procs?.mem || [])]) {
      if (!processes.has(row.pid)) processes.set(row.pid, {
        pid: row.pid, user: row.user, cpu: row.cpu, mem: row.mem, name: row.cmd?.trim().split(/\s/, 1)[0] || '',
      });
    }
    Object.assign(summary, { disks: s.disks, load: s.load, processes: [...processes.values()].slice(0, 100) });
  }
  return { hostId, status, error, s: summary };
}

function createMonitor(engine, send) {
  let detail;
  const patrol = new Map();
  const stopDetail = () => {
    if (detail) engine.monitor.unwatch(detail.id);
    detail = undefined;
    return true;
  };
  const stopPatrol = () => {
    for (const { id } of patrol.values()) engine.monitor.unwatch(id);
    patrol.clear();
    return true;
  };
  function watch(hostId, interval, peer, full) {
    const { id, status, error, s } = engine.monitor.watch(hostId, interval, peer);
    return { id, sample: monitorView({ hostId, status, error, s }, full) };
  }
  return {
    get active() { return !!detail || patrol.size > 0; },
    get sample() { return detail?.sample; },
    stop() { stopDetail(); stopPatrol(); },
    sampleChanged(data) {
      if (detail?.sample.hostId === data.hostId) {
        detail.sample = monitorView(data, true);
        send('mon.sample', detail.sample);
      }
      const row = patrol.get(data.hostId);
      if (row) {
        row.sample = monitorView(data, false);
        send('mon.patrolSample', row.sample);
      }
    },
    handlers: {
      'mon.watch': ({ hostId, refresh }, peer) => {
        if (refresh !== true && detail?.sample.hostId === hostId) return detail.sample;
        stopDetail();
        stopPatrol();
        detail = watch(hostId, 2, peer, true);
        return detail.sample;
      },
      'mon.unwatch': stopDetail,
      'mon.patrol': ({ hostIds }, peer) => {
        if (!Array.isArray(hostIds) || hostIds.length > MAX_PATROL_HOSTS ||
            hostIds.some((id) => typeof id !== 'string' || !engine.host(id))) throw new Error('巡检主机无效');
        const requested = new Set(hostIds);
        stopDetail();
        for (const [hostId, { id }] of patrol) {
          if (requested.has(hostId)) continue;
          engine.monitor.unwatch(id);
          patrol.delete(hostId);
        }
        for (const hostId of requested) if (!patrol.has(hostId)) patrol.set(hostId, watch(hostId, 4, peer, false));
        return [...patrol.values()].map(({ sample }) => sample);
      },
      'mon.stopPatrol': stopPatrol,
      'ports.list': async ({ hostId }) => (await engine.handle('ports.list', { hostId })).slice(0, 1000),
    },
  };
}

module.exports = { createMonitor };
