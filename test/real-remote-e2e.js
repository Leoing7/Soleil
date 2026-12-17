'use strict';
// Remote mode against a REAL machine (not part of `npm test`): local core here -> real sshd there.
//   node test/real-remote-e2e.js <sshAlias> <host> <user> [--port N] [--password P] [--jump host:user]
//        [--home /path] [--skip-download] [--no-sftp]
// Deploys with Node.js uploaded from here, connects, checks the core outlives the SSH session,
// turns autostart on and off, redeploys with the machine downloading Node.js itself (npmmirror),
// then stops and uninstalls and checks the machine is left clean. <sshAlias> is used with the
// system `ssh` (key auth) to look at the machine's state; the app itself uses ~/.ssh/id_ed25519.
// It writes ~/.ssh-deck (and autostart entries) on the target: never point it at a machine where
// someone uses Soleil's remote mode already. --home: the target's HOME when it is not the
// login's own (e.g. a throwaway test sshd reached through --jump).
// --no-sftp: copy files through the command channel, as on a server without sftp-server.
// Node.js builds are cached in $SSHDECK_RT_CACHE (default: <tmp>/sshdeck-rt-cache).
const REPO = require('path').resolve(__dirname, '..');
const { fork, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Peer } = require(`${REPO}/src/shared/rpc`);
const rt = require(`${REPO}/src/shared/noderuntime`);

const [alias, hostAddr, user] = process.argv.slice(2);
const skipDownload = process.argv.includes('--skip-download');
const noSftp = process.argv.includes('--no-sftp');
const opt = (f) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : null; };
// --jump host:user  --port N  --password P  --home /path (the target's HOME, checked through `ssh <alias>`)
const JUMP = opt('--jump'); const PORT = +(opt('--port') || 22); const PASSWORD = opt('--password'); const HOMEP = opt('--home');
const CACHE = process.env.SSHDECK_RT_CACHE || path.join(os.tmpdir(), 'sshdeck-rt-cache');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; let failed = 0;
const ok = (c, name, extra) => { if (c) { passed++; console.log(`  ✓ ${name}${extra ? '  ' + extra : ''}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + extra : ''}`); } };
const t0 = Date.now();
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

let WIN = false;
function remoteSh(cmd) {
  try { return execFileSync('ssh', ['-o', 'BatchMode=yes', alias, cmd], { encoding: WIN ? 'latin1' : 'utf8', timeout: 60000 }).trim(); } catch (e) { return `ERR ${e.message}`; }
}
function remoteState() {
  if (WIN) {
    return remoteSh(`$d = Test-Path $env:USERPROFILE\\.ssh-deck; $t = @(Get-ScheduledTask | Where-Object TaskName -eq 'Soleil' | ForEach-Object TaskName) -join ','; $r = ((Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run).PSObject.Properties.Name | Where-Object { $_ -eq 'Soleil' }) -join ','; $p = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like ('*' + $env:USERPROFILE + '\\.ssh-deck\\*') } | ForEach-Object { [string]$_.ProcessId + ':' + $_.ParentProcessId }) -join ','; "dir=$d task=$t run=$r procs=$p"`);
  }
  const H = HOMEP || '$HOME';
  const cron = HOMEP ? `$(grep -c ssh-deck "${H}/.crontab" 2>/dev/null)` : '$(crontab -l 2>/dev/null | grep -c ssh-deck)';
  return remoteSh(`R="${H}/.ssh-deck"; p=""; for x in $(pgrep -u "$(id -u)" -f ssh-deck); do if [ "$(readlink /proc/$x/cwd)" = "$R" ] || tr '\\0' ' ' < /proc/$x/cmdline 2>/dev/null | grep -q "$R/"; then p="$p$x,"; fi; done; printf 'dir=%s cron=%s procs=%s' "$(test -d "$R" && echo True || echo False)" "${cron}" "$p"`);
}

(async () => {
  const tmp = require('./tmp').mkTmp('e2e');
  const token = crypto.randomBytes(16).toString('hex');
  const sock = path.join(tmp, 'core.sock');
  const core = fork(`${REPO}/src/core/index.js`, [], {
    env: { ...process.env, SSHDECK_SOCK: sock, SSHDECK_TOKEN: token, SSHDECK_BUILD: 'e2e', SSHDECK_VERSION: '0.9.0-e2e', SSHDECK_LOGDIR: tmp, ...(noSftp ? { SSHDECK_XFER: 'exec' } : {}) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await new Promise((r) => core.once('message', r));
  const peer = new Peer(net.connect(sock));
  const events = [];
  peer.on('event', (e, d) => {
    events.push([e, d]);
    if (e === 'prompt') peer.call('prompt.answer', { id: d.id, answer: d.kind === 'hostkey' ? { accept: true } : null }).catch(() => {});
  });
  await peer.call('hello', { token });
  const hosts = [];
  if (JUMP) { const [jh, ju] = JUMP.split(':'); hosts.push({ id: 'j', name: 'jump', host: jh, port: 22, username: ju, auth: 'key', keyPath: '~/.ssh/id_ed25519' }); }
  hosts.push(PASSWORD ? { id: 'h1', name: alias, host: hostAddr, port: PORT, username: user, auth: 'password', password: PASSWORD, jumpHostId: JUMP ? 'j' : undefined }
    : { id: 'h1', name: alias, host: hostAddr, port: PORT, username: user, auth: 'key', keyPath: '~/.ssh/id_ed25519', jumpHostId: JUMP ? 'j' : undefined });
  await peer.call('config.set', { config: { hosts, tunnels: [], knownHosts: {}, remotes: [{ id: 'r1', hostId: 'h1' }] } });
  const rcall = (method, params) => peer.call('remote.call', { id: 'r1', method, params });

  try {
    console.log(`[${el()}] probe`);
    const pr = await peer.call('remote.probe', { hostId: 'h1' });
    WIN = pr.platform === 'windows';
    console.log('   ', JSON.stringify({ platform: pr.platform, os: pr.os, osVersion: pr.osVersion, arch: pr.arch, home: pr.home, libc: pr.libc, nodes: pr.nodes, node: pr.node, runtime: pr.runtime, tools: pr.tools, installed: pr.installed, autostart: pr.autostart, target: pr.target }));
    ok(pr.supported && pr.target && !pr.target.error, 'probe: supported, Node build picked', pr.target && pr.target.key);
    console.log(`    before: ${remoteState()}`);

    const nc = await peer.call('remote.netcheck', { hostId: 'h1', url: `${rt.MIRRORS.npmmirror.base}/index.json` });
    ok(true, 'netcheck npmmirror', JSON.stringify(nc));

    console.log(`[${el()}] deploy: upload Node.js from here`);
    const prep = await rt.prepare(pr.target, { dir: CACHE, mirror: 'npmmirror' });
    console.log(`    local runtime ${prep.version} ${(prep.size / 1e6).toFixed(1)} MB cached=${prep.cached}`);
    const d1 = await peer.call('remote.deploy', { hostId: 'h1', runtime: { mode: 'upload', file: prep.file } });
    ok(d1.bundled && d1.installedRuntime && d1.nodeVersion === prep.version.slice(1), 'upload deploy', `${el()} ${JSON.stringify(d1)}`);
    if (noSftp) ok(events.some(([e, d]) => e === 'remote.progress' && /命令通道/.test(d.note || '')), 'files went through the command channel');

    console.log(`[${el()}] connect`);
    const l1 = await peer.call('remote.connect', { id: 'r1' });
    ok(l1.status === 'connected' && l1.info.platform === pr.platform && l1.info.node === d1.nodeVersion, 'connected to remote core', JSON.stringify(l1.info));
    const cfg = await rcall('cfg.get', []);
    ok(cfg.machine && cfg.hosts.length === 0, 'remote cfg.get', JSON.stringify(cfg.machine));
    const st1 = await rcall('state.get', {});
    const pid1 = st1.core.pid;
    ok(pid1 > 0, 'remote state.get', `pid=${pid1} mem=${JSON.stringify(st1.core.mem || st1.core.rss)}`);

    console.log(`[${el()}] core outlives the SSH session`);
    await peer.call('remote.disconnect', { id: 'r1' });
    await peer.call('host.disconnect', { id: 'h1' }).catch(() => {});
    await sleep(3000);
    console.log(`    after disconnect: ${remoteState()}`);
    const l2 = await peer.call('remote.connect', { id: 'r1' });
    const st2 = await rcall('state.get', {});
    ok(l2.status === 'connected' && st2.core.pid === pid1, 'reconnect finds the same core', `pid ${pid1} -> ${st2.core.pid}`);

    console.log(`[${el()}] autostart`);
    const a1 = await peer.call('remote.autostart', { hostId: 'h1', on: true });
    const s1 = remoteState();
    ok(a1.on, `autostart on (mode ${a1.mode})`, s1);
    const a2 = await peer.call('remote.autostart', { hostId: 'h1', on: false });
    const s2 = remoteState();
    ok(!a2.on && !/task=SSH|run=SSH|cron=[1-9]/.test(s2), 'autostart off', s2);

    if (!skipDownload) {
      console.log(`[${el()}] redeploy: the machine downloads Node.js itself`);
      const lat = await rt.latest(pr.target, { mirror: 'npmmirror' });
      const d2 = await peer.call('remote.deploy', { hostId: 'h1', runtime: { mode: 'download', base: lat.base, version: lat.version, sha256: lat.sha256 } });
      ok(d2.bundled && d2.installedRuntime && d2.nodeVersion === lat.version.slice(1), 'download deploy', `${el()} ${JSON.stringify(d2)}`);
      const l3 = await peer.call('remote.connect', { id: 'r1' });
      ok(l3.status === 'connected' && l3.info.node === d2.nodeVersion, 'connected after download deploy', JSON.stringify(l3.info));
    }

    console.log(`[${el()}] bundled redeploy (keeps installed node)`);
    const d3 = await peer.call('remote.deploy', { hostId: 'h1', runtime: { mode: 'bundled' } });
    ok(d3.bundled && !d3.installedRuntime, 'bundled deploy', JSON.stringify(d3));
    const l4 = await peer.call('remote.connect', { id: 'r1' });
    ok(l4.status === 'connected', 'connected after bundled redeploy');
  } catch (e) {
    ok(false, 'unexpected error', e.stack || e.message);
  } finally {
    console.log(`[${el()}] stop + uninstall`);
    try { await peer.call('remote.disconnect', { id: 'r1' }); } catch {}
    try { console.log('    stop:', await peer.call('remote.stop', { hostId: 'h1' })); } catch (e) { console.log('    stop failed:', e.message); }
    try { await peer.call('remote.uninstall', { hostId: 'h1' }); } catch (e) { console.log('    uninstall failed:', e.message); }
    await sleep(1500);
    const s = remoteState();
    ok(/dir=False/.test(s) && !/task=SSH|run=SSH|cron=[1-9]/.test(s) && /procs=($|\s)/.test(s + ' '), 'machine left clean', s);
    await peer.call('core.shutdown').catch(() => {});
    console.log(`\n${passed} passed, ${failed} failed (${el()})`);
    process.exit(failed ? 1 : 0);
  }
})();
