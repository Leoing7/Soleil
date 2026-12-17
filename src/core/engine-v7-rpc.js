// @ts-check
'use strict';
const keys = require('./keys');
const { previewPac } = require('./pac');
const { handleRdp } = require('./remoteapp');
const { listDisks, diskAction } = require('./disks');

async function handleV7Rpc(engine, method, params, peer = undefined) {
  switch (method) {
    case 'rdp.probe':
    case 'rdp.configure':
    case 'rdp.apps':
    case 'rdp.registerApp':
    case 'rdp.unregisterApp':
    case 'rdp.bridgeOpen':
    case 'rdp.bridgeClose':
    case 'rdp.bridgeList': return handleRdp(engine, method, params, peer);
    case 'disks.list': return listDisks(engine, params?.hostId);
    case 'disks.action': return diskAction(engine, params?.hostId, params?.action, params?.target);
    case 'pac.evaluate': return previewPac(params);
    case 'traffic.live': {
      const t = engine.tunnels.get(params?.id);
      if (!t) throw new Error('隧道不存在');
      return { status: t.status, since: t.since, error: t.error, remotePort: t.remotePort, stats: { ...t.stats }, ...t.live.snapshot() };
    }
    case 'mcp.trusts': return engine.mcp?.listTrusts() ?? [];
    case 'mcp.revokeTrust': return engine.mcp?.revokeTrust(params) ?? { count: 0, trusts: [] };
    case 'sftp.archive': return engine.files.archive(params);
    case 'sftp.symlink': return engine.files.symlink(params);
    case 'sftp.readlink': return engine.files.readlink(params);
    case 'keys.agentList': return keys.agentList();
    case 'keys.fixPerm': return keys.fixPerm(params);
    case 'keys.batchCopyId': return keys.batchCopyId(engine, params);
    case 'keys.rotate': return keys.rotate(engine, params, { peer, sessionEpoch: params.sessionEpoch, rotationId: params.rotationId });
    case 'xfer.waitResult': {
      const job = await engine.files.wait(params.id);
      return { status: job.status, ...(job.conflict ? { conflict: true } : {}) };
    }
    default: throw new Error(`未知方法 ${method}`);
  }
}

module.exports = { handleV7Rpc };
