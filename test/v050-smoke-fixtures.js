'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { utils } = require('ssh2');

function fixtureEd25519(options) {
  for (let i = 0; i < 10; i++) {
    const pair = utils.generateKeyPairSync('ed25519', options);
    if (!(utils.parseKey(pair.public) instanceof Error) && !(utils.parseKey(pair.private) instanceof Error)) return pair;
  }
  throw new Error('无法生成有效的测试密钥');
}

function keyFixtures(first, second) {
  const home = (server) => path.join(server.sftpRoot, server.home, '.ssh');
  const make = (comment) => fixtureEd25519({ comment }).public.trim();
  const bad = Buffer.from([0xff, 0xfe, 0x0a]);
  const left = make('comparison fixture');
  const right = make('revocation fixture');
  const authorized = Buffer.concat([Buffer.from('# fixture comment\r\n' + left + '\r\nrestrict ' + right + '\n'), bad]);
  fs.writeFileSync(path.join(home(first), 'authorized_keys'), authorized, { mode: 0o600 });
  fs.writeFileSync(path.join(home(second), 'comparison.pub'), left + '\n');
  if (process.platform === 'win32') {
    const programs = path.join(first.sftpRoot, 'ProgramData', 'ssh');
    fs.mkdirSync(programs, { recursive: true });
    fs.writeFileSync(path.join(programs, 'sshd_config'), '# use the fixture account home\n');
  }
}

async function trafficPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function sendTraffic(port) {
  const payload = Buffer.alloc(1024, 61);
  for (let attempt = 0; attempt < 40; attempt++) {
    const ok = await new Promise((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      const blocks = [];
      let n = 0;
      const done = (result) => { socket.destroy(); resolve(result); };
      socket.once('error', () => done(false));
      socket.setTimeout(500, () => done(false));
      socket.once('connect', () => socket.write(payload));
      socket.on('data', (data) => {
        blocks.push(data);
        n += data.length;
        if (n >= payload.length) done(Buffer.concat(blocks).equals(payload));
      });
    });
    if (ok) return true;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  console.error('REGRESSION V5 T 测试隧道未返回回环数据');
  return false;
}

module.exports = { fixtureEd25519, keyFixtures, trafficPort, sendTraffic };
