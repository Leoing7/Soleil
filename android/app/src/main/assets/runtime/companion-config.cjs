'use strict';
const { randomUUID } = require('node:crypto');
const { utils } = require('ssh2');
const portable = require('./src/main/portable');
const { cleanTunnelOptions } = require('./src/shared/config-validators');
const { wantsExternal } = require('./src/core/gateway-ports');
const { fingerprint } = require('./src/core/knownhosts');
const { fetchPairConfig, PairError, SPLIT_IMPORT } = require('./lan-pair.cjs');

const TYPES = new Set(['local', 'remote', 'dynamic', 'rdynamic']);
const PROXY_MODES = new Set(['mixed', 'socks5', 'http']);
const ENVIRONMENTS = new Set(['prod', 'staging', 'dev']);
const HOST_PAIR_FIELDS = ['id', 'host', 'username', 'alias', 'name', 'group', 'notes', 'jumpHostId', 'tmuxName'];
const TUNNEL_PAIR_FIELDS = ['id', 'name', 'hostId', 'destHost', 'proxyUser', 'group'];
const NOTEBOOK_PAIR_FIELDS = ['id', 'kind', 'title', 'text', 'user', 'machine', 'hostId'];
const MAX_IMPORT_ENTRIES = 500;
const MAX_PAIR_DECLARATIONS = MAX_IMPORT_ENTRIES * 4; // Three per host and one per tunnel.
const MAX_KEY = 128 * 1024;
const MAX_CONFIG = 1024 * 1024;
const IMPORT_TTL_MS = 300_000;
const PAIR_EXPIRED = '配对已失效，请重新配对';
const PAIR_INVALID = '配对配置无效，请重新配对';
const bounded = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
const field = (value, max) => bounded(value, max).trim();
const validId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 96 && !/[^A-Za-z0-9_-]/.test(value);
const cleanEnv = (value) => ENVIRONMENTS.has(value) ? value : undefined;

function integerPort(input, min, defaultPort) {
  const port = Number(input === '' || input == null ? defaultPort : input);
  if (!Number.isInteger(port) || port < min || port > 65535) throw new Error('端口无效');
  return port;
}

function cleanHost(input, id, imported = false) {
  const host = field(input.host, 255);
  const username = field(input.username, 100);
  if (!host || /\s/.test(host) || (!username && !imported)) throw new Error('请填写主机地址和用户名');
  const auth = input.auth === 'key' || (imported && input.keyPath && input.auth !== 'password') ? 'key' : 'password';
  return {
    id, host, username, auth, name: field(input.name, 100) || field(input.alias, 100) || host,
    alias: field(input.alias, 255) || undefined,
    group: field(input.group, 100), notes: field(input.notes, 1000), env: cleanEnv(input.env),
    port: integerPort(input.port, 1, 22),
    jumpHostId: validId(input.jumpHostId) ? input.jumpHostId : undefined,
    keepalive: Number.isFinite(+input.keepalive) && input.keepalive !== '' ? Math.max(0, Math.min(600, +input.keepalive)) : undefined,
    compress: input.compress === true,
    tmux: input.tmux === true,
    tmuxName: field(input.tmuxName, 40),
  };
}

function cleanTunnel(input, id, imported = false) {
  const type = input.type;
  if (!TYPES.has(type) || !validId(input.hostId)) throw new Error('请选择隧道类型和主机');
  const remote = type === 'remote' || type === 'rdynamic';
  const forward = type === 'local' || type === 'remote';
  const destHost = field(input.destHost, 255);
  if (forward && (!destHost || /\s/.test(destHost))) throw new Error('请填写目标地址');
  return {
    id, type, name: field(input.name, 100) || '端口转发', hostId: input.hostId,
    bindHost: remote ? (wantsExternal(input) ? '*' : 'localhost') : '127.0.0.1',
    bindPort: integerPort(input.bindPort, remote ? 0 : 1024),
    destHost: forward ? destHost : undefined,
    destPort: forward ? integerPort(input.destPort, 1) : undefined,
    proxyMode: !forward ? (PROXY_MODES.has(input.proxyMode) ? input.proxyMode : 'mixed') : undefined,
    proxyUser: !forward ? field(input.proxyUser, 100) : undefined,
    group: input.group,
    viaHostIds: input.viaHostIds,
    direct: input.direct === true ? true : undefined,
    pacMode: input.pacMode,
    pacRules: input.pacRules,
    autoStart: !imported && input.autoStart === true,
  };
}

function tryClean(list, cleaner) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_IMPORT_ENTRIES).flatMap((item) => {
    if (!validId(item?.id)) return [];
    try { return [cleaner(item, item.id, true)]; } catch { return []; }
  });
}

function cleanPortable(parsed) {
  const hosts = tryClean(parsed.hosts, cleanHost);
  const tunnels = tryClean(parsed.tunnels, cleanTunnel);
  const total = (value) => Array.isArray(value) ? value.length : 0;
  const skipped = total(parsed.hosts) + total(parsed.tunnels) - hosts.length - tunnels.length;
  const knownHosts = Object.create(null);
  for (const host of hosts) {
    const address = host.host + ':' + host.port;
    const pin = parsed.knownHosts?.[address];
    if (typeof pin?.type === 'string' && /^[a-zA-Z0-9@._+-]{1,80}$/.test(pin.type) &&
        typeof pin.key === 'string' && /^[\w+/=]{1,32768}$/.test(pin.key)) {
      knownHosts[address] = { type: pin.type, key: pin.key, fingerprint: fingerprint(Buffer.from(pin.key, 'base64')) };
    }
  }
  return { hosts, tunnels, skipped, knownHosts };
}

function readPortable(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_CONFIG) throw new Error('配置文件超过 1 MiB');
  const parsed = portable.parseFile(text);
  return { ...cleanPortable(parsed), envelope: parsed.secrets };
}

const isRecord = (value) => value && typeof value === 'object' && !Array.isArray(value);

function validatePair(payload) {
  const format = payload?.format === undefined ? payload?.version : payload.format;
  if (!isRecord(payload) || payload.app !== 'ssh-deck' || !Number.isInteger(format) ||
      format < 1 || format > portable.FORMAT ||
      (payload.knownHosts !== undefined && !isRecord(payload.knownHosts)) ||
      (payload.secrets !== undefined && !isRecord(payload.secrets))) throw new PairError(PAIR_INVALID);
  for (const list of [payload.hosts, payload.tunnels]) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new PairError(PAIR_INVALID);
    const seen = new Set();
    for (const item of list) {
      if (!validId(item?.id)) continue;
      if (seen.has(item.id)) throw new PairError(PAIR_INVALID);
      seen.add(item.id);
    }
  }
}

function pairMetadata({ hosts = [], tunnels = [], knownHosts = {}, notebook = [], devices = [] }) {
  const values = new Set();
  const add = (value) => { if (typeof value === 'string' && value) values.add(value); };
  // Scan only fields that can carry text from the desktop into the phone's configuration.
  for (const host of hosts.slice(0, MAX_IMPORT_ENTRIES)) {
    for (const field of HOST_PAIR_FIELDS) add(host?.[field]);
  }
  for (const tunnel of tunnels.slice(0, MAX_IMPORT_ENTRIES)) {
    for (const field of TUNNEL_PAIR_FIELDS) add(tunnel?.[field]);
    for (const field of ['viaHostIds', 'pacRules']) {
      if (Array.isArray(tunnel?.[field])) for (const value of tunnel[field]) add(value);
    }
  }
  for (const entry of notebook) for (const field of NOTEBOOK_PAIR_FIELDS) add(entry[field]);
  for (const device of devices) {
    for (const value of Object.values(device)) add(value);
    add(device.route.hostId);
    for (const app of device.apps) for (const value of Object.values(app)) add(value);
  }
  for (const [address, pin] of Object.entries(knownHosts)) {
    add(address);
    add(pin?.type);
    add(pin?.key);
  }
  return values;
}

function declaredPairSecrets(secrets = {}) {
  const declared = [];
  let count = 0;
  for (const [key, value] of Object.entries(secrets)) {
    if (typeof value !== 'string') continue;
    const [kind, id, name, extra] = key.split(':', 4);
    const supported = extra === undefined && validId(id) &&
      ((kind === 'h' && ['password', 'passphrase', 'privateKey'].includes(name)) || (kind === 't' && name === 'proxyPass'));
    if (!supported) continue;
    if (++count > MAX_PAIR_DECLARATIONS) throw new PairError(SPLIT_IMPORT);
    if (value) declared.push([key, value]);
  }
  return declared;
}

function ownedSecrets(changes, newHosts, newTunnels) {
  return changes.filter(([key, value]) => {
    if (typeof value !== 'string' || value.length > MAX_KEY) return false;
    const [kind, id, name, extra] = key.split(':');
    return extra === undefined && ((kind === 'h' && newHosts.has(id) && ['password', 'passphrase', 'privateKey'].includes(name)) ||
      (kind === 't' && newTunnels.has(id) && name === 'proxyPass'));
  });
}

function secretChanges(envelope, phrase, newHosts, newTunnels) {
  if (!envelope || !phrase) return [];
  if (envelope.N !== (1 << 15) || envelope.r !== 8 || envelope.p !== 1) throw new Error('配置文件的密码加密参数不受支持');
  return ownedSecrets(Object.entries(portable.decryptSecrets(envelope, phrase)), newHosts, newTunnels);
}

function invalidProxyTunnels(data, changes) {
  const missingProxyUser = new Set(data.tunnels.filter((tunnel) => !tunnel.proxyUser).map((tunnel) => tunnel.id));
  return new Set(changes.flatMap(([key, value]) => {
    const [kind, id] = key.split(':');
    return kind === 't' && value && missingProxyUser.has(id) ? [id] : [];
  }));
}

function validateJumpRoutes(data) {
  const hosts = new Map(data.hosts.map((host) => [host.id, host]));
  for (const host of hosts.values()) {
    const seen = new Set();
    for (let each = host; each; each = each.jumpHostId ? hosts.get(each.jumpHostId) : null) {
      if (seen.has(each.id)) throw new Error('配置文件包含循环跳板机');
      seen.add(each.id);
    }
  }
}

function createConfig(engine, store, notebook, devices) {
  let pending;
  let pairRequest;
  let pendingPair;
  const exists = (items, id) => items.some((entry) => entry.id === id);
  const uniqueIds = (input, previous) => new Set(input.filter(({ id }) => !exists(previous, id)).map(({ id }) => id));

  function discardPair() {
    pairRequest?.abort();
    pairRequest = null;
    clearTimeout(pendingPair?.timer);
    pendingPair = null;
  }

  function checkTunnelHosts(data) {
    const hosts = [...store.data.hosts, ...data.hosts];
    const usableTunnels = data.tunnels.flatMap((tunnel) => {
      if (!exists(hosts, tunnel.hostId)) return [];
      try { return [cleanTunnelOptions(tunnel, hosts)]; } catch { return []; }
    });
    data.skipped += data.tunnels.length - usableTunnels.length;
    data.tunnels = usableTunnels;
  }

  function mergeImport(data, changes, notebookSecrets, deviceSecrets) {
    const rejected = invalidProxyTunnels(data, changes);
    const importable = { ...data, tunnels: data.tunnels.filter((tunnel) => !rejected.has(tunnel.id)) };
    let savedSecrets = 0;
    let plan;
    const book = data.notebook?.length ? notebook.stageImport(data.notebook, Object.fromEntries(notebookSecrets), 'merge') : null;
    const facade = {
      data: store.data,
      cleanHost: (h) => ({ ...store.cleanHost(h), env: cleanEnv(h.env) }),
      cleanTunnel: (t, hosts) => store.cleanTunnel(t, hosts),
      commitImport(config) {
        validateJumpRoutes(config);
        const secrets = changes.filter(([key]) => {
          const [kind, id] = key.split(':');
          return kind === 'h' ? exists(config.hosts, id) : config.tunnels.some((tunnel) => tunnel.id === id && tunnel.proxyUser);
        });
        if (data.devices?.length) plan = devices.planImport(data.devices, deviceSecrets, config.hosts);
        if (plan?.added.length) devices.importWithConfig(plan, config, secrets, book?.write);
        else store.commitImport(config, secrets, false, book?.write);
        if (book?.write) notebook.acceptImport(book.write);
        savedSecrets = secrets.length;
      },
    };
    const result = portable.applyImport(facade, importable, { sections: ['hosts', 'tunnels', 'knownHosts'], mode: 'merge' });
    return { ...result, skipped: result.skipped + data.skipped + rejected.size,
      invalidProxyCredentials: rejected.size, notebook: book?.count ?? 0, notebookSecrets: book?.secrets ?? 0,
      devices: plan?.added.length ?? 0, deviceCredentials: !!plan?.secrets,
      secrets: savedSecrets + (book?.secrets ?? 0) + (plan?.secrets ?? 0) };
  }

  return {
    view() {
      const { hosts, tunnels } = store.forRenderer();
      return {
        hosts: hosts.map(({ startup: _startup, keyPath: _keyPath, agentPath: _agentPath, ...host }) => ({
          ...host, env: cleanEnv(host.env), hasPrivateKey: store.hasSecret('h:' + host.id + ':privateKey'),
        })),
        tunnels, ui: { lite: store.data.settings.ui.lite === true },
      };
    },
    saveLite({ lite }) {
      if (typeof lite !== 'boolean') throw new Error('精简界面设置无效');
      store.setSettings({ ui: { lite } });
      return { lite };
    },
    saveHost(p) {
      const id = p.id || undefined;
      const previous = store.data.hosts.find((item) => item.id === id);
      if (id && !previous) throw new Error('主机不存在');
      const host = cleanHost(p, id);
      if (!Object.hasOwn(p, 'alias')) host.alias = previous?.alias;
      if (!Object.hasOwn(p, 'env')) host.env = cleanEnv(previous?.env);
      if (host.jumpHostId && !exists(store.data.hosts, host.jumpHostId)) throw new Error('跳板机不存在');
      const password = bounded(p.password, 4096) || undefined;
      const passphrase = bounded(p.passphrase, 4096) || undefined;
      const privateKey = field(p.privateKey, MAX_KEY) || undefined;
      if (host.auth === 'key') {
        if (!privateKey && !store.hasSecret('h:' + id + ':privateKey') && previous?.auth !== 'key') {
          throw new Error('请导入私钥');
        }
        if (privateKey) {
          const key = utils.parseKey(privateKey, passphrase);
          if (key instanceof Error && (passphrase || !/encrypted|passphrase/i.test(key.message))) {
            throw new Error('私钥格式无效或口令不正确');
          }
        }
      }
      const secrets = host.auth === 'key' ? { privateKey, passphrase } : { password };
      validateJumpRoutes({ hosts: [...store.data.hosts.filter((item) => item.id !== id), host] });
      return engine.handle('cfg.saveHost', [host, secrets]);
    },
    saveTunnel(p) {
      const id = p.id || undefined;
      if (id && !exists(store.data.tunnels, id)) throw new Error('隧道不存在');
      if (id && engine.tunnels.get(id)?.want) throw new Error('请先停止这条隧道');
      const tunnel = cleanTunnel(p, id);
      if (!exists(store.data.hosts, tunnel.hostId)) throw new Error('隧道主机不存在');
      cleanTunnelOptions(tunnel, store.data.hosts);
      const password = bounded(p.proxyPass, 4096);
      if (password && tunnel.proxyMode && !tunnel.proxyUser) throw new Error('请填写代理用户名');
      return engine.handle('cfg.saveTunnel', [tunnel, { proxyPass: tunnel.proxyUser ? password || undefined : '' }]);
    },
    prepareImport(text) {
      const data = readPortable(text);
      checkTunnelHosts(data);
      const token = randomUUID();
      pending = { token, expires: Date.now() + IMPORT_TTL_MS, data };
      return { token, hosts: data.hosts.length, tunnels: data.tunnels.length, skipped: data.skipped, encrypted: !!data.envelope };
    },
    import(p) {
      if (!pending || pending.token !== p.token || pending.expires < Date.now()) throw new Error('请重新选择配置文件');
      const { data } = pending;
      const hostIds = uniqueIds(data.hosts, store.data.hosts);
      const tunnelIds = uniqueIds(data.tunnels, store.data.tunnels);
      const changes = secretChanges(data.envelope, bounded(p.passphrase, 4096), hostIds, tunnelIds);
      const result = mergeImport(data, changes);
      pending = null;
      engine.applyStore();
      return result;
    },
    async pairPreview({ uri }) {
      discardPair();
      const request = new AbortController();
      pairRequest = request;
      try {
        const { payload, notebook: entries, notebookSecrets, devices: desktops, deviceSecrets, source, checkMetadata } =
          await fetchPairConfig(uri, { signal: request.signal });
        if (pairRequest !== request) throw new PairError(PAIR_EXPIRED);
        validatePair(payload);
        const declared = declaredPairSecrets(payload.secrets);
        const credentials = [...declared, ...notebookSecrets, ...deviceSecrets].map(([, value]) => value);
        const rawValues = pairMetadata({ ...payload, notebook: entries, devices: desktops });
        checkMetadata([...rawValues], credentials);
        const data = cleanPortable(payload);
        data.notebook = entries;
        data.devices = desktops;
        const plan = desktops.length ? devices.planImport(desktops, deviceSecrets, [...store.data.hosts, ...data.hosts]) : null;
        checkTunnelHosts(data);
        const hostIds = uniqueIds(data.hosts, store.data.hosts);
        const tunnelIds = uniqueIds(data.tunnels, store.data.tunnels);
        let changes = ownedSecrets(declared, hostIds, tunnelIds);
        const rejected = invalidProxyTunnels(data, changes);
        data.tunnels = data.tunnels.filter((tunnel) => !rejected.has(tunnel.id));
        data.skipped += rejected.size;
        changes = changes.filter(([key]) => !key.startsWith('t:') || !rejected.has(key.split(':')[1]));
        checkMetadata([...pairMetadata(data)].filter((value) => !rawValues.has(value)), credentials);
        const pairId = randomUUID();
        const timer = setTimeout(discardPair, IMPORT_TTL_MS);
        timer.unref();
        pendingPair = { pairId, timer, expires: Date.now() + IMPORT_TTL_MS, data, changes, notebookSecrets, deviceSecrets };
        const notebookIds = entries ? uniqueIds(entries, notebook.list()) : new Set();
        return {
          pairId, source, hosts: data.hosts.length, newHosts: hostIds.size, updatedHosts: 0,
          existingHosts: data.hosts.length - hostIds.size, tunnels: data.tunnels.length, skipped: data.skipped,
          devices: plan?.added.length ?? 0, deviceCredentials: !!plan?.secrets,
          notebook: notebookIds.size,
          notebookCredentials: notebookSecrets.some(([key]) => notebookIds.has(key.split(':')[1])),
          credentials: changes.some(([key]) => !key.endsWith(':privateKey')),
          privateKeys: changes.some(([key]) => key.endsWith(':privateKey')),
        };
      } catch (error) {
        if (pairRequest !== request) throw new Error(PAIR_EXPIRED);
        if (error instanceof PairError) throw error;
        throw new Error(PAIR_INVALID);
      } finally {
        if (pairRequest === request) pairRequest = null;
      }
    },
    pairCommit({ pairId }) {
      const pair = pendingPair;
      if (!pair || pair.pairId !== pairId) throw new Error(PAIR_EXPIRED);
      discardPair();
      if (pair.expires <= Date.now()) throw new Error(PAIR_EXPIRED);
      try {
        const { data } = pair;
        const hostIds = uniqueIds(data.hosts, store.data.hosts);
        const tunnelIds = uniqueIds(data.tunnels, store.data.tunnels);
        const result = mergeImport(data, ownedSecrets(pair.changes, hostIds, tunnelIds), pair.notebookSecrets, pair.deviceSecrets);
        engine.applyStore();
        return result;
      } catch {
        throw new Error('无法导入配对配置，请重新配对');
      }
    },
    pairCancel({ pairId }) {
      if (!pendingPair || pendingPair.pairId !== pairId) return false;
      discardPair();
      return true;
    },
    discardImport() {
      pending = null;
      discardPair();
    },
  };
}

module.exports = { createConfig, bounded };
