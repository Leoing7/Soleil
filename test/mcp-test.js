'use strict';
// Built-in MCP server: transport, auth, permissions, GUI confirmation, config writes through the
// GUI and directly (light mode), audit log, and the stdio bridge.
const { fork, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { Peer } = require('../src/shared/rpc');
const { ConfigStore } = require('../src/shared/configstore');
const { McpServer } = require('../src/core/mcp');
const { startFakeSshd } = require('./fake-sshd');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; let failed = 0;
const ok = (c, name, extra) => { if (c) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ ${name}${extra ? '  -> ' + String(extra).slice(0, 400) : ''}`); } };
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const roundtrip = (port, msg) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  let got = '';
  s.on('connect', () => s.write(msg));
  s.on('data', (d) => { got += d; if (got.length >= msg.length) { s.destroy(); resolve(got); } });
  s.on('error', () => resolve(null));
  setTimeout(() => { s.destroy(); resolve(got || null); }, 4000);
});

let coreProc = null;
async function main() {
  // Reproduce the Android core configuration with storePrivateKeys enabled, without persisting any material.
  const marker = 'inline-fixture-' + crypto.randomUUID();
  const config = { hosts: [{ id: 'inline', host: '127.0.0.1', auth: 'key', privateKey: marker }], tunnels: [] };
  const target = await new McpServer({ config })._target('local', {});
  const host = (await target.cfg()).hosts[0];
  ok(host?.id === 'inline' && !('privateKey' in host) && !JSON.stringify(host).includes(marker)
    && config.hosts[0].privateKey === marker, 'local MCP config excludes the inline private key');

  const tmp = fs.realpathSync(require('./tmp').mkTmp('mcp'));
  const cfgDir = path.join(tmp, 'gui');
  const logDir = path.join(tmp, 'logs');
  const sshd = await startFakeSshd();
  const echo = net.createServer((c) => c.pipe(c));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const echoPort = echo.address().port;
  const mcpPort = await freePort();
  const KEY = 'sdk_test_' + crypto.randomBytes(8).toString('hex');
  const URL_ = `http://127.0.0.1:${mcpPort}/mcp`;

  // the "GUI" side: a ConfigStore like the main process keeps (raw codec here)
  const store = new ConfigStore(cfgDir);
  store.upsertHost({ id: 'h1', name: 'fake', host: '127.0.0.1', port: sshd.port, username: 'tester', auth: 'password' }, { password: 'secret' });
  store.addKnownHost(`127.0.0.1:${sshd.port}`, sshd.hostKey);
  store.setSecret('h:h1:password', null);
  // a password sealed by the OS keychain, which the core cannot unseal
  store.secrets['h:h1:password'] = 'enc:AAAAsealed';
  store.saveSecrets();
  let mcpSettings = { enabled: true, port: mcpPort, requireKey: true, level: 'full', allowProxy: false, allowExec: false, confirm: true };
  const forCore = () => {
    const c = store.forCore();
    c.hosts = c.hosts.map((h) => (h.id === 'h1' ? { ...h, password: 'secret' } : h)); // what the GUI unseals
    c.mcp = { ...mcpSettings, key: KEY };
    return c;
  };

  const token = crypto.randomBytes(16).toString('hex');
  const sock = process.platform === 'win32' ? `\\\\.\\pipe\\sshdeck-mcptest-${process.pid}` : path.join(tmp, 'core.sock');
  coreProc = fork(path.join(__dirname, '..', 'src', 'core', 'index.js'), [], {
    env: { ...process.env, SSHDECK_SOCK: sock, SSHDECK_TOKEN: token, SSHDECK_BUILD: 'mtest', SSHDECK_VERSION: '9.9.9', SSHDECK_LOGDIR: logDir, SSHDECK_CFGDIR: cfgDir },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  await new Promise((r) => coreProc.once('message', r));

  // ---- a GUI client: answers gui.cfg like main.js does, and answers prompts per `policy` ----
  let policy = { accept: true };
  const prompts = [];
  const gui = new Peer(net.connect(sock));
  gui.on('request', async (msg) => {
    try {
      if (msg.method !== 'gui.cfg') throw new Error('unknown');
      const r = store.op(msg.params.name, msg.params.args);
      await gui.call('config.set', { config: forCore() });
      gui.reply(msg.id, r);
    } catch (err) { gui.replyError(msg.id, err); }
  });
  gui.on('event', (e, d) => {
    if (e === 'prompt' && d.kind === 'mcp') {
      prompts.push(d);
      setTimeout(() => gui.call('prompt.answer', { id: d.id, answer: policy }).catch(() => {}), 50);
    } else if (e === 'prompt' && d.kind === 'hostkey') gui.call('prompt.answer', { id: d.id, answer: { accept: true } }).catch(() => {});
  });
  await gui.call('hello', { token, client: 'gui' });
  await gui.call('config.set', { config: forCore() });
  await sleep(300);

  let sid = null;
  const rpc = async (body, { key = KEY, headers = {}, raw = false } = {}) => {
    const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers };
    if (key) h.Authorization = `Bearer ${key}`;
    if (sid && !h['Mcp-Session-Id']) h['Mcp-Session-Id'] = sid;
    const r = await fetch(URL_, { method: 'POST', headers: h, body: JSON.stringify(body) });
    const text = await r.text();
    if (raw) return { status: r.status, text, headers: r.headers };
    return { status: r.status, body: text ? JSON.parse(text) : null, headers: r.headers };
  };
  let nextId = 10;
  const tool = async (name, args = {}) => {
    const r = await rpc({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
    const res = r.body.result;
    let data = null;
    try { data = JSON.parse(res.content[0].text); } catch { data = res.content[0].text; }
    return { isError: !!res.isError, data, text: res.content[0].text };
  };

  console.log('transport / auth');
  ok((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { key: null })).status === 401, 'no key → 401');
  ok((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { key: 'wrong' })).status === 401, 'wrong key → 401');
  ok((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { Origin: 'https://evil.example' } })).status === 403, 'foreign Origin → 403');
  const rebinding = await new Promise((resolve) => {
    const s = net.connect(mcpPort, '127.0.0.1', () => s.write(`POST /mcp HTTP/1.1\r\nHost: attacker.example:${mcpPort}\r\nAuthorization: Bearer ${KEY}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`));
    let d = ''; s.on('data', (x) => { d += x; }); s.on('end', () => resolve(d)); setTimeout(() => { s.destroy(); resolve(d); }, 2000);
  });
  ok(/ 403 /.test(rebinding.split('\r\n')[0]), 'foreign Host header → 403', rebinding.split('\r\n')[0]);
  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test-agent', version: '1.0' } } });
  sid = init.headers.get('mcp-session-id');
  ok(init.status === 200 && init.body.result.protocolVersion === '2025-03-26' && init.body.result.serverInfo.name === 'ssh-deck' && init.body.result.capabilities.tools.listChanged && sid, 'initialize negotiates version and opens a session', JSON.stringify(init.body));
  ok((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, { raw: true })).status === 202, 'notification → 202');
  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = list.body.result.tools.map((t) => t.name);
  ok(names.length === 14 && names.includes('create_tunnel') && ['terminal_send', 'upload_file', 'container_action', 'run_command'].every((name) => !names.includes(name)) && list.body.result.tools.every((t) => t.inputSchema && t.description), 'tools/list only exposes default available tools', names.join(','));
  const batch = await rpc([{ jsonrpc: '2.0', id: 3, method: 'ping' }, { jsonrpc: '2.0', id: 4, method: 'nope' }]);
  ok(Array.isArray(batch.body) && batch.body[0].result && batch.body[1].error.code === -32601, 'batch + unknown method error');
  ok((await fetch(URL_, { headers: { Authorization: `Bearer ${KEY}`, Accept: 'text/event-stream' } })).status === 400, 'GET SSE needs the initialized session id');

  console.log('read tools');
  const st = await tool('get_status');
  ok(!st.isError && st.data.permissions.canChangeConfig && st.data.permissions.proxies === false && st.data.machines[0].name === '本机', 'get_status', st.text);
  const hl = await tool('list_hosts');
  ok(!hl.isError && hl.data.hosts[0].hasPassword && !/secret/.test(hl.text) && hl.data.hosts[0].address === `tester@127.0.0.1:${sshd.port}`, 'list_hosts: no secrets', hl.text);
  const cp = await tool('check_port', { port: echoPort });
  ok(!cp.isError && cp.data.free === false && cp.data.suggestion > echoPort, 'check_port finds the port taken and suggests one', cp.text);
  ok((await tool('check_port', {})).isError, 'missing argument → tool error');
  ok((await tool('list_tunnels', { machine: 'nowhere' })).text.includes('没有叫「nowhere」的远程机器'), 'unknown machine explained');

  console.log('changes with confirmation');
  const bindPort = await freePort();
  const ct = await tool('create_tunnel', { name: 'agent-echo', type: 'local', host: 'fake', bindPort, destHost: '127.0.0.1', destPort: echoPort });
  ok(!ct.isError && ct.data.tunnel.status === 'running' && ct.data.tunnel.use.connectTo === `127.0.0.1:${bindPort}`, 'create_tunnel → confirmed → running', ct.text);
  ok(prompts.length === 1 && prompts[0].client === 'test-agent 1.0' && prompts[0].lines.some((l) => l[0] === '经由' && l[1] === 'fake'), 'GUI was asked with details', JSON.stringify(prompts[0]));
  ok(store.data.tunnels.some((t) => t.name === 'agent-echo'), 'saved through the GUI store');
  ok((await roundtrip(bindPort, 'hi-agent')) === 'hi-agent', 'tunnel carries traffic');
  policy = { accept: false };
  const denied = await tool('delete_tunnel', { tunnel: 'agent-echo' });
  ok(denied.isError && /拒绝/.test(denied.text) && store.data.tunnels.length === 1, 'denied → nothing deleted', denied.text);
  policy = { accept: true, trust: true };
  await tool('update_tunnel', { target: 'agent-echo', autoStart: true });
  const before = prompts.length;
  const up2 = await tool('update_tunnel', { target: 'agent-echo', notes: 'by agent' });
  ok(!up2.isError && prompts.length === before && store.data.tunnels[0].notes === 'by agent', 'trusted for 10 minutes: no second prompt', up2.text);
  const tl = await tool('list_tunnels', { status: 'running' });
  ok(!tl.isError && tl.data.tunnels.length === 1 && tl.data.tunnels[0].autoStart === true, 'list_tunnels reflects changes');

  console.log('permissions');
  const px = await tool('create_tunnel', { type: 'dynamic', host: 'fake', bindPort: await freePort() });
  ok(px.isError && /允许代理/.test(px.text), 'proxy refused while switched off', px.text);
  const ex = await tool('run_command', { host: 'fake', command: 'uptime' });
  ok(ex.isError && /执行命令/.test(ex.text), 'run_command refused while switched off');
  mcpSettings = { ...mcpSettings, allowExec: true, allowProxy: true, level: 'read' };
  await gui.call('config.set', { config: forCore() });
  const ro = await tool('stop_tunnel', { tunnel: 'agent-echo' });
  ok(ro.isError && /只读/.test(ro.text), 'read level refuses stop_tunnel', ro.text);
  mcpSettings = { ...mcpSettings, level: 'full' };
  await gui.call('config.set', { config: forCore() });
  const n0 = prompts.length;
  const ex2 = await tool('run_command', { host: 'fake', command: 'echo hi' });
  ok(!ex2.isError && ex2.data.exitCode === 0 && /ran:echo hi/.test(ex2.data.stdout) && prompts.length === n0 + 1 && prompts[n0].lines.some((l) => l[1] === 'echo hi'), 'run_command asks every time, even when trusted', ex2.text);
  const pport = await freePort();
  const px2 = await tool('create_tunnel', { name: 'agent-proxy', type: 'dynamic', host: 'fake', bindPort: pport, start: false });
  ok(!px2.isError && prompts.length === n0 + 2 && px2.data.tunnel.use.proxy[0] === `socks5h://127.0.0.1:${pport}`, 'proxy allowed when switched on, still confirmed', px2.text);
  const rd = await tool('create_tunnel', { name: 'agent-rproxy', type: 'rdynamic', host: 'fake', bindPort: 0, start: false });
  ok(!rd.isError && rd.data.generatedProxyCredentials && rd.data.generatedProxyCredentials.proxyUser === 'deck' && store.getSecret(`t:${rd.data.id}:proxyPass`) === rd.data.generatedProxyCredentials.proxyPass, 'reverse proxy gets generated credentials', rd.text);
  await tool('delete_tunnel', { tunnel: 'agent-rproxy' });

  console.log('terminals');
  const tl0 = await tool('list_terminals');
  ok(tl0.isError && /操作终端/.test(tl0.text), 'terminal tools refused while switched off', tl0.text);
  mcpSettings = { ...mcpSettings, allowTerminal: true, terminalHosts: {} };
  await gui.call('config.set', { config: forCore() });
  const ot0 = await tool('open_terminal', { host: 'fake' });
  ok(ot0.isError && /不在允许/.test(ot0.text), 'host not picked for agents → refused', ot0.text);
  mcpSettings = { ...mcpSettings, terminalHosts: { local: ['h1'] } };
  await gui.call('config.set', { config: forCore() });
  const st2 = await tool('get_status');
  ok(st2.data.permissions.terminals.join() === 'fake', 'get_status lists the terminal hosts', st2.text);
  policy = { accept: true };
  const n1 = prompts.length;
  const ot = await tool('open_terminal', { host: 'fake', waitMs: 1500 });
  ok(!ot.isError && /welcome to fake sshd/.test(ot.data.output) && prompts.length === n1 + 1 && prompts[n1].trustable && /此主机终端/.test(prompts[n1].trustLabel || ''), 'open_terminal asks, then opens', ot.text);
  const tid = ot.data.terminal;
  const gterm = (await gui.call('state.get')).terms.find((x) => x.sid === tid);
  ok(gterm && gterm.origin === 'mcp' && gterm.agent === 'test-agent 1.0', 'the GUI sees an agent terminal', JSON.stringify(gterm));
  policy = { accept: true, trust: true };
  const ts = await tool('terminal_send', { terminal: tid, input: 'hello-term', idleMs: 300 });
  const lastAsk = prompts[prompts.length - 1];
  ok(!ts.isError && /hello-term/.test(ts.data.output) && !/welcome/.test(ts.data.output) && lastAsk.danger && lastAsk.lines.some((l) => l[0] === '输入' && /hello-term ⏎/.test(l[1])), 'terminal_send types (confirmed) and returns only new output', JSON.stringify(lastAsk));
  const n2 = prompts.length;
  const ts2 = await tool('terminal_send', { terminal: tid, input: 'sudo -i', idleMs: 300 });
  ok(!ts2.isError && prompts.length === n2 && ts2.data.passwordPrompt, 'trusted for this host for 10 minutes; password prompt pointed out', ts2.text);
  await tool('terminal_send', { terminal: tid, input: 'agentpw', idleMs: 300 });
  const tr = await tool('terminal_read', { terminal: tid, lines: 2 });
  ok(!tr.isError && /root# $/.test(tr.data.output) && !/welcome/.test(tr.data.output) && tr.data.cursor > 0, 'terminal_read: last lines', tr.text);
  const tr2 = await tool('terminal_read', { terminal: tid, since: tr.data.cursor });
  ok(!tr2.isError && tr2.data.output === '', 'terminal_read from a cursor: nothing new', tr2.text);
  mcpSettings = { ...mcpSettings, confirmTerminal: false };
  await gui.call('config.set', { config: forCore() });
  policy = { accept: false };
  const beforeOffTerminal = prompts.length;
  const offTerminal = await tool('open_terminal', { host: 'fake', waitMs: 0 });
  const offTid = offTerminal.data?.terminal;
  const offSend = offTid && await tool('terminal_send', { terminal: offTid, input: 'unprompted fixture', waitMs: 0 });
  const offTermState = (await gui.call('state.get')).terms.find((x) => x.sid === offTid);
  ok(offSend && !offSend.isError && prompts.length === beforeOffTerminal && offTermState?.origin === 'mcp'
    && offTermState.agent === 'test-agent 1.0', 'terminal confirmation off: open and send do not ask, origin retained');
  if (offTid) await tool('close_terminal', { terminal: offTid });

  // Saved-password actions still ask after granting host trust and switching off ordinary prompts.
  store.upsertHost({ ...store.data.hosts.find((x) => x.id === 'h1'), suAuto: true, startup: ['sudo -i'] });
  await gui.call('config.set', { config: forCore() });
  const beforeStartup = prompts.length;
  const startup = await tool('open_terminal', { host: 'fake', waitMs: 0 });
  ok(startup.isError && /拒绝/.test(startup.text) && prompts.length === beforeStartup + 1
    && !prompts[beforeStartup].trustable && /登录指令会切换用户/.test(prompts[beforeStartup].note),
  'opening with a switch-user login action still asks when terminal confirmation is off');
  policy = { accept: true };
  const nsw = prompts.length;
  const swt = await tool('terminal_send', { terminal: tid, input: 'sudo -i', idleMs: 600 });
  const swAsk = prompts[nsw];
  ok(!swt.isError && swAsk && !swAsk.trustable && /自动输入/.test(swAsk.note || '') && /root# $/.test(swt.data.output) && !swt.data.passwordPrompt && !/secret/.test(swt.text),
    'switching with saved password: still asked although trusted and terminal confirmation is off', JSON.stringify({ out: swt.text, swAsk }));
  // the same line typed first and finished by a separate Enter: no question, and not answered
  const nsp = prompts.length;
  await tool('terminal_send', { terminal: tid, input: 'sudo -i', enter: false, idleMs: 300 });
  const spl = await tool('terminal_send', { terminal: tid, keys: 'enter', idleMs: 600 });
  ok(!spl.isError && prompts.length === nsp && spl.data.passwordPrompt && !/root# $/.test(spl.data.output), 'a switching line finished by a separate Enter: password not typed', spl.text);
  await tool('terminal_send', { terminal: tid, input: 'typed-by-agent', idleMs: 300 });
  store.upsertHost({ ...store.data.hosts.find((x) => x.id === 'h1'), suAuto: false, startup: [] });
  await gui.call('config.set', { config: forCore() });
  // any prompt the operation log treats as a password one (a one-time code here) is pointed out
  const otp = await tool('terminal_send', { terminal: tid, input: 'Verification code: ', enter: false, idleMs: 300 });
  await tool('terminal_send', { terminal: tid, keys: 'ctrl-u' });
  ok(!otp.isError && otp.data.passwordPrompt, 'one-time code prompt pointed out', otp.text);
  const bk = await tool('terminal_send', { terminal: tid, keys: 'ctrl-q' });
  ok(bk.isError && /不认识的按键/.test(bk.text), 'unknown key refused', bk.text);
  const ut = await gui.call('term.open', { hostId: 'h1', cols: 80, rows: 24 });
  const tls = await tool('list_terminals');
  ok(!tls.isError && tls.data.terminals.length === 2 && tls.data.terminals.find((x) => x.terminal === tid).yours && tls.data.terminals.find((x) => x.terminal === ut.sid).openedBy === 'user' && tls.data.hostsYouMayOpen.join() === 'fake', 'list_terminals shows the user\'s terminals too', tls.text);
  const uts = await tool('terminal_send', { terminal: ut.sid, input: 'from-agent', idleMs: 300 });
  ok(!uts.isError && /from-agent/.test(uts.data.output), 'agent types into a terminal the user opened', uts.text);
  const n3 = prompts.length;
  policy = { accept: false };
  const cu = await tool('close_terminal', { terminal: ut.sid });
  ok(cu.isError && prompts.length === n3 + 1, 'closing the user\'s terminal asks every time', cu.text);
  // another session that gives the same client name does not own the terminal
  const sidA = sid;
  sid = null;
  sid = (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-agent', version: '1.0' } } })).headers.get('mcp-session-id');
  const nOther = prompts.length;
  const otherClose = await tool('close_terminal', { terminal: tid });
  const otherList = await tool('list_terminals');
  ok(otherClose.isError && prompts.length === nOther + 1 && (await gui.call('state.get')).terms.some((x) => x.sid === tid) && !otherList.data.terminals.find((x) => x.terminal === tid).yours,
    'another session with the same client name is asked before closing', JSON.stringify({ text: otherClose.text, asked: prompts.length - nOther }));
  sid = sidA;
  policy = { accept: true };
  const n4 = prompts.length;
  const co = await tool('close_terminal', { terminal: tid });
  ok(!co.isError && prompts.length === n4 && !(await gui.call('state.get')).terms.some((x) => x.sid === tid), 'closing its own terminal needs no question', co.text);
  const tacts = await gui.call('activity.list', { kind: 'cmd' });
  ok(tacts.some((x) => x.text === 'hello-term' && x.source === 'mcp' && x.client === 'test-agent 1.0') && tacts.some((x) => x.text === 'sudo -i') && !tacts.some((x) => /agentpw/.test(x.text)), 'agent input in the operation log, password left out', JSON.stringify(tacts.map((x) => [x.text, x.source])));
  mcpSettings = { ...mcpSettings, terminalHosts: {} };
  await gui.call('config.set', { config: forCore() });
  const gone = await tool('terminal_send', { terminal: ut.sid, input: 'x' });
  ok(gone.isError && /不在允许/.test(gone.text), 'host taken off the list → its terminals are off limits', gone.text);
  await gui.call('term.close', { sid: ut.sid });

  console.log('files');
  const home = path.join(sshd.sftpRoot, sshd.home);
  const f0 = await tool('list_files', { host: 'fake' });
  ok(f0.isError && /传输文件/.test(f0.text), 'file tools refused while switched off', f0.text);
  mcpSettings = { ...mcpSettings, allowFiles: true };
  await gui.call('config.set', { config: forCore() });
  const f1 = await tool('list_files', { host: 'fake' });
  ok(f1.isError && /不在允许/.test(f1.text), 'file tools only on hosts picked for agents', f1.text);
  mcpSettings = { ...mcpSettings, terminalHosts: { local: ['h1'] } };
  await gui.call('config.set', { config: forCore() });
  const st3 = await tool('get_status');
  ok(st3.data.permissions.fileTransfer.join() === 'fake', 'get_status lists the hosts files may go to', st3.text);
  const lf = await tool('list_files', { host: 'fake' });
  const readme = !lf.isError && lf.data.entries.find((e) => e.name === 'README.md');
  ok(!lf.isError && lf.data.path === '/home/tester' && readme && readme.type === 'f' && readme.size > 0 && lf.data.entries[0].type === 'd', 'list_files: home by default, folders first', lf.text);
  const upDir = path.join(tmp, 'agent-up');
  fs.mkdirSync(upDir, { recursive: true });
  fs.writeFileSync(path.join(upDir, 'agent-up.txt'), 'from-agent\n');
  ok((await tool('upload_file', { host: 'fake', localPath: 'agent-up.txt', remoteDir: '~' })).text.includes('绝对路径'), 'upload_file: relative local path refused');
  ok((await tool('upload_file', { host: 'fake', localPath: path.join(upDir, 'nope.txt'), remoteDir: '~' })).text.includes('本机没有'), 'upload_file: missing local file explained');
  policy = { accept: true, trust: true };
  const nf = prompts.length;
  const up = await tool('upload_file', { host: 'fake', localPath: path.join(upDir, 'agent-up.txt'), remoteDir: '~/projects' });
  const upAsk = prompts[nf];
  ok(!up.isError && up.data.status === 'done' && up.data.to === '/home/tester/projects/agent-up.txt' && fs.readFileSync(path.join(home, 'projects', 'agent-up.txt'), 'utf8') === 'from-agent\n'
    && upAsk && upAsk.danger && upAsk.trustable && upAsk.lines.some((l) => l[0] === '上传到' && l[1] === '/home/tester/projects/agent-up.txt'), 'upload_file asks with the target, then copies', JSON.stringify({ text: up.text, upAsk }));
  const downDir = path.join(tmp, 'agent-down');
  fs.mkdirSync(path.join(downDir, '.ssh'), { recursive: true });
  const dn = await tool('download_file', { host: 'fake', remotePath: '~/README.md', localDir: downDir });
  ok(!dn.isError && prompts.length === nf + 1 && dn.data.from === '/home/tester/README.md' && /fake sshd/.test(fs.readFileSync(path.join(downDir, 'README.md'), 'utf8')), 'download_file: trusted for this host, no second question', dn.text);
  mcpSettings = { ...mcpSettings, confirmFiles: false };
  await gui.call('config.set', { config: forCore() });
  policy = { accept: false };
  const offUp = await tool('upload_file', { host: 'fake', localPath: path.join(upDir, 'agent-up.txt'), remoteDir: '~/projects' });
  const offDown = await tool('download_file', { host: 'fake', remotePath: '~/README.md', localDir: downDir });
  ok(!offUp.isError && !offDown.isError && prompts.length === nf + 1 && offUp.data.status === 'done' && offDown.data.status === 'done',
    'file confirmation off: ordinary upload and download work without asking');
  const dk = await tool('download_file', { host: 'fake', remotePath: '.bashrc', localDir: path.join(downDir, '.ssh') });
  const dkAsk = prompts[prompts.length - 1];
  ok(dk.isError && prompts.length === nf + 2 && !dkAsk.trustable && /密钥/.test(dkAsk.note || '') && !fs.existsSync(path.join(downDir, '.ssh', '.bashrc')), 'into a key folder: asked again although trusted; denied → nothing written', JSON.stringify({ text: dk.text, dkAsk }));
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  const uk = await tool('upload_file', { host: 'fake', localPath: path.join(upDir, 'agent-up.txt'), remoteDir: '~/.ssh' });
  const ukAsk = prompts[prompts.length - 1];
  ok(uk.isError && prompts.length === nf + 3 && !ukAsk.trustable && !fs.existsSync(path.join(home, '.ssh', 'agent-up.txt')), 'into the host\'s key folder: asked again although trusted', JSON.stringify({ text: uk.text, ukAsk }));
  const dh = await tool('download_file', { host: 'fake', remotePath: '/home', localDir: downDir });
  const dhAsk = prompts[prompts.length - 1];
  ok(dh.isError && prompts.length === nf + 4 && !dhAsk.trustable && /主目录/.test(dhAsk.note || '') && !fs.existsSync(path.join(downDir, 'home')), 'a folder holding the login user\'s home: asked again although trusted', JSON.stringify({ text: dh.text, dhAsk }));
  policy = { accept: true };
  const ts3 = await tool('transfer_status', { transfer: up.data.transfer });
  ok(!ts3.isError && ts3.data.status === 'done' && ts3.data.files === 1, 'transfer_status reports a finished transfer', ts3.text);
  ok((await tool('transfer_status', { transfer: 'j999999' })).isError, 'transfer_status: unknown id → error');
  const xacts = await gui.call('activity.list', { kind: 'transfer' });
  ok(xacts.some((x) => x.direction === 'upload' && x.names.includes('agent-up.txt') && x.source === 'mcp' && x.client === 'test-agent 1.0')
    && xacts.some((x) => x.direction === 'download' && x.names.includes('README.md') && x.source === 'mcp'), 'agent transfers in the operation log, with the agent', JSON.stringify(xacts));
  mcpSettings = { ...mcpSettings, terminalHosts: {} };
  await gui.call('config.set', { config: forCore() });

  policy = { accept: false };
  const beforeExecOff = prompts.length;
  const execOff = await tool('run_command', { host: 'fake', command: 'echo fixture' });
  ok(execOff.isError && /拒绝/.test(execOff.text) && prompts.length === beforeExecOff + 1 && !prompts[beforeExecOff].trustable,
    'run_command still asks on an unselected host when both category switches are off');

  console.log('light mode (no GUI connected)');
  gui.close();
  await sleep(300);
  const ctl = new Peer(net.connect(sock));
  await ctl.call('hello', { token }); // a non-GUI client, like a test harness
  sid = null; // a new agent session: the earlier 10-minute trust does not carry over
  sid = (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent-2' } } })).headers.get('mcp-session-id');
  const nogui = await tool('create_host', { name: 'x', host: '10.0.0.9' });
  ok(nogui.isError && /界面现在没有打开/.test(nogui.text), 'confirmation impossible without GUI → refused', nogui.text);
  mcpSettings = { ...mcpSettings, confirm: false };
  await ctl.call('config.set', { config: forCore() });
  const ch = await tool('create_host', { name: 'new-box', host: '10.0.0.9', username: 'root', password: 'pw-from-agent', jumpHost: 'fake' });
  ok(!ch.isError && ch.data.created.jumpHost === 'fake' && !/pw-from-agent/.test(ch.text), 'create_host written without GUI', ch.text);
  const disk = JSON.parse(fs.readFileSync(path.join(cfgDir, 'config.json'), 'utf8'));
  const sec = JSON.parse(fs.readFileSync(path.join(cfgDir, 'secrets.json'), 'utf8'));
  const nid = disk.hosts.find((x) => x.name === 'new-box').id;
  ok(sec['h:h1:password'] === 'enc:AAAAsealed' && sec[`h:${nid}:password`] && sec[`h:${nid}:password`].startsWith('raw:'), 'keychain-sealed secret kept, new one stored raw');
  const th = await tool('test_host', { host: 'fake' });
  ok(!th.isError && th.data.ok, 'core still has the in-memory password of the sealed entry', th.text);
  const dt = await tool('delete_host', { host: 'new-box' });
  ok(!dt.isError && !JSON.parse(fs.readFileSync(path.join(cfgDir, 'config.json'), 'utf8')).hosts.some((x) => x.name === 'new-box'), 'delete_host written without GUI');

  console.log('audit / status / lifecycle');
  const act = await ctl.call('mcp.activity', { limit: 200 });
  ok(act.length > 10 && act.some((a) => a.tool === 'run_command' && a.confirm === 'user') && act.some((a) => a.confirm === 'denied') && act.some((a) => a.tool === '（认证失败）'), 'activity has calls, confirmations, denials, auth failures');
  const auditText = fs.readFileSync(path.join(logDir, 'mcp-audit.log'), 'utf8');
  ok(auditText.includes('create_host') && !auditText.includes('pw-from-agent'), 'audit file written, passwords redacted');
  const savedAudit = auditText.trim().split('\n').map((line) => JSON.parse(line));
  ok(['open_terminal', 'terminal_send', 'upload_file', 'download_file'].every((name) =>
    act.some((a) => a.tool === name && a.ok && a.confirm === 'off') && savedAudit.some((a) => a.tool === name && a.ok && a.confirm === 'off')),
    'unprompted terminal and transfer calls are marked off in activity and the audit file');
  ok(auditText.includes('hello-term') && !auditText.includes('agentpw') && !JSON.stringify(act).includes('agentpw'), 'input typed at a password prompt left out of the audit', auditText.split('\n').filter((l) => /terminal_send/.test(l)).join('\n'));
  const ms = await ctl.call('mcp.status', {});
  ok(ms.listening && ms.sessions.some((s) => s.client === 'test-agent 1.0') && ms.sessions.some((s) => s.client === 'agent-2'), 'status lists the sessions', JSON.stringify(ms));

  // stdio bridge
  const shim = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'core', 'mcp-stdio.js')], { env: { ...process.env, SSHDECK_MCP_URL: URL_, SSHDECK_MCP_KEY: KEY } });
  let sout = '';
  shim.stdout.on('data', (d) => { sout += d; });
  shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stdio-agent' } } })}\n`);
  shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  shim.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_tunnels', arguments: {} } })}\n`);
  for (let i = 0; i < 40 && sout.split('\n').filter(Boolean).length < 2; i++) await sleep(100);
  shim.stdin.end();
  const lines = sout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  ok(lines.length === 2 && lines.find((l) => l.id === 1).result.serverInfo.name === 'ssh-deck' && /agent-echo/.test(lines.find((l) => l.id === 2).result.content[0].text), 'stdio bridge works', sout);
  const badShim = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'core', 'mcp-stdio.js')], { env: { ...process.env, SSHDECK_MCP_URL: `http://127.0.0.1:${await freePort()}/mcp` } });
  let bout = '';
  badShim.stdout.on('data', (d) => { bout += d; });
  badShim.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`);
  await new Promise((r) => badShim.on('exit', r));
  ok(/"id":7/.test(bout) && /没有在运行/.test(bout), 'stdio bridge explains when Soleil is not running', bout);

  // port conflict, then off
  const blocker = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => blocker.once('listening', r));
  mcpSettings = { ...mcpSettings, port: blocker.address().port };
  await ctl.call('config.set', { config: forCore() });
  await sleep(300);
  const ms2 = await ctl.call('mcp.status', {});
  ok(!ms2.listening && /占用/.test(ms2.error || ''), 'port in use reported', JSON.stringify(ms2));
  blocker.close();
  mcpSettings = { ...mcpSettings, enabled: false, port: mcpPort };
  await ctl.call('config.set', { config: forCore() });
  await sleep(200);
  ok((await fetch(URL_).then(() => 'open', () => 'closed')) === 'closed', 'switched off → port closed');

  await ctl.call('core.shutdown');
  await new Promise((r) => coreProc.once('exit', r));
  sshd.close(); echo.close();

  console.log('older remote cores (stub engine)');
  {
    const calls = [];
    let feats = ['xfer'];
    const eng = {
      config: { hosts: [], tunnels: [], remotes: [{ id: 'r1', name: 'old-box' }] },
      clients: new Set(), touchState() {}, emitEvent() {},
      remotes: {
        link: () => ({ connect: async () => ({ info: { features: feats } }) }),
        handle: async (op, { method }) => {
          calls.push(method);
          if (method === 'cfg.get') return { hosts: [{ id: 'rh', name: 'rhost', host: '10.0.0.1' }] };
          if (method === 'term.open') return { sid: 'old1' };
          if (method === 'term.close') return true;
          throw new Error(`未知方法：${method}`);
        },
      },
    };
    const m = new McpServer(eng);
    m.opts = { ...m.opts, confirm: false, allowTerminal: true, terminalHosts: { r1: ['rh'] } };
    const ctx = { session: { client: 'a' }, entry: {} };
    const e1 = await m.openTerminal({ machine: 'old-box', host: 'rhost' }, ctx).then(() => '', (e) => e.message);
    ok(/版本较旧/.test(e1) && !calls.includes('term.open'), 'open_terminal on an older core: refused before opening one', JSON.stringify({ e1, calls }));
    feats = ['xfer', 'term.read'];
    calls.length = 0;
    const e2 = await m.openTerminal({ machine: 'old-box', host: 'rhost', waitMs: 0 }, ctx).then(() => '', (e) => e.message);
    await sleep(50);
    ok(e2 && calls.includes('term.open') && calls.includes('term.close'), 'a terminal that cannot be read back is closed again', JSON.stringify({ e2, calls }));

    // a host behind a remote machine: the file goes through it, marked as the agent's
    let relayed = null;
    const job = { id: 'j1', status: 'done', via: 'r1', viaName: 'old-box', total: 20, done: 20, files: 1, filesDone: 1, source: 'mcp' };
    eng.remotes.handle = async (op, { method }) => (method === 'cfg.get' ? { hosts: [{ id: 'rh', name: 'rhost', host: '10.0.0.1' }] } : method === 'sftp.list' ? { path: '/srv', entries: [] } : null);
    eng.remotes.relayUpload = async (id, p) => { relayed = { id, ...p }; return { id: 'j1' }; };
    eng.files = { wait: async () => job, job: () => job };
    m.opts = { ...m.opts, allowFiles: true };
    const local = path.join(require('./tmp').mkTmp('mcp-relay'), 'a.txt');
    fs.writeFileSync(local, 'x');
    const r3 = await m.uploadFile({ machine: 'old-box', host: 'rhost', localPath: local, remoteDir: '/srv' }, ctx).catch((e) => ({ error: e.message }));
    ok(r3.status === 'done' && r3.bytes === 10 && r3.via === 'old-box' && relayed && relayed.id === 'r1' && relayed.hostId === 'rh' && relayed.remoteDir === '/srv' && relayed.paths[0] === local && relayed.source === 'mcp' && relayed.agent === 'a',
      'upload_file to a host behind a remote machine goes through it', JSON.stringify({ r3, relayed }));
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); if (coreProc) coreProc.kill(); process.exit(1); });
