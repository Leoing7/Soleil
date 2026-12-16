'use strict';
const fs = require('node:fs');
const net = require('node:net');
const { timingSafeEqual } = require('node:crypto');
const coreLog = require('./src/core/log');
// Android Logcat is shared with platform diagnostics. Keep SSH output and exception messages in the UI.
Object.assign(coreLog, { info() {}, warn() {}, error() {} });
const { Engine } = require('./src/core/engine');
const { ConfigStore } = require('./src/shared/configstore');
const { Peer } = require('./src/shared/rpc');
const { bounded, createConfig } = require('./companion-config.cjs');
const { createOperations } = require('./companion-operations.cjs');
const { createDevices } = require('./mobile-devices.cjs');
const { sshConfigHandlers } = require('./mobile-ssh-config.cjs');
const { createNotebook } = require('./mobile-notebook.cjs');
const { createMonitor } = require('./companion-monitor.cjs');
const { MobileTerminals } = require('./term-sessions.cjs');
const { recoveryConnections } = require('./network-connections.cjs');

const dataDir = process.env.SSHDECK_DATA;
const socketPath = process.argv[2];
const native = process._linkedBinding('sshdeck_android');
const token = Buffer.from(native.takeToken(), 'utf8');
const codec = {
  name: 'Android Keystore',
  seal(value) {
    const bytes = Buffer.from(value, 'utf8');
    try { return 'ka1:' + native.seal(bytes).toString('base64'); }
    finally { bytes.fill(0); }
  },
  open(value) {
    if (!value.startsWith('ka1:')) throw new Error('Unsupported secret envelope');
    const bytes = native.open(Buffer.from(value.slice(4), 'base64'));
    try { return bytes.toString('utf8'); }
    finally { bytes.fill(0); }
  },
};

function modulePresent(name) {
  try { require.resolve(name); return true; }
  catch (error) { if (error.code === 'MODULE_NOT_FOUND') return false; throw error; }
}

const store = new ConfigStore(dataDir, codec, { storePrivateKeys: true });
store.data.settings.activity.enabled = false;
const runtime = {
  node: process.versions.node,
  persistent: true,
  ssh2Native: require('./node_modules/ssh2/lib/protocol/crypto').bindingAvailable,
  cpuFeatures: modulePresent('cpu-features'),
  autoTunnels: store.data.tunnels.filter((tunnel) => tunnel.autoStart === true).length,
};
if (token.length !== 64 || runtime.ssh2Native !== false || runtime.cpuFeatures) {
  throw new Error('Unexpected Android core configuration');
}

const engine = new Engine({ store, build: 'android', version: '1.0.2', onExit: () => server.close() });
// The Activity or a sticky Service must obtain foreground status before starting automatic forwards.
engine.startPersistent({ startTunnels: false });
let client;
let visible = false;
let online;
const send = (event, data) => client?.sendEvent(event, data);
const publish = () => send('deck.state', status());
const terminals = new MobileTerminals(engine, dataDir, send, publish);
const notebook = createNotebook(dataDir, codec, store, terminals);
const devices = createDevices(engine, store);
const config = createConfig(engine, store, notebook.book, devices);
const operations = createOperations(engine, () => visible, send);
const monitor = createMonitor(engine, (event, data) => { if (visible) send(event, data); });

function status() {
  const tunnels = [...engine.tunnels.values()].map(operations.tunnelStatus);
  return {
    terms: terminals.view(), tunnels, monitoring: monitor.active,
    conns: engine.pool.list(), sessions: terminals.count(),
    forwards: devices.count() + tunnels.filter(({ wanted }) => wanted).length,
    autoTunnels: store.data.tunnels.filter((tunnel) => tunnel.autoStart === true).length,
  };
}

function cancelPrompts() {
  for (const id of engine.prompts.keys()) engine.answer({ id, answer: null });
}

function suspendPage() {
  terminals.visible = false;
  terminals.releaseOutput();
  monitor.stop();
  operations.stopLogs();
  config.discardImport();
  cancelPrompts();
}

async function disconnect() {
  cancelPrompts();
  monitor.stop();
  operations.stopLogs();
  devices.closeAll();
  terminals.suspend();
  await engine.handle('tunnel.stopAll', {});
  engine.terms.closeAll();
  engine.pool.closeAll();
  return true;
}

function restore() {
  for (const tunnel of engine.tunnels.values()) {
    if (tunnel.def.autoStart === true && !tunnel.want) {
      void tunnel.start({ interactive: false }).finally(() => { engine._saveRunning(); publish(); });
    }
  }
  return status();
}

function networkChanged(next) {
  if (next) {
    const connections = recoveryConnections(engine);
    terminals.networkChanged(true);
    // A handover can leave the previous TCP stream usable. Probe it before deciding to drop it.
    if (online !== undefined) engine.onWake(connections);
  } else if (online !== false) {
    const connections = recoveryConnections(engine);
    terminals.networkChanged(false);
    cancelPrompts();
    for (const connection of connections) connection.end();
  }
  online = next;
  return true;
}

const groupStarts = new Map();
async function tunnelGroup(group, start) {
  if (typeof group !== 'string' || !group.trim()) throw new Error('请选择隧道分组');
  const ids = store.data.tunnels.filter((def) => def.group === group).map(({ id }) => id);
  if (!ids.length) throw new Error('隧道分组不存在');
  if (!start) {
    groupStarts.delete(group);
    const results = await Promise.allSettled(ids.map((id) => engine.handle('tunnel.stop', { id, expectedGroup: group })));
    return { total: ids.length, failed: results.filter(({ status }) => status === 'rejected').length };
  }
  const run = {};
  groupStarts.set(group, run);
  let failed = 0;
  for (let i = 0; i < ids.length; i += 4) {
    if (!visible || groupStarts.get(group) !== run) { failed += ids.length - i; break; }
    const batch = ids.slice(i, i + 4).map((id) =>
      engine.handle('tunnel.start', { id, expectedGroup: group }));
    const results = await Promise.allSettled(batch);
    failed += results.filter((result) => result.status === 'rejected' || result.value?.status !== 'running').length;
  }
  if (groupStarts.get(group) === run) groupStarts.delete(group);
  return { total: ids.length, failed };
}

const handlers = {
  ...operations.handlers,
  ...devices.handlers,
  ...sshConfigHandlers(config),
  'ui.lite': (p) => config.saveLite(p),
  ...notebook.handlers,
  ...monitor.handlers,
  'app.capabilities': () => ({ platform: 'android', bgTunnels: true, remoteCore: false, qrPair: true, notebook: true, haptic: true }),
  'deck.config': () => config.view(),
  'deck.status': status,
  'deck.visible': ({ visible: next }) => {
    visible = next === true;
    terminals.visible = visible;
    if (!visible) suspendPage();
    return { status: status(), sample: monitor.sample };
  },
  'deck.restore': restore,
  'deck.networkChanged': ({ online }) => networkChanged(online === true),
  'deck.disconnect': () => disconnect(),
  'config.preview': (p) => config.prepareImport(p.text),
  'config.import': (p) => config.import(p),
  'config.pairPreview': (p) => config.pairPreview(p),
  'config.pairCommit': (p) => config.pairCommit(p),
  'config.pairCancel': (p) => config.pairCancel(p),
  'host.save': async (p) => {
    const result = await config.saveHost(p);
    if (p.id) devices.closeRoute(p.id);
    return result;
  },
  'host.diagnose': (p) => engine.handle('host.diagnose', { id: p.id }),
  'tunnel.save': (p) => config.saveTunnel(p),
  'tunnel.start': ({ id }) => engine.handle('tunnel.start', { id }),
  'tunnel.stop': ({ id }) => engine.handle('tunnel.stop', { id }),
  'tunnel.groupStart': ({ group }) => tunnelGroup(group, true),
  'tunnel.groupStop': ({ group }) => tunnelGroup(group, false),
  'tunnel.remove': ({ id }) => engine.handle('cfg.deleteTunnel', [id]),
  'term.open': (p) => terminals.open(p),
  'term.reconnect': ({ sid }) => terminals.reconnect(sid),
  'term.attach': ({ sid }) => terminals.attach(sid),
  'term.detach': () => { terminals.releaseOutput(); return true; },
  'term.ack': ({ seq }) => { if (visible) terminals.output.acknowledge(seq); return true; },
  'term.write': ({ sid, data }) => terminals.write(sid, bounded(data, 64 * 1024)),
  'term.resize': ({ sid, cols, rows }) => terminals.resize(sid, cols, rows),
  'term.close': ({ sid }) => terminals.close(sid),
  'prompt.answer': ({ id, answer }) => engine.answer({ id, answer }),
};

function notify(_peer, event, data) {
  if (event === 'state') publish();
  else if (event === 'rdp.bridge') { publish(); if (visible) send('devices.changed', {}); }
  else if (event === 'mon.sample') monitor.sampleChanged(data);
  else if (event === 'prompt') {
    if (visible) send(event, data);
    else engine.answer({ id: data.id, answer: null });
  } else if (event === 'term.data') terminals.offer(data);
  else if (event === 'term.exit') terminals.lost(data.sid);
  else if (event === 'tail.data' || event === 'tail.end') {
    // A short-lived stream can emit before its open reply has registered its ID.
    setImmediate(() => operations.sendLog(event, data, send));
  }
  else if (event === 'prompt.cancel' && visible) send(event, data);
}

const stateChanges = new Set(['devices.open', 'devices.close', 'devices.delete', 'devices.save', 'sshConfig.import',
  'deck.restore', 'deck.disconnect', 'config.import', 'config.pairCommit', 'tunnel.save', 'tunnel.start', 'tunnel.stop', 'tunnel.remove',
  'tunnel.groupStart', 'tunnel.groupStop', 'term.open', 'term.reconnect', 'term.close', 'mon.watch', 'mon.unwatch', 'mon.patrol', 'mon.stopPatrol']);
const backgroundMethods = new Set(['devices.close', 'deck.restore', 'deck.disconnect', 'deck.networkChanged', 'deck.visible', 'deck.status', 'deck.config']);

const server = net.createServer((socket) => {
  const peer = new Peer(socket);
  const timer = setTimeout(() => socket.destroy(), 3000);
  peer.on('request', async ({ id, method, params }) => {
    if (client !== peer) {
      const received = Buffer.from(bounded(params?.token, 65), 'utf8');
      if (client || method !== 'hello' || received.length !== token.length || !timingSafeEqual(received, token)) {
        peer.replyError(id, new Error('Unauthorized'));
        socket.end();
        return;
      }
      clearTimeout(timer);
      client = peer;
      peer.sendEvent = peer.notify.bind(peer);
      peer.notify = (event, data) => notify(peer, event, data);
      engine.addClient(peer);
      peer.reply(id, runtime);
      return;
    }
    try {
      if (!Object.hasOwn(handlers, method)) throw new Error('操作不可用');
      if (!visible && !backgroundMethods.has(method)) throw new Error('请返回应用后重试');
      peer.reply(id, await handlers[method](params || {}, peer));
    } catch (error) {
      peer.replyError(id, error);
    } finally {
      if (stateChanges.has(method)) publish();
    }
  });
  peer.on('close', () => {
    clearTimeout(timer);
    if (client !== peer) return;
    client = null;
    visible = false;
    suspendPage();
    engine.removeClient(peer);
    void disconnect();
  });
});

try { fs.unlinkSync(socketPath); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
server.listen(socketPath, () => fs.chmodSync(socketPath, 0o600));
