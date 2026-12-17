// @ts-check
'use strict';
// 磁盘: the file page's list of a server's disks. Mounted ones open in the browser, unmounted ones
// mount, external ones eject. macOS through df + diskutil (nothing on the disk the system runs from
// ejects; an external volume ejects its whole disk after naming the volumes that go along), Linux
// through lsblk + df, mounting with udisksctl or sudo -n mount (internal disks of a shared server
// stay mounted unless they were mounted the way this page mounts), Windows drives listed only.

const { psScript, shScript, shq, errLine } = require('./rexec');
const { detect } = require('./shellfs');

const MARK = 'SOLEIL-DISKS-V1';

const LIST_POSIX = `case "$(uname -s)" in
Darwin)
  echo "${MARK} darwin"
  echo "@@df"; df -kP 2>/dev/null
  echo "@@external"; diskutil list -plist external 2>/dev/null | plutil -convert json -r -o - - 2>/dev/null
  ;;
Linux)
  echo "${MARK} linux"
  echo "@@df"; df -kP 2>/dev/null
  echo "@@lsblk"
  lsblk -P -b -p -o NAME,PKNAME,SIZE,TYPE,FSTYPE,LABEL,MOUNTPOINT,RM,HOTPLUG 2>/dev/null || lsblk -P -b -p -o NAME,SIZE,TYPE,FSTYPE,LABEL,MOUNTPOINT,RM 2>/dev/null
  ;;
*)
  echo "${MARK} other"
  echo "@@df"; df -kP 2>/dev/null
  ;;
esac
`;

const LIST_WINDOWS = `[Console]::Out.WriteLine('${MARK} windows')
Get-CimInstance Win32_LogicalDisk | ForEach-Object {
  [Console]::Out.WriteLine('DRIVE' + [char]9 + $_.DeviceID + [char]9 + $_.DriveType + [char]9 + $_.Size + [char]9 + $_.FreeSpace + [char]9 + $_.VolumeName)
}`;

/** Exit 2: refused, 7: the server does not allow it over SSH, 4: not supported here. */
function actionScript(action, target) {
  return `o=${shq(action)}
t=${shq(target)}
case "$(uname -s)" in
Darwin)
  case "$o" in
  mount) diskutil mount "$t" ;;
  unmount) diskutil unmount "$t" ;;
  eject) diskutil eject "$t" ;;
  esac
  ;;
Linux)
  case "$t" in /dev/*) ;; *) exit 2 ;; esac
  m=$(lsblk -n -o MOUNTPOINT -- "$t" 2>/dev/null | head -n 1)
  [ "$m" = "/" ] && exit 2
  u=0
  command -v udisksctl >/dev/null 2>&1 && u=1
  case "$o" in
  mount)
    if [ "$u" = 1 ] && udisksctl mount --no-user-interaction -b "$t"; then exit 0; fi
    sudo -n true 2>/dev/null || exit 7
    d="/mnt/soleil-$(basename -- "$t")"
    sudo -n mkdir -p -- "$d" || exit 1
    case "$(lsblk -n -o FSTYPE -- "$t" 2>/dev/null | head -n 1)" in
    vfat|exfat|ntfs|ntfs3) sudo -n mount -o "uid=$(id -u),gid=$(id -g)" -- "$t" "$d" ;;
    *) sudo -n mount -- "$t" "$d" ;;
    esac
    ;;
  unmount|eject)
    if [ "$u" = 1 ] && udisksctl unmount --no-user-interaction -b "$t"; then :; else
      sudo -n true 2>/dev/null || exit 7
      sudo -n umount -- "$t" || exit 1
    fi
    if [ "$o" = eject ] && [ "$u" = 1 ]; then
      p=$(lsblk -n -p -o PKNAME -- "$t" 2>/dev/null | head -n 1)
      udisksctl power-off --no-user-interaction -b "\${p:-$t}" >/dev/null 2>&1
    fi
    exit 0
    ;;
  esac
  ;;
*) exit 4 ;;
esac
`;
}

/** A target the action script may get: the shape of its system's disk names, never an option. */
function isSafeTarget(target) {
  if (typeof target !== 'string' || !target || target.startsWith('-') || /[\r\n\0]/.test(target)) return false;
  if (/^disk\d+(s\d+)*$/.test(target)) return true;
  if (target.startsWith('/Volumes/') && !target.includes('/../')) return true;
  return /^\/dev\/[A-Za-z0-9._/-]+$/.test(target) && !target.includes('..');
}

// ---- parsing ----

/** `df -kP` rows; the mount point (and only it) may hold spaces. */
function parseDf(lines) {
  const out = [];
  for (const line of lines) {
    const m = line.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+%)\s+(\/.*)$/);
    if (!m) continue;
    const filesystem = m[1];
    const device = filesystem.startsWith('/dev/') ? (filesystem.slice(5).startsWith('disk') ? filesystem.slice(5) : filesystem) : null;
    out.push({ filesystem, size: Number(m[2]) * 1024, available: Number(m[4]) * 1024, mountPoint: m[6].trim(), device,
      network: filesystem.startsWith('//') || filesystem.includes(':/') });
  }
  return out;
}

const baseName = (p) => p.replace(/\/+$/, '').split('/').pop() || p;
const wholeDisk = (dev) => (dev.match(/^disk\d+/) || [dev])[0];

const MAC_HIDDEN_NAMES = new Set(['EFI', 'Recovery', 'Preboot', 'VM', 'Update', 'xART', 'xarts', 'Hardware', 'iSCPreboot']);
const MAC_HIDDEN_CONTENT = new Set(['EFI', 'Apple_APFS', 'Apple_Boot', 'Apple_APFS_Recovery', 'Apple_APFS_ISC', 'Apple_CoreStorage',
  'Microsoft Reserved', 'Apple_partition_map', 'Apple_Free', 'GUID_partition_scheme', 'FDisk_partition_scheme', 'Apple_APFS_Container']);

function darwin(dfLines, externalJson) {
  const volumes = [];
  const physical = {};
  let plist = null;
  try { plist = JSON.parse(externalJson); } catch {}
  for (const whole of plist?.AllDisksAndPartitions || []) {
    const id = whole.DeviceIdentifier;
    if (typeof id !== 'string') continue;
    const store = whole.APFSPhysicalStores?.[0]?.DeviceIdentifier;
    if (typeof store === 'string') physical[id] = wholeDisk(store);
    const internal = !!whole.OSInternal;
    const entries = [...(whole.Partitions || []), ...(whole.APFSVolumes || [])];
    if (whole.VolumeName != null || whole.MountPoint != null) entries.push(whole);
    for (const e of entries) {
      if (typeof e.DeviceIdentifier !== 'string') continue;
      volumes.push({ device: e.DeviceIdentifier, name: e.VolumeName || '', mountPoint: e.MountPoint || null,
        size: typeof e.Size === 'number' ? e.Size : null, content: e.Content || '', osInternal: internal || !!e.OSInternal });
    }
  }
  const physicalDisk = (dev) => physical[wholeDisk(dev)] || wholeDisk(dev);
  const mounts = parseDf(dfLines);
  const root = mounts.find((m) => m.mountPoint === '/');
  const systemDisk = root?.device ? physicalDisk(root.device) : null;
  const externalByMount = new Map();
  for (const v of volumes) if (v.mountPoint && !externalByMount.has(v.mountPoint)) externalByMount.set(v.mountPoint, v);
  const disks = [];
  const seen = new Set();
  for (const m of mounts) {
    if (m.mountPoint !== '/' && !m.mountPoint.startsWith('/Volumes/')) continue;
    const name = baseName(m.mountPoint);
    if (m.mountPoint !== '/' && MAC_HIDDEN_NAMES.has(name)) continue;
    const disk = { id: m.mountPoint, name: m.mountPoint === '/' ? '系统盘' : name, device: m.device, mountPoint: m.mountPoint,
      size: m.size, available: m.available, kind: 'local', canMount: false, release: null, alsoEjects: [] };
    if (m.mountPoint === '/') disk.kind = 'system';
    else if (m.network) { disk.kind = 'network'; disk.release = { action: 'unmount', target: m.mountPoint }; }
    else if (m.device && physicalDisk(m.device) === systemDisk) continue;
    else if (m.device && externalByMount.has(m.mountPoint) && !externalByMount.get(m.mountPoint).osInternal) {
      disk.kind = 'external'; disk.release = { action: 'eject', target: physicalDisk(m.device) };
    } else if (m.device) disk.release = { action: 'unmount', target: m.device };
    if (m.device) seen.add(m.device);
    disks.push(disk);
  }
  for (const v of volumes) {
    if (v.mountPoint || v.osInternal || !v.name || seen.has(v.device) || MAC_HIDDEN_NAMES.has(v.name) ||
      MAC_HIDDEN_CONTENT.has(v.content) || physicalDisk(v.device) === systemDisk || /^disk\d+s\d+s\d+$/.test(v.device)) continue;
    disks.push({ id: v.device, name: v.name, device: v.device, mountPoint: null, size: v.size, available: null,
      kind: 'external', canMount: true, release: null, alsoEjects: [] });
  }
  for (const d of disks) {
    if (d.release?.action !== 'eject') continue;
    d.alsoEjects = disks.filter((o) => o !== d && o.release?.action === 'eject' && o.release.target === d.release.target).map((o) => o.name);
  }
  return disks;
}

/** `NAME="/dev/sda1" LABEL="My\x20Disk"` → keys and decoded values. */
function lsblkPairs(line) {
  const out = {};
  for (const m of line.matchAll(/([A-Z:]+)="([^"]*)"/g)) {
    const bytes = [];
    const raw = m[2];
    for (let i = 0; i < raw.length;) {
      if (raw[i] === '\\' && raw[i + 1] === 'x' && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
        bytes.push(parseInt(raw.slice(i + 2, i + 4), 16)); i += 4;
      } else { bytes.push(...Buffer.from(raw[i])); i += 1; }
    }
    out[m[1]] = Buffer.from(bytes).toString('utf8');
  }
  return out;
}

const LINUX_HIDDEN_FS = new Set(['', 'swap', 'LVM2_member', 'crypto_LUKS', 'linux_raid_member', 'zfs_member', 'squashfs', 'iso9660', 'udf']);

function linux(dfLines, lsblkLines) {
  const mounts = parseDf(dfLines);
  const byMount = new Map(mounts.map((m) => [m.mountPoint, m]));
  const disks = [];
  const mountedHere = new Set();
  for (const line of lsblkLines) {
    const row = lsblkPairs(line);
    const device = row.NAME;
    if (!device?.startsWith('/dev/')) continue;
    if (['loop', 'rom'].includes(row.TYPE || '') || LINUX_HIDDEN_FS.has(row.FSTYPE || '')) continue;
    const mount = row.MOUNTPOINT || null;
    if (mount && (mount === '[SWAP]' || mount.startsWith('/boot') || mount === '/efi' || mount.startsWith('/snap/'))) continue;
    const removable = row.RM === '1' || row.HOTPLUG === '1';
    const name = mount === '/' ? '系统盘' : row.LABEL || (mount ? baseName(mount) : baseName(device));
    const free = mount ? byMount.get(mount) : null;
    const disk = { id: device, name, device, mountPoint: mount, size: free?.size ?? (Number(row.SIZE) || null), available: free?.available ?? null,
      kind: mount === '/' ? 'system' : removable ? 'external' : 'local', canMount: !mount, release: null, alsoEjects: [] };
    if (mount) {
      mountedHere.add(mount);
      if (mount !== '/') {
        if (removable) disk.release = { action: 'eject', target: device };
        else if (/^\/(media|run\/media)\/|^\/mnt\/(soleil|leordp)-/.test(mount)) disk.release = { action: 'unmount', target: device };
      }
    }
    disks.push(disk);
  }
  for (const m of mounts) {
    if (!m.network || mountedHere.has(m.mountPoint)) continue;
    disks.push({ id: m.mountPoint, name: baseName(m.mountPoint), device: null, mountPoint: m.mountPoint, size: m.size, available: m.available,
      kind: 'network', canMount: false, release: null, alsoEjects: [] });
  }
  return disks;
}

function windows(lines) {
  const disks = [];
  for (const line of lines) {
    const p = line.replace(/\r$/, '').split('\t');
    if (p.length < 5 || p[0] !== 'DRIVE' || !/^[A-Za-z]:$/.test(p[1])) continue;
    const type = Number(p[2]);
    if (![2, 3, 4].includes(type)) continue;
    const letter = p[1].toUpperCase();
    const label = (p[5] || '').trim();
    disks.push({ id: letter, name: label ? `${label} (${letter})` : letter, device: letter, mountPoint: `/${letter}/`,
      size: Number(p[3]) || null, available: Number(p[4]) || null,
      kind: letter === 'C:' ? 'system' : type === 2 ? 'external' : type === 4 ? 'network' : 'local', canMount: false, release: null, alsoEjects: [] });
  }
  return disks;
}

const ORDER = ['system', 'local', 'external', 'network'];

/** The disks in the list output, system disk first; null when it is not that output. */
function parseDisks(text) {
  const lines = String(text).split(/\r?\n/);
  const head = lines.findIndex((l) => l.startsWith(MARK + ' '));
  if (head < 0) return null;
  const system = lines[head].slice(MARK.length + 1).trim();
  const sections = { '': [] };
  let current = '';
  for (const line of lines.slice(head + 1)) {
    if (line.startsWith('@@')) { current = line.slice(2).trim(); sections[current] = []; continue; }
    (sections[current] ||= []).push(line);
  }
  let disks;
  if (system === 'darwin') disks = darwin(sections.df || [], (sections.external || []).join('\n'));
  else if (system === 'linux') disks = linux(sections.df || [], sections.lsblk || []);
  else if (system === 'windows') disks = windows(sections[''] || []);
  else {
    disks = parseDf(sections.df || []).filter((m) => m.mountPoint === '/').map((m) => ({ id: '/', name: '系统盘', device: null,
      mountPoint: '/', size: m.size, available: m.available, kind: 'system', canMount: false, release: null, alsoEjects: [] }));
  }
  return disks.sort((a, b) => (ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)) || a.name.localeCompare(b.name, 'zh', { numeric: true }));
}

// ---- RPC ----

async function listDisks(engine, hostId) {
  if (typeof hostId !== 'string' || !engine.host(hostId)) throw new Error('主机不存在');
  const conn = await engine.pool.acquire(hostId, { interactive: true });
  try {
    const win = await detect(conn) === 'windows';
    const r = await conn.exec(win ? psScript(LIST_WINDOWS) : shScript(LIST_POSIX), { timeoutMs: 25000, maxBytes: 4 * 1024 * 1024 });
    if (r.timedOut) throw new Error('读取磁盘列表超时');
    const disks = parseDisks(r.stdout);
    if (!disks) throw new Error(errLine(r) || '无法读取磁盘列表');
    return disks;
  } finally { conn.unref(); }
}

const ACTION_ERRORS = { 2: '不能对这个磁盘执行此操作', 4: '这台服务器不支持从这里挂载或推出磁盘', 7: '服务器不允许通过 SSH 挂载磁盘（需要 udisks 权限或免密 sudo）' };

async function diskAction(engine, hostId, action, target) {
  if (typeof hostId !== 'string' || !engine.host(hostId)) throw new Error('主机不存在');
  if (!['mount', 'unmount', 'eject'].includes(action)) throw new Error('未知的磁盘操作');
  if (!isSafeTarget(target)) throw new Error('磁盘名称无效');
  const conn = await engine.pool.acquire(hostId, { interactive: true });
  try {
    if (await detect(conn) === 'windows') throw new Error(ACTION_ERRORS[4]);
    const r = await conn.exec(shScript(actionScript(action, target)), { timeoutMs: 60000, maxBytes: 256 * 1024 });
    if (r.timedOut) throw new Error('磁盘操作超时');
    if (r.code !== 0) throw new Error(ACTION_ERRORS[r.code] || String(r.stderr || r.stdout || '').trim().split(/\r?\n/).pop() || '磁盘操作失败');
    return listDisks(engine, hostId);
  } finally { conn.unref(); }
}

module.exports = { listDisks, diskAction, parseDisks, isSafeTarget, actionScript, LIST_POSIX };
