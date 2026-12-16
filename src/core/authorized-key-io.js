'use strict';

const path = require('node:path');
const { shq, psq, psScript } = require('./rexec');
const { detect, fromWin } = require('./shellfs');
const { WINDOWS_AUTHORIZED_PATH } = require('./authorized-path');

const LIMIT = 1024 * 1024;
const CHUNK = 32768;
const call = (s, method, ...args) => new Promise((resolve, reject) => s[method](...args, (err, v) => err ? reject(err) : resolve(v)));
const missing = (e) => e.code === 2 || e.code === 'ENOENT';
const stale = () => new Error('远端公钥文件已变化，请重新读取');
const oversized = () => new Error('远端公钥文件超过 1 MiB，无法在界面中处理');

async function useHandle(s, file, flags, action, attrs = {}) {
  const handle = await call(s, 'open', file, flags, attrs);
  try { return await action(handle); }
  finally { await call(s, 'close', handle); }
}

async function readOpen(s, handle) {
  const { size } = await call(s, 'fstat', handle);
  if (size > LIMIT) throw oversized();
  const bytes = Buffer.alloc(size);
  for (let at = 0; at < size;) {
    const n = await call(s, 'read', handle, bytes, at, Math.min(CHUNK, size - at), at);
    if (!n) throw stale();
    at += n;
  }
  if ((await call(s, 'fstat', handle)).size !== size) throw stale();
  return bytes;
}

async function assertRegular(s, file) {
  const info = await call(s, 'lstat', file);
  if (!info.isFile()) throw new Error('远端公钥路径不是普通文件');
}

async function readSftp(s, file) {
  try {
    await assertRegular(s, file);
    return await useHandle(s, file, 'r', (handle) => readOpen(s, handle));
  } catch (err) { if (missing(err)) return null; throw err; }
}

async function sendBytes(s, handle, bytes) {
  for (let at = 0; at < bytes.length; at += CHUNK) {
    await call(s, 'write', handle, bytes, at, Math.min(CHUNK, bytes.length - at), at);
  }
}

// A failed chunk may have replaced a leading span before the server reported the error.
function recognizablyTorn(actual, before, after) {
  if (actual.equals(after) || actual.equals(before)) return true;
  if (actual.length !== before.length) return false;
  let at = 0;
  while (at < after.length && actual[at] === after[at]) at++;
  return actual.subarray(at).equals(before.subarray(at));
}

async function replaceSftp(s, file, backup, before, after) {
  await assertRegular(s, file);
  await useHandle(s, file, 'r+', async (handle) => {
    if (!(await readOpen(s, handle)).equals(before)) throw stale();
    await useHandle(s, backup, 'wx', (copy) => sendBytes(s, copy, before), { mode: 0o600 });
    if (!(await readSftp(s, backup))?.equals(before)) throw new Error('远端公钥备份校验失败');
    if (!(await readSftp(s, file))?.equals(before) || !(await readOpen(s, handle)).equals(before)) throw stale();
    async function write(bytes, previous) {
      await sendBytes(s, handle, bytes);
      const untrimmed = Buffer.concat([bytes, previous.subarray(bytes.length)]);
      if (!(await readOpen(s, handle)).equals(untrimmed) || !(await readSftp(s, file))?.equals(untrimmed)) {
        throw new Error('检测到其他程序修改了远端公钥文件');
      }
      await call(s, 'fsetstat', handle, { size: bytes.length });
      if (!(await readOpen(s, handle)).equals(bytes) || !(await readSftp(s, file))?.equals(bytes)) {
        throw new Error('远端公钥写入后校验失败');
      }
    }
    try { await write(after, before); }
    catch (err) {
      let keptAppend = false;
      try {
        const actual = await readOpen(s, handle);
        const prefix = actual.subarray(0, before.length);
        if (!(await readSftp(s, file))?.equals(actual) || !recognizablyTorn(prefix, before, after)) {
          throw new Error('检测到其他程序修改了远端公钥文件，已保留当前文件');
        }
        if (actual.length > before.length) {
          // An append did not overlap the original file. Undo our overwritten prefix only.
          let end = before.length;
          while (end > 0 && prefix[end - 1] === before[end - 1]) end--;
          await sendBytes(s, handle, before.subarray(0, end));
          const restored = Buffer.concat([before, actual.subarray(before.length)]);
          const current = await readSftp(s, file);
          if (!current?.subarray(0, restored.length).equals(restored)) throw new Error('无法核验并发追加后的公钥文件');
          keptAppend = true;
        } else if (!actual.equals(before)) await write(before, actual);
      } catch (restore) {
        throw new AggregateError([err, restore], restore.message + '。备份文件：' + backup);
      }
      if (keptAppend) throw new Error('检测到其他程序追加了公钥，已恢复原有行并保留新增内容。备份文件：' + backup, { cause: err });
      throw err;
    }
  });
}

const POSIX_ENCODE = `
encode() {
  encoded="$(base64 < "$1")" || return 1
  printf %s "$encoded" | tr -d '\\r\\n'
}
`;

const POSIX_READ = POSIX_ENCODE + `
f="$HOME/.ssh/authorized_keys"
printf 'PATH '; printf %s "$f" | base64 | tr -d '\\r\\n'; printf '\\n'
if [ -L "$f" ]; then exit 2; fi
if [ ! -e "$f" ]; then echo MISSING; exit 0; fi
[ -f "$f" ] || exit 2
[ -r "$f" ] || exit 3
[ "$(wc -c < "$f")" -le 1048576 ] || exit 4
encoded_data="$(encode "$f")" || exit 3
printf 'DATA %s\\n' "$encoded_data"
`;

const POSIX_WRITE = POSIX_ENCODE + `
umask 077
f="$HOME/.ssh/authorized_keys"
backup="$f$1"
[ -f "$f" ] && [ ! -L "$f" ] && [ -r "$f" ] && [ -w "$f" ] || exit 2
IFS= read -r expected && IFS= read -r next || exit 3
[ "$(wc -c < "$f")" -le 1048576 ] || exit 5
current="$(encode "$f")" && [ "$current" = "$expected" ] || exit 5
(set -C; cat "$f" > "$backup") || exit 6
saved="$(encode "$backup")" && [ "$saved" = "$expected" ] || exit 6
[ -f "$f" ] && [ ! -L "$f" ] || exit 5
current="$(encode "$f")" && [ "$current" = "$expected" ] || exit 5
printf %s "$next" | base64 -d >/dev/null || exit 3
restore() {
  [ -f "$f" ] && [ ! -L "$f" ] || return 1
  local64="$(encode "$f")" || return 1
  [ "$local64" != "$expected" ] || return 0
  n="$(wc -c < "$f")" || return 1
  n=$((n + 0))
  partial="$(printf %s "$next" | base64 -d | head -c "$n" | base64 | tr -d '\\r\\n')"
  [ "$local64" = "$partial" ] && cat "$backup" > "$f" && cmp -s "$backup" "$f"
}
trap 'restore && exit 7; exit 8' HUP INT TERM
if ! printf %s "$next" | base64 -d > "$f"; then
  restore && exit 7
  exit 8
fi
trap - HUP INT TERM
verified="$(encode "$f")" && [ "$verified" = "$next" ] || exit 8
echo SSHDECK_KEYS_OK
`;

const WINDOWS_READ = String.raw`
if (-not (Test-Path -LiteralPath $f)) { [Console]::WriteLine('MISSING'); exit 0 }
$i = Get-Item -LiteralPath $f -Force -ErrorAction Stop
if ($i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 2 }
if ($i.Length -gt 1048576) { exit 4 }
[Console]::WriteLine('DATA ' + [Convert]::ToBase64String([IO.File]::ReadAllBytes($f)))
`;

function windowsWrite(suffix) {
  return String.raw`
$ErrorActionPreference = 'Stop'
$i = Get-Item -LiteralPath $f -Force
if ($i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 2 }
$expected = [Console]::ReadLine()
$next = [Console]::ReadLine()
$b = $f + ` + psq(suffix) + String.raw`
function WriteBytes($stream, [byte[]]$contents) {
  $stream.Position = 0
  $stream.Write($contents, 0, $contents.Length)
  $stream.SetLength($contents.Length)
  $stream.Flush($true)
}
function Snapshot($stream) {
  $stream.Position = 0
  $buf = New-Object IO.MemoryStream
  $stream.CopyTo($buf)
  [Convert]::ToBase64String($buf.ToArray())
}
$stream = [IO.File]::Open($f, 'Open', 'ReadWrite', 'Read')
try {
  if ($stream.Length -gt 1048576 -or (Snapshot $stream) -cne $expected) { exit 5 }
  $copy = [IO.File]::Open($b, 'CreateNew', 'Write', 'None')
  try { WriteBytes $copy ([Convert]::FromBase64String($expected)) }
  finally { $copy.Dispose() }
  if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($b)) -cne $expected) { exit 6 }
  try {
    WriteBytes $stream ([Convert]::FromBase64String($next))
    if ((Snapshot $stream) -cne $next) { throw 'verification failure' }
  } catch {
    try {
      WriteBytes $stream ([Convert]::FromBase64String($expected))
      if ((Snapshot $stream) -cne $expected) { throw 'restore verification failure' }
    } catch { exit 8 }
    exit 7
  }
} finally { $stream.Dispose() }
[Console]::WriteLine('SSHDECK_KEYS_OK')
`;
}

const WINDOWS_REPORT_PATH = String.raw`
[Console]::WriteLine('PATH ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($f)))
`;

function dataFrom(result, prefix) {
  const line = result.stdout.split(/\r?\n/).find((item) => item.startsWith(prefix));
  return line === undefined ? null : Buffer.from(line.slice(prefix.length), 'base64');
}

async function run(c, script, windows, input) {
  return c.exec(windows ? psScript(script) : 'sh -c ' + shq(script), { input, timeoutMs: 20000, maxBytes: 2 * LIMIT });
}

function failed(result) { return result.timedOut || result.truncated || !!result.signal || (result.code != null && result.code !== 0); }

async function commandRead(c, windows, pathOnly) {
  const script = windows ? WINDOWS_AUTHORIZED_PATH + WINDOWS_REPORT_PATH + (pathOnly ? '' : WINDOWS_READ) : POSIX_READ;
  const result = await run(c, script, windows);
  if (result.code === 4) throw oversized();
  const file = dataFrom(result, 'PATH ')?.toString('utf8');
  if (failed(result) || !file) throw new Error('无法读取远端公钥文件或文件不是普通文件');
  const bytes = dataFrom(result, 'DATA ');
  if (!pathOnly && !bytes && !result.stdout.split(/\r?\n/).includes('MISSING')) throw new Error('远端公钥文件读取不完整');
  return { file, bytes };
}

async function channelFor(c) {
  try { return await c.sftp(); }
  catch (err) { if (err.code !== 'NO_SFTP') throw err; return null; }
}

async function authorizedFile(c) {
  const sftp = await channelFor(c);
  if (sftp) {
    const home = await call(sftp, 'realpath', '.');
    // SFTP-only accounts may decline exec. Windows still needs the OpenSSH administrator rule.
    const windows = /windows/i.test(c.client._remoteVer || '') || /^\/?[A-Za-z]:[\\/]/.test(home)
      || await detect(c).then((kind) => kind === 'windows', () => false);
    const file = windows ? (await commandRead(c, true, true)).file : path.posix.join(home, '.ssh', 'authorized_keys');
    const name = windows ? fromWin(file) : file;
    return {
      file,
      read: () => readSftp(sftp, name),
      replace: (suffix, before, after) => replaceSftp(sftp, name, name + suffix, before, after),
    };
  }
  const windows = (await detect(c)) === 'windows';
  const { file, bytes } = await commandRead(c, windows);
  return {
    file,
    read: () => bytes,
    async replace(suffix, before, after) {
      const payload = Buffer.from(before.toString('base64') + '\n' + after.toString('base64') + '\n');
      const result = await run(c, windows ? WINDOWS_AUTHORIZED_PATH + windowsWrite(suffix)
        : 'set -- ' + shq(suffix) + '\n' + POSIX_WRITE, windows, payload);
      if (result.code === 5) throw stale();
      if (result.code === 8 || result.timedOut || result.signal || result.truncated || result.code == null) {
        throw new Error('无法确认写入结果。备份位置：' + file + suffix);
      }
      if (failed(result)) throw new Error('远端公钥写入未完成，未覆盖其他修改');
      if (!result.stdout.split(/\r?\n/).includes('SSHDECK_KEYS_OK')) throw new Error('未收到远端校验结果。备份位置：' + file + suffix);
    },
  };
}

const POSIX_PUBLIC = `
for f in "$HOME"/.ssh/*.pub; do
  [ -f "$f" ] && [ ! -L "$f" ] && [ "$(wc -c < "$f")" -le 65536 ] || continue
  printf 'DATA '; base64 < "$f" | tr -d '\\r\\n'; printf '\\n'
done
`;
const WINDOWS_PUBLIC = String.raw`
Get-ChildItem -LiteralPath (Join-Path $env:USERPROFILE '.ssh') -Filter *.pub -File -ErrorAction SilentlyContinue | ForEach-Object {
  if ($_.Length -le 65536 -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    [Console]::WriteLine('DATA ' + [Convert]::ToBase64String([IO.File]::ReadAllBytes($_.FullName)))
  }
}
`;

async function remotePublicFiles(c) {
  const sftp = await channelFor(c);
  if (sftp) {
    const dir = path.posix.join(await call(sftp, 'realpath', '.'), '.ssh');
    let names;
    try { names = await call(sftp, 'readdir', dir); }
    catch (err) { if (missing(err)) return []; throw err; }
    const files = [];
    for (const { filename, attrs } of names) {
      if (!/^[^\\/]+\.pub$/.test(filename) || attrs.size > 65536 || !attrs.isFile()) continue;
      const bytes = await readSftp(sftp, path.posix.join(dir, filename));
      if (bytes && bytes.length <= 65536) files.push(bytes);
    }
    return files;
  }
  const windows = (await detect(c)) === 'windows';
  const result = await run(c, windows ? WINDOWS_PUBLIC : POSIX_PUBLIC, windows);
  if (failed(result)) throw new Error('无法读取远端公钥');
  return result.stdout.split(/\r?\n/).filter((line) => line.startsWith('DATA ')).map((line) => Buffer.from(line.slice(5), 'base64'));
}

module.exports = { authorizedFile, remotePublicFiles };
