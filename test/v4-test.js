'use strict';
// 0.4.0 features against a fake server on this computer: checksums, packed transfers, continuing
// a failed transfer, host-to-host copy, permissions, archives, folder sync, background jobs,
// following a log and system monitoring; plus the pure helpers (ignore rules, terminal recording,
// settings cleaning). The "server" is this computer, inside the fake sshd's temporary home.
//   h1: SFTP and commands on the same paths (POSIX only)
//   h2: commands only (sh, or PowerShell on Windows)
const { fork, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { Peer } = require('../src/shared/rpc');
const { startFakeSshd } = require('./fake-sshd');
const { mkTmp } = require('./tmp');

const WIN = process.platform === 'win32';

// Windows: PowerShell processes the fake sshd started (it runs in this process; each command goes
// through cmd.exe). A long-running script must go away once its viewer closes it.
function psLeft() {
  if (!WIN) return 0;
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$all = @(Get-CimInstance Win32_Process); $mid = @($all | Where-Object { $_.ParentProcessId -eq ${process.pid} } | ForEach-Object { $_.ProcessId }); @($all | Where-Object { $_.Name -eq 'powershell.exe' -and $mid -contains $_.ParentProcessId }).Count`], { encoding: 'utf8', windowsHide: true });
  return +out.trim() || 0;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; let failed = 0; let finished = false;
const ok = (c, name, extra) => { if (c) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + extra : ''}`); } };
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const sameFile = (a, b) => fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
// a local path as the commands-only backend names it (POSIX path, or /C:/... on Windows)
const shown = (p) => {
  const dir = path.dirname(p);
  const realDir = WIN ? fs.realpathSync.native(dir) : fs.realpathSync(dir);
  const full = path.join(realDir, path.basename(p));
  return WIN ? `/${full.replace(/\\/g, '/')}` : full;
};

function helpers() {
  console.log('helpers');
  const { compileRules, ignored, DEFAULT_IGNORE } = require('../src/core/sync');
  const r = compileRules(`${DEFAULT_IGNORE.join('\n')}\n*.log\n!keep.log\n/build/\ndata/*.bin`);
  ok(ignored(r, 'a/b.log', false) && !ignored(r, 'keep.log', false) && !ignored(r, 'x/keep.log', false), 'ignore rules: patterns and negation');
  ok(ignored(r, 'build', true) && !ignored(r, 'src/build', true) && !ignored(r, 'build', false), 'ignore rules: anchored folder only matches folders at the root');
  ok(ignored(r, 'data/x.bin', false) && !ignored(r, 'data/sub/x.bin', false) && ignored(r, 'node_modules', true) && ignored(r, 'p/__pycache__', true), 'ignore rules: paths with a slash, default rules');

  const { settle, ESC } = require('../src/main/termlog');
  ok(settle('progress 10%\rprogress 99%') === 'progress 99%' && settle('abc\rx') === 'xbc' && settle('ab\x08c') === 'ac', 'terminal recording: carriage returns and backspaces settle');
  ok('\x1b[1;31mred\x1b[0m \x1b]0;title\x07ok\x1b(B'.replace(ESC, '') === 'red ok', 'terminal recording: escape sequences are dropped');

  const { ConfigStore } = require('../src/shared/configstore');
  const store = new ConfigStore(mkTmp('v4cfg'));
  const h = store.upsertHost({ host: 'x.example', tmux: 1, tmuxName: 'work-1', termLog: 'yes', bookmarks: ['/srv', '/srv', '', '/data'], syncs: [{ local: '/a', remote: '/b', auto: 'pull', pullMin: 0 }, { local: '', remote: '/c' }, { local: '/l', remote: '/r', auto: 'weird' }] });
  const saved = store.data.hosts.find((x) => x.host === 'x.example') || h;
  ok(saved.tmux === true && saved.tmuxName === 'work-1' && saved.termLog === true, 'host settings: tmux and recording flags');
  ok(JSON.stringify(saved.bookmarks) === '["/srv","/data"]', 'host settings: bookmarks deduplicated', JSON.stringify(saved.bookmarks));
  ok(saved.syncs.length === 2 && saved.syncs[0].pullMin === 10 && saved.syncs[1].auto === 'off' && /^[A-Za-z0-9]{6,24}$/.test(saved.syncs[0].id), 'host settings: sync pairs cleaned', JSON.stringify(saved.syncs));
  let err = '';
  try { store.upsertHost({ host: 'y', tmuxName: 'bad name;rm' }); } catch (e) { err = e.message; }
  ok(/tmux/.test(err), 'host settings: unsafe tmux session names refused');
  const set = store.mergeSettings({ terminal: { rules: [{ text: 'loss', color: '#00ff00' }, { text: '' }, { text: 'a(b', regex: false, color: 'red' }] }, files: { verify: 1, editor: 'code' } });
  ok(set.terminal.rules.length === 2 && set.terminal.rules[1].color === '#e5675a' && set.files.verify === true && set.files.editor === 'code', 'settings: highlight rules and file options', JSON.stringify(set.terminal.rules));
  err = '';
  try { store.mergeSettings({ terminal: { rules: [{ text: 'a(b', regex: true }] } }); } catch (e) { err = e.message; }
  ok(/正则/.test(err), 'settings: invalid regular expressions refused');

  const { parsePosix } = require('../src/core/monitor');
  const block = (t, busy, idle, rx, tx) => [`@@S ${t}`, '@@stat', `cpu  ${busy} 0 0 ${idle} 0 0 0 0`, `cpu0 ${busy} 0 0 ${idle} 0 0 0 0`,
    '@@mem', 'MemTotal:       1000 kB', 'MemAvailable:    250 kB', 'SwapTotal:       100 kB', 'SwapFree:         40 kB',
    '@@load', '0.50 0.40 0.30 1/100 123', '@@up', '3600.5 100.0',
    '@@net', `  eth0: ${rx} 0 0 0 0 0 0 0 ${tx} 0 0 0 0 0 0 0`, `    lo: 999 0 0 0 0 0 0 0 999 0 0 0 0 0 0 0`,
    '@@df', 'Filesystem Type 1024-blocks Used Available Capacity Mounted on', '/dev/sda1 ext4 1000 600 400 60% /',
    '@@gpu', '0, GPU-aaa, NVIDIA Test, 37, 1024, 8192, 55, 120.5, 300.00', '@@gpuapp', 'GPU-aaa,4242,512,alice,,python train.py',
    '@@ps', ' 4242 alice 98.0 1.5 20480 python train.py', '@@psm', ' 4242 alice 98.0 1.5 20480 python train.py', '@@E'];
  const s1 = parsePosix(block(100, 100, 900, 1000, 500), null, 'linux');
  const s2 = parsePosix(block(102, 150, 950, 5000, 2500), s1, 'linux');
  ok(s1.cpu.total === null && Math.round(s2.cpu.total) === 50 && s2.cpu.cores.length === 1, 'monitor: CPU use from two samples', JSON.stringify(s2.cpu));
  ok(s2.mem.total === 1024000 && s2.mem.used === 768000 && s2.mem.swapUsed === 61440 && s2.load[0] === 0.5 && s2.uptime === 3601, 'monitor: memory, swap, load, uptime', JSON.stringify({ m: s2.mem, l: s2.load, u: s2.uptime }));
  ok(s2.net.rx === 2000 && s2.net.tx === 1000 && s2.net.ifs.length === 1, 'monitor: network rates without loopback', JSON.stringify(s2.net));
  ok(s2.disks && s2.disks[0].mount === '/' && s2.disks[0].size === 1024000, 'monitor: disks', JSON.stringify(s2.disks));
  const g = s2.gpus && s2.gpus[0];
  ok(g && g.util === 37 && g.memTotal === 8192 * 1048576 && g.procs.length === 1 && g.procs[0].pid === 4242 && g.procs[0].user === 'alice', 'monitor: GPUs and their processes', JSON.stringify(g));
  ok(s2.procs.cpu[0] && s2.procs.cpu[0].pid === 4242 && s2.procs.cpu[0].cmd === 'python train.py', 'monitor: process table', JSON.stringify(s2.procs.cpu[0]));
}

// Regression tests for the 0.4.0 review (review/fixes-2026-11-18.md) that need no server.
async function reviewFixes() {
  console.log('\n0.4.0 review fixes');
  // local editor: the path of the copy is one quoted argument for cmd.exe, whatever the name
  const { editorLaunch, copyName } = require('../src/main/edits');
  const bad = 'C:\\Users\\A B\\edit\\x&calc.exe&.txt';
  const l = editorLaunch('code', bad, 'win32', () => false);
  ok(l.shell && l.cmd === `code "${bad}"` && !l.args.length, 'editor on Windows: the file goes in quotes', JSON.stringify(l));
  const lx = editorLaunch('C:\\Tools\\ed.exe', bad, 'win32', () => true);
  ok(!lx.shell && lx.args[0] === bad, 'editor on Windows: an .exe gets the path as an argument, no shell', JSON.stringify(lx));
  ok(!/[&%!^]/.test(copyName('/srv/a&b %PATH% !x^y.txt')) && copyName('/srv/a&b.txt').endsWith('.txt'), 'editor: characters special to cmd.exe left out of the copy\'s name', copyName('/srv/a&b %PATH% !x^y.txt'));
  if (WIN) {
    // a .cmd editor in a folder with a space, given a path with & in it: the editor gets the whole
    // path, nothing else runs
    const dir = path.join(mkTmp('v4ed'), 'ed dir');
    fs.mkdirSync(dir);
    const ed = path.join(dir, 'ed.cmd');
    fs.writeFileSync(ed, '@echo off\r\n>"%~dp0got.txt" echo(%1\r\n');
    const file = path.join(dir, 'x&mkdir injected&y.txt');
    const { cmd, args, shell } = editorLaunch(ed, file);
    await new Promise((resolve) => { const p = require('child_process').spawn(cmd, args, { shell, cwd: dir, stdio: 'ignore' }); p.on('exit', resolve); p.on('error', resolve); });
    const got = fs.existsSync(path.join(dir, 'got.txt')) ? fs.readFileSync(path.join(dir, 'got.txt'), 'utf8').trim() : '';
    ok(got === `"${file}"` && !fs.existsSync(path.join(dir, 'injected')), 'editor on Windows: a .cmd editor gets the whole path and nothing else runs', JSON.stringify({ got, injected: fs.existsSync(path.join(dir, 'injected')) }));
  }

  // root mode with cached sudo credentials: a server where sudo already has a ticket for this
  // connection. sudo reads the password line only when it asks for the password (always with -k);
  // what it leaves on stdin is what the command gets.
  {
    const { shellFs } = require('../src/core/shellfs');
    const { Files } = require('../src/core/sftp');
    const { Duplex, PassThrough, Readable } = require('stream');
    const PW = 'pw-for-test';
    const sudoSim = (cmd, stdin) => {
      // the script after sudo; the commands without sudo pass stdin on unchanged
      if (!/sudo /.test(cmd)) return { rest: stdin, asked: false, pwOk: true };
      const asks = /sudo -k /.test(cmd); // a ticket is cached: only -k makes sudo ask
      if (!asks) return { rest: stdin, asked: false, pwOk: true };
      const i = stdin.indexOf(10);
      const line = i < 0 ? stdin.toString() : stdin.slice(0, i).toString();
      return { rest: i < 0 ? Buffer.alloc(0) : stdin.slice(i + 1), asked: true, pwOk: line === PW };
    };
    const written = [];
    const c = {
      _shellKind: Promise.resolve('posix'),
      client: {
        exec(cmd, cb) {
          const parts = [];
          const st = new Duplex({ emitClose: false, read() {}, write(d, _e, next) { parts.push(d); next(); }, final(next) { next(); setImmediate(done); } });
          st.stderr = new PassThrough();
          st.close = () => {};
          function done() {
            const { rest, pwOk } = sudoSim(cmd, Buffer.concat(parts));
            written.push(rest);
            st.once('end', () => st.emit('close', pwOk ? 0 : 1));
            st.push(`SIZE ${rest.length}\n`);
            st.push(null);
          }
          setImmediate(() => cb(null, st));
        },
      },
      async exec(cmd, { input } = {}) {
        if (/sudo -k -n true|sudo -n true/.test(cmd)) {
          return /sudo -k /.test(cmd) ? { code: 0, stdout: 'sudo: a password is required\nRC 1\n', stderr: '' } : { code: 0, stdout: 'RC 0\n', stderr: '' };
        }
        const { pwOk } = sudoSim(cmd, input || Buffer.alloc(0));
        return { code: 0, stdout: `RC ${pwOk ? 0 : 1}\n`, stderr: '' };
      },
    };
    const sfs = await shellFs(c, { sudo: { pw: PW } });
    const tmp = mkTmp('v4sudo');
    const src = path.join(tmp, 'conf.txt');
    fs.writeFileSync(src, 'port=22\n');
    const e1 = await sfs.put(src, '/etc/x.conf').then(() => '', (e) => e.message);
    ok(!e1 && String(written[0]) === 'port=22\n', 'root mode upload: the sudo password does not end up in the file', JSON.stringify({ e1, data: String(written[0]) }));
    written.length = 0;
    const e2 = await sfs.copyIn(Readable.from([Buffer.from('a'), Buffer.from('b')]), '/etc/y.conf').then(() => '', (e) => e.message);
    ok(!e2 && String(written[0]) === 'ab', 'root mode copy into a file: the sudo password does not end up in it', JSON.stringify({ e2, data: String(written[0]) }));
    // the probe and the password check ignore the ticket too: the saved password is what is used
    const engine = (password) => ({ host: () => ({ username: 'u', password }), ask: async () => null, emitEvent() {} });
    const files = Object.create(Files.prototype);
    files.engine = engine(PW);
    const s1 = await files._sudo({ exec: c.exec }, 'h').catch((e) => ({ err: e.message }));
    ok(s1.pw === PW, 'root mode: cached sudo credentials do not count as "no password needed"', JSON.stringify(s1));
    files.engine = engine('wrong');
    const s2 = await files._sudo({ exec: c.exec }, 'h').catch((e) => ({ err: e.message }));
    ok(s2.err === '已取消', 'root mode: a wrong saved password is not taken while sudo has cached credentials', JSON.stringify(s2));
  }

  // folder sync with paths from the server's listing that leave the folder (a file name with a
  // newline can forge a line of find's output; an SFTP server sends any name it likes)
  {
    const { Sync } = require('../src/core/sync');
    const listing = [
      { rel: 'ok.txt', type: 'f', size: 1, mtime: 1 },
      { rel: '../evil.txt', type: 'f', size: 1, mtime: 1 },
      { rel: 'sub/../../evil2.txt', type: 'f', size: 1, mtime: 1 },
      { rel: 'sub//x.txt', type: 'f', size: 1, mtime: 1 },
      { rel: '..', type: 'd', size: 0, mtime: 1 },
      { rel: 'win\\..\\..\\evil3.txt', type: 'f', size: 1, mtime: 1 },
      { rel: 'ads:stream.txt', type: 'f', size: 1, mtime: 1 },
    ];
    const b = { walk: async () => listing.map((x) => ({ ...x })), stat: async () => ({}) };
    const sync = new Sync({ files: { _with: (_h, fn) => fn(b, null) }, host: () => null });
    const local = mkTmp('v4sync');
    const pull = await sync.plan({ hostId: 'h', local, remote: '/srv/app', direction: 'pull', ignore: '' });
    const pulled = pull.items.map((x) => x.rel).concat(pull.dirs).sort();
    // on POSIX \ and : are ordinary characters in a name
    const wantPull = WIN ? ['ok.txt'] : ['ads:stream.txt', 'ok.txt', 'win\\..\\..\\evil3.txt'];
    ok(JSON.stringify(pulled) === JSON.stringify(wantPull), 'sync pull: server paths that leave the folder are skipped', JSON.stringify(pulled));
    const push = await sync.plan({ hostId: 'h', local, remote: '/srv/app', direction: 'push', ignore: '', del: true });
    const gone = push.deletes.map((x) => x.rel).sort();
    ok(JSON.stringify(gone) === JSON.stringify(['ads:stream.txt', 'ok.txt', 'win\\..\\..\\evil3.txt']), 'sync push with deletion: nothing outside the server folder deleted', JSON.stringify(gone));
  }

  // packed transfers where Windows' own tar.exe fails (names outside the system's code page): the
  // files go one by one instead (here with backends that only move single files)
  {
    const { Files } = require('../src/core/sftp');
    const tarErr = () => Object.assign(new Error('打包：Windows 自带的 tar 无法处理部分文件名'), { packFallback: true });
    const files = new Files({ host: () => ({ name: 'dst' }), touchState() {}, emitEvent() {}, activity: null });
    files._packDown = files._packUp = files._packCopy = async () => { throw tarErr(); };
    const got = {};
    const b = {
      stat: async () => ({ type: 'f', size: 5 }),
      get: async (_r, local) => { fs.writeFileSync(local, 'hello'); },
      copyOut: async (_r, out) => { out.end(Buffer.from('hello')); return { code: 0 }; },
      mkdirp: async () => {},
      size: async () => -1,
      put: async (local, remote) => { got[remote] = fs.readFileSync(local, 'utf8'); },
      copyIn: async (input, remote) => { const parts = []; for await (const d of input) parts.push(d); got[remote] = Buffer.concat(parts).toString(); return 5; },
    };
    files._with = async (_h, fn) => fn(b, {});
    const dir = mkTmp('v4fallback');
    const jd = await files.wait(files.download('h', ['/srv/中文.txt'], dir, { pack: true }).id);
    ok(jd.status === 'done' && !jd.pack && fs.readFileSync(path.join(dir, '中文.txt'), 'utf8') === 'hello', 'packed download: when tar fails on a Windows host, file by file', JSON.stringify({ s: jd.status, e: jd.error }));
    const ju = await files.wait(files.upload('h', [path.join(dir, '中文.txt')], '/srv/up', { pack: true }).id);
    ok(ju.status === 'done' && !ju.pack && got['/srv/up/中文.txt'] === 'hello', 'packed upload: when tar fails on a Windows host, file by file', JSON.stringify({ s: ju.status, e: ju.error }));
    const jc = await files.wait(files.copy('h', ['/srv/中文.txt'], 'h2', '/backup', { pack: true }).id);
    ok(jc.status === 'done' && !jc.pack && got['/backup/中文.txt'] === 'hello', 'packed copy: when tar fails on a Windows host, file by file', JSON.stringify({ s: jc.status, e: jc.error }));
    files._packDown = async () => { throw new Error('打包：无法进入 /srv'); };
    const jx = await files.wait(files.download('h', ['/srv/x'], dir, { pack: true }).id);
    ok(jx.status === 'error' && /无法进入/.test(jx.error), 'packed download: other failures are reported as they are', JSON.stringify({ s: jx.status, e: jx.error }));
    // the file page offers "继续" for x.resumable; a packed transfer cannot be continued
    let rerr = '';
    try { files.resume(jx.id); } catch (e) { rerr = e.message; }
    ok(!jx.resumable && rerr, 'packed download that failed: not offered for continuing', JSON.stringify({ resumable: jx.resumable, rerr }));
    // root mode on the file page: a copy to another host reads the source as root
    const opened = [];
    files._with = async (h, fn, opts = {}) => { opened.push([h, !!opts.sudo]); return fn(b, {}); };
    const jr = await files.wait(files.copy('src', ['/root/secret.conf'], 'dst', '/backup', { sudo: true }).id);
    ok(jr.status === 'done' && JSON.stringify(opened) === JSON.stringify([['src', true], ['dst', false]]), 'copy to another host in root mode: the source read as root', JSON.stringify({ s: jr.status, e: jr.error, opened }));
  }
}

let coreProc = null;
async function main() {
  helpers();
  await reviewFixes();
  const tmp = mkTmp('v4');
  const s1 = WIN ? null : await startFakeSshd({ execReal: true, realPaths: true });
  const s2 = await startFakeSshd({ execReal: true, sftp: 'exit1' });
  const homes = { h2: path.join(s2.sftpRoot, s2.home) };
  if (s1) homes.h1 = path.join(s1.sftpRoot, s1.home);

  const token = crypto.randomBytes(16).toString('hex');
  const sock = WIN ? `\\\\.\\pipe\\sshdeck-v4test-${token.slice(0, 8)}` : path.join(tmp, 'core.sock');
  coreProc = fork(path.join(__dirname, '..', 'src', 'core', 'index.js'), [], {
    env: { ...process.env, SSHDECK_SOCK: sock, SSHDECK_TOKEN: token, SSHDECK_BUILD: 'v4test', SSHDECK_VERSION: '9.9.9', SSHDECK_LOGDIR: tmp, SSHDECK_RETRY_S: '0.2,0.2' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await new Promise((r) => coreProc.once('message', r));
  const peer = new Peer(net.connect(sock));
  const events = [];
  peer.on('event', (e, d) => events.push([e, d]));
  await peer.call('hello', { token });
  const host = (id, s) => ({ id, name: id, host: '127.0.0.1', port: s.port, username: 'tester', auth: 'password', password: 'secret' });
  const hosts = [host('h2', s2)];
  const knownHosts = { [`127.0.0.1:${s2.port}`]: s2.hostKey };
  if (s1) { hosts.unshift(host('h1', s1)); knownHosts[`127.0.0.1:${s1.port}`] = s1.hostKey; }
  await peer.call('config.set', { config: { hosts, tunnels: [], knownHosts, remotes: [] } });
  const waitJob = async (id, ms = 90000) => {
    const t0 = Date.now();
    for (;;) {
      const j = (await peer.call('state.get', {})).jobs.find((x) => x.id === id);
      if (!j || j.status !== 'running' || Date.now() - t0 > ms) return j;
      await sleep(150);
    }
  };
  const until = async (fn, ms = 20000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t0 > ms) return v; await sleep(200); } };

  for (const hid of Object.keys(homes)) {
    const home = homes[hid];
    const R = (...p) => (hid === 'h1' ? path.posix.join(home, ...p) : shown(path.join(home, ...p)).replace(/\/$/, '')); // remote path
    const call = (m, prm) => peer.call(m, { hostId: hid, ...prm });
    console.log(`\n${hid === 'h1' ? 'SFTP + commands' : `commands only (${WIN ? 'PowerShell' : 'sh'})`}`);

    // ---- checksums, previews ----
    fs.writeFileSync(path.join(home, 'blob.bin'), crypto.randomBytes(700 * 1024));
    const hsum = await call('sftp.hash', { path: R('blob.bin') });
    ok(hsum === sha(path.join(home, 'blob.bin')), 'SHA-256 computed on the server', hsum);
    const b64 = await call('sftp.readBytes', { path: R('blob.bin'), max: 1024 * 1024 });
    ok(Buffer.from(b64, 'base64').equals(fs.readFileSync(path.join(home, 'blob.bin'))), 'file read for preview');
    let err = '';
    await call('sftp.readBytes', { path: R('blob.bin'), max: 1000 }).catch((e) => { err = e.message; });
    ok(/过大|太大|超过/.test(err), 'preview refuses files over its limit', err);

    // ---- verified transfers ----
    const dl = mkTmp(`v4dl${hid}`);
    let j = await waitJob((await call('sftp.download', { paths: [R('blob.bin')], localDir: dl, verify: true })).id);
    ok(j && j.status === 'done' && sameFile(path.join(dl, 'blob.bin'), path.join(home, 'blob.bin')), 'download with SHA-256 check', JSON.stringify(j && { s: j.status, e: j.error }));
    fs.mkdirSync(path.join(home, 'up'), { recursive: true });
    fs.writeFileSync(path.join(dl, 'local.txt'), 'uploaded and checked\n'.repeat(5000));
    j = await waitJob((await call('sftp.upload', { paths: [path.join(dl, 'local.txt')], remoteDir: R('up'), verify: true })).id);
    ok(j && j.status === 'done' && sameFile(path.join(dl, 'local.txt'), path.join(home, 'up', 'local.txt')), 'upload with SHA-256 check', JSON.stringify(j && { s: j.status, e: j.error }));

    // ---- packed transfers (tar.gz on the server) ----
    const tree = path.join(home, 'tree');
    fs.mkdirSync(path.join(tree, 'a', 'b'), { recursive: true });
    for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(tree, 'a', `f${i}.txt`), `file ${i}\n`.repeat(i + 1));
    fs.writeFileSync(path.join(tree, 'a', 'b', '中文 名.txt'), '内容\n');
    const pd = mkTmp(`v4pack${hid}`);
    // on Windows these go file by file (tar.exe cannot pack the Chinese name), a PowerShell per file
    // on this commands-only host: slow
    j = await waitJob((await call('sftp.download', { paths: [R('tree')], localDir: pd, pack: true })).id, 300000);
    ok(j && j.status === 'done' && sameFile(path.join(pd, 'tree', 'a', 'f39.txt'), path.join(tree, 'a', 'f39.txt')) && sameFile(path.join(pd, 'tree', 'a', 'b', '中文 名.txt'), path.join(tree, 'a', 'b', '中文 名.txt')), 'packed folder download', JSON.stringify(j && { s: j.status, e: j.error }));
    fs.mkdirSync(path.join(home, 'packup'), { recursive: true });
    j = await waitJob((await call('sftp.upload', { paths: [path.join(pd, 'tree')], remoteDir: R('packup'), pack: true })).id, 300000);
    ok(j && j.status === 'done' && sameFile(path.join(home, 'packup', 'tree', 'a', 'f7.txt'), path.join(tree, 'a', 'f7.txt')) && sameFile(path.join(home, 'packup', 'tree', 'a', 'b', '中文 名.txt'), path.join(tree, 'a', 'b', '中文 名.txt')), 'packed folder upload', JSON.stringify(j && { s: j.status, e: j.error }));
    const leftovers = fs.readdirSync(path.join(home, 'packup')).filter((n) => n !== 'tree');
    ok(!leftovers.length, 'no temporary archive left on the server', leftovers.join(','));
    // names tar would take for an option or for an archive to include
    fs.mkdirSync(path.join(home, 'odd'), { recursive: true });
    fs.writeFileSync(path.join(home, 'odd', '-dash.txt'), 'dash\n');
    fs.writeFileSync(path.join(home, 'odd', '@at.txt'), 'at\n');
    const pn = mkTmp(`v4packn${hid}`);
    j = await waitJob((await call('sftp.download', { paths: [R('odd', '-dash.txt'), R('odd', '@at.txt')], localDir: pn, pack: true })).id);
    ok(j && j.status === 'done' && j.pack && sameFile(path.join(pn, '-dash.txt'), path.join(home, 'odd', '-dash.txt')) && sameFile(path.join(pn, '@at.txt'), path.join(home, 'odd', '@at.txt')), 'packed download of names starting with - or @', JSON.stringify(j && { s: j.status, e: j.error, pack: j.pack }));

    // ---- archives ----
    if (!WIN) {
      execFileSync('tar', ['-czf', path.join(home, 'arch.tar.gz'), '-C', tree, 'a']);
      fs.mkdirSync(path.join(home, 'unpacked'), { recursive: true });
      await call('sftp.extract', { path: R('arch.tar.gz'), dest: R('unpacked') });
      ok(sameFile(path.join(home, 'unpacked', 'a', 'f3.txt'), path.join(tree, 'a', 'f3.txt')), 'tar.gz extracted on the server');
    } else {
      execFileSync('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path '${path.join(tree, 'a')}' -DestinationPath '${path.join(home, 'arch.zip')}'`]);
      fs.mkdirSync(path.join(home, 'unpacked'), { recursive: true });
      await call('sftp.extract', { path: R('arch.zip'), dest: R('unpacked') });
      ok(sameFile(path.join(home, 'unpacked', 'a', 'f3.txt'), path.join(tree, 'a', 'f3.txt')), 'zip extracted on the server');
    }

    // ---- permissions ----
    if (!WIN) {
      await call('sftp.chmod', { path: R('blob.bin'), mode: 0o640 });
      ok((fs.statSync(path.join(home, 'blob.bin')).mode & 0o777) === 0o640, 'chmod of a file');
      await call('sftp.chmod', { path: R('tree'), mode: 0o750, recursive: true });
      ok((fs.statSync(path.join(tree, 'a', 'f1.txt')).mode & 0o777) === 0o750 && (fs.statSync(path.join(tree, 'a', 'b')).mode & 0o777) === 0o750, 'chmod of a folder and its content');
      await call('sftp.chmod', { path: R('tree'), mode: 0o755, recursive: true });
    }

    // ---- disk usage ----
    const u = await call('sftp.usage', { path: R('tree') });
    ok(u.items.length === 1 && u.items[0].name === 'a' && u.items[0].dir && u.items[0].bytes > 0, 'disk usage of a folder', JSON.stringify(u.items));

    // ---- folder sync ----
    const loc = mkTmp(`v4sync${hid}`);
    fs.mkdirSync(path.join(loc, 'src', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(loc, 'node_modules', 'x'), { recursive: true });
    fs.mkdirSync(path.join(loc, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(loc, 'src', 'main.py'), 'print(1)\n');
    fs.writeFileSync(path.join(loc, 'src', 'deep', 'w.bin'), crypto.randomBytes(200 * 1024));
    fs.writeFileSync(path.join(loc, 'node_modules', 'x', 'i.js'), 'x');
    fs.writeFileSync(path.join(loc, 'logs', 'run.log'), 'log');
    fs.writeFileSync(path.join(loc, '.gitignore'), 'logs/\n');
    const rdir = R('synced');
    let plan = await peer.call('sync.plan', { hostId: hid, local: loc, remote: rdir, direction: 'push' });
    const rels = plan.items.map((x) => x.rel).sort();
    ok(JSON.stringify(rels) === '[".gitignore","src/deep/w.bin","src/main.py"]' && plan.items.every((x) => x.reason === 'new'), 'sync preview: new files, .gitignore and default rules applied', JSON.stringify(rels));
    j = await waitJob((await peer.call('sync.run', { planId: plan.id })).id);
    ok(j && j.status === 'done' && sameFile(path.join(home, 'synced', 'src', 'deep', 'w.bin'), path.join(loc, 'src', 'deep', 'w.bin')) && !fs.existsSync(path.join(home, 'synced', 'logs')), 'sync pushes the files', JSON.stringify(j && { s: j.status, e: j.error }));
    const mt = Math.floor(fs.statSync(path.join(loc, 'src', 'main.py')).mtimeMs / 1000);
    ok(Math.abs(Math.floor(fs.statSync(path.join(home, 'synced', 'src', 'main.py')).mtimeMs / 1000) - mt) <= 1, 'the server copy keeps the modification time');
    plan = await peer.call('sync.plan', { hostId: hid, local: loc, remote: rdir, direction: 'push' });
    ok(plan.count === 0 && !plan.deletes.length, 'nothing to do right after a sync', JSON.stringify(plan.items));
    fs.writeFileSync(path.join(loc, 'src', 'main.py'), 'print(2)\n');
    fs.utimesSync(path.join(loc, 'src', 'main.py'), mt + 30, mt + 30); // saved a little later
    fs.writeFileSync(path.join(home, 'synced', 'extra.txt'), 'only on the server');
    plan = await peer.call('sync.plan', { hostId: hid, local: loc, remote: rdir, direction: 'push' });
    ok(plan.count === 1 && plan.items[0].rel === 'src/main.py' && !plan.deletes.length, 'a changed file is found; nothing is deleted by default', JSON.stringify(plan.items));
    fs.utimesSync(path.join(loc, 'src', 'main.py'), mt, mt);
    plan = await peer.call('sync.plan', { hostId: hid, local: loc, remote: rdir, direction: 'push', force: ['src/main.py'] });
    ok(plan.count === 1 && plan.items[0].rel === 'src/main.py', 'a file the watcher saw change is sent even with the same size and time', JSON.stringify(plan.items));
    plan = await peer.call('sync.plan', { hostId: hid, local: loc, remote: rdir, direction: 'push', del: true });
    ok(plan.deletes.length === 1 && plan.deletes[0].rel === 'extra.txt', 'deleting is offered only when asked for', JSON.stringify(plan.deletes));
    // same size and time, different content: only a checksum comparison sees it
    const p1 = path.join(home, 'synced', 'src', 'deep', 'w.bin');
    const st = fs.statSync(p1);
    const buf = fs.readFileSync(p1); buf[10] ^= 0xff; fs.writeFileSync(p1, buf); fs.utimesSync(p1, st.atime, st.mtime);
    plan = await peer.call('sync.plan', { hostId: hid, local: loc, remote: rdir, direction: 'push', hash: true });
    ok(plan.items.some((x) => x.rel === 'src/deep/w.bin' && x.reason === 'changed'), 'checksum comparison finds same-size changes', JSON.stringify(plan.items));
    const back = mkTmp(`v4pull${hid}`);
    plan = await peer.call('sync.plan', { hostId: hid, local: back, remote: rdir, direction: 'pull' });
    j = await waitJob((await peer.call('sync.run', { planId: plan.id })).id);
    ok(j && j.status === 'done' && fs.existsSync(path.join(back, 'extra.txt')) && fs.existsSync(path.join(back, 'src', 'deep', 'w.bin')), 'sync pulls into this computer', JSON.stringify(j && { s: j.status, e: j.error }));

    // ---- background jobs ----
    const marker = path.join(home, `job-${hid}.txt`);
    const quick = WIN ? 'echo job-output & echo done> job-' + hid + '.txt' : `echo job-output; echo done > job-${hid}.txt`;
    const started = await call('jobs.start', { cmd: quick, name: 'quick' });
    ok(started.id && started.pid > 0, 'a background job starts', JSON.stringify(started));
    const fin = await until(async () => (await call('jobs.list', {})).find((x) => x.id === started.id && !x.running && x.exit !== undefined && x.ended));
    ok(fin && fin.exit === 0 && fs.existsSync(marker), 'the job finishes with exit code 0', JSON.stringify(fin));
    const lg = await call('jobs.log', { id: started.id });
    ok(/job-output/.test(lg.text), 'its output is kept in the job log', JSON.stringify(lg));
    const long = await call('jobs.start', { cmd: WIN ? 'ping -n 120 127.0.0.1 > nul' : 'sleep 120', name: 'long' });
    const running = await until(async () => (await call('jobs.list', {})).find((x) => x.id === long.id && x.running));
    ok(!!running, 'a long job is listed as running');
    err = '';
    await call('jobs.remove', { id: long.id }).catch((e) => { err = e.message; });
    ok(!!err, 'a running job cannot be deleted', err);
    await call('jobs.stop', { id: long.id });
    const stopped = await until(async () => (await call('jobs.list', {})).find((x) => x.id === long.id && !x.running));
    ok(!!stopped, 'a job can be stopped', JSON.stringify(stopped));
    await call('jobs.remove', { id: started.id });
    ok(!(await call('jobs.list', {})).some((x) => x.id === started.id), 'a finished job can be deleted');

    // ---- following a file ----
    const lf = path.join(home, 'app.log');
    fs.writeFileSync(lf, 'line 1\nline 2\n');
    const tl = await call('tail.open', { path: R('app.log'), lines: 10 });
    const got = () => events.filter(([e, d]) => e === 'tail.data' && d.id === tl.id).map(([, d]) => Buffer.from(d.data, 'base64').toString('utf8')).join('');
    ok(await until(() => /line 2/.test(got()), 15000), 'log viewer: existing lines arrive', JSON.stringify(got()));
    await sleep(WIN ? 1500 : 500);
    fs.appendFileSync(lf, 'line 3 ERROR something\n');
    ok(await until(() => /line 3 ERROR/.test(got()), 15000), 'log viewer: new lines arrive as the file grows', JSON.stringify(got()));
    const psBusy = psLeft();
    await call('tail.close', { id: tl.id });
    ok(await until(() => events.some(([e, d]) => e === 'tail.end' && d.id === tl.id && !d.error), 8000), 'log viewer: closing ends it without an error');
    if (WIN) ok(await until(() => psLeft() < psBusy, 10000), 'log viewer: the script on the server stops when the viewer closes', `${psBusy} -> ${psLeft()}`);
    err = '';
    await call('tail.open', { path: R('missing.log') }).then((r) => until(() => { const e = events.find(([n, d]) => n === 'tail.end' && d.id === r.id); if (e) err = e[1].error; return e; }, 8000)).catch((e) => { err = e.message; });
    ok(/不存在/.test(err || ''), 'log viewer: a missing file is reported', err);

    // ---- system monitor ----
    const w = await call('mon.watch', { interval: 1 });
    const sample = await until(() => {
      const e = events.filter(([n, d]) => n === 'mon.sample' && d.hostId === hid && d.s && d.s.cpu && d.s.cpu.total != null).pop();
      return e && e[1].s;
    }, 30000);
    ok(sample && sample.mem && sample.mem.total > 0 && sample.disks && sample.disks.length > 0 && sample.procs && sample.procs.cpu.length > 0, `monitor samples this computer (${process.platform})`, JSON.stringify(sample && { cpu: sample.cpu.total, mem: sample.mem, d: (sample.disks || []).length }));
    const psMon = psLeft();
    await call('mon.unwatch', { id: w.id });
    if (WIN) ok(await until(() => psLeft() < psMon, 10000), 'monitor: the sampler on the server stops when nobody watches', `${psMon} -> ${psLeft()}`);
    const info = await call('mon.info', {});
    ok(info && info.hostname && info.os && info.cores > 0 && info.mem > 0, 'system details', JSON.stringify(info));
  }

  // ---- host to host ----
  const pairs = homes.h1 ? [['h1', 'h2'], ['h2', 'h1']] : [];
  for (const [a, b] of pairs) {
    const Ra = (p) => (a === 'h1' ? path.posix.join(homes.h1, p) : shown(path.join(homes.h2, p)));
    const Rb = (p) => (b === 'h1' ? path.posix.join(homes.h1, p) : shown(path.join(homes.h2, p)));
    console.log(`\ncopy ${a} → ${b}`);
    fs.mkdirSync(path.join(homes[b], `from-${a}`), { recursive: true });
    let j = await waitJob((await peer.call('sftp.copy', { hostId: a, paths: [Ra('blob.bin'), Ra('tree')], toHostId: b, toDir: Rb(`from-${a}`), verify: true })).id);
    ok(j && j.status === 'done' && sameFile(path.join(homes[b], `from-${a}`, 'blob.bin'), path.join(homes[a], 'blob.bin')) && sameFile(path.join(homes[b], `from-${a}`, 'tree', 'a', 'b', '中文 名.txt'), path.join(homes[a], 'tree', 'a', 'b', '中文 名.txt')), 'files and folders copied between hosts, checked', JSON.stringify(j && { s: j.status, e: j.error }));
    fs.mkdirSync(path.join(homes[b], `packed-${a}`), { recursive: true });
    j = await waitJob((await peer.call('sftp.copy', { hostId: a, paths: [Ra('tree')], toHostId: b, toDir: Rb(`packed-${a}`), pack: true })).id);
    ok(j && j.status === 'done' && sameFile(path.join(homes[b], `packed-${a}`, 'tree', 'a', 'f20.txt'), path.join(homes[a], 'tree', 'a', 'f20.txt')), 'packed copy between hosts', JSON.stringify(j && { s: j.status, e: j.error }));
  }

  // ---- continuing a failed transfer ----
  if (homes.h1) {
    console.log('\ncontinuing a failed transfer');
    const big = path.join(homes.h1, 'huge.bin');
    fs.writeFileSync(big, crypto.randomBytes(24 * 1024 * 1024));
    const dl = mkTmp('v4resume');
    s1.slowReads(40);
    const { id } = await peer.call('sftp.download', { hostId: 'h1', paths: [big], localDir: dl });
    await until(async () => { const x = (await peer.call('state.get', {})).jobs.find((y) => y.id === id); return x && x.done > 1024 * 1024; }, 30000);
    s1.slowReads(0);
    // the server goes away mid-transfer and stays away through the (shortened) retries
    s1.refuse(true);
    s1.dropAll();
    const j = await waitJob(id, 60000);
    const part = fs.existsSync(path.join(dl, 'huge.bin')) ? fs.statSync(path.join(dl, 'huge.bin')).size : 0;
    ok(j && j.status === 'error' && j.resumable, 'the interrupted transfer fails and can be continued', JSON.stringify(j && { s: j.status, e: j.error, r: j.resumable, part }));
    s1.refuse(false);
    if (j && j.resumable) {
      const r = await peer.call('sftp.resume', { id });
      const j2 = await waitJob(r.id, 120000);
      ok(j2 && j2.status === 'done' && sameFile(path.join(dl, 'huge.bin'), big), 'it continues where it stopped and completes', JSON.stringify(j2 && { s: j2.status, e: j2.error, part }));
      const rec = events.filter(([e, d]) => e === 'transfer.done' && d.id === r.id);
      ok(rec.length === 1 && rec[0][1].status === 'done', 'the continued transfer reports once');
    }
  }

  peer.close && peer.close();
  coreProc.kill();
  if (s1) s1.close();
  s2.close();
  finished = true;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

process.on('exit', (code) => { if (!finished && code === 0) { console.log('v4-test: stopped before the end'); process.exitCode = 1; } });
main().catch((e) => { console.error(e); if (coreProc) coreProc.kill(); process.exit(1); });
