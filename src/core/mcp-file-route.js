'use strict';

const { ToolError } = require('./mcp-policy');

function routeStamp(hosts, hostIds) {
  const byId = new Map(hosts.map((host) => [host.id, host]));
  return JSON.stringify(hostIds.map((id) => {
    const chain = [];
    const seen = new Set();
    for (; id; id = byId.get(id).jumpHostId) {
      const host = byId.get(id);
      if (!host || seen.has(id)) throw new ToolError('SSH 主机或跳板设置已变化，请重新选择文件传输目标。');
      seen.add(id);
      chain.push([id, host.host, host.port || 22, host.username, host.auth, host.keyPath]);
    }
    return chain;
  }));
}

module.exports = { routeStamp };
