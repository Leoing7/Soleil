'use strict';
// Containers: src/core/docker.js, and the container parts of other modules.
//   parsers: docker's and podman's output as they print it (no server)
//   scripts: the real scripts run by a local sh against a stand-in `docker` (skipped without sh)
//   following a container's log (tail.js)
//   terminal: a shell inside a container (terminal.js)
//   monitor: GPU processes mapped to containers (monitor.js)
//   rendererModules: the containers tab's code parses
//   mcpTools: the agents' container tools (mcp.js; skipped without sh)
const { spawn, spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { mkTmp } = require('./tmp');

let passed = 0; let failed = 0;
const ok = (c, name, extra) => { if (c) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + extra : ''}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (ch) => ch.repeat(64);
const A = hex('a'); const B = hex('b'); const C = hex('c');
const IMG = hex('d'); const IMG2 = hex('e');

// ---------- canned output, in the formats docker 24 / podman 4 print ----------
const PS_DOCKER_WEB = JSON.stringify({ Command: '"/docker-entrypoint.sh nginx -g \'daemon off;\'"', CreatedAt: '2024-05-01 10:00:00 +0800 CST', ID: A, Image: 'nginx:1.25', Labels: 'com.docker.compose.project=shop,com.docker.compose.service=web,com.docker.compose.project.working_dir=/srv/shop,maintainer=NGINX Docker Maintainers <docker-maint@nginx.com>,list=a,b', LocalVolumes: '0', Mounts: '', Names: 'shop-web-1', Networks: 'shop_default', Ports: '0.0.0.0:8080->80/tcp, :::8080->80/tcp, 127.0.0.1:9000-9001->9000-9001/tcp, 443/tcp', RunningFor: '2 hours ago', Size: '0B', State: 'running', Status: 'Up 2 hours (healthy)' });
const PS_DOCKER_TRAIN = JSON.stringify({ Command: '"python train.py"', CreatedAt: '2024-04-30 08:00:00 +0000 UTC', ID: B, Image: 'pytorch/pytorch:2.3.0-cuda12.1-cudnn8-runtime', Labels: '', LocalVolumes: '1', Mounts: '/data', Names: 'trainer', Networks: 'bridge', Ports: '', RunningFor: '26 hours ago', Size: '0B', State: 'exited', Status: 'Exited (137) 3 hours ago' });
const PS_PODMAN = JSON.stringify({ AutoRemove: false, Command: ['sleep', '1000'], CreatedAt: '2 hours ago', Created: 1714528700, Exited: false, ExitCode: 0, Id: C, Image: 'docker.io/library/alpine:latest', Labels: { 'io.podman.compose.project': 'lab', 'com.docker.compose.service': 'tool' }, Mounts: [], Names: ['lab_tool_1'], Networks: ['podman'], Pid: 4321, Pod: '', PodName: '', Ports: [{ host_ip: '127.0.0.1', container_port: 5432, host_port: 15432, range: 1, protocol: 'tcp' }, { host_ip: '', container_port: 8000, host_port: 8000, range: 3, protocol: 'tcp' }], State: 'running', Status: '' });
const INSP = [
  `${A}\t2\t${JSON.stringify({ Status: 'running', Running: true, Paused: false, Restarting: false, OOMKilled: false, Dead: false, Pid: 1234, ExitCode: 0, Error: '', StartedAt: '2024-05-01T02:00:05.123456789Z', FinishedAt: '0001-01-01T00:00:00Z', Health: { Status: 'healthy', FailingStreak: 0, Log: [{ Output: 'ok\n\twith a tab' }] } })}`,
  `${B}\t0\t${JSON.stringify({ Status: 'exited', Running: false, OOMKilled: true, Pid: 0, ExitCode: 137, Error: '', StartedAt: '2024-04-30T08:00:01Z', FinishedAt: '2024-05-01T05:00:00+08:00' })}`,
];
const STATS = [
  `${A}\tshop-web-1\t1.25%\t10.5MiB / 7.66GiB\t0.13%\t1.2kB / 648B\t0B / 4.1kB\t5`,
  `${C.slice(0, 12)}\tlab_tool_1\t150.00%\t1.2MB / 8.2GB\t0.01%\t-- / --\t0B / 0B\t1`,
];
const INSPECT_FULL = JSON.stringify([{
  Id: A, Created: '2024-05-01T02:00:00.5Z', Path: '/docker-entrypoint.sh', Args: ['nginx', '-g', 'daemon off;'],
  State: { Status: 'running', Running: true, OOMKilled: false, Pid: 1234, ExitCode: 0, StartedAt: '2024-05-01T02:00:05Z', FinishedAt: '0001-01-01T00:00:00Z', Health: { Status: 'unhealthy', FailingStreak: 3 } },
  Image: `sha256:${IMG}`, Name: '/shop-web-1', RestartCount: 2,
  HostConfig: { NetworkMode: 'shop_default', RestartPolicy: { Name: 'unless-stopped' }, Memory: 536870912, NanoCpus: 1500000000, PidsLimit: 0, ShmSize: 67108864, Privileged: false, Runtime: 'runc', LogConfig: { Type: 'json-file' },
    DeviceRequests: [{ Driver: '', Count: 0, DeviceIDs: ['0', '2'], Capabilities: [['gpu']] }] },
  Mounts: [{ Type: 'bind', Source: '/srv/shop/conf', Destination: '/etc/nginx/conf.d', RW: false }, { Type: 'volume', Name: 'shop_data', Source: '/var/lib/docker/volumes/shop_data/_data', Destination: '/data', RW: true }],
  Config: { Hostname: 'a1b2', User: '', Env: ['PATH=/usr/bin', 'DB_PASSWORD=hunter2', 'API_TOKEN=xyz', 'DATABASE_URL=postgres://app:s3cret@db:5432/app', 'LANG=C.UTF-8'], Cmd: ['nginx', '-g', 'daemon off;'], Image: 'nginx:1.25', WorkingDir: '/', Entrypoint: ['/docker-entrypoint.sh'],
    Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web', 'com.docker.compose.project.working_dir': '/srv/shop', 'com.docker.compose.project.config_files': '/srv/shop/compose.yaml' } },
  NetworkSettings: { Ports: { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '8080' }, { HostIp: '::', HostPort: '8080' }], '443/tcp': null }, Networks: { shop_default: { IPAddress: '172.18.0.2', Gateway: '172.18.0.1', MacAddress: '02:42:ac:12:00:02', Aliases: ['web'] } } },
}]);
const IMAGES = [
  `sha256:${IMG}\tnginx\t1.25\t187MB\t2 weeks ago\t2024-04-17 10:00:00 +0800 CST`,
  `sha256:${IMG2}\t<none>\t<none>\t1.2GB\t3 months ago\t2024-02-01 10:00:00 +0000 UTC`,
];
const DF = [
  JSON.stringify({ Active: '2', Reclaimable: '1.2GB (50%)', Size: '2.4GB', TotalCount: '5', Type: 'Images' }),
  JSON.stringify({ Active: '1', Reclaimable: '0B (0%)', Size: '12kB', TotalCount: '3', Type: 'Containers' }),
];
const TOP = ['PID                 USER                %CPU                RSS                 ELAPSED             COMMAND', '1234                root                0.0                 5600                02:00:00            nginx: master process nginx -g daemon off;', '1290                101                 0.1                 3100                01:59:58            nginx: worker process'];
const DENIED = 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.24/containers/json?all=1": dial unix /var/run/docker.sock: connect: permission denied';

function parsers() {
  console.log('parsers');
  const d = require('../src/core/docker');
  ok(d.size('10.5MiB') === Math.round(10.5 * 1048576) && d.size('1.2kB') === 1200 && d.size('187 MB') === 187e6 && d.size('7.66GiB') === Math.round(7.66 * 1024 ** 3) && d.size('0B') === 0 && d.size('--') === null && d.size(1234) === 1234, 'sizes in docker and podman units');
  ok(d.when('2024-05-01 10:00:00 +0800 CST') === Date.parse('2024-05-01T02:00:00Z') && d.when('2024-05-01T02:00:05.123456789Z') === Date.parse('2024-05-01T02:00:05.123Z') && d.when('0001-01-01T00:00:00Z') === 0 && d.when(1714528700) === 1714528700000, 'times: docker ps, RFC 3339 with nanoseconds, never, unix seconds');
  const l = d.labelsOf('com.docker.compose.project=shop,maintainer=A <a@b>,list=a,b');
  ok(l['com.docker.compose.project'] === 'shop' && l.maintainer === 'A <a@b>' && l.list === 'a,b', 'labels: commas inside a value stay with it', JSON.stringify(l));
  const p = d.portsOf('0.0.0.0:8080->80/tcp, :::8080->80/tcp, 127.0.0.1:9000-9001->9000-9001/tcp, [::1]:7000->7000/udp, 443/tcp');
  ok(p.length === 4 && p[0].ip === '0.0.0.0' && p[0].host === 8080 && p[0].port === 80 && p[1].ip === '127.0.0.1' && p[1].hostEnd === 9001 && p[1].portEnd === 9001 && p[2].ip === '::1' && p[2].proto === 'udp' && p[3].host === null && p[3].port === 443, 'ports: IPv4 and IPv6 halves once, ranges, unpublished', JSON.stringify(p));
  const pp = d.portsOf([{ host_ip: '', container_port: 8000, host_port: 8000, range: 3, protocol: 'tcp' }]);
  ok(pp.length === 1 && pp[0].ip === '0.0.0.0' && pp[0].hostEnd === 8002 && pp[0].portEnd === 8002, 'ports: podman\'s shape', JSON.stringify(pp));

  const list = d.parseContainers([PS_DOCKER_WEB, 'WARNING: some notice', PS_DOCKER_TRAIN, PS_PODMAN]);
  const [web, train, tool] = list;
  ok(list.length === 3 && web.id === A && web.short === A.slice(0, 12) && web.name === 'shop-web-1' && web.project === 'shop' && web.service === 'web' && web.state === 'running' && web.command === "/docker-entrypoint.sh nginx -g 'daemon off;'" && web.created === Date.parse('2024-05-01T02:00:00Z'), 'containers: docker ps', JSON.stringify(web));
  ok(train.state === 'exited' && train.project === '' && train.ports.length === 0, 'containers: one outside compose', JSON.stringify(train));
  ok(tool.id === C && tool.name === 'lab_tool_1' && tool.project === 'lab' && tool.service === 'tool' && tool.command === 'sleep 1000' && tool.ports.length === 2 && tool.ports[0].ip === '127.0.0.1' && tool.created === 1714528700000, 'containers: podman ps', JSON.stringify(tool));
  d.mergeInspect(list, INSP);
  ok(web.restarts === 2 && web.health === 'healthy' && web.startedAt === Date.parse('2024-05-01T02:00:05.123Z') && web.pid === 1234 && train.oom === true && train.exitCode === 137 && train.finishedAt === Date.parse('2024-04-30T21:00:00Z') && tool.restarts === null, 'containers: restarts, health, exit code, OOM from inspect');
  const n = d.mergeStats(list, STATS);
  ok(n === 2 && web.cpu === 1.25 && web.mem === Math.round(10.5 * 1048576) && web.memLimit === Math.round(7.66 * 1024 ** 3) && web.netRx === 1200 && web.netTx === 648 && web.blkWrite === 4100 && web.pids === 5, 'stats: docker', JSON.stringify(web));
  ok(tool.cpu === 150 && tool.mem === 1.2e6 && tool.netRx === null && tool.pids === 1 && train.cpu === undefined, 'stats: podman (short id, -- values), none for a stopped one', JSON.stringify(tool));

  const det = d.detailsOf(JSON.parse(INSPECT_FULL)[0]);
  ok(det.name === 'shop-web-1' && det.imageId === IMG && det.restartPolicy === 'unless-stopped' && det.health === 'unhealthy' && det.composeDir === '/srv/shop' && det.composeFiles === '/srv/shop/compose.yaml', 'details: names, restart policy, health, compose folder', JSON.stringify(det).slice(0, 300));
  ok(det.ports.length === 2 && det.ports[0].host === 8080 && det.ports[1].host === null && det.ports[1].port === 443, 'details: published and unpublished ports', JSON.stringify(det.ports));
  ok(det.networks[0].ip === '172.18.0.2' && det.mounts[0].rw === false && det.mounts[1].name === 'shop_data' && det.limits.memory === 536870912 && det.limits.cpus === 1.5 && det.gpus === '0,2', 'details: networks, mounts, limits, GPUs', JSON.stringify({ n: det.networks, l: det.limits, g: det.gpus }));
  const env = Object.fromEntries(det.env.map((e) => [e.name, e.value]));
  ok(env.DB_PASSWORD === '••••••' && env.API_TOKEN === '••••••' && env.DATABASE_URL === 'postgres://app:••••••@db:5432/app' && env.LANG === 'C.UTF-8', 'details: secret-looking values hidden', JSON.stringify(env));
  ok(d.detailsOf(JSON.parse(INSPECT_FULL)[0], { reveal: true }).env.find((e) => e.name === 'DB_PASSWORD').value === 'hunter2', 'details: shown when asked');
  ok(d.gpusOf({ HostConfig: { DeviceRequests: [{ Driver: 'nvidia', Count: -1 }] } }) === 'all'
    && d.gpusOf({ HostConfig: { Devices: [{ PathOnHost: 'nvidia.com/gpu=1' }] } }) === '1'
    && d.gpusOf({ HostConfig: { Runtime: 'nvidia' }, Config: { Env: ['NVIDIA_VISIBLE_DEVICES=3'] } }) === '3'
    && d.gpusOf({ HostConfig: { Runtime: 'runc' }, Config: { Env: ['NVIDIA_VISIBLE_DEVICES=all'] } }) === null, 'GPUs: --gpus, CDI, nvidia runtime; the image\'s variable alone is not a GPU');

  const im = d.parseImages(IMAGES);
  ok(im.length === 2 && im[0].ref === 'nginx:1.25' && im[0].size === 187e6 && im[1].ref === '' && im[1].repo === '' && im[1].size === 1.2e9, 'images', JSON.stringify(im));
  const df = d.parseDf(DF);
  ok(df[0].type === 'Images' && df[0].total === 5 && df[0].active === 2 && df[0].size === 2.4e9 && df[0].reclaimable === 1.2e9 && df[1].reclaimable === 0, 'disk use by kind', JSON.stringify(df));
  const top = d.parseTable(TOP);
  ok(top.titles.length === 6 && top.rows.length === 2 && top.rows[0][5] === 'nginx: master process nginx -g daemon off;' && top.rows[1][1] === '101', 'processes: the last column keeps its spaces', JSON.stringify(top.rows));

  ok(/root 模式/.test(d.dockerError(DENIED)) && d.dockerError('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?') === 'Docker 服务未运行', 'errors: no permission (root mode suggested), daemon not running');
  ok(d.dockerError('Error response from daemon: No such container: missing') === '容器不存在：missing' && d.dockerError('Error: no container with name or ID "x" found: no such container') !== '' && /镜像正被容器使用/.test(d.dockerError('Error response from daemon: conflict: unable to delete abc (must be forced) - image is being used by stopped container 123')), 'errors: missing container, image in use');
  let err = '';
  for (const bad of ['a;rm -rf /', '-f', '$(id)', 'a b', '']) { try { d.checkIds([bad]); } catch (e) { err += '1'; } }
  ok(err === '11111', 'container names that are not plain names refused');
  try { d.checkIds(Array.from({ length: 101 }, (_, i) => `c${i}`)); err = ''; } catch (e) { err = e.message; }
  ok(/最多/.test(err), 'at most 100 containers at a time');
  const out = d.parseOut('noise\n@@t1 bin /usr/bin/docker\n@@t1 sec ps\n{"a":1}\nlast\n\n@@t1 rc ps 0\n@@t1 sec x\n@@t2 rc x 0\npartial\n@@t1 rc x 1\n', 't1');
  ok(out.found && out.bin === '/usr/bin/docker' && out.sec.ps.lines.join('|') === '{"a":1}|last' && out.sec.ps.rc === 0 && out.sec.x.rc === 1 && out.sec.x.lines.join('|') === '@@t2 rc x 0|partial', 'script output: sections, exit codes, only this run\'s markers', JSON.stringify(out));

  const { gpuRows } = require('../src/core/monitor');
  const g = gpuRows(['0, GPU-aaa, NVIDIA Test, 37, 1024, 8192, 55, 120.5, 300.00'], [`GPU-aaa,4242,512,alice,${C.slice(0, 12)},python train.py --lr=1,2`, 'GPU-aaa,4300,100,bob,,python x.py']);
  ok(g[0].procs[0].ctr === C.slice(0, 12) && g[0].procs[0].cmd === 'python train.py --lr=1,2' && g[0].procs[1].ctr === undefined && g[0].procs[1].cmd === 'python x.py', 'GPU processes: container id, commas in the command line', JSON.stringify(g[0].procs));
}

// ---------- a local sh standing in for the server ----------

function findSh() {
  if (process.env.SSHDECK_TEST_SH) return process.env.SSHDECK_TEST_SH;
  if (process.platform !== 'win32') return fs.existsSync('/bin/sh') ? '/bin/sh' : null;
  // Windows: Git's sh, on PATH or next to git.exe
  for (const dir of (process.env.PATH || process.env.Path || '').split(';')) {
    if (!dir) continue;
    if (fs.existsSync(path.join(dir, 'sh.exe'))) return path.join(dir, 'sh.exe');
    if (!fs.existsSync(path.join(dir, 'git.exe'))) continue;
    for (const c of [path.join(dir, '..', 'usr', 'bin', 'sh.exe'), path.join(dir, '..', 'bin', 'sh.exe')]) if (fs.existsSync(c)) return c;
  }
  return null;
}

// The stand-in docker: answers from files in $FAKE_DOCKER_DIR, logs its arguments to calls.
const STUB = `#!/bin/sh
d=$FAKE_DOCKER_DIR
echo "$*" >> "$d/calls"
[ -f "$d/fail" ] && { cat "$d/fail" >&2; exit 1; }
case "$1" in
  --version) echo "Docker version 24.0.7, build afdd53b" ;;
  ps) case "$*" in *-aq*) cat "$d/ids" ;; *'{{.ID}}'*) cat "$d/names" ;; *) cat "$d/ps" ;; esac ;;
  inspect) case "$*" in *RestartCount*) cat "$d/insp" ;; *'{{.Image}}'*) cat "$d/used" ;; *) cat "$d/inspect" ;; esac ;;
  stats) cat "$d/stats" ;;
  images) cat "$d/images" ;;
  system) cat "$d/df" ;;
  top) cat "$d/top" ;;
  logs)
    echo $$ > "$d/logs.pid"
    cat "$d/logs"
    case " $* " in *" -f "*) [ -f "$d/hold" ] && while :; do sleep 1; done ;; esac ;;
  rmi) case "$2" in bad*) echo "Error response from daemon: conflict: unable to delete $2 (must be forced) - image is being used by stopped container 123" >&2; exit 1 ;; esac; echo "Untagged: $2" ;;
  *) rc=0; shift; for x in "$@"; do case "$x" in -*) ;; missing) echo "Error response from daemon: No such container: missing" >&2; rc=1 ;; *) echo "$x" ;; esac; done; exit $rc ;;
esac
`;

function decode(cmd) {
  let m = cmd.match(/^printf %s (\S+) \| base64 -d \| sh$/);
  if (m) return { script: Buffer.from(m[1], 'base64').toString(), sudo: false };
  m = cmd.match(/^sh -c 'exec (sudo -k -S -p "" )?sh -c "\$\(printf %s "\$1" \| base64 -d\)"' sh (\S+)$/);
  if (m) return { script: Buffer.from(m[2], 'base64').toString(), sudo: !!m[1] };
  return null;
}

function setup(SH) {
  const dir = mkTmp('docker');
  const bin = path.join(dir, 'bin'); const data = path.join(dir, 'data');
  fs.mkdirSync(bin); fs.mkdirSync(data);
  fs.writeFileSync(path.join(bin, 'docker'), STUB, { mode: 0o755 });
  // MinGit's sh comes without sleep
  if (spawnSync(SH, ['-c', 'command -v sleep'], { encoding: 'utf8', env: { ...process.env, PATH: path.dirname(SH) } }).status !== 0) {
    fs.writeFileSync(path.join(bin, 'sleep'), `#!/bin/sh\nexec "${process.execPath.replace(/\\/g, '/')}" -e "setTimeout(() => {}, (+process.argv[1] || 0) * 1000)" "$1"\n`, { mode: 0o755 });
  }
  const env = { ...process.env, FAKE_DOCKER_DIR: data.replace(/\\/g, '/') };
  const pk = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  // Git's sh on Windows: its cat, grep, tail... are next to it
  env[pk] = [bin, ...(process.platform === 'win32' ? [path.dirname(SH)] : []), env[pk]].join(path.delimiter);
  const files = { ps: [PS_DOCKER_WEB, PS_DOCKER_TRAIN].join('\n'), ids: `${A}\n${B}`, insp: INSP.join('\n'), stats: STATS[0], inspect: INSPECT_FULL, images: IMAGES.join('\n'), used: `sha256:${IMG}\t/shop-web-1`, df: DF.join('\n'), top: TOP.join('\n'), names: `${A}\tshop-web-1\n${C}\tlab_tool_1`, logs: 'one\ntwo\nthree' };
  for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(data, k), `${v}\n`);
  let n = 0;
  const scriptFile = (script) => { const f = path.join(dir, `s${++n}.sh`); fs.writeFileSync(f, script); return f.replace(/\\/g, '/'); };
  return { dir, data, env, scriptFile };
}

const children = new Set(); // long-running scripts, ended when the tests are done

function fakeEngine(SH, box, opts = {}) {
  const acts = []; const sudoSeen = []; const cmds = [];
  const exec = async (cmd, o = {}) => {
    cmds.push(cmd);
    if (opts.exec) return opts.exec(cmd, o);
    const dec = decode(cmd);
    if (!dec) return { code: 127, stdout: '', stderr: `unknown command ${cmd.slice(0, 80)}` };
    let input = o.input ? Buffer.from(o.input) : null;
    if (dec.sudo) { // what sudo -S does: the first line is the password
      const s = input ? input.toString() : ''; const i = s.indexOf('\n');
      sudoSeen.push(i >= 0 ? s.slice(0, i) : null);
      input = i >= 0 ? Buffer.from(s.slice(i + 1)) : null;
    }
    const r = spawnSync(SH, [box.scriptFile(dec.script)], { env: box.env, input: input || '', encoding: 'utf8', timeout: 60000 });
    return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', truncated: false, timedOut: false };
  };
  const conn = {
    _shellKind: Promise.resolve('posix'), exec, unref() {},
    client: {
      _remoteVer: 'OpenSSH_9.6',
      // a long-running command (tail.js): the script in a local sh, stdin kept open
      exec(cmd, cb) {
        const dec = decode(cmd);
        const ch = spawn(SH, [box.scriptFile(dec.script)], { env: box.env });
        children.add(ch);
        const st = new EventEmitter();
        st.stderr = new EventEmitter();
        ch.stdout.on('data', (d) => st.emit('data', d));
        ch.stderr.on('data', (d) => st.stderr.emit('data', d));
        ch.on('close', (code) => { children.delete(ch); st.emit('close', code); });
        st.write = (d) => ch.stdin.write(d);
        st.close = () => { try { ch.stdin.end(); } catch {} };
        cb(null, st);
      },
    },
  };
  const events = [];
  const engine = {
    pool: { acquire: async () => conn },
    files: { _sudo: async () => ({ pw: 'pw1' }) },
    activity: { add: (e) => { acts.push(e); return e; } },
    host: () => ({ name: 'h1' }),
    emitEvent: (ev, data) => events.push({ ev, data }),
  };
  return { engine, acts, sudoSeen, cmds, events };
}

async function scripts() {
  console.log('\nscripts (local sh, stand-in docker)');
  const SH = findSh();
  if (!SH) { console.log('  (no sh on this computer: skipped)'); return; }
  const { Docker } = require('../src/core/docker');
  const box = setup(SH);
  const calls = () => { const f = path.join(box.data, 'calls'); const t = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''; try { fs.unlinkSync(f); } catch {} return t.trim().split('\n').filter(Boolean); };

  let f = fakeEngine(SH, box);
  let dk = new Docker(f.engine);
  let r = await dk.list('h1', { stats: true }).catch((e) => ({ error: e.message }));
  const web = r.containers && r.containers.find((x) => x.name === 'shop-web-1');
  ok(r.engine === 'docker' && r.version === '24.0.7' && r.containers.length === 2 && web && web.restarts === 2 && web.health === 'healthy' && web.cpu === 1.25 && r.stats === true, 'list with resource use', JSON.stringify(r).slice(0, 400));
  const c1 = calls();
  ok(c1.some((x) => x.startsWith('inspect --format')) && c1.some((x) => x.startsWith('stats --no-stream --no-trunc')), 'list: one inspect for every container, stats when asked', c1.join(' | '));
  r = await dk.list('h1').catch((e) => ({ error: e.message }));
  ok(r.containers && r.stats === undefined && !calls().some((x) => x.startsWith('stats')), 'list without resource use: no stats run');

  fs.writeFileSync(path.join(box.data, 'fail'), DENIED);
  r = await dk.list('h1').catch((e) => ({ error: e.message }));
  ok(/没有权限访问 Docker/.test(r.error || '') && /root 模式/.test(r.error), 'no permission: says so and points to root mode', JSON.stringify(r));
  fs.unlinkSync(path.join(box.data, 'fail'));
  calls();

  f = fakeEngine(SH, box);
  dk = new Docker(f.engine);
  r = await dk.list('h1', { sudo: true }).catch((e) => ({ error: e.message }));
  ok(r.containers && r.containers.length === 2 && r.sudo === true && f.sudoSeen.length === 1 && f.sudoSeen[0] === 'pw1' && /^sh -c 'exec sudo -k -S/.test(f.cmds[0]), 'root mode: through sudo, the password first on stdin', JSON.stringify({ e: r.error, s: f.sudoSeen }));

  f = fakeEngine(SH, box);
  dk = new Docker(f.engine);
  r = await dk.action('h1', ['shop-web-1', 'trainer'], 'stop').catch((e) => ({ error: e.message }));
  let c = calls();
  ok(r.ok && c.includes('stop shop-web-1 trainer') && f.acts.length === 1 && f.acts[0].text === 'docker stop shop-web-1 trainer' && f.acts[0].kind === 'cmd' && f.acts[0].source === 'docker', 'stop two containers, recorded in the operation log', JSON.stringify({ r, c, a: f.acts }));
  r = await dk.action('h1', ['trainer'], 'remove', { force: true, source: 'mcp', agent: 'Claude' }).catch((e) => ({ error: e.message }));
  c = calls();
  ok(r.ok && c.includes('rm -f trainer') && f.acts[1].source === 'mcp' && f.acts[1].client === 'Claude', 'remove (forced): rm -f; an agent\'s action recorded as the agent\'s', JSON.stringify({ c, a: f.acts[1] }));
  r = await dk.action('h1', ['missing'], 'restart').catch((e) => ({ error: e.message }));
  ok(r.error === '重启失败：容器不存在：missing', 'a failing action: docker\'s message, in words', JSON.stringify(r));
  calls();
  r = await dk.action('h1', ['a;touch x'], 'stop').catch((e) => ({ error: e.message }));
  ok(/容器名称不对/.test(r.error || '') && !calls().length, 'a name with shell characters never reaches the server');
  r = await dk.action('h1', ['web'], 'prune').catch((e) => ({ error: e.message }));
  ok(/不支持/.test(r.error || ''), 'only the listed actions');

  r = await dk.inspect('h1', 'shop-web-1').catch((e) => ({ error: e.message }));
  ok(r.name === 'shop-web-1' && r.engine === 'docker' && r.env.find((e) => e.name === 'DB_PASSWORD').value === '••••••' && calls().includes('inspect --type container shop-web-1'), 'details', JSON.stringify(r).slice(0, 200));
  r = await dk.top('h1', 'shop-web-1').catch((e) => ({ error: e.message }));
  ok(r.rows && r.rows.length === 2 && calls().includes('top shop-web-1 -o pid,user,pcpu,rss,etime,args'), 'processes in a container', JSON.stringify(r));

  r = await dk.logs('h1', 'shop-web-1', { lines: 50, since: '10m', timestamps: true }).catch((e) => ({ error: e.message }));
  ok(r.text === 'one\ntwo\nthree' && r.truncated === false && calls().includes('logs --tail 50 --since 10m --timestamps shop-web-1'), 'the end of a log', JSON.stringify(r));
  fs.writeFileSync(path.join(box.data, 'logs'), Array.from({ length: 2000 }, (_, i) => `line ${i + 1} ${'x'.repeat(20)}`).join('\n') + '\n');
  r = await dk.logs('h1', 'shop-web-1', { max: 4096 }).catch((e) => ({ error: e.message }));
  ok(r.truncated === true && /^line \d+ x+$/.test(r.text.split('\n')[0]) && r.text.endsWith(`line 2000 ${'x'.repeat(20)}`) && Buffer.byteLength(r.text) <= 4096, 'a long log: only its end, from a whole line', JSON.stringify({ t: r.truncated, head: (r.text || '').slice(0, 40), e: r.error }));
  r = await dk.logs('h1', 'shop-web-1', { since: '1h; id' }).catch((e) => ({ error: e.message }));
  ok(/since/.test(r.error || ''), 'logs: since checked');
  fs.writeFileSync(path.join(box.data, 'logs'), 'one\ntwo\nthree\n');
  calls();

  r = await dk.images('h1').catch((e) => ({ error: e.message }));
  ok(r.images && r.images.length === 2 && r.images[0].containers.join() === 'shop-web-1' && r.images[1].containers.length === 0 && r.df && r.df[0].type === 'Images', 'images, the containers using them, disk use', JSON.stringify(r).slice(0, 300));
  r = await dk.removeImages('h1', ['nginx:1.25', 'bad:1']).catch((e) => ({ error: e.message }));
  ok(r.removed === 1 && r.failed.length === 1 && r.failed[0].ref === 'bad:1' && /镜像正被容器使用/.test(r.failed[0].error), 'remove images: what failed and why', JSON.stringify(r));
  r = await dk.removeImages('h1', ['--all']).catch((e) => ({ error: e.message }));
  ok(/镜像名称不对/.test(r.error || ''), 'remove images: options are not image names');

  r = await dk.names('h1');
  ok(r[A] === 'shop-web-1' && r[C] === 'lab_tool_1', 'names by id (GPU tab)', JSON.stringify(r));

  // no docker / podman on the server: said plainly (absolute paths may exist here, so the answer is canned)
  f = fakeEngine(SH, box, { exec: async (cmd) => { const s = decode(cmd).script; const tag = s.match(/@@([0-9a-f]{8}) none/)[1]; return { code: 0, stdout: `@@${tag} none\n`, stderr: '' }; } });
  r = await new Docker(f.engine).list('h1').catch((e) => ({ error: e.message }));
  ok(r.error === '服务器上没有找到 Docker 或 Podman', 'no docker on the server', JSON.stringify(r));
  f = fakeEngine(SH, box, { exec: async () => ({ code: 1, stdout: '', stderr: 'sudo: 1 incorrect password attempt\n' }) });
  r = await new Docker(f.engine).list('h1', { sudo: true }).catch((e) => ({ error: e.message }));
  ok(/incorrect password/.test(r.error || ''), 'the script never ran (sudo refused): sudo\'s message', JSON.stringify(r));
  f = fakeEngine(SH, box);
  f.engine.pool.acquire = async () => ({ _shellKind: Promise.resolve('windows'), client: {}, exec: async () => ({}), unref() {} });
  r = await new Docker(f.engine).list('h1').catch((e) => ({ error: e.message }));
  ok(/Windows/.test(r.error || ''), 'Windows hosts: not supported, said so');

  // following a container's log (tail.js)
  console.log('\nfollowing a container\'s log');
  const { Tails } = require('../src/core/tail');
  f = fakeEngine(SH, box);
  let tails = new Tails(f.engine);
  r = await tails.open('h1', '', { container: 'shop-web-1', lines: 20 }).catch((e) => ({ error: e.message }));
  for (let i = 0; i < 100 && !f.events.some((e) => e.ev === 'tail.end'); i++) await sleep(100);
  let data = f.events.filter((e) => e.ev === 'tail.data').map((e) => Buffer.from(e.data.data, 'base64').toString()).join('');
  let end = f.events.find((e) => e.ev === 'tail.end');
  ok(r.id && data === 'one\ntwo\nthree\n' && calls().includes('logs -f --tail 20 shop-web-1'), 'the log comes through', JSON.stringify({ r, data }));
  ok(end && end.data.error === null && /容器已停止/.test(end.data.info || ''), 'the container stopped: the viewer is told, not left waiting', JSON.stringify(end));
  fs.writeFileSync(path.join(box.data, 'hold'), '');
  f = fakeEngine(SH, box);
  tails = new Tails(f.engine);
  r = await tails.open('h1', '', { container: 'shop-web-1', sudo: true, timestamps: true }).catch((e) => ({ error: e.message }));
  for (let i = 0; i < 50 && !fs.existsSync(path.join(box.data, 'logs.pid')); i++) await sleep(100);
  await sleep(300);
  tails.close(r.id);
  for (let i = 0; i < 100 && !f.events.some((e) => e.ev === 'tail.end'); i++) await sleep(100);
  end = f.events.find((e) => e.ev === 'tail.end');
  const pid = fs.existsSync(path.join(box.data, 'logs.pid')) ? fs.readFileSync(path.join(box.data, 'logs.pid'), 'utf8').trim() : '';
  await sleep(300);
  const alive = pid && spawnSync(SH, ['-c', `kill -0 ${pid} 2>/dev/null && echo ALIVE`], { encoding: 'utf8' }).stdout.includes('ALIVE');
  ok(end && end.data.error === null && pid && !alive, 'closing the viewer ends docker logs on the server', JSON.stringify({ end, pid, alive }));
  ok(/^sh -c 'exec sudo -k -S/.test(f.cmds[0] || '') || f.acts.some((a) => a.text === 'sudo docker logs -f shop-web-1'), 'root mode: through sudo, recorded', JSON.stringify(f.acts));
  fs.unlinkSync(path.join(box.data, 'hold'));
  r = await tails.open('h1', '', { container: 'x y' }).catch((e) => ({ error: e.message }));
  ok(/容器名称不对/.test(r.error || ''), 'a container name with a space refused');
  ok(!children.size, 'no script left running', `${children.size}`);
  for (const ch of children) { try { ch.kill(); } catch {} }
}

// ---------- a shell inside a container (terminal.js) ----------
async function terminal() {
  console.log('\nterminal inside a container');
  const { TermSession } = require('../src/core/terminal');
  const mk = (host = {}) => {
    const written = []; const acts = []; let execCmd = null; let st = null;
    const conn = {
      _shellKind: Promise.resolve('posix'), unref() {},
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      client: {
        _remoteVer: 'OpenSSH_9.6', config: { username: 'leo' },
        exec(cmd, opts, cb) {
          execCmd = { cmd, opts };
          st = new EventEmitter(); st.stderr = new EventEmitter();
          st.write = (b) => written.push(Buffer.from(b).toString()); st.setWindow = () => {}; st.end = () => {}; st.close = () => {};
          cb(null, st);
        },
        shell() { throw new Error('a plain shell was opened'); },
      },
    };
    const engine = {
      pool: { acquire: async () => conn }, host: () => ({ name: 'h1', username: 'leo', suAuto: true, password: 'login-pw', suPasswords: { leo: 'leo-pw' }, startup: ['echo hi'], tmux: true, ...host }),
      files: { _sudo: async () => ({ pw: 'pw1' }) }, activity: { add: (e) => acts.push(e) }, touchState() {}, emitEvent() {}, hasClients: () => false,
    };
    return { engine, written, acts, cmd: () => execCmd, st: () => st };
  };
  const scriptOf = (cmd) => Buffer.from(cmd.match(/ sh (\S+)$/)[1], 'base64').toString();

  let m = mk();
  let s = new TermSession(m.engine, { hostId: 'h1', cols: 80, rows: 24, container: { name: 'shop-web-1' } });
  await s.open({ interactive: true });
  let sc = scriptOf(m.cmd().cmd);
  ok(/exec "\$D" exec -it shop-web-1 sh -c 'if command -v bash/.test(sc) && !/sudo/.test(sc) && m.cmd().opts.pty && !s.tmux, 'docker exec -it with bash or sh, in a pty, never tmux', sc.split('\n').pop());
  await sleep(50);
  ok(!m.written.length && s.snapshot().container.name === 'shop-web-1', 'the host\'s login commands are not typed into a container');
  ok((await s.cwd()).how === 'container', 'no host folder for a container shell');
  // the host's saved passwords stay out of the container's own sudo / su
  s.write('sudo -i\r', 'utf8', { source: 'user' });
  m.st().emit('data', Buffer.from('sudo -i\r\n[sudo] password for leo: '));
  await sleep(150);
  ok(!m.written.slice(1).some((w) => /pw/.test(w)), 'sudo inside the container: no saved password typed', JSON.stringify(m.written));

  m = mk();
  s = new TermSession(m.engine, { hostId: 'h1', cols: 80, rows: 24, container: { name: 'shop-web-1', sudo: true } });
  await s.open({ interactive: true });
  sc = scriptOf(m.cmd().cmd);
  ok(/exec sudo -k -p '\[sudo\] password for %u: ' "\$D" exec -it shop-web-1/.test(sc), 'root mode: sudo with its own prompt', sc.split('\n').pop());
  m.st().emit('data', Buffer.from('[sudo] password for leo: '));
  await sleep(150);
  ok(m.written.join('') === 'pw1\r' && m.acts.some((a) => a.source === 'autofill'), 'root mode: the checked password typed at sudo\'s prompt, once', JSON.stringify(m.written));
  m.st().emit('data', Buffer.from('\r\nSorry, try again.\r\n[sudo] password for leo: '));
  await sleep(150);
  ok(m.written.length === 1, 'not typed a second time');

  m = mk();
  s = new TermSession(m.engine, { hostId: 'h1', cols: 80, rows: 24, container: { name: 'shop-web-1', sudo: true } });
  await s.open({ interactive: true });
  m.st().emit('data', Buffer.from('something else first\r\n[sudo] password for leo: '));
  await sleep(150);
  ok(!m.written.length, 'root mode: a prompt after other output is left to the user');

  let err = '';
  try { new TermSession(mk().engine, { hostId: 'h1', container: { name: 'a;b' } }); } catch (e) { err = e.message; }
  ok(/容器名称不对/.test(err), 'container names checked');
}

// ---------- GPU processes and their containers (monitor.js) ----------
async function monitor() {
  console.log('\nGPU processes and containers');
  const { Sampler, parsePosix } = require('../src/core/monitor');
  let lookups = 0;
  const engine = { emitEvent() {}, docker: { names: async () => { lookups++; return { [C]: 'lab_tool_1' }; } } };
  const s = new Sampler({ engine }, 'h1', 2);
  const block = (ctr) => ['@@S 100', '@@gpu', '0, GPU-aaa, NVIDIA Test, 37, 1024, 8192, 55, 120.5, 300.00', '@@gpuapp', `GPU-aaa,4242,512,alice,${ctr},python train.py`];
  s._sample(parsePosix(block(C.slice(0, 12)), null, 'linux'));
  ok(lookups === 1 && !s.last.gpus[0].procs[0].ctrName, 'a new container id: names looked up once');
  await sleep(20);
  s._sample(parsePosix(block(C.slice(0, 12)), null, 'linux'));
  ok(s.last.gpus[0].procs[0].ctrName === 'lab_tool_1' && lookups === 1, 'the name shows from the next sample on', JSON.stringify(s.last.gpus[0].procs[0]));
  s._sample(parsePosix(block('ffffffffffff'), null, 'linux'));
  ok(lookups === 1, 'another new id within 30 seconds: not looked up yet');
  s.namesAt = 0;
  s._sample(parsePosix(block('ffffffffffff'), null, 'linux'));
  await sleep(20);
  s._sample(parsePosix(block('ffffffffffff'), null, 'linux'));
  ok(lookups === 2 && s.ctrNames.ffffffffffff === '', 'an id docker does not know: remembered, not asked again', JSON.stringify(s.ctrNames));
  s._sample(parsePosix(['@@S 100', '@@gpu', '0, GPU-aaa, NVIDIA Test, 37, 1024, 8192, 55, 120.5, 300.00', '@@gpuapp', 'GPU-aaa,4242,512,alice,,python x.py'], null, 'linux'));
  ok(lookups === 2, 'no containers on the GPUs: nothing looked up');
}

// ---------- the containers tab (renderer) ----------
// The renderer's ES modules are not loaded by these tests: at least they must parse (an unbalanced
// bracket in containers.js once kept the whole monitor window from loading).
function rendererModules() {
  console.log('\ncontainers tab (renderer modules)');
  const dir = mkTmp('esm');
  const bad = [];
  for (const f of ['js/containers.js', 'js/pages/monitor.js', 'js/pages/logview.js', 'js/pages/terminal.js', 'js/app.js']) {
    const t = path.join(dir, `${f.replace(/\//g, '_')}.mjs`);
    fs.writeFileSync(t, fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', f), 'utf8'));
    const r = spawnSync(process.execPath, ['--check', t], { encoding: 'utf8' });
    if (r.status !== 0) bad.push(`${f}: ${(r.stderr || '').split('\n').find((l) => /Error/.test(l)) || r.status}`);
  }
  ok(!bad.length, 'the containers tab and the pages it touches parse as ES modules', bad.join('; '));
}

// ---------- the agents' container tools (mcp.js, through engine.js) ----------
async function mcpTools() {
  console.log('\nagents (MCP) and containers');
  const SH = findSh();
  if (!SH) { console.log('  (no sh on this computer: skipped)'); return; }
  const { McpServer } = require('../src/core/mcp');
  const { Engine } = require('../src/core/engine');
  const { Docker } = require('../src/core/docker');
  const box = setup(SH);
  const calls = () => { const p = path.join(box.data, 'calls'); const t = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''; try { fs.unlinkSync(p); } catch {} return t.trim().split('\n').filter(Boolean); };
  const f = fakeEngine(SH, box);
  const asked = [];
  let answer = { accept: true };
  const host = { id: 'h1', name: 'gpu-box', host: 'gpu.test', port: 22, username: 'leo' };
  const engine = Object.assign(f.engine, {
    config: { hosts: [host], tunnels: [], remotes: [{ id: 'r1', name: 'lab' }] },
    features: [], clients: new Set([{ role: 'gui' }]),
    ask: async (p) => { asked.push(p); return answer; },
    touchState() {}, snapshot: () => ({ tunnels: [], conns: [], terms: [] }),
    handle(method, params) { return Engine.prototype.handle.call(this, method, params, null); },
    // a remote machine whose core predates containers
    remotes: {
      handle: async (_m, p) => { if (p.method === 'cfg.get') return { hosts: [host], tunnels: [] }; throw new Error(`not expected: ${p.method}`); },
      link: () => ({ connect: async () => ({ info: { features: ['term.read', 'xfer'] } }) }),
      list: () => [],
    },
  });
  engine.docker = new Docker(engine);
  const mcp = new McpServer(engine, {});
  const base = { enabled: false, level: 'full', confirm: true, allowContainers: true, terminalHosts: { local: ['h1'], r1: ['h1'] } };
  const session = { id: 's1', client: 'test-agent', calls: 0 };
  const tool = async (name, args, sess = session) => {
    const r = await mcp._callTool({ name, arguments: args }, sess);
    let data = null;
    try { data = JSON.parse(r.content[0].text); } catch { data = r.content[0].text; }
    return { isError: !!r.isError, data, text: r.content[0].text };
  };

  mcp.configure({ ...base, allowContainers: false });
  let r = await tool('list_containers', { host: 'gpu-box' });
  ok(r.isError && /允许管理容器/.test(r.text) && !calls().length, 'switched off: refused before anything runs', r.text);
  mcp.configure({ ...base, terminalHosts: {} });
  r = await tool('list_containers', { host: 'gpu-box' });
  ok(r.isError && /不在允许智能体操作的主机/.test(r.text) && !calls().length, 'a host not picked for agents: refused', r.text);
  mcp.configure(base);
  r = await tool('get_status', {});
  ok(!r.isError && JSON.stringify(r.data.permissions.containers) === '["gpu-box"]', 'get_status: the hosts agents may manage containers on', r.text.slice(0, 300));

  r = await tool('list_containers', { host: 'gpu-box', stats: true });
  const web = r.data.containers && r.data.containers.find((x) => x.name === 'shop-web-1');
  const train = r.data.containers && r.data.containers.find((x) => x.name === 'trainer');
  ok(!r.isError && r.data.engine === 'docker 24.0.7' && web && web.compose === 'shop/web' && web.health === 'healthy' && web.restarts === 2 && web.cpu === '1.25%' && web.memory === '10.5 MB / 7.66 GB', 'list_containers: state, health, compose, resource use', r.text.slice(0, 500));
  ok(web && web.ports.join() === '8080->80/tcp,127.0.0.1:9000-9001->9000-9001/tcp,443/tcp' && train.exitCode === 137 && train.oomKilled === true && train.ports === undefined, 'list_containers: ports as docker writes them, exit code, OOM', JSON.stringify({ p: web && web.ports, train }));
  calls();
  r = await tool('container_logs', { host: 'gpu-box', container: 'shop-web-1', lines: 50, since: '10m' });
  ok(!r.isError && r.data.log === 'one\ntwo\nthree' && calls().includes('logs --tail 50 --since 10m shop-web-1'), 'container_logs', r.text);

  r = await tool('container_action', { host: 'gpu-box', container: 'shop-web-1', action: 'stop' });
  let c = calls();
  ok(!r.isError && asked.length === 1 && asked[0].title === '停止容器「shop-web-1」' && asked[0].danger && !asked[0].trustable && c.includes('stop shop-web-1'), 'container_action: the user is asked first, then it is done', JSON.stringify({ t: r.text, c, a: asked[0] }));
  const act = f.acts.find((a) => a.text === 'docker stop shop-web-1');
  ok(act && act.source === 'mcp' && act.client === 'test-agent', 'the operation log names the agent', JSON.stringify(f.acts));
  asked.length = 0;
  r = await tool('container_action', { host: 'gpu-box', container: 'shop-web-1', action: 'remove' });
  ok(r.isError && /force=true/.test(r.text) && !asked.length && !calls().some((x) => x.startsWith('rm')), 'removing a running container without force: refused, nobody asked', r.text);
  answer = { accept: false };
  r = await tool('container_action', { host: 'gpu-box', container: 'trainer', action: 'remove' });
  ok(r.isError && /拒绝/.test(r.text) && asked.length === 1 && !calls().some((x) => x.startsWith('rm')), 'the user says no: nothing removed', r.text);
  answer = { accept: true, trust: true };
  await tool('container_action', { host: 'gpu-box', container: 'bbbbbbbb', action: 'start' });
  r = await tool('container_action', { host: 'gpu-box', container: 'trainer', action: 'start' });
  c = calls();
  ok(!r.isError && asked.length === 3 && c.filter((x) => x === 'start trainer').length === 2, 'asked every time (no "trust for 10 minutes"); an id prefix finds the container', JSON.stringify({ n: asked.length, c }));
  asked.length = 0;
  for (const [args, re] of [[{ container: 'nope', action: 'stop' }, /没有容器「nope」/], [{ container: 'a;b', action: 'stop' }, /容器名称不对/], [{ container: 'trainer', action: 'prune' }, /只能是/]]) {
    r = await tool('container_action', { host: 'gpu-box', ...args });
    ok(r.isError && re.test(r.text) && !asked.length, `refused without asking: ${args.container} ${args.action}`, r.text);
  }
  calls();

  fs.writeFileSync(path.join(box.data, 'fail'), DENIED);
  r = await tool('list_containers', { host: 'gpu-box' });
  fs.unlinkSync(path.join(box.data, 'fail'));
  ok(r.isError && /sudo=true/.test(r.text) && !/root 模式/.test(r.text), 'no permission: the agent is told about sudo=true', r.text);
  calls();
  // root through sudo takes a saved password without asking, so the user agrees once per session and host
  answer = { accept: false };
  r = await tool('list_containers', { host: 'gpu-box', sudo: true });
  ok(r.isError && /拒绝/.test(r.text) && asked.length === 1 && /root/.test(asked[0].title) && !asked[0].trustable && !f.sudoSeen.length && !calls().length, 'sudo=true the first time: the user is asked; a no runs nothing', JSON.stringify({ t: r.text, a: asked[0] }));
  answer = { accept: true };
  r = await tool('list_containers', { host: 'gpu-box', sudo: true });
  ok(!r.isError && r.data.sudo === true && f.sudoSeen.length === 1 && asked.length === 2, 'sudo=true: once the user agrees, through sudo', r.text.slice(0, 200));
  r = await tool('container_logs', { host: 'gpu-box', container: 'trainer', sudo: true });
  ok(!r.isError && asked.length === 2 && f.sudoSeen.length === 2, 'sudo=true again in the same session: not asked again', JSON.stringify({ n: asked.length, t: r.text.slice(0, 100) }));
  r = await tool('list_containers', { host: 'gpu-box', sudo: true }, { id: 's2', client: 'other-agent', calls: 0 });
  ok(!r.isError && asked.length === 3 && asked[2].client === 'other-agent', 'another agent session: asked again', JSON.stringify(asked[2]));
  asked.length = 0;
  calls();

  mcp.configure({ ...base, level: 'read' });
  r = await tool('container_action', { host: 'gpu-box', container: 'trainer', action: 'stop' });
  const r2 = await tool('container_logs', { host: 'gpu-box', container: 'trainer' });
  ok(r.isError && /权限/.test(r.text) && !r2.isError, 'read-only agents: logs yes, actions no', r.text);
  mcp.configure(base);
  r = await tool('list_containers', { machine: 'lab', host: 'gpu-box' });
  ok(r.isError && /版本较旧/.test(r.text), 'a remote machine with an older core: said so', r.text);
}

async function main() {
  parsers();
  await scripts();
  await terminal();
  await monitor();
  rendererModules();
  await mcpTools();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
