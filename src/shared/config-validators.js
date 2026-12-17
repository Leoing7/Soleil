'use strict';
const crypto = require('node:crypto');
const { isIP } = require('node:net');

const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12);

// Commands typed into a terminal right after it opens, in order.
function cleanStartup(v) {
  if (!Array.isArray(v)) return undefined;
  const list = v.map((c) => String(c == null ? '' : c).replace(/[\r\n]+/g, ' ').trim()).filter(Boolean).map((c) => c.slice(0, 1000)).slice(0, 20);
  return list.length ? list : undefined;
}

// Per-host extras: tmux, terminal recording, bookmarked folders, saved folder-sync pairs.
const SYNC_AUTO = ['off', 'push', 'pull'];
function cleanHostEnvironment(host) {
  if (!['prod', 'staging', 'dev'].includes(host.env)) delete host.env;
  return host;
}

function cleanExtras(h) {
  cleanHostEnvironment(h);
  if (h.tmux) h.tmux = true; else delete h.tmux;
  if (h.tmuxName !== undefined) { const n = String(h.tmuxName || '').trim(); if (n && !/^[A-Za-z0-9_-]{1,40}$/.test(n)) throw new Error('tmux 会话名只能含字母、数字、- 和 _'); if (n) h.tmuxName = n; else delete h.tmuxName; }
  if (h.termLog) h.termLog = true; else delete h.termLog;
  if (h.bookmarks !== undefined) {
    const b = Array.isArray(h.bookmarks) ? [...new Set(h.bookmarks.map((x) => String(x || '').trim()).filter((x) => x && x.length <= 4096))].slice(0, 100) : [];
    if (b.length) h.bookmarks = b; else delete h.bookmarks;
  }
  if (h.syncs !== undefined) {
    const list = (Array.isArray(h.syncs) ? h.syncs : []).filter((x) => x && typeof x === 'object' && x.local && x.remote).slice(0, 50).map((x) => ({
      id: typeof x.id === 'string' && /^[A-Za-z0-9]{6,24}$/.test(x.id) ? x.id : newId(),
      local: String(x.local).slice(0, 4096),
      remote: String(x.remote).slice(0, 4096),
      ignore: x.ignore == null ? undefined : String(x.ignore).slice(0, 20000),
      hash: x.hash ? true : undefined,
      auto: SYNC_AUTO.includes(x.auto) ? x.auto : 'off',
      ...(['push', 'pull'].includes(x.direction) ? { direction: x.direction } : {}),
      pullMin: x.auto === 'pull' ? Math.max(1, Math.min(1440, Math.round(+x.pullMin || 10))) : undefined,
    }));
    if (list.length) h.syncs = list; else delete h.syncs;
  }
  return h;
}

// Highlight rules for terminals and the log viewer.
function cleanRules(v) {
  if (!Array.isArray(v)) return [];
  return v.filter((r) => r && typeof r === 'object' && String(r.text || '').trim()).slice(0, 50).map((r) => {
    const text = String(r.text).slice(0, 200);
    if (r.regex) { try { new RegExp(text); } catch { throw new Error(`正则表达式不对：${text.slice(0, 40)}`); } }
    return { text, regex: !!r.regex, color: /^#[0-9a-fA-F]{6}$/.test(r.color || '') ? r.color : '#e5675a' };
  });
}

const DEFAULT_SECURITY = Object.freeze({ enabled: false, idleMinutes: 10, lockOnSystem: true, touchId: true });
function cleanSecurity(value = {}) {
  return {
    enabled: value?.enabled === true,
    idleMinutes: Number.isInteger(value?.idleMinutes) ? Math.min(240, Math.max(1, value.idleMinutes)) : DEFAULT_SECURITY.idleMinutes,
    lockOnSystem: value?.lockOnSystem !== false,
    touchId: value?.touchId !== false,
  };
}

const DEFAULT_MCP_CONFIRMATION = Object.freeze({ trustMinutes: 10, confirmTerminal: true, confirmFiles: true });
const MCP_TRUST_MINUTES = [10, 30, 120, 480, 'exit'];

function cleanMcpConfirmation(value) {
  return {
    trustMinutes: MCP_TRUST_MINUTES.includes(value?.trustMinutes) ? value.trustMinutes : DEFAULT_MCP_CONFIRMATION.trustMinutes,
    confirmTerminal: value?.confirmTerminal !== false,
    confirmFiles: value?.confirmFiles !== false,
  };
}

const MCP_LEVELS = ['read', 'control', 'full'];

function cleanMcp(cur, patch, defaults) {
  const m = { ...defaults, ...cur };
  for (const k of ['enabled', 'requireKey', 'allowProxy', 'allowExec', 'confirm', 'lan', 'allowTerminal', 'allowFiles', 'allowContainers']) if (patch[k] !== undefined) m[k] = !!patch[k];
  for (const k of Object.keys(DEFAULT_MCP_CONFIRMATION)) if (patch[k] !== undefined) m[k] = patch[k];
  Object.assign(m, cleanMcpConfirmation(m));
  if (patch.terminalHosts !== undefined) m.terminalHosts = cleanTermHosts(patch.terminalHosts);
  if (patch.port !== undefined) {
    const p = Math.round(+patch.port);
    if (!(p >= 1024 && p <= 65535)) throw new Error('MCP 端口要在 1024–65535 之间');
    m.port = p;
  }
  if (patch.level !== undefined) { if (!MCP_LEVELS.includes(patch.level)) throw new Error('权限级别不对'); m.level = patch.level; }
  if (m.lan) m.requireKey = true;
  return m;
}

function cleanTermHosts(v) {
  const out = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, ids] of Object.entries(v)) {
    if (typeof k !== 'string' || k.length > 64 || !Array.isArray(ids)) continue;
    const list = [...new Set(ids.filter((x) => typeof x === 'string' && x.length <= 64))].slice(0, 500);
    if (list.length) out[k] = list;
  }
  return out;
}

function cleanTerminalGuard(value) {
  return { pasteConfirm: value?.pasteConfirm !== false, prodGuard: value?.prodGuard !== false };
}

function cleanRateLimit(value, strict = false) {
  if (value === undefined || value === 0) return 0;
  if (Number.isInteger(value) && value >= 64 && value <= 1048576) return value;
  if (strict) throw new Error('传输限速须为 0，或 64–1048576 之间的整数（KB/s）');
  return 0;
}

function validateImagePasteDir(value) {
  if (value === undefined || value === '') return '';
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || value.length > 512 || /[\x00-\x1f\x7f-\x9f\\<>:"|?*]/.test(value)) {
    throw new Error('图片上传子目录无效');
  }
  const dir = value.trim();
  if (dir && dir.split('/').some((part) => !part || part.startsWith(' ') || /[. ]$/.test(part))) {
    throw new Error('图片上传目录须为相对子目录，不能包含 . 或 .. 路径段');
  }
  return dir;
}

function cleanImagePasteSettings(value, strict = false) {
  let imagePasteDir = '';
  try { imagePasteDir = validateImagePasteDir(value?.imagePasteDir); }
  catch (error) { if (strict) throw error; }
  return { imagePaste: value?.imagePaste !== false, imagePasteDir };
}

const PAC_DOMAIN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const PAC_MODES = new Set(['global', 'include', 'exclude']);

function validatePacRule(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 253 || /\s/.test(raw)) throw new Error('PAC 规则须为域名、通配域名、IPv4 地址或 IPv4 网段');
  if (isIP(raw) === 4) return raw;
  const cidr = /^(\d+\.\d+\.\d+\.\d+)\/(0|[1-9]\d?)$/.exec(raw);
  if (cidr && isIP(cidr[1]) === 4 && Number(cidr[2]) <= 32) return raw;
  if (PAC_DOMAIN.test(raw) && !/^\d+(?:\.\d+){3}$/.test(raw)) return raw.toLowerCase();
  throw new Error('PAC 规则须为合法域名、通配域名、IPv4 地址或 IPv4 网段');
}

function cleanPacRules(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 200) throw new Error('PAC 规则须为不超过 200 条的列表');
  const rules = new Set();
  input.forEach((rule, index) => {
    try {
      if (typeof rule === 'string' && !rule.trim()) return;
      rules.add(validatePacRule(typeof rule === 'string' ? rule.trim() : rule));
    } catch (error) { throw new Error(`第 ${index + 1} 条${error.message}`); }
  });
  return [...rules];
}

function cleanPacFields(tunnel, strict) {
  if (tunnel.type === 'dynamic') {
    try {
      const mode = tunnel.pacMode ?? 'global';
      if (!PAC_MODES.has(mode)) throw new Error('PAC 分流模式无效');
      const rules = cleanPacRules(tunnel.pacRules);
      if (mode === 'global') delete tunnel.pacMode; else tunnel.pacMode = mode;
      if (rules.length) tunnel.pacRules = rules; else delete tunnel.pacRules;
      return;
    } catch (error) { if (strict) throw error; }
  }
  delete tunnel.pacMode;
  delete tunnel.pacRules;
}

const tunnelGroupName = (value) => typeof value === 'string' ? [...value.trim()].slice(0, 60).join('') : '';

function cleanTunnelOptions(tunnel, hosts) {
  const group = tunnelGroupName(tunnel.group);
  if (group) tunnel.group = group; else delete tunnel.group;
  if (tunnel.type !== 'local' || !['http', 'https'].includes(tunnel.openScheme)) delete tunnel.openScheme;

  const input = tunnel.viaHostIds ?? [];
  if (!Array.isArray(input) || input.some((id) => id != null && typeof id !== 'string')) throw new Error('中转链无效');
  const ids = input.map((id) => id?.trim()).filter(Boolean);
  if (ids.length > 5) throw new Error('最多可配置 5 台中转主机');
  const seen = new Set([tunnel.hostId]);
  for (const id of ids) {
    if (seen.has(id)) throw new Error('中转链不能包含重复主机或出口主机');
    if (!hosts.some((host) => host.id === id)) throw new Error('中转主机不存在');
    seen.add(id);
  }
  if (ids.length) tunnel.viaHostIds = ids; else delete tunnel.viaHostIds;
  return normalizeTunnelFields(tunnel, true);
}

function validateTunnelBatch(definitions, existing) {
  if (!Array.isArray(definitions) || !definitions.length || definitions.length > 100) throw new Error('每组须包含 1–100 条隧道');
  const group = tunnelGroupName(definitions[0]?.group);
  if (!group) throw new Error('请填写分组名称');
  const ports = new Set(existing.filter((t) => t.type === 'local' || t.type === 'dynamic').map((t) => +t.bindPort));
  for (const def of definitions) {
    if (!def || def.type !== 'local' || tunnelGroupName(def.group) !== group) throw new Error('批量隧道须属于同一分组且均为本地转发');
    for (const port of [def.bindPort, def.destPort]) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口须为 1–65535 的整数');
    }
    if (typeof def.destHost !== 'string' || !def.destHost.trim()) throw new Error('请填写目标地址');
    if (ports.has(def.bindPort)) throw new Error('本机端口重复：' + def.bindPort);
    ports.add(def.bindPort);
  }
}

function validateTunnelList(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 500) throw new Error('每批须包含 1–500 条隧道');
}

const nonEmptyId = (id) => typeof id === 'string' && !!id.trim();
const tunnelPatchFields = new Set(['id', 'group', 'hostId', 'viaHostIds', 'direct', 'autoStart', 'openScheme']);

function expectedTunnelGroup(options) {
  const group = options?.expectedGroup;
  if (group !== undefined && typeof group !== 'string') throw new Error('目标分组名称无效');
  return group;
}

function expectedTunnelScope(options) {
  const hostId = options?.expectedHostId;
  if (hostId !== undefined && !nonEmptyId(hostId)) throw new Error('筛选主机 ID 无效');
  return { group: expectedTunnelGroup(options), hostId };
}

function expectedTunnelRunning(options) {
  const running = options?.expectedRunning;
  if (running !== undefined && typeof running !== 'boolean') throw new Error('筛选运行状态无效');
  return running === true;
}

function checkTunnelScope(tunnel, { group, hostId }) {
  if (group !== undefined && (!tunnel || (tunnel.group || '') !== group)) {
    throw new Error('本组成员已变更，请关闭窗口并重新查看分组。');
  }
  if (hostId !== undefined && tunnel?.hostId !== hostId) {
    throw new Error('筛选范围内的隧道出口已变更，请关闭窗口并重新查看分组。');
  }
}

function mergeTunnelPatches(updates, existing, options) {
  validateTunnelList(updates);
  const scope = expectedTunnelScope(options);
  const byId = new Map(existing.map((tunnel) => [tunnel.id, tunnel]));
  const seen = new Set();
  return Array.from(updates, (patch) => {
    if (!patch || ![null, Object.prototype].includes(Object.getPrototypeOf(patch))) throw new Error('隧道修改项无效');
    const keys = Reflect.ownKeys(patch);
    if (!keys.includes('id') || !nonEmptyId(patch.id)) throw new Error('隧道 ID 无效');
    const current = byId.get(patch.id);
    checkTunnelScope(current, scope);
    if (!current) throw new Error('隧道不存在');
    if (seen.has(patch.id)) throw new Error('隧道 ID 重复');
    seen.add(patch.id);
    if (keys.some((key) => !tunnelPatchFields.has(key))) throw new Error('批量修改包含不支持的隧道字段');
    if (keys.includes('group') && typeof patch.group !== 'string') throw new Error('分组名称无效');
    if (keys.includes('hostId') && !nonEmptyId(patch.hostId)) throw new Error('出口主机无效');
    if (keys.includes('autoStart') && typeof patch.autoStart !== 'boolean') throw new Error('自动启动设置无效');
    if (keys.includes('direct') && typeof patch.direct !== 'boolean') throw new Error('强制直连设置无效');
    if (keys.includes('openScheme') && (current.type !== 'local' || !['', 'http', 'https'].includes(patch.openScheme))) throw new Error('浏览器协议设置无效');
    if (keys.includes('viaHostIds')) {
      if (!Array.isArray(patch.viaHostIds)) throw new Error('中转链无效');
      if (patch.viaHostIds.length > 5) throw new Error('最多可配置 5 台中转主机');
      if (!Array.from(patch.viaHostIds).every(nonEmptyId)) throw new Error('中转链无效');
    }
    return { ...current, ...patch };
  });
}

function normalizeTunnelDeleteIds(ids) {
  validateTunnelList(ids);
  if (!Array.from(ids).every(nonEmptyId)) throw new Error('隧道 ID 无效');
  return new Set(ids);
}

function selectTunnelDeletions(ids, tunnels, options) {
  const scope = expectedTunnelScope(options);
  const byId = new Map(tunnels.map((tunnel) => [tunnel.id, tunnel]));
  return [...normalizeTunnelDeleteIds(ids)].filter((id) => {
    const tunnel = byId.get(id);
    checkTunnelScope(tunnel, scope);
    return !!tunnel;
  });
}

function assertTunnelsStopped(ids, tunnels) {
  const requested = normalizeTunnelDeleteIds(ids);
  for (const { id, status } of tunnels) {
    if (requested.has(id) && ['starting', 'running', 'reconnecting'].includes(status)) {
      throw new Error('本组仍有隧道正在运行，请停止后再删除。');
    }
  }
}

function checkTunnelRunning(tunnel) {
  if (tunnel?.status !== 'running') throw new Error('筛选范围内的隧道运行状态已变更，请关闭窗口并重新查看分组。');
}

function assertTunnelsRunning(ids, tunnels) {
  const requested = normalizeTunnelDeleteIds(ids);
  const byId = new Map(Array.from(tunnels, (tunnel) => [tunnel.id, tunnel]));
  for (const id of requested) checkTunnelRunning(byId.get(id));
}

const tunnelHostLabel = /^[A-Za-z0-9_\u00A1-\u{10FFFF}](?:[A-Za-z0-9_\u00A1-\u{10FFFF}-]*[A-Za-z0-9_\u00A1-\u{10FFFF}])?$/u;

function normalizeTunnelFields(tunnel, strict = false) {
  if (!tunnel || typeof tunnel !== 'object') return tunnel;
  if (tunnel.viaHostIds?.length || tunnel.direct !== true) delete tunnel.direct;
  cleanPacFields(tunnel, strict);
  for (const key of ['bindHost', 'destHost']) {
    if (typeof tunnel[key] !== 'string') continue;
    const host = tunnel[key].trim();
    const inner = host.slice(1, -1);
    tunnel[key] = host.startsWith('[') && host.endsWith(']') && isIP(inner) === 6 ? inner : host;
  }
  return tunnel;
}

function validateTunnelEndpoints(tunnel) {
  const validPort = (port, min) => (typeof port === 'number' || typeof port === 'string' && /^\d+$/.test(port)) &&
    Number.isInteger(+port) && +port >= min && +port <= 65535;
  const reverse = tunnel.type === 'remote' || tunnel.type === 'rdynamic';
  if (!validPort(reverse ? tunnel.bindPort ?? 0 : tunnel.bindPort, reverse ? 0 : 1)) {
    throw new Error(reverse ? '远端端口要在 0–65535 之间' : '本机端口要在 1–65535 之间');
  }
  if (tunnel.type !== 'local' && tunnel.type !== 'remote') return;
  if (!validPort(tunnel.destPort, 1)) throw new Error('目标端口要在 1–65535 之间');
  const host = typeof tunnel.destHost === 'string' ? tunnel.destHost : '';
  if (!host) throw new Error('请填写目标地址');
  if (isIP(host)) return;
  const name = host.replace(/[\u3002\uFF0E\uFF61]/g, '.').replace(/\.$/, '');
  const labels = name.split('.');
  const invalidIpv4 = /^\d+(?:\.\d+){3}$/.test(name) && labels.some((label) => Number(label) > 255);
  if (name.length > 253 || /\s/.test(name) || invalidIpv4 ||
      !labels.every((label) => label.length <= 63 && tunnelHostLabel.test(label))) {
    throw new Error('目标地址无效');
  }
}

function tunnelBatchConfigOptions(updates, options) {
  return { batchRouteIds: updates.map(({ id }) => id), restartRoutes: options?.restartRoutes !== false };
}

function rotationHostFields(host) {
  return {
    id: host.id, host: host.host, port: host.port || 22, username: host.username || '',
    auth: host.auth || 'auto', keyPath: host.keyPath || '', agentPath: host.agentPath || '', jumpHostId: host.jumpHostId || '',
  };
}

function rotationHostUpdate(hosts, change) {
  const { hostId, expected, keyPath, passphrase } = change ?? {};
  // eslint-disable-next-line no-control-regex
  if (typeof keyPath !== 'string' || !/^~\/\.ssh\/[^./\\][^/\\]*$/.test(keyPath) || /[\x00-\x1f\x7f-\x9f]/.test(keyPath) ||
      (passphrase != null && typeof passphrase !== 'string') || !Array.isArray(expected) || !expected.length || expected.length > 6) {
    throw new Error('密钥轮换请求无效');
  }
  const host = hosts.find((item) => item.id === hostId);
  let current = host;
  const seen = new Set();
  for (const fields of expected) {
    if (!current || seen.has(current.id) || !fields ||
        Object.entries(rotationHostFields(current)).some(([key, value]) => fields[key] !== value)) {
      throw new Error('主机或跳板配置已变化，请重新选择');
    }
    seen.add(current.id);
    const jump = current.jumpHostId;
    current = jump ? hosts.find((item) => item.id === jump) : undefined;
    if (jump && !current) throw new Error('主机或跳板配置已变化，请重新选择');
  }
  if (current) throw new Error('主机或跳板配置已变化，请重新选择');
  return { ...host, auth: 'key', keyPath };
}

module.exports = {
  rotationHostFields, rotationHostUpdate,
  newId, cleanStartup, cleanExtras, cleanRules, cleanHostEnvironment, cleanTerminalGuard, cleanTunnelOptions, validateTunnelBatch,
  cleanRateLimit, cleanImagePasteSettings, validateImagePasteDir, validatePacRule, cleanPacRules,
  mergeTunnelPatches, selectTunnelDeletions, normalizeTunnelFields, validateTunnelEndpoints, tunnelBatchConfigOptions,
  expectedTunnelGroup, expectedTunnelScope, expectedTunnelRunning, checkTunnelScope, checkTunnelRunning, assertTunnelsRunning, assertTunnelsStopped,
  DEFAULT_SECURITY, cleanSecurity, DEFAULT_MCP_CONFIRMATION, cleanMcpConfirmation, cleanMcp,
};
