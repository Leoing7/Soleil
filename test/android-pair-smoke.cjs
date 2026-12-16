'use strict';
// Run against an installed debug APK on the dedicated, disposable 4 KiB emulator.
// node test/android-pair-smoke.cjs emulator-5554 [screenshot-directory]
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { mkdirSync } = require('node:fs');
const path = require('node:path');
const { ACTIVITY, APP, connectWebView, emulator, until } = require('./android-adb.cjs');
const { assertNoSecrets, encryptPair, fixtureSecrets, oneShotPair } = require('./android-pair-fixture.cjs');
const { startFakeSshd } = require('./fake-sshd');

const serial = process.argv[2];
const output = process.argv[3] && path.resolve(process.argv[3]);
const guestHost = '10.0.2.2';
const quoteJs = JSON.stringify;
const previewSelector = 'dialog[data-dialog="pair-preview"]';
let step = 'dedicated 4 KiB emulator preflight';

function privateFile(adb, filename) {
  assert.ok(['config.json', 'secrets.json', 'notebook.json'].includes(filename));
  const file = 'no_backup/deck/' + filename;
  return adb('shell', 'run-as', APP, 'sh', '-c', `'if test -f ${file}; then cat ${file}; else printf "{}"; fi'`);
}

function center(node) {
  const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node || '');
  if (!bounds) return null;
  const [, x1, y1, x2, y2] = bounds.map(Number);
  if (x1 >= x2 || y1 >= y2) return null;
  return [Math.floor((x1 + x2) / 2), Math.floor((y1 + y2) / 2)].map(String);
}

function nativePairDialog(adb) {
  // Read the accessibility hierarchy before entering the URI. Do not dump UI after input.
  let tree;
  try { tree = adb('exec-out', 'uiautomator', 'dump', '/dev/stdout'); }
  catch { return null; }
  const nodes = tree.match(/<node [^>]*>/g) || [];
  const find = (predicate) => nodes.find((node) => node.includes(`package="${APP}"`) && predicate(node));
  if (!find((node) => node.includes('text="粘贴配对链接"'))) return null;
  const field = center(find((node) => node.includes('class="android.widget.EditText"') &&
    node.includes('content-desc="配对链接"')));
  const proceed = center(find((node) => node.includes('resource-id="android:id/button1"') && node.includes('text="继续"')));
  return field && proceed ? { field, proceed } : null;
}

async function nativePaste(adb, uri) {
  // The tested entry point is the app's Android password field. The generated value is
  // shell-quoted, travels on stdin, and never enters the adb host command line or clipboard.
  assert.ok(/^sshdeck:\/\/pair\?v=1&u=[A-Za-z0-9.%_-]+&k=[A-Za-z0-9_-]{43}$/.test(uri));
  assert.ok(!uri.includes('%s'), 'fixture has no Android input-text space sequence');
  step = 'locate native secure paste dialog';
  const { field } = await until(() => nativePairDialog(adb), 'native pairing dialog');
  adb('shell', 'input', 'tap', ...field);
  step = 'locate native Continue button';
  const { proceed } = await until(() => nativePairDialog(adb), 'native pairing confirm button');
  step = 'enter link and tap Continue in native dialog';
  execFileSync('adb', ['-s', serial, 'shell', 'sh'], {
    input: `input text '${uri}' && input tap ${proceed.join(' ')}\n`,
    timeout: 15_000, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

// Observe the active production WebMessagePort after the native page handshake. Fixture
// secrets stay entirely outside inspector expressions, including the leak assertions.
async function watchBridge(web) {
  const name = 'android-pair-smoke';
  step = 'look up Android WebView MessagePort instances';
  const { result } = await web.send('Runtime.evaluate', { expression: 'MessagePort.prototype', objectGroup: name });
  const { objects } = await web.send('Runtime.queryObjects', { prototypeObjectId: result.objectId, objectGroup: name });
  step = 'attach capture to the active Android WebView bridge';
  const reply = await web.send('Runtime.callFunctionOn', {
    objectId: objects.objectId, returnByValue: true,
    functionDeclaration: `function () {
      const messages = globalThis.pairSmokeMessages = { incoming: [], outgoing: [] };
      const bridge = Array.from(this).filter((port) => String(port.onmessage).includes('dispatch(JSON.parse'));
      for (const port of bridge) {
        const originalHandler = port.onmessage;
        const originalSend = port.postMessage;
        port.onmessage = (message) => {
          messages.incoming.push(message.data);
          originalHandler.call(port, message);
        };
        port.postMessage = function (message, ...rest) {
          messages.outgoing.push(message);
          return originalSend.call(this, message, ...rest);
        };
      }
      return bridge.length;
    }`,
  });
  await web.send('Runtime.releaseObjectGroup', { objectGroup: name });
  assert.ok(reply.result?.value === 1, 'the production WebView bridge is observable');
}

function button(web, within, label) {
  return web.js(`(() => {
    const target = [...document.querySelectorAll(${quoteJs(within + ' button')})]
      .find((entry) => entry.textContent.trim() === ${quoteJs(label)} && !entry.disabled);
    if (!target) return false;
    target.click();
    return true;
  })()`);
}

function readDiagnostics(adb, started, secrets, appPid) {
  let logs;
  try { logs = adb('logcat', '-d', '-T', started + '.000', '-b', 'all', '-v', 'threadtime', '-v', 'epoch', '*:V'); }
  catch { return ['unable to read logcat buffers']; }
  const failures = [];
  try { assertNoSecrets(logs, secrets, 'logcat secrets'); }
  catch { failures.push('fixture secret detected'); }
  const recent = logs.split('\n').map((line) => /^\s*(\d+\.\d+)\s+(\d+)\s+\d+\s+([VDIWEFS])\s+(.*)/.exec(line))
    .filter((entry) => entry && Number(entry[1]) >= started);
  if (!recent.length) failures.push('no timestamped entries for the test window');
  const pids = new Set([appPid]);
  for (const [,,,, message] of recent) {
    const startedProcess = /\bam_proc_start\s*:\s*\[\s*\d+,\s*(\d+),/.exec(message);
    if (startedProcess && message.includes(APP)) pids.add(startedProcess[1]);
  }
  const app = recent.filter(([, , pid, , message]) => pids.has(pid) || message.includes(APP));
  if (app.some(([, , pid, priority, message]) =>
    (priority === 'F' && (pids.has(pid) || /\bDEBUG\s*:\s*Cmdline\s*:/i.test(message))) ||
    /FATAL EXCEPTION|Fatal signal|Abort message:|\bam_crash\s*:/i.test(message))) {
    failures.push('Fatal event detected');
  }
  if (app.some(([, , , , message]) => /\bANR in\b|\bam_anr\s*:/i.test(message))) failures.push('ANR detected');
  return failures;
}

async function main() {
  const { adb, name } = emulator(serial);
  assert.equal(name, 'sshdeck-api36', 'use the dedicated pairing AVD');
  assert.equal(adb('shell', 'getconf', 'PAGESIZE').trim(), '4096');
  const existing = JSON.parse(privateFile(adb, 'config.json'));
  assert.ok(!existing.tunnels?.some((tunnel) => tunnel.autoStart === true), 'use an AVD without auto-starting tunnels');
  const values = fixtureSecrets();
  const key = randomBytes(32);
  const secrets = [key.toString('base64url'), ...Object.values(values)];
  const started = Number(adb('shell', 'date', '+%s').trim());
  assert.ok(Number.isSafeInteger(started) && started > 0);
  const tag = randomBytes(8).toString('hex');
  const id = 'pair-smoke-' + tag;
  const keyId = id + '-key';
  const hostSelector = `#host-list [data-host="${id}"]`;
  const source = '本地配对夹具';
  const results = [];
  let sshd;
  let fixture;
  let web;
  let failedStep;
  const cleanPage = async () => {
    const captured = await web.js(`JSON.stringify({
      bridge: globalThis.pairSmokeMessages,
      text: document.body.innerText,
      inputs: [...document.querySelectorAll('input,textarea')].map((item) => item.value)
    })`);
    assertNoSecrets(captured, secrets, 'the WebView bridge and DOM contain no fixture secrets');
    const { bridge } = JSON.parse(captured);
    assert.ok(bridge?.incoming.length && bridge?.outgoing.length, 'captured actual Android WebView traffic');
    return bridge;
  };
  try {
    step = 'local fixture setup and core readiness';
    sshd = await startFakeSshd({ password: values.password, sftp: false });
    const host = { host: guestHost, port: sshd.port, username: 'tester' };
    const config = {
      app: 'ssh-deck', format: 2, from: { host: source },
      hosts: [
        { ...host, id, name: '配对生产夹具 ' + tag, env: 'prod', auth: 'password' },
        { ...host, id: keyId, name: '配对私钥夹具 ' + tag, env: 'dev', auth: 'key' },
      ],
      knownHosts: { [`${guestHost}:${sshd.port}`]: sshd.hostKey },
      secrets: {
        [`h:${id}:password`]: values.password,
        [`h:${keyId}:privateKey`]: values.privateKey,
        [`h:${keyId}:passphrase`]: values.passphrase,
      },
    };
    const envelope = JSON.stringify(encryptPair(config, key));
    fixture = await oneShotPair({ key, respond: (response) => response.end(envelope) });
    const uri = fixture.uri(guestHost);
    secrets.push(uri, fixture.token);
    adb('shell', 'pm', 'grant', APP, 'android.permission.POST_NOTIFICATIONS');
    adb('shell', 'am', 'start', '-W', '-n', ACTIVITY);
    step = 'WebView inspector attachment and app readiness';
    web = await connectWebView(adb);
    await web.send('Runtime.enable');
    await until(() => web.js("document.querySelector('#header-actions .primary')?.textContent === '添加'"), 'Android WebView ready');
    await watchBridge(web);
    step = 'idle app and denial of direct private pairing RPC from WebView';
    assert.ok(await web.js(`import('./bridge.js').then(({call}) =>
      call('deck.status').then(({sessions,forwards}) => sessions === 0 && forwards === 0))`));
    assert.ok(await web.js(`import('./bridge.js').then(({call}) =>
      call('config.pairPreview',{uri:'fixture-marker'}).then(() => false,(e) => e.message === '操作不可用'))`),
      'web callers cannot invoke the private pairing pull RPC');

    step = 'Settings opens native secure paste and produces the WebView preview';
    await web.js("document.querySelector('#bottom-nav [data-page=settings]').click(); true");
    await until(() => button(web, '#settings-page', '粘贴配对链接导入'), 'paste from Settings');
    await nativePaste(adb, uri);
    step = 'wait for WebView pairing preview';
    await until(() => web.js(`document.querySelector(${quoteJs(previewSelector)})?.open === true`), 'pair confirmation preview');
    const summary = await web.js(`document.querySelector(${quoteJs(previewSelector)}).innerText`);
    assertNoSecrets(summary, secrets, 'preview text contains no fixture secrets');
    assert.ok(summary.includes(source) && summary.includes('配对导入预览') && summary.includes('主机 2 台') &&
      summary.includes('加密凭据：有') && summary.includes('内联私钥：有'), 'preview shows source, counts and credential summary');
    assert.equal(fixture.requests(), 1);
    assert.ok(!JSON.parse(privateFile(adb, 'config.json')).hosts?.some((host) => host.id === id), 'preview does not persist hosts');
    await cleanPage();
    if (output) {
      mkdirSync(output, { recursive: true });
      await web.screenshot(path.join(output, 'pair-preview.png'));
    }
    results.push('PASS native paste to WebView preview with one AES-GCM-encrypted fixture response');

    step = 'import confirmation and production environment badge';
    await until(() => button(web, previewSelector, '确认导入'), 'confirm import');
    await until(() => web.js("document.querySelector('#notice')?.textContent.includes('已导入主机 2 台')"), 'import success notice');
    await web.js("document.querySelector('#bottom-nav [data-page=hosts]').click(); true");
    await until(() => web.js(`document.querySelector(${quoteJs(hostSelector + ' .env-badge[data-env="prod"]')})?.textContent === '生产'`), 'production badge');
    await cleanPage();
    if (output) await web.screenshot(path.join(output, 'production-badge.png'));

    step = 'Android Keystore at-rest representation';
    const savedConfig = privateFile(adb, 'config.json');
    const savedSecrets = privateFile(adb, 'secrets.json');
    assertNoSecrets(savedConfig + savedSecrets, secrets, 'Android persisted no plaintext fixture secrets');
    const entries = JSON.parse(savedSecrets);
    assert.ok(Object.keys(config.secrets).every((name) => /^ka1:[A-Za-z0-9+/=]+$/.test(entries[name])),
      'imported secrets are in native Keystore envelopes');
    results.push('PASS import confirmation, production badge and Android Keystore envelopes');

    step = 'SSH terminal opens with the imported password and no prompt';
    await web.js(`document.querySelector(${quoteJs(hostSelector)}).click(); true`);
    await until(() => button(web, '#header-actions', '终端'), 'open host terminal');
    await until(() => web.js(`import('./terminal.js').then(({ terminal }) => {
      const buffer = terminal.buffer.active;
      for (let i = 0; i < buffer.length; i++) {
        if (buffer.getLine(i).translateToString(true).includes('welcome to fake sshd')) return true;
      }
      return false;
    })`), 'authenticated fake SSH terminal');
    const bridge = await cleanPage();
    assert.ok(!bridge.incoming.some((message) => JSON.parse(message).event === 'prompt'), 'no SSH credential or host-key prompt');
    assert.ok(!web.exceptions.length, 'no uncaught WebView exceptions');
    assert.equal(fixture.requests(), 1);
    results.push('PASS fake SSH terminal authenticated with the imported password and zero prompts');
  } catch {
    failedStep = step;
  } finally {
    try {
      web?.close();
      sshd?.close();
      await fixture?.close();
    } catch { failedStep ??= 'local fixture cleanup'; }
    const diagnostics = readDiagnostics(adb, started, secrets, web?.pid);
    if (!diagnostics.length) results.push('PASS 0 Fatal, 0 ANR, 0 fixture secrets in logcat');
    for (const result of results) console.log(result);
    if (failedStep) console.error('Pairing smoke failed during ' + failedStep);
    for (const failure of diagnostics) console.error('Pairing smoke diagnostics failed — ' + failure);
    if (failedStep || diagnostics.length) process.exitCode = 1;
  }
}

if (require.main === module) main().catch(() => {
  // An adb exception can contain buffered output. Emit only the fixed phase name.
  console.error('Pairing smoke failed during ' + step);
  process.exitCode = 1;
});

module.exports = { button, nativePaste, privateFile, readDiagnostics, watchBridge };
