'use strict';
// One-click passwordless login (keys.setup): the public key goes into the fake home's authorized
// keys (sh on POSIX; PowerShell through cmd.exe on Windows, like Windows' own OpenSSH), then a
// login with that key alone must work. The core runs with a temporary home directory, so the
// keys it makes never touch this computer's ~/.ssh.
const { fork } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { utils } = require('ssh2');
const { Peer } = require('../src/shared/rpc');
const { startFakeSshd } = require('./fake-sshd');

const WIN = process.platform === 'win32';
let passed = 0; let failed = 0; let finished = false;
const ok = (c, name, extra) => { if (c) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + extra : ''}`); } };

// the authorized keys file the installer writes in a fake home (the administrators' file only
// when the test itself runs as an elevated administrator on Windows)
function authFile(sshd) {
  const admin = path.join(sshd.sftpRoot, 'ProgramData', 'ssh', 'administrators_authorized_keys');
  return fs.existsSync(admin) ? admin : path.join(sshd.sftpRoot, sshd.home, '.ssh', 'authorized_keys');
}
const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return []; } };
const blobOf = (line) => line.split(/\s+/)[1];

let coreProc = null;
async function main() {
  const tmp = require('./tmp').mkTmp('kt');
  const coreHome = path.join(tmp, 'home');
  fs.mkdirSync(coreHome);
  const good = await startFakeSshd({ execReal: true, pubkey: true });
  const nokey = await startFakeSshd({ execReal: true, pubkey: false });

  const token = crypto.randomBytes(16).toString('hex');
  const sock = WIN ? `\\\\.\\pipe\\sshdeck-ktest-${token.slice(0, 8)}` : path.join(tmp, 'core.sock');
  coreProc = fork(path.join(__dirname, '..', 'src', 'core', 'index.js'), [], {
    env: { ...process.env, SSHDECK_SOCK: sock, SSHDECK_TOKEN: token, SSHDECK_BUILD: 'ktest', SSHDECK_VERSION: '9.9.9', SSHDECK_LOGDIR: tmp, HOME: coreHome, USERPROFILE: coreHome },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await new Promise((r) => coreProc.once('message', r));
  const peer = new Peer(net.connect(sock));
  await peer.call('hello', { token });
  const base = { host: '127.0.0.1', username: 'tester' };
  const hosts = {
    h1: { id: 'h1', name: 'good', ...base, port: good.port, auth: 'password', password: 'secret' },
    h2: { id: 'h2', name: 'nokey', ...base, port: nokey.port, auth: 'password', password: 'secret' },
  };
  const knownHosts = { [`127.0.0.1:${good.port}`]: good.hostKey, [`127.0.0.1:${nokey.port}`]: nokey.hostKey };
  const setHosts = () => peer.call('config.set', { config: { hosts: Object.values(hosts), tunnels: [], knownHosts, remotes: [] } });
  await setHosts();
  const setup = (hostId, prm) => peer.call('keys.setup', { hostId, ...prm });
  const coreSsh = path.join(coreHome, '.ssh');

  console.log(`one-click passwordless login (${WIN ? 'Windows: PowerShell through cmd.exe' : 'POSIX sh'})`);
  ok((await peer.call('core.info', {})).features.includes('keys.setup'), 'the core announces keys.setup');

  // 1. a new key: made in the core's home, installed, verified
  let r = await setup('h1', { generate: true });
  const f1 = authFile(good);
  ok(r.keyPath === '~/.ssh/id_ed25519' && r.generated && r.added, 'a new Ed25519 key is made and installed', JSON.stringify(r));
  ok(fs.existsSync(path.join(coreSsh, 'id_ed25519')) && fs.existsSync(path.join(coreSsh, 'id_ed25519.pub')), 'the key pair is in the core\'s ~/.ssh');
  ok(r.platform === (WIN ? 'windows' : 'posix') && r.file && /authorized_keys$/.test(r.file), 'the installer that fits the server ran', JSON.stringify({ platform: r.platform, file: r.file }));
  const pub1 = fs.readFileSync(path.join(coreSsh, 'id_ed25519.pub'), 'utf8').trim();
  ok(lines(f1).filter((l) => blobOf(l) === blobOf(pub1)).length === 1, 'the public key is in authorized_keys once', JSON.stringify(lines(f1)));
  const raw = fs.readFileSync(f1);
  ok(!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) && raw[raw.length - 1] === 10, 'written without a BOM, ending in a newline');
  if (!WIN) {
    const st = (p) => fs.statSync(p).mode & 0o777;
    ok(st(path.dirname(f1)) === 0o700 && st(f1) === 0o600, '~/.ssh is 700 and authorized_keys 600', `${st(path.dirname(f1)).toString(8)} ${st(f1).toString(8)}`);
  }

  // 2. the host switched to that key logs in without a password
  hosts.h1 = { ...hosts.h1, auth: 'key', keyPath: r.keyPath, password: undefined };
  await setHosts();
  let err = '';
  const t = await peer.call('host.test', { id: 'h1' }).catch((e) => { err = e.message; });
  ok(t && !err, 'the host logs in with the key alone', err);

  // 3. again with the same key: nothing added twice
  r = await setup('h1', { keyPath: '~/.ssh/id_ed25519' });
  ok(r.added === false && !r.generated && lines(f1).filter((l) => blobOf(l) === blobOf(pub1)).length === 1, 'a key already there is not added again', JSON.stringify({ r, lines: lines(f1).length }));

  // 4. a second new key does not overwrite the first
  r = await setup('h1', { generate: true });
  ok(r.keyPath === '~/.ssh/id_ed25519_sshdeck' && r.added && fs.readFileSync(path.join(coreSsh, 'id_ed25519.pub'), 'utf8').trim() === pub1, 'a new key gets its own name when id_ed25519 exists', JSON.stringify(r));

  // 5. a key with a passphrase: refused unless the host's saved passphrase opens it
  await peer.call('keys.generate', { type: 'ed25519', name: 'enc_key', passphrase: 'pp' });
  err = '';
  await setup('h1', { keyPath: '~/.ssh/enc_key' }).catch((e) => { err = e.message; });
  ok(/有口令/.test(err), 'a key with a passphrase is refused', err);
  hosts.h1 = { ...hosts.h1, passphrase: 'pp' };
  await setHosts();
  err = '';
  r = await setup('h1', { keyPath: '~/.ssh/enc_key' }).catch((e) => { err = e.message; });
  ok(r && r.added && r.keyPath === '~/.ssh/enc_key', 'a key with a passphrase works when the host has it saved', err || JSON.stringify(r));
  err = '';
  await setup('h1', { keyPath: '~/.ssh/missing' }).catch((e) => { err = e.message; });
  ok(/读取私钥失败/.test(err), 'a missing key file is reported', err);
  err = '';
  await setup('h1', {}).catch((e) => { err = e.message; });
  ok(/请选择私钥/.test(err), 'no key chosen is reported', err);

  // 6. installed but the server will not take keys: reported, earlier lines kept intact
  const f2 = path.join(nokey.sftpRoot, path.relative(good.sftpRoot,f1));
  fs.mkdirSync(path.dirname(f2),{recursive:true});
  const other = `ssh-ed25519 ${utils.generateKeyPairSync('ed25519').public.split(' ')[1]} someone@else`;
  fs.writeFileSync(f2, other); // no newline at the end
  err = '';
  r = await setup('h2', { keyPath: '~/.ssh/id_ed25519' }).catch((e) => { err = e.message; });
  ok(!r && /公钥已写入/.test(err) && /主机设置未修改/.test(err), 'a key the server does not accept is reported', err || JSON.stringify(r));
  const l2 = lines(authFile(nokey));
  ok(l2.length === 2 && l2[0] === other && blobOf(l2[1]) === blobOf(pub1), 'the line before it is kept, the key on a line of its own', JSON.stringify(l2));

  // 7. a host that does not exist
  err = '';
  await setup('nope', { generate: true }).catch((e) => { err = e.message; });
  ok(/主机不存在/.test(err), 'an unknown host is reported', err);

  good.close(); nokey.close();
  finished = true;
  console.log(`\n${passed} passed, ${failed} failed`);
  coreProc.kill();
  process.exit(failed ? 1 : 0);
}

process.on('exit', (code) => { if (!finished && code === 0) { console.log('keys-test: stopped before the end'); process.exitCode = 1; } });
main().catch((e) => { console.error(e); if (coreProc) coreProc.kill(); process.exit(1); });
