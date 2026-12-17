// @ts-check
'use strict';

// The fixed scripts that read a routing table and switch one Soleil route rule on or off.
// Every value in them has passed validRule (routes.js) and is quoted besides.

const { shq, psq } = require('./rexec');

const LINUX_READ = `export LC_ALL=C
command -v ip >/dev/null 2>&1 || { echo "ERR 找不到 ip 命令" >&2; exit 127; }
ip -4 route show table main || exit 1
echo @@SDV6
ip -6 route show table main 2>/dev/null
exit 0`;

const MAC_READ = 'export LC_ALL=C; exec netstat -rn';

const WINDOWS_READ = `
$metrics = @{}
Get-NetIPInterface | ForEach-Object { $metrics["$($_.InterfaceIndex)/$([string]$_.AddressFamily)"] = [int]$_.InterfaceMetric }
$rows = @(Get-NetRoute -PolicyStore ActiveStore | ForEach-Object {
  $family = [string]$_.AddressFamily
  @{ dest = $_.DestinationPrefix; hop = $_.NextHop; iface = $_.InterfaceAlias; family = $family; proto = [string]$_.Protocol
     metric = [int]$_.RouteMetric + [int]$metrics["$($_.InterfaceIndex)/$family"] }
})
[Console]::Out.WriteLine((ConvertTo-Json -InputObject $rows -Compress))`;

// Who is asking: root / administrator, and the client address of this SSH session.
const POSIX_INFO = 'id -u; printf "%s\\n" "$SSH_CLIENT"';
const WINDOWS_INFO = `$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
[Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ admin = $admin; client = [string]$env:SSH_CLIENT } -Compress))`;

const tag = (rule) => `sshdeck-route-${rule.id}`;

/** ip route plus iptables / ip6tables rules tagged with the rule id. */
function linuxScript(rule, on) {
  const ip = `ip ${rule.family === 6 ? '-6' : '-4'} route`;
  const spec = [shq(rule.dest), rule.gateway && `via ${shq(rule.gateway)}`, rule.iface && `dev ${shq(rule.iface)}`, rule.metric != null && `metric ${rule.metric}`].filter(Boolean).join(' ');
  const tables = rule.family === 6 ? 'ip6tables' : 'iptables';
  const comment = `-m comment --comment ${shq(tag(rule))} -j ACCEPT`;
  const input = `INPUT -s ${shq(rule.dest)} ${comment}`;
  const output = `OUTPUT -d ${shq(rule.dest)} ${comment}`;
  const dropFirewall = `if command -v ${tables} >/dev/null 2>&1; then
  while ${tables} -D ${input} 2>/dev/null; do :; done
  while ${tables} -D ${output} 2>/dev/null; do :; done
fi`;
  if (!on) return `export LC_ALL=C\n${ip} del ${spec} 2>/dev/null || true\n${dropFirewall}\necho OK`;
  const firewall = !rule.firewall ? 'echo SKIPFW' : `if command -v ${tables} >/dev/null 2>&1; then
  if ${tables} -I ${input} && ${tables} -I ${output}; then echo FW; else
    ${ip} del ${spec} 2>/dev/null
    ${dropFirewall}
    echo "ERR 无法添加防火墙规则" >&2; exit 1
  fi
else echo NOFW; fi`;
  return `export LC_ALL=C
${dropFirewall}
out=$(${ip} add ${spec} 2>&1) || { echo "ERR $out" >&2; exit 1; }
${firewall}`;
}

/** route add / delete. The built-in macOS firewall allows programs, not networks: nothing to open there. */
function macScript(rule, on) {
  const family = rule.family === 6 ? ' -inet6' : '';
  const target = rule.host ? `-host ${shq(rule.addr)}` : `-net ${shq(rule.dest)}`;
  if (!on) return `export LC_ALL=C\nroute -n delete${family} ${target}${rule.gateway ? ' ' + shq(rule.gateway) : ''} >/dev/null 2>&1 || true\necho OK`;
  const via = rule.gateway ? shq(rule.gateway) : `-interface ${shq(rule.iface)}`;
  return `export LC_ALL=C
out=$(route -n add${family} ${target} ${via} 2>&1) || { echo "ERR $out" >&2; exit 1; }
case "$out" in *"route:"*|*"File exists"*) echo "ERR $out" >&2; exit 1;; esac
echo SKIPFW`;
}

/** New-NetRoute in the active store (gone after a restart) plus two firewall rules named after the rule id. */
function windowsScript(rule, on) {
  const names = `@(${psq(`SSHDeck-Route-${rule.id}-In`)}, ${psq(`SSHDeck-Route-${rule.id}-Out`)})`;
  const dropFirewall = `Remove-NetFirewallRule -Name ${names} -ErrorAction SilentlyContinue`;
  const mine = `Get-NetRoute -DestinationPrefix ${psq(rule.dest)} -PolicyStore ActiveStore -ErrorAction SilentlyContinue | Where-Object { ${
    rule.gateway ? `$_.NextHop -eq ${psq(rule.gateway)}` : '$true'} -and ${rule.iface ? `$_.InterfaceAlias -eq ${psq(rule.iface)}` : '$true'} }`;
  const dropRoute = `${mine} | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue`;
  if (!on) return `${dropRoute}\n${dropFirewall}\n$SDOUT = 'OK'`;
  const rule2 = (direction, suffix, label) => `New-NetFirewallRule -Name ${psq(`SSHDeck-Route-${rule.id}-${suffix}`)} -DisplayName ${psq(`Soleil 路由 ${rule.dest}（${label}）`)} -Group 'Soleil 路由' -Direction ${direction} -RemoteAddress ${psq(rule.dest)} -Action Allow -Profile Any | Out-Null`;
  return [
    dropFirewall,
    `$p = @{ DestinationPrefix = ${psq(rule.dest)}; PolicyStore = 'ActiveStore'; Confirm = $false }`,
    rule.gateway ? `$p.NextHop = ${psq(rule.gateway)}` : '',
    rule.iface ? `$p.InterfaceAlias = ${psq(rule.iface)}`
      : `$p.InterfaceIndex = (Find-NetRoute -RemoteIPAddress ${psq(rule.gateway)} | Select-Object -First 1).InterfaceIndex`,
    rule.metric != null ? `$p.RouteMetric = ${rule.metric}` : '',
    'New-NetRoute @p | Out-Null',
    rule.firewall ? `try {\n${rule2('Inbound', 'In', '入站')}\n${rule2('Outbound', 'Out', '出站')}\n} catch { ${dropRoute}; ${dropFirewall}; throw }` : '',
    `$SDOUT = ${rule.firewall ? "'FW'" : "'SKIPFW'"}`,
  ].filter(Boolean).join('\n');
}

const READ = { Linux: LINUX_READ, Darwin: MAC_READ, Windows: WINDOWS_READ };
const APPLY = { Linux: linuxScript, Darwin: macScript, Windows: windowsScript };

module.exports = { READ, APPLY, POSIX_INFO, WINDOWS_INFO };
