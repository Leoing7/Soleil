'use strict';
const { randomBytes } = require('node:crypto');
const http = require('node:http');
const { once } = require('node:events');
const { utils } = require('ssh2');
const { startFakeSshd } = require('./fake-sshd');

const BULK_BYTES = 50 * 1024 ** 2;
const HTTP_BYTES = 100_000_000;
const bulkStart = '\r\n[bulk-start]\r\n';
const bulkDone = '\r\n[bulk-done]\r\n';
const tag = (name) => '\x1b]7778;' + name + '\x07';
const bulk = Buffer.from('y\r\n'.repeat(16 * 1024));

function shell(channel) {
  channel.write('welcome to fake sshd\r\n$ ');
  let line = '';
  let left = 0;
  function pump() {
    if (channel.destroyed || !channel.writable) return;
    if (!left) { channel.write(bulkDone + tag('bulk-done')); return; }
    const chunk = bulk.subarray(0, left);
    left -= chunk.length;
    if (channel.write(chunk)) setImmediate(pump);
    else channel.once('drain', pump);
  }
  channel.on('data', (buffer) => {
    for (const character of buffer.toString('utf8')) {
      if (character === '\r') {
        if (line === 'yes | head -c 50M' && !left) {
          channel.write(bulkStart);
          left = BULK_BYTES;
          pump();
        } else if (/^probe-[a-z0-9]+$/.test(line)) channel.write('\r\n[' + line + ']\r\n' + tag(line));
        else channel.write('\r\n$ ');
        line = '';
      } else if (character === '\x03') {
        line = '';
        channel.write('^C\r\n$ ');
      } else {
        if (!left) channel.write(character);
        line = (line + character).slice(-128);
      }
    }
  });
}

function execute(channel, command) {
  if (command.includes('grep') && command.includes('/proc/stat') && command.includes('@@S')) {
    channel.resume();
    let sample = 0;
    const emit = () => {
      sample++;
      const busy = 43 * sample;
      const idle = 57 * sample;
      channel.write([
        '@@S ' + Math.floor(Date.now() / 1000), '@@stat',
        'cpu ' + busy + ' 0 0 ' + idle + ' 0 0 0 0',
        'cpu0 ' + busy + ' 0 0 ' + idle + ' 0 0 0 0',
        '@@mem', 'MemTotal: 8388608 kB', 'MemAvailable: 5242880 kB',
        '@@gpu', '0,GPU-fixture,Test GPU,31,1536,8192,48,40,150',
        '@@load', '0.24 0.42 0.66 1/100 123',
        '@@df', 'Filesystem 1024-blocks Used Available Capacity Mounted on',
        '/dev/test 1048576 262144 786432 25% /',
        '@@E', '',
      ].join('\n'));
    };
    const timer = setInterval(emit, 2000);
    timer.unref();
    channel.once('close', () => clearInterval(timer));
    emit();
  } else {
    if (command === 'uname -s') channel.write('Linux\n');
    if (command === 'echo SDPOSIX') channel.write('SDPOSIX\n');
    channel.exit(0);
    channel.end();
  }
  return true;
}

async function startAndroidFixture({ sftp = false, jump = false, extraExec } = {}) {
  const block = Buffer.alloc(128 * 1024);
  const httpServer = http.createServer((request, response) => {
    if (request.url === '/probe') { response.end('sshdeck-stage-a\n'); return; }
    if (request.url !== '/100MB') { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'Content-Length': HTTP_BYTES, 'Content-Type': 'application/octet-stream' });
    let left = HTTP_BYTES;
    function write() {
      while (left && !response.destroyed) {
        const part = block.subarray(0, left);
        left -= part.length;
        if (!response.write(part)) { response.once('drain', write); return; }
      }
      response.end();
    }
    write();
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const httpPort = httpServer.address().port;
  const password = randomBytes(20).toString('hex');
  const passphrase = randomBytes(20).toString('hex');
  let pair;
  let publicKey;
  for (let attempt = 0; attempt < 6; attempt++) {
    pair = utils.generateKeyPairSync('ed25519', { passphrase, cipher: 'aes256-ctr' });
    publicKey = utils.parseKey(pair.public);
    if (!(publicKey instanceof Error) && !(utils.parseKey(pair.private, passphrase) instanceof Error)) break;
    pair = null;
  }
  if (!pair) { httpServer.close(); throw new Error('Could not create the temporary SSH key fixture'); }
  let sshPort;
  const sshd = await startFakeSshd({ password, sftp, fixture: {
    publicKey, shell, exec: (channel, command) => extraExec?.(channel, command, shell) || execute(channel, command),
    allowForward: (info) => info.destIP === '127.0.0.1' &&
      (info.destPort === httpPort || (jump && info.destPort === sshPort)),
  } });
  sshPort = sshd.port;
  return {
    sshd, httpPort, password, passphrase, privateKey: pair.private,
    close: () => { httpServer.closeAllConnections(); httpServer.close(); sshd.close(); },
  };
}

module.exports = { startAndroidFixture, BULK_BYTES, HTTP_BYTES };
