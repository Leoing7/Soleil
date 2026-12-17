'use strict';
// Minimal SSH server for tests: password auth, shell (echo), exec, direct-tcpip (-L/-D),
// tcpip-forward (-R) and an SFTP subsystem backed by a temp directory (or a broken / missing one). Listens on 127.0.0.1 only.
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');
const { Server, utils } = require('ssh2');
const { mkTmp } = require('./tmp');
const { seedWave7 } = require('./stage2-command-fixtures');

const HOME = '/home/tester';

// SFTP server over a real directory: virtual "/" maps to `root`. With realPaths the paths are this
// computer's own (home = the fake home), so SFTP and exec commands see the same names.
function attachSftp(sftp, root, opts = {}) {
  const { realPaths = false } = opts;
  const { STATUS_CODE, flagsToString } = utils.sftp;
  const handles = new Map();
  let seq = 0;
  const HOME_ = realPaths ? path.join(root, HOME) : HOME;
  const real = (p) => {
    if (process.platform === 'win32' && /^\/?[A-Za-z]:[\\/]/.test(p)) {
      const local = path.resolve(p.replace(/^\/(?=[A-Za-z]:)/,''));
      const rel = path.relative(root,local);
      if (rel === '..' || rel.startsWith('..'+path.sep) || path.isAbsolute(rel)) throw Object.assign(new Error('Outside fixture'),{code:'EACCES'});
      return local;
    }
    return realPaths ? path.posix.resolve(HOME_,p || '.') : path.join(root,path.posix.resolve(HOME,p || '.'));
  };
  const attrsOf = (st) => ({ mode: st.mode, uid: st.uid, gid: st.gid, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) });
  const newHandle = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(++seq); handles.set(seq, v); return b; };
  const getHandle = (b) => (b.length === 4 ? handles.get(b.readUInt32BE(0)) : undefined);
  const fail = (id, err) => sftp.status(id, err && err.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE
    : err && (err.code === 'EACCES' || err.code === 'EPERM') ? STATUS_CODE.PERMISSION_DENIED : STATUS_CODE.FAILURE);
  const run = (id, fn) => { try { fn(); } catch (err) { fail(id, err); } };
  const okStatus = (id) => sftp.status(id, STATUS_CODE.OK);

  sftp.on('REALPATH', (id, p) => run(id, () => {
    const v = path.posix.resolve(HOME_, p || '.');
    fs.statSync(real(v));
    sftp.name(id, [{ filename: v, longname: v, attrs: {} }]);
  }));
  sftp.on('STAT', (id, p) => run(id, () => sftp.attrs(id, attrsOf(fs.statSync(real(p))))));
  sftp.on('LSTAT', (id, p) => run(id, () => sftp.attrs(id, attrsOf(fs.lstatSync(real(p))))));
  sftp.on('OPENDIR', (id, p) => run(id, () => {
    const dir = real(p);
    if (!fs.statSync(dir).isDirectory()) throw Object.assign(new Error('not dir'), { code: 'ENOTDIR' });
    sftp.handle(id, newHandle({ dir, offset: 0 }));
  }));
  sftp.on('READDIR', (id, hb) => run(id, () => {
    const hd = getHandle(hb);
    if (!hd || !hd.dir) return sftp.status(id, STATUS_CODE.FAILURE);
    // Keep each NAME response within ssh2's packet limit, including the large GUI fixture.
    hd.names ??= fs.readdirSync(hd.dir);
    const page = hd.names.slice(hd.offset, hd.offset + 256);
    hd.offset += page.length;
    const names = page.map((n) => ({ filename: n, longname: n, attrs: attrsOf(fs.lstatSync(path.join(hd.dir, n))) }));
    return names.length ? sftp.name(id, names) : sftp.status(id, STATUS_CODE.EOF);
  }));
  sftp.on('OPEN', (id, p, flags) => run(id, () => sftp.handle(id, newHandle({ fd: fs.openSync(real(p), flagsToString(flags)) }))));
  sftp.on('READ', (id, hb, offset, length) => run(id, () => {
    const hd = getHandle(hb);
    if (!hd || hd.fd === undefined) return sftp.status(id, STATUS_CODE.FAILURE);
    const buf = Buffer.alloc(length);
    const n = fs.readSync(hd.fd, buf, 0, length, offset);
    const reply = () => { try { if (n) sftp.data(id, buf.subarray(0, n)); else sftp.status(id, STATUS_CODE.EOF); } catch {} };
    if (opts.slow && opts.slow()) setTimeout(reply, opts.slow()); else reply();
    return undefined;
  }));
  sftp.on('WRITE', (id, hb, offset, data) => run(id, () => {
    const hd = getHandle(hb);
    if (!hd || hd.fd === undefined) return sftp.status(id, STATUS_CODE.FAILURE);
    fs.writeSync(hd.fd, data, 0, data.length, offset);
    return okStatus(id);
  }));
  sftp.on('FSTAT', (id, hb) => run(id, () => {
    const hd = getHandle(hb);
    if (!hd || hd.fd === undefined) return sftp.status(id, STATUS_CODE.FAILURE);
    return sftp.attrs(id, attrsOf(fs.fstatSync(hd.fd)));
  }));
  sftp.on('CLOSE', (id, hb) => run(id, () => {
    const hd = getHandle(hb);
    if (!hd) return sftp.status(id, STATUS_CODE.FAILURE);
    if (hd.fd !== undefined) fs.closeSync(hd.fd);
    handles.delete(hb.readUInt32BE(0));
    return okStatus(id);
  }));
  // permissions and modification times (folder sync, chmod)
  const apply = (target, a, fd) => {
    if (a && a.mode != null && process.platform !== 'win32') (fd ? fs.fchmodSync : fs.chmodSync)(target, a.mode & 0o7777);
    if (a && a.mtime != null) (fd ? fs.futimesSync : fs.utimesSync)(target, a.atime != null ? a.atime : a.mtime, a.mtime);
  };
  sftp.on('SETSTAT', (id, p, a) => run(id, () => { apply(real(p), a, false); okStatus(id); }));
  sftp.on('FSETSTAT', (id, hb, a) => run(id, () => {
    const hd = getHandle(hb);
    if (hd && hd.fd !== undefined) { if (a?.size !== undefined) fs.ftruncateSync(hd.fd, a.size); apply(hd.fd, a, true); }
    okStatus(id);
  }));
  sftp.on('MKDIR', (id, p) => run(id, () => { fs.mkdirSync(real(p)); okStatus(id); }));
  sftp.on('RMDIR', (id, p) => run(id, () => { fs.rmdirSync(real(p)); okStatus(id); }));
  sftp.on('REMOVE', (id, p) => run(id, () => { fs.unlinkSync(real(p)); okStatus(id); }));
  sftp.on('RENAME', (id, a, b) => run(id, () => { fs.renameSync(real(a), real(b)); okStatus(id); }));
}

function makeSftpRoot(tmpDir) {
  const root = mkTmp('sftp', tmpDir);
  const home = path.join(root, HOME);
  fs.mkdirSync(path.join(home, 'projects', 'demo'), { recursive: true });
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, 'README.md'), '# fake sshd\n\nThis is a test home directory.\n');
  fs.writeFileSync(path.join(home, '.bashrc'), 'export PS1="$ "\n');
  fs.writeFileSync(path.join(home, 'projects', 'demo', 'main.py'), 'print("hello from fake sshd")\n');
  fs.writeFileSync(path.join(home, 'data.bin'), Buffer.alloc(300 * 1024, 7));
  return root;
}

// execReal: run exec requests for real with `sh -c` inside the fake home (HOME points there and
// `crontab` is a stub that writes $HOME/.crontab). Used by the remote-machine tests only.
// On Windows the commands run through cmd.exe like Windows' own OpenSSH does, with USERPROFILE
// pointing at the fake home.
function realExecEnv(sftpRoot) {
  const home = path.join(sftpRoot, HOME);
  if (process.platform === 'win32') {
    // %ProgramData% too: the key installer writes administrators_authorized_keys there for admins
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'programdata'));
    return { home, env: { ...env, USERPROFILE: home, HOME: home, ProgramData: path.join(sftpRoot, 'ProgramData') } };
  }
  const bin = path.join(sftpRoot, 'stub-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'crontab'), `#!/bin/sh
F="$HOME/.crontab"
if [ "$1" = "-l" ]; then [ -f "$F" ] || { echo "no crontab for tester" >&2; exit 1; }; cat "$F"; exit 0; fi
cat "$1" > "$F"
`, { mode: 0o755 });
  return { home, env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, USER: process.env.USER || 'tester', LANG: 'C.UTF-8' } };
}

// The text of a command sent as an encoded script (rexec.js shScript / psScript), else the command.
function scriptText(cmd) {
  const sh = /^printf %s (\S+) \| base64 -d \| sh$/.exec(cmd);
  if (sh) return Buffer.from(sh[1], 'base64').toString('utf8');
  const ps = /-EncodedCommand (\S+)$/.exec(cmd);
  if (!ps) return cmd;
  const text = Buffer.from(ps[1], 'base64').toString('utf16le');
  // a long script travels gzipped (rexec.js psScript)
  const z = /GZipStream/.test(text) && /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(text);
  return z ? require('zlib').gunzipSync(Buffer.from(z[1], 'base64')).toString('utf8') : text;
}

// Public keys the fake home accepts: ~/.ssh/authorized_keys, and on Windows the administrators'
// file under the fake %ProgramData%.
function authorizedKeys(sftpRoot) {
  const out = [];
  for (const f of [path.join(sftpRoot, HOME, '.ssh', 'authorized_keys'), path.join(sftpRoot, 'ProgramData', 'ssh', 'administrators_authorized_keys')]) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const l of text.split(/\r?\n/)) {
      const k = l.trim() ? utils.parseKey(l.trim()) : null;
      if (k && !(k instanceof Error)) out.push(Array.isArray(k) ? k[0] : k);
    }
  }
  return out;
}

function fakeHostKey() {
  // ssh2 can occasionally generate a malformed OpenSSH encoding for a random test key.
  for (let attempt = 0; attempt < 3; attempt++) {
    const pair = utils.generateKeyPairSync('ed25519');
    const parsed = utils.parseKey(pair.private);
    if (!(parsed instanceof Error)) return { privateKey: pair.private, publicKey: parsed.getPublicSSH() };
    if (parsed.message !== 'Malformed OpenSSH private key') throw parsed;
  }
  throw new Error('Could not generate a valid fake SSH host key');
}

// sftp: true (default) | 'exit1' (the subsystem starts and exits with 1, like a missing or blocked
// sftp-server) | false (subsystem request refused). pubkey: also accept the keys installed in the
// fake home (see authorizedKeys).
function startFakeSshd({ user = 'tester', password = 'secret', tmpDir, sftpRoot = makeSftpRoot(tmpDir), execReal = false, sftp = true, sudoPassword, suPasswords, pubkey = false, realPaths = false, wave7 = null, fixture } = {}) {
  if (wave7 && (!execReal || process.platform === 'win32')) throw new Error('wave7 fixtures need POSIX exec-real');
  const real = execReal ? realExecEnv(sftpRoot) : null;
  const systemFixtures = wave7 ? seedWave7(sftpRoot, real.home, wave7) : null;
  if (systemFixtures) Object.assign(real.env, systemFixtures.env);
  const { privateKey, publicKey: pub } = fakeHostKey();
  const clients = new Set();
  const ident = real && process.platform === 'win32' ? 'OpenSSH_for_Windows_9.5' : undefined;
  let refusing = false;
  let slowMs = 0;
  const server = new Server({ hostKeys: [privateKey], ident }, (client) => {
    if (refusing) { client.on('error', () => {}); setImmediate(() => client.end()); return; }
    clients.add(client);
    client.setNoDelay(true); // without it every request waits on a delayed ACK on Linux (40 ms)
    client.on('close', () => clients.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      const keysAllowed = pubkey || fixture?.publicKey;
      const methods = keysAllowed ? ['publickey', 'password', 'keyboard-interactive'] : ['password', 'keyboard-interactive'];
      if (ctx.method === 'password' && ctx.username === user && ctx.password === password) ctx.accept();
      else if (ctx.method === 'keyboard-interactive' && ctx.username === user) {
        ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => (answers[0] === password ? ctx.accept() : ctx.reject()));
      } else if (keysAllowed && ctx.method === 'publickey' && ctx.username === user) {
        const keys = fixture?.publicKey ? [fixture.publicKey] : authorizedKeys(sftpRoot);
        const k = keys.find((x) => x.getPublicSSH().equals(ctx.key.data));
        if (!k) ctx.reject(methods);
        else if (!ctx.signature) ctx.accept(); // "this key would do": the client signs next
        else if (k.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) ctx.accept();
        else ctx.reject(methods);
      } else ctx.reject(methods);
    });
    client.on('ready', () => {
      const forwards = new Map();
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (a) => a && a());
        session.on('window-change', (a) => a && a());
        session.on('env', (a) => a && a());
        if (sftp === true) session.on('sftp', (a) => attachSftp(a(), sftpRoot, { realPaths, slow: () => slowMs }));
        else if (sftp === 'exit1') session.on('subsystem', (a) => { const ch = a(); ch.exit(1); ch.end(); });
        // an echo shell; "sudo -i" and "su [-] [user]" ask for a password (not echoed) like the
        // real thing. The answer is checked only against the passwords given (sudoPassword for
        // sudo, suPasswords[user] for su); sudo asks three times, like sudo.
        session.on('shell', (a) => {
          const s = a();
          if (fixture?.shell) { fixture.shell(s); return; }
          s.write('welcome to fake sshd\r\n');
          let line = '';
          let pw = null;
          let answer = '';
          s.on('data', (d) => {
            for (const ch of d.toString('utf8')) {
              if (ch === '\r') {
                const cmd = line;
                line = '';
                if (pw) {
                  const want = pw.kind === 'sudo' ? sudoPassword : suPasswords ? suPasswords[pw.user] ?? null : undefined;
                  const good = want === undefined || answer === want;
                  answer = '';
                  if (good) { s.write(pw.kind === 'sudo' ? '\r\nroot# ' : `\r\n${pw.user}$ `); pw = null; } else if (pw.kind === 'sudo' && ++pw.tries < 3) s.write(`\r\nSorry, try again.\r\n[sudo] password for ${user}: `);
                  else { s.write(pw.kind === 'sudo' ? '\r\nsudo: 3 incorrect password attempts\r\n$ ' : '\r\nsu: Authentication failure\r\n$ '); pw = null; }
                } else if (cmd === 'sudo -i') { s.write(`\r\n[sudo] password for ${user}: `); pw = { kind: 'sudo', tries: 0 }; } else if (/^su(\s|$)/.test(cmd)) {
                  s.write('\r\nPassword: ');
                  pw = { kind: 'su', user: cmd.split(/\s+/).slice(1).filter((w) => !w.startsWith('-'))[0] || 'root' };
                } else s.write('\r');
              } else if (ch === '\u0015') { line = ''; answer = ''; } // Ctrl-U clears the line
              else if (pw) answer += ch;
              else { s.write(ch); line += ch; }
            }
          });
        });
        session.on('exec', (a, _r, info) => {
          const s = a();
          if (fixture?.exec?.(s, scriptText(info.command))) return;
          if (real) {
            const child = process.platform === 'win32'
              ? spawn(info.command, { shell: true, cwd: real.home, env: real.env, windowsHide: true })
              : spawn('sh', ['-c', info.command], { cwd: real.home, env: real.env });
            s.pipe(child.stdin);
            child.stdout.pipe(s, { end: false });
            child.stderr.pipe(s.stderr, { end: false });
            child.stdin.on('error', () => {});
            child.on('close', (code) => { try { s.exit(code === null ? 1 : code); s.end(); } catch {} });
            s.on('close', () => { try { child.stdin.end(); } catch {} });
            return;
          }
          if (/authorized_keys/.test(scriptText(info.command))) s.write('SSHDECK_ADDED\n');
          else s.write(`ran:${info.command}\n`);
          s.exit(0);
          s.end();
        });
      });
      client.on('tcpip', (accept, reject, info) => {
        if (fixture?.allowForward && !fixture.allowForward(info)) { reject(); return; }
        const sock = net.connect(info.destPort, info.destIP);
        sock.once('connect', () => { const ch = accept(); ch.pipe(sock).pipe(ch); ch.on('error', () => {}); });
        sock.once('error', () => reject());
      });
      client.on('request', (accept, reject, name, info) => {
        if (name === 'tcpip-forward') {
          let port;
          const srv = net.createServer((s) => {
            client.forwardOut(info.bindAddr, port, s.remoteAddress, s.remotePort, (err, ch) => {
              if (err) { s.destroy(); return; }
              ch.on('error', () => {});
              s.on('error', () => {});
              ch.pipe(s).pipe(ch);
            });
          });
          srv.once('error', () => reject && reject());
          srv.listen(info.bindPort, '127.0.0.1', () => {
            port = srv.address().port;
            forwards.set(port, srv);
            accept && accept(port);
          });
        } else if (name === 'cancel-tcpip-forward') {
          const srv = forwards.get(info.bindPort);
          if (srv) { srv.close(); forwards.delete(info.bindPort); }
          accept && accept();
        } else reject && reject();
      });
      client.on('close', () => { for (const s of forwards.values()) s.close(); });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        hostKey: { type: 'ssh-ed25519', key: pub.toString('base64') },
        sftpRoot,
        home: HOME,
        ...(systemFixtures ? { wave7: systemFixtures } : {}),
        dropAll: () => { for (const c of clients) c.end(); },
        // new connections are closed right away while on (a server that went away)
        refuse: (on) => { refusing = !!on; },
        // each SFTP read answered this much later (a slow link)
        slowReads: (ms) => { slowMs = ms || 0; },
        close: () => { for (const c of clients) c.end(); server.close(); },
      });
    });
  });
}

// Stop a remote core that a test deployed into the fake home (it outlives the test otherwise:
// detached on Unix, started through WMI on Windows).
function stopDeployedCore(deck) {
  try {
    if (process.platform === 'win32') {
      const ps = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*${deck.replace(/'/g, "''")}\\*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', timeout: 60000 });
    } else if (fs.existsSync(path.join(deck, 'run.sh'))) {
      execFileSync('sh', [path.join(deck, 'run.sh'), 'stop'], { stdio: 'ignore', timeout: 30000 });
    }
  } catch {}
}

module.exports = { startFakeSshd, stopDeployedCore };
