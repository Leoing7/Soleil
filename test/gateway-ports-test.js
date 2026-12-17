'use strict';
// GatewayPorts for reverse tunnels that should listen on every address: where the server listens,
// the root script that switches it on (run for real against temporary files and a stand-in sshd),
// and the tunnel setting the forward up again on a new connection.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parseScope, scopeScript, enableScript, ensureExternal, wantsExternal, LOCAL_ONLY } = require('../src/core/gateway-ports');
const { Tunnel } = require('../src/core/tunnels');

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sd-gw-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const sh = (script, env = {}) => execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...env } });
// The listing and root scripts run under a real POSIX shell; Windows has none.
const posix = { skip: process.platform === 'win32' && 'needs /bin/sh' };
const tool = (dir, name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return f; };

test('which reverse tunnels want every address', () => {
  assert.equal(wantsExternal({ type: 'remote', bindHost: '0.0.0.0' }), true);
  assert.equal(wantsExternal({ type: 'rdynamic', bindHost: '::' }), true);
  assert.equal(wantsExternal({ type: 'remote' }), false);
  assert.equal(wantsExternal({ type: 'remote', bindHost: 'localhost' }), false);
  assert.equal(wantsExternal({ type: 'local', bindHost: '0.0.0.0' }), false);
});

test('listen scope from ss and from macOS netstat', posix, (t) => {
  const linux = tmp(t);
  tool(linux, 'ss', `cat <<'EOF'
State  Recv-Q Send-Q Local Address:Port Peer Address:Port
LISTEN 0      128    127.0.0.1:9000     0.0.0.0:*
LISTEN 0      128    [::1]:9000         [::]:*
LISTEN 0      128    0.0.0.0:19000      0.0.0.0:*
EOF`);
  tool(linux, 'id', 'echo deck');
  let seen = parseScope(sh(scopeScript(9000), { PATH: `${linux}:/usr/bin:/bin`, SSH_CLIENT: '10.0.0.7 51000 22' }));
  assert.deepEqual(seen, { scope: 'local', user: 'deck', addr: '10.0.0.7' });
  seen = parseScope(sh(scopeScript(19000), { PATH: `${linux}:/usr/bin:/bin` }));
  assert.equal(seen.scope, 'external');
  assert.equal(parseScope(sh(scopeScript(8000), { PATH: `${linux}:/usr/bin:/bin` })).scope, null);

  // The netstat branch runs only where there is no ss; the script also searches /usr/sbin and
  // /sbin, where Linux keeps the real one.
  if (['/usr/bin/ss', '/bin/ss', '/usr/sbin/ss', '/sbin/ss'].some((file) => fs.existsSync(file))) {
    assert.equal(parseScope('WHO bad;user 1.2.3.4\nADDR 127.0.0.1').user, '');
    return;
  }
  const mac = tmp(t);
  tool(mac, 'netstat', `cat <<'EOF'
Active Internet connections (including servers)
Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)
tcp4       0      0  127.0.0.1.9000         *.*                    LISTEN
tcp6       0      0  ::1.9000               *.*                    LISTEN
tcp4       0      0  *.29000                *.*                    LISTEN
tcp4       0      0  10.0.0.2.9000          10.0.0.9.50000         ESTABLISHED
EOF`);
  assert.equal(parseScope(sh(scopeScript(9000), { PATH: `${mac}:/usr/bin:/bin` })).scope, 'local');
  assert.equal(parseScope(sh(scopeScript(29000), { PATH: `${mac}:/usr/bin:/bin` })).scope, 'external');
  assert.equal(parseScope('WHO bad;user 1.2.3.4\nADDR 127.0.0.1').user, '');

  // netstat that leaves the socket out: lsof finds it
  const hidden = tmp(t);
  tool(hidden, 'netstat', 'echo "tcp4 0 0 127.0.0.1.13389 *.* LISTEN"');
  tool(hidden, 'lsof', `cat <<'EOF'
COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
sshd 100 deck 12u IPv4 0x1 0t0 TCP *:39000 (LISTEN)
EOF`);
  assert.equal(parseScope(sh(scopeScript(39000), { PATH: `${hidden}:/usr/bin:/bin` })).scope, 'external');
});

// A stand-in sshd: -t fails on a line "BROKEN"; -T prints the first GatewayPorts it reads, with
// Include expanded in place, and with -C a Match block's value wins (as a real Match would).
function fakeSshd(dir) {
  return tool(dir, 'sshd', `mode=$1; shift
conf=$CONF_UNDER_TEST
expand() { while IFS= read -r l; do
  case "$l" in Include*) for f in $(echo "$l" | awk '{print $2}'); do [ -f "$f" ] && cat "$f"; done ;; *) echo "$l" ;; esac
done < "$conf"; }
if [ "$mode" = -t ]; then expand | grep -q BROKEN && exit 1; exit 0; fi
all=$(expand)
if [ "$1" = -C ] && echo "$all" | grep -q '^Match'; then v=$(echo "$all" | sed -n '/^Match/,$p' | awk 'tolower($1)=="gatewayports"{print $2; exit}'); [ -n "$v" ] && { echo "gatewayports $v"; exit 0; }; fi
v=$(echo "$all" | sed '/^Match/,$d' | awk 'tolower($1)=="gatewayports"{print $2; exit}')
echo "gatewayports \${v:-no}"`);
}

function sandbox(t, main, dropDir = true) {
  const dir = tmp(t);
  const conf = path.join(dir, 'sshd_config');
  const d = path.join(dir, 'sshd_config.d');
  if (dropDir) fs.mkdirSync(d);
  fs.writeFileSync(conf, main.replace(/@D@/g, d), { mode: 0o600 });
  const run = (opts = {}) => sh(enableScript({ conf, dir: d, sshd: fakeSshd(dir), reload: false, ...opts }), { CONF_UNDER_TEST: conf }).trim();
  return { conf, d, drop: path.join(d, '00-ssh-deck-gatewayports.conf'), run, read: () => fs.readFileSync(conf, 'utf8'), dir };
}

test('root script: a drop-in where sshd_config includes the directory', posix, (t) => {
  const s = sandbox(t, 'Include @D@/*.conf\nPort 22\n');
  const before = s.read();
  assert.equal(s.run(), `OK ${s.drop}`);
  assert.match(fs.readFileSync(s.drop, 'utf8'), /^# Added by Soleil.*\nGatewayPorts clientspecified\n$/);
  assert.equal(s.read(), before, 'the main file is left alone');
  assert.equal(s.run(), 'ALREADY');
});

test('root script: top of the main file when there is no Include, with a backup', posix, (t) => {
  const s = sandbox(t, 'Port 22\nGatewayPorts no\n', false);
  assert.equal(s.run(), `OK ${s.conf}`);
  assert.match(s.read(), /^# Added by Soleil.*\nGatewayPorts clientspecified\nPort 22\nGatewayPorts no\n$/);
  assert.equal((fs.statSync(s.conf).mode & 0o777).toString(8), '600', 'permissions kept');
  const bak = fs.readdirSync(s.dir).filter((f) => f.startsWith('sshd_config.ssh-deck-'));
  assert.equal(bak.length, 1);
  assert.equal(fs.readFileSync(path.join(s.dir, bak[0]), 'utf8'), 'Port 22\nGatewayPorts no\n');
});

test('root script: an earlier "GatewayPorts no" beats the drop-in, so the main file gets it first', posix, (t) => {
  const s = sandbox(t, 'GatewayPorts no\nInclude @D@/*.conf\n');
  assert.equal(s.run(), `OK ${s.conf}`);
  assert.equal(fs.existsSync(s.drop), false, 'the drop-in that did not take is gone');
  assert.match(s.read(), /^# Added by Soleil.*\nGatewayPorts clientspecified\nGatewayPorts no\n/);
});

test('root script: rolls back when a Match block overrides it or the result does not validate', posix, (t) => {
  const m = sandbox(t, 'Include @D@/*.conf\nMatch User deck\n  GatewayPorts no\n');
  const before = m.read();
  assert.equal(m.run({ user: 'deck', addr: '10.0.0.7' }), 'ERR override');
  assert.equal(m.read(), before);
  assert.equal(fs.existsSync(m.drop), false);

  const b = sandbox(t, 'BROKEN\n', false);
  assert.equal(b.run(), 'ERR invalid');
  assert.equal(b.read(), 'BROKEN\n');
});

test('root script: already on, or no sshd at all', posix, (t) => {
  const s = sandbox(t, 'GatewayPorts clientspecified\n');
  assert.equal(s.run(), 'ALREADY');
  assert.equal(sh(enableScript({ conf: s.conf, sshd: path.join(s.dir, 'none') }), { CONF_UNDER_TEST: s.conf }).trim(), 'ERR nosshd');
});

// ---- the remote side, through a fake connection ----

const decode = (cmd) => {
  const b64 = cmd.match(/printf %s ([A-Za-z0-9+/=]+) \| base64 -d \| sh$/) || cmd.match(/ sh ([A-Za-z0-9+/=]+)$/);
  return b64 ? Buffer.from(b64[1], 'base64').toString() : cmd;
};

function fakeConn({ scope = 'local', root = 'OK /etc/ssh/sshd_config.d/00-ssh-deck-gatewayports.conf', ver = 'SSH-2.0-OpenSSH_9.6' } = {}) {
  const conn = new EventEmitter();
  conn.client = { _remoteVer: ver };
  conn.state = 'ready';
  conn.calls = [];
  conn.exec = async (cmd, opts = {}) => {
    const script = decode(cmd);
    conn.calls.push({ script, sudo: cmd.includes('sudo -k -S'), input: opts.input ? String(opts.input) : null });
    if (script.includes('SDPOSIX')) return { stdout: 'SDPOSIX\n', stderr: '', code: 0 };
    if (script.includes('WHO')) return { stdout: `WHO deck 10.0.0.7\nADDR ${scope === 'local' ? '127.0.0.1' : '0.0.0.0'}\n`, stderr: '', code: 0 };
    if (cmd.includes('sudo -k -S')) return { stdout: `${root}\n`, stderr: '', code: 0 };
    throw new Error(`unexpected command ${script}`);
  };
  conn.forwards = new Set();
  conn.forwardIn = async (_host, port) => { const p = port || 45000; conn.forwards.add(p); return p; };
  conn.unforwardIn = (_host, port) => conn.forwards.delete(port);
  conn.refs = 0;
  conn.unref = () => { conn.refs--; };
  return conn;
}

const engineWith = (sudo) => ({ files: { _sudo: sudo }, touchState() {} });

test('listening everywhere already: nothing asked, nothing run as root', async () => {
  const conn = fakeConn({ scope: 'external' });
  let asked = 0;
  const r = await ensureExternal({ engine: engineWith(async () => { asked++; return { pw: null }; }), conn, hostId: 'h', port: 9000, interactive: true });
  assert.deepEqual(r, { status: 'ok' });
  assert.equal(asked, 0);
  assert.equal(conn.calls.some((c) => c.sudo), false);
});

test('loopback only: sudo with the login password, GatewayPorts switched on', async () => {
  const conn = fakeConn();
  const seen = [];
  const r = await ensureExternal({
    engine: engineWith(async (c, id, why, opts) => { seen.push({ id, why, opts }); return { pw: 'synthetic-login-fixture' }; }),
    conn, hostId: 'h', port: 9000, interactive: false,
  });
  assert.deepEqual(r, { status: 'fixed' });
  assert.deepEqual(seen.map((s) => [s.id, s.opts.ask]), [['h', false]], 'a background start does not prompt');
  const root = conn.calls.find((c) => c.sudo);
  assert.equal(root.input, 'synthetic-login-fixture\n');
  assert.match(root.script, /GatewayPorts clientspecified/);
  assert.match(root.script, /-C 'user=deck,host=10\.0\.0\.7,addr=10\.0\.0\.7'/);
});

test('loopback only and it cannot be switched on: the reason comes back', async () => {
  const declined = await ensureExternal({ engine: engineWith(async () => { throw new Error('已取消'); }), conn: fakeConn(), hostId: 'h', port: 9000, interactive: true });
  assert.equal(declined.status, 'local');
  assert.equal(declined.note, `${LOCAL_ONLY}：未能开启 GatewayPorts（已取消）`);
  const override = await ensureExternal({ engine: engineWith(async () => ({ pw: null })), conn: fakeConn({ root: 'ERR override' }), hostId: 'h', port: 9000 });
  assert.match(override.note, /Match 段覆盖/);
  const reload = await ensureExternal({ engine: engineWith(async () => ({ pw: null })), conn: fakeConn({ root: 'RELOAD /etc/ssh/sshd_config' }), hostId: 'h', port: 9000 });
  assert.match(reload.note, /重启服务器 sshd 后生效/);
  let asked = 0;
  const windows = await ensureExternal({ engine: engineWith(async () => { asked++; return { pw: null }; }), conn: fakeConn({ ver: 'SSH-2.0-OpenSSH_for_Windows_9.5' }), hostId: 'h', port: 9000 });
  assert.match(windows.note, /Windows 服务器需在 sshd_config/);
  assert.equal(asked, 0);
});

test('a tunnel switches GatewayPorts on and comes back on a new connection', async (t) => {
  const first = fakeConn();
  const second = fakeConn({ scope: 'external' });
  const conns = [first, second];
  const invalidated = [];
  const engine = {
    ...engineWith(async () => ({ pw: null })),
    pool: { acquire: async () => { const c = conns.shift(); c.refs++; return c; }, invalidate: (id) => invalidated.push(id) },
  };
  const tunnel = new Tunnel(engine, { id: 'r', type: 'remote', bindHost: '0.0.0.0', bindPort: 9000, destHost: '127.0.0.1', destPort: 80, hostId: 'h' });
  t.after(() => tunnel.stop());
  await tunnel.start({ interactive: true });
  assert.equal(tunnel.status, 'running');
  assert.equal(tunnel.error, null);
  assert.deepEqual(invalidated, ['h']);
  assert.equal(first.forwards.size, 0, 'the loopback forward was taken down');
  assert.equal(first.refs, 0);
  assert.equal(tunnel.conn, second);
  assert.deepEqual([...second.forwards], [9000]);
  assert.equal(second.calls.some((c) => c.sudo), false);
});

test('a tunnel that cannot get GatewayPorts runs on loopback with a notice, and asks only once', async (t) => {
  const conn = fakeConn();
  let asked = 0;
  const engine = {
    ...engineWith(async () => { asked++; throw new Error('sudo 密码不正确'); }),
    pool: { acquire: async () => { conn.refs++; return conn; }, invalidate: () => assert.fail('no new connection') },
  };
  const tunnel = new Tunnel(engine, { id: 'r', type: 'rdynamic', bindHost: '0.0.0.0', bindPort: 0, hostId: 'h' });
  t.after(() => tunnel.stop());
  await tunnel.start({ interactive: true });
  assert.equal(tunnel.status, 'running');
  assert.equal(tunnel.error, `${LOCAL_ONLY}：未能开启 GatewayPorts（sudo 密码不正确）`);
  assert.equal(tunnel.remotePort, 45000);
  const ready = new Promise((resolve) => tunnel.once('running', resolve));
  conn.forwards.clear();
  conn.emit('close');
  tunnel.kick();
  await ready;
  assert.equal(asked, 1, 'a reconnect does not ask again');
  assert.equal(tunnel.error, `${LOCAL_ONLY}：未能开启 GatewayPorts（sudo 密码不正确）`);
});

test('a tunnel asked to stay on loopback never checks', async (t) => {
  const conn = fakeConn();
  const tunnel = new Tunnel({ ...engineWith(async () => assert.fail('no sudo')), pool: { acquire: async () => conn } },
    { id: 'r', type: 'remote', bindPort: 9000, destHost: '127.0.0.1', destPort: 80, hostId: 'h' });
  t.after(() => tunnel.stop());
  await tunnel.start({ interactive: true });
  assert.equal(tunnel.status, 'running');
  assert.equal(conn.calls.length, 0);
});
