// @ts-check
'use strict';

const { psScript, psq, shScript, errLine } = require('./rexec');
const { detect } = require('./shellfs');
const { appFields, validAlias, validPort } = require('../shared/rdp-input');

const START = '@@RDP_JSON_START@@';
const END = '@@RDP_JSON_END@@';
const DEFAULT_RDP_PORT = 3389;

const WIN_KEYS = String.raw`
$terminalServer = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
$allowList = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Terminal Server\TSAppAllowList'
$applications = "$allowList\Applications"
$currentVersion = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
`;
const ADMIN = '[Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()';
const IS_ADMIN = `(${ADMIN}).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`;
const HOMES = 'Core|CoreN|CoreSingleLanguage|CoreCountrySpecific|CoreConnected(N|SingleLanguage|CountrySpecific)?';
const SUPPORTED_WINDOWS = `
$edition = (Get-ItemProperty -LiteralPath $currentVersion).EditionID
if (-not $edition -or $edition -match '^(${HOMES})$') { throw '此 Windows 版本不支持 RemoteApp' }
`;
const GUARD = `if (-not (${IS_ADMIN})) { throw 'NEED_ADMIN' }
${SUPPORTED_WINDOWS}`;
const WIN_JSON = `
function Write-RdpJson($data) {
  [Console]::Out.WriteLine('${START}' + (ConvertTo-Json -InputObject $data -Compress -Depth 5) + '${END}')
}
`;
const PROBE_WIN = String.raw`
$version = Get-ItemProperty -LiteralPath $currentVersion
$caption = try { (Get-CimInstance -ClassName Win32_OperatingSystem).Caption } catch { $version.ProductName }
$rdp = Get-ItemProperty -LiteralPath $terminalServer -ErrorAction SilentlyContinue
$port = Get-ItemProperty -LiteralPath "$terminalServer\WinStations\RDP-Tcp" -ErrorAction SilentlyContinue
$policy = Get-ItemProperty -LiteralPath $allowList -ErrorAction SilentlyContinue
$service = Get-Service -Name TermService -ErrorAction SilentlyContinue
$machinePolicy = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services' -ErrorAction SilentlyContinue
$deny = $rdp.fDenyTSConnections
if ($null -ne $machinePolicy.fDenyTSConnections) { $deny = $machinePolicy.fDenyTSConnections }
Write-RdpJson @{
  os = 'windows'; caption = [string]$caption; productName = [string]$version.ProductName
  editionId = [string]$version.EditionID; build = [string]$version.CurrentBuild
  isAdmin = ${IS_ADMIN}; rdpEnabled = ($null -ne $deny -and $deny -eq 0)
  policyManaged = ($null -ne $machinePolicy.fDenyTSConnections)
  serviceStatus = if ($service) { [string]$service.Status } else { 'Missing' }
  rdpPort = [int]$port.PortNumber; allowListDisabled = ($policy.fDisabledAllowList -eq 1)
  registeredCount = @(Get-ChildItem -LiteralPath $applications -ErrorAction SilentlyContinue).Count
}
`;

const PROBE_POSIX = String.raw`
case "$(uname -s)" in
  Darwin) printf '%s\n' '${START}{"os":"macos"}${END}' ;;
  Linux)
    installed=false
    running=false
    port=3389
    if command -v xrdp >/dev/null 2>&1 || [ -x /usr/sbin/xrdp ] || [ -r /etc/xrdp/xrdp.ini ]; then
      installed=true
    fi
    if { command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet xrdp; } ||
       { command -v pgrep >/dev/null 2>&1 && pgrep -x xrdp >/dev/null 2>&1; }; then
      installed=true
      running=true
    fi
    if [ -r /etc/xrdp/xrdp.ini ]; then
      configured=$(awk '
        /^\[/ { globals = (tolower($0) ~ /^\[globals\][[:space:]]*$/) }
        globals && /^[[:space:]]*port[[:space:]]*=/ {
          sub(/^[^=]*=[[:space:]]*/, ""); sub(/[[:space:];#].*$/, "")
          if ($0 ~ /^tcp[46]?:\/\//) sub(/^.*:/, "")
          if ($0 ~ /^[0-9]+$/ && $0 > 0 && $0 <= 65535) { printf "%d", $0; exit }
        }' /etc/xrdp/xrdp.ini)
      [ -z "$configured" ] || port=$configured
    fi
    printf '${START}{"os":"linux","xrdpInstalled":%s,"xrdpRunning":%s,"rdpPort":%s}${END}\n' "$installed" "$running" "$port"
    ;;
  *) printf '%s\n' '${START}{"os":"other"}${END}' ;;
esac
`;

const SCAN_WIN = String.raw`${SUPPORTED_WINDOWS}
$registered = @(Get-ChildItem -LiteralPath $applications -ErrorAction SilentlyContinue | Select-Object -First 500 | ForEach-Object {
  $item = Get-ItemProperty -LiteralPath $_.PSPath
  @{
    alias = $_.PSChildName; name = [string]$item.Name; path = [Environment]::ExpandEnvironmentVariables([string]$item.Path)
    args = if ($item.CommandLineSetting -eq 2) { [string]$item.RequiredCommandLine } else { '' }
  }
})
$roots = @($env:ProgramData, $env:APPDATA) | Where-Object { $_ } | ForEach-Object {
  Join-Path $_ 'Microsoft\Windows\Start Menu\Programs'
}
$ws = try { New-Object -ComObject WScript.Shell } catch { $null }
$installed = @(if ($ws) {
  Get-ChildItem -LiteralPath $roots -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue |
    Select-Object -First 500 | ForEach-Object {
      try {
        $link = $ws.CreateShortcut($_.FullName)
        $target = [Environment]::ExpandEnvironmentVariables($link.TargetPath)
        if ($target -match '\.exe$' -and (Test-Path -LiteralPath $target -PathType Leaf) -and
            ($_.BaseName + ' ' + [IO.Path]::GetFileNameWithoutExtension($target)) -notmatch
            'uninstall|unins[0-9]+|卸载|帮助|readme|manual|website|updat(er|e)') {
          @{
            name = $_.BaseName; path = $target; args = [string]$link.Arguments
            workingDir = [Environment]::ExpandEnvironmentVariables([string]$link.WorkingDirectory)
          }
        }
      } catch {}
    }
})
$running = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } |
  Select-Object -First 500 | ForEach-Object {
    $exePath = try { $_.MainModule.FileName } catch { '' }
    if ($exePath) {
      @{ pid = $_.Id; processName = $_.ProcessName; title = $_.MainWindowTitle; path = $exePath }
    }
  })
Write-RdpJson @{ installed = $installed; running = $running; registered = $registered }
`;

function readRdpJson(output) {
  for (const line of String(output).split('\n').reverse()) {
    const start = line.indexOf(START);
    const end = line.lastIndexOf(END);
    if (start < 0 || end <= start) continue;
    try {
      const value = JSON.parse(line.slice(start + START.length, end));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {}
  }
  throw new Error('未收到有效的 RDP 探测结果');
}

function probeResult(raw) {
  const rdpPort = validPort(raw.rdpPort) ? raw.rdpPort : DEFAULT_RDP_PORT;
  if (raw.os === 'windows') {
    const editionId = String(raw.editionId || '').slice(0, 96);
    const isHome = new RegExp(`^(?:${HOMES})$`, 'i').test(editionId);
    const isAdmin = raw.isAdmin === true;
    const rdpEnabled = raw.rdpEnabled === true;
    const serviceStatus = String(raw.serviceStatus || 'Missing').slice(0, 32);
    const desktopSupported = !!editionId && !isHome;
    const allowListDisabled = raw.allowListDisabled === true;
    const registeredCount = Number.isSafeInteger(raw.registeredCount) ? Math.max(0, raw.registeredCount) : 0;
    const readyForDesktop = desktopSupported && rdpEnabled && serviceStatus === 'Running';
    const readyForRemoteApp = readyForDesktop && (allowListDisabled || registeredCount > 0 || isAdmin);
    const issues = [];
    if (isHome) issues.push('Windows Home 不支持作为原生 RDP 服务端');
    else if (!desktopSupported) issues.push('未能识别 Windows 版本');
    else {
      if (!rdpEnabled) issues.push('远程桌面当前未开启');
      if (serviceStatus !== 'Running') issues.push('远程桌面服务 TermService 尚未运行');
      if (!allowListDisabled && !registeredCount && !isAdmin) issues.push('白名单暂无已放行应用');
    }
    return {
      os: 'windows', caption: String(raw.caption || raw.productName || 'Windows').slice(0, 160),
      editionId, isHome, build: String(raw.build || '').slice(0, 24), isAdmin, rdpPort,
      rdpEnabled, serviceStatus, policyManaged: raw.policyManaged === true,
      allowListDisabled, allowListMode: allowListDisabled ? 'disabled' : 'allowlist', registeredCount,
      desktopSupported, remoteAppSupported: desktopSupported, readyForDesktop, readyForRemoteApp, issues,
    };
  }
  if (raw.os === 'linux') {
    const xrdpRunning = raw.xrdpRunning === true;
    const xrdpInstalled = xrdpRunning || raw.xrdpInstalled === true;
    const issues = xrdpRunning ? [] : [xrdpInstalled ? 'xrdp 已安装，服务尚未运行' : 'Linux 可通过 xrdp 提供完整远程桌面'];
    return { os: 'linux', caption: 'Linux', desktopSupported: true, remoteAppSupported: false,
      readyForDesktop: xrdpRunning, readyForRemoteApp: false, xrdpInstalled, xrdpRunning, rdpPort, issues };
  }
  const os = raw.os === 'macos' ? 'macos' : 'other';
  const caption = os === 'macos' ? 'macOS' : '未知系统';
  return { os, caption, desktopSupported: false, remoteAppSupported: false, readyForDesktop: false,
    readyForRemoteApp: false, rdpPort, issues: [`${caption}没有可用的原生 RDP 服务端`] };
}

async function run(conn, command, maxBytes = 64 * 1024) {
  const result = await conn.exec(command, { timeoutMs: 25000, maxBytes });
  if (result.timedOut) throw new Error('远端 RDP 操作超时');
  if (result.truncated) throw new Error('远端 RDP 响应超出大小限制');
  if (result.code !== 0) throw new Error(errLine(result) || '远程 RDP 操作失败');
  return result.stdout;
}

function powershell(conn, operation, body, maxBytes = undefined) {
  return run(conn, psScript(`# Soleil RDP ${operation}\n${WIN_KEYS}${WIN_JSON}${body}`), maxBytes);
}

async function inspect(conn) {
  const output = await detect(conn) === 'windows' ?
    await powershell(conn, 'probe', PROBE_WIN) : await run(conn, shScript(PROBE_POSIX));
  return probeResult(readRdpJson(output));
}

function configureScript(options, policyManaged) {
  const { enableRdp, allowListMode } = options;
  const commands = [];
  if (enableRdp !== undefined) {
    if (policyManaged) throw new Error('远程桌面由组策略管理，请在目标机更改对应的组策略');
    commands.push(String.raw`if ($null -ne (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services' -ErrorAction SilentlyContinue).fDenyTSConnections) { throw '远程桌面由组策略管理' }`);
    commands.push(`Set-ItemProperty -LiteralPath $terminalServer -Name 'fDenyTSConnections' -Value ${enableRdp ? 0 : 1} -Type DWord`);
    if (enableRdp) commands.push('Set-Service -Name TermService -StartupType Automatic', 'Start-Service -Name TermService');
  }
  if (allowListMode !== undefined) {
    commands.push('if (-not (Test-Path -LiteralPath $allowList)) { New-Item -Path $allowList -Force | Out-Null }');
    commands.push(`Set-ItemProperty -LiteralPath $allowList -Name 'fDisabledAllowList' -Value ${allowListMode === 'disabled' ? 1 : 0} -Type DWord`);
  }
  return ["$ErrorActionPreference = 'Stop'", WIN_KEYS.trim(), GUARD.trim(), ...commands].join('\r\n');
}

function validateConfigure({ enableRdp, allowListMode, previewOnly }) {
  if (previewOnly !== undefined && typeof previewOnly !== 'boolean') throw new Error('RDP 预览选项无效');
  if (enableRdp !== undefined && typeof enableRdp !== 'boolean') throw new Error('RDP 开关无效');
  if (allowListMode !== undefined && allowListMode !== 'allowlist' && allowListMode !== 'disabled') {
    throw new Error('RemoteApp 白名单策略无效');
  }
  if (enableRdp === undefined && allowListMode === undefined) throw new Error('请选择要变更的 RDP 设置');
}

function assertSupported(status) {
  if (!status.remoteAppSupported) throw new Error(status.issues[0] || '此主机不支持 RemoteApp');
}

async function configure(conn, options, beforeWrite) {
  const status = await inspect(conn);
  assertSupported(status);
  const manualScript = configureScript(options, status.policyManaged);
  if (!status.isAdmin || options.previewOnly) return { code: status.isAdmin ? 'PREVIEW' : 'NEED_ADMIN', manualScript };
  await beforeWrite(conn);
  await powershell(conn, 'configure', manualScript);
  return inspect(conn);
}

const appKey = (app) => JSON.stringify([app.path.toLowerCase(), app.args]);
const rows = (value) => Array.isArray(value) ? value.slice(0, 500) : [];
function scanResult(raw) {
  const registered = rows(raw.registered).flatMap((item) => {
    if (!validAlias(item?.alias)) return [];
    try { return [{ ...appFields(item), alias: item.alias, registered: true }]; } catch { return []; }
  });
  const registeredByApp = new Map(registered.map((app) => [appKey(app), app]));
  const installed = new Map();
  for (const item of rows(raw.installed)) {
    try {
      const app = appFields(item);
      const key = appKey(app);
      if (!installed.has(key)) {
        const match = registeredByApp.get(key);
        installed.set(key, match ? { ...app, alias: match.alias, registered: true } : app);
      }
    } catch {}
  }
  const running = rows(raw.running).flatMap((item) => {
    if (!Number.isSafeInteger(item?.pid) || item.pid < 1 || !item.title) return [];
    try {
      const app = appFields({ name: item.processName, path: item.path });
      const match = registeredByApp.get(appKey(app));
      return [{ ...app, pid: item.pid, title: String(item.title).replace(/\s+/g, ' ').slice(0, 256),
        ...(match && { alias: match.alias, registered: true }) }];
    } catch { return []; }
  });
  return { installed: [...installed.values()], running, registered };
}

async function listApps(conn) {
  if (await detect(conn) !== 'windows') throw new Error('此主机不支持 RemoteApp 应用扫描');
  return scanResult(readRdpJson(await powershell(conn, 'apps', SCAN_WIN, 2 * 1024 * 1024)));
}

function appScript(alias, app) {
  const key = `$key = Join-Path $applications ${psq(alias)}`;
  if (!app) return String.raw`${GUARD}
${key}
if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key -Recurse -Force }
`;
  const settings = [
    ['Name', app.name], ['Path', app.path], ['VPath', app.path],
    ...(app.args ? [['RequiredCommandLine', app.args]] : []),
    ['CommandLineSetting', app.args ? 2 : 0], ['ShowInTSWA', 1],
  ].map(([name, value]) => {
    const type = typeof value === 'number' ? 'DWord' : 'String';
    return `  Set-ItemProperty -LiteralPath $key -Name '${name}' -Value ${type === 'String' ? psq(value) : value} -Type ${type}`;
  });
  return String.raw`${GUARD}
${key}
if (-not (Test-Path -LiteralPath ${psq(app.path)} -PathType Leaf)) { throw '目标 .exe 文件不存在' }
if (-not (Test-Path -LiteralPath $applications)) { New-Item -Path $applications -Force | Out-Null }
if (Test-Path -LiteralPath $key) { throw '此应用别名已存在，请重新扫描应用' }
New-Item -Path $key | Out-Null
try {
${settings.join('\n')}
} catch {
  Remove-Item -LiteralPath $key -Recurse -Force -ErrorAction SilentlyContinue
  throw
}
`;
}

async function changeApp(conn, alias, app, beforeWrite) {
  const status = await inspect(conn);
  assertSupported(status);
  if (!status.isAdmin) return { code: 'NEED_ADMIN' };
  await beforeWrite(conn);
  await powershell(conn, app ? 'registerApp' : 'unregisterApp', appScript(alias, app));
  return { ok: true, alias };
}

async function checkRdpSession(engine, peer, sessionEpoch, conn) {
  const live = () => peer?.role === 'gui' && !peer.closed && engine.clients.has(peer) &&
    Number.isSafeInteger(sessionEpoch) && (!conn || engine.pool.conns.get(conn.key) === conn);
  if (!live() || await peer.call('gui.rdpCheck', { sessionEpoch }, 10000) !== true || !live()) {
    throw new Error('应用会话或主机连接已变更，请重新操作');
  }
}

const isRdpWrite = (method) => ['rdp.configure', 'rdp.registerApp', 'rdp.unregisterApp'].includes(method);

async function handleRdp(engine, method, params, peer) {
  if (!engine.rdp || peer?.role !== 'gui' || !engine.clients.has(peer)) throw new Error('远程应用仅供本机桌面使用');
  if (method === 'rdp.bridgeList') return engine.rdp.list();
  const { hostId, remotePort, alias, sessionEpoch } = params;
  if (typeof hostId !== 'string' || !engine.host(hostId)) throw new Error('主机不存在');
  if (method === 'rdp.bridgeClose') return engine.rdp.close(hostId);
  if (method === 'rdp.bridgeOpen') {
    const options = {};
    if (params.remoteHost !== undefined) options.remoteHost = params.remoteHost;
    if (params.bindHost !== undefined) options.bindHost = params.bindHost;
    return engine.rdp.open(hostId, remotePort, options);
  }

  let app;
  if (method === 'rdp.configure') validateConfigure(params);
  if (method === 'rdp.registerApp' || method === 'rdp.unregisterApp') {
    if (!validAlias(alias)) throw new Error('应用别名须为 1–64 位英文字母、数字、点、下划线或短横线');
    if (method === 'rdp.registerApp') app = appFields(params);
  }
  const beforeWrite = (conn) => checkRdpSession(engine, peer, sessionEpoch, conn);
  if (isRdpWrite(method)) await beforeWrite(undefined);
  const conn = await engine.pool.acquire(hostId, { interactive: true });
  try {
    switch (method) {
      case 'rdp.probe': return await inspect(conn);
      case 'rdp.configure': return await configure(conn, params, beforeWrite);
      case 'rdp.apps': return await listApps(conn);
      case 'rdp.registerApp':
      case 'rdp.unregisterApp': return await changeApp(conn, alias, app, beforeWrite);
      default: throw new Error(`未知方法 ${method}`);
    }
  } finally { conn.unref(); }
}

module.exports = { handleRdp, isRdpWrite, probeResult, readRdpJson };
