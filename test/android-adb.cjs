'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');

const APP = 'dev.sshdeck.android';
const ACTIVITY = APP + '/.MainActivity';

async function until(check, label, timeout = 30_000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await sleep(120);
  } while (performance.now() < deadline);
  throw new Error('Timed out: ' + label);
}

function emulator(serial) {
  assert.match(serial, /^emulator-\d+$/);
  const adb = (...args) => execFileSync('adb', ['-s', serial, ...args], {
    encoding: 'utf8', timeout: 25_000, maxBuffer: 12 * 1024 ** 2, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const name = adb('emu', 'avd', 'name').split(/\r?\n/)[0];
  assert.ok(['sshdeck-api36', 'sshdeck-api36-16k'].includes(name), 'Use a dedicated Soleil emulator');
  return { adb, name };
}

async function connectWebView(adb) {
  const pid = await until(() => {
    const candidate = adb('shell', 'pidof ' + APP + ' || true').trim();
    return /^\d+$/.test(candidate) ? candidate : null;
  }, 'application process', 10_000);
  const forwarded = adb('forward', 'tcp:0', 'localabstract:webview_devtools_remote_' + pid).trim();
  let ws;
  try {
    const target = await until(async () => {
      try {
        const response = await fetch('http://127.0.0.1:' + forwarded + '/json/list');
        return (await response.json()).find(({ url }) => url === 'https://appassets.androidplatform.net/assets/web/index.html');
      } catch { return null; }
    }, 'application WebView');
    const address = new URL(target.webSocketDebuggerUrl);
    address.host = '127.0.0.1:' + forwarded;
    ws = new WebSocket(address);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('WebView inspector could not open')), { once: true });
    });
  } catch (error) {
    ws?.close();
    adb('forward', '--remove', 'tcp:' + forwarded);
    throw error;
  }

  let sequence = 0;
  const pending = new Map();
  const exceptions = [];
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.lineNumber + 1);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error('WebView protocol command failed'));
    else waiter.resolve(message.result);
  });
  function send(method, params = {}) {
    if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('WebView inspector was disconnected'));
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('WebView timeout: ' + method)); }, 20_000);
      pending.set(id, { timer, resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function js(expression) {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error('WebView expression failed at line ' + (result.exceptionDetails.lineNumber + 1));
    return result.result.value;
  }
  async function ready() {
    await send('Runtime.enable');
    await until(() => js("document.getElementById('core-status')?.textContent === '本地核心已就绪'"), 'Android core ready');
    const log = adb('logcat', '-d', '--pid', pid, '-s', 'SSHDeck:I');
    const stats = /core_ready_ms=(\d+) node=([\d.]+) ssh2_native=(\w+) cpu_features=(\w+)/.exec(log);
    assert.ok(stats, 'Core readiness marker must be available');
    assert.equal(stats[3], 'false');
    assert.equal(stats[4], 'false');
    return { ms: Number(stats[1]), node: stats[2], ssh2Native: false, cpuFeatures: false };
  }
  return {
    pid, send, js, ready, exceptions,
    async screenshot(filename) {
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      writeFileSync(filename, Buffer.from(shot.data, 'base64'));
    },
    close() {
      ws.close();
      try { adb('forward', '--remove', 'tcp:' + forwarded); } catch {}
    },
  };
}

module.exports = { APP, ACTIVITY, until, emulator, connectWebView };
