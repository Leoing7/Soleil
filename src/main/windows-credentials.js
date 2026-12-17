'use strict';
const path = require('node:path');
const { execFile } = require('node:child_process');

// ---- Windows Credential Manager, through PowerShell; the password travels on stdin only ----
const CRED_PS = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
trap { [Console]::Out.Write('ERR:Credential Manager'); exit 1 }
$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class SoleilCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWriteW(ref CREDENTIAL c, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  const int NotFound = 1168;
  static bool Owned(string target, string owner, bool legacy) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) {
      int error = Marshal.GetLastWin32Error();
      if (error == NotFound) return false;
      throw new System.ComponentModel.Win32Exception(error);
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      return c.Comment == owner || (legacy && String.IsNullOrEmpty(c.Comment));
    } finally { CredFree(p); }
  }
  public static void Write(string target, string user, string pw, string owner, bool legacy) {
    if (Exists(target) && !Owned(target, owner, legacy)) throw new InvalidOperationException("Credential already belongs to another connection");
    byte[] b = Encoding.Unicode.GetBytes(pw); IntPtr p = Marshal.AllocHGlobal(b.Length);
    try { Marshal.Copy(b, 0, p, b.Length);
      CREDENTIAL c = new CREDENTIAL(); c.Type = 1; c.Comment = owner; c.TargetName = target; c.UserName = user; c.CredentialBlob = p; c.CredentialBlobSize = b.Length; c.Persist = 2;
      if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    finally { Marshal.Copy(new byte[b.Length], 0, p, b.Length); Marshal.FreeHGlobal(p); Array.Clear(b, 0, b.Length); }
  }
  public static void Delete(string target, string owner, bool legacy) {
    if (!Owned(target, owner, legacy)) return;
    if (!CredDeleteW(target, 1, 0)) {
      int error = Marshal.GetLastWin32Error();
      if (error != NotFound) throw new System.ComponentModel.Win32Exception(error);
    }
  }
  public static bool Exists(string target) {
    IntPtr p;
    if (CredReadW(target, 1, 0, out p)) { CredFree(p); return true; }
    int error = Marshal.GetLastWin32Error();
    if (error == NotFound) return false;
    throw new System.ComponentModel.Win32Exception(error);
  }
}
'@
switch ($req.op) {
  'write' { [SoleilCred]::Write($req.target, $req.user, $req.password, $req.owner, $req.legacy); 'ok' }
  'delete' { [SoleilCred]::Delete($req.target, $req.owner, $req.legacy); 'ok' }
  'exists' { if ([SoleilCred]::Exists($req.target)) { 'yes' } else { 'no' } }
}`;

function powershell(script, input, run = execFile) {
  const ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    const child = run(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 30000, encoding: 'utf8' }, (err, stdout) => {
        const out = String(stdout).trim();
        if (err || out.startsWith('ERR:') || (script === CRED_PS && !['yes', 'no', 'ok'].includes(out))) {
          reject(new Error(script === CRED_PS ? '凭据操作失败，请检查 Windows 凭据权限或同地址的现有凭据' : '无法切换到远程桌面窗口'));
        }
        else resolve(out);
      });
    child.stdin?.on('error', reject);
    child.stdin?.end(input, 'utf8');
  });
}

const credentials = {
  write: (target, user, password, id, legacy) => powershell(CRED_PS, JSON.stringify({ op: 'write', target, user, password, owner: 'Soleil/' + id, legacy })),
  remove: (target, id, legacy = false) => powershell(CRED_PS, JSON.stringify({ op: 'delete', target, owner: 'Soleil/' + id, legacy })),
  exists: async (target) => (await powershell(CRED_PS, JSON.stringify({ op: 'exists', target }))) === 'yes',
};

module.exports = { powershell, credentials, CRED_PS };
