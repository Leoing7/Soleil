'use strict';
// Remote-machine mode end to end, against the fake sshd with real exec: the "remote machine" is
// this computer, inside the fake sshd's temporary home directory. On Windows the commands run
// through cmd.exe and PowerShell like with Windows' own OpenSSH server.
const { fork, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { Peer } = require('../src/shared/rpc');
const rt = require('../src/shared/noderuntime');
const { startFakeSshd, stopDeployedCore } = require('./fake-sshd');
const { startFakeMirror } = require('./fake-mirror');

const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; let failed = 0; let finished = false;
const ok = (c, name, extra) => { if (c) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + extra : ''}`); } };
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const roundtrip = (port, msg) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  let got = '';
  s.on('connect', () => s.write(msg));
  s.on('data', (d) => { got += d; if (got.length >= msg.length) { s.destroy(); resolve(got); } });
  s.on('error', () => resolve(null));
  setTimeout(() => { s.destroy(); resolve(got || null); }, 4000);
});
const TASK = `Soleil test ${crypto.randomBytes(3).toString('hex')}`;
// Windows autostart entries this test may create are removed whatever happens.
function cleanupWindowsAutostart() {
  if (!WIN) return;
  const ps = `try { Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false -ErrorAction Stop } catch {}; try { Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name '${TASK}' -ErrorAction Stop } catch {}`;
  try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', timeout: 60000 }); } catch {}
}
function windowsAutostartState() {
  const ps = `$a = @(); try { if (Get-ScheduledTask -TaskName '${TASK}' -ErrorAction Stop) { $a += 'task' } } catch {}; try { if ((Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name '${TASK}' -ErrorAction Stop).'${TASK}') { $a += 'run' } } catch {}; $a -join ','`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 60000 }).trim();
}

// Relayed transfers when the link to the remote machine drops: a stub link and stub file jobs.
async function relayLinkTests(tmp) {
  console.log('relay transfers over a dropping link');
  require('../src/core/log').init(tmp);
  const remoteMod = require('../src/core/remote');
  const RELAY = remoteMod.RELAY || {};
  RELAY.callMs = 200; RELAY.lostMs = 1500;
  const lost = () => Object.assign(new Error('core 连接已断开'), { lost: true });
  const run = async (stateGet) => {
    const calls = [];
    let n = 0;
    const link = { async call(method) { calls.push(method); if (method === 'sftp.download') return { id: 'r9' }; if (method === 'state.get') return stateGet(n++); return true; } };
    let finish;
    const ended = new Promise((r) => { finish = r; });
    const files = {
      _progress() {}, _finish: (job, err) => finish(err || null),
      download: () => ({ id: 's1' }), job: () => ({ status: 'done', done: 5, filesDone: 1 }), wait: async () => ({ status: 'done', done: 5, filesDone: 1 }), cancel() {},
    };
    const remotes = new remoteMod.Remotes({ files });
    remotes._relayStart = async () => ({ def: { id: 'm', name: 'm', hostId: 'mh' }, link, job: { id: 'j1' }, prep: { id: '0123456789abcdef', dir: '/x', path: '/x', sep: '/' }, files });
    await remotes.relayDownload('m', { hostId: 'h', paths: ['/a'], localDir: tmp });
    const err = await Promise.race([ended, new Promise((r) => setTimeout(() => r('hung'), 8000))]);
    return { err, cleaned: calls.includes('xfer.cleanup') };
  };
  const running = { jobs: [{ id: 'r9', status: 'running', done: 1, total: 10 }] };
  const done = { jobs: [{ id: 'r9', status: 'done', done: 10, total: 10, filesDone: 1 }] };
  // the link drops for a moment while the remote leg runs: the transfer carries on
  let r = await run((i) => { if (i === 1) throw lost(); return i < 3 ? running : done; });
  ok(r.err === null && r.cleaned, 'a short drop of the link does not fail the relay', JSON.stringify(r));
  // no answer at all: the job fails, and the relay folder the remote job may still write to stays
  r = await run((i) => { if (i === 0) return running; throw lost(); });
  ok(r.err && r.err !== 'hung' && r.err.unsettled && !r.cleaned, 'relay folder kept while the remote leg is in an unknown state', JSON.stringify({ err: r.err && r.err.message, cleaned: r.cleaned }));
  // the remote leg itself fails: the folder is removed
  r = await run(() => ({ jobs: [{ id: 'r9', status: 'error', error: 'disk full' }] }));
  ok(r.err && /disk full/.test(r.err.message) && r.cleaned, 'relay folder removed when the remote leg fails', JSON.stringify({ err: r.err && r.err.message, cleaned: r.cleaned }));
}

let coreProc = null;
let deckDir = null;
function stopLeftCore() { if (deckDir) stopDeployedCore(deckDir); }
async function main() {
  const tmp = require('./tmp').mkTmp('rt');
  await relayLinkTests(tmp);
  const sshd = await startFakeSshd({ execReal: true });
  const echo = net.createServer((c) => c.pipe(c));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const echoPort = echo.address().port;
  const token = crypto.randomBytes(16).toString('hex');
  const sock = WIN ? `\\\\.\\pipe\\sshdeck-rtest-${token.slice(0, 8)}` : path.join(tmp, 'core.sock');
  coreProc = fork(path.join(__dirname, '..', 'src', 'core', 'index.js'), [], {
    env: { ...process.env, SSHDECK_SOCK: sock, SSHDECK_TOKEN: token, SSHDECK_BUILD: 'rtest', SSHDECK_VERSION: '9.9.9', SSHDECK_LOGDIR: tmp, SSHDECK_REMOTE_TASK: TASK },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await new Promise((r) => coreProc.once('message', r));
  const peer = new Peer(net.connect(sock));
  const events = [];
  peer.on('event', (e, d) => events.push([e, d]));
  await peer.call('hello', { token });
  const host = { id: 'h1', name: 'fake', host: '127.0.0.1', port: sshd.port, username: 'tester', auth: 'password', password: 'secret' };
  await peer.call('config.set', { config: { hosts: [host], tunnels: [], knownHosts: { [`127.0.0.1:${sshd.port}`]: sshd.hostKey }, remotes: [{ id: 'r1', hostId: 'h1' }] } });
  const rcall = (method, params) => peer.call('remote.call', { id: 'r1', method, params });
  // answer host-key prompts that the remote core relays
  const answered = new Set();
  const autoAnswer = setInterval(() => {
    for (const [e, d] of events) {
      if (e === 'remote.event' && d.name === 'prompt' && !answered.has(d.data.id)) {
        answered.add(d.data.id);
        rcall('prompt.answer', { id: d.data.id, answer: d.data.kind === 'hostkey' ? { accept: true } : { value: 'secret' } }).catch(() => {});
      }
    }
  }, 50);
  const home = path.join(sshd.sftpRoot, sshd.home);
  const deck = path.join(home, '.ssh-deck');
  deckDir = deck;
  const launcher = path.join(deck, WIN ? 'run.cmd' : 'run.sh');
  const rtNode = path.join(deck, 'runtime', WIN ? 'node.exe' : 'node');

  console.log(`probe / deploy (${WIN ? 'Windows: cmd + PowerShell' : 'POSIX sh'})`);
  const pr = await peer.call('remote.probe', { hostId: 'h1' });
  ok(pr.supported && pr.node && pr.home === home && !pr.installed && pr.platform === (WIN ? 'windows' : 'posix'), 'probe finds OS, node and home', JSON.stringify(pr).slice(0, 400));
  ok(pr.target && !pr.target.error && pr.target.key === rt.targetFor(pr).key, 'probe says which Node.js build fits', JSON.stringify(pr.target));
  let err = '';
  await peer.call('remote.connect', { id: 'r1' }).catch((e) => { err = e.message; });
  ok(/尚未部署/.test(err), 'connect before deploy says not deployed', err);
  const dep = await peer.call('remote.deploy', { hostId: 'h1' });
  ok(dep.build === 'rtest' && !dep.bundled && dep.platform === pr.platform && fs.existsSync(path.join(deck, 'app/core/bridge.js')) && fs.existsSync(path.join(deck, 'app/node_modules/ssh2/lib/client.js')), 'deploy unpacks app (using its own node)', JSON.stringify(dep));
  ok(!fs.existsSync(path.join(deck, 'app/node_modules/ssh2/test')), 'deploy leaves out tests');
  ok(events.some(([e, d]) => e === 'remote.progress' && d.step === 'app-upload') && events.some(([e, d]) => e === 'remote.progress' && d.step === 'install'), 'deploy reports progress');
  const pr2 = await peer.call('remote.probe', { hostId: 'h1' });
  ok(pr2.installed && pr2.installed.build === 'rtest', 'probe sees installed build');

  console.log('connect / configure on the remote');
  const link = await peer.call('remote.connect', { id: 'r1' });
  ok(link.status === 'connected' && link.info.build === 'rtest' && !link.info.outdated && link.info.platform === pr.platform, 'connected to remote core', JSON.stringify(link));
  const cfg = await rcall('cfg.get', []);
  if (!cfg.machine || path.relative(home,cfg.machine.home) !== '') throw new Error('Remote core escaped its fixture home');
  ok(cfg.hosts.length === 0, 'remote config is its own');
  await rcall('cfg.saveHost', [{ id: 'x', name: 'loop', host: '127.0.0.1', port: sshd.port, username: 'tester', auth: 'password' }, { password: 'secret' }]);
  const bindPort = await freePort();
  await rcall('cfg.saveTunnel', [{ id: 'rt', name: 'remote-L', hostId: 'x', type: 'local', bindPort, destHost: '127.0.0.1', destPort: echoPort }]);
  ok(events.some(([e, d]) => e === 'remote.event' && d.name === 'cfg.changed'), 'cfg.changed relayed');
  const t = await rcall('tunnel.start', { id: 'rt' });
  ok(t.status === 'running', 'tunnel started on the remote core', JSON.stringify(t));
  ok(answered.size >= 1, 'host key prompt relayed and answered');
  ok((await roundtrip(bindPort, 'via-remote')) === 'via-remote', 'remote tunnel carries traffic');
  await sleep(1200);
  ok(events.some(([e, d]) => e === 'remote.event' && d.name === 'state' && d.data.tunnels.some((x) => x.id === 'rt')), 'remote state events relayed');
  const cfg2 = await rcall('cfg.get', []);
  ok(cfg2.knownHosts[`127.0.0.1:${sshd.port}`] && cfg2.hosts[0].hasPassword, 'remote stored host key and password');
  if (!WIN) ok(fs.statSync(path.join(deck, 'data/secrets.json')).mode % 0o1000 === 0o600, 'remote secrets file is 600');

  console.log('files between this computer and a host of the remote machine (relay)');
  ok((link.info.features || []).includes('xfer'), 'remote core offers relay transfers', JSON.stringify(link.info.features));
  // The fake server's SFTP is rooted in a temporary folder, so this computer reaches the remote
  // machine's real folders through a second server without SFTP (shell commands use real paths).
  const sshdB = await startFakeSshd({ execReal: true, sftp: false, sftpRoot: sshd.sftpRoot });
  const hostB = { ...host, id: 'h1b', name: 'fake-nosftp', port: sshdB.port };
  await peer.call('config.set', { config: { hosts: [host, hostB], tunnels: [], knownHosts: { [`127.0.0.1:${sshd.port}`]: sshd.hostKey, [`127.0.0.1:${sshdB.port}`]: sshdB.hostKey }, remotes: [{ id: 'r1', hostId: 'h1' }, { id: 'r2', hostId: 'h1b', name: 'relay-machine' }] } });
  await peer.call('remote.disconnect', { id: 'r1' });
  const lB = await peer.call('remote.connect', { id: 'r2' });
  ok(lB.status === 'connected', 'second view of the same remote core', JSON.stringify(lB));
  const waitLocal = async (id, ms = 60000) => {
    const t0 = Date.now();
    for (;;) {
      const j = (await peer.call('state.get', {})).jobs.find((x) => x.id === id);
      if (!j || j.status !== 'running' || Date.now() - t0 > ms) return j;
      await sleep(150);
    }
  };
  const relaySrc = path.join(tmp, 'relay src');
  fs.mkdirSync(path.join(relaySrc, '子目录'), { recursive: true });
  fs.writeFileSync(path.join(relaySrc, 'a.txt'), 'relay alpha');
  fs.writeFileSync(path.join(relaySrc, '子目录', 'b.bin'), crypto.randomBytes(400 * 1024));
  await peer.call('remote.call', { id: 'r2', method: 'sftp.mkdir', params: { hostId: 'x', path: `${sshd.home}/relay-in` } });
  const ru = await peer.call('remote.relayUpload', { id: 'r2', hostId: 'x', paths: [relaySrc], remoteDir: `${sshd.home}/relay-in` });
  let rj = await waitLocal(ru.id);
  const landed = path.join(home, 'relay-in', 'relay src');
  ok(rj && rj.status === 'done' && rj.via === 'r2' && rj.total === 2 * (11 + 400 * 1024) && fs.readFileSync(path.join(landed, 'a.txt'), 'utf8') === 'relay alpha'
    && fs.readFileSync(path.join(landed, '子目录', 'b.bin')).equals(fs.readFileSync(path.join(relaySrc, '子目录', 'b.bin'))), 'upload through the remote machine', JSON.stringify(rj));
  const xferDir = path.join(deck, 'data', 'xfer');
  await sleep(300);
  ok(!fs.existsSync(xferDir) || fs.readdirSync(xferDir).length === 0, 'relay folder removed afterwards', fs.existsSync(xferDir) ? fs.readdirSync(xferDir).join() : '');
  const rst = await peer.call('remote.call', { id: 'r2', method: 'state.get', params: {} });
  ok(rst.jobs.some((x) => x.relay && x.status === 'done'), 'the remote leg is marked as a relay', JSON.stringify(rst.jobs));
  const rdl = path.join(tmp, 'relay-dl');
  fs.mkdirSync(rdl);
  const rdn = await peer.call('remote.relayDownload', { id: 'r2', hostId: 'x', paths: [`${sshd.home}/relay-in/relay src`, `${sshd.home}/README.md`], localDir: rdl });
  rj = await waitLocal(rdn.id);
  ok(rj && rj.status === 'done' && fs.readFileSync(path.join(rdl, 'relay src', '子目录', 'b.bin')).equals(fs.readFileSync(path.join(relaySrc, '子目录', 'b.bin')))
    && fs.readFileSync(path.join(rdl, 'README.md'), 'utf8').startsWith('# fake sshd'), 'download through the remote machine', JSON.stringify(rj));
  const lacts = await peer.call('activity.list', { kind: 'transfer' });
  ok(lacts.length === 2 && lacts[0].direction === 'download' && lacts[0].via === 'relay-machine' && lacts[0].host === 'loop' && lacts[1].names.join() === 'relay src', 'relay transfers recorded here once', JSON.stringify(lacts));
  const racts = await peer.call('remote.call', { id: 'r2', method: 'activity.list', params: { kind: 'transfer' } });
  ok(!racts.length, 'and not again on the remote machine', JSON.stringify(racts));
  const clip = path.join(tmp, 'clip-20261126-120000.png');
  const clipDest = path.join(home, 'relay-in', path.basename(clip));
  const sendClip = async () => {
    const { id } = await peer.call('remote.relayUpload', { id: 'r2', hostId: 'x', paths: [clip], remoteDir: `${sshd.home}/relay-in`, noClobber: true });
    return peer.call('xfer.waitResult', { id }, 30000);
  };
  fs.writeFileSync(clip, 'first fixture');
  const putClip = await sendClip();
  ok(putClip.status === 'done' && fs.readFileSync(clipDest, 'utf8') === 'first fixture', 'exclusive upload completes both SSH legs');
  fs.writeFileSync(clip, 'second fixture');
  const duplicateClip = await sendClip();
  ok(duplicateClip.conflict && fs.readFileSync(clipDest, 'utf8') === 'first fixture', 'relay preserves an occupied destination and reports the conflict');
  err = '';
  await peer.call('remote.relayUpload', { id: 'r2', hostId: 'nope', paths: [relaySrc], remoteDir: '/' }).catch((e) => { err = e.message; });
  ok(/没有这台主机/.test(err), 'relay to an unknown host refused', err);
  await peer.call('remote.disconnect', { id: 'r2' });
  sshdB.close();
  await peer.call('config.set', { config: { hosts: [host], tunnels: [], knownHosts: { [`127.0.0.1:${sshd.port}`]: sshd.hostKey }, remotes: [{ id: 'r1', hostId: 'h1' }] } });
  await peer.call('remote.connect', { id: 'r1' });

  console.log('persistence');
  await rcall('core.shutdown', {}).catch(() => {});
  await sleep(1000);
  ok((await roundtrip(bindPort, 'x')) === null, 'tunnel down while remote core is stopped');
  const link2 = await peer.call('remote.connect', { id: 'r1' });
  ok(link2.status === 'connected', 'reconnect restarts the remote core');
  let st = null;
  for (let i = 0; i < 80; i++) { st = await rcall('state.get', {}); if (st.tunnels.find((x) => x.id === 'rt')?.status === 'running') break; await sleep(100); }
  ok(st.tunnels.find((x) => x.id === 'rt').status === 'running', 'hand-started tunnel resumes after restart');
  ok((await roundtrip(bindPort, 'again')) === 'again', 'and carries traffic');
  await peer.call('remote.disconnect', { id: 'r1' });
  await sleep(500);
  ok((await roundtrip(bindPort, 'detached')) === 'detached', 'remote core keeps running without the GUI');

  console.log('Node.js installed by Soleil');
  const target = pr.target;
  // The "node" builds served by the fake mirror: the real node.exe on Windows, elsewhere a small
  // launcher for this node (padded past the 1 MB sanity check).
  const binary = WIN ? fs.readFileSync(process.execPath)
    : Buffer.concat([Buffer.from(`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`), Buffer.from(`# ${'x'.repeat(1100 * 1024)}\n`)]);
  const mirror = await startFakeMirror({ key: target.key, ext: target.ext, binary });
  const net1 = await peer.call('remote.netcheck', { hostId: 'h1', url: `${mirror.base}/index.json` });
  ok(net1.ok && net1.code === 200, 'netcheck: the machine reaches the mirror', JSON.stringify(net1));
  const closed = await freePort();
  const net2 = await peer.call('remote.netcheck', { hostId: 'h1', url: `http://127.0.0.1:${closed}/index.json` });
  ok(!net2.ok && net2.error, 'netcheck: unreachable mirror reported', JSON.stringify(net2));
  process.env.SSHDECK_MIRROR_BASE = mirror.base;
  const prep = await rt.prepare(target, { dir: path.join(tmp, 'rtcache') });
  delete process.env.SSHDECK_MIRROR_BASE;
  ok(prep.version === mirror.version && fs.existsSync(prep.file), 'downloaded and cached here', JSON.stringify(prep));
  const up = await peer.call('remote.deploy', { hostId: 'h1', runtime: { mode: 'upload', file: prep.file } });
  ok(up.bundled && up.installedRuntime && up.nodeVersion === process.versions.node && fs.existsSync(rtNode), 'upload mode: node sent over, unpacked and checked', JSON.stringify(up));
  ok(events.some(([e, d]) => e === 'remote.progress' && d.step === 'runtime-upload' && d.total > 0), 'upload progress reported');
  ok(WIN ? /%~dp0runtime\\node\.exe/.test(fs.readFileSync(launcher, 'utf8')) : /"\$D\/runtime\/node"/.test(fs.readFileSync(launcher, 'utf8')), 'launcher uses the installed node');
  ok(!fs.existsSync(path.join(deck, 'runtime', 'node.gz')), 'compressed upload removed');
  const l3 = await peer.call('remote.connect', { id: 'r1' });
  ok(l3.status === 'connected' && l3.info.node === process.versions.node, 'remote core runs on the installed node', JSON.stringify(l3.info));
  for (let i = 0; i < 80; i++) { st = await rcall('state.get', {}); if (st.tunnels.find((x) => x.id === 'rt')?.status === 'running') break; await sleep(100); }
  ok((await roundtrip(bindPort, 'rt-node')) === 'rt-node', 'tunnels come back after the switch');
  const pr3 = await peer.call('remote.probe', { hostId: 'h1' });
  ok(pr3.runtime && pr3.runtime.bundled && pr3.node && !pr3.node.bundled, 'probe tells the installed node from the system one', JSON.stringify(pr3.nodes));

  // a corrupt download is refused and leaves the running deployment alone
  const bad = await startFakeMirror({ key: target.key, ext: target.ext, binary, corrupt: true });
  err = '';
  await peer.call('remote.deploy', { hostId: 'h1', runtime: { mode: 'download', base: bad.base } }).catch((e) => { err = e.message; });
  ok(/校验失败/.test(err), 'download mode: checksum mismatch refused', err);
  ok((await roundtrip(bindPort, 'still')) === 'still', 'the running core was not touched');
  bad.close();
  // Windows can't delete a running exe: stop the remote core (and its bridge) first
  if (WIN) { await peer.call('remote.disconnect', { id: 'r1' }); await peer.call('remote.stop', { hostId: 'h1' }); }
  fs.rmSync(rtNode, { force: true, recursive: true, maxRetries: 20, retryDelay: 250 });
  const hits = mirror.hits.length;
  const dl = await peer.call('remote.deploy', { hostId: 'h1', runtime: { mode: 'download', base: mirror.base } });
  ok(dl.installedRuntime && dl.nodeVersion === process.versions.node && fs.existsSync(rtNode), 'download mode: the machine fetched, verified and installed node itself', JSON.stringify(dl));
  ok(mirror.hits.slice(hits).some((u) => u === '/index.json') && mirror.hits.slice(hits).some((u) => u.endsWith(mirror.name)), 'it resolved the version from the mirror itself', JSON.stringify(mirror.hits.slice(hits)));
  const keep = await peer.call('remote.deploy', { hostId: 'h1', runtime: { mode: 'bundled' } });
  ok(keep.bundled && !keep.installedRuntime && fs.existsSync(rtNode), 'bundled mode: reuses the installed node');
  mirror.close();
  const l4 = await peer.call('remote.connect', { id: 'r1' });
  ok(l4.status === 'connected', 'connects after redeploys');

  console.log('autostart / stop / uninstall');
  if (WIN) {
    const a1 = await peer.call('remote.autostart', { hostId: 'h1', on: true });
    const s1 = windowsAutostartState();
    ok(a1.on && (a1.mode === 'task' || a1.mode === 'run') && s1 === a1.mode, `autostart on (${a1.mode === 'task' ? 'scheduled task at boot' : 'Run key at logon'})`, `${JSON.stringify(a1)} state=${s1}`);
    const pr4 = await peer.call('remote.probe', { hostId: 'h1' });
    ok(pr4.autostart && pr4.autostartMode === a1.mode, 'probe sees autostart');
    const a2 = await peer.call('remote.autostart', { hostId: 'h1', on: false });
    ok(!a2.on && windowsAutostartState() === '', 'autostart off removes it');
  } else {
    const a1 = await peer.call('remote.autostart', { hostId: 'h1', on: true });
    ok(a1.on && a1.mode === 'cron' && /ssh-deck\/run\.sh" start/.test(fs.readFileSync(path.join(home, '.crontab'), 'utf8')), 'autostart adds @reboot line');
    const a2 = await peer.call('remote.autostart', { hostId: 'h1', on: false });
    ok(!a2.on && !/ssh-deck/.test(fs.readFileSync(path.join(home, '.crontab'), 'utf8')), 'autostart off removes it');
  }
  const stopped = await peer.call('remote.stop', { hostId: 'h1' });
  ok(/stopped/.test(stopped) && (await roundtrip(bindPort, 'x')) === null, 'stop shuts the remote core down', stopped);
  await peer.call('remote.autostart', { hostId: 'h1', on: true });
  await peer.call('remote.uninstall', { hostId: 'h1' });
  ok(!fs.existsSync(deck), 'uninstall removes .ssh-deck (with its node)');
  if (WIN) ok(windowsAutostartState() === '', 'uninstall removes the autostart entry');
  else ok(!/ssh-deck/.test(fs.readFileSync(path.join(home, '.crontab'), 'utf8')), 'uninstall removes the @reboot line');

  console.log('server without SFTP (files go through the command channel)');
  for (const kind of ['exit1', false]) {
    const s2 = await startFakeSshd({ execReal: true, sftp: kind, sftpRoot: sshd.sftpRoot });
    const h2 = { ...host, id: 'h2', name: 'nosftp', port: s2.port };
    await peer.call('config.set', { config: { hosts: [host, h2], tunnels: [], knownHosts: { [`127.0.0.1:${s2.port}`]: s2.hostKey }, remotes: [{ id: 'r2', hostId: 'h2' }] } });
    const fl = await peer.call('sftp.list', { hostId: 'h2', path: '' }).catch((e) => ({ error: e.message }));
    ok(fl.via === 'exec' && fl.entries && fl.entries.some((e) => e.name === 'README.md'), `files page works through commands (${kind || 'refused'})`, JSON.stringify(fl).slice(0, 200));
    if (kind !== 'exit1') { s2.close(); continue; }
    err = '';
    await peer.call('remote.connect', { id: 'r2' }).catch((e) => { err = e.message; });
    ok(/尚未部署/.test(err), 'connect before deploy says not deployed (checked without SFTP)', err);
    const n0 = events.length;
    const d2 = await peer.call('remote.deploy', { hostId: 'h2', runtime: { mode: 'upload', file: prep.file } });
    ok(d2.installedRuntime && d2.nodeVersion === process.versions.node && fs.existsSync(rtNode) && fs.existsSync(path.join(deck, 'app/core/bridge.js')), 'upload deploy works without SFTP', JSON.stringify(d2));
    ok(events.slice(n0).some(([e, d]) => e === 'remote.progress' && d.step === 'runtime-upload' && d.total > 0 && /命令通道/.test(d.note)), 'progress says it went through the command channel');
    if (!WIN) ok((fs.statSync(launcher).mode & 0o777) === 0o755 && !fs.readdirSync(deck).some((f) => f.endsWith('.part')), 'launcher is 755, no partial files left');
    const l5 = await peer.call('remote.connect', { id: 'r2' });
    const st5 = await peer.call('remote.call', { id: 'r2', method: 'state.get', params: {} });
    ok(l5.status === 'connected' && l5.info.node === process.versions.node && st5.core.pid > 0, 'connects to the core deployed without SFTP', JSON.stringify(l5.info));
    const m2 = await startFakeMirror({ key: target.key, ext: target.ext, binary });
    await peer.call('remote.disconnect', { id: 'r2' });
    if (WIN) await peer.call('remote.stop', { hostId: 'h2' });
    const d3 = await peer.call('remote.deploy', { hostId: 'h2', runtime: { mode: 'download', base: m2.base } });
    ok(d3.installedRuntime && fs.existsSync(rtNode), 'download deploy works without SFTP', JSON.stringify(d3));
    m2.close();
    await peer.call('remote.uninstall', { hostId: 'h2' });
    ok(!fs.existsSync(deck), 'uninstall without SFTP');
    s2.close();
  }

  clearInterval(autoAnswer);
  await peer.call('core.shutdown');
  await new Promise((r) => coreProc.once('exit', r));
  sshd.close(); echo.close();
  cleanupWindowsAutostart();
  finished = true;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

process.on('exit', (code) => { if (!finished && code === 0) { console.log('remote-test: stopped before the end'); process.exitCode = 1; } });
main().catch((e) => { console.error(e); cleanupWindowsAutostart(); stopLeftCore(); if (coreProc) coreProc.kill(); process.exit(1); });
