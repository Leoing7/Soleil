// @ts-check
'use strict';

const path = require('path');
const { detect, win, fromWin, sudoCmd } = require('./shellfs');
const { operand, stageName, stagedPosix } = require('./sftp-publish');
const { shq, psq, shScript, psScript, errLine } = require('./rexec');
const { pAny, rjoin, kindOf, sftpErr } = require('./sftp-support');

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const WINDOWS_NAME = /[:<>|?*"]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function leaf(value, windows = false) {
  if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..' ||
      /[/\\]/.test(value) || CONTROL.test(value) || (windows && WINDOWS_NAME.test(value))) throw new Error('文件名无效，请填写单个名称');
  return value;
}

function remotePath(value) {
  if (typeof value !== 'string' || !value.trim() || CONTROL.test(value)) throw new Error('远端路径无效');
  return value;
}

function operationScope(hostId, sudo, confirmed) {
  if (typeof hostId !== 'string' || !hostId.trim()) throw new Error('请选择远端主机');
  if (sudo === true && confirmed !== true) throw new Error('请先确认以 root 身份操作');
}

function archiveArgs({ hostId, dir, names, format, archiveName, sudo, confirmed }) {
  operationScope(hostId, sudo, confirmed);
  if (format !== 'tar.gz' && format !== 'zip') throw new Error('压缩格式须为 tar.gz 或 zip');
  if (!Array.isArray(names) || !names.length) throw new Error('请选择要打包的文件或文件夹');
  return { dir: remotePath(dir), names: [...new Set(Array.from(names, (name) => leaf(name)))], format, archiveName: leaf(archiveName) };
}

function symlinkArgs({ hostId, dir, name, target, sudo, confirmed }) {
  operationScope(hostId, sudo, confirmed);
  return { dir: remotePath(dir), name: leaf(name), target: remotePath(target) };
}

function posixArchive({ dir, names, archiveName, format }, stage) {
  const args = names.map((n) => shq('./' + n)).join(' ');
  const pack = format === 'zip' ? `zip -rqy - ${args}` : `tar -czf - -- ${args}`;
  const write = `(cd -P .. && ${pack}) > "$out"`;
  return stagedPosix(dir, archiveName, stage, `unset TAR_OPTIONS ZIPOPT ZIP\n${write}`);
}

// File.Move fails if the destination already exists, including after the initial check.
// Windows' bsdtar supports both formats, including hidden files in ZIP archives.
function windowsArchive({ dir, names, archiveName, format }, stage) {
  const args = names.map((n) => psq('./' + n)).join(', ');
  return `$d = (Get-Item -LiteralPath ${psq(win(dir))} -Force).FullName
$out = Join-Path $d ${psq(archiveName)}
if (Get-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue) { throw 'SSHDECK_EXISTS' }
$stage = Join-Path $d ${psq(stage)}
Push-Location -LiteralPath $d
try { New-Item -Path . -Name ${psq(stage)} -ItemType Directory | Out-Null }
finally { Pop-Location }
$a = Join-Path $stage ${psq('archive.' + format)}
try {
  $tar = Join-Path $env:SystemRoot 'System32\\tar.exe'
  if (-not (Test-Path -LiteralPath $tar)) { $tar = 'tar.exe' }
  $items = @(${args})
  ${format === 'zip' ? windowsZip : `& $tar -czf $a -C $d -- @items
  if ($LASTEXITCODE -ne 0) { throw "tar 退出码 $LASTEXITCODE" }`}
  try { [IO.File]::Move($a, $out) } catch {
    if (Get-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue) { throw 'SSHDECK_EXISTS' }
    throw
  }
} finally {
  if (Test-Path -LiteralPath $a) { [IO.File]::Delete($a) }
  [IO.Directory]::Delete($stage)
}`;
}

const windowsZip = `if (Get-Command $tar -ErrorAction SilentlyContinue) {
    & $tar -acf $a -C $d -- @items
    if ($LASTEXITCODE -ne 0) { throw "tar 退出码 $LASTEXITCODE" }
  } else {
    $sources = @($items | ForEach-Object { Get-Item -LiteralPath (Join-Path $d $_) -Force })
    $pending = New-Object System.Collections.Queue
    foreach ($source in $sources) { $pending.Enqueue($source) }
    $unsupported = [IO.FileAttributes]::Hidden -bor [IO.FileAttributes]::ReparsePoint
    while ($pending.Count) {
      $entry = $pending.Dequeue()
      if ($entry.Attributes -band $unsupported) { throw '包含隐藏项或链接，打包此类项目需要 tar.exe' }
      if ($entry.PSIsContainer) {
        foreach ($child in (Get-ChildItem -LiteralPath $entry.FullName -Force)) { $pending.Enqueue($child) }
      }
    }
    Compress-Archive -LiteralPath @($sources.FullName) -DestinationPath $a
  }`;

async function run(c, kind, script, sudo, what, timeoutMs = 60000) {
  if (kind === 'windows' && sudo) throw new Error('Windows 主机不支持以 root 身份管理文件');
  const cmd = kind === 'windows' ? psScript(script) : sudo ? sudoCmd(script) : shScript(script);
  const r = await c.exec(cmd, { timeoutMs, input: sudo?.pw ? Buffer.from(sudo.pw + '\n') : undefined });
  if (r.timedOut) throw new Error(`${what}：操作超时`);
  if (r.code !== 0) {
    const error = errLine(r);
    if (/^SSHDECK_EXISTS\b/.test(error) || /^SSHDECK_EXISTS$/m.test(r.stdout)) throw new Error(`${what}：同名文件或文件夹已存在`);
    throw new Error(`${what}：${error || '远端操作失败'}`);
  }
  return r.stdout;
}

async function archive(c, args, sudo) {
  const kind = await detect(c);
  const stage = stageName('archive');
  const windows = kind === 'windows';
  if (windows) {
    leaf(args.archiveName, true);
    for (const name of args.names) leaf(name, true);
  }
  const script = windows ? windowsArchive(args, stage) : posixArchive(args, stage);
  await run(c, kind, script, sudo, '压缩打包', 3600000);
  return { path: rjoin(args.dir, args.archiveName) };
}

function windowsLink({ dir, name, target }) {
  return `$d = (Get-Item -LiteralPath ${psq(win(dir))} -Force).FullName
$name = ${psq(name)}
$out = Join-Path $d $name
if (Get-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue) { throw 'SSHDECK_EXISTS' }
Push-Location -LiteralPath $d
try { New-Item -Path . -Name $name -ItemType SymbolicLink -Target ${psq(win(target))} | Out-Null }
finally { Pop-Location }`;
}

function posixReadlink(file) {
  return `unset CDPATH
read_target() {
  target=$(readlink "$1" && printf x) || exit 1
  target=\${target%x}
  target=\${target%?}
}
p=${shq(operand(file))}
[ -L "$p" ] || { echo 'ERR 该文件不是软链接'; exit 1; }
read_target "$p"
raw=$target
n=0
while [ -L "$p" ]; do
  n=$((n + 1))
  [ "$n" -le 40 ] || { echo 'ERR 软链接存在循环'; exit 1; }
  read_target "$p"
  parent=\${p%/*}
  base=$(cd -P "\${parent:-/}" && pwd -P) || exit 1
  case "$target" in /*) p=$target ;; *) p="\${base%/}/$target" ;; esac
done
if [ -d "$p" ]; then
  p=$(cd -P "$p" && pwd -P) || exit 1
  type=d
else
  [ -e "$p" ] || { echo 'ERR 链接目标不存在或无法访问'; exit 1; }
  parent=\${p%/*}
  base=$(cd -P "\${parent:-/}" && pwd -P) || exit 1
  p="\${base%/}/\${p##*/}"
  type=f
fi
printf 'TARGET %s\\nPATH %s\\nTYPE %s\\n' "$(printf %s "$raw" | base64 | tr -d '\\n')" "$(printf %s "$p" | base64 | tr -d '\\n')" "$type"`;
}

function windowsReadlink(file) {
  return `$p = ${psq(win(file))}
$it = Get-Item -LiteralPath $p -Force
$raw = [string](@($it.Target)[0])
if (-not $raw) { throw '该文件不是软链接' }
for ($i = 0; $it.LinkType -in 'SymbolicLink','Junction'; $i++) {
  if ($i -ge 40) { throw '软链接存在循环' }
  $t = [string](@($it.Target)[0])
  if (-not [IO.Path]::IsPathRooted($t)) { $t = Join-Path ([IO.Path]::GetDirectoryName($it.FullName)) $t }
  $it = Get-Item -LiteralPath $t -Force
}
'TARGET ' + (B64 $raw)
'PATH ' + (B64 $it.FullName)
if ($it.PSIsContainer) { 'TYPE d' } else { 'TYPE f' }`;
}

const unsupported = (err) => err.code === 8 || err.code === 'ENOSYS' || err.code === 'ENOTSUP';

async function symlink(b, c, args, sudo) {
  const { name, dir, target } = args;
  const full = rjoin(dir, name);
  const windowsHint = /windows/i.test(c.client?._remoteVer || '') || /^\/?[a-z]:\//i.test(dir);
  if (windowsHint) leaf(name, true);
  if (b.via === 'sftp') {
    const s = await c.sftp();
    try { await pAny((cb) => s.symlink(target, full, cb)); return { path: full }; }
    catch (err) { if (!unsupported(err)) throw sftpErr(err, '创建软链接'); }
  }
  const kind = await detect(c);
  if (kind === 'windows') leaf(name, true);
  const script = kind === 'windows' ? windowsLink(args)
    : stagedPosix(dir, name, stageName('symlink'), `ln -s -- ${shq(target)} "$out"`);
  await run(c, kind, script, sudo, '创建软链接');
  return { path: full };
}

async function readlink(b, c, file, sudo) {
  remotePath(file);
  if (b.via === 'sftp') {
    const s = await c.sftp();
    try {
      const read = (name) => pAny((cb) => s.readlink(name, cb));
      const real = (name) => pAny((cb) => s.realpath(name, cb));
      const target = remotePath(await read(file));
      let full = await real(file);
      // Servers may canonicalize the parent while leaving the last link in the result.
      for (let hop = 0; hop < 40; hop++) {
        const attrs = await pAny((cb) => s.lstat(full, cb));
        const type = kindOf(attrs.mode);
        if (type !== 'l') return { target, path: remotePath(full), type: type === 'd' ? 'd' : 'f' };
        let next = remotePath(await read(full));
        const windows = /^\/?[a-z]:[\\/]/i.test(full);
        if (windows) next = next.replace(/\\/g, '/');
        if (windows && /^[a-z]:\//i.test(next) && full.startsWith('/')) next = '/' + next;
        const absolute = next.startsWith('/') || (windows && /^[a-z]:\//i.test(next));
        full = await real(absolute ? next : rjoin(path.posix.dirname(full), next));
      }
      throw new Error('软链接存在循环');
    } catch (err) { if (!unsupported(err)) throw sftpErr(err, '读取链接目标'); }
  }
  const kind = await detect(c);
  const windows = kind === 'windows';
  const out = await run(c, kind, windows ? windowsReadlink(file) : posixReadlink(file), sudo, '读取链接目标');
  const readField = (key) => Buffer.from(out.match(new RegExp('^' + key + ' ([A-Za-z0-9+/=]+)$', 'm'))?.[1] || '', 'base64').toString('utf8');
  const target = remotePath(readField('TARGET'));
  const full = remotePath(readField('PATH'));
  const type = out.match(/^TYPE ([df])$/m)?.[1];
  if (!type) throw new Error('无法确定链接目标类型');
  return { target, path: windows ? fromWin(full) : full, type };
}

module.exports = { archiveArgs, symlinkArgs, remotePath, archive, symlink, readlink };
