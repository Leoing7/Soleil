'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { Engine } = require('../src/core/engine');
const { ConfigStore } = require('../src/shared/configstore');
const { mkTmp } = require('./tmp');

test('Android opens no stored tunnels while booting without the foreground service', () => {
  const directory = mkTmp('android-persistent');
  const store = new ConfigStore(directory);
  const host = store.upsertHost({ host: '127.0.0.1', port: 65535, username: 'fixture', auth: 'password' });
  function save(bindPort, autoStart) {
    return store.upsertTunnel({ type: 'local', hostId: host.id, bindPort, destHost: '127.0.0.1',
      destPort: 65534, autoStart });
  }
  const auto = save(65533, true);
  const formerlyRunning = save(65532, false);
  const running = path.join(directory, 'running.json');
  fs.writeFileSync(running, JSON.stringify([formerlyRunning.id]));

  const engine = new Engine({ store });
  try {
    engine.startPersistent({ startTunnels: false });
    assert.equal(engine.configured, true);
    assert.equal(engine.tunnels.size, 2);
    assert.equal(engine.tunnels.get(auto.id).want, false);
    assert.equal(engine.tunnels.get(formerlyRunning.id).want, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(running, 'utf8')), []);
  } finally {
    engine.shutdown();
  }
});
