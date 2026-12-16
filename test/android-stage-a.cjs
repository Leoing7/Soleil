'use strict';
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { Peer } = require('../src/shared/rpc');
const { startAndroidFixture, BULK_BYTES, HTTP_BYTES } = require('./android-fixture.cjs');
const { APP, ACTIVITY, until, emulator, connectWebView } = require('./android-adb.cjs');

const [serial, output, mode = 'quick'] = process.argv.slice(2);
if (!serial || !output || !['full', 'bench', 'quick'].includes(mode)) {
  console.error('Usage: node test/android-stage-a.cjs emulator-5554 /absolute/output [quick|bench|full]');
  process.exit(2);
}
const { adb, name } = emulator(serial);
const exec = promisify(execFile);
const dir = path.resolve(output);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const evidence = (file, data) => fs.writeFileSync(path.join(dir, file), data);
const record = (name, data) => console.log(JSON.stringify({ name, at: new Date().toISOString(), ...data }));
const byId = (id) => 'document.getElementById(' + JSON.stringify(id) + ')';
const click = (web, id) => web.js(byId(id) + '.click()');
const form = (id, fields) => 'for (const [key, value] of Object.entries(' +
  JSON.stringify(fields) + ')) ' + byId(id) + '.elements[key].value = value;';
const rpc = (web, method, params = {}) => web.js("import('./bridge.js').then(m => m.call(" +
  JSON.stringify(method) + ',' + JSON.stringify(params) + '))');

function measureMemory(label, pid) {
  const info = adb('shell', 'dumpsys', 'meminfo', pid);
  evidence(label + '-app-meminfo.txt', info);
  const total = /TOTAL PSS:\s+(\d+)/.exec(info);
  assert.ok(total, 'Missing app PSS');
  // Match the renderer service whose client is this app. A Google API image can run other WebViews.
  const processes = adb('shell', 'dumpsys', 'activity', 'services');
  const renderer = processes.split(/(?=  \* ServiceRecord)/).find((block) =>
    block.includes('SandboxedProcessService') && block.includes(APP) && /app=ProcessRecord/.test(block));
  const rendererPid = renderer && /app=ProcessRecord\{[^ ]+ (\d+):/.exec(renderer)?.[1];
  let rendererKb = null;
  if (rendererPid) {
    const extra = adb('shell', 'dumpsys', 'meminfo', rendererPid);
    evidence(label + '-webview-meminfo.txt', extra);
    rendererKb = Number(/TOTAL PSS:\s+(\d+)/.exec(extra)?.[1]) || null;
  }
  record('PSS', { label, appKb: Number(total[1]), rendererKb });
}

function tapAndroidControl(matches) {
  const filename = '/data/local/tmp/sshdeck-stage-a.xml';
  let text;
  try {
    if (!adb('shell', 'uiautomator', 'dump', filename).includes('dumped to')) return false;
    text = adb('shell', 'cat', filename);
  } catch { return false; }
  const nodes = text.match(/<node [^>]*>/g) || [];
  const wanted = matches && nodes.find((node) => matches.test(node));
  const pageSizeWarning = name.endsWith('-16k') && text.includes('ELF alignment check failed') &&
    nodes.some((node) => node.includes('resource-id="android:id/alertTitle"') && node.includes('text="Soleil"'));
  const control = wanted || (pageSizeWarning && nodes.find((node) => node.includes('resource-id="android:id/button1"')));
  const bounds = control && /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(control);
  if (!bounds) return false;
  const [left, top, right, bottom] = bounds.slice(1).map(Number);
  adb('shell', 'input', 'tap', String((left + right) >> 1), String((top + bottom) >> 1));
  if (!wanted) record('page-size-compatibility-warning', { dismissed: true });
  return !!wanted;
}

function notificationPermission() {
  const manifest = adb('shell', 'dumpsys', 'package', APP);
  return /android\.permission\.POST_NOTIFICATIONS: granted=true/.test(manifest);
}

async function saveHost(web, fixture, key) {
  const label = key ? '测试私钥' : '测试密码';
  await web.js(byId('add-host') + '.click(); ' +
    form('host-form', { name: label, host: '10.0.2.2', port: fixture.sshd.port, username: 'tester', auth: key ? 'key' : 'password' }) +
    byId('auth') + ".dispatchEvent(new Event('change')); " +
    form('host-form', key ? { privateKey: fixture.privateKey, passphrase: fixture.passphrase } : { password: fixture.password }) +
    byId('host-form') + '.requestSubmit(); true');
  await until(() => web.js(byId('host-form') + '.hidden && ' + byId('hosts') + '.selectedOptions[0].textContent === ' +
    JSON.stringify(label)), 'saved host');
}

async function terminalText(web, marker) {
  return web.js("import('./terminal.js').then(({terminal}) => {" +
    'const b=terminal.buffer.active; for (let i=Math.max(0,b.length-1000); i<b.length; i++) ' +
    'if (b.getLine(i).translateToString(true).includes(' + JSON.stringify(marker) + ')) return true; return false; })');
}

async function openTerminal(web, first = false) {
  const needsPermission = !notificationPermission();
  await until(() => web.js('!' + byId('connect') + '.disabled'), 'connect button enabled');
  await click(web, 'connect');
  if (needsPermission) {
    await until(() => tapAndroidControl(/resource-id="[^"]*:id\/permission_allow_button"/), 'Android notification prompt');
    await until(notificationPermission, 'permission granted from Android prompt');
    record('notification-permission', { requestedByApp: true, grantedFromDialog: true });
  }
  if (first) {
    await until(() => web.js(byId('prompt-dialog') + '.open && ' + byId('prompt-title') + ".textContent === '确认主机密钥'"),
      'host-key verification');
    await click(web, 'prompt-confirm');
  }
  await until(() => web.js(byId('terminal-status') + ".textContent === '已连接'"), 'terminal connection');
  await until(() => terminalText(web, 'welcome to fake sshd'), 'terminal welcome');
}

function checkSecrets(fixture) {
  const config = adb('shell', 'run-as', APP, 'cat', 'no_backup/deck/config.json');
  const secrets = adb('shell', 'run-as', APP, 'cat', 'no_backup/deck/secrets.json');
  for (const value of [fixture.password, fixture.passphrase, ...fixture.privateKey.trim().split('\n')]) {
    assert.ok(!config.includes(value) && !secrets.includes(value), 'Credential material is absent from plain configuration');
  }
  const entries = Object.values(JSON.parse(secrets));
  assert.ok(entries.length >= 3 && entries.every((entry) => typeof entry === 'string' && entry.startsWith('ka1:')));
  record('at-rest', { keystoreEnvelopeCount: entries.length, plaintextAbsent: true });
}

async function startForward(web, fixture, port) {
  await web.js(form('tunnel-form', { bindPort: port, destHost: '127.0.0.1', destPort: fixture.httpPort }) +
    byId('tunnel-form') + '.requestSubmit(); true');
  await until(() => web.js(byId('tunnel-status') + ".textContent === '运行中'"), 'local forwarding');
}

async function download(port, route = '/100MB') {
  const { stdout } = await exec('curl', ['--silent', '--show-error', '--fail', '--noproxy', '*', '--max-time', '90',
    '--output', '/dev/null', '--write-out', '%{size_download} %{time_total}', 'http://127.0.0.1:' + port + route],
  { encoding: 'utf8', timeout: 93_000 });
  const [bytes, seconds] = stdout.trim().split(' ').map(Number);
  return { bytes, seconds, mbPerSecond: +(bytes / seconds / 1e6).toFixed(2) };
}

async function threeDownloads(port) {
  const results = [];
  for (let i = 0; i < 3; i++) results.push(await download(port));
  return results;
}

async function freePort() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  server.close();
  return port;
}

async function desktopBenchmark(fixture) {
  const app = path.resolve(__dirname, '../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  const core = path.resolve(__dirname, '../src/core/index.js');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-stage-a-mac-'));
  const sock = path.join('/tmp', 'deck-' + randomBytes(10).toString('hex') + '.sock');
  const token = randomBytes(32).toString('hex');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('SSHDECK_') && !['NODE_OPTIONS', 'SSH_AUTH_SOCK'].includes(key)));
  const child = spawn(app, [core], {
    env: { ...env, HOME: scratch, ELECTRON_RUN_AS_NODE: '1',
      SSHDECK_SOCK: sock, SSHDECK_TOKEN: token, SSHDECK_LOGDIR: scratch },
    stdio: 'ignore',
  });
  let peer;
  try {
    await until(() => fs.existsSync(sock), 'desktop core socket');
    const socket = net.connect(sock);
    await once(socket, 'connect');
    peer = new Peer(socket);
    await peer.call('hello', { token }, 3000);
    const host = { id: 'stage-a', host: '127.0.0.1', port: fixture.sshd.port,
      username: 'tester', auth: 'password', password: fixture.password };
    const port = await freePort();
    await peer.call('config.set', { config: { hosts: [host], knownHosts: {
      ['127.0.0.1:' + host.port]: fixture.sshd.hostKey,
    }, tunnels: [{ id: 'test-forward', hostId: host.id, type: 'local', bindHost: '127.0.0.1',
      bindPort: port, destHost: '127.0.0.1', destPort: fixture.httpPort }] } }, 3000);
    const result = await peer.call('tunnel.start', { id: 'test-forward' }, 20_000);
    assert.equal(result.status, 'running');
    await download(port, '/probe');
    return await threeDownloads(port);
  } finally {
    if (peer) { await peer.call('core.shutdown', {}, 3000).catch(() => {}); peer.close(); }
    else child.kill('SIGTERM');
  }
}

async function echoLatency(web, markers, underLoad = false) {
  const measurements = [];
  for (const marker of markers) {
    const measurement = await web.js("(async () => {const {terminal}=await import('./terminal.js');" +
      'const marker=' + JSON.stringify(marker) + ';' +
      'return new Promise((resolve) => {const start=performance.now();' +
      'const duringBulk=()=>Boolean(window.stageABulk && !window.stageABulk.done);' +
      'const sentDuringBulk=duringBulk();' +
      'const timer=setTimeout(() => {event.dispose();resolve({ms:null,sentDuringBulk,receivedDuringBulk:null})},10000);' +
      'const event=terminal.parser.registerOscHandler(7778, data => {if(data!==marker)return false;' +
      'event.dispose();clearTimeout(timer);resolve({ms:Math.round(performance.now()-start),sentDuringBulk,receivedDuringBulk:duringBulk()});return true;});' +
      'terminal.input(marker+"\\r");});})()');
    if (!underLoad) assert.ok(Number.isFinite(measurement.ms), 'Round-trip terminal marker was rendered');
    measurements.push(underLoad ? measurement : measurement.ms);
  }
  return measurements;
}

async function bulkOutput(web) {
  await web.js("(async () => {const {terminal}=await import('./terminal.js');const {on}=await import('./bridge.js');" +
    'const run=window.stageABulk={bytes:0,started:performance.now(),maxFrameGap:0,frames:0};' +
    'let frame=performance.now(); function tick(now){run.frames++;run.maxFrameGap=Math.max(run.maxFrameGap,now-frame);frame=now;' +
    'if(!run.done)requestAnimationFrame(tick)}requestAnimationFrame(tick);' +
    'on("term.output",({data})=>{if(!run.done)run.bytes+=data.length/4*3-(data.endsWith("==")?2:data.endsWith("=")?1:0)});' +
    'const event=terminal.parser.registerOscHandler(7778,data=>{if(data!=="bulk-done")return false;' +
    'run.done=performance.now();event.dispose();return true});terminal.input("yes | head -c 50M\\r");return true;})()');
  await until(() => web.js('window.stageABulk.bytes > 65536'), 'bulk transfer progress');
  const inFlight = await echoLatency(web, ['probe-load1', 'probe-load2', 'probe-load3'], true);
  await until(() => web.js('window.stageABulk.done'), 'rendered 50 MiB terminal output', 240_000);
  const run = await web.js('window.stageABulk');
  assert.ok(run.bytes >= BULK_BYTES && run.frames > 2, 'Output reached xterm while animation frames advanced');
  record('bulk-terminal', { ...run, elapsedMs: Math.round(run.done - run.started), inputEcho: inFlight });
}

function notification() {
  return adb('shell', 'dumpsys', 'activity', 'services', APP);
}

async function verifyNoService() {
  await until(() => !/isForeground=true/.test(notification()), 'foreground service stopped');
}

async function lockedProbe(port) {
  const { stdout } = await exec('curl', ['--silent', '--show-error', '--fail', '--noproxy', '*',
    '--max-time', '7', 'http://127.0.0.1:' + port + '/probe'], { timeout: 8000 });
  assert.equal(stdout, 'sshdeck-stage-a\n');
}

async function doze(forwarding) {
  const result = adb('shell', 'dumpsys', 'deviceidle', 'force-idle');
  const entry = adb('shell', 'dumpsys', 'deviceidle', 'get', 'deep').trim();
  evidence('forced-idle.txt', result + entry + '\n');
  let tunnelReachable = null;
  try {
    if (entry === 'IDLE') {
      await sleep(20_000);
      try { await lockedProbe(forwarding); tunnelReachable = true; }
      catch { tunnelReachable = false; }
    }
    record('doze', { entry, atProbe: adb('shell', 'dumpsys', 'deviceidle', 'get', 'deep').trim(), tunnelReachable });
  } finally {
    adb('shell', 'dumpsys', 'deviceidle', 'unforce');
  }
}

async function disconnectFromNotification(web) {
  adb('shell', 'cmd', 'statusbar', 'expand-notifications');
  try {
    await until(() => tapAndroidControl(/text="全部断开"/), 'disconnect notification action', 10_000);
  } finally {
    adb('shell', 'cmd', 'statusbar', 'collapse');
  }
  await verifyNoService();
  await until(async () => {
    const state = await rpc(web, 'deck.status');
    return state.sessions === 0 && state.forwards === 0;
  }, 'sessions and forwards stopped from the notification');
  await until(() => web.js(byId('monitor-status') + ".textContent === '未开启'"), 'monitor stopped by disconnect');
  record('notification-disconnect', { stoppedAll: true });
}

async function run() {
  const fixture = await startAndroidFixture();
  let web;
  let forwarding;
  let locked = false;
  try {
    const pageSize = Number(adb('shell', 'getconf', 'PAGESIZE').trim());
    assert.equal(pageSize, name.endsWith('-16k') ? 16384 : 4096);
    adb('shell', 'am', 'force-stop', APP);
    adb('shell', 'input', 'keyevent', '224');
    adb('shell', 'wm', 'dismiss-keyguard');
    // NEW_TASK | CLEAR_TASK also clears a permission dialog from an interrupted smoke run.
    adb('shell', 'am', 'start', '-W', '-f', '0x10008000', '-n', ACTIVITY);
    web = await connectWebView(adb);
    record('startup', { emulator: name, pageSize, newProcess: true, ...await web.ready() });
    if (pageSize === 16384 && /mCurrentFocus=Window\{[^}]+ u\d+ android\}/.test(adb('shell', 'dumpsys', 'window'))) {
      tapAndroidControl();
    }
    await rpc(web, 'deck.disconnect');
    await verifyNoService();
    await sleep(1000);
    measureMemory('idle', web.pid);

    await saveHost(web, fixture, false);
    await openTerminal(web, true);
    record('password-terminal', { works: true });
    await click(web, 'close-terminal');
    await verifyNoService();
    await saveHost(web, fixture, true);
    checkSecrets(fixture);
    await openTerminal(web);
    record('key-terminal', { works: true, inputEchoMs: await echoLatency(web, ['probe-a1', 'probe-a2', 'probe-a3']) });
    await web.screenshot(path.join(dir, '01-terminal.png'));
    await click(web, 'show-overview');
    await click(web, 'monitor-toggle');
    try {
      await until(() => web.js(byId('cpu-value') + ".textContent === '43%' && " + byId('gpu-list') + ".textContent.includes('Test GPU')"),
        'CPU, memory and GPU samples');
    } catch (error) {
      const monitor = await web.js("['monitor-status','cpu-value','mem-value','gpu-list'].map(id=>document.getElementById(id).textContent)");
      record('monitor-timeout', { monitor });
      throw error;
    }
    assert.equal(await web.js(byId('mem-value') + '.textContent'), '3.0 / 8.0 GiB');
    measureMemory('terminal-monitor', web.pid);
    await web.screenshot(path.join(dir, '02-monitor.png'));

    const localPort = 36000 + (serial.endsWith('5554') ? 54 : 56);
    await startForward(web, fixture, localPort);
    assert.match(notification(), /isForeground=true/);
    evidence('foreground.txt', notification());
    measureMemory('terminal-monitor-tunnel', web.pid);
    await web.screenshot(path.join(dir, '03-forward.png'));
    forwarding = adb('forward', 'tcp:0', 'tcp:' + localPort).trim();
    assert.equal((await download(forwarding, '/probe')).bytes, 'sshdeck-stage-a\n'.length);
    if (mode !== 'quick') {
      const android = await threeDownloads(forwarding);
      const mac = await desktopBenchmark(fixture);
      assert.ok([...android, ...mac].every(({ bytes }) => bytes === HTTP_BYTES));
      record('100MB', { android, mac });
      await click(web, 'show-terminal');
      await until(() => web.js(byId('terminal-status') + ".textContent === '已连接'"), 'terminal ready for bulk output');
      await bulkOutput(web);
      await click(web, 'show-overview');
    }
    if (mode === 'full') {
      await lockedProbe(forwarding);
      adb('shell', 'dumpsys', 'battery', 'unplug');
      adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
      adb('shell', 'input', 'keyevent', '26');
      locked = true;
      const start = performance.now();
      const power = await until(() => {
        const state = /mWakefulness=(\w+)/.exec(adb('shell', 'dumpsys', 'power'))?.[1];
        return (state === 'Asleep' || state === 'Dozing') && state;
      }, 'screen locked', 8000);
      record('locked', { power });
      await sleep(30 * 60_000);
      let tunnelReachable = true;
      try { await lockedProbe(forwarding); } catch { tunnelReachable = false; }
      record('locked-30min', { elapsedMs: Math.round(performance.now() - start),
        samePid: adb('shell', 'pidof ' + APP + ' || true').trim() === web.pid, tunnelReachable });
      await doze(forwarding);
      adb('shell', 'input', 'keyevent', '224');
      adb('shell', 'wm', 'dismiss-keyguard');
      adb('shell', 'am', 'start', '-W', '-n', ACTIVITY);
    }
    await until(() => web.js('!' + byId('stop-tunnel') + '.disabled'), 'tunnel controls ready');
    await click(web, 'stop-tunnel');
    await until(() => web.js(byId('tunnel-status') + ".textContent === '未启动'"), 'tunnel stopped');
    await startForward(web, fixture, localPort);
    await disconnectFromNotification(web);
    await click(web, 'show-terminal');
    await click(web, 'close-terminal');
    await verifyNoService();
    const log = adb('logcat', '-d', '--pid', web.pid);
    evidence('app-logcat.txt', log);
    assert.ok(!/FATAL EXCEPTION|Fatal signal/.test(log), 'Application has no fatal crash');
    assert.equal(web.exceptions.length, 0, 'WebView has no uncaught JavaScript errors');
    record('functional-smoke-complete', { foregroundExited: true, screenshots: 3 });
  } finally {
    if (locked) {
      adb('shell', 'dumpsys', 'deviceidle', 'unforce');
      adb('shell', 'dumpsys', 'battery', 'reset');
      adb('shell', 'input', 'keyevent', '224');
    }
    if (forwarding) {
      try { adb('forward', '--remove', 'tcp:' + forwarding); } catch {}
    }
    if (web) {
      await rpc(web, 'deck.disconnect').catch(() => {});
      web.close();
    }
    fixture.close();
  }
}

run().catch((error) => {
  console.error(error.stack);
  process.exitCode = 1;
});
