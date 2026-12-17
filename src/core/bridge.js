'use strict';
// Runs on a remote machine, started over SSH by the local SSH Deck core:
//   node bridge.js bridge   make sure the persistent core runs, then join stdin/stdout to its socket
//   node bridge.js start    make sure it runs (used by the optional autostart entry)
//   node bridge.js stop     ask it to shut down
//   node bridge.js status   print a JSON status line
//   node bridge.js serve    be the persistent core (what `start` launches in the background)
// Layout: <root>/app/{core,shared,node_modules,package.json}, <root>/data/{config.json,...},
// <root>/runtime/node[.exe] when SSH Deck installed Node.js; root is ~/.ssh-deck.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { Peer } = require('../shared/rpc');
const {
  corePaths, newSocketPath, savedSocketPath, savedLegacySocket, requireLegacyCoreStopped,
  connectCoreSocket, verifyCoreSocket, readCoreInfo, writeCoreInfo,
} = require('../shared/paths');

const WIN = process.platform === 'win32';
const APP = path.resolve(__dirname, '..');
const ROOT = path.resolve(APP, '..');
const DATA = path.join(ROOT, 'data');
const PATHS = corePaths(DATA, { remote: true });
const PKG = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function configuration(saved = readCoreInfo(PATHS.info)) {
  const sock = savedSocketPath(PATHS, saved);
  return sock && saved.proof === true ? { ...saved, sock } : null;
}

async function startupConfiguration() {
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
  const saved = readCoreInfo(PATHS.info);
  const current = configuration(saved);
  if (current) return current;
  try { await requireLegacyCoreStopped(savedLegacySocket(PATHS, saved)); }
  catch (err) {
    // Another invocation can publish and start a verified core at the same POSIX address.
    const migrated = configuration();
    if (!migrated) throw err;
    return migrated;
  }
  return configuration() || publishConfiguration(!!saved || fs.existsSync(PATHS.info));
}

function publishConfiguration(replace) {
  const info = { token: crypto.randomBytes(24).toString('hex'), sock: newSocketPath(PATHS), proof: true };
  // All bridge invocations use the same configuration. During a legacy upgrade, agree on
  // one candidate in a protected file before replacing metadata that already exists.
  const staging = replace ? `${PATHS.info}.next` : PATHS.info;
  let next = info;
  try { writeCoreInfo(staging, info, { exclusive: true }); }
  catch (err) {
    if (err.code !== 'EEXIST') throw err;
    next = readCoreInfo(staging);
  }
  if (replace) {
    const current = configuration();
    if (current?.proof === true) next = current;
    else {
      if (next?.proof !== true || !savedSocketPath(PATHS, next)) throw new Error('远程核心 IPC 配置无效');
      writeCoreInfo(PATHS.info, next);
    }
    // If publication failed, keep the same candidate available for the next invocation.
    try { fs.unlinkSync(staging); } catch {}
  }
  if (next?.proof !== true || !savedSocketPath(PATHS, next)) throw new Error('远程核心 IPC 配置无效');
  return next;
}

async function connect(info) {
  if (!info) return null;
  const s = await connectCoreSocket(info.sock);
  if (!s || await verifyCoreSocket(s, info.token)) return s;
  s.destroy();
  throw new Error('远程核心 IPC 身份校验失败');
}

// One request on a fresh connection (stop / status).
async function request(info, method) {
  const s = await connect(info);
  if (!s) return null;
  const peer = new Peer(s);
  try {
    const hello = await peer.call('hello', { token: info.token }, 5000);
    if (!hello) return null;
    return { hello, result: await peer.call(method, {}, 5000) };
  } catch { return null; }
  finally { s.destroy(); }
}

// WMI starts a fresh environment. Carry the profile selected by the initiating SSH session.
const SERVE_ARGS = ['--max-old-space-size=192', __filename, 'serve', ...(WIN ? [require('os').homedir()] : [])];

// Start `serve` so that it outlives the SSH session that asked for it. On Windows, OpenSSH ends
// every process of a session when it closes (job object), so the core is created through WMI,
// which makes it a child of the WMI service instead.
function launch() {
  if (WIN) {
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const cmdline = [process.execPath, ...SERVE_ARGS].map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' ');
    const ps = `$r = ([wmiclass]'root\\cimv2:Win32_Process').Create(${q(cmdline)}, ${q(ROOT)}, $null); [Console]::Out.Write('RET ' + $r.ReturnValue)`;
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const r = spawnSync(fs.existsSync(exe) ? exe : 'powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { windowsHide: true, encoding: 'utf8', timeout: 30000 });
    if (/RET 0/.test(r.stdout || '')) return;
    // WMI not available: a plain detached process (lives on when started outside an SSH session)
  }
  const child = spawn(process.execPath, SERVE_ARGS, { detached: true, stdio: 'ignore', cwd: ROOT, windowsHide: true });
  child.once('error', () => {});
  child.unref();
}

async function ensure() {
  let info = await startupConfiguration();
  let s = await connect(info);
  if (s) return { s, info };
  fs.mkdirSync(PATHS.logDir, { recursive: true, mode: 0o700 });
  launch();
  for (let i = 0; i < 150; i++) {
    await sleep(100);
    info = configuration();
    s = await connect(info);
    if (s) return { s, info };
  }
  throw new Error(`远程后台没有启动成功，请查看 ${path.join(PATHS.logDir, 'core.log')}`);
}

function serve(info) {
  // Everything the core needs comes from here, not from whoever started us (WMI gives a bare
  // environment, cron a minimal one).
  Object.assign(process.env, {
    SSHDECK_SOCK: info.sock,
    SSHDECK_TOKEN: info.token,
    SSHDECK_DATA: DATA,
    SSHDECK_LOGDIR: PATHS.logDir,
    SSHDECK_BUILD: PKG.build || 'remote',
    SSHDECK_VERSION: PKG.version || '0.0.0',
  });
  try { process.chdir(ROOT); } catch {}
  require('./index.js');
}

async function main() {
  const mode = process.argv[2] || 'bridge';
  if (mode === 'serve') {
    if (WIN) {
      const home = process.argv[3] || path.dirname(ROOT);
      if (!path.isAbsolute(home) || path.relative(fs.realpathSync(path.join(home, '.ssh-deck')), fs.realpathSync(ROOT)) !== '') {
        throw new Error('远程后台用户目录与安装位置不一致');
      }
      process.env.USERPROFILE = home;
      process.env.HOME = home;
    }
    serve(await startupConfiguration());
    return;
  }
  if (mode === 'bridge') {
    const { s, info } = await ensure();
    // First line: who we are, as an RPC event the local side already understands.
    process.stdout.write(JSON.stringify({ event: 'bridge', data: { token: info.token, build: PKG.build, version: PKG.version, node: process.versions.node, platform: WIN ? 'windows' : 'posix', pid: process.pid } }) + '\n');
    process.stdin.pipe(s);
    s.pipe(process.stdout);
    const bye = () => { try { s.destroy(); } catch {} process.exit(0); };
    process.stdin.on('end', bye);
    process.stdin.on('close', bye);
    s.on('close', bye);
    s.on('error', bye);
    process.stdout.on('error', bye);
    return;
  }
  if (mode === 'start') {
    const { s } = await ensure();
    s.destroy();
    console.log('started');
    return;
  }
  if (mode === 'stop') {
    const info = configuration();
    const r = await request(info, 'core.shutdown');
    for (let i = 0; i < 50 && r; i++) { await sleep(100); const c = await connectCoreSocket(info.sock); if (!c) break; c.destroy(); }
    console.log(r ? 'stopped' : 'not running');
    return;
  }
  if (mode === 'status') {
    const r = await request(configuration(), 'state.get');
    const st = r && r.result;
    console.log(JSON.stringify(st ? {
      running: true, pid: st.core.pid, build: st.core.build, version: st.core.version, mem: st.core.mem || st.core.rss,
      tunnels: st.tunnels.filter((t) => t.status === 'running').length, startedAt: st.core.startedAt,
    } : { running: false, build: PKG.build, version: PKG.version }));
    return;
  }
  console.error(`unknown mode ${mode}`);
  process.exit(2);
}

main().catch((err) => { process.stderr.write(`ssh-deck bridge: ${err.message}\n`); process.exit(1); });
