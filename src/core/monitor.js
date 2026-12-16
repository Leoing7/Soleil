'use strict';
// System monitor: one sampling command per watched host prints a block of raw numbers every few
// seconds over a single SSH channel (no new command per sample); they are turned into rates and
// percentages here. Linux reads /proc and nvidia-smi, macOS uses top/vm_stat/netstat, Windows
// PowerShell CIM. Read only.
const log = require('./log');
const { shScript, psScript, PS_TCP_ACCEPT, PS_GONE, winLive } = require('./rexec');
const { detect } = require('./shellfs');

const RETRY_MS = 10000;
const MIN_IV = { posix: 1, mac: 2, windows: 3 };

const LINUX = (iv) => `export LC_ALL=C
gpu=0; command -v nvidia-smi >/dev/null 2>&1 && gpu=1
while :; do
  echo "@@S $(date +%s)"
  echo "@@stat"; grep '^cpu' /proc/stat
  echo "@@mem"; grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SwapTotal|SwapFree):' /proc/meminfo
  echo "@@load"; cat /proc/loadavg
  echo "@@up"; cat /proc/uptime
  echo "@@net"; tail -n +3 /proc/net/dev
  echo "@@df"; df -kPT -x tmpfs -x devtmpfs -x squashfs -x overlay -x efivarfs 2>/dev/null || df -kP
  if [ $gpu = 1 ]; then
    echo "@@gpu"; nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>/dev/null
    # the container a process runs in: the 64-hex id in its cgroup path (docker, podman, containerd)
    echo "@@gpuapp"; nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory --format=csv,noheader,nounits 2>/dev/null | while IFS=', ' read -r u p m; do
      [ -n "$p" ] && echo "$u,$p,$m,$(ps -o user= -p "$p" 2>/dev/null | tr -d ' '),$(grep -oE '[0-9a-f]{64}' /proc/$p/cgroup 2>/dev/null | head -n 1 | cut -c1-12),$(ps -o args= -p "$p" 2>/dev/null | cut -c1-200)"
    done
  fi
  echo "@@ps"; ps -eo pid=,user=,pcpu=,pmem=,rss=,args= 2>/dev/null | sort -k3 -nr | head -n 15 | cut -c1-300
  echo "@@psm"; ps -eo pid=,user=,pcpu=,pmem=,rss=,args= 2>/dev/null | sort -k5 -nr | head -n 15 | cut -c1-300
  echo "@@E"
  sleep ${iv}
done`;

const MAC = (iv) => `export LC_ALL=C
while :; do
  echo "@@S $(date +%s)"
  echo "@@mcpu"; top -l 2 -n 0 -s 1 2>/dev/null | grep -E '^CPU usage' | tail -1
  echo "@@mmem"; sysctl -n hw.memsize hw.pagesize vm.swapusage; vm_stat
  echo "@@load"; sysctl -n vm.loadavg | tr -d '{}'
  echo "@@mup"; sysctl -n kern.boottime
  echo "@@mnet"; netstat -ibn 2>/dev/null
  echo "@@df"; df -kP
  echo "@@ps"; ps -Ao pid=,user=,pcpu=,pmem=,rss=,args= -r 2>/dev/null | head -n 15 | cut -c1-300
  echo "@@psm"; ps -Ao pid=,user=,pcpu=,pmem=,rss=,args= -m 2>/dev/null | head -n 15 | cut -c1-300
  echo "@@E"
  sleep ${Math.max(1, iv - 1)}
done`;

// Windows sends its samples over a port forward (see winLive) and stops once that closes.
const WIN = (iv) => `${PS_TCP_ACCEPT}
$gpu = [bool](Get-Command nvidia-smi -ErrorAction SilentlyContinue)
$u8 = New-Object System.Text.UTF8Encoding $false
:main while ($true) {
  $o = @{ t = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() }
  $o.cpu = @(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor | ForEach-Object { ,@($_.Name, [int]$_.PercentProcessorTime) })
  $os = Get-CimInstance Win32_OperatingSystem
  # (the comma binds tighter than *: each product needs its own parentheses)
  $o.mem = @(([int64]$os.TotalVisibleMemorySize * 1024), ([int64]$os.FreePhysicalMemory * 1024), ([int64]$os.SizeStoredInPagingFiles * 1024), ([int64]$os.FreeSpaceInPagingFiles * 1024))
  $o.up = [int64]((Get-Date) - $os.LastBootUpTime).TotalSeconds
  $o.disk = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { ,@($_.DeviceID, $_.FileSystem, [int64]$_.Size, [int64]$_.FreeSpace) })
  $o.net = @(Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface | ForEach-Object { ,@($_.Name, [int64]$_.BytesReceivedPersec, [int64]$_.BytesSentPersec) })
  $pp = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $_.Name -ne '_Total' -and $_.Name -ne 'Idle' }
  $o.ps = @($pp | Sort-Object PercentProcessorTime -Descending | Select-Object -First 15 | ForEach-Object { ,@([int]$_.IDProcess, [int]$_.PercentProcessorTime, [int64]$_.WorkingSetPrivate, $_.Name) })
  $o.psm = @($pp | Sort-Object WorkingSetPrivate -Descending | Select-Object -First 15 | ForEach-Object { ,@([int]$_.IDProcess, [int]$_.PercentProcessorTime, [int64]$_.WorkingSetPrivate, $_.Name) })
  if ($gpu) {
    $o.gpu = @(& nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>$null)
    $o.gpuapp = @(& nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory,process_name --format=csv,noheader,nounits 2>$null)
  }
  $b = $u8.GetBytes('@@J ' + ($o | ConvertTo-Json -Compress -Depth 5) + [char]10)
  $s.Write($b, 0, $b.Length); $s.Flush()
  $until = (Get-Date).AddSeconds(${iv})
  while ((Get-Date) -lt $until) { if (${PS_GONE}) { break main }; Start-Sleep -Milliseconds 250 }
}
$c.Close()`;

const INFO_POSIX = `export LC_ALL=C
echo "hostname=$(hostname 2>/dev/null || uname -n)"
if [ "$(uname -s)" = Darwin ]; then
  echo "os=macOS $(sw_vers -productVersion 2>/dev/null) ($(sw_vers -buildVersion 2>/dev/null))"
  echo "cpu=$(sysctl -n machdep.cpu.brand_string 2>/dev/null)"
  echo "cores=$(sysctl -n hw.logicalcpu 2>/dev/null)"
  echo "physcores=$(sysctl -n hw.physicalcpu 2>/dev/null)"
  echo "mem=$(sysctl -n hw.memsize 2>/dev/null)"
  echo "boot=$(sysctl -n kern.boottime 2>/dev/null | sed 's/.*sec = \\([0-9]*\\).*/\\1/')"
  echo "model=$(sysctl -n hw.model 2>/dev/null)"
else
  [ -r /etc/os-release ] && . /etc/os-release
  echo "os=\${PRETTY_NAME:-$(uname -s)}"
  m=$(grep -m1 -E '^(model name|Hardware|Processor)' /proc/cpuinfo 2>/dev/null | cut -d: -f2- | sed 's/^ *//')
  [ -n "$m" ] || m=$(lscpu 2>/dev/null | grep -m1 'Model name' | cut -d: -f2- | sed 's/^ *//')
  echo "cpu=$m"
  echo "cores=$(nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo)"
  echo "sockets=$(grep 'physical id' /proc/cpuinfo 2>/dev/null | sort -u | wc -l)"
  echo "physcores=$(grep -E '^(physical id|core id)' /proc/cpuinfo 2>/dev/null | paste - - | sort -u | wc -l)"
  echo "mem=$(awk '/^MemTotal/{print $2*1024}' /proc/meminfo)"
  echo "swap=$(awk '/^SwapTotal/{print $2*1024}' /proc/meminfo)"
  echo "uptime=$(cut -d' ' -f1 /proc/uptime)"
  echo "virt=$(systemd-detect-virt 2>/dev/null)"
  echo "tz=$(cat /etc/timezone 2>/dev/null || readlink /etc/localtime 2>/dev/null | sed 's#.*zoneinfo/##')"
  echo "ips=$(hostname -I 2>/dev/null)"
  echo "glibc=$(ldd --version 2>&1 | head -1 | grep -o '[0-9]*\\.[0-9]*$')"
  echo "model=$(cat /sys/devices/virtual/dmi/id/product_name 2>/dev/null)"
fi
echo "kernel=$(uname -r)"
echo "arch=$(uname -m)"
echo "shell=$SHELL"
echo "users=$(who 2>/dev/null | wc -l)"
echo "now=$(date +%s)"
command -v python3 >/dev/null 2>&1 && echo "python=$(python3 --version 2>&1 | head -1)"
command -v docker >/dev/null 2>&1 && echo "docker=$(docker --version 2>/dev/null | head -1)"
command -v tmux >/dev/null 2>&1 && echo "tmux=$(tmux -V 2>/dev/null)"
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>/dev/null | sed 's/^/gpu=/'
  echo "driver=$(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -1)"
  echo "cuda=$(nvidia-smi 2>/dev/null | grep -o 'CUDA Version: *[0-9.]*' | grep -o '[0-9.]*$' | head -1)"
  command -v nvcc >/dev/null 2>&1 && echo "nvcc=$(nvcc --version 2>/dev/null | grep -o 'release [0-9.]*' | cut -d' ' -f2)"
fi
exit 0`;

const INFO_WIN = `
$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
$cpu = @(Get-CimInstance Win32_Processor)
$r = [ordered]@{
  hostname = $env:COMPUTERNAME
  os = "$($os.Caption) $($os.Version)"
  kernel = "$($os.Version) (build $($os.BuildNumber))"
  arch = $env:PROCESSOR_ARCHITECTURE
  cpu = $cpu[0].Name.Trim()
  cores = [int]($cpu | Measure-Object NumberOfLogicalProcessors -Sum).Sum
  physcores = [int]($cpu | Measure-Object NumberOfCores -Sum).Sum
  sockets = $cpu.Count
  mem = [int64]$cs.TotalPhysicalMemory
  uptime = [int64]((Get-Date) - $os.LastBootUpTime).TotalSeconds
  model = "$($cs.Manufacturer) $($cs.Model)"
  tz = (Get-TimeZone).Id
  users = 0
  now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  gpus = @(Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name)" })
}
if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) {
  $r.nv = @(& nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>$null)
  $r.driver = @(& nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>$null)[0]
  $m = (& nvidia-smi 2>$null | Out-String) -match 'CUDA Version: *([0-9.]+)'
  if ($m) { $r.cuda = $Matches[1] }
}
if (Get-Command python -ErrorAction SilentlyContinue) { $r.python = (& python --version 2>&1 | Out-String).Trim() }
[Console]::Out.WriteLine('@@J ' + ($r | ConvertTo-Json -Compress -Depth 4))`;

const num = (x) => { const n = parseFloat(x); return Number.isFinite(n) ? n : null; };

function psRows(lines) {
  const out = [];
  for (const l of lines) {
    const m = l.trim().match(/^(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s*(.*)$/);
    if (m && !/^(ps -[eA]o pid=|sort -k|head -n|cut -c)/.test(m[6])) out.push({ pid: +m[1], user: m[2], cpu: +m[3], mem: +m[4], rss: +m[5] * 1024, cmd: m[6].slice(0, 300) });
  }
  return out;
}

function dfRows(lines) {
  const out = [];
  const typed = lines.length && /\bType\b/.test(lines[0]);
  for (const l of lines.slice(1)) {
    const t = l.trim().split(/\s+/);
    if (t.length < (typed ? 7 : 6)) continue;
    const [dev, type] = typed ? [t[0], t[1]] : [t[0], ''];
    const o = typed ? 1 : 0;
    const size = +t[1 + o] * 1024; const used = +t[2 + o] * 1024; const avail = +t[3 + o] * 1024;
    const mount = t.slice(5 + o).join(' ');
    if (!size || /^(devfs|map |none|udev|tmpfs)/.test(dev) || mount.startsWith('/System/') || mount.startsWith('/Volumes/tmp-mount-') || mount.startsWith('/private/var/folders/') || mount.startsWith('/snap/') || mount.startsWith('/boot/efi')) continue;
    out.push({ mount, dev, type, size, used, avail });
  }
  return out;
}

function gpuRows(lines, apps) {
  const gpus = [];
  const byUuid = new Map();
  for (const l of lines) {
    const t = l.split(',').map((x) => x.trim());
    if (t.length < 9) continue;
    const g = { index: +t[0], uuid: t[1], name: t[2], util: num(t[3]), memUsed: num(t[4]) * 1048576, memTotal: num(t[5]) * 1048576, temp: num(t[6]), power: num(t[7]), powerLimit: num(t[8]), procs: [] };
    gpus.push(g);
    byUuid.set(g.uuid, g);
  }
  // "<gpu uuid>,<pid>,<MiB>,<user>,<container id>,<command line>"
  for (const l of apps) {
    const t = l.split(',');
    if (t.length < 3) continue;
    const g = byUuid.get(t[0].trim());
    if (!g) continue;
    // Windows (WDDM) reports [N/A] for every process's memory
    const m = num(t[2]);
    const ctr = (t[4] || '').trim();
    g.procs.push({ pid: +t[1], mem: m == null ? null : m * 1048576, user: (t[3] || '').trim(), ctr: /^[0-9a-f]{12}$/.test(ctr) ? ctr : undefined, cmd: t.slice(5).join(',').trim().slice(0, 200) });
  }
  return gpus;
}

// The ids of the containers that have processes on a GPU.
const gpuContainers = (gpus) => new Set((gpus || []).flatMap((g) => g.procs.map((p) => p.ctr).filter(Boolean)));

// Turns one block of raw output into a sample, using the previous one for rates.
function parsePosix(block, prev, kind) {
  const sec = {};
  let cur = null;
  for (const l of block) {
    if (l.startsWith('@@')) { cur = l.slice(2).split(' ')[0]; sec[cur] = sec[cur] || []; if (cur === 'S') sec.S = [l.slice(4)]; continue; }
    if (cur) sec[cur].push(l);
  }
  const s = { t: (+sec.S?.[0] || Math.floor(Date.now() / 1000)), kind };
  const raw = {};
  if (sec.stat) {
    const cpus = sec.stat.map((l) => l.trim().split(/\s+/)).filter((t) => t[0].startsWith('cpu'));
    raw.cpu = cpus.map((t) => { const v = t.slice(1, 9).map(Number); const idle = v[3] + (v[4] || 0); return [v.reduce((a, b) => a + b, 0), idle]; });
    const p = prev && prev.raw && prev.raw.cpu;
    const pct = (i) => { if (!p || !p[i]) return null; const dt = raw.cpu[i][0] - p[i][0]; const di = raw.cpu[i][1] - p[i][1]; return dt > 0 ? Math.max(0, Math.min(100, (1 - di / dt) * 100)) : 0; };
    s.cpu = { total: pct(0), cores: raw.cpu.slice(1).map((_, i) => pct(i + 1)) };
  }
  if (sec.mcpu) {
    const m = (sec.mcpu[0] || '').match(/([\d.]+)% idle/);
    s.cpu = { total: m ? Math.max(0, 100 - +m[1]) : null, cores: [] };
  }
  if (sec.mem) {
    const kv = {};
    for (const l of sec.mem) { const m = l.match(/^(\w+):\s+(\d+)/); if (m) kv[m[1]] = +m[2] * 1024; }
    const avail = kv.MemAvailable != null ? kv.MemAvailable : kv.MemFree + (kv.Buffers || 0) + (kv.Cached || 0);
    s.mem = { total: kv.MemTotal, used: kv.MemTotal - avail, avail, swapTotal: kv.SwapTotal || 0, swapUsed: (kv.SwapTotal || 0) - (kv.SwapFree || 0) };
  }
  if (sec.mmem) {
    const total = +sec.mmem[0]; const page = +sec.mmem[1] || 4096;
    const sw = (sec.mmem[2] || '').match(/total = ([\d.]+)M\s+used = ([\d.]+)M/);
    const vm = {};
    for (const l of sec.mmem.slice(3)) { const m = l.match(/^"?(.+?)"?:\s+(\d+)/); if (m) vm[m[1]] = +m[2] * page; }
    const used = (vm['Pages active'] || 0) + (vm['Pages wired down'] || 0) + (vm['Pages occupied by compressor'] || 0);
    s.mem = { total, used, avail: Math.max(0, total - used), swapTotal: sw ? +sw[1] * 1048576 : 0, swapUsed: sw ? +sw[2] * 1048576 : 0 };
  }
  if (sec.load) s.load = sec.load.join(' ').trim().split(/\s+/).slice(0, 3).map(Number);
  if (sec.up) s.uptime = Math.round(+String(sec.up[0]).split(' ')[0]);
  if (sec.mup) { const m = (sec.mup[0] || '').match(/sec = (\d+)/); if (m) s.uptime = s.t - +m[1]; }
  const rates = (list) => {
    raw.net = list;
    const p = prev && prev.raw && prev.raw.net ? new Map(prev.raw.net.map((x) => [x[0], x])) : null;
    const dt = prev ? s.t - prev.t || 1 : 0;
    const ifs = list.map(([name, rx, tx]) => {
      const q = p && p.get(name);
      return { name, rx: q && dt ? Math.max(0, (rx - q[1]) / dt) : null, tx: q && dt ? Math.max(0, (tx - q[2]) / dt) : null, rxTotal: rx, txTotal: tx };
    }).filter((x) => !/^(lo|lo0|gif|stf|utun|awdl|llw|anpi|ap\d|bridge|veth|docker|br-)/.test(x.name));
    const sum = (k) => (ifs.some((x) => x[k] != null) ? ifs.reduce((a, x) => a + (x[k] || 0), 0) : null);
    s.net = { rx: sum('rx'), tx: sum('tx'), ifs };
  };
  if (sec.net) {
    rates(sec.net.map((l) => { const [n, rest] = l.split(':'); const t = (rest || '').trim().split(/\s+/).map(Number); return [n.trim(), t[0] || 0, t[8] || 0]; }).filter((x) => x[0]));
  }
  if (sec.mnet) {
    const seen = new Set(); const list = [];
    for (const l of sec.mnet.slice(1)) {
      const t = l.trim().split(/\s+/);
      if (t.length < 10 || !/^<Link/.test(t[2]) || seen.has(t[0])) continue;
      seen.add(t[0]);
      list.push([t[0], +t[t.length - 5] || 0, +t[t.length - 2] || 0]);
    }
    rates(list);
  }
  if (sec.df) s.disks = dfRows(sec.df);
  if (sec.gpu) s.gpus = gpuRows(sec.gpu, sec.gpuapp || []);
  if (sec.ps) s.procs = { cpu: psRows(sec.ps), mem: psRows(sec.psm || []) };
  s.raw = raw;
  return s;
}

function parseWin(o, prev) {
  const s = { t: o.t || Math.floor(Date.now() / 1000), kind: 'windows', raw: {} };
  const cpu = (o.cpu || []).filter(Array.isArray);
  const tot = cpu.find((c) => c[0] === '_Total');
  s.cpu = { total: tot ? tot[1] : null, cores: cpu.filter((c) => c[0] !== '_Total').sort((a, b) => +a[0] - +b[0]).map((c) => c[1]) };
  const [total, free, swapTotal, swapFree] = o.mem || [];
  s.mem = { total, used: total - free, avail: free, swapTotal: swapTotal || 0, swapUsed: (swapTotal || 0) - (swapFree || 0) };
  s.uptime = o.up;
  s.disks = (o.disk || []).filter(Array.isArray).map(([mount, type, size, avail]) => ({ mount, dev: mount, type: type || '', size, used: size - avail, avail }));
  const list = (o.net || []).filter(Array.isArray).map(([n, rx, tx]) => [n, rx, tx]);
  s.raw.net = list;
  const p = prev && prev.raw && prev.raw.net ? new Map(prev.raw.net.map((x) => [x[0], x])) : null;
  const dt = prev ? s.t - prev.t || 1 : 0;
  const ifs = list.map(([name, rx, tx]) => { const q = p && p.get(name); return { name, rx: q && dt ? Math.max(0, (rx - q[1]) / dt) : null, tx: q && dt ? Math.max(0, (tx - q[2]) / dt) : null, rxTotal: rx, txTotal: tx }; })
    .filter((x) => !/isatap|teredo|loopback|pseudo/i.test(x.name));
  const sum = (k) => (ifs.some((x) => x[k] != null) ? ifs.reduce((a, x) => a + (x[k] || 0), 0) : null);
  s.net = { rx: sum('rx'), tx: sum('tx'), ifs };
  const ncores = Math.max(1, s.cpu.cores.length);
  const prow = (r) => ({ pid: r[0], user: '', cpu: Math.round((r[1] / ncores) * 10) / 10, mem: total ? Math.round((r[2] / total) * 1000) / 10 : 0, rss: r[2], cmd: String(r[3] || '') });
  s.procs = { cpu: (o.ps || []).filter(Array.isArray).map(prow), mem: (o.psm || []).filter(Array.isArray).map(prow) };
  if (o.gpu) s.gpus = gpuRows([].concat(o.gpu).map(String), [].concat(o.gpuapp || []).map((l) => { const t = String(l).split(','); return [t[0], t[1], t[2], '', '', t.slice(3).join(',')].join(','); }));
  return s;
}

function parseInfoPosix(text) {
  const r = { gpus: [] };
  for (const l of text.split('\n')) {
    const i = l.indexOf('=');
    if (i <= 0) continue;
    const k = l.slice(0, i); const v = l.slice(i + 1).trim();
    if (k === 'gpu') { const t = v.split(','); r.gpus.push({ name: t[0].trim(), mem: (num(t[1]) || 0) * 1048576 }); continue; }
    if (v) r[k] = v;
  }
  for (const k of ['cores', 'physcores', 'sockets', 'mem', 'swap', 'users', 'now', 'boot']) if (r[k] != null) r[k] = +r[k] || 0;
  if (r.uptime != null) r.uptime = Math.round(+r.uptime);
  else if (r.boot && r.now) r.uptime = r.now - r.boot;
  return r;
}

function parseInfoWin(o) {
  const r = { ...o };
  r.gpus = (o.nv && o.nv.length ? [].concat(o.nv).map((l) => { const t = String(l).split(','); return { name: t[0].trim(), mem: (num(t[1]) || 0) * 1048576 }; }) : [].concat(o.gpus || []).map((n) => ({ name: n, mem: 0 })));
  delete r.nv;
  return r;
}

class Sampler {
  constructor(mon, hostId, iv) {
    this.mon = mon;
    this.engine = mon.engine;
    this.hostId = hostId;
    this.iv = iv;
    this.watchers = new Set();
    this.last = null;
    this.status = 'connecting';
    this.error = null;
    this.stream = null;
    this.conn = null;
    this.timer = null;
    this.stopped = false;
  }

  emit() {
    this.mon.settleSnapshots?.(this);
    this.engine.emitEvent('mon.sample', { hostId: this.hostId, status: this.status, error: this.error, s: this.last ? { ...this.last, raw: undefined } : null });
  }

  async start(interactive) {
    if (this.stopped) return;
    this.status = this.last ? 'reconnecting' : 'connecting';
    try {
      this.conn = await this.engine.pool.acquire(this.hostId, { interactive });
      if (this.stopped) { this.conn.unref(); this.conn = null; return; }
      const kind = await detect(this.conn);
      let cmd;
      if (kind === 'windows') { this.kind = 'windows'; const iv = Math.max(MIN_IV.windows, this.iv); cmd = (tok) => psScript(`$want = '${tok}'\n${WIN(iv)}`); } else {
        const u = await this.conn.exec('uname -s', { timeoutMs: 15000 });
        this.kind = /Darwin/.test(u.stdout) ? 'mac' : 'linux';
        cmd = shScript(this.kind === 'mac' ? MAC(Math.max(MIN_IV.mac, this.iv)) : LINUX(Math.max(MIN_IV.posix, this.iv)));
      }
      this.stream = typeof cmd === 'function' ? await winLive(this.conn, cmd)
        : await new Promise((resolve, reject) => this.conn.client.exec(cmd, (err, st) => (err ? reject(err) : resolve(st))));
    } catch (err) {
      this._fail(err);
      return;
    }
    if (this.stopped) { this._close(); return; }
    this.status = 'online';
    this.error = null;
    let buf = '';
    let block = [];
    this.stream.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (line.startsWith('@@J ')) {
          try { this._sample(parseWin(JSON.parse(line.slice(4)), this.last)); } catch (err) { log.warn(`监控数据无法解析：${err.message}`); }
        } else if (line === '@@E') {
          try { this._sample(parsePosix(block, this.last, this.kind)); } catch (err) { log.warn(`监控数据无法解析：${err.message}`); }
          block = [];
        } else {
          block.push(line);
          if (block.length > 5000) block = [];
        }
        if (buf.length > 4 * 1024 * 1024) buf = '';
      }
    });
    let errText = '';
    this.stream.stderr.on('data', (d) => { if (errText.length < 4000) errText += d.toString('utf8'); });
    this.stream.on('error', () => {});
    this.stream.on('close', () => {
      this.stream = null;
      const m = errText.match(/ERR64 ([A-Za-z0-9+/=]+)/) || errText.match(/(?:^|\n)ERR (.+)/);
      this._fail(new Error(m ? (m[0].startsWith('ERR64') ? Buffer.from(m[1], 'base64').toString('utf8') : m[1]) : '监控通道已关闭'));
    });
  }

  _sample(s) {
    if (this.stopped) return;
    const soloSnapshots = this.mon.snapshots?.size && [...this.watchers].every((id) => this.mon.snapshots.has(id));
    if (s.gpus && !soloSnapshots) this._names(s);
    this.last = s;
    this.sampleAt = Date.now();
    this.emit();
  }

  // Container names for the GPU processes that run in one, looked up (docker ps, as the login user)
  // when an id is new, at most every 30 seconds; they show from the next sample on.
  _names(s) {
    const ids = gpuContainers(s.gpus);
    if (!ids.size) return;
    const map = this.ctrNames || {};
    for (const g of s.gpus) for (const p of g.procs) if (p.ctr && map[p.ctr]) p.ctrName = map[p.ctr];
    if (![...ids].some((id) => !(id in map)) || this.namesBusy || Date.now() - (this.namesAt || 0) < 30000 || !this.engine.docker) return;
    this.namesBusy = true;
    this.namesAt = Date.now();
    this.engine.docker.names(this.hostId).then((found) => {
      const next = {};
      for (const [id, name] of Object.entries(found)) next[id.slice(0, 12)] = name;
      for (const id of ids) if (!(id in next)) next[id] = ''; // not docker's (or not allowed): asked again only with new ids
      this.ctrNames = next;
    }).catch(() => {}).finally(() => { this.namesBusy = false; });
  }

  _close() {
    if (this.stream) { const st = this.stream; this.stream = null; try { st.close(); } catch {} }
    if (this.conn) { this.conn.unref(); this.conn = null; }
  }

  _fail(err) {
    this._close();
    if (this.stopped) return;
    this.status = 'offline';
    this.error = err.message;
    this.emit();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.start(false), RETRY_MS);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this._close();
  }
}

let watchSeq = 0;

class Monitor {
  constructor(engine) {
    this.engine = engine;
    this.samplers = new Map(); // hostId -> Sampler
    this.watches = new Map();  // id -> { hostId, peer }
    this.infoCache = new Map();
    this.snapshots = new Map();
  }

  // Start (or join) sampling a host every `iv` seconds. Returns the watch id and the latest sample.
  watch(hostId, iv, peer) {
    if (!this.engine.host(hostId)) throw new Error('主机不存在');
    const id = `w${++watchSeq}`;
    let s = this.samplers.get(hostId);
    const want = Math.max(1, Math.min(60, Math.round(+iv || 2)));
    if (s && s.iv !== want && s.watchers.size === 0) { s.stop(); s = null; }
    if (!s) {
      s = new Sampler(this, hostId, want);
      this.samplers.set(hostId, s);
      s.start(true);
    }
    s.watchers.add(id);
    this.watches.set(id, { hostId, peer });
    if (peer) { peer.watches = peer.watches || new Set(); peer.watches.add(id); }
    return { id, status: s.status, error: s.error, s: s.last ? { ...s.last, raw: undefined } : null };
  }

  async snapshot(hostId) {
    const { id } = this.watch(hostId, 2);
    const s = this.samplers.get(hostId);
    let timer;
    try {
      if (s.status === 'online' && s.last && Date.now() - s.sampleAt <= (s.iv + 2) * 1000 && this.ready(s)) {
        return { ...s.last, raw: undefined };
      }
      return await new Promise((resolve, reject) => {
        this.snapshots.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error('读取主机监控快照超时')), Math.max(15000, (s.iv + 5) * 1000));
        if (s.status === 'offline') this.settleSnapshots(s);
      });
    } finally {
      clearTimeout(timer);
      this.snapshots.delete(id);
      this.unwatch(id);
    }
  }

  // Linux CPU utilization requires two samples. Other metrics can be used even if CPU data is missing.
  ready(s) { return s.last && (s.last.kind !== 'linux' || s.last.cpu?.total !== null); }

  settleSnapshots(s) {
    if (!this.snapshots.size) return;
    for (const id of s.watchers) {
      const waiter = this.snapshots.get(id);
      if (!waiter) continue;
      if (s.status === 'offline') waiter.reject(new Error(s.error || '监控通道已关闭'));
      else if (s.status === 'online' && this.ready(s)) waiter.resolve({ ...s.last, raw: undefined });
    }
  }

  unwatch(id) {
    const w = this.watches.get(id);
    if (!w) return false;
    this.watches.delete(id);
    if (w.peer && w.peer.watches) w.peer.watches.delete(id);
    const s = this.samplers.get(w.hostId);
    if (s) {
      s.watchers.delete(id);
      if (!s.watchers.size) { s.stop(); this.samplers.delete(w.hostId); }
    }
    return true;
  }

  dropPeer(peer) { for (const id of [...(peer.watches || [])]) this.unwatch(id); }

  // Change the interval of a host that is being sampled.
  setInterval(hostId, iv) {
    const s = this.samplers.get(hostId);
    if (!s) return false;
    const want = Math.max(1, Math.min(60, Math.round(+iv || 2)));
    if (want === s.iv) return true;
    const n = new Sampler(this, hostId, want);
    n.watchers = s.watchers;
    n.last = s.last;
    n.sampleAt = s.sampleAt;
    s.stop();
    this.samplers.set(hostId, n);
    n.start(false);
    return true;
  }

  async info(hostId, fresh) {
    const hit = this.infoCache.get(hostId);
    if (hit && !fresh && Date.now() - hit.at < 5 * 60 * 1000) return { ...hit.info, uptime: hit.info.uptime != null ? hit.info.uptime + Math.round((Date.now() - hit.at) / 1000) : undefined };
    const c = await this.engine.pool.acquire(hostId, { interactive: true });
    try {
      const kind = await detect(c);
      let info;
      if (kind === 'windows') {
        const r = await c.exec(psScript(INFO_WIN), { timeoutMs: 60000 });
        const line = r.stdout.split('\n').find((l) => l.startsWith('@@J '));
        if (!line) throw new Error(`读取系统信息失败：${(r.stderr || r.stdout).trim().slice(0, 200)}`);
        info = parseInfoWin(JSON.parse(line.slice(4)));
        info.kind = 'windows';
      } else {
        const r = await c.exec(shScript(INFO_POSIX), { timeoutMs: 30000 });
        info = parseInfoPosix(r.stdout);
        info.kind = /^macOS/.test(info.os || '') ? 'mac' : 'linux';
      }
      this.infoCache.set(hostId, { at: Date.now(), info });
      return info;
    } finally { c.unref(); }
  }

  list() { return [...this.samplers.values()].map((s) => ({ hostId: s.hostId, status: s.status, iv: s.iv, watchers: s.watchers.size })); }
  stopAll() {
    for (const waiter of this.snapshots.values()) waiter.reject(new Error('监控已停止'));
    this.snapshots.clear();
    for (const s of this.samplers.values()) s.stop();
    this.samplers.clear();
    this.watches.clear();
  }
}

module.exports = { Monitor, Sampler, parsePosix, parseWin, parseInfoPosix, gpuRows, LINUX, MAC, WIN };
