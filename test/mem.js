'use strict';
// Measure the core's memory with a few live tunnels.
// usage: node test/mem.js [electronBinary] [extra v8 flags...]
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { Peer } = require('../src/shared/rpc');
const { startFakeSshd } = require('./fake-sshd');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const exe = process.argv[2] || process.execPath;
  const flags = process.argv.slice(3);
  const tmp = require('./tmp').mkTmp('mem');
  const sshd = await startFakeSshd();
  const token = crypto.randomBytes(16).toString('hex');
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\sshdeck-mem-${process.pid}` : path.join(tmp, 'core.sock');
  const core = spawn(exe, [...flags, path.join(__dirname, '..', 'src', 'core', 'index.js')], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SSHDECK_SOCK: sock, SSHDECK_TOKEN: token, SSHDECK_BUILD: 'mem', SSHDECK_LOGDIR: tmp },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { await sleep(100); if (process.platform === 'win32' || fs.existsSync(sock)) break; }
  await sleep(300);
  const peer = new Peer(net.connect(sock));
  await peer.call('hello', { token });
  const host = { id: 'h1', name: 'fake', host: '127.0.0.1', port: sshd.port, username: 'tester', auth: 'password', password: 'secret' };
  const tunnels = [
    { id: 'L', hostId: 'h1', type: 'local', bindPort: 0, destHost: '127.0.0.1', destPort: 9, autoStart: true },
    { id: 'D', hostId: 'h1', type: 'dynamic', bindPort: 0, proxyMode: 'mixed', autoStart: true },
    { id: 'RD', hostId: 'h1', type: 'rdynamic', bindHost: '127.0.0.1', bindPort: 0, proxyMode: 'mixed', autoStart: true },
  ];
  await peer.call('config.set', { config: { hosts: [host], tunnels, knownHosts: { [`127.0.0.1:${sshd.port}`]: sshd.hostKey } } });
  await sleep(4000);
  const st = await peer.call('state.get');
  const out = { exe: path.basename(exe), flags: flags.join(' '), running: st.tunnels.filter((t) => t.status === 'running').length, rss: +(st.core.rss / 1048576).toFixed(1), heap: +(st.core.heap / 1048576).toFixed(1) };
  if (process.platform === 'darwin') {
    try {
      const fp = execFileSync('footprint', ['-p', String(core.pid)], { encoding: 'utf8' });
      const m = fp.match(/Footprint:\s*([\d.]+)\s*(KB|MB)/);
      if (m) out.footprint = +(m[2] === 'KB' ? +m[1] / 1024 : +m[1]).toFixed(1);
    } catch (e) { out.footprintErr = e.message.split('\n')[0]; }
  } else if (process.platform === 'win32') {
    try {
      const ws = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${core.pid}).PrivateMemorySize64`], { encoding: 'utf8' });
      out.private = +(+ws.trim() / 1048576).toFixed(1);
    } catch {}
  }
  console.log(JSON.stringify(out));
  await peer.call('core.shutdown').catch(() => {});
  sshd.close();
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error(e); process.exit(1); });
