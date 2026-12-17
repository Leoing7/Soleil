'use strict';
// Remote machines: deploy this core to a machine reachable over SSH (Linux, macOS or Windows), run
// it there in persistent mode, and relay the GUI's requests and the remote core's events through an
// SSH exec channel. Everything lives under ~/.ssh-deck (%USERPROFILE%\.ssh-deck on Windows),
// including the Node.js runtime Soleil installs when the machine has no usable one.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const log = require('./log');
const { shq, psq, lines, errLine, decodeText, shScript } = require('./rexec');
const rt = require('../shared/noderuntime');
const { destinationExists } = require('./sftp-support');
const {
  Link, RELAY, p, relayCall, relayEnd, relayOpts, sftpXfer, execXfer, PS_EXE, psBody, psCommand,
  PROBE_SH, PROBE_PS, collectFiles, makeBundle, UNPACK_JS, runSh, runCmd, START_VBS, bridgeCommand,
  shStageUpload, shStageDownload, PS_STAGE_UPLOAD, psStageDownload,
} = require('./remote-support');

const MIN_NODE = rt.MIN_NODE;

class Remotes {
  constructor(engine) {
    this.engine = engine;
    this.links = new Map();
    this.platforms = new Map(); // hostId -> { platform, home }, learned by probing
  }

  def(id) {
    const r = (this.engine.config.remotes || []).find((x) => x.id === id);
    if (!r) throw new Error('远程机器不存在');
    return r;
  }

  link(id) {
    const r = this.def(id);
    let l = this.links.get(id);
    if (l && l.hostId !== r.hostId) { l.close(); l = null; }
    if (!l) { l = new Link(this, id, r.hostId); this.links.set(id, l); }
    return l;
  }

  // Config changed: drop links of removed remotes.
  sync() {
    const ids = new Set((this.engine.config.remotes || []).map((r) => r.id));
    for (const [id, l] of this.links) if (!ids.has(id)) { l.close(); this.links.delete(id); }
  }

  list() { return [...this.links.values()].map((l) => l.snapshot()); }
  closeAll() { for (const l of this.links.values()) l.close(); }

  // Which kind of machine a remote is: what we probed, what was saved at deploy time, or the
  // SSH server's version string (Windows' own OpenSSH says "OpenSSH_for_Windows").
  where(id, conn) {
    let r = null;
    try { r = this.def(id); } catch {}
    const hostId = r ? r.hostId : id;
    const known = this.platforms.get(hostId);
    if (known) return known;
    if (r && r.platform) return { platform: r.platform, home: r.home || '' };
    return { platform: conn && /windows/i.test(conn.client._remoteVer || '') ? 'windows' : 'posix', home: '' };
  }

  // true / false, or null when it cannot tell
  async deployedFile(conn, where) {
    const win = where.platform === 'windows';
    let s = null;
    try { s = await conn.sftp(); } catch {}
    if (s) {
      try {
        await p((cb) => s.stat(win ? '.ssh-deck/run.cmd' : '.ssh-deck/run.sh', cb));
        return true;
      } catch (err) { return err.code === 2 ? false : null; }
    }
    try {
      const r = await conn.exec(win ? psCommand(String.raw`if (Test-Path -LiteralPath "$root\run.cmd") { 'HAVE' } else { 'NONE' }`)
        : `sh -c 'if [ -f "$HOME/.ssh-deck/run.sh" ]; then echo HAVE; else echo NONE; fi'`, { timeoutMs: 15000 });
      return /HAVE/.test(r.stdout) ? true : /NONE/.test(r.stdout) ? false : null;
    } catch { return null; }
  }

  async _withConn(hostId, fn) {
    const c = await this.engine.pool.acquire(hostId, { interactive: true });
    try { return await fn(c); } finally { c.unref(); }
  }

  // SFTP when available, else the command channel. SSHDECK_XFER=exec forces the latter (tests).
  async _xfer(c, win) {
    if (process.env.SSHDECK_XFER !== 'exec') {
      try { return sftpXfer(await c.sftp()); } catch (err) {
        log.warn(`${err.code === 'NO_SFTP' ? err.message : `SFTP 不可用（${err.message}）`}，改用 SSH 命令通道传输文件`);
      }
    }
    return execXfer(c, win);
  }

  // Run a PowerShell script; long ones are copied over first (cmd.exe limits a command to 8191 chars).
  async _ps(c, body, timeoutMs = 60000) {
    const cmd = psCommand(body);
    if (cmd.length < 7800) return c.exec(cmd, { timeoutMs });
    const x = await this._xfer(c, true);
    await x.mkdir('.ssh-deck');
    const name = `_task-${crypto.randomBytes(4).toString('hex')}.ps1`;
    await x.write(`.ssh-deck/${name}`, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(psBody(body))]));
    try { return await c.exec(`${PS_EXE} -File .ssh-deck\\${name}`, { timeoutMs }); } finally { await x.unlink(`.ssh-deck/${name}`).catch(() => {}); }
  }

  async _run(hostId, { sh, ps }, timeoutMs = 60000) {
    return this._withConn(hostId, async (c) => {
      const w = await this._platformOf(hostId, c);
      return w.platform === 'windows' ? this._ps(c, ps, timeoutMs) : c.exec(shScript(sh), { timeoutMs });
    });
  }

  async _platformOf(hostId, c) {
    if (this.platforms.has(hostId)) return this.platforms.get(hostId);
    const pr = await this._probeWith(hostId, c);
    return { platform: pr.platform, home: pr.home };
  }

  async _probeWith(hostId, c) {
    const winFirst = /windows/i.test(c.client._remoteVer || '');
    const tries = winFirst ? ['windows', 'posix'] : ['posix', 'windows'];
    let r = null; let platform = null; let fail = '';
    for (const t of tries) {
      const res = t === 'windows' ? await this._ps(c, PROBE_PS, 45000) : await c.exec(shScript(PROBE_SH), { timeoutMs: 30000 });
      const ls = lines(res.stdout);
      if (t === 'windows' ? ls[0] === 'Windows' : (ls.length >= 3 && /^[A-Za-z]/.test(ls[0]) && ls.some((l) => l.startsWith('HOME ')))) { r = res; platform = t; break; }
      fail = fail || errLine(res);
    }
    if (!r) throw new Error(`检测失败：${fail || '无输出'}`);
    const ls = lines(r.stdout);
    const out = {
      platform, os: ls[0] || '', arch: ls[1] || '', home: '', osVersion: '', nodes: [], node: null, runtime: null, libc: null, tools: [],
      installed: null, autostart: false, autostartMode: null, cron: false, status: null,
    };
    for (const l of ls) {
      if (l.startsWith('HOME ')) out.home = l.slice(5);
      else if (l.startsWith('OSVER ')) out.osVersion = l.slice(6);
      else if (l.startsWith('NODE ')) {
        const [, v, ...rest] = l.split(' ');
        const np = rest.join(' ');
        if (v && np && !out.nodes.some((n) => n.path === np)) out.nodes.push({ version: v, path: np });
      } else if (l.startsWith('LIBC ')) { const [, kind, version] = l.split(' '); out.libc = { kind, version: version || '' }; }
      else if (l.startsWith('TOOL ')) out.tools.push(l.slice(5));
      else if (l.startsWith('INSTALLED ')) { try { out.installed = JSON.parse(l.slice(10)); } catch {} }
      else if (l.startsWith('AUTOSTART')) { out.autostart = true; out.autostartMode = out.autostartMode || l.slice(10) || 'cron'; }
      else if (l === 'HASCRON') out.cron = true;
      else if (l.startsWith('STATUS ')) { try { out.status = JSON.parse(l.slice(7)); } catch {} }
    }
    const win = platform === 'windows';
    const rtPath = win ? `${out.home}\\.ssh-deck\\runtime\\node.exe` : `${out.home}/.ssh-deck/runtime/node`;
    for (const n of out.nodes) if (n.path === rtPath || (win && n.path.toLowerCase() === rtPath.toLowerCase())) n.bundled = true;
    out.supported = /^(Linux|Darwin|FreeBSD|Windows)$/.test(out.os);
    const ok = (n) => +n.version.split('.')[0] >= MIN_NODE;
    const sys = out.nodes.filter((n) => !n.bundled && ok(n)).sort((a, b) => rt.cmpVer(b.version, a.version));
    out.node = sys[0] || null;
    out.runtime = out.nodes.find((n) => n.bundled && ok(n)) || null;
    out.target = rt.targetFor(out);
    out.minNode = MIN_NODE;
    out.localBuild = this.engine.build;
    out.localVersion = this.engine.version;
    this.platforms.set(hostId, { platform, home: out.home });
    return out;
  }

  probe(hostId) { return this._withConn(hostId, (c) => this._probeWith(hostId, c)); }

  // Can the machine itself reach a download URL? (for "let it download Node.js by itself")
  async netcheck(hostId, url) {
    if (!/^https?:\/\/[^\s'"]+$/.test(url || '')) throw new Error('地址无效');
    const t0 = Date.now();
    const r = await this._run(hostId, {
      sh: `U=${shq(url)}
if command -v curl >/dev/null 2>&1; then echo "CURL $(curl -s -I -o /dev/null -w '%{http_code}' --connect-timeout 6 --max-time 12 "$U")"
elif command -v wget >/dev/null 2>&1; then if wget -q -T 12 --spider "$U" >/dev/null 2>&1; then echo "WGET 200"; else echo "WGET fail"; fi
else echo NOTOOL; fi`,
      ps: `$u = ${psq(url)}
try {
  if (Get-Command curl.exe -ErrorAction SilentlyContinue) { $c = & curl.exe -s -I -o NUL -w '%{http_code}' --connect-timeout 6 --max-time 12 $u; "CURL $c" }
  else { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072; $x = Invoke-WebRequest -UseBasicParsing -Method Head -Uri $u -TimeoutSec 12; "IWR " + [int]$x.StatusCode }
} catch { "FAIL " + $_.Exception.Message }`,
    }, 30000);
    const line = lines(r.stdout).find((l) => /^(CURL|WGET|IWR|FAIL|NOTOOL)/.test(l)) || '';
    const code = Number((line.match(/^(?:CURL|WGET|IWR) (\d{3})/) || [])[1]) || 0;
    const ok = code >= 200 && code < 400;
    return {
      ok, code, ms: Date.now() - t0,
      error: ok ? null : (line === 'NOTOOL' ? '缺少 curl 或 wget'
        : /^(CURL|WGET) /.test(line) ? (code ? `下载源返回 ${code}` : '无法连接下载源')
          : (line.replace(/^(IWR|FAIL) ?/, '') || errLine(r) || '无法连接下载源')).slice(0, 200),
    };
  }

  _progress(hostId, step, done = 0, total = 0, note = '') {
    this.engine.emitEvent('remote.progress', { hostId, step, done, total, note });
  }

  // runtime: { mode: 'system', path } | { mode: 'bundled' } | { mode: 'upload', file } (a node .gz
  //   from the local cache) | { mode: 'download', base, version, sha256 } (the machine fetches it)
  async deploy(hostId, { runtime = {}, nodePath } = {}) {
    this._progress(hostId, 'probe');
    const pr = await this.probe(hostId);
    if (!pr.supported) throw new Error(`不支持该系统（${pr.os || '未知'}），仅支持 Linux、macOS、Windows`);
    const win = pr.platform === 'windows';
    // keep (an update): the Node.js Soleil installed there if any, else the system one
    let mode = runtime.mode === 'keep' ? (pr.runtime ? 'bundled' : (pr.node ? 'system' : null))
      : runtime.mode || (nodePath ? 'system' : (pr.node ? 'system' : (pr.runtime ? 'bundled' : null)));
    let node = null;
    if (mode === 'system') {
      node = runtime.path || nodePath || (pr.node && pr.node.path);
      if (node && pr.runtime && node === pr.runtime.path) mode = 'bundled';
    } else if (mode === 'bundled' && !pr.runtime) throw new Error('未安装内置 Node.js');
    if (!mode || (mode === 'system' && !node)) {
      const found = pr.nodes.length ? `（现有：${pr.nodes.map((n) => n.version).join('、')}）` : '';
      throw Object.assign(new Error(`缺少 Node.js ${MIN_NODE}+${found}，可选择自动安装`), { code: 'NO_NODE' });
    }
    const target = pr.target || {};
    if ((mode === 'upload' || mode === 'download') && target.error) throw new Error(target.error);
    if (mode === 'upload' && !(runtime.file && fs.existsSync(runtime.file))) throw new Error('本机缓存中无待上传的 Node.js，请重新下载');
    if (mode === 'download') {
      if (!runtime.base) throw new Error('未指定下载源');
      if (!win && !pr.tools.includes('curl') && !pr.tools.includes('wget')) throw new Error('缺少 curl 或 wget，无法自行下载，请改用「本机下载后上传」');
      if (!win && !pr.tools.includes('tar')) throw new Error('缺少 tar，无法自行解压，请改用「本机下载后上传」');
    }
    const bundled = mode !== 'system';
    if (bundled) node = win ? `${pr.home}\\.ssh-deck\\runtime\\node.exe` : `${pr.home}/.ssh-deck/runtime/node`;

    const t0 = Date.now();
    const bundle = makeBundle(this.engine.build, this.engine.version);
    const tmp = path.join(os.tmpdir(), `ssh-deck-bundle-${crypto.randomBytes(4).toString('hex')}.gz`);
    fs.writeFileSync(tmp, bundle);
    let rawTmp = null;
    let staged = null;
    // The links to this host go away while the remote core restarts.
    for (const l of this.links.values()) if (l.hostId === hostId) l.close();
    const c = await this.engine.pool.acquire(hostId, { interactive: true });
    try {
      const pre = win
        ? await this._ps(c, `New-Item -ItemType Directory -Force -Path $root, "$root\\runtime" | Out-Null; 'OK'`, 30000)
        : await c.exec(shScript('mkdir -p "$HOME/.ssh-deck/runtime" && chmod 700 "$HOME/.ssh-deck" && echo OK'), { timeoutMs: 20000 });
      if (!/OK/.test(pre.stdout)) throw new Error(`无法创建 .ssh-deck 目录：${errLine(pre)}`);
      let x = null;
      const xfer = async () => x || (x = await this._xfer(c, win));
      const note = () => (x && x.via === 'exec' ? '经 SSH 命令通道（无 SFTP）' : '');
      const put = async (local, remote, step) => {
        await xfer();
        let last = 0;
        this._progress(hostId, step, 0, fs.statSync(local).size, note());
        await x.put(local, remote, (done, total) => {
          const now = Date.now();
          if (now - last > 200) { last = now; this._progress(hostId, step, done, total, note()); }
        });
      };

      // 1. Node.js: get a tested binary next to the old one while the old core still runs.
      if (mode === 'upload') {
        const gz = win || pr.tools.includes('gzip');
        let src = runtime.file;
        if (!gz) { // no gzip over there: send it uncompressed
          rawTmp = path.join(os.tmpdir(), `ssh-deck-node-${crypto.randomBytes(4).toString('hex')}`);
          await pipeline(fs.createReadStream(runtime.file), zlib.createGunzip(), fs.createWriteStream(rawTmp));
          src = rawTmp;
        }
        await put(src, win ? '.ssh-deck/runtime/node.gz' : (gz ? '.ssh-deck/runtime/node.gz' : '.ssh-deck/runtime/node.new'), 'runtime-upload');
        this._progress(hostId, 'runtime-check');
        const r = win ? await this._ps(c, PS_STAGE_UPLOAD, 180000) : await c.exec(shScript(shStageUpload(gz)), { timeoutMs: 180000 });
        staged = (r.stdout.match(/STAGED (\S+)/) || [])[1];
        if (!staged) throw new Error(`安装 Node.js 失败：${errLine(r)}`);
      } else if (mode === 'download') {
        this._progress(hostId, 'runtime-download');
        const d = { base: runtime.base, version: runtime.version, sha256: runtime.sha256, key: target.key, line: target.line, indexKey: target.indexKey };
        const r = win ? await this._ps(c, psStageDownload(d), 900000) : await c.exec(shScript(shStageDownload(d)), { timeoutMs: 900000 });
        staged = (r.stdout.match(/STAGED (\S+)/) || [])[1];
        if (!staged) throw new Error(`远程下载 Node.js 失败：${errLine(r)}`);
      }

      // 2. App files and launcher.
      this._progress(hostId, 'app-upload', 0, bundle.length);
      await put(tmp, '.ssh-deck/bundle.json.gz', 'app-upload');
      await x.write('.ssh-deck/unpack.js', UNPACK_JS);
      if (win) {
        await x.write('.ssh-deck/run.cmd.new', runCmd(node, bundled, pr.home));
        await x.write('.ssh-deck/start.vbs.new', START_VBS);
      } else await x.write('.ssh-deck/run.sh.new', runSh(node, bundled), 0o755);

      // 3. Stop the old core, swap everything in.
      this._progress(hostId, 'install');
      const r = win
        ? await this._ps(c, `$staged = ${staged ? '$true' : '$false'}; $node = ${psq(node)}` + String.raw`
if (Test-Path -LiteralPath "$root\run.cmd") { & "$root\run.cmd" stop | Out-Null }
$null = Stop-Leftovers
if ($staged) { Move-Item -Force -LiteralPath "$root\runtime\node-new.exe" -Destination "$root\runtime\node.exe" }
$u = & $node "$root\unpack.js"
if ($LASTEXITCODE -ne 0) { throw ('解包失败：' + ($u -join ' ')) }
$u
Move-Item -Force -LiteralPath "$root\run.cmd.new" -Destination "$root\run.cmd"
Move-Item -Force -LiteralPath "$root\start.vbs.new" -Destination "$root\start.vbs"`, 180000)
        : await c.exec(shScript(`set -e
cd "$HOME/.ssh-deck"
[ -f run.sh ] && sh run.sh stop >/dev/null 2>&1 || true
${staged ? 'mv -f runtime/node.new runtime/node' : ''}
${shq(node)} unpack.js
mv -f run.sh.new run.sh
chmod 755 run.sh
`), { timeoutMs: 120000 });
      if (!/UNPACKED/.test(r.stdout)) throw new Error(`部署失败：${errLine(r)}`);
    } finally {
      c.unref();
      try { fs.unlinkSync(tmp); } catch {}
      if (rawTmp) { try { fs.unlinkSync(rawTmp); } catch {} }
    }
    const nodeVersion = staged || (bundled ? pr.runtime && pr.runtime.version : (pr.nodes.find((n) => n.path === node) || {}).version) || '';
    this._progress(hostId, 'done');
    log.info(`已部署到 ${this.engine.host(hostId)?.name || hostId}（${pr.os}，Node ${nodeVersion}${staged ? '，已安装 Node.js' : ''}，用时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒）`);
    return { build: this.engine.build, version: this.engine.version, node, nodeVersion, bundled, installedRuntime: !!staged, bytes: bundle.length, platform: pr.platform, home: pr.home, os: pr.os };
  }

  async stop(hostId) {
    for (const l of this.links.values()) if (l.hostId === hostId) l.close();
    const r = await this._run(hostId, {
      sh: '[ -f "$HOME/.ssh-deck/run.sh" ] && sh "$HOME/.ssh-deck/run.sh" stop || echo "not installed"',
      ps: String.raw`if (Test-Path -LiteralPath "$root\run.cmd") { $o = & "$root\run.cmd" stop; $null = Stop-Leftovers; ($o -join ' ') } else { 'not installed' }`,
    });
    return r.stdout.trim();
  }

  // Returns { on, mode }: mode is 'cron' (Linux/macOS), 'task' (Windows scheduled task at boot,
  // needs an administrator account) or 'run' (Windows Run key: starts when the user logs on).
  async autostart(hostId, on) {
    const line = '@reboot sh "$HOME/.ssh-deck/run.sh" start >/dev/null 2>&1';
    const r = await this._run(hostId, {
      sh: `command -v crontab >/dev/null 2>&1 || { echo "ERR 缺少 crontab" >&2; exit 3; }
TMP=$(mktemp)
crontab -l 2>/dev/null | grep -v 'ssh-deck/run.sh' > "$TMP" || true
${on ? `echo '${line}' >> "$TMP"` : ''}
crontab "$TMP"
rm -f "$TMP"
crontab -l 2>/dev/null | grep -q 'ssh-deck/run.sh' && echo "ON cron" || echo OFF
`,
      ps: `$on = ${on ? '$true' : '$false'}` + String.raw`
try { Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction Stop } catch {}
try { Remove-ItemProperty -Path $runKey -Name $task -ErrorAction Stop } catch {}
if (-not $on) { 'OFF'; return }
$mode = $null
try {
  $a = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument ('/d /c "' + $root + '\run.cmd" start') -WorkingDirectory $root
  $t = New-ScheduledTaskTrigger -AtStartup
  $p = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType S4U -RunLevel Limited
  $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
  Register-ScheduledTask -TaskName $task -Action $a -Trigger $t -Principal $p -Settings $s -Force -ErrorAction Stop | Out-Null
  $mode = 'task'
} catch {}
if (-not $mode) { Set-ItemProperty -Path $runKey -Name $task -Value ('wscript.exe //B //Nologo "' + $root + '\start.vbs"'); $mode = 'run' }
"ON $mode"`,
    });
    const m = r.stdout.match(/(?:^|\n)\s*(ON (\w+)|OFF)/);
    if (!m) throw new Error(errLine(r) || '修改开机自启失败');
    return { on: !!m[2], mode: m[2] || null };
  }

  async uninstall(hostId) {
    for (const l of this.links.values()) if (l.hostId === hostId) l.close();
    const r = await this._run(hostId, {
      sh: `[ -f "$HOME/.ssh-deck/run.sh" ] && sh "$HOME/.ssh-deck/run.sh" stop >/dev/null 2>&1
if command -v crontab >/dev/null 2>&1 && crontab -l 2>/dev/null | grep -q 'ssh-deck/run.sh'; then
  TMP=$(mktemp); crontab -l 2>/dev/null | grep -v 'ssh-deck/run.sh' > "$TMP" || true; crontab "$TMP"; rm -f "$TMP"
fi
rm -rf "$HOME/.ssh-deck" && echo REMOVED`,
      ps: String.raw`if (Test-Path -LiteralPath "$root\run.cmd") { & "$root\run.cmd" stop | Out-Null }
$null = Stop-Leftovers
try { Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction Stop } catch {}
try { Remove-ItemProperty -Path $runKey -Name $task -ErrorAction Stop } catch {}
for ($i = 0; $i -lt 5 -and (Test-Path -LiteralPath $root); $i++) {
  try { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction Stop } catch { if ($i -eq 4) { throw } ; $null = Stop-Leftovers; Start-Sleep -Seconds 1 }
}
'REMOVED'`,
    }, 90000);
    if (!/REMOVED/.test(r.stdout)) throw new Error(errLine(r) || '删除 .ssh-deck 失败');
    this.platforms.delete(hostId);
    return true;
  }

  // ---- files between this computer and a host only a remote machine reaches ----
  // Two legs: this computer <-> the remote machine (SFTP or SSH commands, into a folder the remote
  // core hands out under its data directory), then the remote core <-> its host. One job here
  // shows the whole transfer; the remote core's own job for the second leg is marked as a relay.
  async _relayStart(id, hostId, kind, names, who = {}) {
    const def = this.def(id);
    const link = await this.link(id).connect();
    if (!(link.info.features || []).includes('xfer')) {
      throw new Error(`${def.name} 上的后台版本较旧（${link.info.version}），不支持与本机互传文件，请先更新`);
    }
    if (who.noClobber && !(link.info.features || []).includes('sftp.exclusiveUpload')) {
      throw new Error('请更新远程后台后再上传剪贴板图片');
    }
    const rcfg = await link.call('cfg.get', [], RELAY.callMs);
    const host = (rcfg.hosts || []).find((x) => x.id === hostId);
    if (!host) throw new Error(`${def.name} 上没有这台主机`);
    const prep = await link.call('xfer.prepare', {}, RELAY.callMs);
    const files = this.engine.files;
    const vname = def.name || def.id;
    const label = `${kind === 'upload' ? '上传' : '下载'} ${names.length === 1 ? names[0] : `${names.length} 项`}（经 ${vname}）`;
    const job = files._job(kind, hostId, label, { names, source: who.source, agent: who.agent });
    Object.assign(job, { via: id, viaName: vname, hostName: host.name || host.host, phase: 1 });
    return { def, link, job, prep, files };
  }

  // Follow a job of the remote core until it ends; onProgress(remoteJob) on the way. A dropped or
  // silent link is retried; after RELAY.lostMs without an answer the error is marked `unsettled`
  // (the remote job may still be using the relay folder).
  async _followRemote(link, rid, job, onProgress) {
    let lastSeen = Date.now();
    let wait = 400;
    for (;;) {
      await new Promise((r) => setTimeout(r, wait));
      if (job.cancelled) { link.call('sftp.cancel', { id: rid }, RELAY.callMs).catch(() => {}); }
      let st;
      try {
        st = await link.call('state.get', {}, RELAY.callMs);
      } catch (err) {
        if (err.lost && Date.now() - lastSeen < RELAY.lostMs) { wait = 2000; continue; }
        throw Object.assign(new Error(`无法获知远程传输状态：${err.message}`), { unsettled: true });
      }
      lastSeen = Date.now();
      wait = 400;
      const rj = (st.jobs || []).find((x) => x.id === rid);
      if (!rj) throw new Error('远程传输任务已丢失');
      onProgress(rj);
      if (rj.status !== 'running') {
        if (rj.status === 'done') return rj;
        if (rj.conflict) throw destinationExists();
        throw new Error(rj.status === 'cancelled' ? '已取消' : rj.error || '远程传输失败');
      }
    }
  }

  async _followLocal(sid, job, onProgress) {
    const files = this.engine.files;
    const timer = setInterval(() => {
      const sj = files.job(sid);
      if (!sj) return;
      if (job.cancelled) files.cancel(sid);
      onProgress(sj);
    }, 250);
    try {
      const sj = await files.wait(sid);
      onProgress(sj);
      if (sj.status !== 'done') throw new Error(sj.status === 'cancelled' ? '已取消' : sj.error || '传输失败');
      return sj;
    } finally { clearInterval(timer); }
  }
  // source / agent: started by an agent over MCP (see Files._job)
  // opts (sudo, verify, pack) apply on the host's side, the leg the remote machine runs
  relayUpload(id, { hostId, paths, remoteDir, source, agent, opts = {} }) {
    const names = (paths || []).map((x) => path.basename(x));
    if (!names.length) throw new Error('没有要上传的文件');
    return this._relayStart(id, hostId, 'upload', names, { source, agent, noClobber: opts.noClobber === true }).then(({ def, link, job, prep, files }) => {
      const run = async () => {
        if (opts.archiveRoute && !(link.info.features || []).includes('sftp.agentArchive')) throw new Error('请先更新远程机器上的 Soleil，再打包中转传输');
        let size = 0;
        const sub = files.upload(def.hostId, paths, prep.path, { hidden: true, noClobber: opts.noClobber === true, integrity: opts.bridgeIntegrity?.(def.hostId, prep.path.replace(/\/?$/, '/') + names[0]) });
        await this._followLocal(sub.id, job, (sj) => {
          size = sj.total;
          job.total = sj.total * 2; job.files = sj.files; job.done = sj.done; job.filesDone = 0; job.current = sj.current;
          files._progress(job);
        });
        if (job.cancelled) throw new Error('已取消');
        job.phase = 2;
        const { id: rid } = await relayCall(link, opts.archiveRoute ? 'sftp.agentArchive' : 'sftp.upload', { hostId, paths: names.map((n) => `${prep.dir}${prep.sep}${n}`), remoteDir, relay: true, noClobber: opts.noClobber === true, ...relayOpts(opts), ...(opts.archiveRoute ? { direction: 'upload', expectedRoute: opts.archiveRoute, agent } : {}) });
        await this._followRemote(link, rid, job, (rj) => {
          job.done = size + rj.done; job.filesDone = rj.filesDone; job.current = rj.current;
          files._progress(job);
        });
        job.done = job.total;
      };
      relayEnd(run(), link, prep, job, files);
      log.info(`经 ${def.name || def.id} 上传 ${names.join('、').slice(0, 200)}`);
      return { id: job.id };
    });
  }
  relayDownload(id, { hostId, paths, localDir, source, agent, opts = {} }) {
    const names = (paths || []).map((x) => path.posix.basename(x));
    if (!names.length) throw new Error('没有要下载的文件');
    return this._relayStart(id, hostId, 'download', names, { source, agent }).then(({ def, link, job, prep, files }) => {
      job.localDir = localDir;
      const run = async () => {
        if (opts.archiveRoute && !(link.info.features || []).includes('sftp.agentArchive')) throw new Error('请先更新远程机器上的 Soleil，再打包中转传输');
        let size = 0;
        const { id: rid } = await relayCall(link, opts.archiveRoute ? 'sftp.agentArchive' : 'sftp.download', { hostId, paths, localDir: prep.dir, relay: true, ...relayOpts(opts), ...(opts.archiveRoute ? { direction: 'download', expectedRoute: opts.archiveRoute, agent } : {}) });
        await this._followRemote(link, rid, job, (rj) => {
          size = rj.total;
          job.total = rj.total * 2; job.files = rj.files; job.done = rj.done; job.current = rj.current;
          files._progress(job);
        });
        job.phase = 2;
        const sub = files.download(def.hostId, names.map((n) => `${prep.path}/${n}`), localDir, { hidden: true, integrity: opts.bridgeIntegrity?.(def.hostId, prep.path.replace(/\/?$/, '/') + names[0]) });
        await this._followLocal(sub.id, job, (sj) => {
          job.done = size + sj.done; job.filesDone = sj.filesDone; job.current = sj.current;
          files._progress(job);
        });
        job.localTarget = files.job(sub.id)?.localTarget;
        job.done = job.total;
      };
      relayEnd(run(), link, prep, job, files);
      log.info(`经 ${def.name || def.id} 下载 ${names.join('、').slice(0, 200)}`);
      return { id: job.id };
    });
  }

  async handle(name, prm = {}, peer = undefined) {
    switch (name) {
      case 'list': return this.list();
      // from the window: never marked as an agent's
      case 'relayUpload': return this.relayUpload(prm.id, { hostId: prm.hostId, paths: prm.paths, remoteDir: prm.remoteDir, opts: prm });
      case 'relayDownload': return this.relayDownload(prm.id, { hostId: prm.hostId, paths: prm.paths, localDir: prm.localDir, opts: prm });
      case 'probe': return this.probe(prm.hostId);
      case 'netcheck': return this.netcheck(prm.hostId, prm.url);
      case 'deploy': return this.deploy(prm.hostId, prm);
      case 'connect': return (await this.link(prm.id).connect()).snapshot();
      case 'disconnect': { const l = this.links.get(prm.id); if (l) l.close(); return true; }
      case 'call': {
        const link = this.link(prm.id);
        return prm.method === 'keys.rotate' ? link.rotate(prm.params, peer) : link.call(prm.method, prm.params);
      }
      case 'stop': return this.stop(prm.hostId);
      case 'autostart': return this.autostart(prm.hostId, !!prm.on);
      case 'uninstall': return this.uninstall(prm.hostId);
      default: throw new Error(`未知方法 remote.${name}`);
    }
  }
}

module.exports = { Remotes, RELAY, collectFiles, makeBundle, runCmd, bridgeCommand, decodeText, psCommand, PROBE_PS };
