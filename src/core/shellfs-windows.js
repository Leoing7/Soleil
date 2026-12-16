// @ts-check
'use strict';

const { destinationExists } = require('./sftp-support');
const fs = require('fs');
const crypto = require('crypto');
const { psq, psScript, PS_TCP_ACCEPT, winTcp } = require('./rexec');
const { fail, intoFile, upload, collector, archiveKind, timedOut, tarName } = require('./shellfs-common');

// ---- Windows ----

// /C:/Users/x -> C:\Users\x; a path without a leading / is relative to the home directory.
function win(p) {
  const s = String(p || '');
  const m = s.match(/^\/?([A-Za-z]):(\/.*)?$/);
  if (m) return `${m[1].toUpperCase()}:${(m[2] || '/').replace(/\/+/g, '\\')}`;
  if (!s.startsWith('/')) return s.replace(/\//g, '\\');
  throw new Error(`路径无效：${s}`);
}
const fromWin = (w) => `/${w.replace(/\\/g, '/')}`.replace(/(.)\/+$/, '$1');
const unb64 = (s) => Buffer.from(s, 'base64').toString('utf8');
const isDriveRoot = (w) => /^[A-Za-z]:\\?$/.test(w);

// Windows' own tar.exe (bsdtar), by full path; see winFs.extract.
const PS_TAR = String.raw`$tarx = Join-Path $env:SystemRoot 'System32\tar.exe'; if (-not (Test-Path -LiteralPath $tarx)) { $tarx = 'tar.exe' }
`;
// Windows' own tar.exe cannot handle names outside the system's ANSI code page: it crashes packing
// them (0xC0000005) and skips them unpacking. Its failures are marked, so packed transfers go on
// file by file instead (Files._packFallback).
// (Only failures of the command itself: a timeout or a lost connection is not one.)
function tarFailed(err) {
  if (err.exitCode !== undefined && !err.timeout) {
    err.packFallback = true;
    if (/-1073741819|3221225477|unreadable filename/.test(err.message)) err.message = `${err.message.split('：')[0]}：Windows 自带的 tar 无法处理部分文件名（如系统代码页以外的字符）`;
  }
  throw err;
}
const PS_RO = String.raw`$RO = [IO.FileAttributes]::ReadOnly; $RP = [IO.FileAttributes]::ReparsePoint
function Clear-RO([string]$dir) {
  foreach ($e in Get-ChildItem -LiteralPath $dir -Force) {
    if ($e.Attributes -band $RO) { $e.Attributes = $e.Attributes -band -bnot $RO }
    if ($e.PSIsContainer -and -not ($e.Attributes -band $RP)) { Clear-RO $e.FullName }
  }
}
`;

function winFs(c) {
  const run = async (what, body, timeoutMs = 60000) => {
    const r = await c.exec(psScript(body), { timeoutMs, maxBytes: 64 * 1024 * 1024 });
    if (r.timedOut) throw timedOut(what);
    if (r.code !== 0) throw fail(what, r);
    return r;
  };
  return {
    via: 'exec',
    async home() {
      const r = await run('读取主目录', `'PWD ' + (B64 $env:USERPROFILE)`);
      return fromWin(unb64((r.stdout.match(/PWD (\S+)/) || [])[1] || ''));
    },
    async list(dir) {
      if (dir === '/') {
        const r = await run('/', String.raw`foreach ($d in [IO.DriveInfo]::GetDrives()) { if ($d.IsReady) { [Console]::Out.WriteLine('E' + (B64 $d.Name.TrimEnd('\'))) } }`);
        const entries = [...r.stdout.matchAll(/^E([A-Za-z0-9+/=]+)\s*$/gm)].map((m) => ({ name: unb64(m[1]), type: 'd', size: 0, mtime: 0, mode: 0o755 }));
        return { path: '/', entries };
      }
      const r = await run(dir || '主目录', `$d = ${psq(dir ? win(dir) : '')}` + String.raw`
if (-not $d) { $d = $env:USERPROFILE }
if (-not (Test-Path -LiteralPath $d)) { throw '不存在' }
$it = Get-Item -LiteralPath $d -Force
if (-not $it.PSIsContainer) { throw '不是文件夹' }
try { $all = @(Get-ChildItem -LiteralPath $it.FullName -Force -ErrorAction Stop) } catch { throw '权限不足' }
[Console]::Out.WriteLine('PWD ' + (B64 $it.FullName))
$epoch = New-Object DateTime 1970, 1, 1, 0, 0, 0, ([DateTimeKind]::Utc)
foreach ($e in $all) {
  $t = if ($e.Attributes -band [IO.FileAttributes]::ReparsePoint) { 'l' } elseif ($e.PSIsContainer) { 'd' } else { 'f' }
  $tt = if ($e.PSIsContainer) { 'd' } else { 'f' }
  $size = if ($e.PSIsContainer) { 0 } else { $e.Length }
  $mt = [long][Math]::Floor(($e.LastWriteTimeUtc - $epoch).TotalSeconds)
  $ro = if ($e.Attributes -band [IO.FileAttributes]::ReadOnly) { 1 } else { 0 }
  [Console]::Out.WriteLine("E$t/$tt/$size/$mt/$ro/" + (B64 $e.Name))
}`);
      const real = (r.stdout.match(/^PWD (\S+)/m) || [])[1];
      const entries = [...r.stdout.matchAll(/^E([dlf])\/([df])\/(\d+)\/(-?\d+)\/([01])\/([A-Za-z0-9+/=]*)\s*$/gm)].map((m) => {
        const dirish = m[2] === 'd';
        const e = { name: unb64(m[6]), type: m[1], size: +m[3], mtime: +m[4], mode: dirish ? (m[5] === '1' ? 0o555 : 0o755) : (m[5] === '1' ? 0o444 : 0o644) };
        if (m[1] === 'l') e.target = m[2];
        return e;
      });
      return { path: real ? fromWin(unb64(real)) : dir, entries };
    },
    async stat(p) {
      if (p === '/') return { type: 'd', size: 0 };
      const r = await run(p, `$p = ${psq(win(p))}` + String.raw`
if (-not (Test-Path -LiteralPath $p)) { throw '不存在' }
$i = Get-Item -LiteralPath $p -Force
if ($i.PSIsContainer) { 'T d 0' } else { 'T f ' + $i.Length }`);
      const m = r.stdout.match(/T ([df]) (\d+)/);
      if (!m) throw fail(p, r);
      return { type: m[1], size: +m[2] };
    },
    async mkdir(p) {
      await run(`新建 ${p}`, `$p = ${psq(win(p))}` + String.raw`
if (Test-Path -LiteralPath $p) { throw '已存在' }
$up = Split-Path -Parent $p
if ($up -and -not (Test-Path -LiteralPath $up)) { throw '上级文件夹不存在' }
[IO.Directory]::CreateDirectory($p) | Out-Null`);
    },
    async mkdirp(p) {
      await run(`新建 ${p}`, `[IO.Directory]::CreateDirectory(${psq(win(p))}) | Out-Null`);
    },
    async rename(a, b) {
      await run(`重命名 ${a}`, `$a = ${psq(win(a))}; $b = ${psq(win(b))}` + String.raw`
if (-not (Test-Path -LiteralPath $a)) { throw '不存在' }
if (Test-Path -LiteralPath $b) { throw '目标已存在' }
$i = Get-Item -LiteralPath $a -Force
if ($i.PSIsContainer) { [IO.Directory]::Move($i.FullName, $b) } else { [IO.File]::Move($i.FullName, $b) }`);
    },
    async remove(p) {
      const w = p === '/' ? '' : win(p);
      if (!w || isDriveRoot(w)) throw new Error(`删除 ${p}：拒绝删除该路径`);
      // .NET's recursive delete removes links (junctions, symlinks) without following them;
      // Remove-Item -Recurse in Windows PowerShell 5.1 can follow a directory link.
      await run(`删除 ${p}`, `$p = ${psq(w)}\n` + PS_RO + String.raw`
if (-not (Test-Path -LiteralPath $p)) { throw '不存在' }
$i = Get-Item -LiteralPath $p -Force
if ($i.Attributes -band $RO) { $i.Attributes = $i.Attributes -band -bnot $RO }
if ($i.PSIsContainer) {
  if ($i.Attributes -band $RP) { [IO.Directory]::Delete($i.FullName) }
  else { try { [IO.Directory]::Delete($i.FullName, $true) } catch { Clear-RO $i.FullName; [IO.Directory]::Delete($i.FullName, $true) } }
} else { [IO.File]::Delete($i.FullName) }
'REMOVED'`, 600000);
    },
    async readText(f, max) {
      const r = await run(f, `$f = ${psq(win(f))}` + String.raw`
if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw '不存在或不是文件' }
$n = (Get-Item -LiteralPath $f -Force).Length
[Console]::Out.WriteLine('SIZE ' + $n)
if ($n -le ` + max + String.raw`) {
  [Console]::Out.WriteLine('DATA')
  [Console]::Out.WriteLine([Convert]::ToBase64String([IO.File]::ReadAllBytes($f), [Base64FormattingOptions]::InsertLineBreaks))
}`);
      const n = Number((r.stdout.match(/^SIZE (\d+)/m) || [])[1]);
      if (n > max) throw new Error(`文件过大（${n} 字节），仅可预览 ${max} 字节以内的文件`);
      const i = r.stdout.indexOf('DATA');
      return i >= 0 ? Buffer.from(r.stdout.slice(i + 4).replace(/\s+/g, ''), 'base64').toString('utf8') : '';
    },
    // Download from byte `start` on (a resumed transfer cuts the local file back to `start`).
    async get(remote, local, onBytes, start = 0) {
      const { r, got, want } = await intoFile(local, onBytes, (output) => this.copyOut(remote, output, { start, raw: true }), start)
        .then((x) => ({ ...x, want: Number((x.r.stdout.match(/SIZE (\d+)/) || [])[1]) }));
      if (r.code !== 0) throw fail(`下载 ${remote}`, r);
      if (got !== want) throw new Error(`下载 ${remote}：仅收到 ${got}/${want} 字节`);
    },
    async put(local, remote, onBytes, start = 0) {
      const size = fs.statSync(local).size;
      const got = await this.copyIn(upload(local, onBytes, start), remote, { start });
      if (got !== size) throw new Error(`上传到 ${remote}：仅写入 ${got}/${size} 字节`);
    },
    // A remote file (from byte `start`) into a writable stream, through a port forward.
    async copyOut(remote, output, { start = 0, raw = false } = {}) {
      const w = win(remote);
      const r = await winTcp(c, (tok) => psScript(`$f = ${psq(w)}; $want = '${tok}'; $start = ${Math.max(0, Math.floor(start))}` + String.raw`
$i = Get-Item -LiteralPath $f -Force
if ($i.PSIsContainer) { throw '是文件夹' }
$in = [IO.File]::OpenRead($i.FullName)
if ($start -gt 0) { [void]$in.Seek($start, [IO.SeekOrigin]::Begin) }
[Console]::Out.WriteLine('SIZE ' + $in.Length)` + PS_TCP_ACCEPT + String.raw`
try { $in.CopyTo($s); $s.Flush(); $c.Client.Shutdown([Net.Sockets.SocketShutdown]::Send) } finally { $in.Close(); $c.Close() }
'SENT'`), { output });
      if (raw) return r;
      if (r.code !== 0) throw fail(`读取 ${remote}`, r);
      return r;
    },
    // A readable stream into a remote file (appended from byte `start`, whose length must then be
    // `start`); resolves with the file's size.
    async copyIn(input, remote, { start = 0, noClobber = false } = {}) {
      const w = win(remote);
      const r = await winTcp(c, (tok) => psScript(`$f = ${psq(w)}; $want = '${tok}'; $start = ${Math.max(0, Math.floor(start))}; $exclusive = ${noClobber ? '$true' : '$false'}` + String.raw`
$up = Split-Path -Parent $f
if ($up -and -not (Test-Path -LiteralPath $up)) { throw '上级文件夹不存在' }
if ($start -gt 0) {
  $len = (Get-Item -LiteralPath $f -Force).Length
  if ($len -ne $start) { throw "续传位置不符（服务器上为 $len 字节）" }
  $out = [IO.File]::Open($f, [IO.FileMode]::Append, [IO.FileAccess]::Write)
} elseif ($exclusive) {
  try { $out = [IO.File]::Open($f, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write) }
  catch { if (Get-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue) { 'SSHDECK_EXISTS'; exit 1 }; throw }
} else { $out = [IO.File]::Create($f) }` + PS_TCP_ACCEPT + String.raw`
try { $s.CopyTo($out) } finally { $out.Close(); $c.Close() }
'SIZE ' + (Get-Item -LiteralPath $f -Force).Length`), { input });
      if (noClobber && r.stdout.split(/\r?\n/).includes('SSHDECK_EXISTS')) throw destinationExists();
      if (r.code !== 0) throw fail(`写入 ${remote}`, r);
      return Number((r.stdout.match(/SIZE (\d+)/) || [])[1]);
    },
    async size(p) {
      const r = await run(p, `$p = ${psq(win(p))}` + String.raw`
if (Test-Path -LiteralPath $p -PathType Leaf) { 'S ' + (Get-Item -LiteralPath $p -Force).Length } else { 'S -1' }`);
      return Number((r.stdout.match(/S (-?\d+)/) || [])[1]);
    },
    async setMtime(p, mtime) {
      await run(`设置修改时间 ${p}`, `[IO.File]::SetLastWriteTimeUtc(${psq(win(p))}, [DateTimeOffset]::FromUnixTimeSeconds(${Math.floor(mtime)}).UtcDateTime)`);
    },
    async chmod() { throw new Error('Windows 主机不支持修改权限'); },
    async hash(p) {
      const r = await run(`校验 ${p}`, `'H ' + (Get-FileHash -LiteralPath ${psq(win(p))} -Algorithm SHA256).Hash`, 3600000);
      const m = r.stdout.match(/H ([0-9A-Fa-f]{64})/);
      if (!m) throw fail(`校验 ${p}`, r);
      return m[1].toLowerCase();
    },
    async readBytes(p, max) {
      const n = await this.size(p);
      if (n < 0) throw new Error(`${p}：不存在或不是文件`);
      if (n > max) throw new Error(`文件过大（${n} 字节），仅可预览 ${max} 字节以内的文件`);
      const out = collector(max + 1);
      await this.copyOut(p, out);
      return out.buffer();
    },
    async renameOver(a, b) {
      await run(`重命名 ${a}`, `$a = ${psq(win(a))}; $b = ${psq(win(b))}` + String.raw`
if (Test-Path -LiteralPath $b -PathType Leaf) { [IO.File]::Delete($b) }
[IO.File]::Move($a, $b)`);
    },
    // Links (junctions, symlinks) are listed but not followed.
    async walk(dir) {
      const r = await run(dir, `$root = (Get-Item -LiteralPath ${psq(win(dir))} -Force).FullName.TrimEnd('\\')` + String.raw`
$epoch = New-Object DateTime 1970, 1, 1, 0, 0, 0, ([DateTimeKind]::Utc)
$st = New-Object System.Collections.Stack; $st.Push($root)
while ($st.Count) {
  $cur = $st.Pop()
  try { $items = (New-Object IO.DirectoryInfo $cur).GetFileSystemInfos() } catch { continue }
  foreach ($e in $items) {
    $rel = $e.FullName.Substring($root.Length + 1).Replace('\', '/')
    $mt = [long][Math]::Floor(($e.LastWriteTimeUtc - $epoch).TotalSeconds)
    if ($e.Attributes -band [IO.FileAttributes]::ReparsePoint) { $t = 'l'; $n = 0 }
    elseif ($e.Attributes -band [IO.FileAttributes]::Directory) { $t = 'd'; $n = 0; $st.Push($e.FullName) }
    else { $t = 'f'; $n = $e.Length }
    [Console]::Out.WriteLine("E$t/$n/$mt/" + (B64 $rel))
  }
}`, 600000);
      return [...r.stdout.matchAll(/^E([dlf])\/(\d+)\/(-?\d+)\/([A-Za-z0-9+/=]*)\s*$/gm)].map((m) => ({ rel: unb64(m[4]), type: m[1], size: +m[2], mtime: +m[3] }));
    },
    // zip through Expand-Archive; tar files through Windows' own tar.exe (Windows 10 1803 on). By full
    // path: a GNU tar earlier on PATH (Git for Windows' usr\bin) takes "C:\..." for a remote host.
    async extract(archive, dest) {
      const kind = archiveKind(archive);
      if (!kind) throw new Error('不支持的压缩格式（支持 zip、tar、tar.gz、tar.bz2、tar.xz）');
      await run(`解压 ${archive}`, `$a = ${psq(win(archive))}; $d = ${psq(win(dest))}` + String.raw`
if (-not (Test-Path -LiteralPath $a -PathType Leaf)) { throw '不存在' }
[IO.Directory]::CreateDirectory($d) | Out-Null` + (kind === 'zip' ? String.raw`
Expand-Archive -LiteralPath $a -DestinationPath $d -Force` : '\n' + PS_TAR + String.raw`& $tarx -xf $a -C $d 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { throw "tar 退出码 $LASTEXITCODE" }`), 3600000);
    },
    // Packing goes through a temporary archive (a PowerShell default shell mangles piped binary data).
    async packOut(dir, names, output) {
      const tmp = `sshdeck-pack-${crypto.randomBytes(6).toString('hex')}.tgz`;
      const r = await run('打包', `$d = ${psq(win(dir))}; $t = Join-Path $env:TEMP ${psq(tmp)}; $names = @(${names.map((n) => psq(tarName(n))).join(', ')})\n` + PS_TAR + String.raw`& $tarx -czf $t -C $d @names 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { Remove-Item -LiteralPath $t -Force -ErrorAction SilentlyContinue; throw "tar 退出码 $LASTEXITCODE" }
'T ' + (B64 $t)`, 3600000).catch(tarFailed);
      const t = fromWin(unb64((r.stdout.match(/T (\S+)/) || [])[1] || ''));
      try { await this.copyOut(t, output); } finally { await run('清理', `Remove-Item -LiteralPath ${psq(win(t))} -Force -ErrorAction SilentlyContinue`).catch(() => {}); }
    },
    async packIn(input, dir) {
      const r = await run('准备解包', `'T ' + (B64 (Join-Path $env:TEMP ${psq(`sshdeck-unpack-${crypto.randomBytes(6).toString('hex')}.tgz`)}))`);
      const t = fromWin(unb64((r.stdout.match(/T (\S+)/) || [])[1] || ''));
      try {
        await this.copyIn(input, t);
        await run('解包', `$t = ${psq(win(t))}; $d = ${psq(win(dir))}` + String.raw`
[IO.Directory]::CreateDirectory($d) | Out-Null
` + PS_TAR + String.raw`& $tarx -xzf $t -C $d 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { throw "tar 退出码 $LASTEXITCODE" }`, 3600000).catch(tarFailed);
      } finally { await run('清理', `Remove-Item -LiteralPath ${psq(win(t))} -Force -ErrorAction SilentlyContinue`).catch(() => {}); }
    },
    async usage(dir) {
      const r = await run(dir, `$root = (Get-Item -LiteralPath ${psq(win(dir))} -Force).FullName` + String.raw`
function Sum([string]$p) {
  $s = [long]0; $st = New-Object System.Collections.Stack; $st.Push($p)
  while ($st.Count) {
    $cur = $st.Pop()
    try { $items = (New-Object IO.DirectoryInfo $cur).GetFileSystemInfos() } catch { continue }
    foreach ($e in $items) {
      if ($e.Attributes -band [IO.FileAttributes]::Directory) { if (-not ($e.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $st.Push($e.FullName) } }
      else { $s += $e.Length; if ($e.Length -gt 10485760) { $script:big += ,@($e.Length, $e.FullName) } }
    }
  }
  return $s
}
$script:big = @()
foreach ($e in (New-Object IO.DirectoryInfo $root).GetFileSystemInfos()) {
  if ($e.Attributes -band [IO.FileAttributes]::Directory) {
    $n = if ($e.Attributes -band [IO.FileAttributes]::ReparsePoint) { 0 } else { Sum $e.FullName }
    [Console]::Out.WriteLine("D/$n/" + (B64 $e.Name))
  } else {
    if ($e.Length -gt 10485760) { $script:big += ,@($e.Length, $e.FullName) }
    [Console]::Out.WriteLine("F/$($e.Length)/" + (B64 $e.Name))
  }
}
foreach ($b in ($script:big | Sort-Object { $_[0] } -Descending | Select-Object -First 30)) {
  [Console]::Out.WriteLine("B/$($b[0])/" + (B64 $b[1].Substring($root.TrimEnd('\').Length + 1).Replace('\', '/')))
}`, 900000);
      const items = []; const big = [];
      for (const m of r.stdout.matchAll(/^([DFB])\/(\d+)\/([A-Za-z0-9+/=]*)\s*$/gm)) {
        if (m[1] === 'B') big.push({ path: unb64(m[3]), bytes: +m[2] });
        else items.push({ name: unb64(m[3]), dir: m[1] === 'D', bytes: +m[2] });
      }
      items.sort((a, b) => b.bytes - a.bytes);
      return { path: dir, items, big };
    },
    async counts(dir) {
      if (dir === '/') return {};
      const r = await run(dir, `$d = ${psq(win(dir))}` + String.raw`
foreach ($e in (New-Object IO.DirectoryInfo $d).GetDirectories()) {
  try { $n = (New-Object IO.DirectoryInfo $e.FullName).GetFileSystemInfos().Length } catch { $n = -1 }
  [Console]::Out.WriteLine("C $n " + (B64 $e.Name))
}`, 120000);
      const out = {};
      for (const m of r.stdout.matchAll(/^C (-?\d+) ([A-Za-z0-9+/=]+)\s*$/gm)) if (+m[1] >= 0) out[unb64(m[2])] = +m[1];
      return out;
    },
    // Links (junctions, symlinks) are counted but not followed.
    async du(p) {
      const r = await run(p, `$p = ${psq(win(p))}` + String.raw`
if (-not (Test-Path -LiteralPath $p)) { throw '不存在' }
$i = Get-Item -LiteralPath $p -Force
if (-not $i.PSIsContainer) { [Console]::Out.WriteLine("S $($i.Length) 1"); [Console]::Out.WriteLine('D 0'); return }
$s = [long]0; $n = 0; $d = 0; $st = New-Object System.Collections.Stack; $st.Push($i.FullName)
while ($st.Count) {
  $cur = $st.Pop(); $d++
  try { $items = (New-Object IO.DirectoryInfo $cur).GetFileSystemInfos() } catch { continue }
  foreach ($e in $items) {
    if ($e.Attributes -band [IO.FileAttributes]::Directory) { if (-not ($e.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $st.Push($e.FullName) } }
    else { $s += $e.Length; $n++ }
  }
}
[Console]::Out.WriteLine("S $s $n"); [Console]::Out.WriteLine('D ' + ($d - 1))`, 600000);
      const s = r.stdout.match(/^S (\d+) (\d+)/m);
      const d = r.stdout.match(/^D (\d+)/m);
      if (!s) throw fail(p, r);
      return { bytes: +s[1], files: +s[2], dirs: d ? +d[1] : 0 };
    },
  };
}

module.exports = { winFs, win, fromWin };
