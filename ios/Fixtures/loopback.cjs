// @ts-check
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { utils } = require('ssh2');
const { startFakeSshd } = require('../../test/fake-sshd');
const desktop = process.env.SSHDECK_IOS_PAIR_SENDER || path.resolve(__dirname, '../..');
const { createLanShare } = require(path.join(desktop, 'src/main/lan-share.js'));
const { Peer } = require('../../src/shared/rpc');

const unitMode = process.argv.includes('--core-tests');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-ios-fixture-'));
const sshds = [];
const sockets = new Set();
const servers = [];
let currentPair;
let closed = false;
const samplePng = 'iVBORw0KGgoAAAANSUhEUgAAAUAAAACwCAIAAADxFyBQAAADAklEQVR42u3d0c1gQBiGUV2IRAUuXWtKMRK3alGQFnSAGMyYOclzv/v+vhObTXZVbVNL+mmVH4EEsCSAJQEsASwJYEkASwJYAlgSwJIAlgCWBLAkgCUBLAEsCWBJAEsCWAJYEsCSAJYAlgSwJIAlfQR4m8bonf4m53X5OBcmgAGWAAZYAAMMsPwlliSAJYAlASwJYClq//o7S4AlgCWAAZYABlgCWAIYYAlggCWA3wQ89J2UQSGAr/8q3sCSNzDAEsASwABLAAOswo4YYAlggAUwwADLEdsOsAAGWAADDLAcse0AyxHbDrAABlgAAwywHLHtAAtggCWAARbAtgMsR2w7wAIYYAEMMMByxLYDrLyPeJvG2wEsAQywAAYYYAEMMMACGGABDLCPm8kHvo4LAezjZpI3sD9CC2CAARbAAAMsgAEWwAADLIABBlgAAwywAAbYEfs3sQAD7IhtBxhggAEGWAADDLAjth1ggAEGGGCAAQYYYIABBhhgR2w7wAADDDDAAhhggAEGGGCAHTHAAAMMMMAAAwwwwAA7YtsBBhhggAEGGGCAAQYYYIABdsS2A5wAYB/4evYDXz5u5uNm3sDewN7A3sAAO2LbAQbYEdsOMMAAAwywI7YdYIAdse0AA+yIbQcYYIABliO2HWCAHbHtAAMMMMAAO2LbAQbYEdsOMMCO2HaAAQYYYIAdse0AA+yIbQcYYEdse1aAHbHtAAPsiG0HGGBHbDvAHqTttgPsiG0HGGBHbDvAADti2wH2IG23HWBHbDvAADti233czEeubLe94I+beQvZ7g0MsCO2HWCAHbHtAHuQttsOsCO2HWCAHbHtAAPsiG0H2IO03XaAHbHtAAPsiG0H2IO03XaAHbHtAAPsiG0HGGBHbDvAHqTttgPsiG0HGGBHbDvAADti2wH2IG0HGGBHbDvAsf9TOynXingDSwJYAlgSwJIAlgSwBLAkgCUBLAEsCWBJAEsCWAJYEsCSAJYA9lOQAJYEsCSAJYAlASwJYEkASwBLSqEdDSsb4Z7H41AAAAAASUVORK5CYII=';
const book = [
  { id: 'cmd', kind: 'cmd', title: '查看服务日志', text: 'journalctl -u {{服务|nginx,api-worker=nginx}} -n {{行数|50,100=50}}', createdAt: 1, updatedAt: 1 },
  { id: 'note', kind: 'note', title: '值班手册', text: '## 发布前检查\n- 核对环境标签\n- 先采样 CPU、内存和磁盘\n\n**生产命令**执行前先预览。用 \`tmux\` 保留会话。\n\n\`\`\`sh\njournalctl -u nginx -n 50\n\`\`\`\n\n<script>fixture()</script>', createdAt: 1, updatedAt: 1 },
  { id: 'credential', kind: 'secret', title: '值班凭据', text: '本机假服务的测试条目', user: 'tester', createdAt: 1, updatedAt: 1 },
];
const notebookSecret = crypto.randomBytes(24).toString('base64url');
const backendToken = crypto.randomBytes(24).toString('base64url');
const forwardPorts = new Set();

function loopbackServer(server) {
  servers.push(server);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function temporaryHome(name) {
  const userFS = path.join(root, name);
  const home = path.join(userFS, 'home', 'tester');
  fs.mkdirSync(path.join(home, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(home, 'README.md'), '# SSH Deck fixture\n\nThis is a test home directory.\nDeployments are simulated locally.\n');
  fs.writeFileSync(path.join(home, 'fixture.png'), Buffer.from(samplePng, 'base64'));
  fs.writeFileSync(path.join(home, 'projects', 'deploy.txt'), 'local smoke fixture\n');
  return userFS;
}

let remoteRunning = false;
const remoteTunnel = { id: 'remote-fixture', name: '常驻数据库转发', type: 'local', group: '生产' };

function bridge(channel) {
  const peer = new Peer(channel);
  peer.on('sockerror', () => {});
  let authenticated = false;
  peer.notify('bridge', { token: backendToken, platform: 'linux', node: 'fixture' });
  peer.on('request', ({ id, method, params }) => {
    if (!authenticated) {
      if (method !== 'hello' || params?.token !== backendToken) {
        peer.replyError(id, new Error('unauthorized'));
        peer.close();
      } else {
        authenticated = true;
        peer.reply(id, { version: '0.7.0', configured: true });
      }
      return;
    }
    if (method === 'cfg.get') peer.reply(id, { tunnels: [remoteTunnel] });
    else if (method === 'state.get') {
      peer.reply(id, { tunnels: [{ id: remoteTunnel.id, status: remoteRunning ? 'running' : 'stopped',
        ...(remoteRunning ? { appliedRoute: { hostId: 'primary', viaHostIds: [], direct: true } } : {}) }] });
    } else if (['tunnel.start', 'tunnel.stop'].includes(method) && params?.id === remoteTunnel.id) {
      remoteRunning = method === 'tunnel.start';
      peer.reply(id, true);
    } else peer.replyError(id, new Error('unsupported'));
  });
}

// Only respond with fixture data. Never execute the received shell text.
let mounted = false;
function diskListing() {
  return [
    'SOLEIL-DISKS-V1 linux', '@@df',
    '/dev/sda1 524288000 188743680 335544320 36% /',
    '/dev/sdb1 262144000 104857600 157286400 40% /media/Archive',
    '@@root', '/dev/sda1', '@@lsblk',
    'NAME="/dev/sda1" FSTYPE="ext4" MOUNTPOINT="/" RM="0"',
    'NAME="/dev/sdb1" FSTYPE="exfat" LABEL="移动归档盘" MOUNTPOINT="/media/Archive" HOTPLUG="1"',
    'NAME="/dev/sdc1" FSTYPE="ext4" LABEL="项目备份" SIZE="137438953472" MOUNTPOINT="' +
      (mounted ? '/mnt/soleil-sdc1' : '') + '" RM="0"', '',
  ].join('\n');
}

function runCommand(channel, command, load, highCPU) {
  if (command === 'sh "$HOME/.ssh-deck/run.sh" bridge') { bridge(channel); return true; }
  if (command.startsWith('exec tmux new-session -A -s ')) {
    channel.write('welcome to fake tmux\r\n');
    channel.on('data', (data) => channel.write(data));
    return true;
  }
  let result;
  if (command.includes('SOLEIL-DISKS-V1 linux')) result = diskListing();
  else if (command.startsWith("t='/dev/sdc1'\no='mount'\n") || command.startsWith("t='/dev/sdc1'\no='unmount'\n")) {
    mounted = !mounted;
    result = 'ok\n';
  } else if (command.includes('# sshdeck-ios-monitor-v1')) {
    result = [
      '@@S 1700000000', '@@stat0', 'cpu 10 0 4 86 0', 'cpu0 10 0 4 86 0',
      '@@stat', ...(highCPU ? ['cpu 105 0 4 91 0', 'cpu0 105 0 4 91 0'] :
        ['cpu 14 0 6 90 0', 'cpu0 14 0 6 90 0']),
      '@@mem', 'MemTotal: 16777216 kB', 'MemAvailable: 10485760 kB',
      '@@load', load, '@@df', 'Filesystem 1024-blocks Used Available Capacity Mounted on',
      '/dev/test 5000000 1500000 3500000 30% /', '@@gpu', '0, Fixture GPU, 37, 1024, 8192', '@@E', '',
    ].join('\n');
  } else if (command.includes('# sshdeck-ios-ports-v1')) {
    result = 'Netid State Local Address:Port\n tcp LISTEN 127.0.0.1:5432\n';
  } else if (command.includes('# sshdeck-ios-containers-v1')) {
    result = JSON.stringify({ ID: 'fixture', Names: 'api-worker', Status: 'Up 2 hours' }) + '\n';
  } else return false;
  channel.write(result);
  channel.exit(0);
  channel.end();
  return true;
}

async function sshd(name, options = {}) {
  const password = crypto.randomBytes(24).toString('base64url');
  const instance = await startFakeSshd({
    password, sftpRoot: temporaryHome(name), fixture: {
      publicKey: options.publicKey,
      exec: (channel, command) => runCommand(channel, command, options.load ?? '0.25 0.13 0.08', options.highCPU),
      allowForward: ({ destIP, destPort }) => destIP === '127.0.0.1' && forwardPorts.has(destPort),
    },
  });
  sshds.push(instance);
  forwardPorts.add(instance.port);
  return { id: name, host: '127.0.0.1', port: instance.port, username: 'tester', password, pin: instance.hostKey };
}

function identity(type, bits) {
  const phrase = crypto.randomBytes(24).toString('base64url');
  for (let index = 0; index < 5; index++) {
    const pair = utils.generateKeyPairSync(type, { bits, passphrase: phrase, cipher: 'aes256-ctr' });
    const publicKey = utils.parseKey(pair.public);
    const check = utils.parseKey(pair.private, phrase);
    if (!(publicKey instanceof Error) && !(check instanceof Error)) {
      return { publicKey, privateKey: pair.private, passphrase: phrase };
    }
  }
  throw new Error('could not generate a valid synthetic key');
}

async function main() {
  const echoPort = await loopbackServer(net.createServer((socket) => {
    socket.pipe(socket);
    if (unitMode) return;
    let tick = 0;
    const push = setInterval(() => {
      if (!socket.destroyed) socket.write(Buffer.alloc([2048, 4096, 512, 16384, 8192][Math.floor(tick++ / 5) % 5]));
    }, 200);
    socket.once('close', () => clearInterval(push));
  }));
  forwardPorts.add(echoPort);
  const [primary, staging, job] = await Promise.all([
    sshd('primary', { load: '0.42 0.36 0.22' }),
    sshd('staging', { load: '0.06 0.12 0.10' }),
    sshd('jobs', { load: '1.08 0.62 0.20', highCPU: true }),
  ]);
  const onPhone = [
    { ...primary, name: 'API 生产节点', env: 'prod', group: '网关', notes: '主 API 与数据库入口', auth: 'password' },
    { ...staging, name: '预发布网关', env: 'staging', group: '网关', auth: 'password' },
    { ...job, name: '后台任务节点', env: 'dev', group: '工作队列', auth: 'password', tmux: true, tmuxName: 'ssh-deck' },
  ];
  const keys = [];
  if (unitMode) {
    for (const [type, bits] of [['ed25519', undefined], ['ecdsa', 256], ['rsa', 2048]]) {
      const id = identity(type, bits);
      const { password: _unused, ...host } = await sshd(type, { publicKey: id.publicKey });
      keys.push({ host, privateKey: id.privateKey, passphrase: id.passphrase });
    }
  }
  const credentialMap = new Map(onPhone.map((h) => ['h:' + h.id + ':password', h.password]));
  const hosts = onPhone.map(({ password: _password, pin: _pin, ...host }) => host);
  const tunnel = { id: 'direct-fixture', name: '开发数据库', type: 'local', hostId: 'primary', bindHost: '127.0.0.1',
    bindPort: 0, destHost: '127.0.0.1', destPort: echoPort, viaHostIds: ['staging'], group: '开发' };
  const share = createLanShare({
    store: {
      data: { hosts, tunnels: [tunnel], knownHosts: Object.fromEntries(onPhone.map((h) => [
        h.host + ':' + h.port, { ...h.pin, fingerprint: 'SHA256:' + crypto.createHash('sha256')
          .update(Buffer.from(h.pin.key, 'base64')).digest('base64').replace(/=+$/, '') },
      ])) },
      getSecret: (key) => credentialMap.get(key),
    },
    notebook: { exportItems: () => book, forEachExportSecret: (_items, add) => add('nb:credential:secret', notebookSecret) },
    allowLoopback: true,
    networkInterfaces: () => ({ lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }] }),
  });
  let pairing = false;
  const manifest = http.createServer({ requestTimeout: 5000, headersTimeout: 4000 }, async (req, res) => {
    if (req.method !== 'GET' || req.url !== '/manifest' || pairing || !/^127\.0\.0\.1:[0-9]+$/.test(req.headers.host || '')) {
      res.writeHead(404).end();
      return;
    }
    pairing = true;
    try {
      if (currentPair) share.stop(currentPair);
      const session = await share.start({ address: '127.0.0.1', hostIds: hosts.map((h) => h.id), tunnelIds: [tunnel.id],
        includeNotebook: true, includePasswords: true });
      currentPair = session.id;
      const devices = [
        { id: 'studio', name: '设计工作站', host: '127.0.0.1', port: echoPort, username: 'design',
          route: { kind: 'ssh', hostId: 'primary' }, group: '工作室', wolMac: '02:00:00:00:00:01',
          apps: [{ id: 'sheet', name: '电子表格', program: '||sheet' }] },
        { id: 'lab', name: '测试桌面', host: '127.0.0.1', username: 'tester', group: '实验室', route: { kind: 'direct' } },
      ];
      const data = Buffer.from(JSON.stringify({ uri: session.uri, echoPort, keys, devices }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': data.length,
        'Cache-Control': 'no-store', Connection: 'close' }).end(data);
    } catch {
      res.writeHead(500).end();
    } finally {
      pairing = false;
    }
  });
  const port = await loopbackServer(manifest);
  process.stdout.write(JSON.stringify({ port }) + '\n');
}

function close() {
  if (closed) return;
  closed = true;
  for (const ssh of sshds) ssh.close();
  for (const socket of sockets) socket.destroy();
  for (const server of servers) server.close();
  const rubbish = path.join(os.tmpdir(), '_rubbish', new Date().toISOString().slice(0, 10));
  fs.mkdirSync(rubbish, { recursive: true });
  fs.renameSync(root, path.join(rubbish, path.basename(root)));
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { close(); process.exit(0); });
main().catch(() => { close(); process.stderr.write('Unable to start loopback fixture\n'); process.exit(1); });
