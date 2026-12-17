'use strict';
// Configuration storage and validation shared by the GUI (main process) and a core running in
// persistent mode on a remote machine: config.json plus secrets.json. How secrets are sealed is
// pluggable: the GUI uses Electron safeStorage (Keychain / DPAPI); a remote core keeps them in a
// file only its user can read.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { deserialize, serialize } = require('node:v8');
const sshconfig = require('./sshconfig');
const { writeJsonFiles } = require('./config-files');
const {
  newId, cleanStartup, cleanExtras, cleanRules, cleanHostEnvironment, cleanTerminalGuard, cleanTunnelOptions, validateTunnelBatch,
  mergeTunnelPatches, selectTunnelDeletions, normalizeTunnelFields, validateTunnelEndpoints, cleanRateLimit, cleanImagePasteSettings, rotationHostUpdate,
  DEFAULT_SECURITY, cleanSecurity, DEFAULT_MCP_CONFIRMATION, cleanMcp, cleanMcpConfirmation,
} = require('./config-validators');

const DEFAULT_SETTINGS = {
  launchAtLogin: false,
  loginMode: 'light',       // light | tray | window  (what an autostart launch turns into)
  closeAction: 'tray',      // tray | light | quit    (what closing the window does)
  hideDockInTray: true,     // macOS
  downloadDir: '',
  ui: { theme: 'system', sidebarCollapsed: false, lite: false },
  // highlight: built-in keyword colours (Error, Traceback, ...); rules: [{ text, regex, color }];
  // logDir: where hosts with "record terminal output" write (empty: Documents/Soleil 终端记录)
  terminal: { fontSize: 13, fontFamily: '', palette: 'default', scrollback: 5000, cursorBlink: true, copyOnSelect: false, highlight: true, rules: [], logDir: '', pasteConfirm: true, prodGuard: true, imagePaste: true, imagePasteDir: '' },
  // verify: SHA-256 check after each transfer; editor: command that opens remote files locally
  // (empty: the system's default app)
  files: { verify: false, editor: '', rateLimitKBps: 0 },
  // built-in MCP server for other agents (the API key itself is a secret: mcp:key).
  // allowTerminal: agents may open, read and type into terminals; allowFiles: agents may list
  // directories and copy files between this computer and a host; allowContainers: agents may list
  // containers, read their logs and start / stop / remove them. All only on the hosts listed in
  // terminalHosts ({ local: [hostId], <remoteId>: [hostId] }).
  mcp: { enabled: false, port: 47913, requireKey: true, level: 'full', allowProxy: false, allowExec: false, confirm: true, lan: false, allowTerminal: false, allowFiles: false, allowContainers: false, terminalHosts: {}, ...DEFAULT_MCP_CONFIRMATION },
  // operation log (commands, transfers, file changes)
  activity: { enabled: true },
  keyNotes: {},
  security: DEFAULT_SECURITY,
};
function cleanTheme(theme) {
  return ['system', 'dark', 'light'].includes(theme) ? theme : DEFAULT_SETTINGS.ui.theme;
}

function cleanUi(current, patch) {
  const theme = patch?.theme === undefined ? current?.theme : patch.theme;
  const collapsed = patch?.sidebarCollapsed === undefined ? current?.sidebarCollapsed : patch.sidebarCollapsed;
  const lite = patch?.lite === undefined ? current?.lite : patch.lite;
  return { theme: cleanTheme(theme), sidebarCollapsed: collapsed === true, lite: lite === true };
}

function cleanPalette(palette) {
  return ['default', 'nord', 'catppuccin', 'high-contrast'].includes(palette) ? palette : DEFAULT_SETTINGS.terminal.palette;
}

const clone = (value) => deserialize(serialize(value));

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// suAuto: type the saved password at a sudo / su / doas prompt in this host's terminals. The
// passwords are secrets `h:<id>:su:<user>`; the list of users is derived from them (suUsers).
const HOST_FIELDS = ['id', 'alias', 'name', 'group', 'env', 'host', 'port', 'username', 'auth', 'keyPath', 'agentPath', 'jumpHostId', 'keepalive', 'compress', 'notes', 'color', 'startup', 'suAuto', 'tmux', 'tmuxName', 'termLog', 'bookmarks', 'syncs'];
const SU_USER = /^[A-Za-z0-9_][A-Za-z0-9_.@$-]{0,63}$/;
const TUNNEL_FIELDS = ['id', 'name', 'hostId', 'type', 'bindHost', 'bindPort', 'destHost', 'destPort', 'proxyMode', 'proxyUser', 'autoStart', 'notes', 'group', 'openScheme', 'viaHostIds', 'direct', 'pacMode', 'pacRules'];
const pick = (o, keys) => { const r = {}; for (const k of keys) if (o[k] !== undefined && o[k] !== '') r[k] = o[k]; return r; };

// codec: { name, seal(text) -> string, open(string) -> text | undefined }
const RAW = {
  name: 'raw',
  seal: (v) => 'raw:' + Buffer.from(v, 'utf8').toString('base64'),
  open: (v) => (v.startsWith('raw:') ? Buffer.from(v.slice(4), 'base64').toString('utf8') : undefined),
};

class ConfigStore {
  #savedData;
  #savedSecrets;

  constructor(dir, codec = RAW, { storePrivateKeys = false, sshPrimary = false, ...options } = {}) {
    this.dir = dir;
    this.codec = codec;
    this.storePrivateKeys = storePrivateKeys;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'config.json');
    this.secretsFile = path.join(dir, 'secrets.json');
    const d = readJson(this.file, {});
    this.data = {
      version: 1,
      hosts: Array.isArray(d.hosts) ? d.hosts.filter((h) => h && typeof h === 'object').map(cleanHostEnvironment) : [],
      tunnels: Array.isArray(d.tunnels) ? d.tunnels.map((item) => normalizeTunnelFields(item)) : [],
      knownHosts: d.knownHosts && typeof d.knownHosts === 'object' ? d.knownHosts : {},
      remotes: Array.isArray(d.remotes) ? d.remotes : [],
      settings: {
        ...DEFAULT_SETTINGS, ...(d.settings || {}),
        ui: cleanUi(d.settings?.ui),
        terminal: { ...DEFAULT_SETTINGS.terminal, ...d.settings?.terminal, ...cleanTerminalGuard(d.settings?.terminal), ...cleanImagePasteSettings(d.settings?.terminal), palette: cleanPalette(d.settings?.terminal?.palette) },
        mcp: { ...DEFAULT_SETTINGS.mcp, ...d.settings?.mcp, ...cleanMcpConfirmation(d.settings?.mcp) },
        activity: { ...DEFAULT_SETTINGS.activity, ...((d.settings || {}).activity || {}) },
        files: { ...DEFAULT_SETTINGS.files, ...d.settings?.files, rateLimitKBps: cleanRateLimit(d.settings?.files?.rateLimitKBps) },
        keyNotes: { ...d.settings?.keyNotes },
        security: cleanSecurity(d.settings?.security),
      },
    };
    if (sshPrimary) {
      const { SshPrimary } = require('./ssh-primary');
      this.ssh = new SshPrimary(dir, options);
      this.data = this.ssh.load(this.data);
    }
    this.secrets = readJson(this.secretsFile, {});
    this.#savedData = clone(this.data);
    this.#savedSecrets = clone(this.secrets);
  }

  #commit(data, secrets, notebookWrite, token) {
    const entries = [];
    const savedData = data && clone(data);
    const savedSecrets = secrets && clone(secrets);
    if (data) entries.push([this.file, savedData]);
    if (secrets) entries.push([this.secretsFile, savedSecrets]);
    if (notebookWrite) entries.push([notebookWrite.file, notebookWrite.data]);
    if (this.ssh && !this.ssh.disabled) data = this.ssh.commit(data,entries,token) || data;
    else writeJsonFiles(entries);
    if (data) { this.data = data; this.#savedData = clone(data); }
    if (secrets) { this.secrets = secrets; this.#savedSecrets = savedSecrets; }
  }

  watchSsh(callback) {
    this.ssh?.watch((data,err) => {
      if (data) { this.data = this.ssh.remember(data); this.#savedData = clone(this.data); }
      callback(err);
    });
  }

  // Keep the direct save API for callers that edit the public snapshot.
  save() {
    try { this.#commit(this.data); }
    catch (err) { this.data = clone(this.#savedData); throw err; }
  }

  saveSecrets() {
    try { this.#commit(null, this.secrets); }
    catch (err) { this.secrets = clone(this.#savedSecrets); throw err; }
  }

  // ---- secrets ----
  getSecret(key) {
    const v = this.secrets[key];
    if (!v) return undefined;
    try { return this.codec.open(v) ?? RAW.open(v); } catch { return undefined; }
  }

  #stageSecrets(changes) {
    let next;
    for (const [key, value] of changes) {
      if (value === undefined) continue;
      next ||= { ...this.secrets };
      if (value === null || value === '') delete next[key];
      else Object.defineProperty(next, key, { value: this.codec.seal(value), enumerable: true, configurable: true, writable: true });
    }
    return next;
  }

  setSecret(key, value) { this.#commit(null, this.#stageSecrets([[key, value ?? null]])); }

  hasSecret(key) { return !!this.secrets[key]; }

  // users with a saved password for switching user on a host
  suUsers(id) {
    const pre = `h:${id}:su:`;
    return Object.keys(this.secrets).filter((k) => k.startsWith(pre) && this.secrets[k]).map((k) => k.slice(pre.length));
  }

  suPasswords(id) {
    const out = {};
    for (const u of this.suUsers(id)) { const v = this.getSecret(`h:${id}:su:${u}`); if (v) out[u] = v; }
    return out;
  }

  // Passwords the core wrote while the GUI was away (light mode) are stored raw: it cannot use the
  // keychain. A store whose codec can seal them does so on load. Returns how many were sealed.
  resealRaw() {
    if (this.codec === RAW) return 0;
    let n = 0;
    const next = { ...this.secrets };
    for (const [key, v] of Object.entries(this.secrets)) {
      if (typeof v !== 'string' || !v.startsWith('raw:')) continue;
      const sealed = this.codec.seal(RAW.open(v));
      if (!sealed.startsWith('raw:')) { next[key] = sealed; n++; }
    }
    if (n) this.#commit(null, next);
    return n;
  }

  // ---- views ----
  forCore() {
    const needSecrets = Object.keys(this.secrets).length > 0;
    const withCredentials = h => {
      const id = h.credentialId || h.id;
      const sshTrust = h.sshTrust || (this.ssh?.portable ? {files:[path.join(this.ssh.sshDir,'known_hosts')],portableRoot:this.dir} : undefined);
      return {...h, ...(sshTrust ? {sshTrust} : {}), password:needSecrets ? this.getSecret('h:'+id+':password') : undefined,
        passphrase:needSecrets ? this.getSecret('h:'+id+':passphrase') : undefined,
        suPasswords:needSecrets ? this.suPasswords(id) : undefined,
        ...(this.storePrivateKeys ? {privateKey:this.getSecret('h:'+id+':privateKey')} : {})};
    };
    return clone({
      ...(this.ssh ? {sshPrimary:true,sshRoutes:this.ssh.disabled ? [] : this.ssh.routes.map(withCredentials)} : {}),
      hosts: this.data.hosts.filter(h=>h.sshSource?.kind !== 'missing').map(withCredentials),
      tunnels: this.data.tunnels.map((t) => ({ ...t, proxyPass: needSecrets ? this.getSecret(`t:${t.id}:proxyPass`) : undefined })),
      knownHosts: this.data.knownHosts,
      remotes: this.data.remotes.map((r) => ({ id: r.id, hostId: r.hostId, name: r.name, platform: r.platform, home: r.home })),
      mcp: { ...this.data.settings.mcp, key: this.getSecret('mcp:key') || '' },
      activity: { ...this.data.settings.activity },
      settings: { files: { rateLimitKBps: this.data.settings.files.rateLimitKBps } },
    });
  }

  forRenderer() {
    return clone({
      ...(this.ssh ? { sshConfig:this.ssh.status() } : {}),
      hosts: this.data.hosts.map((h) => ({ ...h, hasPassword: this.hasSecret(`h:${h.id}:password`), hasPassphrase: this.hasSecret(`h:${h.id}:passphrase`), suUsers: this.suUsers(h.id) })),
      tunnels: this.data.tunnels.map((t) => ({ ...t, hasProxyPass: this.hasSecret(`t:${t.id}:proxyPass`) })),
      knownHosts: this.ssh && !this.ssh.disabled ? { ...this.data.knownHosts, ...require('../core/knownhosts').list(this.data.hosts) } : this.data.knownHosts,
      remotes: this.data.remotes,
      settings: this.data.settings,
    });
  }

  // ---- mutations ----
  #stageHost(input, hosts) {
    const h = pick(input, HOST_FIELDS);
    if (this.ssh && !this.ssh.disabled) {
      if (input.alias !== undefined) require('./ssh-edit').validAlias(input.alias);
      if (typeof input.sshJump === 'string') h.sshJump = input.sshJump.trim();
    }
    if (!h.host) throw new Error('请填写主机地址');
    h.startup = cleanStartup(h.startup);
    if (!h.startup) delete h.startup;
    if (h.suAuto) h.suAuto = true; else delete h.suAuto;
    cleanExtras(h);
    h.port = +h.port || 22;
    if (h.keepalive !== undefined) h.keepalive = Math.max(0, +h.keepalive || 0);
    if (h.jumpHostId && h.jumpHostId === h.id) throw new Error('跳板机不能是自己');
    if (!h.id) h.id = newId();
    if (!h.name) h.name = h.host;
    const i = hosts.findIndex((x) => x.id === h.id);
    if (i >= 0) hosts[i] = h; else hosts.push(h);
    const seen = new Set();
    for (let cur = h; cur && cur.jumpHostId; cur = hosts.find((x) => x.id === cur.jumpHostId)) {
      if (seen.has(cur.id)) throw new Error('跳板机设置成了环');
      seen.add(cur.id);
    }
    return h;
  }

  // secrets: { password, passphrase, su: { <user>: password } } — undefined = keep, '' or null = clear
  upsertHost(input, secrets = {}, token) {
    const hosts = [...this.data.hosts];
    const h = this.#stageHost(input, hosts);
    const prefix = `h:${h.id}:`;
    const changes = [[prefix + 'password', secrets.password], [prefix + 'passphrase', secrets.passphrase]];
    if (this.storePrivateKeys) changes.push([prefix + 'privateKey', secrets.privateKey]);
    const su = secrets.su && typeof secrets.su === 'object' ? Object.entries(secrets.su) : [];
    for (const [u, v] of su) {
      if (!SU_USER.test(u)) throw new Error(`切换用户的用户名不对：${String(u).slice(0, 40)}`);
      if (v !== undefined) changes.push([prefix + 'su:' + u, typeof v === 'string' ? v : null]);
    }
    if (this.ssh && !this.ssh.disabled && input.sshSource?.version && input.sshSource.version !== this.ssh.graph.version) throw new Error('配置已在外部改变，请重新载入');
    this.#commit({ ...this.data, hosts }, this.#stageSecrets(changes), undefined, token);
    return this.data.hosts.find(x => x.id === h.id);
  }

  batchHosts(text, defaults, apply = false) {
    // The batch parser requires ICU, which the embedded Android runtime omits.
    const { batchRows } = require('./host-batch');
    const rows = batchRows(this.data.hosts, text, defaults);
    if (!apply) return { rows, added: 0 };
    const hosts = [...this.data.hosts];
    const added = rows.filter((row) => !row.error);
    for (const row of added) this.#stageHost(row.host, hosts);
    if (added.length) this.#commit({ ...this.data, hosts });
    return { rows, added: added.length };
  }

  duplicateHost(id, overrides = {}, secrets = {}, copyPasswords = false) {
    const source = this.data.hosts.find((host) => host.id === id);
    if (!source) throw new Error('源主机不存在');
    const host = { ...source, alias:undefined, sshSource:undefined, name: (source.name || source.host) + ' 副本', ...overrides, id: undefined, syncs: undefined };
    const copied = !copyPasswords ? {} : {
      password: this.getSecret('h:' + id + ':password'),
      passphrase: this.getSecret('h:' + id + ':passphrase'),
    };
    const su = { ...(copyPasswords ? this.suPasswords(id) : {}), ...secrets.su };
    return this.upsertHost(host, { ...copied, ...secrets, su });
  }

  deleteHost(id) {
    if (this.data.tunnels.some((t) => t.hostId !== id && Array.isArray(t.viaHostIds) && t.viaHostIds.includes(id))) throw new Error('该主机仍用于隧道中转链，请先修改对应隧道');
    const hosts = this.data.hosts.filter((h) => h.id !== id).map((h) => {
      if (h.jumpHostId !== id) return h;
      const { jumpHostId, ...rest } = h;
      return rest;
    });
    const tunnels = this.data.tunnels.filter((t) => t.hostId !== id);
    const remotes = this.data.remotes.filter((r) => r.hostId !== id);
    const changes = Object.keys(this.secrets).filter((key) => key.startsWith(`h:${id}:`)).map((key) => [key, null]);
    for (const tunnel of this.data.tunnels) if (tunnel.hostId === id) changes.push([`t:${tunnel.id}:proxyPass`, null]);
    this.#commit({ ...this.data, hosts, tunnels, remotes }, this.#stageSecrets(changes));
  }

  #stageTunnel(input, tunnels, hosts, batchUpdate = false) {
    const t = batchUpdate ? { ...input } : pick(input, TUNNEL_FIELDS);
    delete t.proxyPass;
    if (!['local', 'remote', 'dynamic', 'rdynamic'].includes(t.type)) throw new Error('隧道类型不对');
    if (!hosts.some((h) => h.id === t.hostId)) throw new Error('请选择经由的主机');
    cleanTunnelOptions(t, hosts);
    validateTunnelEndpoints(t);
    if (!batchUpdate) {
      t.bindPort = Number(t.bindPort ?? 0);
      if (t.type === 'local' || t.type === 'remote') t.destPort = Number(t.destPort);
      t.autoStart = !!t.autoStart;
    }
    if (!t.id) t.id = newId();
    const i = tunnels.findIndex((x) => x.id === t.id);
    if (i >= 0) tunnels[i] = t; else tunnels.push(t);
    return t;
  }

  upsertTunnel(input, secrets = {}) {
    const tunnels = [...this.data.tunnels];
    const t = this.#stageTunnel(input, tunnels, this.data.hosts);
    this.#commit({ ...this.data, tunnels }, this.#stageSecrets([[`t:${t.id}:proxyPass`, secrets.proxyPass]]));
    return t;
  }

  batchTunnels(definitions) {
    validateTunnelBatch(definitions, this.data.tunnels);
    const tunnels = [...this.data.tunnels];
    const saved = definitions.map((def) => this.#stageTunnel({ ...def, id: undefined }, tunnels, this.data.hosts));
    this.#commit({ ...this.data, tunnels });
    return saved;
  }

  batchUpdateTunnels(updates, options) {
    const merged = mergeTunnelPatches(updates, this.data.tunnels, options);
    const tunnels = [...this.data.tunnels];
    const saved = merged.map((def) => this.#stageTunnel(def, tunnels, this.data.hosts, true));
    this.#commit({ ...this.data, tunnels });
    return saved;
  }

  batchDeleteTunnels(ids, options) {
    const deleted = selectTunnelDeletions(ids, this.data.tunnels, options);
    if (!deleted.length) return { deleted: 0, ids: [] };
    const requested = new Set(deleted);
    const tunnels = this.data.tunnels.filter((tunnel) => !requested.has(tunnel.id));
    const count = this.data.tunnels.length - tunnels.length;
    this.#commit({ ...this.data, tunnels }, this.#stageSecrets(deleted.map((id) => [`t:${id}:proxyPass`, null])));
    return { deleted: count, ids: deleted };
  }

  deleteTunnel(id) {
    const tunnels = this.data.tunnels.filter((t) => t.id !== id);
    this.#commit({ ...this.data, tunnels }, this.#stageSecrets([[`t:${id}:proxyPass`, null]]));
  }

  // Remote machines: { id, name, hostId } — the SSH host through which the remote core is reached.
  upsertRemote(input) {
    const r = { id: input.id || newId(), name: String(input.name || '').trim(), hostId: input.hostId };
    if (!this.data.hosts.some((h) => h.id === r.hostId)) throw new Error('请选择一台主机');
    if (!r.name) r.name = (this.data.hosts.find((h) => h.id === r.hostId) || {}).name || '远程机器';
    if (input.autostart !== undefined) r.autostart = !!input.autostart;
    if (input.autostartMode !== undefined) r.autostartMode = ['cron', 'task', 'run'].includes(input.autostartMode) ? input.autostartMode : null;
    // learned when deploying: how to reach the remote launcher
    if (input.platform !== undefined) r.platform = input.platform === 'windows' ? 'windows' : 'posix';
    if (input.home !== undefined) r.home = String(input.home || '').slice(0, 400);
    const remotes = [...this.data.remotes];
    const i = remotes.findIndex((x) => x.id === r.id);
    if (i >= 0) remotes[i] = { ...remotes[i], ...r }; else remotes.push(r);
    this.#commit({ ...this.data, remotes });
    return r;
  }

  deleteRemote(id) {
    this.#commit({ ...this.data, remotes: this.data.remotes.filter((r) => r.id !== id) });
  }

  reorder(kind, ids) {
    const key = kind === 'hosts' ? 'hosts' : 'tunnels';
    const pos = new Map(ids.map((id, i) => [id, i]));
    const sorted = [...this.data[key]].sort((a, b) => (pos.get(a.id) ?? 1e9) - (pos.get(b.id) ?? 1e9));
    this.#commit({ ...this.data, [key]: sorted });
  }

  mergeSettings(patch) {
    const s = this.data.settings;
    const known = new Set([...Object.keys(DEFAULT_SETTINGS), 'hardwareAcceleration']);
    const clean = {};
    for (const [k, v] of Object.entries(patch || {})) if (known.has(k) && !['terminal', 'mcp', 'activity', 'files', 'ui', 'keyNotes', 'security'].includes(k)) clean[k] = v;
    const term = { ...DEFAULT_SETTINGS.terminal, ...s.terminal, ...((patch && patch.terminal) || {}) };
    term.palette = cleanPalette(term.palette);
    term.rules = cleanRules(term.rules);
    term.highlight = term.highlight !== false;
    Object.assign(term, cleanTerminalGuard(term), cleanImagePasteSettings(term, true));
    term.logDir = String(term.logDir || '').slice(0, 4096);
    const files = { ...DEFAULT_SETTINGS.files, ...s.files, ...((patch && patch.files) || {}) };
    files.verify = !!files.verify;
    files.editor = String(files.editor || '').slice(0, 4096);
    files.rateLimitKBps = cleanRateLimit(files.rateLimitKBps, true);
    return {
      ...s, ...clean,
      ui: cleanUi(s.ui, patch?.ui),
      terminal: term,
      files,
      mcp: patch && patch.mcp ? cleanMcp(s.mcp, patch.mcp, DEFAULT_SETTINGS.mcp) : s.mcp,
      activity: patch && patch.activity ? { ...s.activity, enabled: patch.activity.enabled !== false } : s.activity,
    };
  }

  setSettings(patch) {
    const settings = this.mergeSettings(patch);
    this.#commit({ ...this.data, settings });
    return settings;
  }

  setLocalSecurity(value, verifier) {
    const settings = { ...this.data.settings, security: cleanSecurity(value) };
    this.#commit({ ...this.data, settings }, this.#stageSecrets([['lock:hash', verifier]]));
  }

  keyNote({ target, hostId, fingerprint, note }) {
    if (![target, hostId].every((id) => typeof id === 'string' && id && id.length <= 256) ||
        typeof fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) throw new Error('公钥备注标识无效');
    const key = JSON.stringify([target, hostId, fingerprint]);
    const keyNotes = { ...this.data.settings.keyNotes };
    const value = String(note ?? '').trim().slice(0, 300);
    if (value) keyNotes[key] = value; else delete keyNotes[key];
    this.#commit({ ...this.data, settings: { ...this.data.settings, keyNotes } });
    return keyNotes;
  }

  // Field whitelists for entries that come from files.
  cleanHost(h) { const x = pick(h, HOST_FIELDS); x.port = +x.port || 22; x.startup = cleanStartup(x.startup); if (!x.startup) delete x.startup; if (x.suAuto) x.suAuto = true; else delete x.suAuto; try { cleanExtras(x); } catch { delete x.tmuxName; } return x; }
  cleanTunnel(t, hosts = this.data.hosts) {
    const x = pick(t, TUNNEL_FIELDS);
    if (!['local', 'remote', 'dynamic', 'rdynamic'].includes(x.type)) return null;
    try { return cleanTunnelOptions(x, hosts); } catch { return null; }
  }

  // A proxy tunnel's own credentials (not an SSH password), for building ready-to-paste commands.
  proxyCredential(id) {
    const t = this.data.tunnels.find((x) => x.id === id);
    if (!t) throw new Error('隧道不存在');
    return { user: t.proxyUser || '', pass: this.getSecret(`t:${id}:proxyPass`) || '' };
  }

  // Only passwords whose host, tunnel or remote no longer exists can be pruned.
  #orphanedSecretKeys(data, secrets) {
    const ids = new Set([...data.hosts, ...data.tunnels, ...data.remotes].map((x) => x.id));
    return Object.keys(secrets).filter((key) => {
      const [kind, id] = key.split(':');
      return ['h', 't', 'r'].includes(kind) && !ids.has(id);
    });
  }

  pruneSecrets() {
    const changes = this.#orphanedSecretKeys(this.data, this.secrets).map((key) => [key, null]);
    if (changes.length) this.#commit(null, this.#stageSecrets(changes));
    return changes.length;
  }

  commitImport(data, changes, replace = false, notebookWrite) {
    let secrets = this.#stageSecrets(changes);
    if (replace) {
      const orphaned = this.#orphanedSecretKeys(data, secrets ?? this.secrets);
      if (orphaned.length) {
        secrets ??= { ...this.secrets };
        for (const key of orphaned) delete secrets[key];
      }
    }
    this.#commit(data, secrets, notebookWrite);
  }

  // ---- import from ~/.ssh/config ----
  sshConfigPreview() {
    if (this.ssh && (!this.ssh.disabled || this.ssh.portable)) throw new Error('请在 SSH 配置中管理主机');
    const parsed = sshconfig.parse();
    const key = (h) => `${h.username || ''}@${h.host}:${h.port || 22}`;
    const have = new Set(this.data.hosts.map(key));
    const names = new Set(this.data.hosts.map((h) => h.name));
    for (const h of parsed.hosts) h.exists = have.has(key(h)) || names.has(h.alias);
    return parsed;
  }

  sshConfigImport({ aliases = [], tunnels = [] } = {}) {
    if (this.ssh && (!this.ssh.disabled || this.ssh.portable)) throw new Error('请在 SSH 配置中管理主机');
    const parsed = sshconfig.parse();
    const byAlias = new Map(parsed.hosts.map((h) => [h.alias, h]));
    const ids = new Map();
    const hosts = [...this.data.hosts];
    const nextTunnels = [...this.data.tunnels];
    const stageHost = (input) => this.#stageHost(input, hosts);
    const findByName = (n) => hosts.find((h) => h.name === n);
    for (const a of aliases) {
      const h = byAlias.get(a);
      if (!h) continue;
      const saved = stageHost({ name: h.alias, host: h.host, port: h.port, username: h.username, keyPath: h.keyPath, keepalive: h.keepalive, compress: h.compress, auth: h.auth || 'auto' });
      ids.set(a, saved.id);
    }
    for (const a of aliases) {
      const h = byAlias.get(a);
      if (!h || !h.jump) continue;
      let jumpId = ids.get(h.jump) || (findByName(h.jump) || {}).id;
      if (!jumpId) {
        const m = /^(?:([^@]+)@)?([^:]+)(?::(\d+))?$/.exec(h.jump);
        if (m) {
          const known = byAlias.get(m[2]);
          jumpId = stageHost(known
            ? { name: known.alias, host: known.host, port: known.port, username: m[1] || known.username, keyPath: known.keyPath, auth: known.auth || 'auto' }
            : { name: h.jump, host: m[2], port: +m[3] || 22, username: m[1], auth: 'auto' }).id;
        }
      }
      if (jumpId) {
        const cur = hosts.find((x) => x.id === ids.get(a));
        stageHost({ ...cur, jumpHostId: jumpId });
      }
    }
    let nt = 0;
    for (const i of tunnels) {
      const t = parsed.tunnels[i];
      if (!t) continue;
      const hostId = ids.get(t.alias) || (findByName(t.alias) || {}).id;
      if (!hostId) continue;
      const { alias, ...def } = t;
      this.#stageTunnel({ ...def, hostId, autoStart: false }, nextTunnels, hosts);
      nt++;
    }
    if (ids.size || nt) this.#commit({ ...this.data, hosts, tunnels: nextTunnels });
    return { hosts: ids.size, tunnels: nt };
  }

  // The mutations a GUI, a remote core or an MCP client can ask for, by name.
  op(name, args = []) {
    const a = Array.isArray(args) ? args : [];
    if (['sshHostPreview','sshIncludePreview','sshIncludeApply','sshDismiss','sshUndo','sshEnable','sshForwards','sshRelink'].includes(name)) {
      const result = require('./ssh-operations').operation(this,name,a[0],(h,hosts) => this.#stageHost(h,hosts));
      this.#savedData = clone(this.data); return result;
    }
    switch (name) {
      case 'saveHost': return this.upsertHost(a[0] || {}, a[1] || {}, a[2]);
      case 'rotateHostKey': {
        const host = rotationHostUpdate(this.data.hosts, a[0]);
        const prefix = `h:${host.id}:`;
        this.#commit({ ...this.data, hosts: this.data.hosts.map((item) => item.id === host.id ? host : item) },
          this.#stageSecrets([[prefix + 'passphrase', a[0].passphrase ?? null], [prefix + 'privateKey', null]]));
        return true;
      }
      case 'batchHosts': return this.batchHosts(a[0], a[1], a[2] === true);
      case 'duplicateHost': return this.duplicateHost(a[0], a[1] || {}, a[2] || {}, a[3] === true);
      case 'deleteHost': this.deleteHost(a[0]); return true;
      case 'saveTunnel': return this.upsertTunnel(a[0] || {}, a[1] || {});
      case 'batchTunnels': return this.batchTunnels(a[0]);
      case 'batchUpdateTunnels': return this.batchUpdateTunnels(a[0], a[1]);
      case 'batchDeleteTunnels': return this.batchDeleteTunnels(a[0], a[1]);
      case 'deleteTunnel': this.deleteTunnel(a[0]); return true;
      case 'reorder': this.reorder(a[0], a[1] || []); return true;
      case 'forgetHostKey': this.forgetKnownHost(a[0]); return true;
      case 'sshConfigImport': return this.sshConfigImport(a[0] || {});
      // a remote machine's own settings that its GUI may change (the operation log switch)
      case 'setActivity': return this.setSettings({ activity: { enabled: !!(a[0] && a[0].enabled) } }).activity;
      default: throw new Error(`未知配置操作 ${name}`);
    }
  }

  // MCP API key: created on first use, replaced on request.
  mcpKey(regenerate = false) {
    let k = this.getSecret('mcp:key');
    if (!k || regenerate) {
      k = `sdk_${crypto.randomBytes(24).toString('base64url')}`;
      this.setSecret('mcp:key', k);
    }
    return k;
  }

  addKnownHost(id, entry) {
    this.#commit({ ...this.data, knownHosts: { ...this.data.knownHosts, [id]: clone(entry) } });
  }

  forgetKnownHost(id) {
    if (this.ssh && !this.ssh.disabled) {
      const host = this.data.hosts.find(h => h.host+':'+(h.port||22) === id);
      if (host) require('../core/knownhosts').forget(host,Object.hasOwn(this.data.knownHosts,id));
    }
    const knownHosts = { ...this.data.knownHosts };
    delete knownHosts[id];
    this.#commit({ ...this.data, knownHosts });
  }
}

module.exports = { ConfigStore, RAW, newId, DEFAULT_SETTINGS, HOST_FIELDS, TUNNEL_FIELDS };
