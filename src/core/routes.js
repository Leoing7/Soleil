// @ts-check
'use strict';

// Routing tables and Soleil's own route rules, on the core's own machine ("self") or on a host.
// A rule's route is temporary (gone after a restart) but the rule is kept, so it can be switched on
// again. Switching one on adds the route and, where the system has a firewall that filters by
// network, allows traffic to and from it; switching it off or removing it takes both away.

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { commandOk, commandProblem, serverPlatform } = require('./admin-host');
const { psScript, shScript, errLine, decodeText, psq } = require('./rexec');
const { sudoCmd } = require('./shellfs');
const { parseCidr, contains, parseLinuxRoutes, parseMacRoutes, parseWindowsRoutes, sortRoutes } = require('./route-net');
const { READ, APPLY, POSIX_INFO, WINDOWS_INFO } = require('./route-scripts');

const SELF = 'self';
const PARSE = { Linux: parseLinuxRoutes, Darwin: parseMacRoutes, Windows: parseWindowsRoutes };
const LOCAL_PLATFORM = { darwin: 'Darwin', win32: 'Windows', linux: 'Linux' };
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand'];
const PS_PRELUDE = "$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\ntry { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}\n";
const WIN_RESULT = '\n[Console]::Out.WriteLine($SDOUT)';
const IFACE = /^[^"'`$\\;|&<>]{1,80}$/;
const controlChars = (text) => [...text].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const lastLine = (text) => String(text).trim().split(/\r?\n/).pop() || '';
const canceled = (message) => /canceled by the user|User canceled|\(-128\)|已取消/i.test(message);

/** @param {string} file @param {string[]} args */
function run(file, args, { timeout = 30000, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { encoding: 'buffer', timeout, maxBuffer: 4 << 20, windowsHide: true }, (err, stdout, stderr) => {
      const result = { stdout: decodeText(stdout), stderr: decodeText(stderr) };
      if (!err) return resolve(result.stdout);
      const message = errLine(result) || err.message;
      reject(new Error(canceled(message) ? '已取消' : message));
    });
    if (input) child.stdin?.end(input);
  });
}

const psRun = (body, timeout) => run('powershell.exe', [...PS_ARGS, Buffer.from(`${PS_PRELUDE}try {\n${body}\n} catch { [Console]::Error.WriteLine('ERR ' + $_.Exception.Message); exit 1 }`, 'utf16le').toString('base64')], { timeout });

// This computer (or, for a core on a remote machine, that machine). Changes ask the system for
// administrator rights: macOS shows its password dialog, Windows its UAC prompt.
function localRunner() {
  const platform = LOCAL_PLATFORM[process.platform] || process.platform;
  const root = typeof process.getuid === 'function' && process.getuid() === 0;
  if (platform === 'Windows') {
    return {
      platform,
      read: (script) => psRun(script),
      info: async () => ({ admin: JSON.parse(lastLine(await psRun(WINDOWS_INFO))).admin === true, client: '' }),
      async admin(script, _why, info) {
        if (info.admin) return psRun(script + WIN_RESULT);
        const out = path.join(os.tmpdir(), `sshdeck-route-${crypto.randomUUID()}.txt`);
        const save = (value) => `Set-Content -LiteralPath ${psq(out)} -Encoding UTF8 -Value (${value})`;
        const inner = `${PS_PRELUDE}try {\n${script}\n${save("'OK ' + $SDOUT")}\n} catch { ${save("'ERR ' + $_.Exception.Message")} }`;
        const args = [...PS_ARGS, Buffer.from(inner, 'utf16le').toString('base64')].map(psq).join(',');
        try {
          await psRun(`Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList @(${args})`, 10 * 60_000);
          let text = '';
          try { text = fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '').trim(); } catch { throw new Error('管理员进程没有返回结果'); }
          if (text.startsWith('ERR ')) throw new Error(text.slice(4));
          return text.replace(/^OK /, '');
        } finally { fs.rmSync(out, { force: true }); }
      },
    };
  }
  const sh = (script) => run('/bin/sh', ['-c', script]);
  return {
    platform,
    read: sh,
    info: async () => ({ admin: root, client: '' }),
    async admin(script, why) {
      if (root) return sh(script);
      if (platform === 'Darwin') {
        try {
          return await run('osascript', ['-e', `do shell script "${shScript(script)}" with prompt "Soleil 需要管理员权限来${why}" with administrator privileges`], { timeout: 10 * 60_000 });
        } catch (err) {
          const m = /execution error: ([\s\S]*?)\s*\(-?\d+\)\s*$/.exec(err.message);
          throw new Error(m ? m[1].replace(/^ERR /, '') : err.message);
        }
      }
      return run('pkexec', ['/bin/sh', '-c', script], { timeout: 10 * 60_000 });
    },
  };
}

// A host over SSH. Linux and macOS go through sudo (the usual password prompt); a Windows host must be
// connected with an administrator account, whose OpenSSH sessions are already elevated.
async function remoteRunner(engine, conn, hostId) {
  const platform = await serverPlatform(conn);
  const windows = platform === 'Windows';
  const exec = async (command, options = {}) => {
    const result = await conn.exec(command, { timeoutMs: 30000, maxBytes: 4 * 1024 * 1024, ...options });
    if (!commandOk(result)) throw new Error(errLine(result) || commandProblem(result));
    return result.stdout;
  };
  return {
    platform,
    read: (script) => exec(windows ? psScript(script) : shScript(script)),
    async info() {
      if (windows) {
        const parsed = JSON.parse(lastLine(await exec(psScript(WINDOWS_INFO))));
        return { admin: parsed.admin === true, client: String(parsed.client || '') };
      }
      const [uid = '', client = ''] = (await exec(shScript(POSIX_INFO))).split(/\r?\n/);
      return { admin: uid.trim() === '0', client: client.trim() };
    },
    async admin(script, why, info) {
      if (windows) {
        if (!info.admin) throw new Error('修改 Windows 主机的路由需要以管理员账户连接');
        return exec(psScript(script + WIN_RESULT));
      }
      if (info.admin) return exec(shScript(script));
      const { pw } = await engine.files._sudo(conn, hostId, why);
      return exec(sudoCmd(script), pw ? { input: Buffer.from(`${pw}\n`) } : {});
    },
  };
}

/** A rule as the user typed it -> the checked rule, or an error. */
function validRule(params, platform) {
  const net = parseCidr(params.dest);
  if (!net) throw new Error('目标网段格式不正确，例如 10.8.0.0/24');
  if (net.prefix === 0) throw new Error('不支持修改默认路由');
  let gateway = null;
  if (params.gateway != null && String(params.gateway).trim()) {
    const gw = parseCidr(params.gateway);
    if (!gw || !gw.host || gw.family !== net.family) throw new Error(`网关须为 IPv${net.family} 地址`);
    gateway = gw.addr;
  }
  const iface = params.iface != null && String(params.iface).trim() ? String(params.iface).trim() : null;
  if (iface && (!IFACE.test(iface) || controlChars(iface))) throw new Error('接口名称无效');
  if (!gateway && !iface) throw new Error('请填写网关或选择接口');
  let metric = null;
  if (params.metric != null && String(params.metric).trim() !== '') {
    metric = Number(params.metric);
    if (!Number.isSafeInteger(metric) || metric < 0 || metric > 9999) throw new Error('跃点数须为 0–9999 的整数');
    if (platform === 'Darwin') throw new Error('macOS 不支持设置跃点数');
  }
  const name = String(params.name ?? '').trim().slice(0, 60);
  return { family: net.family, dest: net.cidr, addr: net.addr, host: net.host, gateway, iface, metric, name, firewall: params.firewall !== false };
}

class Routes {
  constructor(engine) {
    this.engine = engine;
    const dir = engine.store?.dir || engine.cfgDir;
    this.file = dir ? path.join(dir, 'routes.json') : null;
    /** @type {any[]} */
    this.rules = [];
    try { const saved = this.file && JSON.parse(fs.readFileSync(this.file, 'utf8')); if (Array.isArray(saved?.rules)) this.rules = saved.rules; } catch {}
    this.queue = Promise.resolve();
  }

  async handle(method, p = {}) {
    if (method === 'routes.list') return this.list(this.machine(p.machine));
    const job = method === 'routes.add' ? () => this.add(p)
      : method === 'routes.enable' || method === 'routes.disable' ? () => this.toggle(p.id, method === 'routes.enable')
        : method === 'routes.remove' ? () => this.remove(p.id) : null;
    if (!job) throw new Error('未知方法：' + method);
    const next = this.queue.then(job, job);
    this.queue = next.catch(() => {});
    return next;
  }

  machine(value) {
    if (value === SELF || (typeof value === 'string' && this.engine.host(value))) return value;
    throw new Error('主机无效');
  }

  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, rules: this.rules }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } finally { fs.rmSync(tmp, { force: true }); }
  }

  async session(machine, fn) {
    if (machine === SELF) return fn(localRunner());
    const conn = await this.engine.pool.acquire(machine, { interactive: true });
    try { return await fn(await remoteRunner(this.engine, conn, machine)); } finally { conn.unref(); }
  }

  async table(runner) {
    const script = READ[runner.platform];
    if (!script) throw new Error('此系统不支持查看路由表');
    return sortRoutes(PARSE[runner.platform](await runner.read(script)));
  }

  async list(machine) {
    return this.session(machine, async (runner) => {
      const routes = await this.table(runner);
      const rules = this.rules.filter((r) => r.machine === machine).map((rule) => ({
        ...rule,
        active: routes.some((row) => row.dest === rule.dest && (!rule.gateway || row.gateway === rule.gateway) && (!rule.iface || row.iface === rule.iface)),
      }));
      return { platform: runner.platform, firewall: runner.platform !== 'Darwin', routes, rules };
    });
  }

  // Switch one rule's route and firewall rules on the machine; throws without changing anything recorded.
  async apply(runner, rule, on) {
    const build = APPLY[runner.platform];
    if (!build) throw new Error('此系统不支持修改路由');
    const info = await runner.info();
    const peer = info.client.split(/\s+/)[0];
    if (peer && contains(rule.dest, peer)) throw new Error(`这条路由覆盖当前 SSH 连接的来源地址 ${peer}，修改后可能断开连接`);
    const out = lastLine(await runner.admin(build(rule, on), on ? '添加路由' : '删除路由', info));
    return { firewall: /^FW$/.test(out) ? 'added' : /^NOFW$/.test(out) ? 'unavailable' : 'skipped' };
  }

  async add(params) {
    const machine = this.machine(params.machine);
    return this.session(machine, async (runner) => {
      const rule = { id: crypto.randomUUID(), machine, ...validRule(params, runner.platform), enabled: true, createdAt: Date.now() };
      if (this.rules.some((r) => r.machine === machine && r.dest === rule.dest && r.gateway === rule.gateway && r.iface === rule.iface)) throw new Error('已有相同的路由规则');
      const result = await this.apply(runner, rule, true);
      this.rules.push(rule);
      this.save();
      return { rule, ...result };
    });
  }

  find(id) {
    const rule = this.rules.find((r) => r.id === id);
    if (!rule) throw new Error('路由规则不存在');
    return rule;
  }

  async toggle(id, on) {
    const rule = this.find(id);
    const result = await this.session(this.machine(rule.machine), (runner) => this.apply(runner, rule, on));
    rule.enabled = on;
    this.save();
    return { rule, ...result };
  }

  async remove(id) {
    const rule = this.find(id);
    // the host itself is gone from the configuration: nothing left to reach, only the record
    if (rule.machine === SELF || this.engine.host(rule.machine)) await this.session(rule.machine, (runner) => this.apply(runner, rule, false));
    this.rules = this.rules.filter((r) => r !== rule);
    this.save();
    return true;
  }
}

module.exports = { Routes, validRule, SELF };
