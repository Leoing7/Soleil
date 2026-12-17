// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { test } = require('node:test');
const { Engine } = require('../src/core/engine');
const { Routes, validRule } = require('../src/core/routes');
const { parseCidr, contains, parseLinuxRoutes, parseMacRoutes, parseWindowsRoutes, sortRoutes } = require('../src/core/route-net');
const { APPLY } = require('../src/core/route-scripts');
const { shScript } = require('../src/core/rexec');

const ok = (stdout) => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false });
const fail = (stderr) => ({ code: 1, stdout: '', stderr, timedOut: false, truncated: false });
const hostId = 'host-fixture';

const macNetstat = `Routing tables

Internet:
Destination        Gateway            Flags               Netif Expire
default            192.168.50.1       UGScg                 en0
10.20.30/24       link#16            UC               feth2149      !
10.20.30.24       02:00:5e:10:00:01  UHLWIi           feth2149    823
127                127.0.0.1          UCS                   lo0
172.20/16          192.168.50.9       UGSc                  en0
192.168.50         link#7             UCS                   en0      !
224.0.0/4          link#7             UmCS                  en0      !

Internet6:
Destination                             Gateway                                 Flags               Netif Expire
default                                 fe80::%utun0                            UGcIg               utun0
::1                                     ::1                                     UHL                   lo0
fe80::%lo0/64                           fe80::1%lo0                             UcI                   lo0
fd00:1::/64                             fe80::1%en0                             UGSc                  en0
`;

const linuxIp = `default via 192.168.1.1 dev eth0 proto dhcp src 192.168.1.5 metric 100
10.8.0.0/24 via 10.8.0.1 dev tun0
unreachable 10.99.0.0/16 proto static
default proto static metric 50
\tnexthop via 10.0.0.1 dev eth1 weight 1
\tnexthop via 10.0.0.2 dev eth2 weight 1
192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.5
@@SDV6
::1 dev lo proto kernel metric 256 pref medium
2001:db8::/64 dev eth0 proto ra metric 100 pref medium
default via fe80::1 dev eth0 proto ra metric 1024 expires 1790sec
`;

const windowsJson = '﻿' + JSON.stringify([
  { dest: '0.0.0.0/0', hop: '192.168.50.1', iface: 'WLAN', family: 'IPv4', proto: 'NetMgmt', metric: 35 },
  { dest: '255.255.255.255/32', hop: '0.0.0.0', iface: 'WLAN', family: 'IPv4', proto: 'Local', metric: 281 },
  { dest: '192.168.50.20/32', hop: '0.0.0.0', iface: 'WLAN', family: 'IPv4', proto: 'Local', metric: 281 },
  { dest: '10.20.30.0/24', hop: '0.0.0.0', iface: 'ZeroTier One', family: 'IPv4', proto: 'Local', metric: 291 },
  { dest: 'ff00::/8', hop: '::', iface: 'WLAN', family: 'IPv6', proto: 'Local', metric: 281 },
]);

test('CIDR parsing masks host bits and matches IPv4, IPv6 and mapped addresses', () => {
  assert.deepEqual(parseCidr('10.1.2.3/8'), { family: 4, addr: '10.0.0.0', prefix: 8, cidr: '10.0.0.0/8', host: false });
  assert.equal(parseCidr('2001:DB8:0:0:1::1/32')?.cidr, '2001:db8::/32');
  assert.equal(parseCidr('192.168.1.7')?.cidr, '192.168.1.7/32');
  assert.equal(parseCidr('fe80::1%en0')?.cidr, 'fe80::1/128');
  for (const bad of ['', '10.0.0.0/33', '1.2.3', 'x::y', '::1/129', '1:2:3:4:5:6:7:8:9', 'a;b']) assert.equal(parseCidr(bad), null, bad);
  assert.equal(contains('10.0.0.0/8', '10.3.4.5'), true);
  assert.equal(contains('10.0.0.0/8', '::ffff:10.3.4.5'), true);
  assert.equal(contains('10.0.0.0/8', '11.0.0.1'), false);
  assert.equal(contains('2001:db8::/32', '2001:db8:0:1::5'), true);
  assert.equal(contains('2001:db8::/32', '10.0.0.1'), false);
});

test('route listings parse on Linux, macOS and Windows', () => {
  const linux = sortRoutes(parseLinuxRoutes(linuxIp));
  assert.deepEqual(linux.filter((r) => r.family === 4 && r.isDefault).map((r) => [r.gateway, r.iface, r.metric, r.proto]),
    [['10.0.0.1', 'eth1', 50, 'static'], ['10.0.0.2', 'eth2', 50, 'static'], ['192.168.1.1', 'eth0', 100, 'dhcp']]);
  assert.deepEqual(linux.find((r) => r.dest === '10.99.0.0/16'), { family: 4, dest: '10.99.0.0/16', prefix: 16, gateway: null, iface: null, metric: null, proto: 'unreachable', isDefault: false, local: false });
  assert.equal(linux.find((r) => r.dest === '192.168.1.0/24')?.gateway, null);
  assert.equal(linux.find((r) => r.dest === '::1/128')?.local, true);
  assert.equal(linux.find((r) => r.family === 6 && r.isDefault)?.gateway, 'fe80::1');

  const mac = parseMacRoutes(macNetstat);
  const dests = mac.map((r) => r.dest);
  assert.ok(dests.includes('10.20.30.0/24') && dests.includes('192.168.50.0/24') && dests.includes('172.20.0.0/16') && dests.includes('fd00:1::/64'));
  assert.equal(dests.includes('10.20.30.24/32'), false, 'neighbour cache entries are not routes');
  assert.equal(mac.find((r) => r.dest === '127.0.0.0/8')?.local, true);
  assert.equal(mac.find((r) => r.dest === '224.0.0.0/4')?.local, true);
  assert.equal(mac.find((r) => r.dest === '10.20.30.0/24')?.gateway, null);
  assert.equal(mac.find((r) => r.dest === '172.20.0.0/16')?.gateway, '192.168.50.9');
  assert.equal(mac.find((r) => r.family === 6 && r.isDefault)?.iface, 'utun0');

  const win = parseWindowsRoutes(windowsJson);
  assert.equal(win.length, 5);
  assert.deepEqual(win[0], { family: 4, dest: '0.0.0.0/0', prefix: 0, gateway: '192.168.50.1', iface: 'WLAN', metric: 35, proto: 'NetMgmt', isDefault: true, local: false });
  assert.deepEqual(win.filter((r) => r.local).map((r) => r.dest), ['255.255.255.255/32', '192.168.50.20/32', 'ff00::/8']);
  assert.equal(win.find((r) => r.dest === '10.20.30.0/24')?.gateway, null);
  assert.equal(parseWindowsRoutes(JSON.stringify({ dest: '10.0.0.0/8', hop: '10.1.1.1', family: 'IPv4' })).length, 1);
  assert.throws(() => parseWindowsRoutes('not json'), /Windows/);
});

test('rules are checked before any command is built', () => {
  assert.deepEqual(validRule({ dest: '10.8.1.9/24', gateway: '192.168.1.1', metric: '20', name: ' 实验室 ' }, 'Linux'),
    { family: 4, dest: '10.8.1.0/24', addr: '10.8.1.0', host: false, gateway: '192.168.1.1', iface: null, metric: 20, name: '实验室', firewall: true });
  assert.equal(validRule({ dest: '10.9.9.9', iface: 'en0', firewall: false }, 'Darwin').host, true);
  const bad = [
    [{ dest: '0.0.0.0/0', gateway: '1.1.1.1' }, /默认路由/],
    [{ dest: '::/0', iface: 'eth0' }, /默认路由/],
    [{ dest: '10.0.0.0/8' }, /网关或选择接口/],
    [{ dest: '10.0.0.0/8', gateway: 'fe80::1' }, /IPv4/],
    [{ dest: '10.0.0.0/8', gateway: '10.0.0.0/24' }, /IPv4/],
    [{ dest: '10.0.0.0/8', iface: "eth0'; reboot" }, /接口名称/],
    [{ dest: '10.0.0.0/8', iface: 'eth0\nx' }, /接口名称/],
    [{ dest: '10.0.0.0/8', gateway: '10.0.0.1', metric: '-1' }, /跃点/],
    [{ dest: '10.0.0.0/8', gateway: '10.0.0.1', metric: 'abc' }, /跃点/],
    [{ dest: '10.0.0.0/8; rm', gateway: '10.0.0.1' }, /格式/],
  ];
  for (const [params, message] of bad) assert.throws(() => validRule(params, 'Linux'), message, JSON.stringify(params));
  assert.throws(() => validRule({ dest: '10.0.0.0/8', gateway: '10.0.0.1', metric: 5 }, 'Darwin'), /macOS/);
});

const rule = (extra = {}) => ({ id: 'rule-1', ...validRule({ dest: '10.8.0.0/24', gateway: '192.168.1.1', ...extra }, 'Linux') });

test('switching a rule builds matching add and remove commands with firewall rules', () => {
  const linuxOn = APPLY.Linux(rule({ metric: 30 }), true);
  assert.match(linuxOn, /ip -4 route add '10\.8\.0\.0\/24' via '192\.168\.1\.1' metric 30/);
  assert.match(linuxOn, /iptables -I INPUT -s '10\.8\.0\.0\/24' -m comment --comment 'sshdeck-route-rule-1' -j ACCEPT/);
  assert.match(linuxOn, /iptables -I OUTPUT -d '10\.8\.0\.0\/24'/);
  const linuxOff = APPLY.Linux(rule({ metric: 30 }), false);
  assert.match(linuxOff, /ip -4 route del '10\.8\.0\.0\/24' via '192\.168\.1\.1' metric 30/);
  assert.match(linuxOff, /iptables -D INPUT/);
  assert.match(linuxOff, /iptables -D OUTPUT/);
  assert.doesNotMatch(APPLY.Linux(rule({ firewall: false }), true), /iptables -I/);
  assert.match(APPLY.Linux({ id: 'r6', ...validRule({ dest: 'fd00:1::/64', iface: 'eth0' }, 'Linux') }, true), /ip -6 route add 'fd00:1::\/64' dev 'eth0'[\s\S]*ip6tables -I INPUT/);

  assert.match(APPLY.Darwin(rule(), true), /route -n add -net '10\.8\.0\.0\/24' '192\.168\.1\.1'/);
  assert.match(APPLY.Darwin({ id: 'h', ...validRule({ dest: '10.9.9.9', iface: 'utun3' }, 'Darwin') }, true), /route -n add -host '10\.9\.9\.9' -interface 'utun3'/);
  assert.match(APPLY.Darwin(rule(), false), /route -n delete -net '10\.8\.0\.0\/24' '192\.168\.1\.1'/);
  assert.doesNotMatch(APPLY.Darwin(rule(), true), /pfctl|firewall/i);

  const winOn = APPLY.Windows(rule({ iface: 'Wi-Fi 2' }), true);
  assert.match(winOn, /PolicyStore = 'ActiveStore'/);
  assert.match(winOn, /\$p\.InterfaceAlias = 'Wi-Fi 2'/);
  assert.match(winOn, /New-NetFirewallRule -Name 'SSHDeck-Route-rule-1-In'[^\n]*-Direction Inbound -RemoteAddress '10\.8\.0\.0\/24'/);
  assert.match(winOn, /New-NetFirewallRule -Name 'SSHDeck-Route-rule-1-Out'[^\n]*-Direction Outbound/);
  assert.match(APPLY.Windows(rule(), true), /Find-NetRoute -RemoteIPAddress '192\.168\.1\.1'/);
  const winOff = APPLY.Windows(rule(), false);
  assert.match(winOff, /Remove-NetRoute/);
  assert.match(winOff, /Remove-NetFirewallRule -Name @\('SSHDeck-Route-rule-1-In', 'SSHDeck-Route-rule-1-Out'\)/);
});

// A fake SSH connection: decodes the scripts it is asked to run and answers like the remote system.
function decode(command) {
  const sh = /^printf %s (\S+) \| base64 -d \| sh$/.exec(command);
  if (sh) return { kind: 'sh', script: Buffer.from(sh[1], 'base64').toString('utf8') };
  const sudo = /sudo -k -S -p "" sh -c .* sh (\S+)$/.exec(command);
  if (sudo) return { kind: 'sudo', script: Buffer.from(sudo[1], 'base64').toString('utf8') };
  const ps = /-EncodedCommand (\S+)$/.exec(command);
  if (ps) {
    let text = Buffer.from(ps[1], 'base64').toString('utf16le');
    const z = /FromBase64String\('([^']+)'\)/.exec(text);
    if (z && /GZipStream/.test(text)) text = zlib.gunzipSync(Buffer.from(z[1], 'base64')).toString('utf8');
    return { kind: 'ps', script: text };
  }
  return { kind: 'raw', script: command };
}

function fixture(platform, { uid = '1000', client = '203.0.113.7 51234 22', admin = true, table = '', failAdd = '' } = {}) {
  const runs = [];
  let sudoAsked = 0;
  const conn = {
    client: { _remoteVer: platform === 'Windows' ? 'OpenSSH_for_Windows_9.5' : 'OpenSSH_9.6' },
    async exec(command, options = {}) {
      if (command === shScript('echo SDPOSIX')) return ok('SDPOSIX');
      if (command === 'uname -s') return ok(platform);
      const { kind, script } = decode(command);
      runs.push({ kind, script, input: options.input ? String(options.input) : '' });
      if (/SSH_CLIENT/.test(script)) return ok(platform === 'Windows' ? JSON.stringify({ admin, client }) : `${uid}\n${client}\n`);
      if (/route show|netstat -rn|Get-NetIPInterface/.test(script)) return ok(table);
      if (failAdd && /route add|New-NetRoute/.test(script)) return fail(`ERR ${failAdd}`);
      return ok(platform === 'Windows' ? 'FW' : /iptables -I/.test(script) ? 'FW\n' : 'OK\n');
    },
    unref() {},
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-routes-'));
  const hosts = [{ id: hostId, host: 'fixture.invalid', username: 'fixture' }];
  const engine = {
    cfgDir: dir, store: null,
    host: (id) => hosts.find((h) => h.id === id),
    pool: { async acquire(id) { assert.equal(id, hostId); return conn; } },
    files: { async _sudo(target, id) { assert.equal(target, conn); assert.equal(id, hostId); sudoAsked++; return { pw: 'synthetic-sudo-fixture' }; } },
  };
  return { routes: new Routes(engine), runs, dir, hosts, sudoAsked: () => sudoAsked, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('a Linux host lists routes and switches a rule through sudo, keeping the rule on disk', async (t) => {
  const f = fixture('Linux', { table: linuxIp });
  t.after(f.cleanup);
  const listed = await f.routes.handle('routes.list', { machine: hostId });
  assert.equal(listed.platform, 'Linux');
  assert.equal(listed.firewall, true);
  assert.equal(listed.routes.length, parseLinuxRoutes(linuxIp).length);
  assert.ok(f.runs.every((run) => run.kind === 'sh'), 'reading needs no sudo');

  const added = await f.routes.handle('routes.add', { machine: hostId, dest: '10.20.0.0/16', gateway: '192.168.1.1', name: '实验室' });
  assert.equal(added.firewall, 'added');
  const sudoRun = f.runs.find((run) => run.kind === 'sudo');
  assert.ok(sudoRun && /ip -4 route add '10\.20\.0\.0\/16' via '192\.168\.1\.1'/.test(sudoRun.script));
  assert.equal(sudoRun.input, 'synthetic-sudo-fixture\n');
  const saved = JSON.parse(fs.readFileSync(path.join(f.dir, 'routes.json'), 'utf8'));
  assert.deepEqual(saved.rules.map((r) => [r.machine, r.dest, r.enabled, r.firewall]), [[hostId, '10.20.0.0/16', true, true]]);
  await assert.rejects(f.routes.handle('routes.add', { machine: hostId, dest: '10.20.1.1/16', gateway: '192.168.1.1' }), /相同/);

  // after a restart the route is gone from the table: the rule stays, shown as not active
  const again = await f.routes.handle('routes.list', { machine: hostId });
  assert.deepEqual(again.rules.map((r) => [r.dest, r.active]), [['10.20.0.0/16', false]]);

  const id = added.rule.id;
  f.runs.length = 0;
  await f.routes.handle('routes.disable', { id });
  assert.match(f.runs.at(-1)?.script || '', /ip -4 route del '10\.20\.0\.0\/16'[\s\S]*iptables -D INPUT/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'routes.json'), 'utf8')).rules[0].enabled, false);
  await f.routes.handle('routes.remove', { id });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dir, 'routes.json'), 'utf8')).rules, []);
  await assert.rejects(f.routes.handle('routes.enable', { id }), /不存在/);
});

test('a route over the SSH client address, a failed add and an unknown host change nothing recorded', async (t) => {
  const f = fixture('Linux', { client: '10.20.5.6 51234 22', table: linuxIp });
  t.after(f.cleanup);
  await assert.rejects(f.routes.handle('routes.add', { machine: hostId, dest: '10.20.0.0/16', gateway: '192.168.1.1' }), /10\.20\.5\.6/);
  assert.equal(f.runs.some((run) => / add /.test(run.script)), false);
  const g = fixture('Linux', { failAdd: 'RTNETLINK answers: File exists' });
  t.after(g.cleanup);
  await assert.rejects(g.routes.handle('routes.add', { machine: hostId, dest: '10.30.0.0/16', gateway: '192.168.1.1' }), /File exists/);
  assert.equal(fs.existsSync(path.join(g.dir, 'routes.json')), false);
  await assert.rejects(g.routes.handle('routes.list', { machine: 'nobody' }), /主机无效/);
  await assert.rejects(g.routes.handle('routes.bogus', {}), /未知方法/);
});

test('root needs no sudo; a removed host only drops the record', async (t) => {
  const f = fixture('Linux', { uid: '0', table: linuxIp });
  t.after(f.cleanup);
  const added = await f.routes.handle('routes.add', { machine: hostId, dest: '10.40.0.0/16', iface: 'eth0', firewall: false });
  assert.equal(added.firewall, 'skipped');
  assert.equal(f.sudoAsked(), 0);
  assert.ok(f.runs.some((run) => run.kind === 'sh' && /ip -4 route add '10\.40\.0\.0\/16' dev 'eth0'/.test(run.script)));
  f.hosts.length = 0;
  f.runs.length = 0;
  await f.routes.handle('routes.remove', { id: added.rule.id });
  assert.equal(f.runs.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dir, 'routes.json'), 'utf8')).rules, []);
});

test('a Windows host needs an administrator session and gets firewall rules', async (t) => {
  const user = fixture('Windows', { admin: false, table: windowsJson });
  t.after(user.cleanup);
  assert.equal((await user.routes.handle('routes.list', { machine: hostId })).routes.length, 5);
  await assert.rejects(user.routes.handle('routes.add', { machine: hostId, dest: '10.50.0.0/16', gateway: '192.168.50.1' }), /管理员/);
  const admin = fixture('Windows', { admin: true, table: windowsJson });
  t.after(admin.cleanup);
  const added = await admin.routes.handle('routes.add', { machine: hostId, dest: '10.50.0.0/16', gateway: '192.168.50.1', metric: 5 });
  assert.equal(added.firewall, 'added');
  const run = admin.runs.find((r) => /New-NetRoute/.test(r.script));
  assert.ok(run && run.kind === 'ps');
  assert.match(run.script, /\$p\.RouteMetric = 5/);
  assert.match(run.script, /SSHDeck-Route-[0-9a-f-]+-Out/);
  assert.match(run.script, /\[Console\]::Out\.WriteLine\(\$SDOUT\)/);
});

test('the engine routes the RPCs and advertises the feature', async () => {
  const calls = [];
  const fake = { routes: { handle: (method, params) => { calls.push([method, params]); return 'done'; } } };
  for (const method of ['routes.list', 'routes.add', 'routes.enable', 'routes.disable', 'routes.remove']) {
    assert.equal(await Engine.prototype.handle.call(fake, method, { id: 'x' }), 'done');
  }
  assert.deepEqual(calls.map(([m]) => m), ['routes.list', 'routes.add', 'routes.enable', 'routes.disable', 'routes.remove']);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'engine.js'), 'utf8'), /'ports', 'routes'/);
});
