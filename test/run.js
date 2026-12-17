'use strict';
// End-to-end test of the core against a local fake sshd. Run: node test/run.js
const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fork } = require('child_process');
const { pathToFileURL } = require('node:url');
const { Peer } = require('../src/shared/rpc');
const { startFakeSshd } = require('./fake-sshd');

let failed = 0;
let passed = 0;
function ok(cond, name, extra) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

function echoServer() {
  return new Promise((r) => { const s = net.createServer((c) => c.pipe(c)); s.listen(0, '127.0.0.1', () => r(s)); });
}
function httpServer() {
  return new Promise((r) => {
    const s = http.createServer((req, res) => res.end(`hello-http ${req.method} ${req.url} host=${req.headers.host}`));
    s.listen(0, '127.0.0.1', () => r(s));
  });
}

function readSome(sock, n, timeout = 5000) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => { cleanup(); reject(new Error(`timeout, got ${buf.length} bytes: ${buf.toString('hex')}`)); }, timeout);
    const onData = (d) => { buf = Buffer.concat([buf, d]); if (buf.length >= n) { cleanup(); resolve(buf); } };
    const onEnd = () => { cleanup(); resolve(buf); };
    const cleanup = () => { clearTimeout(t); sock.removeListener('data', onData); sock.removeListener('end', onEnd); };
    sock.on('data', onData);
    sock.on('end', onEnd);
  });
}
function connect(port) {
  return new Promise((res, rej) => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => res(s)); s.once('error', rej); });
}
async function roundtrip(sock, msg) {
  sock.write(msg);
  const b = await readSome(sock, Buffer.byteLength(msg));
  return b.toString();
}
async function socks5(port, host, dport, auth) {
  const s = await connect(port);
  s.write(Buffer.from(auth ? [5, 1, 2] : [5, 1, 0]));
  const g = await readSome(s, 2);
  if (g[1] === 0xff) { s.destroy(); throw new Error('no acceptable method'); }
  if (auth) {
    const u = Buffer.from(auth[0]); const p = Buffer.from(auth[1]);
    s.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
    const a = await readSome(s, 2);
    if (a[1] !== 0) { s.destroy(); throw new Error('auth rejected'); }
  }
  const h = Buffer.from(host);
  const pb = Buffer.alloc(2); pb.writeUInt16BE(dport);
  s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, pb]));
  const r = await readSome(s, 10);
  if (r[1] !== 0) { s.destroy(); throw new Error(`socks reply ${r[1]}`); }
  return s;
}
async function socks4a(port, host, dport) {
  const s = await connect(port);
  const pb = Buffer.alloc(2); pb.writeUInt16BE(dport);
  s.write(Buffer.concat([Buffer.from([4, 1]), pb, Buffer.from([0, 0, 0, 1]), Buffer.from('u\0'), Buffer.from(host + '\0')]));
  const r = await readSome(s, 8);
  if (r[1] !== 0x5a) { s.destroy(); throw new Error(`socks4 reply ${r[1]}`); }
  return s;
}
async function httpConnect(port, host, dport) {
  const s = await connect(port);
  s.write(`CONNECT ${host}:${dport} HTTP/1.1\r\nHost: ${host}:${dport}\r\n\r\n`);
  const r = (await readSome(s, 12)).toString();
  if (!/^HTTP\/1\.1 200/.test(r)) { s.destroy(); throw new Error(r); }
  const end = r.indexOf('\r\n\r\n');
  if (end < 0) await readSome(s, 1);
  return s;
}
async function httpGet(port, url) {
  const s = await connect(port);
  s.write(`GET ${url} HTTP/1.1\r\nHost: x\r\nProxy-Connection: keep-alive\r\n\r\n`);
  const r = await readSome(s, 1 << 20, 5000).catch((e) => Buffer.from(String(e)));
  s.destroy();
  return r.toString();
}

let coreProc = null;
async function main() {
  const tmp = require('./tmp').mkTmp('test');
  const sshd = await startFakeSshd();
  const echo = await echoServer();
  const web = await httpServer();
  const echoPort = echo.address().port;
  const webPort = web.address().port;
  const token = crypto.randomBytes(16).toString('hex');
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\sshdeck-test-${process.pid}` : path.join(tmp, 'core.sock');

  console.log(`fake sshd :${sshd.port}  echo :${echoPort}  http :${webPort}`);
  const core = coreProc = fork(path.join(__dirname, '..', 'src', 'core', 'index.js'), [], {
    env: { ...process.env, SSHDECK_SOCK: sock, SSHDECK_TOKEN: token, SSHDECK_BUILD: 'test', SSHDECK_LOGDIR: tmp },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await new Promise((r) => core.once('message', r));
  const peer = new Peer(net.connect(sock));
  const events = [];
  peer.on('event', (e, d) => events.push([e, d]));
  const hello = await peer.call('hello', { token });
  ok(hello.build === 'test', 'hello / token auth');

  const [pL, pD, pDa] = [await freePort(), await freePort(), await freePort()];
  const host = { id: 'h1', name: 'fake', host: '127.0.0.1', port: sshd.port, username: 'tester', auth: 'password', password: 'secret' };
  const knownHosts = { [`127.0.0.1:${sshd.port}`]: sshd.hostKey };
  const tunnels = [
    { id: 'L', name: 'local', hostId: 'h1', type: 'local', bindPort: pL, destHost: '127.0.0.1', destPort: echoPort, autoStart: true },
    { id: 'D', name: 'dyn', hostId: 'h1', type: 'dynamic', bindPort: pD, proxyMode: 'mixed', autoStart: true },
    { id: 'Da', name: 'dyn-auth', hostId: 'h1', type: 'dynamic', bindPort: pDa, proxyMode: 'socks5', proxyUser: 'u', proxyPass: 'p' },
    { id: 'R', name: 'remote', hostId: 'h1', type: 'remote', bindHost: '127.0.0.1', bindPort: 0, destHost: '127.0.0.1', destPort: echoPort },
    { id: 'RD', name: 'rdyn', hostId: 'h1', type: 'rdynamic', bindHost: '127.0.0.1', bindPort: 0, proxyMode: 'mixed' },
  ];
  await peer.call('config.set', { config: { hosts: [host], tunnels, knownHosts } });

  const state = () => peer.call('state.get');
  const waitStatus = async (id, status, ms = 8000) => {
    const t0 = Date.now();
    for (;;) {
      const st = (await state()).tunnels.find((t) => t.id === id);
      if (st && st.status === status) return st;
      if (Date.now() - t0 > ms) return st;
      await sleep(100);
    }
  };

  console.log('monitor lifecycle');
  {
    const file = path.join(__dirname, '../src/renderer/js/pages/monitor.js');
    const source = fs.readFileSync(file, 'utf8').replace(/from '(\.[^']+)'/g, (_match, specifier) =>
      'from ' + JSON.stringify(pathToFileURL(path.resolve(path.dirname(file), specifier)).href));
    let release;
    const response = new Promise((resolve) => { release = resolve; });
    let registered;
    globalThis.window = { deck: { async core(method, params) {
      const result = peer.call(method, params);
      if (method !== 'mon.watch') return result;
      registered = result;
      const watch = await result;
      await response;
      return { ...watch, status: 'online' };
    } } };
    try {
      const exposed = source + '\nexport { startWatch, stopWatch };';
      const { startWatch, stopWatch } = await import('data:text/javascript;base64,' + Buffer.from(exposed).toString('base64'));
      const card = { target: 'local', hostId: 'h1', iv: 2, watch: null, status: 'connecting' };
      const pending = startWatch(card);
      const watch = await registered;
      const sampling = await peer.call('mon.interval', { hostId: 'h1', interval: 2 });
      stopWatch(card);
      release();
      const rendered = await pending.then(() => false, () => true);
      const stillSampling = await peer.call('mon.interval', { hostId: 'h1', interval: 2 });
      if (stillSampling) await peer.call('mon.unwatch', { id: watch.id });
      ok(sampling && !stillSampling && !rendered && card.watch === null && card.status === 'connecting',
        'removing a card before watch replies stops its only live sampler without rendering');
    } finally {
      delete globalThis.window;
    }
  }

  console.log('local / dynamic (autoStart)');
  ok((await waitStatus('L', 'running')).status === 'running', 'L autostarted');
  ok((await waitStatus('D', 'running')).status === 'running', 'D autostarted');
  ok((await state()).tunnels.find((t) => t.id === 'R').status === 'stopped', 'R not autostarted');

  let s = await connect(pL);
  ok((await roundtrip(s, 'hello-L')) === 'hello-L', 'ssh -L echo');
  s.destroy();

  s = await socks5(pD, 'localhost', echoPort);
  ok((await roundtrip(s, 'via-socks5')) === 'via-socks5', 'SOCKS5 (domain) echo');
  s.destroy();
  s = await socks4a(pD, '127.0.0.1', echoPort);
  ok((await roundtrip(s, 'via-socks4a')) === 'via-socks4a', 'SOCKS4a echo');
  s.destroy();
  s = await httpConnect(pD, '127.0.0.1', echoPort);
  ok((await roundtrip(s, 'via-connect')) === 'via-connect', 'HTTP CONNECT echo');
  s.destroy();
  let body = await httpGet(pD, `http://127.0.0.1:${webPort}/a?b=1`);
  ok(/hello-http GET \/a\?b=1/.test(body), 'HTTP absolute-URI GET', body.slice(-80));
  body = await httpGet(pD, '/proxy.pac');
  ok(/FindProxyForURL/.test(body) && /SOCKS5 x/.test(body), 'PAC file');
  await socks5(pD, '127.0.0.1', 1).then((x) => { x.destroy(); ok(false, 'SOCKS5 refused port reports failure'); }, () => ok(true, 'SOCKS5 refused port reports failure'));

  console.log('dynamic with auth');
  await peer.call('tunnel.start', { id: 'Da' });
  await socks5(pDa, 'localhost', echoPort).then((x) => { x.destroy(); ok(false, 'SOCKS5 without auth rejected'); }, () => ok(true, 'SOCKS5 without auth rejected'));
  await socks5(pDa, 'localhost', echoPort, ['u', 'bad']).then((x) => { x.destroy(); ok(false, 'SOCKS5 wrong password rejected'); }, () => ok(true, 'SOCKS5 wrong password rejected'));
  s = await socks5(pDa, 'localhost', echoPort, ['u', 'p']);
  ok((await roundtrip(s, 'auth-ok')) === 'auth-ok', 'SOCKS5 user/pass echo');
  s.destroy();

  console.log('remote / reverse proxy');
  const r = await peer.call('tunnel.start', { id: 'R' });
  ok(r.status === 'running' && r.remotePort > 0, 'R running with server-assigned port', JSON.stringify(r));
  s = await connect(r.remotePort);
  ok((await roundtrip(s, 'hello-R')) === 'hello-R', 'ssh -R echo');
  s.destroy();
  const rd = await peer.call('tunnel.start', { id: 'RD' });
  s = await socks5(rd.remotePort, 'localhost', echoPort);
  ok((await roundtrip(s, 'rdyn')) === 'rdyn', 'reverse SOCKS5 proxy echo');
  s.destroy();
  body = await httpGet(rd.remotePort, `http://127.0.0.1:${webPort}/rd`);
  ok(/hello-http GET \/rd/.test(body), 'reverse HTTP proxy GET');

  console.log('terminal / exec / copy-id');
  const term = await peer.call('term.open', { hostId: 'h1', cols: 80, rows: 24 });
  await sleep(200);
  await peer.call('term.write', { sid: term.sid, data: 'echo-me' });
  await sleep(300);
  const out = events.filter(([e, d]) => e === 'term.data' && d.sid === term.sid).map(([, d]) => Buffer.from(d.data, 'base64').toString()).join('');
  ok(/welcome to fake sshd/.test(out) && /echo-me/.test(out), 'terminal shell I/O', JSON.stringify(out));
  const backlog = Buffer.from(await peer.call('term.backlog', { sid: term.sid }), 'base64').toString();
  ok(/echo-me/.test(backlog), 'terminal backlog for re-attach');
  await peer.call('term.resize', { sid: term.sid, cols: 120, rows: 40 });
  // reading from a cursor (MCP terminal tools)
  let tr = await peer.call('term.read', { sid: term.sid });
  ok(/welcome to fake sshd/.test(tr.data) && tr.cursor > 0 && tr.status === 'open', 'term.read whole output', JSON.stringify(tr).slice(0, 120));
  const cur0 = tr.cursor;
  await peer.call('term.write', { sid: term.sid, data: 'after-cursor' });
  await sleep(200);
  tr = await peer.call('term.read', { sid: term.sid, since: cur0 });
  ok(tr.data === 'after-cursor' && tr.cursor === cur0 + 12, 'term.read since a cursor', JSON.stringify(tr));
  const pk = await peer.call('term.read', { sid: term.sid, peek: true });
  ok(pk.cursor === tr.cursor && pk.data === undefined && /after-cursor/.test(pk.screen), 'term.read peek', JSON.stringify(pk));
  tr = await peer.call('term.read', { sid: term.sid, since: 0, max: 5 });
  ok(tr.truncated && tr.data === 'ursor', 'term.read keeps the last max bytes', JSON.stringify(tr));
  await peer.call('term.write', { sid: term.sid, data: '\x15' }); // ^U: forget the half-typed line
  await peer.call('term.close', { sid: term.sid });

  console.log('operation log / login commands');
  const t2 = await peer.call('term.open', { hostId: 'h1', cols: 80, rows: 24 });
  await sleep(200);
  const type = async (data, opts = {}) => { await peer.call('term.write', { sid: t2.sid, data, ...opts }); await sleep(150); };
  await type('ls -la\r');
  await type('whoami\r', { source: 'mcp', agent: 'Test Agent' });
  await type('git sta\t');
  await type('\r');
  await type('sudo -i\r');
  await type('hunter2\r');
  await type('topsecret\r', { source: 'secret' });
  await type('\x1b[?1049h'); // a full-screen program: keys typed in it are not commands
  await type(':wq-in-vim\r');
  await type('\x1b[?1049l');
  await type('echo x\x7fdone\r');
  let acts = await peer.call('activity.list', { kind: 'cmd' });
  const texts = acts.map((x) => x.text);
  ok(acts[acts.length - 1].text === 'ls -la' && acts[acts.length - 1].source === 'user' && acts[acts.length - 1].host === 'fake', 'typed command recorded', JSON.stringify(acts[acts.length - 1]));
  const mcpCmd = acts.find((x) => x.text === 'whoami');
  ok(mcpCmd && mcpCmd.source === 'mcp' && mcpCmd.client === 'Test Agent', 'agent command recorded with its name', JSON.stringify(mcpCmd));
  const tab = acts.find((x) => x.approx);
  ok(tab && /git sta/.test(tab.text), 'Tab completion recorded as approximate', JSON.stringify(acts.map((x) => [x.text, x.approx])));
  ok(texts.includes('sudo -i') && !texts.some((x) => /hunter2|topsecret|wq-in-vim/.test(x)), 'passwords, stored secrets and full-screen keys not recorded', JSON.stringify(texts));
  ok(texts[0] === 'echo done', 'backspace edits applied', texts[0]);
  await peer.call('term.close', { sid: t2.sid });
  // the capture on its own, with a made-up screen line (c.scr)
  const capture = (scr = '$ ') => {
    const { LineCapture } = require('../src/core/activity');
    const c = { got: [], scr };
    const cap = new LineCapture((e) => c.got.push(e.text));
    c.feed = (s, o = {}) => cap.feed(s, { screen: () => c.scr, ...o });
    return c;
  };
  let lc = capture();
  lc.feed('echo 😀\x7fok\r');
  ok(lc.got[0] === 'echo ok', 'Backspace removes a whole emoji', JSON.stringify(lc.got));
  lc = capture('$ sudo -i');
  lc.feed('hun');
  lc.scr = '[sudo] password for tester: ';
  lc.feed('ter2\r');
  ok(!lc.got.length, 'password typed before its prompt appeared not recorded', JSON.stringify(lc.got));
  lc = capture('Password: ');
  lc.feed('\x1b[A');
  lc.feed('pw123\r');
  ok(!lc.got.length, 'Up first, then a password: not recorded', JSON.stringify(lc.got));
  lc = capture();
  lc.feed('s3cr3t-pass\r', { source: 'secret' });
  lc.scr = '$ mysql -u app -ps3cr3t-pass';
  lc.feed('\x1b[A\r');
  ok(lc.got.length === 1 && /mysql -u app/.test(lc.got[0]) && !lc.got[0].includes('s3cr3t-pass'), 'a stored secret recalled from history is masked', JSON.stringify(lc.got));
  // login commands, one after another; a password prompt waits for the user's answer
  await peer.call('config.set', { config: { hosts: [{ ...host, startup: ['echo first', 'sudo -i', 'cd /srv'] }], tunnels, knownHosts } });
  const t3 = await peer.call('term.open', { hostId: 'h1', cols: 80, rows: 24 });
  let st3 = null;
  for (let i = 0; i < 60; i++) { await sleep(100); st3 = (await state()).terms.find((x) => x.sid === t3.sid); if (st3.startup && st3.startup.done === 2) break; }
  await sleep(1200);
  tr = await peer.call('term.read', { sid: t3.sid });
  st3 = (await state()).terms.find((x) => x.sid === t3.sid);
  ok(/echo first\r[\s\S]*sudo -i/.test(tr.data) && !/cd \/srv/.test(tr.data) && st3.startup && st3.startup.done === 2, 'login commands wait at a password prompt', JSON.stringify({ data: tr.data, startup: st3.startup }));
  await peer.call('term.write', { sid: t3.sid, data: 'pw\r' });
  for (let i = 0; i < 40; i++) { await sleep(100); tr = await peer.call('term.read', { sid: t3.sid }); if (/cd \/srv/.test(tr.data)) break; }
  await sleep(700);
  st3 = (await state()).terms.find((x) => x.sid === t3.sid);
  ok(/root# cd \/srv/.test(tr.data) && !st3.startup, 'login commands continue after the password', JSON.stringify({ data: tr.data.slice(-80), startup: st3.startup }));
  acts = await peer.call('activity.list', { kind: 'cmd' });
  ok(acts.filter((x) => x.source === 'startup').map((x) => x.text).join('|') === 'cd /srv|sudo -i|echo first' && !acts.some((x) => x.text === 'pw'), 'login commands recorded, password not', JSON.stringify(acts.slice(0, 4)));
  await peer.call('term.close', { sid: t3.sid });
  // typing before the login commands ran: they are dropped instead of landing in the middle of that line
  const t4 = await peer.call('term.open', { hostId: 'h1', cols: 80, rows: 24 });
  await peer.call('term.write', { sid: t4.sid, data: 'ls -' });
  await sleep(1500);
  tr = await peer.call('term.read', { sid: t4.sid });
  const st4 = (await state()).terms.find((x) => x.sid === t4.sid);
  ok(!/echo first/.test(tr.data) && !st4.startup, 'typing stops the remaining login commands', JSON.stringify({ data: tr.data.slice(-80), startup: st4.startup }));
  await peer.call('term.write', { sid: t4.sid, data: '\x15' });
  await peer.call('term.close', { sid: t4.sid });
  const t5 = await peer.call('term.open', { hostId: 'h1', cols: 80, rows: 24 });
  await peer.call('term.write', { sid: t5.sid, data: '\x1b[?1;2c' }); // the terminal answering a query
  for (let i = 0; i < 30; i++) { await sleep(100); tr = await peer.call('term.read', { sid: t5.sid }); if (/sudo -i/.test(tr.data)) break; }
  ok(/echo first\r[\s\S]*sudo -i/.test(tr.data), 'a terminal reply to a query does not stop them', JSON.stringify(tr.data.slice(-80)));
  await peer.call('term.close', { sid: t5.sid });

  console.log('switching user (sudo / su)');
  const { switchOf, promptUser } = require('../src/core/terminal');
  const sw = (t) => JSON.stringify(switchOf(t));
  ok(sw('sudo -i') === '{"first":"sudo"}' && switchOf('su - leo').su === 'leo' && switchOf("su -c 'apt update' leo").su === 'leo' && switchOf('su').su === 'root'
    && switchOf('cd /x && sudo su - leo').first === 'sudo' && switchOf('cd /x && sudo su - leo').su === 'leo' && switchOf('su $U').su === null
    && switchOf('visudo') === null && switchOf('echo $SUDO_USER') === null && switchOf('tester@box:~$ sudo -i').first === 'sudo',
  'lines that switch user, and to whom', [sw('su - leo'), sw("su -c 'apt update' leo"), sw('su $U'), sw('visudo')].join(' '));
  const sudoSw = { first: 'sudo' };
  ok(promptUser('[sudo] password for tester: ', sudoSw, 'tester', []) === 'tester' && promptUser('[sudo] tester 的密码：', sudoSw, 'tester', []) === 'tester'
    && promptUser('Password: ', { first: 'su', su: 'leo' }, 'tester', ['leo']) === 'leo' && promptUser('Password:', sudoSw, 'tester', []) === 'tester'
    && promptUser('[sudo] password for bob: ', sudoSw, 'tester', ['leo']) === null && promptUser('Enter password: ', sudoSw, 'tester', []) === null
    && promptUser('Password: ', { first: 'su', su: null }, 'tester', ['leo']) === null,
  'whose password a prompt asks for; other programs\' prompts left alone');
  {
    // a session on its own: a bare "Password:" counts only when nothing else was printed first
    const { TermSession } = require('../src/core/terminal');
    const eng = { host: () => ({ id: 'x', name: 'mac', username: 'tester', password: 'login-pw', suAuto: true, suPasswords: { leo: 'leo-pw' } }), hasClients: () => false, activity: null, touchState() {}, emitEvent() {} };
    const sess = new TermSession(eng, { hostId: 'x' });
    const sent = [];
    sess.stream = { write: (b) => sent.push(b.toString()) };
    sess.status = 'open';
    const run = async (cmd, out) => { sess.write(`${cmd}\r`); sess._data(Buffer.from(`${cmd}\r\n${out}`)); await sleep(150); };
    await run('sudo openconnect vpn.example', 'POST https://vpn.example/\r\nConnected to 10.0.0.1:443\r\nPassword: ');
    ok(!sent.some((x) => x.includes('login-pw')), 'a program sudo started asks "Password:" after its own output: nothing typed', JSON.stringify(sent));
    sess._data(Buffer.from('\r\n$ ')); // that program gave up: back at the shell prompt
    await run('sudo -i', 'We trust you have received the usual lecture from the local System\r\nAdministrator.\r\n\r\nPassword: ');
    ok(sent[sent.length - 1] === 'login-pw\r', 'sudo\'s own bare prompt (macOS), after the lecture: login password typed', JSON.stringify(sent));
    // an agent's line arms it only when the user confirmed that very line (allowSwitch)
    sess._data(Buffer.from('\r\n$ '));
    const n0 = sent.length;
    sess.write('sudo -i', 'utf8', { source: 'mcp' });
    sess.write('\r', 'utf8', { source: 'mcp' }); // Enter sent on its own, after the line
    sess._data(Buffer.from('sudo -i\r\n[sudo] password for tester: '));
    await sleep(150);
    ok(!sent.slice(n0).some((x) => x.includes('login-pw')), 'an agent\'s sudo line not confirmed as a whole: nothing typed', JSON.stringify(sent.slice(n0)));
    sess._data(Buffer.from('\r\n$ '));
    sess.write('sudo -i\r', 'utf8', { source: 'mcp', allowSwitch: true });
    sess._data(Buffer.from('sudo -i\r\n[sudo] password for tester: '));
    await sleep(150);
    ok(sent[sent.length - 1] === 'login-pw\r', 'an agent\'s sudo line the user confirmed: answered', JSON.stringify(sent.slice(n0)));
    // ...and only when that line is all the shell runs. Before the confirmed "sudo -k" (which asks
    // for nothing) an agent the user trusts typed "su leo; ", killed and yanked it back (^U ^Y),
    // pressed a key that puts text in the line (Meta-.), or pasted a line (bracketed paste keeps it
    // in the line): nothing answered
    const before = {
      prefix: ['su leo; ', 'su leo; sudo -k', 'Password: '],
      yank: ['su leo; \x15\x19', 'su leo; sudo -k', 'Password: '],
      meta: ['\x1b.', 'su leo; sudo -k', 'Password: '],
      paste: ['\x1b[200~sudo -i;\r\x1b[201~', 'sudo -i;\r\nsudo -k', '[sudo] password for tester: '],
    };
    for (const [what, [pre, echo, prompt]] of Object.entries(before)) {
      sess._data(Buffer.from('\r\n$ '));
      const n1 = sent.length;
      sess.write(pre, 'utf8', { source: 'mcp' });
      sess.write('sudo -k\r', 'utf8', { source: 'mcp', allowSwitch: true });
      sess._data(Buffer.from(`${echo}\r\n${prompt}`));
      await sleep(150);
      ok(!sent.slice(n1).some((x) => /-pw/.test(x)), `an agent's confirmed line after other input in the line (${what}): nothing typed`, JSON.stringify(sent.slice(n1)));
    }
    // the terminal's own answer to a query is not input in the line
    sess._data(Buffer.from('\r\n$ '));
    sess.write('\x1b[?62;22c');
    sess.write('sudo -i\r', 'utf8', { source: 'mcp', allowSwitch: true });
    sess._data(Buffer.from('sudo -i\r\n[sudo] password for tester: '));
    await sleep(150);
    ok(sent[sent.length - 1] === 'login-pw\r', 'an agent\'s confirmed line after a terminal reply: answered', JSON.stringify(sent.slice(-2)));
  }
  const sshdSu = await startFakeSshd({ sudoPassword: 'secret', suPasswords: { leo: 'leo-pw' } });
  const suHost = { id: 'hs', name: 'su-box', host: '127.0.0.1', port: sshdSu.port, username: 'tester', auth: 'password', password: 'secret', suAuto: true, suPasswords: { leo: 'leo-pw' } };
  const suKnown = { ...knownHosts, [`127.0.0.1:${sshdSu.port}`]: sshdSu.hostKey };
  await peer.call('config.set', { config: { hosts: [host, suHost, { ...suHost, id: 'hw', name: 'wrong-pw', suPasswords: { tester: 'nope' } }, { ...suHost, id: 'hn', name: 'no-auto', suAuto: undefined }], tunnels, knownHosts: suKnown } });
  const until = async (sid, re, ms = 4000) => { let x; for (let i = 0; i < ms / 100; i++) { await sleep(100); x = await peer.call('term.read', { sid }); if (re.test(x.data)) break; } return x.data; };
  const ts = await peer.call('term.open', { hostId: 'hs', cols: 80, rows: 24 });
  await until(ts.sid, /welcome/);
  const evN = events.length;
  await peer.call('term.write', { sid: ts.sid, data: 'sudo -i\r' });
  let txt = await until(ts.sid, /root# $/);
  ok(/root# $/.test(txt) && events.slice(evN).some(([e, d]) => e === 'term.autofill' && d.user === 'tester'), 'sudo: the login password typed at its prompt', JSON.stringify(txt.slice(-80)));
  await peer.call('term.write', { sid: ts.sid, data: 'su leo\r' });
  txt = await until(ts.sid, /leo\$ $/);
  ok(/leo\$ $/.test(txt), 'su leo: leo\'s saved password typed', JSON.stringify(txt.slice(-60)));
  await peer.call('term.write', { sid: ts.sid, data: 'su bob\r' });
  await sleep(600);
  txt = (await peer.call('term.read', { sid: ts.sid })).data;
  ok(/Password: $/.test(txt), 'su to a user without a saved password: left to the user', JSON.stringify(txt.slice(-60)));
  await peer.call('term.write', { sid: ts.sid, data: '\r' });
  // armed by a sudo line, but the next password prompt is some other program's (echoed here)
  await peer.call('term.write', { sid: ts.sid, data: 'sudo true\r' });
  await sleep(200);
  await peer.call('term.write', { sid: ts.sid, data: 'Enter password: ' });
  await sleep(600);
  txt = (await peer.call('term.read', { sid: ts.sid })).data;
  ok(/Enter password: $/.test(txt) && !/secret|leo-pw/.test(txt), 'another program\'s password prompt after sudo: nothing typed', JSON.stringify(txt.slice(-60)));
  await peer.call('term.write', { sid: ts.sid, data: '\x15' });
  await peer.call('term.close', { sid: ts.sid });
  const tw = await peer.call('term.open', { hostId: 'hw', cols: 80, rows: 24 });
  await until(tw.sid, /welcome/);
  await peer.call('term.write', { sid: tw.sid, data: 'sudo -i\r' });
  txt = await until(tw.sid, /Sorry, try again/);
  await sleep(800);
  txt = (await peer.call('term.read', { sid: tw.sid })).data;
  ok((txt.match(/Sorry, try again/g) || []).length === 1 && /password for tester: $/.test(txt), 'a saved entry wins over the login password; a wrong one is typed once, not again at the second prompt', JSON.stringify(txt.slice(-90)));
  await peer.call('term.close', { sid: tw.sid });
  const tn = await peer.call('term.open', { hostId: 'hn', cols: 80, rows: 24 });
  await until(tn.sid, /welcome/);
  await peer.call('term.write', { sid: tn.sid, data: 'sudo -i\r' });
  await sleep(800);
  txt = (await peer.call('term.read', { sid: tn.sid })).data;
  ok(/password for tester: $/.test(txt), 'option off: nothing typed', JSON.stringify(txt.slice(-60)));
  await peer.call('term.close', { sid: tn.sid });
  acts = await peer.call('activity.list', { kind: 'cmd', hostId: 'hs' });
  ok(acts.some((x) => x.source === 'autofill' && /tester/.test(x.text)) && acts.some((x) => x.source === 'autofill' && /leo/.test(x.text)) && !acts.some((x) => /secret|leo-pw/.test(x.text)), 'auto-typed passwords noted in the operation log, never the password', JSON.stringify(acts.map((x) => [x.text, x.source])));
  sshdSu.close();
  await peer.call('config.set', { config: { hosts: [host], tunnels, knownHosts } });
  const ex = await peer.call('host.exec', { id: 'h1', command: 'ls /', source: 'mcp', agent: 'Test Agent' });
  ok(ex.code === 0 && /ran:ls \//.test(ex.stdout), 'exec');
  acts = await peer.call('activity.list', { limit: 1 });
  ok(acts[0].text === 'ls /' && acts[0].source === 'mcp' && acts[0].client === 'Test Agent', 'exec recorded', JSON.stringify(acts[0]));
  const cid = await peer.call('keys.copyId', { hostId: 'h1', publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample test@x' });
  ok(cid.added === true, 'copy-id');

  console.log('sftp');
  const home = await peer.call('sftp.home', { hostId: 'h1' });
  ok(home === sshd.home, 'sftp home', home);
  let ls = await peer.call('sftp.list', { hostId: 'h1', path: '' });
  ok(ls.path === sshd.home && ls.entries.some((e) => e.name === 'projects' && e.type === 'd') && ls.entries.some((e) => e.name === 'README.md' && e.type === 'f'), 'sftp list home', JSON.stringify(ls).slice(0, 200));
  await peer.call('sftp.mkdir', { hostId: 'h1', path: `${home}/up` });
  const upSrc = path.join(tmp, 'upsrc');
  fs.mkdirSync(path.join(upSrc, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(upSrc, 'a.txt'), 'alpha');
  fs.writeFileSync(path.join(upSrc, 'sub', 'b.bin'), crypto.randomBytes(200 * 1024));
  const waitJob = async (id, ms = 10000) => {
    const t0 = Date.now();
    for (;;) {
      const j = (await state()).jobs.find((x) => x.id === id);
      if (!j || j.status !== 'running' || Date.now() - t0 > ms) return j;
      await sleep(100);
    }
  };
  let job = await waitJob((await peer.call('sftp.upload', { hostId: 'h1', paths: [upSrc], remoteDir: `${home}/up` })).id);
  const upDst = path.join(sshd.sftpRoot, sshd.home, 'up', 'upsrc');
  ok(job && job.status === 'done' && job.files === 2 && fs.readFileSync(path.join(upDst, 'sub', 'b.bin')).equals(fs.readFileSync(path.join(upSrc, 'sub', 'b.bin'))), 'sftp upload folder', JSON.stringify(job));
  const dlDir = path.join(tmp, 'dl');
  fs.mkdirSync(dlDir);
  job = await waitJob((await peer.call('sftp.download', { hostId: 'h1', paths: [`${home}/up/upsrc`, `${home}/data.bin`], localDir: dlDir })).id);
  ok(job && job.status === 'done' && fs.readFileSync(path.join(dlDir, 'upsrc', 'a.txt'), 'utf8') === 'alpha' && fs.statSync(path.join(dlDir, 'data.bin')).size === 300 * 1024, 'sftp download folder + file', JSON.stringify(job));
  ok(events.some(([n, d]) => n === 'transfer.done' && d.id === job.id && d.status === 'done'), 'transfer.done event');
  ok((await peer.call('sftp.readText', { hostId: 'h1', path: `${home}/README.md` })).startsWith('# fake sshd'), 'sftp preview text');
  await peer.call('sftp.rename', { hostId: 'h1', from: `${home}/up`, to: `${home}/up2` });
  await peer.call('sftp.remove', { hostId: 'h1', paths: [`${home}/up2`] });
  ls = await peer.call('sftp.list', { hostId: 'h1', path: home });
  ok(!ls.entries.some((e) => e.name.startsWith('up')), 'sftp rename + recursive remove');
  acts = await peer.call('activity.list', {});
  ok(acts[0].kind === 'file' && acts[0].op === 'delete' && acts[1].op === 'rename' && acts.some((x) => x.kind === 'transfer' && x.direction === 'download' && x.names.join() === 'upsrc,data.bin' && x.files === 3),
    'transfers and file changes recorded', JSON.stringify(acts.slice(0, 4)));
  ok((await peer.call('activity.list', { q: 'data.bin' })).every((x) => (x.names || []).includes('data.bin')), 'operation log search');
  // folder item counts and sizes (the exec channel of this fake server is canned, so SFTP is used)
  const homeDir = path.join(sshd.sftpRoot, sshd.home);
  const walk = (d) => { const r = { bytes: 0, files: 0, dirs: 0 }; for (const n of fs.readdirSync(d)) { const p = path.join(d, n); const st = fs.lstatSync(p); if (st.isDirectory()) { const x = walk(p); r.bytes += x.bytes; r.files += x.files; r.dirs += x.dirs + 1; } else { r.bytes += st.size; r.files++; } } return r; };
  const cnt = await peer.call('sftp.counts', { hostId: 'h1', path: home });
  ok(cnt.projects === 1 && cnt['.ssh'] === fs.readdirSync(path.join(homeDir, '.ssh')).length && cnt['README.md'] === undefined, 'folder item counts', JSON.stringify(cnt));
  const du = await peer.call('sftp.du', { hostId: 'h1', path: home });
  const want = walk(homeDir);
  ok(du.bytes === want.bytes && du.files === want.files && du.dirs === want.dirs && du.via === 'sftp', 'folder size', JSON.stringify({ du, want }));
  // a link to a folder (a junction on Windows: no administrator needed) is sized as that folder
  const plink = path.join(homeDir, 'plink');
  if (process.platform === 'win32') require('child_process').execFileSync('cmd', ['/d', '/c', 'mklink', '/J', plink, path.join(homeDir, 'projects')], { stdio: 'ignore' });
  else fs.symlinkSync(path.join(homeDir, 'projects'), plink);
  const duLink = await peer.call('sftp.du', { hostId: 'h1', path: `${home}/plink` });
  const duProj = await peer.call('sftp.du', { hostId: 'h1', path: `${home}/projects` });
  ok(duLink.bytes === duProj.bytes && duLink.files === duProj.files && duLink.dirs === duProj.dirs && duProj.files > 0, 'size of a folder link over SFTP', JSON.stringify({ duLink, duProj }));
  (process.platform === 'win32' ? fs.rmdirSync : fs.unlinkSync)(plink);
  // relay folders exist only on a remote machine's resident core
  await peer.call('xfer.prepare', {}).then(() => ok(false, 'relay folders only on remote machines'), (e) => ok(/远程常驻/.test(e.message), 'relay folders only on remote machines', e.message));
  await peer.call('activity.clear');
  ok((await peer.call('activity.list', {})).length === 0, 'operation log cleared');
  await peer.call('sftp.list', { hostId: 'h1', path: '/nope' }).then(() => ok(false, 'sftp missing dir -> error'), (e) => ok(/不存在/.test(e.message), 'sftp missing dir -> error', e.message));

  console.log('connection sharing / reconnect');
  let st = await state();
  ok(st.conns.filter((c) => c.hostId === 'h1').length === 1, 'all tunnels share one SSH connection', JSON.stringify(st.conns));
  sshd.dropAll();
  await sleep(300);
  st = await state();
  ok(['reconnecting', 'starting', 'running'].includes(st.tunnels.find((t) => t.id === 'L').status), 'L notices drop');
  ok((await waitStatus('L', 'running', 10000)).status === 'running', 'L reconnected');
  ok((await waitStatus('R', 'running', 10000)).status === 'running', 'R reconnected');
  s = await connect(pL);
  ok((await roundtrip(s, 'after-reconnect')) === 'after-reconnect', 'L works after reconnect');
  s.destroy();
  const r2 = (await state()).tunnels.find((t) => t.id === 'R');
  s = await connect(r2.remotePort);
  ok((await roundtrip(s, 'R-again')) === 'R-again', 'R works after reconnect');
  s.destroy();

  console.log('errors');
  const busy = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r2_) => busy.once('listening', r2_));
  const busyPort = busy.address().port;
  const cfg2 = {
    hosts: [host, { id: 'h2', name: 'unknown-key', host: 'localhost', port: sshd.port, username: 'tester', auth: 'password', password: 'secret' },
      { id: 'h3', name: 'bad-pw', host: '127.0.0.1', port: sshd.port, username: 'tester', auth: 'password', password: 'nope' }],
    tunnels: [...tunnels, { id: 'Busy', hostId: 'h1', type: 'local', bindPort: busyPort, destHost: '127.0.0.1', destPort: echoPort },
      { id: 'UK', hostId: 'h2', type: 'local', bindPort: await freePort(), destHost: '127.0.0.1', destPort: echoPort },
      { id: 'BP', hostId: 'h3', type: 'local', bindPort: await freePort(), destHost: '127.0.0.1', destPort: echoPort }],
    knownHosts,
  };
  await peer.call('config.set', { config: cfg2 });
  let t = await peer.call('tunnel.start', { id: 'Busy' });
  ok(t.status === 'error' && /占用/.test(t.error), 'port in use -> error, no retry', t.error);
  const startUK = peer.call('tunnel.start', { id: 'UK' });
  let prompt = null;
  for (let i = 0; i < 50 && !prompt; i++) { await sleep(100); const e = events.find(([n]) => n === 'prompt'); if (e) prompt = e[1]; }
  ok(prompt && prompt.kind === 'hostkey' && /^SHA256:/.test(prompt.fingerprint), 'unknown host key -> prompt', JSON.stringify(prompt));
  if (prompt) await peer.call('prompt.answer', { id: prompt.id, answer: { accept: true } });
  t = await startUK;
  ok(t.status === 'running', 'accepted host key -> tunnel starts', JSON.stringify(t));
  ok(events.some(([n, d]) => n === 'knownhost.added' && d.id === `localhost:${sshd.port}`), 'knownhost.added event');
  t = await peer.call('tunnel.start', { id: 'BP' });
  ok(t.status === 'error' && /认证失败/.test(t.error), 'bad password -> error, no retry', t.error);
  busy.close();

  console.log('stop / shutdown');
  await peer.call('tunnel.stopAll');
  st = await state();
  ok(st.tunnels.every((x) => x.status === 'stopped' || x.status === 'error'), 'all stopped');
  await connect(pL).then((x) => { x.destroy(); ok(false, 'L listener closed after stop'); }, () => ok(true, 'L listener closed after stop'));
  console.log(`core rss: ${(st.core.rss / 1048576).toFixed(1)} MB`);
  await peer.call('core.shutdown');
  await new Promise((r3) => core.once('exit', r3));
  ok(true, 'core exited');

  sshd.close(); echo.close(); web.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); if (coreProc) coreProc.kill(); process.exit(1); });
