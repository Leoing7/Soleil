'use strict';
const http = require('node:http');
const { isUtf8 } = require('node:buffer');
const { createDecipheriv } = require('node:crypto');
const { parsePairNotebook, pairNotebookSecrets } = require('./mobile-notebook.cjs');
const { parsePairDevices, TooManyApps } = require('./mobile-devices.cjs');

const PREFIX = 'sshdeck://pair?';
const MAX_BODY = 4 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_METADATA_SCAN = 256 * 1024 * 1024;
const INVALID_URI = '配对链接无效，请在电脑上重新生成';
const FAILED_REQUEST = '无法读取配对配置，请检查局域网和电脑上的配对窗口';
const INVALID_RESPONSE = '配对配置无效或无法解密，请重新配对';
const INVALID_METADATA = '配对配置中的主机或隧道信息无效，请在电脑上重新生成';
const INVALID_NOTEBOOK = '配对配置中的笔记本信息无效，请在电脑上重新生成';
const INVALID_DEVICES = '配对配置中的远程桌面设备信息无效，请在电脑上重新生成';
const SPLIT_IMPORT = '配对配置过大，请在电脑上拆分本次导入';

class PairError extends Error {}

function isLanIPv4(hostname) {
  const octets = hostname.split('.');
  if (octets.length !== 4 || octets.some((part) => !/^(?:0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255)) return false;
  const [a, b] = octets.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || hostname === '127.0.0.1';
}

function parsePairUri(uri) {
  if (typeof uri !== 'string' || uri.length > 256 || !uri.startsWith(PREFIX)) throw new PairError(INVALID_URI);
  const entries = uri.slice(PREFIX.length).split('&').map((part) => part.split('='));
  if (entries.length !== 3 || entries.some((pair) => pair.length !== 2)) throw new PairError(INVALID_URI);
  const query = new Map(entries);
  const encoded = query.get('u');
  const encodedKey = query.get('k');
  if (query.get('v') !== '1' || !encoded || /[^A-Za-z0-9_.%-]/.test(encoded) ||
      encodedKey?.length !== 43 || /[^A-Za-z0-9_-]/.test(encodedKey)) {
    throw new PairError(INVALID_URI);
  }
  let address;
  try { address = decodeURIComponent(encoded); }
  catch { throw new PairError(INVALID_URI); }
  if (encodeURIComponent(address) !== encoded.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase())) {
    throw new PairError(INVALID_URI);
  }
  // Check the original spelling before any URL parser can canonicalize an IPv4 address.
  const match = /^http:\/\/([0-9.]+):([1-9][0-9]{0,4})\/([A-Za-z0-9_-]{16,64})$/.exec(address);
  if (!match || match[0] !== address || !isLanIPv4(match[1]) || Number(match[2]) > 65535) {
    throw new PairError(INVALID_URI);
  }
  const key = Buffer.from(encodedKey, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== encodedKey) {
    key.fill(0);
    throw new PairError(INVALID_URI);
  }
  return { hostname: match[1], port: Number(match[2]), token: match[3], key };
}

function readEnvelope({ hostname, port, token }, signal) {
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + TIMEOUT_MS;
    const timeoutMessage = '读取配对配置超时，请重新配对';
    const sizeMessage = '配对响应超过 4 MiB';
    const chunks = [];
    let size = 0;
    let request;
    let settled = false;
    const fail = (message = FAILED_REQUEST) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request?.destroy();
      chunks.length = 0;
      reject(new PairError(message));
    };
    const timer = setTimeout(() => fail(timeoutMessage), TIMEOUT_MS);
    try {
      // The vetted numeric address bypasses DNS. A fresh agent-free connection bypasses proxies.
      request = http.get({ hostname, port, family: 4, path: '/' + token, agent: false, signal,
        headers: { Accept: 'application/json' } }, (response) => {
        response.on('error', () => fail());
        response.on('close', () => { if (!response.complete) fail(); });
        if (response.statusCode !== 200) {
          fail(response.statusCode >= 300 && response.statusCode < 400 ? '配对服务返回了重定向' : FAILED_REQUEST);
          return;
        }
        if (Number(response.headers['content-length']) > MAX_BODY) {
          fail(sizeMessage);
          return;
        }
        response.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (performance.now() >= deadline) fail(timeoutMessage);
          else if (size > MAX_BODY) fail(sizeMessage);
          else chunks.push(chunk);
        });
        response.on('end', () => {
          if (settled) return;
          if (!response.complete) return fail();
          if (performance.now() >= deadline) return fail(timeoutMessage);
          settled = true;
          clearTimeout(timer);
          resolve(Buffer.concat(chunks, size));
        });
      });
      request.on('error', () => fail());
    } catch {
      fail();
    }
  });
}

function decodeBase64(value, length) {
  if (typeof value !== 'string' || !value || value.length % 4 || /[^A-Za-z0-9+/=]/.test(value)) {
    throw new PairError(INVALID_RESPONSE);
  }
  const bytes = Buffer.from(value, 'base64');
  if ((length !== undefined && bytes.length !== length) || bytes.toString('base64') !== value) {
    throw new PairError(INVALID_RESPONSE);
  }
  return bytes;
}

function decodeConfig(bytes, key) {
  let partial, last, plaintext;
  try {
    if (!isUtf8(bytes)) throw new PairError(INVALID_RESPONSE);
    const envelope = JSON.parse(bytes.toString('utf8'));
    if (envelope?.v !== 1 || envelope.cipher !== 'aes-256-gcm' || Object.keys(envelope).length !== 5) {
      throw new PairError(INVALID_RESPONSE);
    }
    const iv = decodeBase64(envelope.iv, 12);
    const tag = decodeBase64(envelope.tag, 16);
    const data = decodeBase64(envelope.data);
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    partial = decipher.update(data);
    last = decipher.final();
    plaintext = Buffer.concat([partial, last]);
    if (!isUtf8(plaintext)) throw new PairError(INVALID_RESPONSE);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new PairError(INVALID_RESPONSE);
  } finally {
    partial?.fill(0);
    last?.fill(0);
    plaintext?.fill(0);
  }
}

function safeSource(payload, token, encodedKey) {
  const host = payload?.from?.host;
  if (typeof host !== 'string' || host.length > 100) return '';
  const display = host.trim();
  if (!display || /[^A-Za-z0-9\u3400-\u4dbf\u4e00-\u9fff ._-]/.test(display) ||
      display.includes(token) || display.includes(encodedKey)) return '';
  const secrets = payload.secrets;
  if (secrets && typeof secrets === 'object' && Object.values(secrets).some((value) => {
    const secret = typeof value === 'string' && value.trim();
    return secret && display.includes(secret);
  })) return '';
  return display;
}

async function fetchPairConfig(uri, { signal } = {}) {
  const { hostname, port, token, key } = parsePairUri(uri);
  try {
    const payload = decodeConfig(await readEnvelope({ hostname, port, token }, signal), key);
    let notebook, notebookSecrets;
    try {
      notebook = parsePairNotebook(payload?.notebook);
      notebookSecrets = pairNotebookSecrets(notebook, payload?.secrets);
    } catch {
      throw new PairError(INVALID_NOTEBOOK);
    }
    let devices, deviceSecrets;
    try {
      ({ devices, deviceSecrets } = parsePairDevices(payload?.devices, payload?.secrets));
    } catch (error) {
      if (error instanceof TooManyApps) throw new PairError(error.message);
      throw new PairError(INVALID_DEVICES);
    }
    const encodedKey = key.toString('base64url');
    let remainingScan = MAX_METADATA_SCAN;
    return {
      payload,
      notebook,
      notebookSecrets,
      devices,
      deviceSecrets,
      source: safeSource(payload, token, encodedKey),
      checkMetadata(values, credentials) {
        if (!values.length) return;
        const sensitive = new Set([token, encodedKey]);
        for (const value of credentials) {
          sensitive.add(value);
          const trimmed = value.trim();
          if (trimmed) sensitive.add(trimmed);
        }
        let length = values.length - 1; // Separators between distinct metadata values.
        let longest = 0;
        for (const value of values) {
          length += value.length;
          longest = Math.max(longest, value.length);
        }
        const searchable = [...sensitive].filter((value) => value.length <= longest);
        const work = length * searchable.length;
        if (work > remainingScan) throw new PairError(SPLIT_IMPORT);
        remainingScan -= work;
        // A credential with the separator needs a field-by-field search so a match cannot
        // span the boundary between two fields.
        const text = values.join('\0');
        for (const value of searchable) {
          const matched = value.includes('\0') ? values.some((field) => field.includes(value)) : text.includes(value);
          if (matched) throw new PairError(INVALID_METADATA);
        }
      },
    };
  } finally {
    key.fill(0);
  }
}

module.exports = { parsePairUri, fetchPairConfig, PairError, SPLIT_IMPORT };
