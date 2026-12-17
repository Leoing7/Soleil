'use strict';
// File snapshots are shared by the desktop, remote service and the SSH editor.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
// Called through the module so tests can count PowerShell starts.
const childProcess = require('node:child_process');
const execFileSync = (...args) => childProcess.execFileSync(...args);
const stale = () => new Error('配置已在外部改变，请重新载入并重新预览');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function snapshot(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (!stat) return { file, exists: false, bytes: Buffer.alloc(0), version: '-', mode: 0o600 };
  const target = stat.isSymbolicLink() ? fs.realpathSync(file) : undefined;
  if (!(target ? fs.statSync(target) : stat).isFile()) throw new Error('配置不是普通文件：' + file);
  const fd = fs.openSync(target || file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || !target && (actual.ino !== stat.ino || actual.dev !== stat.dev)) throw stale();
    const bytes = fs.readFileSync(fd), end = fs.fstatSync(fd), named = fs.statSync(file);
    if (actual.ino !== named.ino || actual.dev !== named.dev || actual.size !== bytes.length ||
        actual.mtimeMs !== end.mtimeMs || actual.size !== end.size) throw stale();
    return { file, exists:true, bytes, target, mode:actual.mode & 0o777,
      version:[end.dev,end.ino,end.mode,target || '',hash(bytes)].join(':') };
  } finally { fs.closeSync(fd); }
}

// Resolve the nearest existing ancestor, including symlinks above a new file.
function contained(base, file) {
  const root = fs.realpathSync(base);
  let ancestor = file;
  for (;;) {
    try { fs.lstatSync(ancestor); break; }
    catch (err) {
      if (err.code !== 'ENOENT' || path.dirname(ancestor) === ancestor) throw err;
      ancestor = path.dirname(ancestor);
    }
  }
  const real = path.resolve(fs.realpathSync(ancestor),path.relative(ancestor,file));
  const relative = path.relative(root,real);
  return relative !== '..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative);
}

function writable(before) {
  if (before.target) throw new Error('符号链接指向 ' + before.target + '，请在编辑器中修改');
  if (snapshot(before.file).version !== before.version) throw stale();
}

// Apply the descriptor at creation. Setting it later lets NTFS merge parent ACEs into config.d.
const powershell = () => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
// One PowerShell start costs ~0.4 s on Windows, and a save creates several entries (backup and
// staging file per changed file). All entries of one save go to one run: a manifest on stdin, one
// line per entry, "to|from|kind|data" with each field Base64 (paths as UTF-8). All or nothing:
// on any failure the entries this run created are removed before it fails.
const createWindowsEntries = String.raw`
$ErrorActionPreference = 'Stop'
$sections = [Security.AccessControl.AccessControlSections]'Owner,Access'
function Text($field) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($field)) }
function Descriptor($acl) {
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  # NTFS may clear the auto-inheritance bookkeeping bit on creation. Keep every ACE and protection flag.
  $autoInherited = [Security.AccessControl.ControlFlags]::DiscretionaryAclAutoInherited
  $raw.SetFlags($raw.ControlFlags -band (-bnot [int]$autoInherited))
  $raw.GetSddlForm($sections)
}
function New-Entry($path, $from, $kind, [byte[]]$bytes) {
  # FAT volumes store no per-file ACL. Keep exclusive creation and the same flush semantics.
  $volume = [IO.Path]::GetPathRoot($path)
  if ($volume -match '^[A-Za-z]:' -and [IO.DriveInfo]::new($volume).DriveFormat -in @('FAT','FAT32','exFAT')) {
    if ($kind -eq 'directory') { [void][IO.Directory]::CreateDirectory($path); return }
    $stream = [IO.File]::Open($path, 'CreateNew', 'Write', 'Read')
    try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) }
    catch { $stream.Dispose(); [IO.File]::Delete($path); throw }
    finally { $stream.Dispose() }
    return
  }
  if ($from) {
    $source = Get-Acl -LiteralPath $from
  } else {
    # A fresh Windows user may not have an OpenSSH config to copy yet.
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $source = [Security.AccessControl.FileSecurity]::new()
    $source.SetOwner($user)
    $source.SetAccessRuleProtection($true, $false)
    $source.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
  }
  $expected = Descriptor $source
  $verify = {
    if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point' }
    if ((Descriptor (Get-Acl -LiteralPath $path)) -cne $expected) { throw 'SSH configuration owner or DACL mismatch' }
  }
  if ($kind -eq 'directory') {
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetSecurityDescriptorSddlForm($source.GetSecurityDescriptorSddlForm($sections), $sections)
    [void][IO.Directory]::CreateDirectory($path, $security)
    & $verify
    return
  }
  $security = [Security.AccessControl.FileSecurity]::new()
  $security.SetSecurityDescriptorSddlForm($source.GetSecurityDescriptorSddlForm($sections), $sections)
  $file = [IO.FileStream]::new($path, 'CreateNew', [Security.AccessControl.FileSystemRights]::Write, 'Read', 65536, 'None', $security)
  try {
    & $verify
    $file.Write($bytes, 0, $bytes.Length)
    $file.Flush($true)
  } catch {
    $file.Dispose()
    [IO.File]::Delete($path)
    throw
  } finally { $file.Dispose() }
}
$created = [Collections.Generic.List[object]]::new()
try {
  foreach ($line in [Console]::In.ReadToEnd().Split([char]10)) {
    if (-not $line.Trim()) { continue }
    $to, $from, $kind, $data = $line.Trim().Split('|')
    $path = Text $to
    New-Entry $path (Text $from) (Text $kind) ([Convert]::FromBase64String($data))
    $created.Add(@($path, (Text $kind)))
  }
} catch {
  for ($i = $created.Count - 1; $i -ge 0; $i--) {
    try { if ($created[$i][1] -eq 'directory') { [IO.Directory]::Delete($created[$i][0]) } else { [IO.File]::Delete($created[$i][0]) } } catch { }
  }
  throw
}
`;

const b64 = value => Buffer.from(value).toString('base64');

// Most files only carry the access entries they inherit from their folder. A new file next to
// such a reference inherits the same entries, so it is created directly and compared with
// icacls (tens of milliseconds) instead of starting PowerShell (0.4 s or more, on the main
// thread). Anything else (explicit or protected entries, another folder, a directory, a
// missing reference, a FAT volume, any icacls failure) still goes through PowerShell.
const icacls = () => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');

// The DACL of a file as SDDL access entries, from icacls /save: SIDs rather than account names,
// so the result does not depend on the system language. Null when it cannot be read.
function savedAcl(file) {
  const out = path.join(os.tmpdir(), 'soleil-acl-' + crypto.randomUUID());
  try {
    execFileSync(icacls(), [file, '/save', out, '/q'], { windowsHide: true, stdio: 'pipe' });
    const lines = fs.readFileSync(out, 'utf16le').replace(/^\uFEFF/, '').split(/\r?\n/);
    const dacl = /^D:([A-Z]*)((?:\([^)]*\))+)$/.exec((lines[1] || '').trim());
    return dacl ? { protected: dacl[1].includes('P'), entries: dacl[2] } : null;
  } catch { return null; } finally {
    try { fs.unlinkSync(out); } catch { /* nothing was written */ }
  }
}

const statKey = stat => stat.ino + ':' + stat.ctimeMs; // ctime moves when the ACL changes
const referenceAcls = new Map(); // reference → { key, acl }
// Folders whose new files did not match their reference. Keyed by the folder's identity only (its
// ctime moves with every file created in it); a refusal only costs speed, never correctness.
const refusedFolders = new Map(); // reference + folder → reference key + folder inode

function inheritedOnlyAcl(reference) {
  const stat = fs.statSync(reference, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const key = statKey(stat), cached = referenceAcls.get(reference);
  const acl = cached?.key === key ? cached.acl : savedAcl(reference);
  referenceAcls.set(reference, { key, acl });
  const entries = acl && !acl.protected ? acl.entries.match(/\([^)]*\)/g) : null;
  return entries?.every(entry => entry.split(';')[1]?.includes('ID')) ? acl.entries : null;
}

function createInherited(entry) {
  if (entry.bytes === undefined || !entry.reference) return false;
  const folder = path.dirname(entry.file);
  const folderStat = fs.statSync(folder, { throwIfNoEntry: false });
  if (!folderStat?.isDirectory()) return false;
  const refStat = fs.statSync(entry.reference, { throwIfNoEntry: false });
  if (!refStat) return false;
  const refused = entry.reference + '\0' + folder, refusal = statKey(refStat) + '|' + folderStat.ino;
  if (refusedFolders.get(refused) === refusal) return false;
  const expected = inheritedOnlyAcl(entry.reference);
  if (!expected) return false;
  const fd = fs.openSync(entry.file, 'wx', 0o600);
  let keep = false;
  try {
    const actual = savedAcl(entry.file);
    if (actual?.protected || actual?.entries !== expected) {
      refusedFolders.set(refused, refusal);
      return false;
    }
    fs.writeFileSync(fd, entry.bytes);
    fs.fsyncSync(fd);
    keep = true;
    return true;
  } finally {
    fs.closeSync(fd);
    if (!keep) try { fs.unlinkSync(entry.file); } catch { /* removed below with the others */ }
  }
}

// Creates each entry exclusively, with its reference's DACL (Windows: inherited as it is when the
// reference only inherits, else owner and DACL copied by PowerShell) or with the given mode. All
// or nothing: entries created before a failure are removed again.
function createEntries(entries) {
  const windows = process.platform === 'win32' ? entries.filter(entry => entry.reference) : [];
  const plain = entries.filter(entry => !windows.includes(entry)), made = [];
  try {
    for (const entry of plain) {
      if (entry.bytes === undefined) fs.mkdirSync(entry.file, { mode: 0o700 });
      else {
        const fd = fs.openSync(entry.file, 'wx', entry.mode & 0o600);
        try {
          made.push(entry);
          fs.writeFileSync(fd, entry.bytes);
          fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
      }
      if (entry.bytes === undefined) made.push(entry);
    }
    const viaShell = windows.filter(entry => {
      if (!createInherited(entry)) return true;
      made.push(entry);
      return false;
    });
    if (viaShell.length) {
      const manifest = viaShell.map(entry => [entry.file, fs.existsSync(entry.reference) ? entry.reference : '',
        entry.bytes === undefined ? 'directory' : 'file'].map(b64).concat(b64(entry.bytes || Buffer.alloc(0))).join('|')).join('\n');
      execFileSync(powershell(), ['-NoProfile', '-NonInteractive', '-Command', createWindowsEntries],
        { windowsHide: true, input: manifest, stdio: 'pipe' });
    }
  } catch (err) {
    for (const entry of made.reverse()) {
      try { if (entry.bytes === undefined) fs.rmdirSync(entry.file); else fs.unlinkSync(entry.file); } catch { /* reported below */ }
    }
    throw err;
  }
}

// Missing directories are created at once, or queued into a save's entries (created in its one batch).
function prepareDir(dir, reference, queue) {
  if (queue?.some(entry => entry.file === dir)) return;
  if (fs.existsSync(dir)) {
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('拒绝写入符号链接目录：' + dir);
    return;
  }
  prepareDir(path.dirname(dir), reference, queue);
  if (queue) queue.push({ file: dir, reference });
  else createEntries([{ file: dir, reference }]);
}


const stamp = () => Date.now() + '-' + crypto.randomUUID();
const backupPath = (file,id) => path.join(path.dirname(file), '.' + path.basename(file) + '.sshdeck-' + id + '.bak');
const BACKUP_LIMIT = 5;
const BACKUP_SUFFIX = /^(\d{13})-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.bak$/;

function trimBackups(file, recent) {
  try {
    const folder = path.dirname(file);
    const dir = fs.realpathSync(folder);
    if ([path.resolve(folder), dir].some(p => p.toLowerCase().split(path.sep).includes('ssh-migration'))) return;
    const filename = name => process.platform === 'win32' ? name.toLowerCase() : name;
    const prefix = filename('.' + path.basename(file) + '.sshdeck-');
    const keep = filename(path.basename(recent));
    const older = [];
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const name = filename(entry.name);
      if (!entry.isFile() || name === keep || !name.startsWith(prefix)) continue;
      const match = BACKUP_SUFFIX.exec(name.slice(prefix.length));
      if (!match) continue;
      const backup = path.join(dir, entry.name);
      const stat = fs.lstatSync(backup, {throwIfNoEntry: false});
      if (stat?.isFile() && stat.nlink === 1) older.push({backup, time: Number(match[1]), mtime: stat.mtimeMs});
    }
    // The freshly published backup is always retained, including across clock adjustments.
    older.sort((a, b) => b.time - a.time || b.mtime - a.mtime || (a.backup < b.backup ? -1 : 1));
    for (const {backup} of older.slice(BACKUP_LIMIT - 1)) {
      try { if (fs.lstatSync(backup).isFile()) fs.unlinkSync(backup); } catch { /* Retention is best effort. */ }
    }
  } catch { /* A backup directory that cannot be inspected must not fail a save. */ }
}

function publishNew(temp, before) {
  try { fs.linkSync(temp, before.file); return; }
  catch (err) {
    if (!['ENOTSUP','EOPNOTSUPP','ENOSYS','EPERM'].includes(err.code)) throw err;
  }
  // FAT volumes cannot hard-link. Use a same-directory move that refuses an existing file.
  writable(before);
  if (process.platform === 'win32') {
    execFileSync(powershell(), ['-NoProfile','-NonInteractive','-Command',
      "$ErrorActionPreference='Stop'; [IO.File]::Move($env:SSHDECK_MOVE_FROM,$env:SSHDECK_MOVE_TO)"],
    {windowsHide:true,stdio:'pipe',env:{...process.env,SSHDECK_MOVE_FROM:temp,SSHDECK_MOVE_TO:before.file}});
  } else {
    execFileSync('/bin/mv', ['-n',temp,before.file], {stdio:'pipe'});
    if (fs.existsSync(temp)) throw stale(); // mv -n also exits successfully when it skips.
  }
}
function publish(changes,id = stamp()) {
  const staged = [], entries = [];
  try {
    for (const change of changes) {
      const { before, bytes, reference } = change;
      writable(before);
      if (bytes === null ? !before.exists : before.exists && before.bytes.equals(bytes)) continue;
      const item = { ...change, temp: null, backup: null, published: false };
      staged.push(item);
      prepareDir(path.dirname(before.file), reference, entries);
      if (before.exists) {
        const backup = change.backup ? backupPath(before.file,id) : backupPath(before.file,id)+'.rollback';
        entries.push({ item, key: 'backup', file: backup, bytes: before.bytes, mode: 0o600, reference: before.file });
      }
      if (bytes !== null) {
        const temp = path.join(path.dirname(before.file), '.' + path.basename(before.file) + '.' + id + '.tmp');
        const managed = reference && path.basename(before.file) === 'ssh-deck.conf' && path.dirname(before.file) === path.join(path.dirname(reference), 'config.d');
        entries.push({ item, key: 'temp', file: temp, bytes, mode: before.mode, reference: before.exists && !managed ? before.file : reference });
      }
    }
    // One creation step for every backup and staging file of this save (one PowerShell start on Windows).
    createEntries(entries);
    const files = entries.filter(entry => entry.item);
    for (const entry of files) entry.item[entry.key] = entry.file;
    for (const entry of files) {
      if (!fs.readFileSync(entry.file).equals(entry.bytes)) throw new Error(entry.key === 'backup' ? '暂存备份校验失败，请重新预览' : '暂存配置校验失败，请重新预览');
    }
    for (const item of staged) {
      const { before, temp, bytes } = item;
      writable(before);
      if (!temp) fs.unlinkSync(before.file);
      else if (before.exists) fs.renameSync(temp, before.file);
      else publishNew(temp, before);
      item.published = true;
      const after = snapshot(before.file);
      if (after.target || (bytes === null ? after.exists : !after.bytes.equals(bytes))) throw new Error('写入后无法核验配置，已保留外部修改。备份：'+(item.backup || '无'));
      item.after = after.version;
    }
    for (const item of staged) {
      if (snapshot(item.before.file).version !== item.after) throw stale();
    }
    const backups = staged.filter(item => item.backup && item.backup.endsWith('.bak'));
    for (const item of backups) trimBackups(item.before.file, item.backup);
    return backups.map(item => item.backup);
  } catch (err) {
    const failures = [];
    for (const item of staged.reverse()) {
      if (!item.published) continue;
      try {
        if (snapshot(item.before.file).version !== item.after) { item.keep = true; continue; }
        if (item.backup) fs.renameSync(item.backup,item.before.file);
        else fs.unlinkSync(item.before.file);
      } catch (restoreError) { item.keep = true; failures.push(restoreError); }
    }
    if (failures.length) throw new AggregateError([err,...failures],'无法恢复全部配置，已保留回滚备份');
    throw err;
  } finally {
    for (const item of staged) for (const file of [item.temp, !item.keep && item.backup?.endsWith('.rollback') && item.backup]) {
      if (file) try { fs.unlinkSync(file); } catch { /* A later cleanup can remove the private staging file. */ }
    }
  }
}

module.exports = { snapshot, writable, contained, hash, publish, prepareDir, stale, stamp, backupPath };
