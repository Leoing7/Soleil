'use strict';
// File page against a REAL machine (not part of `npm test`): local core here -> real sshd there.
//   node test/real-files-e2e.js <host> <user> [--port N] [--password P] [--jump host:user] [--no-sftp]
// Works only inside a new folder sshdeck-ftest-<random> in the login's home directory, which it
// removes at the end: new folder, upload a folder (binary + odd names), list, preview, rename,
// download and compare, delete. --no-sftp: use SSH commands even if the server has SFTP.
const REPO = require('path').resolve(__dirname, '..');
const { fork } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Peer } = require(`${REPO}/src/shared/rpc`);

const [hostAddr, user] = process.argv.slice(2);
const opt = (f) => { const i = process.argv.indexOf(f); return i >= 0 ? process.argv[i + 1] : null; };
const JUMP = opt('--jump'); const PORT = +(opt('--port') || 22); const PASSWORD = opt('--password');
const noSftp = process.argv.includes('--no-sftp');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; let failed = 0;
const ok = (c, name, extra) => { if (c) { passed++; console.log(`  ✓ ${name}${extra ? '  ' + extra : ''}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + extra : ''}`); } };
const t0 = Date.now();
const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const sameFile = (a, b) => fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-rfe-'));
  const token = crypto.randomBytes(16).toString('hex');
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\sshdeck-rfe-${token.slice(0, 8)}` : path.join(tmp, 'core.sock');
  const core = fork(`${REPO}/src/core/index.js`, [], {
    env: { ...process.env, SSHDECK_SOCK: sock, SSHDECK_TOKEN: token, SSHDECK_BUILD: 'rfe', SSHDECK_VERSION: '0.9.0-rfe', SSHDECK_LOGDIR: tmp, ...(noSftp ? { SSHDECK_XFER: 'exec' } : {}) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await new Promise((r) => core.once('message', r));
  const peer = new Peer(net.connect(sock));
  peer.on('event', (e, d) => { if (e === 'prompt') peer.call('prompt.answer', { id: d.id, answer: d.kind === 'hostkey' ? { accept: true } : null }).catch(() => {}); });
  await peer.call('hello', { token });
  const hosts = [];
  if (JUMP) { const [jh, ju] = JUMP.split(':'); hosts.push({ id: 'j', name: 'jump', host: jh, port: 22, username: ju, auth: 'key', keyPath: '~/.ssh/id_ed25519' }); }
  hosts.push({ id: 'h1', name: 'target', host: hostAddr, port: PORT, username: user, ...(PASSWORD ? { auth: 'password', password: PASSWORD } : { auth: 'key', keyPath: '~/.ssh/id_ed25519' }), jumpHostId: JUMP ? 'j' : undefined });
  await peer.call('config.set', { config: { hosts, tunnels: [], knownHosts: {}, remotes: [] } });
  const call = (m, prm) => peer.call(m, { hostId: 'h1', ...prm });
  const waitJob = async (id, ms = 300000) => {
    const s = Date.now();
    for (;;) {
      const j = (await peer.call('state.get', {})).jobs.find((x) => x.id === id);
      if (!j || j.status !== 'running' || Date.now() - s > ms) return j;
      await sleep(200);
    }
  };

  let T = null;
  try {
    const home = await call('sftp.home', {});
    const l0 = await call('sftp.list', { path: '' });
    ok(l0.path === home && l0.entries.length > 0, `home ${home}`, `via ${l0.via}`);
    if (noSftp) ok(l0.via === 'exec', 'goes through SSH commands');
    T = `${home.replace(/\/$/, '')}/sshdeck-ftest-${crypto.randomBytes(3).toString('hex')}`;
    await call('sftp.mkdir', { path: T });

    const src = path.join(tmp, 'src 上传');
    fs.mkdirSync(path.join(src, '子目录'), { recursive: true });
    fs.writeFileSync(path.join(src, 'a.bin'), crypto.randomBytes(5 * 1024 * 1024 + 123));
    fs.writeFileSync(path.join(src, "it's 中文.txt"), '中文内容\nline2\n');
    fs.writeFileSync(path.join(src, '子目录', '$x&y.txt'), 'beta');
    fs.writeFileSync(path.join(src, 'empty'), '');
    console.log(`[${el()}] upload`);
    let job = await waitJob((await call('sftp.upload', { paths: [src], remoteDir: T })).id);
    ok(job && job.status === 'done' && job.files === 4, 'upload a folder', `${el()} ${JSON.stringify({ status: job && job.status, error: job && job.error, done: job && job.done })}`);

    const U = `${T}/src 上传`;
    const l1 = await call('sftp.list', { path: U });
    const by = Object.fromEntries(l1.entries.map((e) => [e.name, e]));
    ok(by['a.bin']?.size === 5 * 1024 * 1024 + 123 && by['子目录']?.type === 'd' && by["it's 中文.txt"] && by.empty?.size === 0, 'list shows names and sizes', JSON.stringify(Object.keys(by)));
    const txt = await call('sftp.readText', { path: `${U}/it's 中文.txt` });
    ok(txt === '中文内容\nline2\n', 'preview', JSON.stringify(txt));
    await call('sftp.rename', { from: `${U}/empty`, to: `${U}/empty 改名` });
    const l2 = await call('sftp.list', { path: U });
    ok(l2.entries.some((e) => e.name === 'empty 改名') && !l2.entries.some((e) => e.name === 'empty'), 'rename');
    let err = '';
    await call('sftp.mkdir', { path: U }).catch((e) => { err = e.message; });
    ok(/已存在|Failure|失败/.test(err), 'new folder over an existing one is refused', err);

    console.log(`[${el()}] download`);
    const dl = path.join(tmp, 'dl');
    fs.mkdirSync(dl);
    job = await waitJob((await call('sftp.download', { paths: [U], localDir: dl })).id);
    const D = path.join(dl, 'src 上传');
    ok(job && job.status === 'done' && sameFile(path.join(src, 'a.bin'), path.join(D, 'a.bin')) && sameFile(path.join(src, "it's 中文.txt"), path.join(D, "it's 中文.txt"))
      && sameFile(path.join(src, '子目录', '$x&y.txt'), path.join(D, '子目录', '$x&y.txt')) && fs.statSync(path.join(D, 'empty 改名')).size === 0, 'download matches byte for byte', `${el()} ${JSON.stringify({ status: job && job.status, error: job && job.error })}`);
  } catch (e) {
    ok(false, 'unexpected error', e.stack || e.message);
  } finally {
    if (T) {
      try { await call('sftp.remove', { paths: [T] }); } catch (e) { console.log('    remove failed:', e.message); }
      const l3 = await call('sftp.list', { path: '' }).catch(() => ({ entries: [] }));
      ok(!l3.entries.some((e) => `${l3.path.replace(/\/$/, '')}/${e.name}` === T), 'test folder removed');
    }
    await peer.call('core.shutdown').catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed (${el()})`);
    process.exit(failed ? 1 : 0);
  }
})();
