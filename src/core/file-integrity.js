'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Writable } = require('node:stream');
const { detect, win } = require('./shellfs');
const { shScript, shq, psScript, psq, execStream } = require('./rexec');

const kind = (mode) => ({ 32768: 'f', 16384: 'd', 40960: 'l' }[mode & 0o170000] || 'special');

function cannotCheck(file) {
  return new Error('无法安全核验文件路径：' + file);
}

function localPathInfo(file) {
  const parent = path.dirname(file);
  let parentReal;
  try { parentReal = fs.realpathSync(parent); }
  catch (err) { if (err.code !== 'ENOENT') throw err; return null; }
  const normalized = process.platform === 'win32' ? (value) => path.resolve(value).toLowerCase() : path.resolve;
  if (normalized(parent) !== normalized(parentReal)) throw cannotCheck(file);
  let stat;
  try { stat = fs.lstatSync(file); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  const type = stat.isFile() ? 'f' : stat.isDirectory() ? 'd' : stat.isSymbolicLink() ? 'l' : 'special';
  return { type, size: stat.size, mtime: stat.mtimeMs, identity: [stat.dev, stat.ino, stat.mode].join(':') };
}

async function remoteEntry(backend, conn, file) {
  if (backend.via === 'sftp') {
    const sftp = await conn.sftp();
    const st = await new Promise((resolve, reject) => sftp.lstat(file, (err, info) => {
      if (err && err.code !== 2 && err.code !== 'ENOENT') reject(err);
      else resolve(err ? null : info);
    }));
    return st ? { type: kind(st.mode), size: st.size, mtime: st.mtime, identity: String(st.mode) } : null;
  }
  const windows = await detect(conn) === 'windows';
  const posix = String.raw`f=${shq(file)}
if [ -L "$f" ]; then echo L
elif [ -f "$f" ]; then stat -c 'F %s %Y %d:%i:%y' "$f" 2>/dev/null || stat -f 'F %z %m %d:%i' "$f"
elif [ -d "$f" ]; then echo D
elif [ -e "$f" ]; then echo X
else echo M
fi`;
  const powershell = '$p = ' + psq(win(file)) + String.raw`
$ErrorActionPreference = 'Stop'
try { $i = Get-Item -LiteralPath $p -Force }
catch [System.Management.Automation.ItemNotFoundException] { 'M'; exit 0 }
if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { 'L' }
elseif ($i.PSIsContainer) { 'D' }
else { 'F ' + $i.Length + ' ' + [Math]::Floor(($i.LastWriteTimeUtc.Ticks - 621355968000000000) / 10000000) + ' ' + $i.LastWriteTimeUtc.Ticks }
`;
  const result = await conn.exec(windows ? psScript(powershell) : shScript(posix), { timeoutMs: 15000, maxBytes: 4096 });
  if (result.code !== 0 || result.timedOut || result.truncated || result.signal) throw cannotCheck(file);
  const text = result.stdout.trim();
  if (text === 'M') return null;
  if (text === 'L' || text === 'D' || text === 'X') return { type: { L: 'l', D: 'd', X: 'special' }[text] };
  const m = /^F (\d+) (-?\d+) ([^\r\n]+)$/.exec(text);
  if (!m) throw cannotCheck(file);
  return { type: 'f', size: +m[1], mtime: +m[2], identity: m[3] };
}

// Inspect the actual leaf type and never follow links in its ancestors.
async function remotePathInfo(backend, conn, absolute) {
  const windowsPath = /^\/?[A-Za-z]:[\\/]/.test(absolute);
  const file = windowsPath ? absolute.replace(/\\/g, '/') : absolute;
  const root = file.match(/^\/?[A-Za-z]:\//)?.[0] || (file.startsWith('/') ? '/' : '');
  const parts = file.slice(root.length).split('/').filter(Boolean);
  if (!root || parts.some((segment) => segment === '.' || segment === '..' || /[\r\n\0]/.test(segment))) throw cannotCheck(file);
  let checked = root;
  if (!parts.length) return remoteEntry(backend, conn, checked);
  for (let i = 0; i < parts.length; i++) {
    checked = checked.replace(/\/?$/, '/') + parts[i];
    const info = await remoteEntry(backend, conn, checked);
    if (!info || i === parts.length - 1) return info;
    if (info.type !== 'd') throw cannotCheck(checked);
  }
  throw cannotCheck(absolute);
}

async function hashPrefix(stream, length) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream) { bytes += chunk.length; hash.update(chunk); }
  if (bytes !== length) throw new Error('无法核验断点前的完整数据。');
  return hash.digest('hex');
}

function localPrefix(file, length) {
  return hashPrefix(fs.createReadStream(file, { start: 0, end: length - 1 }), length);
}

async function remotePrefix(backend, conn, file, length) {
  if (backend.via === 'sftp') {
    const sftp = await conn.sftp();
    return hashPrefix(sftp.createReadStream(file, { start: 0, end: length - 1 }), length);
  }
  const windows = await detect(conn) === 'windows';
  if (!windows) {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const output = new Writable({ write(chunk, _encoding, callback) {
      bytes += chunk.length;
      hash.update(chunk);
      callback();
    } });
    const cmd = shScript(`f=${shq(file)}; [ -f "$f" ] && [ ! -L "$f" ] && head -c ${length} "$f"`);
    const result = await execStream(conn, cmd, { output, timeoutMs: 600000 });
    if (result.code !== 0 || bytes !== length) throw cannotCheck(file);
    return hash.digest('hex');
  }
  const powershell = '$p = ' + psq(win(file)) + '\n$left = [long]' + length + String.raw`
$ErrorActionPreference = 'Stop'
$i = Get-Item -LiteralPath $p -Force
if ($i.PSIsContainer -or ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'invalid file' }
$f = [IO.File]::OpenRead($p)
$h = [Security.Cryptography.SHA256]::Create()
try {
  $b = New-Object byte[] 1048576
  while ($left -gt 0) {
    $n = $f.Read($b, 0, [int][Math]::Min($b.Length, $left))
    if ($n -le 0) { throw 'incomplete prefix' }
    [void]$h.TransformBlock($b, 0, $n, $b, 0)
    $left -= $n
  }
  [void]$h.TransformFinalBlock($b, 0, 0)
  [BitConverter]::ToString($h.Hash).Replace('-', '').ToLowerInvariant()
} finally { $h.Dispose(); $f.Dispose() }
`;
  const result = await conn.exec(psScript(powershell), { timeoutMs: 600000, maxBytes: 4096 });
  const digest = /^([a-f\d]{64})(?:\s|$)/i.exec(result.stdout.trim());
  if (result.code !== 0 || result.signal || result.timedOut || result.truncated || !digest) throw cannotCheck(file);
  return digest[1].toLowerCase();
}

module.exports = { localPathInfo, remotePathInfo, localPrefix, remotePrefix };
