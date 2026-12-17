// @ts-check
'use strict';

// Lists the programs this computer can open .rdp files with, as the system knows them:
// LaunchServices on macOS (every app declaring the type or the extension, the default marked),
// the registry's file association on Windows (ProgIds and "Open with" entries that have an open
// command). No client is named in the code, so any RDP client that registers itself shows up.
// Linux is the exception: there Soleil runs FreeRDP's SDL client itself, found on PATH.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const MAC_SCRIPT = String.raw`function run(argv) {
  ObjC.import('AppKit');
  const ws = $.NSWorkspace.sharedWorkspace, fm = $.NSFileManager.defaultManager;
  const url = $.NSURL.fileURLWithPath(argv[0]);
  const urls = ws.URLsForApplicationsToOpenURL(url);
  const fallback = ws.URLForApplicationToOpenURL(url);
  const bundleId = (p) => {
    const b = $.NSBundle.bundleWithPath(p);
    return b.isNil() || b.bundleIdentifier.isNil() ? '' : b.bundleIdentifier.js;
  };
  const defaultPath = fallback.isNil() ? '' : fallback.path.js;
  const defaultId = defaultPath ? bundleId(defaultPath) : '';
  const seen = {}, apps = [];
  for (let i = 0; i < urls.count; i++) {
    let p = urls.objectAtIndex(i).path.js;
    const id = bundleId(p);
    const key = id || p;
    if (seen[key]) continue;
    seen[key] = true;
    if (id) {
      const preferred = ws.URLForApplicationWithBundleIdentifier(id);
      if (!preferred.isNil()) p = preferred.path.js;
    }
    apps.push({ path: p, bundleId: id, name: fm.displayNameAtPath(p).js.replace(/\.app$/, ''),
      isDefault: id ? id === defaultId : p === defaultPath });
  }
  return JSON.stringify(apps);
}`;

const WIN_SCRIPT = String.raw`$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$hkcr = 'Registry::HKEY_CLASSES_ROOT'
$fileExts = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.rdp'
function Cmd($key) { (Get-ItemProperty -LiteralPath "$key\shell\open\command").'(default)' }
$classDefault = (Get-ItemProperty -LiteralPath "$hkcr\.rdp").'(default)'
$default = (Get-ItemProperty -LiteralPath "$fileExts\UserChoice").ProgId
if (-not $default) { $default = $classDefault }
$progIds = [System.Collections.Generic.List[string]]::new()
foreach ($p in @($default, $classDefault)) { if ($p) { $progIds.Add($p) } }
foreach ($k in @("$hkcr\.rdp\OpenWithProgids", "$fileExts\OpenWithProgids")) {
  (Get-Item -LiteralPath $k).Property | ForEach-Object { if ($_ -and $_ -ne '(default)') { $progIds.Add($_) } }
}
$exes = [System.Collections.Generic.List[string]]::new()
Get-ChildItem -LiteralPath "$hkcr\.rdp\OpenWithList" | ForEach-Object { $exes.Add($_.PSChildName) }
$list = Get-ItemProperty -LiteralPath "$fileExts\OpenWithList"
if ($list) { $list.PSObject.Properties | Where-Object { $_.Name -match '^[a-z]$' } | ForEach-Object { $exes.Add([string]$_.Value) } }
$out = [System.Collections.Generic.List[object]]::new(); $seen = @{}
foreach ($p in $progIds) {
  if ($seen.ContainsKey("p:$p")) { continue }; $seen["p:$p"] = 1
  $command = Cmd "$hkcr\$p"
  if (-not $command) { continue }
  $item = Get-ItemProperty -LiteralPath "$hkcr\$p"
  $name = [string]$item.FriendlyTypeName
  if (-not $name -or $name.StartsWith('@')) { $name = [string]$item.'(default)' }
  $out.Add([pscustomobject]@{ id = "progid:$p"; name = $name; command = [string]$command; isDefault = ($p -eq $default) })
}
foreach ($e in $exes) {
  if (-not $e -or $seen.ContainsKey("a:$e")) { continue }; $seen["a:$e"] = 1
  $command = Cmd "$hkcr\Applications\$e"
  if (-not $command) { continue }
  $out.Add([pscustomobject]@{ id = "app:$e"; name = ''; command = [string]$command; isDefault = ("Applications\$e" -eq $default) })
}
foreach ($o in $out) {
  $o.command = [Environment]::ExpandEnvironmentVariables($o.command)
  $exe = if ($o.command -match '^\s*"([^"]+)"') { $matches[1] } elseif ($o.command -match '^\s*(\S+)') { $matches[1] } else { '' }
  if ($exe -ieq 'mstsc.exe' -or $exe -ieq 'mstsc') {
    $o.command = '"' + [IO.Path]::Combine($env:SystemRoot, 'System32', 'mstsc.exe') + '"' + $o.command.TrimStart().Substring($matches[0].TrimStart().Length)
    $exe = [IO.Path]::Combine($env:SystemRoot, 'System32', 'mstsc.exe')
  }
  $exists = $exe -match '^[A-Za-z]:\\.+\.exe$' -and (Test-Path -LiteralPath $exe -PathType Leaf)
  $o | Add-Member -NotePropertyName available -NotePropertyValue $exists
  if ($exists) {
    $desc = (Get-Item -LiteralPath $exe).VersionInfo.FileDescription
    if ($desc) { $o.name = $desc } elseif (-not $o.name) { $o.name = [IO.Path]::GetFileNameWithoutExtension($exe) }
  }
}
'@@RDP_HANDLERS@@' + (ConvertTo-Json -Compress -Depth 3 -InputObject @($out))`;

const CLIENT_PREFIX = /^(?:mac|path|progid|app|freerdp):/;
const CLIENT_ID = { test: (/** @type {string} */ id) => CLIENT_PREFIX.test(id) && id.length <= 1030 &&
  id.length > id.indexOf(':') + 1 && ![...id].some((ch) => ch.charCodeAt(0) < 0x20 || ch === '\u007f') };
// Ids saved by earlier versions, which named five Mac clients and mstsc.
const LEGACY_IDS = {
  'windows-app': 'mac:com.microsoft.rdc.macos', 'ms-rdp': 'mac:com.microsoft.rdc.macos',
  'windows-app-beta': 'mac:com.microsoft.rdc.osx.beta',
  mstsc: 'auto', 'system-default': 'auto', 'royal-tsx': 'auto', 'jump-desktop': 'auto',
};

/** @param {unknown} id */
function normalizeClientId(id) {
  if (id === undefined || id === 'auto') return 'auto';
  if (typeof id === 'string' && Object.hasOwn(LEGACY_IDS, id)) return LEGACY_IDS[id];
  if (typeof id !== 'string' || !CLIENT_ID.test(id)) throw new Error('RDP 客户端无效');
  return id;
}

/** @type {(file: string, args: string[]) => Promise<string>} */
function runText(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => err ? reject(err) : resolve(stdout));
  });
}

/** Splits a registry open command into a program and arguments with the file put in place of %1/%L. */
function commandArgs(command, file) {
  // An option can contain a quoted segment, e.g. /file:"%1". Substitute only
  // after parsing, so spaces, quotes and non-ASCII characters stay in one argv.
  const tokens = [];
  const line = String(command);
  let quoted = false, started = false, word = '';
  for (let i = 0; i < line.length;) {
    if (!quoted && /\s/.test(line[i])) {
      if (started) tokens.push(word);
      started = false;
      word = '';
      i++;
      continue;
    }
    started = true;
    const begin = i;
    while (line[i] === '\\') i++;
    const n = i - begin;
    if (line[i] === '"') {
      word += '\\'.repeat(Math.floor(n / 2));
      if (n % 2) word += '"';
      else quoted = !quoted;
      i++;
    } else if (n) word += '\\'.repeat(n);
    else word += line[i++];
  }
  if (quoted) return { exe: '', args: [] };
  if (started) tokens.push(word);
  const exe = tokens.shift() || '';
  let placed = false;
  const args = [];
  for (const token of tokens) {
    if (/^%[*~]/.test(token) || /^%[2-9]$/.test(token)) continue;
    const next = token.replace(/%[1lL]/g, () => { placed = true; return file; });
    args.push(next);
  }
  if (!placed) args.push(file);
  return { exe, args };
}

async function discoverMac(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-deck-rdp-handlers-'));
  try {
    const script = path.join(dir, 'handlers.js');
    const probe = path.join(dir, 'probe.rdp');
    fs.writeFileSync(script, MAC_SCRIPT, { mode: 0o600 });
    fs.writeFileSync(probe, '', { mode: 0o600 });
    const apps = JSON.parse(await run('/usr/bin/osascript', ['-l', 'JavaScript', script, probe]));
    if (!Array.isArray(apps)) throw new Error('RDP 客户端列表无效');
    return apps.filter((app) => app && typeof app.path === 'string' && path.isAbsolute(app.path)).map((app) => ({
      id: app.bundleId ? `mac:${app.bundleId}` : `path:${app.path}`, name: String(app.name || path.basename(app.path, '.app')),
      available: true, appPath: app.path, isDefault: app.isDefault === true,
    })).filter((client) => CLIENT_ID.test(client.id));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Only the SDL client asks for a password or a certificate decision in a window; the X11 and
// Wayland clients ask on a terminal, which a desktop app does not have.
const LINUX_CLIENTS = ['sdl-freerdp3', 'sdl-freerdp'];
const NO_LINUX_CLIENT = '未找到 FreeRDP 的 SDL 客户端（sdl-freerdp3），请先用系统的包管理器安装 FreeRDP 3';

// FreeRDP reads a .rdp file as UTF-16 when it starts with that byte order mark, and otherwise as
// plain bytes; a UTF-8 byte order mark would become part of the first key and lose the address.
function freerdpFile(bytes) {
  const text = bytes.toString('utf8').replace(/^\ufeff/, '');
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

function isExecutable(file) {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
}

function discoverLinux(envPath = process.env.PATH, exists = isExecutable) {
  const dirs = String(envPath || '/usr/local/bin:/usr/bin:/bin').split(':').filter((dir) => path.posix.isAbsolute(dir));
  const found = [];
  for (const bin of LINUX_CLIENTS) {
    const file = dirs.map((dir) => path.posix.join(dir, bin)).find(exists);
    if (file) found.push({ id: `freerdp:${bin}`, name: 'FreeRDP', available: true, file, isDefault: !found.length });
  }
  return found;
}

async function discoverWindows(run, systemRoot) {
  const ps = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64');
  const stdout = await run(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded]);
  const marker = stdout.lastIndexOf('@@RDP_HANDLERS@@');
  if (marker < 0) throw new Error('RDP 客户端列表无效');
  const parsed = JSON.parse(stdout.slice(marker + '@@RDP_HANDLERS@@'.length).trim() || '[]');
  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.filter((item) => item && typeof item.id === 'string' && CLIENT_ID.test(item.id) && typeof item.command === 'string')
    .map((item) => {
      const { exe } = commandArgs(item.command, '');
      return {
        id: item.id, name: String(item.name || path.win32.basename(exe, '.exe') || item.id),
        available: item.available !== false && /^[a-z]:\\.+\.exe$/i.test(exe), command: item.command, isDefault: item.isDefault === true,
      };
    });
}

/**
 * @param {{ platform?: string, run?: (file: string, args: string[]) => Promise<string>, systemRoot?: string,
 *   envPath?: string, exists?: (file: string) => boolean }} [options]
 */
async function discoverClients({
  platform = process.platform, run = runText, systemRoot = process.env.SystemRoot || 'C:\\Windows',
  envPath = process.env.PATH, exists = isExecutable,
} = {}) {
  let clients = [];
  let error;
  try {
    if (platform === 'darwin') clients = await discoverMac(run);
    else if (platform === 'win32') clients = await discoverWindows(run, systemRoot);
    else if (platform === 'linux') clients = discoverLinux(envPath, exists);
  } catch (err) { error = err instanceof Error ? err.message : String(err); }
  return { platform, clients, hasHandler: clients.some((client) => client.available), ...(error ? { error } : {}) };
}

function clientCommand(list, id, rdpPath, systemRoot = process.env.SystemRoot || 'C:\\Windows') {
  const wanted = normalizeClientId(id);
  const usable = list.clients.filter((item) => item.available);
  if (list.platform === 'darwin') {
    if (wanted === 'auto') return { file: '/usr/bin/open', args: [rdpPath], detached: false };
    const client = usable.find((item) => item.id === wanted);
    if (!client) throw new Error('未找到可用的 RDP 客户端，可导出 .rdp 文件');
    return { file: '/usr/bin/open', args: ['-a', client.appPath, rdpPath], detached: false };
  }
  if (list.platform === 'linux') {
    const client = wanted === 'auto' ? usable.find((item) => item.isDefault) : usable.find((item) => item.id === wanted);
    if (!client) throw new Error(NO_LINUX_CLIENT);
    return { file: client.file, args: [rdpPath], detached: true };
  }
  if (list.platform !== 'win32') throw new Error('未找到可用的 RDP 客户端，可导出 .rdp 文件');
  const client = wanted === 'auto' ? usable.find((item) => item.isDefault) : usable.find((item) => item.id === wanted);
  if (!client) {
    if (wanted !== 'auto') throw new Error('未找到可用的 RDP 客户端，可导出 .rdp 文件');
    // The association could not be read: mstsc ships with every Windows.
    return { file: path.win32.join(systemRoot, 'System32', 'mstsc.exe'), args: [rdpPath], detached: true };
  }
  const { exe, args } = commandArgs(client.command, rdpPath);
  return { file: exe, args, detached: true };
}

module.exports = { discoverClients, clientCommand, commandArgs, normalizeClientId, freerdpFile, MAC_SCRIPT, WIN_SCRIPT };
