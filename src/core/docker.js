'use strict';
// Containers on a host through the Docker or Podman command line: the list with resource use,
// details, start / stop / restart / pause / remove, images and disk use, and the end of a
// container's log. Linux hosts (and macOS with Docker Desktop); Windows hosts are not supported.
// Commands run as the login user, or as root through sudo (root mode) for a user who is not in the
// docker group. Following a log is in tail.js, a shell inside a container in terminal.js.
const crypto = require('crypto');
const { shScript } = require('./rexec');
const { detect, sudoCmd } = require('./shellfs');

const NO_WINDOWS = '暂不支持 Windows 主机上的容器';
const NO_DOCKER = '服务器上没有找到 Docker 或 Podman';
// a container's name or id, an image's reference or id: nothing the shell or the CLI would read as
// something else
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9_.\-/:@]{0,255}$/;
const MAX_IDS = 100;

// Sets $D to the CLI: docker first, then podman. The sshd PATH on macOS lacks /usr/local/bin and
// Docker Desktop's own folders, so those are tried by path.
const FIND = `D=
for b in docker podman /usr/local/bin/docker /opt/homebrew/bin/docker "$HOME/.docker/bin/docker" /Applications/Docker.app/Contents/Resources/bin/docker /usr/local/bin/podman /opt/homebrew/bin/podman /opt/podman/bin/podman; do
  case "$b" in
    /*) [ -x "$b" ] && { D=$b; break; } ;;
    *) p=$(command -v "$b" 2>/dev/null) && [ -n "$p" ] && { D=$p; break; } ;;
  esac
done
`;

const ACTIONS = {
  start: { verb: 'start', label: '启动' },
  stop: { verb: 'stop', label: '停止' },
  restart: { verb: 'restart', label: '重启' },
  pause: { verb: 'pause', label: '暂停' },
  unpause: { verb: 'unpause', label: '恢复' },
  kill: { verb: 'kill', label: '强制停止' },
  remove: { verb: 'rm', label: '删除' },
};

// ---------- parsing ----------

const UNITS = { '': 1, b: 1, k: 1e3, kb: 1e3, kib: 1024, m: 1e6, mb: 1e6, mib: 1024 ** 2, g: 1e9, gb: 1e9, gib: 1024 ** 3, t: 1e12, tb: 1e12, tib: 1024 ** 4, p: 1e15, pb: 1e15, pib: 1024 ** 5 };
// "10.5MiB", "1.2kB", "187 MB", 1234 -> bytes
function size(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const m = String(v == null ? '' : v).trim().match(/^([\d.]+)\s*([a-z]*)$/i);
  if (!m) return null;
  const u = UNITS[m[2].toLowerCase()];
  const n = parseFloat(m[1]);
  return u && Number.isFinite(n) ? Math.round(n * u) : null;
}
const pair = (v) => { const [a, b] = String(v == null ? '' : v).split('/'); return [size(a), size(b)]; };
const pct = (v) => { const n = parseFloat(String(v == null ? '' : v).replace('%', '')); return Number.isFinite(n) ? n : null; };

// "2024-05-01 10:00:00 +0800 CST" (docker ps), RFC 3339 with nanoseconds, unix seconds -> ms (0: none)
function when(v) {
  if (typeof v === 'number') return v > 0 ? (v < 1e11 ? v * 1000 : v) : 0;
  const s = String(v || '').trim();
  if (!s || /^0001-01-01/.test(s)) return 0;
  let m = s.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(?:\.\d+)? ([+-]\d\d)(\d\d)/);
  if (m) return Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`) || 0;
  m = s.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)?$/);
  if (m) return Date.parse(`${m[1]}${m[2] ? `.${m[2].slice(0, 3)}` : ''}${m[3] || 'Z'}`) || 0;
  return 0;
}

// docker ps gives labels as "a=1,b=2"; podman as an object
function labelsOf(v) {
  if (v && typeof v === 'object') return { ...v };
  const out = {}; let last = null;
  for (const part of String(v || '').split(',')) {
    const m = part.match(/^([A-Za-z0-9][\w.\-/]*)=([\s\S]*)$/);
    if (m) { last = m[1]; out[last] = m[2]; } else if (last) out[last] += `,${part}`;
  }
  return out;
}

const ANY = new Set(['', '0.0.0.0', '::', '[::]']);
// docker: "0.0.0.0:8080->80/tcp, :::8080->80/tcp, 443/tcp"; podman: [{host_ip, host_port,
// container_port, range, protocol}]. -> [{ ip, host, hostEnd, port, portEnd, proto }]; the IPv4
// and IPv6 halves of one published port count once.
function portsOf(v) {
  const out = [];
  if (Array.isArray(v)) {
    for (const p of v) {
      if (!p) continue;
      const n = Math.max(1, +p.range || 1);
      const port = +p.container_port || +p.containerPort || +p.PrivatePort || 0;
      const host = +p.host_port || +p.hostPort || +p.PublicPort || 0;
      if (!port) continue;
      out.push({ ip: p.host_ip || p.hostIP || p.IP || '', host: host || null, hostEnd: host && n > 1 ? host + n - 1 : null, port, portEnd: n > 1 ? port + n - 1 : null, proto: String(p.protocol || p.Type || 'tcp').toLowerCase() });
    }
  } else {
    for (const part of String(v || '').split(',')) {
      const m = part.trim().match(/^(?:(.*):(\d+)(?:-(\d+))?->)?(\d+)(?:-(\d+))?\/(\w+)$/);
      if (!m) continue;
      out.push({ ip: m[1] == null ? '' : m[1], host: m[2] ? +m[2] : null, hostEnd: m[3] ? +m[3] : null, port: +m[4], portEnd: m[5] ? +m[5] : null, proto: m[6].toLowerCase() });
    }
  }
  return dedupePorts(out);
}

// One entry per published port: the IPv4 and IPv6 halves ("0.0.0.0", "::") count once.
function dedupePorts(ports) {
  const seen = new Set();
  return ports.map((p) => ({ ...p, ip: String(p.ip || '').replace(/^\[(.*)\]$/, '$1') })).filter((p) => {
    const k = `${ANY.has(p.ip) || !p.host ? '*' : p.ip}|${p.host}|${p.port}|${p.proto}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).map((p) => ({ ...p, ip: ANY.has(p.ip) ? (p.host ? '0.0.0.0' : '') : p.ip }));
}

const STATES = { configured: 'created', stopped: 'exited', stopping: 'running' };

// One line of `ps --format '{{json .}}'`, docker's or podman's shape.
function containerOf(j) {
  const id = String(j.ID || j.Id || j.id || '');
  const names = Array.isArray(j.Names) ? j.Names : String(j.Names || '').split(',');
  const name = String(names[0] || '').replace(/^\//, '') || id.slice(0, 12);
  const labels = labelsOf(j.Labels);
  const command = Array.isArray(j.Command) ? j.Command.join(' ') : String(j.Command || '').replace(/^"([\s\S]*)"$/, '$1');
  const state = String(j.State || '').toLowerCase();
  return {
    id, short: id.slice(0, 12), name, image: String(j.Image || ''), command,
    created: when(j.Created) || when(j.CreatedAt),
    state: STATES[state] || state || 'unknown', status: String(j.Status || ''),
    ports: portsOf(j.Ports), labels,
    project: labels['com.docker.compose.project'] || labels['io.podman.compose.project'] || '',
    service: labels['com.docker.compose.service'] || labels['io.podman.compose.service'] || '',
    pod: String(j.PodName || ''),
    restarts: null, health: null, exitCode: null, oom: false, startedAt: 0, finishedAt: 0, pid: null,
  };
}

const stateOf = (s) => ({
  health: (() => { const h = s.Health || s.Healthcheck; const v = h && String(h.Status || '').toLowerCase(); return v && v !== 'none' ? v : null; })(),
  exitCode: typeof s.ExitCode === 'number' ? s.ExitCode : null,
  oom: !!s.OOMKilled,
  startedAt: when(s.StartedAt),
  finishedAt: when(s.FinishedAt),
  pid: +s.Pid || null,
  error: String(s.Error || '').slice(0, 500),
});

// "<id>\t<restarts>\t<State JSON>" from inspect
function mergeInspect(list, lines) {
  const byId = new Map(list.map((c) => [c.id, c]));
  for (const l of lines) {
    const t = l.split('\t');
    if (t.length < 3) continue;
    const c = byId.get(t[0]) || list.find((x) => x.id && (t[0].startsWith(x.id) || x.id.startsWith(t[0])));
    if (!c) continue;
    let s = {};
    try { s = JSON.parse(t.slice(2).join('\t')) || {}; } catch {}
    const st = stateOf(s);
    Object.assign(c, { restarts: +t[1] || 0, health: st.health, exitCode: st.exitCode, oom: st.oom, startedAt: st.startedAt, finishedAt: st.finishedAt, pid: st.pid });
  }
}

// "<id>\t<name>\t<cpu%>\t<used / limit>\t<mem%>\t<rx / tx>\t<read / write>\t<pids>"
function mergeStats(list, lines) {
  let n = 0;
  for (const l of lines) {
    const t = l.split('\t');
    if (t.length < 8) continue;
    const c = list.find((x) => (t[0] && x.id && (x.id.startsWith(t[0]) || t[0].startsWith(x.id))) || x.name === t[1]);
    if (!c) continue;
    const [mem, memLimit] = pair(t[3]); const [netRx, netTx] = pair(t[5]); const [blkRead, blkWrite] = pair(t[6]);
    Object.assign(c, { cpu: pct(t[2]), mem, memLimit, memPerc: pct(t[4]), netRx, netTx, blkRead, blkWrite, pids: Number.isFinite(parseInt(t[7], 10)) ? parseInt(t[7], 10) : null });
    n++;
  }
  return n;
}

function parseContainers(lines) {
  const out = [];
  for (const l of lines) {
    if (!l.startsWith('{')) continue;
    try { out.push(containerOf(JSON.parse(l))); } catch {}
  }
  return out;
}

const SECRET_KEY = /pass|pwd|secret|token|key|credential|auth|private|cookie|session|salt|dsn/i;
// "NAME=value" lines with the values of secret-looking names hidden (and passwords inside URLs)
function maskEnv(env, reveal = false) {
  return (Array.isArray(env) ? env : []).map((e) => {
    const s = String(e); const i = s.indexOf('=');
    const k = i < 0 ? s : s.slice(0, i); const v = i < 0 ? '' : s.slice(i + 1);
    if (reveal) return { name: k, value: v };
    if (SECRET_KEY.test(k) && v) return { name: k, value: '••••••', masked: true };
    const u = v.replace(/(\b[a-z][\w+.-]*:\/\/[^\s:/@]*:)[^\s@/]+@/gi, '$1••••••@');
    return u === v ? { name: k, value: v } : { name: k, value: u, masked: true };
  });
}

const arr = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]);

// Which GPUs a container asked for: --gpus (DeviceRequests), CDI devices (podman), /dev/nvidiaN,
// or NVIDIA_VISIBLE_DEVICES with the nvidia runtime. null: none.
function gpusOf(j) {
  const hc = j.HostConfig || {};
  for (const r of arr(hc.DeviceRequests)) {
    const caps = arr(r && r.Capabilities).flat().map(String);
    if (!(r && (r.Driver === 'nvidia' || caps.includes('gpu')))) continue;
    if (r.DeviceIDs && r.DeviceIDs.length) return r.DeviceIDs.join(',');
    return +r.Count === -1 || r.Count == null ? 'all' : `count:${r.Count}`;
  }
  const devs = arr(hc.Devices).map((d) => String((d && (d.PathOnHost || d.path)) || d || ''));
  const cdi = devs.map((d) => d.match(/^nvidia\.com\/gpu=(.+)$/)).filter(Boolean).map((m) => m[1]);
  if (cdi.length) return cdi.join(',');
  const nodes = devs.map((d) => d.match(/^\/dev\/nvidia(\d+)$/)).filter(Boolean).map((m) => m[1]);
  if (nodes.length) return nodes.join(',');
  if (String(hc.Runtime || '') === 'nvidia') {
    const v = arr((j.Config || {}).Env).map(String).find((e) => e.startsWith('NVIDIA_VISIBLE_DEVICES='));
    const val = v ? v.slice(v.indexOf('=') + 1) : 'all';
    return /^(void|none|)$/.test(val) ? null : val;
  }
  return null;
}

// The parts of `inspect` worth showing, docker's or podman's shape.
function detailsOf(j, { reveal = false } = {}) {
  const cfg = j.Config || {}; const hc = j.HostConfig || {}; const ns = j.NetworkSettings || {}; const st = j.State || {};
  const labels = labelsOf(cfg.Labels);
  const ports = [];
  for (const [k, v] of Object.entries(ns.Ports || {})) {
    const m = k.match(/^(\d+)(?:-(\d+))?\/(\w+)$/);
    if (!m) continue;
    const binds = arr(v);
    if (!binds.length) ports.push({ ip: '', host: null, hostEnd: null, port: +m[1], portEnd: m[2] ? +m[2] : null, proto: m[3] });
    for (const b of binds) ports.push({ ip: (b && b.HostIp) || '', host: b && b.HostPort ? +b.HostPort : null, hostEnd: null, port: +m[1], portEnd: m[2] ? +m[2] : null, proto: m[3] });
  }
  const networks = Object.entries(ns.Networks || {}).map(([name, n]) => ({
    name, ip: (n && n.IPAddress) || '', ip6: (n && n.GlobalIPv6Address) || '', gateway: (n && n.Gateway) || '', mac: (n && n.MacAddress) || '', aliases: arr(n && n.Aliases).map(String),
  }));
  if (!networks.length && ns.IPAddress) networks.push({ name: hc.NetworkMode || '', ip: ns.IPAddress, ip6: '', gateway: ns.Gateway || '', mac: ns.MacAddress || '', aliases: [] });
  const s = stateOf(st);
  return {
    id: String(j.Id || ''), name: String(j.Name || '').replace(/^\//, ''),
    image: String(cfg.Image || j.ImageName || ''), imageId: String(j.Image || '').replace(/^sha256:/, ''),
    created: when(j.Created),
    state: STATES[String(st.Status || '').toLowerCase()] || String(st.Status || '').toLowerCase() || 'unknown',
    ...s,
    restarts: +j.RestartCount || 0,
    restartPolicy: (hc.RestartPolicy && hc.RestartPolicy.Name) || '',
    entrypoint: arr(cfg.Entrypoint).map(String), cmd: arr(cfg.Cmd).map(String),
    workingDir: cfg.WorkingDir || '', user: cfg.User || '', hostname: cfg.Hostname || '',
    env: maskEnv(cfg.Env, reveal),
    ports: dedupePorts(ports),
    mounts: arr(j.Mounts).map((m) => ({ type: m.Type || '', name: m.Name || '', source: m.Source || '', dest: m.Destination || '', rw: m.RW !== false })),
    networks, networkMode: hc.NetworkMode || '',
    labels,
    project: labels['com.docker.compose.project'] || labels['io.podman.compose.project'] || '',
    service: labels['com.docker.compose.service'] || labels['io.podman.compose.service'] || '',
    composeDir: labels['com.docker.compose.project.working_dir'] || '',
    composeFiles: labels['com.docker.compose.project.config_files'] || '',
    limits: { memory: +hc.Memory || 0, cpus: hc.NanoCpus ? hc.NanoCpus / 1e9 : 0, cpuShares: +hc.CpuShares || 0, pids: +hc.PidsLimit > 0 ? +hc.PidsLimit : 0, shm: +hc.ShmSize || 0 },
    gpus: gpusOf(j),
    privileged: !!hc.Privileged, autoRemove: !!hc.AutoRemove,
    runtime: hc.Runtime || '', logDriver: (hc.LogConfig && hc.LogConfig.Type) || '',
  };
}

// "<id>\t<repository>\t<tag>\t<size>\t<created since>\t<created at>"
function parseImages(lines) {
  const out = [];
  for (const l of lines) {
    const t = l.split('\t');
    if (t.length < 4 || !t[0]) continue;
    const id = t[0].replace(/^sha256:/, '');
    if (!/^[0-9a-f]{12,64}$/i.test(id)) continue;
    const repo = t[1] && t[1] !== '<none>' ? t[1] : '';
    const tag = t[2] && t[2] !== '<none>' ? t[2] : '';
    out.push({ id, short: id.slice(0, 12), repo, tag, ref: repo ? (tag ? `${repo}:${tag}` : repo) : '', size: size(t[3]), since: t[4] || '', created: when(t[5]) });
  }
  return out;
}

// `system df --format '{{json .}}'`: one line per kind (images, containers, volumes, build cache)
function parseDf(lines) {
  const out = [];
  for (const l of lines) {
    if (!l.startsWith('{')) continue;
    let j; try { j = JSON.parse(l); } catch { continue; }
    const rec = String(j.Reclaimable == null ? '' : j.Reclaimable);
    out.push({ type: String(j.Type || ''), total: +(j.TotalCount != null ? j.TotalCount : j.Total) || 0, active: +j.Active || 0, size: size(j.Size), reclaimable: size(rec.replace(/\s*\(.*$/, '')) });
  }
  return out;
}

// A table with a header line (docker top / podman top): the last column takes the rest of the line.
function parseTable(lines) {
  const rows = lines.filter((l) => l.trim());
  if (!rows.length) return { titles: [], rows: [] };
  const titles = rows[0].trim().split(/\s+/);
  return {
    titles,
    rows: rows.slice(1).map((l) => {
      const parts = l.trim().split(/\s+/);
      return [...parts.slice(0, titles.length - 1), parts.slice(titles.length - 1).join(' ')];
    }),
  };
}

// What docker / podman said, as something to show.
function dockerError(text) {
  const t = String(text || '');
  if (/permission denied[^\n]*(docker|podman)[^\n]*(sock|daemon|API)|dial unix [^\n]*\.sock: connect: permission denied/i.test(t)) return '当前用户没有权限访问 Docker（不在 docker 组）。可打开「root 模式」，用 sudo 运行';
  if (/Cannot connect to the Docker daemon|Is the docker daemon running|docker daemon is not running|failed to connect to the docker API/i.test(t)) return 'Docker 服务未运行';
  if (/unable to connect to Podman|Cannot connect to Podman/i.test(t)) return '无法连接 Podman 服务';
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^WARN(ING)?\b/i.test(l) && !l.startsWith('{'));
  const m = lines.map((l) => l.replace(/^(Error response from daemon|Error|error):\s*/, '')).filter(Boolean);
  const first = m[0] || '';
  if (/No such container|no container with (name or ID|ID or name)/i.test(first)) return `容器不存在：${(first.match(/:\s*(\S+)\s*$/) || [])[1] || ''}`.replace(/：$/, '');
  if (/image is being used|conflict: unable to (delete|remove)|image used by|is in use by/i.test(first)) return `镜像正被容器使用，请先删除这些容器（${first.slice(0, 200)}）`;
  if (/referenced in multiple repositories/i.test(first)) return '该镜像有多个标签，请按标签逐个删除';
  if (/You cannot remove a running container|cannot remove container .* running|container is running|is running: stop the container/i.test(first)) return '容器正在运行，请先停止';
  if (/is not running/i.test(first)) return '容器没有在运行';
  if (/is not paused|not paused/i.test(first)) return '容器没有暂停';
  if (/is (already )?paused/i.test(first)) return '容器已暂停，请先恢复';
  return first.slice(0, 500);
}

// The output of a script made of `sec` blocks: { bin, ok (the CLI was found), sec: { name: { lines, rc } } }
function parseOut(text, tag) {
  const r = { bin: '', found: false, missing: false, sec: {} };
  let cur = null;
  const pre = `@@${tag} `;
  for (const l of String(text).split(/\r?\n/)) {
    if (!l.startsWith(pre)) { if (cur) cur.lines.push(l); continue; }
    const rest = l.slice(pre.length);
    let m;
    if ((m = rest.match(/^bin (.*)$/))) { r.bin = m[1]; r.found = true; } else if (rest === 'none') r.missing = true;
    else if ((m = rest.match(/^sec (\w+)$/))) { cur = r.sec[m[1]] = { lines: [], rc: null }; } else if ((m = rest.match(/^rc (\w+) (\d+)$/))) {
      const s = r.sec[m[1]];
      if (s) { s.rc = +m[2]; if (s.lines.length && s.lines[s.lines.length - 1] === '') s.lines.pop(); }
      cur = null;
    }
  }
  return r;
}

const engineOf = (bin, ver) => (/podman/i.test(`${bin} ${ver || ''}`) ? 'podman' : 'docker');
const versionOf = (lines) => ((lines || []).join(' ').match(/version\s+([\w.+-]+)/i) || [])[1] || '';

function checkIds(ids) {
  const list = (Array.isArray(ids) ? ids : [ids]).map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
  if (!list.length) throw new Error('请指定容器');
  if (list.length > MAX_IDS) throw new Error(`一次最多 ${MAX_IDS} 个容器`);
  for (const id of list) if (!ID_RE.test(id)) throw new Error(`容器名称不对：${id.slice(0, 80)}`);
  return list;
}

class Docker {
  constructor(engine) { this.engine = engine; }

  // Run `body` (sh, $D set to the CLI, `sec name cmd...` blocks) on the host. sudo: as root.
  async _run(hostId, body, { sudo = false, timeoutMs = 60000, maxBytes = 16 * 1024 * 1024, interactive = true } = {}) {
    const tag = crypto.randomBytes(4).toString('hex');
    const script = `${FIND}[ -n "$D" ] || { echo "@@${tag} none"; exit 0; }
echo "@@${tag} bin $D"
sec() { n=$1; shift; echo "@@${tag} sec $n"; "$@" 2>&1; rc=$?; printf '\\n@@${tag} rc %s %s\\n' "$n" "$rc"; return $rc; }
${body.replace(/@@TAG/g, `@@${tag}`)}
`;
    const c = await this.engine.pool.acquire(hostId, { interactive });
    try {
      if (await detect(c) === 'windows') throw new Error(NO_WINDOWS);
      let cmd = shScript(script); let input = null;
      if (sudo) {
        const pw = await this.engine.files._sudo(c, hostId, '以 root 身份管理容器');
        cmd = sudoCmd(script);
        input = pw.pw ? Buffer.from(`${pw.pw}\n`) : null;
      }
      const r = await c.exec(cmd, { timeoutMs, maxBytes, input });
      const out = parseOut(r.stdout, tag);
      if (out.missing) throw new Error(NO_DOCKER);
      if (!out.found) {
        if (r.timedOut) throw new Error('操作超时');
        throw new Error(`执行失败：${(r.stderr || r.stdout || `退出码 ${r.code}`).trim().split('\n').pop().slice(0, 300)}`);
      }
      out.timedOut = !!r.timedOut;
      out.truncated = !!r.truncated && !r.timedOut;
      return out;
    } finally { c.unref(); }
  }

  _fail(s, what) {
    const e = dockerError(s ? s.lines.join('\n') : '');
    return new Error(what ? `${what}：${e || '失败'}` : e || '失败');
  }

  _record(hostId, text, opts = {}) {
    if (!this.engine.activity) return;
    this.engine.activity.add({ kind: 'cmd', hostId, text, source: opts.source === 'mcp' ? 'mcp' : 'docker', client: opts.agent || undefined });
  }

  // Every container (running or not), with restarts and health; stats: also CPU, memory, network
  // and disk I/O of the running ones (takes a second or two longer).
  async list(hostId, { sudo = false, stats = false } = {}) {
    const out = await this._run(hostId, `sec ver "$D" --version
sec ps "$D" ps -a --no-trunc --format '{{json .}}'
ids=$("$D" ps -aq --no-trunc 2>/dev/null)
[ -n "$ids" ] && sec insp "$D" inspect --format '{{.Id}}\t{{.RestartCount}}\t{{json .State}}' $ids
${stats ? `sec stats "$D" stats --no-stream --no-trunc --format '{{.ID}}\t{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}\t{{.NetIO}}\t{{.BlockIO}}\t{{.PIDs}}'` : ''}`, { sudo, timeoutMs: stats ? 90000 : 60000 });
    const ps = out.sec.ps;
    if (!ps) throw new Error(out.timedOut ? '操作超时' : '没有得到容器列表');
    const containers = parseContainers(ps.lines);
    if (ps.rc && !containers.length) throw this._fail(ps);
    if (out.sec.insp) mergeInspect(containers, out.sec.insp.lines);
    const ver = out.sec.ver ? out.sec.ver.lines : [];
    const res = { engine: engineOf(out.bin, ver.join(' ')), version: versionOf(ver), bin: out.bin, sudo: !!sudo, containers };
    if (stats) {
      const s = out.sec.stats;
      if (!s) res.statsError = out.timedOut ? '获取资源占用超时' : '没有得到资源占用';
      else {
        const n = mergeStats(containers, s.lines);
        if (s.rc && !n && containers.some((x) => x.state === 'running')) res.statsError = dockerError(s.lines.join('\n')) || '获取资源占用失败';
        else res.stats = true;
      }
    }
    return res;
  }

  async inspect(hostId, id, { sudo = false, reveal = false } = {}) {
    const [name] = checkIds(id);
    const out = await this._run(hostId, `sec insp "$D" inspect --type container ${name}`, { sudo });
    const s = out.sec.insp;
    let j = null;
    try { j = JSON.parse(s.lines.join('\n'))[0]; } catch {}
    if (!j) throw this._fail(s);
    return { ...detailsOf(j, { reveal }), engine: engineOf(out.bin) };
  }

  // The processes in a container (as `docker top` shows them).
  async top(hostId, id, { sudo = false } = {}) {
    const [name] = checkIds(id);
    // podman takes its own descriptors (and docker's ps options only with ps inside the container)
    const out = await this._run(hostId, `if "$D" --version 2>/dev/null | grep -qi podman; then sec top "$D" top ${name} pid user pcpu etime args
else sec top "$D" top ${name} -o pid,user,pcpu,rss,etime,args; fi`, { sudo });
    const s = out.sec.top;
    if (!s || s.rc) throw this._fail(s);
    return parseTable(s.lines);
  }

  // start / stop / restart / pause / unpause / kill / remove (force: also a running one) on one or
  // more containers, by name or id.
  async action(hostId, ids, action, opts = {}) {
    const a = ACTIONS[action];
    if (!a) throw new Error(`不支持的操作：${action}`);
    const list = checkIds(ids);
    const args = [a.verb, ...(action === 'remove' && opts.force ? ['-f'] : []), ...list];
    const out = await this._run(hostId, `sec act "$D" ${args.join(' ')}`, { sudo: !!opts.sudo, timeoutMs: 180000 });
    const s = out.sec.act;
    this._record(hostId, `${opts.sudo ? 'sudo ' : ''}${engineOf(out.bin)} ${args.join(' ')}`, opts);
    if (!s) throw new Error(out.timedOut ? `${a.label}超时` : `${a.label}失败`);
    if (s.rc) throw this._fail(s, `${a.label}失败`);
    return { ok: true };
  }

  // The last `lines` lines of a container's log (stdout and stderr together), at most `max` bytes.
  async logs(hostId, id, { sudo = false, lines = 200, since = '', timestamps = false, max = 256 * 1024 } = {}) {
    const [name] = checkIds(id);
    const n = Math.max(1, Math.min(10000, Math.round(+lines || 200)));
    const sn = String(since || '').trim();
    if (sn && !/^(\d+[smhd]|\d{4}-\d\d-\d\d(T[\d:.]+(Z|[+-]\d\d:\d\d)?)?|\d{9,10})$/.test(sn)) throw new Error('since 的格式不对（例如 10m、2h、2024-05-01T10:00:00Z）');
    const cap = Math.max(4096, Math.min(4 * 1024 * 1024, Math.round(+max || 262144)));
    // only the end of a long log comes back (tail -c); the exit code travels after it
    const out = await this._run(hostId, `echo "@@TAG sec logs"
{ "$D" logs --tail ${n}${sn ? ` --since ${sn}` : ''}${timestamps ? ' --timestamps' : ''} ${name} 2>&1; printf '\\n@@TAG rc logs %s\\n' "$?"; } | tail -c ${cap + 1}`, { sudo, timeoutMs: 60000, maxBytes: cap + 65536 });
    const s = out.sec.logs;
    if (!s || s.rc == null) throw new Error(out.timedOut ? '读取日志超时' : '没有得到日志');
    if (s.rc) throw this._fail(s, '读取日志失败');
    let text = s.lines.join('\n');
    const truncated = Buffer.byteLength(text) >= cap - 64;
    if (truncated) text = text.replace(/^[^\n]*\n/, ''); // the first line may be cut
    return { text, truncated };
  }

  // Images with the containers using each, and disk use by kind (df: false skips that, it can be slow).
  async images(hostId, { sudo = false, df = true } = {}) {
    const out = await this._run(hostId, `sec img "$D" images --no-trunc --format '{{.ID}}\t{{.Repository}}\t{{.Tag}}\t{{.Size}}\t{{.CreatedSince}}\t{{.CreatedAt}}'
ids=$("$D" ps -aq --no-trunc 2>/dev/null)
[ -n "$ids" ] && sec used "$D" inspect --type container --format '{{.Image}}\t{{.Name}}' $ids
${df ? `sec df "$D" system df --format '{{json .}}'` : ''}`, { sudo, timeoutMs: 120000 });
    const s = out.sec.img;
    if (!s) throw new Error(out.timedOut ? '操作超时' : '没有得到镜像列表');
    const images = parseImages(s.lines);
    if (s.rc && !images.length) throw this._fail(s);
    const users = new Map();
    for (const l of (out.sec.used ? out.sec.used.lines : [])) {
      const [img, nm] = l.split('\t');
      const id = String(img || '').replace(/^sha256:/, '');
      if (!id) continue;
      if (!users.has(id)) users.set(id, []);
      users.get(id).push(String(nm || '').replace(/^\//, ''));
    }
    for (const im of images) im.containers = users.get(im.id) || [];
    const res = { engine: engineOf(out.bin), images };
    if (df) res.df = out.sec.df && !out.sec.df.rc ? parseDf(out.sec.df.lines) : null;
    return res;
  }

  // Remove images (not ones a container uses: docker refuses those). Returns what failed.
  async removeImages(hostId, refs, opts = {}) {
    const list = (Array.isArray(refs) ? refs : [refs]).map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
    if (!list.length) throw new Error('请指定镜像');
    if (list.length > MAX_IDS) throw new Error(`一次最多 ${MAX_IDS} 个镜像`);
    for (const r of list) if (!IMAGE_RE.test(r)) throw new Error(`镜像名称不对：${r.slice(0, 80)}`);
    const body = list.map((r, i) => `sec r${i} "$D" rmi ${r}`).join('\n');
    const out = await this._run(hostId, body, { sudo: !!opts.sudo, timeoutMs: 180000 });
    this._record(hostId, `${opts.sudo ? 'sudo ' : ''}${engineOf(out.bin)} rmi ${list.join(' ')}`, opts);
    const failed = [];
    list.forEach((r, i) => {
      const s = out.sec[`r${i}`];
      if (!s || s.rc) failed.push({ ref: r, error: s ? dockerError(s.lines.join('\n')) : '未执行' });
    });
    return { removed: list.length - failed.length, failed };
  }

  // Names of the containers with these ids (for the GPU tab of the monitor). Login user only, no
  // questions asked: {} when docker is missing or not allowed.
  async names(hostId) {
    try {
      const out = await this._run(hostId, `sec ps "$D" ps -a --no-trunc --format '{{.ID}}\t{{.Names}}'`, { timeoutMs: 20000, maxBytes: 2 * 1024 * 1024, interactive: false });
      const s = out.sec.ps;
      const map = {};
      if (s && !s.rc) for (const l of s.lines) { const [id, nm] = l.split('\t'); if (/^[0-9a-f]{12,64}$/.test(id || '')) map[id] = String(nm || '').split(',')[0]; }
      return map;
    } catch { return {}; }
  }
}

module.exports = {
  Docker, FIND, ID_RE, ACTIONS, NO_WINDOWS, NO_DOCKER,
  size, pct, when, labelsOf, portsOf, containerOf, parseContainers, mergeInspect, mergeStats, detailsOf, maskEnv, gpusOf, parseImages, parseDf, parseTable, dockerError, parseOut, checkIds,
};
