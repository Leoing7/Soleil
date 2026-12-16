'use strict';
// File page on servers without SFTP: every operation goes through SSH commands (sh on POSIX;
// PowerShell + a port forward on Windows, run through cmd.exe like Windows' own OpenSSH). The
// "server" is this computer, inside the fake sshd's temporary home directory; nothing outside it
// is touched.
const { fork, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { Peer } = require('../src/shared/rpc');
const { startFakeSshd } = require('./fake-sshd');

const WIN = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; let failed = 0; let finished = false;
const ok = (c, name, extra) => { if (c) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + extra : ''}`); } };
// what the file page shows for a local path: POSIX real path, or /C:/... on Windows
const shown = (p) => (WIN ? `/${fs.realpathSync.native(p).replace(/\\/g, '/')}` : fs.realpathSync(p));
const same = (a, b) => (WIN ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);
const sameFile = (a, b) => fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));

let coreProc = null;
async function main() {
  const tmp = require('./tmp').mkTmp('ft');
  const sshd = await startFakeSshd({ execReal: true, sftp: 'exit1' });
  const home = path.join(sshd.sftpRoot, sshd.home);
  const odd = ['空格 文件.txt', "it's.txt", '$dollar&amp.txt', '中文目录'];
  fs.writeFileSync(path.join(home, odd[0]), 'space');
  fs.writeFileSync(path.join(home, odd[1]), 'quote');
  fs.writeFileSync(path.join(home, odd[2]), 'dollar');
  fs.mkdirSync(path.join(home, odd[3]));
  fs.writeFileSync(path.join(home, odd[3], '说明.md'), '中文内容\n');
  fs.writeFileSync(path.join(home, 'big.txt'), 'x'.repeat(600 * 1024));
  // a link to a folder (a junction on Windows: no administrator needed)
  if (WIN) execFileSync('cmd', ['/d', '/c', 'mklink', '/J', path.join(home, 'plink'), path.join(home, 'projects')], { stdio: 'ignore' });
  else { fs.symlinkSync(path.join(home, 'projects'), path.join(home, 'plink')); fs.symlinkSync(path.join(home, 'nowhere'), path.join(home, 'broken')); }

  const token = crypto.randomBytes(16).toString('hex');
  const sock = WIN ? `\\\\.\\pipe\\sshdeck-ftest-${token.slice(0, 8)}` : path.join(tmp, 'core.sock');
  coreProc = fork(path.join(__dirname, '..', 'src', 'core', 'index.js'), [], {
    env: { ...process.env, SSHDECK_SOCK: sock, SSHDECK_TOKEN: token, SSHDECK_BUILD: 'ftest', SSHDECK_VERSION: '9.9.9', SSHDECK_LOGDIR: tmp },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await new Promise((r) => coreProc.once('message', r));
  const peer = new Peer(net.connect(sock));
  await peer.call('hello', { token });
  const host = { id: 'h1', name: 'nosftp', host: '127.0.0.1', port: sshd.port, username: 'tester', auth: 'password', password: 'secret' };
  await peer.call('config.set', { config: { hosts: [host], tunnels: [], knownHosts: { [`127.0.0.1:${sshd.port}`]: sshd.hostKey }, remotes: [] } });
  const call = (m, prm) => peer.call(m, { hostId: 'h1', ...prm });
  const waitJob = async (id, ms = 90000) => {
    const t0 = Date.now();
    for (;;) {
      const j = (await peer.call('state.get', {})).jobs.find((x) => x.id === id);
      if (!j || j.status !== 'running' || Date.now() - t0 > ms) return j;
      await sleep(150);
    }
  };

  console.log(`file page without SFTP (${WIN ? 'Windows: PowerShell + port forward' : 'POSIX sh'})`);
  let err = '';
  const H = await call('sftp.home', {});
  ok(same(H, shown(home)), 'home directory', `${H} vs ${shown(home)}`);
  const l = await call('sftp.list', { path: '' });
  const P = l.path;
  ok(l.via === 'exec' && same(P, shown(home)), 'list goes through commands', JSON.stringify({ via: l.via, path: P }));
  const by = Object.fromEntries(l.entries.map((e) => [e.name, e]));
  const readme = fs.statSync(path.join(home, 'README.md'));
  ok(by.projects?.type === 'd' && by['README.md']?.type === 'f' && by['README.md'].size === readme.size && by['data.bin']?.size === 300 * 1024, 'types and sizes', JSON.stringify([by.projects, by['README.md']]));
  ok(Math.abs(by['README.md'].mtime - Math.floor(readme.mtimeMs / 1000)) <= 2 && (by['README.md'].mode & 0o600) === 0o600, 'time and permissions', JSON.stringify(by['README.md']));
  ok(odd.every((n) => by[n]), 'names with spaces, quotes, $ and Chinese', JSON.stringify(Object.keys(by)));
  ok(by['.bashrc'], 'hidden files are listed');
  ok(by.plink?.type === 'l' && by.plink.target === 'd', 'link to a folder', JSON.stringify(by.plink));
  if (!WIN) ok(by.broken?.type === 'l' && by.broken.target === null, 'broken link', JSON.stringify(by.broken));
  // folder item counts and sizes, counted on the server
  fs.mkdirSync(path.join(home, 'empty-dir'));
  const cnt = await call('sftp.counts', { path: P });
  ok(cnt.projects === fs.readdirSync(path.join(home, 'projects')).length && cnt[odd[3]] === 1 && cnt.plink === cnt.projects && cnt['README.md'] === undefined, 'folder item counts through commands', JSON.stringify(cnt));
  ok(cnt['empty-dir'] === 0, 'an empty folder counts 0 items', JSON.stringify(cnt));
  const walk = (d) => { const r = { bytes: 0, files: 0, dirs: 0 }; for (const n of fs.readdirSync(d)) { const q = path.join(d, n); const st = fs.lstatSync(q); if (st.isDirectory()) { const x = walk(q); r.bytes += x.bytes; r.files += x.files; r.dirs += x.dirs + 1; } else { r.bytes += st.size; r.files++; } } return r; };
  fs.writeFileSync(path.join(home, 'projects', 'demo', 'big.dat'), Buffer.alloc(1234567, 1));
  const want = walk(path.join(home, 'projects'));
  const du = await call('sftp.du', { path: `${P}/projects` });
  ok(du.via === 'exec' && du.bytes === want.bytes && du.files === want.files && du.dirs === want.dirs, 'folder size through commands', JSON.stringify({ du, want }));
  const duLink = await call('sftp.du', { path: `${P}/plink` });
  ok(duLink.bytes === du.bytes && duLink.files === du.files && duLink.dirs === du.dirs, 'size of a folder link is the size of its folder', JSON.stringify({ duLink, du }));
  const du1 = await call('sftp.du', { path: `${P}/README.md` });
  ok(du1.bytes === readme.size && du1.files === 1, 'size of a single file', JSON.stringify(du1));
  err = '';
  await call('sftp.du', { path: `${P}/nope` }).catch((e) => { err = e.message; });
  ok(/不存在/.test(err), 'size: missing folder reported', err);
  fs.unlinkSync(path.join(home, 'projects', 'demo', 'big.dat'));
  const sub = await call('sftp.list', { path: `${P}/${odd[3]}` });
  ok(sub.entries.length === 1 && sub.entries[0].name === '说明.md' && same(sub.path, `${P}/${odd[3]}`), 'list a folder with a Chinese name', JSON.stringify(sub));
  err = '';
  await call('sftp.list', { path: `${P}/nope` }).catch((e) => { err = e.message; });
  ok(/不存在/.test(err), 'missing folder reported', err);
  if (WIN) {
    const root = await call('sftp.list', { path: '/' });
    ok(root.path === '/' && root.entries.some((e) => /^[A-Z]:$/.test(e.name) && e.type === 'd'), '/ lists the drives', JSON.stringify(root.entries.map((e) => e.name)));
  }

  const txt = await call('sftp.readText', { path: `${P}/${odd[3]}/说明.md` });
  ok(txt === '中文内容\n', 'preview text', JSON.stringify(txt));
  // typographic quotes end a PowerShell string as well
  const { psq } = require('../src/core/rexec');
  ok(psq('it’s ‘x’') === '\'it’’s ‘‘x’’\'', 'PowerShell quoting doubles typographic quotes', psq('it’s ‘x’'));
  const tq = 'Bob’s ‘notes’+’x.txt';
  fs.writeFileSync(path.join(home, tq), 'curly');
  err = '';
  const tqText = await call('sftp.readText', { path: `${P}/${tq}` }).catch((e) => { err = e.message; });
  ok(tqText === 'curly', 'preview a name with typographic quotes', err || JSON.stringify(tqText));
  err = '';
  await call('sftp.rename', { from: `${P}/${tq}`, to: `${P}/${tq}.bak` }).catch((e) => { err = e.message; });
  ok(!err && fs.existsSync(path.join(home, `${tq}.bak`)) && !fs.existsSync(path.join(home, tq)), 'rename a name with typographic quotes', err);
  err = '';
  await call('sftp.readText', { path: `${P}/big.txt` }).catch((e) => { err = e.message; });
  ok(/文件过大/.test(err), 'preview refuses big files', err);

  const nd = `${P}/新建 文件夹`;
  await call('sftp.mkdir', { path: nd });
  ok(fs.statSync(path.join(home, '新建 文件夹')).isDirectory(), 'new folder');
  err = '';
  await call('sftp.mkdir', { path: nd }).catch((e) => { err = e.message; });
  ok(/已存在/.test(err), 'new folder: already exists', err);
  await call('sftp.rename', { from: `${P}/${odd[1]}`, to: `${P}/renamed's 名.txt` });
  ok(!fs.existsSync(path.join(home, odd[1])) && fs.readFileSync(path.join(home, "renamed's 名.txt"), 'utf8') === 'quote', 'rename');
  err = '';
  await call('sftp.rename', { from: `${P}/${odd[0]}`, to: `${P}/README.md` }).catch((e) => { err = e.message; });
  ok(/已存在/.test(err) && fs.readFileSync(path.join(home, 'README.md'), 'utf8').startsWith('# fake'), 'rename onto an existing file is refused', err);

  // upload a folder: binary, nested, odd names
  const src = path.join(tmp, 'src 上传');
  fs.mkdirSync(path.join(src, '子目录'), { recursive: true });
  fs.writeFileSync(path.join(src, 'a.bin'), crypto.randomBytes(3 * 1024 * 1024 + 17));
  fs.writeFileSync(path.join(src, '子目录', "b'.txt"), 'beta');
  fs.writeFileSync(path.join(src, 'empty.txt'), '');
  let job = await waitJob((await call('sftp.upload', { paths: [src], remoteDir: nd })).id);
  const up = path.join(home, '新建 文件夹', 'src 上传');
  ok(job && job.status === 'done' && job.files === 3 && job.done === job.total && sameFile(path.join(src, 'a.bin'), path.join(up, 'a.bin'))
    && sameFile(path.join(src, '子目录', "b'.txt"), path.join(up, '子目录', "b'.txt")) && fs.statSync(path.join(up, 'empty.txt')).size === 0, 'upload a folder', JSON.stringify(job));

  const dl = path.join(tmp, 'dl');
  fs.mkdirSync(dl);
  job = await waitJob((await call('sftp.download', { paths: [`${nd}/src 上传`, `${P}/data.bin`, `${P}/plink`], localDir: dl })).id);
  ok(job && job.status === 'done' && sameFile(path.join(src, 'a.bin'), path.join(dl, 'src 上传', 'a.bin')) && sameFile(path.join(src, '子目录', "b'.txt"), path.join(dl, 'src 上传', '子目录', "b'.txt"))
    && fs.statSync(path.join(dl, 'data.bin')).size === 300 * 1024 && fs.statSync(path.join(dl, 'src 上传', 'empty.txt')).size === 0, 'download a folder and a file', JSON.stringify(job));
  ok(sameFile(path.join(home, 'projects', 'demo', 'main.py'), path.join(dl, 'plink', 'demo', 'main.py')), 'download follows a folder link');

  // deleting a link removes the link, not what it points at
  await call('sftp.remove', { paths: [`${P}/plink`] });
  ok(!fs.existsSync(path.join(home, 'plink')) && fs.existsSync(path.join(home, 'projects', 'demo', 'main.py')), 'delete a folder link keeps its target');
  await call('sftp.remove', { paths: [nd, `${P}/${odd[2]}`] });
  ok(!fs.existsSync(path.join(home, '新建 文件夹')) && !fs.existsSync(path.join(home, odd[2])), 'delete a folder tree and a file');
  err = '';
  await call('sftp.remove', { paths: [`${P}/nope`] }).catch((e) => { err = e.message; });
  ok(/不存在/.test(err), 'delete: missing file reported', err);

  // a server that refuses the SFTP subsystem outright
  const s2 = await startFakeSshd({ execReal: true, sftp: false, sftpRoot: sshd.sftpRoot });
  await peer.call('config.set', { config: { hosts: [host, { ...host, id: 'h2', port: s2.port }], tunnels: [], knownHosts: { [`127.0.0.1:${sshd.port}`]: sshd.hostKey, [`127.0.0.1:${s2.port}`]: s2.hostKey }, remotes: [] } });
  const l2 = await peer.call('sftp.list', { hostId: 'h2', path: '' });
  ok(l2.via === 'exec' && l2.entries.some((e) => e.name === 'README.md'), 'subsystem refused: still lists', JSON.stringify({ via: l2.via, n: l2.entries.length }));
  s2.close();

  await peer.call('core.shutdown');
  await new Promise((r) => coreProc.once('exit', r));
  sshd.close();

  console.log('folder sizes: commands first, SFTP as the fallback (stub connection)');
  {
    const { Files } = require('../src/core/sftp');
    // du (mode): 'ok' | 'fail' (a tool missing there) | 'timeout'; detect: false = commands refused
    const conn = (mode, detect = true) => {
      const c = { id: 'x', client: { _remoteVer: 'SSH-2.0-OpenSSH_9.6' }, scripts: [], unref() {} };
      c.sftp = async () => ({
        stat: (t, cb) => cb(null, { mode: 0o040755, size: 0 }),
        lstat: (t, cb) => cb(null, { mode: 0o040755, size: 0 }),
        readdir: (d, cb) => cb(null, d === '/srv' ? [{ filename: 'a', attrs: { mode: 0o100644, size: 5 } }] : []),
      });
      const isDu = (script) => /printf "S /.test(script);
      c.exec = async (cmd) => {
        const m = cmd.match(/printf %s (\S+) \|/);
        const script = m ? Buffer.from(m[1], 'base64').toString() : cmd;
        c.scripts.push(/SDPOSIX/.test(script) ? 'detect' : isDu(script) ? 'du' : 'other');
        await sleep(50);
        if (/SDPOSIX/.test(script)) return detect ? { code: 0, stdout: 'SDPOSIX\n', stderr: '' } : { code: 1, stdout: '', stderr: 'This service allows sftp connections only.' };
        if (!isDu(script)) return { code: 1, stdout: '', stderr: '' };
        if (mode === 'timeout') return { code: null, stdout: '', stderr: '', truncated: true, timedOut: true };
        if (mode === 'fail') return { code: 127, stdout: '', stderr: 'sh: find: not found' };
        return { code: 0, stdout: 'S 10 2\nD 3\n', stderr: '' };
      };
      return c;
    };
    const files = (c) => new Files({ pool: { acquire: async () => c }, host: () => null, activity: null });
    let c = conn('ok');
    const [d1, d2] = await Promise.all([files(c).du('h', '/srv'), files(c).du('h', '/srv/x')]);
    ok(d1.via === 'exec' && d2.via === 'exec' && c.scripts.filter((s) => s === 'detect').length === 1, 'the system is detected once, also for calls made meanwhile', JSON.stringify(c.scripts));
    c = conn('fail');
    const f1 = await files(c).du('h', '/srv');
    const f2 = await files(c).du('h', '/srv');
    ok(f1.via === 'sftp' && f1.bytes === 5 && f2.via === 'sftp' && c.scripts.filter((s) => s === 'du').length === 2 && !c._noExecFs, 'a failing size command falls back to SFTP that once', JSON.stringify({ f1, scripts: c.scripts }));
    c = conn('timeout');
    err = '';
    await files(c).du('h', '/srv').catch((e) => { err = e.message; });
    ok(/超时/.test(err) && !c._noExecFs, 'a size command that times out is reported, commands stay in use', JSON.stringify({ err, no: c._noExecFs }));
    c = conn('ok', false);
    const r1 = await files(c).du('h', '/srv');
    await files(c).du('h', '/srv');
    ok(r1.via === 'sftp' && c._noExecFs && c.scripts.filter((s) => s === 'detect').length === 1, 'commands refused: SFTP from then on', JSON.stringify(c.scripts));
  }
  finished = true;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

process.on('exit', (code) => { if (!finished && code === 0) { console.log('files-test: stopped before the end'); process.exitCode = 1; } });
main().catch((e) => { console.error(e); if (coreProc) coreProc.kill(); process.exit(1); });
