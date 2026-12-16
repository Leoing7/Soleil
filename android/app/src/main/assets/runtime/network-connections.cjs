'use strict';

function recoveryConnections(engine) {
  const connections = new Set(engine.pool.conns.values());
  for (const { conn } of engine.terms.sessions.values()) {
    if (conn) connections.add(conn);
  }
  for (const { conn } of engine.tunnels.values()) {
    if (conn) connections.add(conn);
  }
  // A host edit retires a connection from the pool index even while a terminal or
  // tunnel still uses it. The same can happen to a retained jump connection.
  for (const conn of connections) if (conn.jump) connections.add(conn.jump);
  return connections;
}

module.exports = { recoveryConnections };
