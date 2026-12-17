'use strict';
// Background jobs: commands started detached on a host (they keep running after Soleil
// disconnects), each with its own folder ~/.ssh-deck-jobs/<id>/ holding the command, its output
// (log), process id and exit code. Only jobs started here are listed or stopped.
const { shq, shScript, psScript, psq } = require('./rexec');
const { detect } = require('./shellfs');

const ID = /^\d{8}-\d{6}-[a-z0-9]{4}$/;
const DIR = '.ssh-deck-jobs';
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const unb64 = (s) => { try { return Buffer.from(String(s || ''), 'base64').toString('utf8'); } catch { return ''; } };

function newId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
}

const POSIX_START = (id, cmd, cwd, name) => `d="$HOME/${DIR}/${id}"
mkdir -p "$d" || exit 1
printf %s ${shq(b64(cmd))} | base64 -d > "$d/cmd"
printf %s ${shq(name)} > "$d/name"
cwd=${shq(cwd || '')}
[ -n "$cwd" ] || cwd="$HOME"
case "$cwd" in "~"|"~/"*) cwd="$HOME\${cwd#\\~}";; esac
[ -d "$cwd" ] || { echo "ERR 目录不存在：$cwd"; exit 1; }
printf %s "$cwd" > "$d/cwd"
date +%s > "$d/started"
sh_=\${SHELL:-/bin/sh}
case "$sh_" in *bash|*zsh) run="$sh_ -l";; *) run=sh;; esac
ss=; command -v setsid >/dev/null 2>&1 && ss=setsid
cd "$cwd" || exit 1
# a bare command (not a list) is backgrounded, so nothing keeps this channel's output open
nohup $ss sh -c '$1 "$2/cmd" > "$2/log" 2>&1; echo $? > "$2/exit"; date +%s > "$2/ended"' sh "$run" "$d" </dev/null >/dev/null 2>&1 &
echo $! > "$d/pid"
[ -n "$ss" ] && echo group > "$d/kill"
echo "PID $!"`;

const POSIX_LIST = `cd "$HOME/${DIR}" 2>/dev/null || exit 0
for d in */; do
  d=\${d%/}
  [ -f "$d/started" ] || continue
  pid=$(cat "$d/pid" 2>/dev/null); run=0
  [ ! -f "$d/exit" ] && [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && run=1
  sz=$(wc -c < "$d/log" 2>/dev/null | tr -d ' ')
  printf 'J %s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$d" "$(head -c 300 "$d/name" 2>/dev/null | base64 | tr -d '\\n')" "$(cat "$d/started")" "$(cat "$d/ended" 2>/dev/null)" "$(cat "$d/exit" 2>/dev/null)" "$pid" "$run" "\${sz:-0}" "$(head -c 2000 "$d/cmd" | base64 | tr -d '\\n')" "$(cat "$d/cwd" 2>/dev/null | base64 | tr -d '\\n')"
done`;

const WIN_START = (id, cmd, cwd, name) => `
$d = Join-Path $HOME (Join-Path '${DIR}' '${id}')
New-Item -ItemType Directory -Force -Path $d | Out-Null
$cwd = ${psq(cwd || '')}
if (-not $cwd) { $cwd = $HOME }
if (-not (Test-Path -LiteralPath $cwd -PathType Container)) { throw "目录不存在：$cwd" }
$u = New-Object System.Text.UTF8Encoding $false
[IO.File]::WriteAllText((Join-Path $d 'name'), ${psq(name)}, $u)
[IO.File]::WriteAllText((Join-Path $d 'cwd'), $cwd, $u)
[IO.File]::WriteAllText((Join-Path $d 'started'), [string][DateTimeOffset]::UtcNow.ToUnixTimeSeconds(), $u)
$c = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(cmd)}'))
[IO.File]::WriteAllText((Join-Path $d 'cmd'), $c, $u)
[IO.File]::WriteAllText((Join-Path $d 'cmd.bat'), "@echo off\`r\`nchcp 65001 >nul\`r\`ncd /d \`"$cwd\`"\`r\`n$c\`r\`n", $u)
$run = "@echo off\`r\`ncall \`"$d\\cmd.bat\`" > \`"$d\\log\`" 2>&1\`r\`n>\`"$d\\exit\`" echo %errorlevel%\`r\`npowershell -NoProfile -Command \`"[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()\`" > \`"$d\\ended\`"\`r\`n"
[IO.File]::WriteAllText((Join-Path $d 'run.bat'), $run, $u)
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "cmd.exe /c \`"\`"$d\\run.bat\`"\`""; CurrentDirectory = $cwd }
if ($r.ReturnValue -ne 0) { throw "启动失败（$($r.ReturnValue)）" }
[IO.File]::WriteAllText((Join-Path $d 'pid'), [string]$r.ProcessId, $u)
[Console]::Out.WriteLine('PID ' + $r.ProcessId)`;

const WIN_LIST = `
$root = Join-Path $HOME '${DIR}'
if (-not (Test-Path -LiteralPath $root)) { return }
$rd = { param($f) $p = Join-Path $d.FullName $f; if (Test-Path -LiteralPath $p) { ([IO.File]::ReadAllText($p)).Trim() } else { '' } }
foreach ($d in Get-ChildItem -LiteralPath $root -Directory) {
  if (-not (Test-Path -LiteralPath (Join-Path $d.FullName 'started'))) { continue }
  $pid_ = & $rd 'pid'; $ex = & $rd 'exit'; $run = 0
  if (-not $ex -and $pid_ -and (Get-Process -Id ([int]$pid_) -ErrorAction SilentlyContinue)) { $run = 1 }
  $lp = Join-Path $d.FullName 'log'; $sz = 0; if (Test-Path -LiteralPath $lp) { $sz = (Get-Item -LiteralPath $lp).Length }
  $cmd = & $rd 'cmd'; if ($cmd.Length -gt 2000) { $cmd = $cmd.Substring(0, 2000) }
  [Console]::Out.WriteLine('J ' + (@($d.Name, (B64 (& $rd 'name')), (& $rd 'started'), (& $rd 'ended'), $ex, $pid_, $run, $sz, (B64 $cmd), (B64 (& $rd 'cwd'))) -join "\`t"))
}`;

function parseList(out) {
  const jobs = [];
  for (const l of String(out).split(/\r?\n/)) {
    if (!l.startsWith('J ')) continue;
    const t = l.slice(2).split('\t');
    if (!ID.test(t[0])) continue;
    jobs.push({
      id: t[0], name: unb64(t[1]), started: +t[2] || 0, ended: +t[3] || 0, exit: t[4] === '' || t[4] == null ? null : +t[4],
      pid: +t[5] || null, running: t[6] === '1', logSize: +t[7] || 0, cmd: unb64(t[8]), cwd: unb64(t[9]),
    });
  }
  return jobs.sort((a, b) => b.started - a.started);
}

class BgJobs {
  constructor(engine) { this.engine = engine; }

  async _with(hostId, fn) {
    const c = await this.engine.pool.acquire(hostId, { interactive: true });
    try { return await fn(c, await detect(c)); } finally { c.unref(); }
  }

  _record(hostId, text) { if (this.engine.activity) this.engine.activity.add({ kind: 'cmd', hostId, text, source: 'job' }); }

  async start(hostId, { cmd, cwd, name } = {}) {
    const command = String(cmd || '').trim();
    if (!command) throw new Error('请填写要运行的命令');
    if (command.length > 20000) throw new Error('命令过长');
    const id = newId();
    const label = String(name || '').trim().slice(0, 100) || command.split('\n')[0].slice(0, 60);
    const r = await this._with(hostId, (c, kind) => c.exec(kind === 'windows' ? psScript(WIN_START(id, command, cwd, label)) : shScript(POSIX_START(id, command, cwd, label)), { timeoutMs: 60000 }));
    const m = `${r.stdout}`.match(/PID (\d+)/);
    if (!m) {
      const e = `${r.stdout}\n${r.stderr}`.match(/ERR64 ([A-Za-z0-9+/=]+)/);
      const e2 = `${r.stdout}`.match(/ERR (.+)/);
      throw new Error(`启动失败：${e ? unb64(e[1]) : e2 ? e2[1] : (r.stderr || r.stdout).trim().slice(0, 300)}`);
    }
    this._record(hostId, `（后台任务 ${id}）${command.split('\n')[0].slice(0, 200)}`);
    return { id, pid: +m[1], name: label };
  }

  list(hostId) {
    return this._with(hostId, async (c, kind) => parseList((await c.exec(kind === 'windows' ? psScript(WIN_LIST) : shScript(POSIX_LIST), { timeoutMs: 60000, maxBytes: 8 * 1024 * 1024 })).stdout));
  }

  // The end of a job's output (at most `bytes`).
  log(hostId, id, bytes = 64 * 1024) {
    if (!ID.test(String(id))) throw new Error('任务编号不对');
    const n = Math.max(1024, Math.min(4 * 1024 * 1024, Math.round(+bytes || 65536)));
    return this._with(hostId, async (c, kind) => {
      const r = kind === 'windows'
        ? await c.exec(psScript(`$p = Join-Path $HOME '${DIR}\\${id}\\log'
if (-not (Test-Path -LiteralPath $p)) { [Console]::Out.WriteLine('SIZE 0'); return }
$f = [IO.File]::Open($p, 'Open', 'Read', 'ReadWrite'); $len = $f.Length; $start = [Math]::Max(0, $len - ${n}); $f.Seek($start, 'Begin') | Out-Null
$b = New-Object byte[] ($len - $start); [void]$f.Read($b, 0, $b.Length); $f.Close()
[Console]::Out.WriteLine('SIZE ' + $len); [Console]::Out.WriteLine('DATA ' + [Convert]::ToBase64String($b))`), { timeoutMs: 60000, maxBytes: 8 * 1024 * 1024 })
        : await c.exec(shScript(`p="$HOME/${DIR}/${id}/log"; [ -f "$p" ] || { echo "SIZE 0"; exit 0; }
echo "SIZE $(wc -c < "$p" | tr -d ' ')"; printf 'DATA '; tail -c ${n} "$p" | base64 | tr -d '\\n'; echo`), { timeoutMs: 60000, maxBytes: 8 * 1024 * 1024 });
      const size = +((r.stdout.match(/SIZE (\d+)/) || [])[1] || 0);
      const data = (r.stdout.match(/DATA ([A-Za-z0-9+/=]*)/) || [])[1] || '';
      return { size, text: Buffer.from(data, 'base64').toString('utf8'), truncated: size > n };
    });
  }

  async stop(hostId, id) {
    if (!ID.test(String(id))) throw new Error('任务编号不对');
    const r = await this._with(hostId, (c, kind) => c.exec(kind === 'windows'
      ? psScript(`$d = Join-Path $HOME '${DIR}\\${id}'; $p = [IO.File]::ReadAllText((Join-Path $d 'pid')).Trim()
if (Test-Path -LiteralPath (Join-Path $d 'exit')) { [Console]::Out.WriteLine('DONE'); return }
& taskkill.exe /PID $p /T /F 2>&1 | Out-Null
[IO.File]::WriteAllText((Join-Path $d 'exit'), '-1'); [Console]::Out.WriteLine('STOPPED')`)
      : shScript(`d="$HOME/${DIR}/${id}"; p=$(cat "$d/pid" 2>/dev/null)
[ -n "$p" ] || { echo "ERR 找不到进程号"; exit 0; }
[ -f "$d/exit" ] && { echo DONE; exit 0; }
# the whole tree the job started (no setsid on macOS: walk the children)
kids() { for c in $(ps -A -o pid= -o ppid= | awk -v p="$1" '$2==p{print $1}'); do kids "$c"; echo "$c"; done; }
if [ -f "$d/kill" ] && kill -TERM -- "-$p" 2>/dev/null; then :; else
  for c in $(kids "$p"); do kill -TERM "$c" 2>/dev/null; done; kill -TERM "$p" 2>/dev/null
fi
echo STOPPED`), { timeoutMs: 30000 }));
    if (/ERR (.+)/.test(r.stdout)) throw new Error(r.stdout.match(/ERR (.+)/)[1]);
    this._record(hostId, `（停止后台任务 ${id}）`);
    return /DONE/.test(r.stdout) ? 'done' : 'stopped';
  }

  // Remove a finished job's folder (its output too).
  async remove(hostId, id) {
    if (!ID.test(String(id))) throw new Error('任务编号不对');
    const r = await this._with(hostId, (c, kind) => c.exec(kind === 'windows'
      ? psScript(`$d = Join-Path $HOME '${DIR}\\${id}'
$p = Join-Path $d 'pid'; $ex = Test-Path -LiteralPath (Join-Path $d 'exit')
if (-not $ex -and (Test-Path -LiteralPath $p) -and (Get-Process -Id ([int]([IO.File]::ReadAllText($p).Trim())) -ErrorAction SilentlyContinue)) { throw '任务仍在运行，请先停止' }
Remove-Item -LiteralPath $d -Recurse -Force; [Console]::Out.WriteLine('OK')`)
      : shScript(`d="$HOME/${DIR}/${id}"; [ -d "$d" ] || { echo OK; exit 0; }
p=$(cat "$d/pid" 2>/dev/null)
if [ ! -f "$d/exit" ] && [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then echo "ERR 任务仍在运行，请先停止"; exit 0; fi
rm -rf -- "$d" && echo OK`), { timeoutMs: 30000 }));
    const e = r.stdout.match(/ERR64 ([A-Za-z0-9+/=]+)/) || r.stdout.match(/ERR (.+)/);
    if (e) throw new Error(e[0].startsWith('ERR64') ? unb64(e[1]) : e[1]);
    if (!/OK/.test(r.stdout)) throw new Error(`删除失败：${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    return true;
  }
}

module.exports = { BgJobs, parseList, POSIX_START, POSIX_LIST };
