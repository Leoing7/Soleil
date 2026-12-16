'use strict';

// Match the Windows OpenSSH installer rule, including the well-known group SID.
const WINDOWS_AUTHORIZED_PATH = String.raw`
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$admin = $false
try { $admin = (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or [bool]($id.Groups | Where-Object { $_.Value -eq 'S-1-5-32-544' }) } catch {}
$text = $null
try { $text = [IO.File]::ReadAllText((Join-Path $env:ProgramData 'ssh\sshd_config')) } catch {}
$adminFile = $admin -and ($null -eq $text -or $text -match '(?im)^\s*Match\s+Group\s+administrators')
if ($adminFile) { $d = Join-Path $env:ProgramData 'ssh'; $f = Join-Path $d 'administrators_authorized_keys' }
else { $d = Join-Path $env:USERPROFILE '.ssh'; $f = Join-Path $d 'authorized_keys' }
`;

module.exports = { WINDOWS_AUTHORIZED_PATH };
