'use strict';

const { ToolError } = require('./mcp-policy');

const oldCore = (tg, action) => new ToolError('「' + tg.name + '」上的 Soleil 版本较旧，请先更新后再' + action + '。');

async function requireFeature(tg, method, action) {
  if (tg.id !== 'local' && !(await tg.features()).includes(method)) throw oldCore(tg, action);
}

async function observe(tg, method, params, action) {
  try { return await tg.call(method, params); }
  catch (err) {
    if (/未知方法|method not found/i.test(err.message)) throw oldCore(tg, action);
    throw err;
  }
}

function processView({ pid, user, cpu, mem, rss, cmd }) {
  // The sampler's POSIX "cmd" includes argv. Keep only the executable basename.
  const base = String(cmd || '').trim().split(/\s+/)[0].split(/[\\/]/).pop();
  const name = /^[\w.+-]{1,80}$/.test(base) ? base : undefined;
  return { pid, user, cpu, mem, rss, name };
}

function statsView(s) {
  const { t, kind, cpu, mem, disks, gpus, procs } = s;
  return {
    t, kind,
    cpu: cpu ? { total: cpu.total, cores: cpu.cores } : undefined,
    mem: mem ? { total: mem.total, used: mem.used, avail: mem.avail, swapTotal: mem.swapTotal, swapUsed: mem.swapUsed } : undefined,
    disks: (disks || []).map(({ mount, dev, type, size, used, avail }) => ({ mount, dev, type, size, used, avail })),
    gpus: (gpus || []).map(({ index, name, util, memUsed, memTotal, temp, power, powerLimit, procs }) =>
      ({ index, name, util, memUsed, memTotal, temp, power, powerLimit, procs: (procs || []).map(processView) })),
    procs: { cpu: (procs?.cpu || []).map(processView), mem: (procs?.mem || []).map(processView) },
  };
}

module.exports = { requireFeature, observe, statsView };
