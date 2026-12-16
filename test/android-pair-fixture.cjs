'use strict';
const assert = require('node:assert/strict');
const { createCipheriv, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const { utils } = require('ssh2');

function encryptPair(config, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(config)), cipher.final()]);
  return { v: 1, cipher: 'aes-256-gcm', iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function pairingUri(url, key) {
  return `sshdeck://pair?v=1&u=${encodeURIComponent(url)}&k=${key.toString('base64url')}`;
}

async function oneShotPair({ key = randomBytes(32), respond } = {}) {
  const token = randomBytes(20).toString('hex');
  const route = '/' + token;
  let requests = 0;
  let delivered = false;
  const server = http.createServer((request, response) => {
    requests++;
    if (delivered || request.method !== 'GET' || request.url !== route) {
      response.writeHead(404).end();
      return;
    }
    delivered = true;
    response.setHeader('Connection', 'close');
    respond(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const url = (address = '127.0.0.1') => `http://${address}:${port}${route}`;
  return {
    token, key, port, url,
    uri: (address, uriKey = key) => pairingUri(url(address), uriKey),
    requests: () => requests,
    close: () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    }),
  };
}

function fixtureSecrets() {
  const credential = () => randomBytes(20).toString('hex');
  const passphrase = credential();
  for (let n = 0; n < 6; n++) {
    const { private: privateKey } = utils.generateKeyPairSync('ed25519', { passphrase, cipher: 'aes256-ctr' });
    if (!(utils.parseKey(privateKey, passphrase) instanceof Error)) {
      return { password: credential(), passphrase, privateKey, proxyPass: credential() };
    }
  }
  throw new Error('Could not create a temporary SSH private key fixture');
}

function assertNoSecrets(text, values, label) {
  for (const value of values.flatMap((value) => value.split(/\r?\n/)).filter(Boolean)) {
    assert.ok(!text.includes(value) && !text.includes(encodeURIComponent(value)) &&
      !text.includes(Buffer.from(value).toString('base64')), label);
  }
}

module.exports = { assertNoSecrets, encryptPair, fixtureSecrets, oneShotPair, pairingUri };
