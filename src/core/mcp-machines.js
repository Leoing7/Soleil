'use strict';
const crypto = require('crypto');
const { LEVELS, LEVEL_NAMES, OUT_MAX, PROXY_TYPES, ToolError } = require('./mcp-policy');
const { requireFeature, observe, statsView } = require('./mcp-observe');

const HOSTS_HINT = '设置 → 智能体接入（MCP）→ 智能体可操作的主机';
const TYPE_LABEL = { local: 'local forward (ssh -L)', remote: 'remote forward (ssh -R)', dynamic: 'SOCKS/HTTP proxy (ssh -D)', rdynamic: 'reverse proxy (ssh -R, proxy on the server)' };
const TYPE_CN = { local: '本地转发 -L', remote: '远程转发 -R', dynamic: '代理 -D', rdynamic: '反向代理（代理开在服务器上）' };
const clip = (s, n = OUT_MAX) => (s && s.length > n ? `${s.slice(0, n)}\n…（截断，共 ${s.length} 字节）` : s || '');

function usage(t, st) {
  const lp = st && st.remotePort ? st.remotePort : t.bindPort;
  const auth = t.proxyUser ? `${t.proxyUser}:<password>@` : '';
  const mode = t.proxyMode || 'mixed';
  const proxies = (host, port) => [
    ...(mode !== 'http' ? [`socks5h://${auth}${host}:${port}`] : []),
    ...(mode !== 'socks' ? [`http://${auth}${host}:${port}`] : []),
  ];
  switch (t.type) {
    case 'local': return { connectTo: `${t.bindHost && t.bindHost !== '0.0.0.0' ? t.bindHost : '127.0.0.1'}:${t.bindPort}`, reaches: `${t.destHost}:${t.destPort} (as seen from the server)` };
    case 'remote': return { onServer: `${t.bindHost || 'localhost'}:${lp}`, reaches: `${t.destHost}:${t.destPort} (as seen from this machine)` };
    case 'dynamic': return { proxy: proxies(t.bindHost && t.bindHost !== '0.0.0.0' ? t.bindHost : '127.0.0.1', t.bindPort), exitsAt: 'the SSH server' };
    case 'rdynamic': return { proxyOnServer: proxies('127.0.0.1', lp), exitsAt: 'this machine' };
    default: return {};
  }
}

module.exports = {
  // ---------- machines ----------
  async _target(machine, ctx) {
    const e = this.engine;
    const m = (machine || '').trim();
    if (!m || /^(local|localhost|本机|this)$/i.test(m)) {
      ctx.machineName = '本机';
      return {
        id: 'local', name: '本机',
        call: (method, params) => e.handle(method, params || {}, null),
        cfg: async () => ({
          hosts: e.config.hosts.map(({ password, passphrase, suPasswords, privateKey, ...h }) => ({ ...h, hasPassword: !!password, hasPassphrase: !!passphrase, suUsers: Object.keys(suPasswords || {}) })),
          tunnels: e.config.tunnels.map(({ proxyPass, ...t }) => ({ ...t, hasProxyPass: !!proxyPass })),
        }),
        op: (name, args) => e.localCfgOp(name, args),
        features: async () => e.features,
      };
    }
    const defs = e.config.remotes || [];
    const lower = m.toLowerCase();
    const def = defs.find((r) => r.id === m) || defs.find((r) => (r.name || '').toLowerCase() === lower);
    if (!def || !e.remotes) {
      throw new ToolError(`没有叫「${m}」的远程机器。现有：本机${defs.length ? '、' + defs.map((r) => r.name || r.id).join('、') : ''}`);
    }
    const call = (method, params) => e.remotes.handle('call', { id: def.id, method, params: params || {} });
    ctx.machineName = def.name || def.id;
    if (ctx.entry) ctx.entry.machine = ctx.machineName;
    const features = async () => ((await e.remotes.link(def.id).connect()).info || {}).features || [];
    return { id: def.id, name: def.name || def.id, call, cfg: () => call('cfg.get', []), op: (name, args) => call(`cfg.${name}`, args), features };
  },

  _find(list, ref, what) {
    const r = String(ref || '').trim();
    const lower = r.toLowerCase();
    const hit = list.find((x) => x.id === r) || list.find((x) => x.alias?.toLowerCase() === lower) || list.find((x) => x.name === r) || list.find((x) => (x.name || '').toLowerCase() === lower)
      || (what === '主机' ? list.find((x) => `${x.username ? x.username + '@' : ''}${x.host}`.toLowerCase() === lower || (x.host || '').toLowerCase() === lower) : null);
    if (!hit) throw new ToolError(`找不到${what}「${r}」。现有：${list.map((x) => x.name || x.id).join('、') || '（没有）'}`);
    return hit;
  },

  _hostView(h, hosts, conns) {
    const jump = h.jumpHostId ? hosts.find((x) => x.id === h.jumpHostId) : null;
    const c = (conns || []).find((x) => x.hostId === h.id);
    return {
      id: h.id, name: h.name, ...(h.alias ? {alias:h.alias} : {}), group: h.group, address: `${h.username ? h.username + '@' : ''}${h.host}:${h.port || 22}`,
      auth: h.auth || 'auto', keyPath: h.keyPath, jumpHost: jump ? jump.name : undefined, keepalive: h.keepalive,
      hasPassword: !!h.hasPassword, hasPassphrase: !!h.hasPassphrase, notes: h.notes,
      connection: c ? c.state : 'idle',
    };
  },

  _tunnelView(t, hosts, states) {
    const st = (states || []).find((x) => x.id === t.id) || {};
    const host = hosts.find((x) => x.id === t.hostId);
    return {
      id: t.id, name: t.name, type: t.type, kind: TYPE_LABEL[t.type], via: host ? host.name : '(deleted host)',
      bindHost: t.bindHost, bindPort: t.bindPort, destHost: t.destHost, destPort: t.destPort,
      proxyMode: PROXY_TYPES.has(t.type) ? t.proxyMode || 'mixed' : undefined,
      proxyUser: t.proxyUser, hasProxyPassword: PROXY_TYPES.has(t.type) ? !!t.hasProxyPass : undefined,
      autoStart: !!t.autoStart, status: st.status || 'stopped', error: st.error || undefined,
      since: st.since ? new Date(st.since).toISOString() : undefined,
      connections: st.stats ? st.stats.active : undefined, bytesUp: st.stats ? st.stats.up : undefined, bytesDown: st.stats ? st.stats.down : undefined,
      use: usage(t, st),
      notes: t.notes,
    };
  },

  // ---------- tools ----------
  async getStatus(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const [cfg, st] = await Promise.all([tg.cfg(), tg.call('state.get')]);
    const by = (s) => (st.tunnels || []).filter((t) => t.status === s).length;
    const o = this.opts;
    const picked = [...this._agentHosts(tg)].map((id) => (cfg.hosts.find((h) => h.id === id) || {}).name).filter(Boolean);
    const out = {
      machine: tg.name,
      tunnels: { total: cfg.tunnels.length, running: by('running'), connecting: by('starting') + by('reconnecting'), error: by('error') },
      hosts: cfg.hosts.length,
      connections: (st.conns || []).map((c) => ({ host: (cfg.hosts.find((h) => h.id === c.hostId) || {}).name || c.hostId, state: c.state })),
      permissions: {
        level: `${o.level} (${LEVEL_NAMES[o.level]})`,
        canStartStopTunnels: LEVELS[o.level] >= 1, canChangeConfig: LEVELS[o.level] >= 2,
        proxies: o.allowProxy, runCommands: o.allowExec,
        terminals: o.allowTerminal ? picked : false,
        fileTransfer: o.allowFiles ? picked : false,
        containers: o.allowContainers ? picked : false,
        userConfirmsChanges: o.confirm,
      },
    };
    if (tg.id === 'local') {
      const remotes = this.engine.remotes ? this.engine.remotes.list() : [];
      out.machines = [{ name: '本机', id: 'local' }, ...(this.engine.config.remotes || []).map((r) => {
        const l = remotes.find((x) => x.id === r.id);
        return { name: r.name || r.id, id: r.id, link: l ? l.status : 'idle' };
      })];
    }
    return out;
  },

  async hostStats(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const h = this._find((await tg.cfg()).hosts, args.host, '主机');
    this._hostOk(tg, h);
    await requireFeature(tg, 'mon.snapshot', '读取主机监控快照');
    const snapshot = await observe(tg, 'mon.snapshot', { hostId: h.id }, '读取主机监控快照');
    this._hostOk(tg, h);
    return { host: h.name, ...statsView(snapshot) };
  },

  async listHosts(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const [cfg, st] = await Promise.all([tg.cfg(), tg.call('state.get')]);
    return { machine: tg.name, hosts: cfg.hosts.map((h) => this._hostView(h, cfg.hosts, st.conns)) };
  },

  async listTunnels(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const [cfg, st] = await Promise.all([tg.cfg(), tg.call('state.get')]);
    let list = cfg.tunnels.map((t) => this._tunnelView(t, cfg.hosts, st.tunnels));
    const f = args.status || 'any';
    if (f !== 'any') list = list.filter((t) => (f === 'running' ? t.status === 'running' : f === 'error' ? t.status === 'error' || t.status === 'reconnecting' : t.status === 'stopped'));
    if (args.history === true) {
      await requireFeature(tg, 'traffic.history', '读取隧道流量历史');
      for (const tunnel of list) {
        const pairs = await Promise.all([['24h', 24], ['7d', 168], ['30d', 720]].map(async ([range, hours]) => {
          const { up, down } = await observe(tg, 'traffic.history', { id: tunnel.id, hours }, '读取隧道流量历史');
          return [range, { up, down }];
        }));
        tunnel.history = Object.fromEntries(pairs);
      }
    }
    return { machine: tg.name, tunnels: list };
  },

  async getLogs(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const logs = await tg.call('logs.get');
    const n = args.limit || 60;
    return logs.slice(-n).map((l) => `${new Date(l.t).toISOString()} ${l.level.toUpperCase()} ${l.msg}`).join('\n') || '(no log lines)';
  },

  async checkPort(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const bindHost = args.bindHost || '127.0.0.1';
    const r = await tg.call('net.checkPort', { host: bindHost, port: args.port });
    const cfg = await tg.cfg();
    const owner = cfg.tunnels.find((t) => (t.type === 'local' || t.type === 'dynamic') && t.bindPort === args.port);
    if (owner) r.usedBy = `tunnel "${owner.name}" (${owner.type})`;
    return { machine: tg.name, bindHost, ...r };
  },

  async _waitTunnel(tg, id) {
    let st = null;
    for (let i = 0; i < 40; i++) {
      st = ((await tg.call('state.get')).tunnels || []).find((x) => x.id === id);
      if (!st || st.status === 'running' || st.status === 'error' || st.status === 'stopped' || (st.status === 'reconnecting' && i > 8)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    return st;
  },

  async startTunnel(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const t = this._find(cfg.tunnels, args.tunnel, '隧道');
    this._proxyAllowed(t.type);
    if (PROXY_TYPES.has(t.type)) {
      await this._confirm(ctx, 'proxy', `启动代理「${t.name}」`, [['类型', TYPE_CN[t.type]], ['端口', String(t.bindPort)], ['经由', (cfg.hosts.find((h) => h.id === t.hostId) || {}).name]],
        { note: t.type === 'rdynamic' ? '服务器上的程序可以通过这台机器上网。' : '本机的程序可以通过服务器上网。' });
    }
    try { await tg.call('tunnel.start', { id: t.id }); } catch (err) { throw new ToolError(`启动失败：${err.message}`); }
    const st = await this._waitTunnel(tg, t.id);
    return this._tunnelView(t, cfg.hosts, st ? [st] : []);
  },

  async stopTunnel(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const t = this._find(cfg.tunnels, args.tunnel, '隧道');
    await tg.call('tunnel.stop', { id: t.id });
    return { stopped: t.name };
  },

  async testHost(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const h = this._find(cfg.hosts, args.host, '主机');
    try {
      if (args.diagnose === true) {
        await requireFeature(tg, 'host.diagnose', '诊断连接');
        return { host: h.name, ...await observe(tg, 'host.diagnose', { id: h.id }, '诊断连接') };
      }
      const r = await tg.call('host.test', { id: h.id });
      return { host: h.name, ok: true, latencyMs: r.ms, uname: r.info };
    } catch (err) { throw new ToolError(`连接 ${h.name} 失败：${err.message}`); }
  },

  _hostInput(args, hosts, base = {}) {
    const def = { ...base };
    for (const k of ['name', 'alias', 'host', 'port', 'username', 'auth', 'keyPath', 'group', 'keepalive', 'notes']) if (args[k] !== undefined) def[k] = args[k];
    if (args.jumpHost !== undefined) {
      if (args.jumpHost === '') delete def.jumpHostId;
      else def.jumpHostId = this._find(hosts, args.jumpHost, '跳板机').id;
    }
    const secrets = {};
    if (args.password !== undefined) secrets.password = args.password;
    if (args.passphrase !== undefined) secrets.passphrase = args.passphrase;
    return { def, secrets };
  },

  _hostLines(def, secrets, hosts) {
    const jump = def.jumpHostId ? (hosts.find((x) => x.id === def.jumpHostId) || {}).name : '';
    return [
      ['名称', def.name || def.host], ['SSH 别名',def.alias], ['地址', `${def.username ? def.username + '@' : ''}${def.host}:${def.port || 22}`],
      ['认证', def.auth || 'auto'], ['密钥文件', def.keyPath], ['跳板机', jump],
      ['密码', secrets.password === undefined ? undefined : secrets.password ? '（设置新密码）' : '（清除）'],
    ];
  },

  async createHost(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const { def, secrets } = this._hostInput(args, cfg.hosts, { auth: 'auto' });
    await this._confirm(ctx, 'change', '添加主机', this._hostLines(def, secrets, cfg.hosts));
    const saved = await tg.op('saveHost', [def, secrets]);
    return { created: this._hostView({ ...saved, hasPassword: !!secrets.password }, [...cfg.hosts, saved], []) };
  },

  async updateHost(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const cur = this._find(cfg.hosts, args.target, '主机');
    const { hasPassword, hasPassphrase, ...base } = cur;
    const { def, secrets } = this._hostInput(args, cfg.hosts, base);
    await this._confirm(ctx, 'change', `修改主机「${cur.name}」`, this._hostLines(def, secrets, cfg.hosts));
    const saved = await tg.op('saveHost', [def, secrets]);
    return { updated: this._hostView({ ...saved, hasPassword: secrets.password !== undefined ? !!secrets.password : hasPassword }, cfg.hosts, []) };
  },

  async deleteHost(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const h = this._find(cfg.hosts, args.host, '主机');
    const tunnels = cfg.tunnels.filter((t) => t.hostId === h.id);
    await this._confirm(ctx, 'change', `删除主机「${h.name}」`, [['地址', `${h.username ? h.username + '@' : ''}${h.host}:${h.port || 22}`], ['一起删除的隧道', tunnels.map((t) => t.name).join('、') || '（无）']], { danger: true });
    await tg.op('deleteHost', [h.id]);
    return { deleted: h.name, tunnelsDeleted: tunnels.map((t) => t.name) };
  },

  _tunnelInput(args, hosts, base = {}) {
    const def = { ...base };
    for (const k of ['name', 'type', 'bindHost', 'bindPort', 'destHost', 'destPort', 'proxyMode', 'proxyUser', 'autoStart', 'notes']) if (args[k] !== undefined) def[k] = args[k];
    if (args.host !== undefined) def.hostId = this._find(hosts, args.host, '主机').id;
    const secrets = {};
    if (args.proxyPass !== undefined) secrets.proxyPass = args.proxyPass;
    return { def, secrets };
  },

  _tunnelLines(def, secrets, hosts) {
    const via = (hosts.find((x) => x.id === def.hostId) || {}).name;
    const here = def.type === 'local' || def.type === 'dynamic';
    const bind = `${def.bindHost || (here ? '127.0.0.1' : 'localhost')}:${def.bindPort}`;
    return [
      ['名称', def.name], ['类型', TYPE_CN[def.type]], ['经由', via],
      [here ? '本机监听' : '服务器上监听', bind],
      ['目标', def.destHost ? `${def.destHost}:${def.destPort}` : undefined],
      ['代理协议', PROXY_TYPES.has(def.type) ? def.proxyMode || 'mixed' : undefined],
      ['代理认证', PROXY_TYPES.has(def.type) ? (def.proxyUser ? `用户 ${def.proxyUser}` : '无') : undefined],
      ['开机自动建立', def.autoStart ? '是' : '否'],
    ];
  },

  async createTunnel(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    this._proxyAllowed(args.type);
    const { def, secrets } = this._tunnelInput(args, cfg.hosts, { autoStart: false });
    if (!def.name) def.name = `${def.type} ${def.bindPort}`;
    let generated = null;
    if (def.type === 'rdynamic' && !def.proxyUser) {
      // a proxy on a shared server must not be open to every user there
      def.proxyUser = 'deck';
      secrets.proxyPass = crypto.randomBytes(9).toString('base64url');
      generated = { proxyUser: def.proxyUser, proxyPass: secrets.proxyPass };
    }
    const exposes = def.bindHost && !/^(127\.0\.0\.1|localhost|::1)$/.test(def.bindHost);
    await this._confirm(ctx, PROXY_TYPES.has(def.type) ? 'proxy' : 'change', `新建${PROXY_TYPES.has(def.type) ? '代理' : '隧道'}${args.start === false ? '' : '并启动'}`, this._tunnelLines(def, secrets, cfg.hosts),
      { danger: exposes, note: exposes ? `监听在 ${def.bindHost}，网络上的其它机器也能连接。` : undefined });
    let saved;
    try { saved = await tg.op('saveTunnel', [def, secrets]); } catch (err) { throw new ToolError(err.message); }
    const out = { created: saved.name, id: saved.id };
    if (generated) out.generatedProxyCredentials = { ...generated, note: 'Shown only once; the user can also copy it in the Soleil window.' };
    if (args.start !== false) {
      try { await tg.call('tunnel.start', { id: saved.id }); } catch (err) { out.startError = err.message; }
      const st = await this._waitTunnel(tg, saved.id);
      out.tunnel = this._tunnelView({ ...saved, hasProxyPass: !!secrets.proxyPass }, cfg.hosts, st ? [st] : []);
    } else {
      out.tunnel = this._tunnelView({ ...saved, hasProxyPass: !!secrets.proxyPass }, cfg.hosts, []);
    }
    return out;
  },

  async updateTunnel(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const cur = this._find(cfg.tunnels, args.target, '隧道');
    const { hasProxyPass, ...base } = cur;
    const { def, secrets } = this._tunnelInput(args, cfg.hosts, base);
    this._proxyAllowed(def.type);
    if (PROXY_TYPES.has(cur.type)) this._proxyAllowed(cur.type);
    await this._confirm(ctx, PROXY_TYPES.has(def.type) ? 'proxy' : 'change', `修改隧道「${cur.name}」`, this._tunnelLines(def, secrets, cfg.hosts));
    let saved;
    try { saved = await tg.op('saveTunnel', [def, secrets]); } catch (err) { throw new ToolError(err.message); }
    const st = ((await tg.call('state.get')).tunnels || []).find((x) => x.id === saved.id);
    return { updated: this._tunnelView({ ...saved, hasProxyPass: secrets.proxyPass !== undefined ? !!secrets.proxyPass : hasProxyPass }, cfg.hosts, st ? [st] : []) };
  },

  async deleteTunnel(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const t = this._find(cfg.tunnels, args.tunnel, '隧道');
    await this._confirm(ctx, 'change', `删除隧道「${t.name}」`, this._tunnelLines(t, {}, cfg.hosts), { danger: true });
    await tg.op('deleteTunnel', [t.id]);
    return { deleted: t.name };
  },

  async runCommand(args, ctx) {
    const tg = await this._target(args.machine, ctx);
    const cfg = await tg.cfg();
    const h = this._find(cfg.hosts, args.host, '主机');
    const timeout = args.timeoutSeconds || 60;
    await this._confirm(ctx, 'exec', `在 ${h.name} 上执行命令`, [['主机', `${h.username ? h.username + '@' : ''}${h.host}:${h.port || 22}`], ['命令', args.command], ['超时', `${timeout} 秒`]],
      { danger: true, note: '命令以这台主机上登录用户的身份运行。请看清楚再允许。' });
    let r;
    try { r = await tg.call('host.exec', { id: h.id, command: args.command, timeout, source: 'mcp', agent: ctx.session.client }); } catch (err) { throw new ToolError(`执行失败：${err.message}`); }
    return { host: h.name, exitCode: r.code, signal: r.signal || undefined, timedOutOrTruncated: r.truncated || undefined, stdout: clip(r.stdout), stderr: clip(r.stderr) };
  },

  // ---------- hosts picked for agents (terminals and files) ----------
  _agentHosts(tg) { return new Set(this.opts.terminalHosts[tg.id] || []); },

  _hostOk(tg, h) {
    if (!this._agentHosts(tg).has(h.id)) {
      throw new ToolError(`主机「${h.name}」不在允许智能体操作的主机里（${HOSTS_HINT}）。`);
    }
  },
};
