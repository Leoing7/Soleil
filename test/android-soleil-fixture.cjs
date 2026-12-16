'use strict';
const { randomBytes } = require('node:crypto');
const net = require('node:net');
const { once } = require('node:events');
const { startFakeSshd } = require('./fake-sshd');
const { encryptPair, oneShotPair } = require('./android-pair-fixture.cjs');

const loopback = '127.0.0.1';
async function startLab() {
  const secrets = [];
  const credential = () => { const value = randomBytes(24).toString('hex'); secrets.push(value); return value; };
  const password = credential();
  const actions = [], sockets = new Set();
  let mounted = false, ejected = false;
  const echo = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.pipe(socket);
  });
  echo.listen(0, loopback);
  await once(echo, 'listening');
  const port = echo.address().port;
  function exec(channel, script) {
    // Interpret only our fixture protocol. No script reaches a shell or an actual disk.
    if (script.includes('SOLEIL-DISKS-V1')) {
      channel.write([
        'SOLEIL-DISKS-V1 linux', '@@df', '/dev/sda1 52428800 34078720 18350080 65% /',
        !ejected && '/dev/sdc1 8388608 1572864 6815744 19% /media/USB',
        '@@lsblk',
        'NAME="/dev/sda1" SIZE="53687091200" TYPE="part" FSTYPE="ext4" LABEL="系统盘" MOUNTPOINT="/" RM="0"',
        'NAME="/dev/sdb1" SIZE="137438953472" TYPE="part" FSTYPE="ext4" LABEL="项目归档" MOUNTPOINT="' +
          (mounted ? '/mnt/soleil-sdb1' : '') + '" RM="0"',
        !ejected && 'NAME="/dev/sdc1" SIZE="8589934592" TYPE="part" FSTYPE="exfat" LABEL="USB" MOUNTPOINT="/media/USB" RM="1"',
      ].filter(Boolean).join('\n') + '\n');
    } else if (script.startsWith("o='")) {
      const verb = /^o='(mount|unmount|eject)'\nt='(\/dev\/sd[bc]1)'/.exec(script);
      if (!verb) { channel.exit(2); channel.end(); return true; }
      actions.push(verb[1]);
      if (verb[1] === 'eject') ejected = true;
      else mounted = verb[1] === 'mount';
    } else if (script.includes('SDPOSIX')) channel.write('SDPOSIX\n');
    else if (script.includes('uname -s')) channel.write('Linux\n');
    channel.exit(0);
    channel.end();
    return true;
  }
  const sshd = await startFakeSshd({ password, fixture: { exec,
    allowForward: ({ destIP, destPort }) => destIP === loopback && destPort === port,
  } });
  function config(host = loopback) {
    return { app: 'ssh-deck', format: 2,
      hosts: [{ id: 'lab', alias: 'lab', name: '研发中心', group: '华东', env: 'prod', host, port: sshd.port,
        username: 'tester', auth: 'password' }],
      knownHosts: { [host + ':' + sshd.port]: sshd.hostKey },
      tunnels: [], secrets: { 'h:lab:password': password } };
  }
  async function pair(data) {
    const key = randomBytes(32);
    const envelope = encryptPair(data, key);
    const server = await oneShotPair({ key, respond: (res) => res.end(JSON.stringify(envelope)) });
    secrets.push(key.toString('base64url'), server.token, envelope.data);
    return server;
  }
  return { port, actions, config, pair, secrets, credential,
    close() { sshd.close(); for (const socket of sockets) socket.destroy(); echo.close(); } };
}
module.exports = { startLab };
