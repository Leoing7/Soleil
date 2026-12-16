'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { startAndroidFixture } = require('./android-fixture.cjs');
const { APP, ACTIVITY, emulator, connectWebView, until } = require('./android-adb.cjs');

const [serial, evidenceDir, candidate, trial] = process.argv.slice(2);
if (!serial || !evidenceDir || !candidate) {
  console.error('Usage: node test/android-stage-c.cjs emulator-5554 /absolute/evidence /absolute/app.apk [/absolute/stage-b.apk]');
  process.exit(2);
}
const { adb, name } = emulator(serial);
assert.equal(name, 'sshdeck-api36');
assert.equal(adb('shell', 'getconf', 'PAGESIZE').trim(), '4096');

const dir = path.resolve(evidenceDir);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const q = JSON.stringify;
const file = (name, content) => writeFileSync(path.join(dir, name), content);
const results = [];
const isAirplaneOff = () => adb('shell', 'cmd', 'connectivity', 'airplane-mode').trim() === 'disabled';
const systemSetting = (space, key) => adb('shell', 'settings', 'get', space, key).trim();
const airplane = (on) => adb('shell', 'cmd', 'connectivity', 'airplane-mode', on ? 'enable' : 'disable');
const wifi = (on) => adb('shell', 'svc', 'wifi', on ? 'enable' : 'disable');
const data = (on) => adb('shell', 'svc', 'data', on ? 'enable' : 'disable');
const viewportReady = "document.querySelector('#header-actions .primary')?.textContent === '添加'";
let page;
let fixture;
let hostId;
let sessionId;
let tunnelId;
let forward;
let step = 'initial setup';
let started;
const port = 48000 + process.pid % 1500;
const pids = new Set();

function record(check, evidence) {
  const result = { check, ...evidence };
  results.push(result);
  file('results.jsonl', results.map((row) => JSON.stringify(row)).join('\n') + '\n');
  console.log(JSON.stringify(result));
}

const rpc = (name, params = {}) => page.js("import('./bridge.js').then(m=>m.call(" + q(name) + ',' + q(params) + '))');
const state = () => rpc('deck.status');
const pid = () => adb('shell', 'pidof ' + APP + ' || true').trim();
const activity = () => adb('shell', 'am', 'start', '-W', '-n', ACTIVITY);
const stop = () => adb('shell', 'am', 'force-stop', APP);
const goHome = () => adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
const goTerminal = () => page.js("document.querySelector('#bottom-nav [data-page=terminal]').click(); true");
const terminal = (code) => page.js("import('./terminal.js').then(({terminal:t})=>{" + code + '})');
const appLog = (target = page.pid) => adb('logcat', '-d', '--pid', target, '-s', 'SSHDeck:I', 'AndroidRuntime:E', 'libc:F', 'DEBUG:F');
const paths = () => [...appLog().matchAll(/network_transport=(wifi|cellular|offline|vpn|ethernet|other)/g)].map((m) => m[1]);
const rotate = (value) => adb('shell', 'cmd', 'window', 'user-rotation', 'lock', String(value));

async function openPage() {
  activity();
  page = await connectWebView(adb);
  pids.add(page.pid);
  await page.send('Runtime.enable');
  await until(() => page.js(viewportReady), 'companion UI ready');
}

function closePage() {
  if (!page) return;
  assert.equal(page.exceptions.length, 0, 'WebView exceptions');
  page.close();
  page = null;
}

async function httpProbe() {
  try {
    const result = await fetch('http://127.0.0.1:' + forward + '/probe', { signal: AbortSignal.timeout(2500) });
    return result.ok && (await result.text()).includes('sshdeck-stage-a');
  } catch { return false; }
}

async function seed() {
  await page.js("import('./bridge.js').then(m=>m.on('prompt', p=>{" +
    "if (p.kind==='hostkey' && p.host==='10.0.2.2' && p.port===" + fixture.sshd.port +
    ") m.notify('prompt.answer',{id:p.id,answer:{accept:true}}); }))");
  await rpc('host.save', { name: '阶段 C 本地夹具', host: '10.0.2.2', port: fixture.sshd.port, username: 'tester',
    group: '模拟器', auth: 'password', password: fixture.password, notes: '覆盖安装后保留' });
  hostId = (await rpc('deck.config')).hosts[0].id;
  await rpc('tunnel.save', { hostId, name: 'C 本地转发', type: 'local', bindPort: port,
    destHost: '127.0.0.1', destPort: fixture.httpPort, autoStart: false });
  tunnelId = (await rpc('deck.config')).tunnels[0].id;
  sessionId = (await rpc('term.open', { hostId, cols: 80, rows: 24 })).sid;
  await rpc('tunnel.start', { id: tunnelId });
  forward = adb('forward', 'tcp:0', 'tcp:' + port).trim();
  await until(httpProbe, 'seeded local forward');
}

async function install() {
  step = 'debug signing and instance data across replacement';
  adb('install', '-r', path.resolve(trial || candidate));
  assert.match(adb('shell', 'pm', 'clear', APP), /Success/);
  adb('shell', 'pm', 'grant', APP, 'android.permission.POST_NOTIFICATIONS');
  await openPage();
  await seed();
  if (trial) {
    const previousPid = page.pid;
    closePage();
    assert.match(adb('install', '-r', path.resolve(candidate)), /Success/);
    await openPage();
    assert.notEqual(page.pid, previousPid);
    const config = await rpc('deck.config');
    const host = config.hosts.find((h) => h.id === hostId);
    assert.equal(host?.notes, '覆盖安装后保留');
    assert.equal(host.hasPassword, true);
    assert.equal(config.tunnels.find((t) => t.id === tunnelId)?.bindPort, port);
    assert.ok((await state()).terms.some((term) => term.sid === sessionId && term.lost));
    // No prompt is answered after the update. A successful login requires the old pin and credential.
    await rpc('term.reconnect', { sid: sessionId });
    await rpc('tunnel.start', { id: tunnelId });
    await until(httpProbe, 'forward after in-place update');
  }
  record('installation', { replacedTrial: Boolean(trial), retainedHostTunnelAndTerminal: Boolean(trial) });
  await goTerminal();
}

function transportAfter(index, wanted) {
  return until(() => paths().slice(index).includes(wanted), 'default network became ' + wanted, 40_000);
}

async function echo(label) {
  const input = 'probe-' + label;
  await terminal('t.input(' + q(input + '\r') + ',true); return true;');
  await expectEcho(input);
}

async function expectEcho(input) {
  await until(() => terminal('const b=t.buffer.active; for(let i=Math.max(0,b.length-200);i<b.length;i++) ' +
    'if(b.getLine(i)?.translateToString(true).includes(' + q('[' + input + ']') +
    ')) return true; return false;'), 'SSH echo via xterm ' + input);
}

async function recover(label, originalSince) {
  const begin = Date.now();
  const status = await until(async () => {
    const current = await state();
    if (current.terms.find((s) => s.sid === sessionId)?.status !== 'open') return false;
    if (current.tunnels.find((t) => t.id === tunnelId)?.status !== 'running') return false;
    const link = current.conns.find((c) => c.hostId === hostId);
    if (link?.state !== 'ready' || link.since <= originalSince) return false;
    return current;
  }, 'original terminal ID and tunnel recover ' + label, 35_000);
  await until(httpProbe, 'HTTP probe after ' + label);
  await echo(label);
  assert.equal(status.sessions, 1);
  assert.equal(status.forwards, 1);
  assert.equal(pid(), page.pid);
  return Date.now() - begin;
}

const activeSince = async () => {
  const record = (await state()).conns.find((c) => c.hostId === hostId);
  assert.equal(record?.state, 'ready');
  return record.since;
};

async function network() {
  step = 'Wi-Fi and mobile handover';
  await until(() => paths().at(-1) === 'wifi', 'initial Wi-Fi transport');
  await echo('baseline');
  const sizes = [];
  for (const [enable, target] of [[false, 'cellular'], [true, 'wifi']]) {
    const since = await activeSince();
    const index = paths().length;
    // The guest's host alias can keep the old TCP connection alive. Retire the old fixture socket
    // to cover the handover case where the previous route cannot carry its SSH connection.
    fixture.sshd.refuse(true);
    try {
      fixture.sshd.dropAll();
      wifi(enable);
      await transportAfter(index, target);
    } finally {
      fixture.sshd.refuse(false);
    }
    sizes.push({ target, recoveryMs: await recover(target, since) });
  }
  record('wifi-cellular', { handovers: sizes, fixtureDrop: true });

  step = 'airplane mode with app hidden';
  const before = await activeSince();
  const index = paths().length;
  goHome();
  wifi(false);
  airplane(true);
  await transportAfter(index, 'offline');
  const startCount = paths().length;
  await sleep(1500);
  assert.equal(await httpProbe(), false, 'forward must not reach the host when the guest is offline');
  airplane(false);
  wifi(true);
  await transportAfter(startCount, 'wifi');
  await until(httpProbe, 'forward restored while the Activity stays hidden');
  activity();
  await until(() => page.js("!document.getElementById('terminal-page').hidden"), 'existing terminal page is visible again');
  record('airplane-mode', { recoveryMsAfterReturn: await recover('airplane', before), restoredInBackground: true });
}

const pss = () => {
  const output = adb('shell', 'dumpsys', 'meminfo', page.pid);
  const total = /TOTAL PSS:\s+(\d+)/.exec(output);
  assert.ok(total, 'app PSS is present');
  return +total[1];
};

async function memory() {
  step = 'trim-memory and retained connections';
  const id = page.pid;
  const since = await activeSince();
  const beforePssKiB = pss();
  const traces = [];
  const trims = () => [...appLog().matchAll(/trim_memory_level=(\d+)/g)].map((hit) => +hit[1]);
  for (const [level, value] of [['RUNNING_CRITICAL', 15], ['UI_HIDDEN', 20], ['BACKGROUND', 40]]) {
    if (level === 'UI_HIDDEN') {
      goHome();
      await sleep(500);
    }
    const beforeCount = trims().length;
    try {
      const answer = adb('shell', 'am', 'send-trim-memory', APP, level);
      if (/Error|not supported|Unknown/i.test(answer)) throw new Error('Android declined the trim level');
      const delivered = await until(() => trims().slice(beforeCount).includes(value),
        'trim callback ' + level, 2500).catch(() => false);
      traces.push({ level, accepted: true, delivered });
    } catch {
      traces.push({ level, accepted: false, delivered: false });
    }
  }
  assert.ok(traces.some((trace) => trace.delivered), 'at least one explicit trim was delivered');
  assert.equal(pid(), id);
  assert.equal(await httpProbe(), true, 'forward stays usable during memory pressure');
  activity();
  await until(() => page.js("!document.getElementById('terminal-page').hidden"), 'terminal retained after trim');
  await echo('trim');
  assert.equal(await activeSince(), since, 'trim pressure must not reconnect a healthy SSH socket');
  record('trim-memory', { attempts: traces, beforePssKiB, afterPssKiB: pss(), samePid: true, sameSocket: true });
}

function guestScreen(name) {
  const png = execFileSync('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], {
    timeout: 12000, maxBuffer: 12 * 1024 ** 2,
  });
  file(name + '-device.png', png);
}

function keyboardFrame() {
  const windows = adb('shell', 'dumpsys', 'window', 'displays');
  const expression = /type=ime\b[^\n]*?frame=\[(\d+),(\d+)]\[(\d+),(\d+)]\s+visible=true/i;
  const ime = expression.exec(windows);
  return ime ? ime.slice(1).map(Number) : null;
}

function displayFrame() {
  const windows = adb('shell', 'dumpsys', 'window', 'displays');
  const dimensions = /\bcur=(\d+)x(\d+)\b/.exec(windows);
  return dimensions ? dimensions.slice(1).map(Number) : null;
}

function webBounds() {
  const name = '/data/local/tmp/sshdeck-stage-c-window.xml';
  let tree;
  try {
    const result = adb('shell', 'uiautomator', 'dump', name);
    if (!result.includes('dumped to')) return null;
    tree = adb('shell', 'cat', name);
  } catch {
    // UI Automator can decline a snapshot while the keyboard is animating.
    return null;
  }
  const nodes = tree.match(/<node [^>]*>/g) || [];
  const web = nodes.find((node) => node.includes('class="android.webkit.WebView"') && node.includes('package="' + APP + '"'));
  const bounds = web && /bounds="\[(\d+),(\d+)]\[(\d+),(\d+)]"/.exec(web);
  return bounds ? bounds.slice(1).map(Number) : null;
}

async function showKeyboard() {
  // Input.dispatchTouchEvent supplies a trusted touch in the WebView's viewport.
  await touch('#terminal');
  await until(() => page.js("document.documentElement.hasAttribute('data-keyboard')"), 'terminal IME visible');
  await until(keyboardFrame, 'native IME frame visible');
  await until(() => page.js("document.activeElement?.matches('.xterm-helper-textarea')"), 'xterm input is focused');
}

async function touch(selector) {
  const point = await page.js("(() => {const r=document.querySelector(" + q(selector) + ").getBoundingClientRect();" +
    "return {x: Math.round(r.x+r.width/2), y: Math.round(r.y+r.height/2)};})()");
  await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function visibleCursor() {
  const geometry = await terminal("const b=t.buffer.active, box=t.element.querySelector('.xterm-screen').getBoundingClientRect();" +
    "const keys=document.getElementById('terminal-keys').getBoundingClientRect();" +
    "const mount=document.getElementById('terminal'), bounds=mount.getBoundingClientRect();" +
    "const row=b.baseY+b.cursorY-b.viewportY, rowHeight=box.height/t.rows;" +
    "return {width:innerWidth,height:innerHeight,ratio:devicePixelRatio,keysTop:keys.top,keysBottom:keys.bottom," +
    "rows:t.rows,row,cursorTop:box.top+row*rowHeight,cursorBottom:box.top+(row+1)*rowHeight," +
    "terminalTop:bounds.top,terminalBottom:bounds.bottom,terminalScroll:mount.scrollTop," +
    "navHidden:getComputedStyle(document.getElementById('bottom-nav')).display==='none'};");
  assert.ok(Math.abs(geometry.keysBottom - geometry.height) <= 2, 'keys end at the bottom of the resized viewport');
  assert.ok(geometry.rows >= 1 && geometry.row >= 0 && geometry.row < geometry.rows, 'xterm keeps the active row in range');
  const top = Math.max(0, geometry.terminalTop);
  const bottom = Math.min(geometry.terminalBottom, geometry.keysTop, geometry.height);
  assert.ok(geometry.cursorTop >= top - 1 && geometry.cursorBottom > geometry.cursorTop &&
    geometry.cursorBottom <= bottom + 1, 'the full active cursor row is visible inside the terminal');
  assert.equal(geometry.terminalScroll, 0, 'IME focus does not scroll the outer terminal');
  assert.equal(geometry.navHidden, true, 'navigation is hidden while the terminal IME is visible');
  return geometry;
}

async function keyboard(mode) {
  step = 'IME layout in ' + mode;
  const landscape = mode.startsWith('landscape');
  const isOrientation = ([width, height]) => landscape ? width > height : height > width;
  rotate(landscape ? 1 : 0);
  await until(() => {
    const frame = displayFrame();
    return frame && isOrientation(frame);
  }, mode + ' native display');
  await until(() => page.js(landscape ? 'innerWidth > innerHeight' : 'innerHeight > innerWidth'),
    mode + ' WebView before the IME opens');
  await until(() => !keyboardFrame(), 'previous native IME transition has finished');
  assert.equal(await page.js('document.documentElement.dataset.theme'), landscape ? 'dark' : 'light');
  await terminal("t.input('\\r'.repeat(80),true); return true;");
  await until(() => terminal('return t.buffer.active.baseY > 0;'), 'active cursor after terminal scroll');
  await showKeyboard();
  await sleep(400);
  await visibleCursor();
  step = 'IME input in ' + mode;
  const input = landscape ? 'probe-imelandscape' : 'probe-imeportrait';
  await page.send('Input.insertText', { text: input });
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await page.send('Input.dispatchKeyEvent', { type: 'keyDown', ...enter });
  await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  await expectEcho(input);
  const geometry = await visibleCursor();
  const ime = keyboardFrame();
  const bounds = await until(webBounds, 'native WebView bounds while the IME is visible', 35000);
  const display = displayFrame();
  assert.ok(display && isOrientation(display), 'native display keeps the requested orientation');
  assert.ok(Math.abs(bounds[3] - ime[1]) <= 3, 'WebView bottom and Android keyboard top are adjacent');
  assert.ok(Math.abs((bounds[3] - bounds[1]) / geometry.ratio - geometry.height) <= 3, 'native and WebView viewport heights agree');
  await page.screenshot(path.join(dir, mode + '-terminal.png'));
  guestScreen(mode);
  step = 'soft key with the IME open in ' + mode;
  await touch('#terminal-keys button');
  await sleep(400);
  await until(() => page.js("document.documentElement.hasAttribute('data-keyboard') && " +
    "document.activeElement?.matches('.xterm-helper-textarea')"), 'soft key keeps the focused terminal IME open');
  await visibleCursor();
  adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
  await until(() => page.js("!document.documentElement.hasAttribute('data-keyboard')"), 'terminal IME hidden');
  await until(() => !keyboardFrame(), 'native IME frame hidden');
  assert.equal((await state()).terms.find((term) => term.sid === sessionId)?.status, 'open');
  record('keyboard-' + mode, { display, geometry, ime, bounds });
}

async function setTheme(theme) {
  step = 'apply ' + theme + ' theme';
  const control = "#settings-page [name=theme]";
  await page.js("document.querySelector('#bottom-nav [data-page=settings]').click(); true");
  await until(() => page.js('Boolean(document.querySelector(' + q(control) + '))'), 'theme form is ready');
  await page.js('(() => {const select=document.querySelector(' + q(control) + '); ' +
    'select.value=' + q(theme) + '; select.form.requestSubmit(); return true;})()');
  await until(() => page.js('document.documentElement.dataset.theme===' + q(theme)), theme + ' theme applied');
  await goTerminal();
}

function crashReport() {
  const logs = [...pids].map(appLog).join('\n');
  const recent = (line) => {
    const event = /^\s*(\d+)/.exec(line);
    return event && +event[1] >= started && line.includes(APP);
  };
  const events = adb('logcat', '-b', 'events', '-d', '-v', 'epoch', '-s', 'am_anr:I').split('\n').filter(recent);
  // Native crash reporters use another PID. Include summaries identifying the app,
  // even when a crash prevents the test from attaching to the WebView.
  const crashes = adb('logcat', '-b', 'crash', '-d', '-v', 'epoch').split('\n').filter(recent);
  const evidence = [logs, ...events, ...crashes].join('\n');
  for (const secret of [fixture.password, fixture.passphrase, ...fixture.privateKey.trim().split('\n')]) {
    assert.ok(!evidence.includes(secret), 'no fixture credentials in Android diagnostics');
  }
  file('logcat.txt', logs);
  file('anr-events.txt', events.join('\n'));
  file('crash-events.txt', crashes.join('\n'));
  assert.ok(crashes.length === 0 && !/FATAL EXCEPTION|Fatal signal|Abort message:/i.test(logs),
    'no fatal crash for Soleil during the run');
  assert.equal(events.length, 0, 'no ANR event for Soleil during the run');
  record('stability', { fatal: false, anr: false });
}

async function main() {
  const settings = {
    airplaneOff: isAirplaneOff(),
    wifi: systemSetting('global', 'wifi_on') === '1',
    data: systemSetting('global', 'mobile_data') === '1',
    ime: systemSetting('secure', 'show_ime_with_hard_keyboard'),
    autoRotate: systemSetting('system', 'accelerometer_rotation'),
    rotation: systemSetting('system', 'user_rotation'),
  };
  try {
    started = Number(adb('shell', 'date', '+%s').trim());
    fixture = await startAndroidFixture();
    adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP');
    adb('shell', 'wm', 'dismiss-keyguard');
    adb('shell', 'settings', 'put', 'secure', 'show_ime_with_hard_keyboard', '1');
    rotate(0);
    airplane(false);
    wifi(true);
    data(true);
    await install();
    await network();
    await memory();
    await setTheme('light');
    await keyboard('portrait-light');
    await setTheme('dark');
    await keyboard('landscape-dark');
    closePage();
  } finally {
    try {
      if (fixture && started) crashReport();
    } finally {
      page?.close();
      if (forward) adb('forward', '--remove', 'tcp:' + forward);
      stop();
      airplane(!settings.airplaneOff);
      wifi(settings.wifi);
      data(settings.data);
      if (settings.ime === 'null') adb('shell', 'settings', 'delete', 'secure', 'show_ime_with_hard_keyboard');
      else adb('shell', 'settings', 'put', 'secure', 'show_ime_with_hard_keyboard', settings.ime);
      if (/^[0-3]$/.test(settings.rotation)) rotate(settings.rotation);
      if (settings.autoRotate !== '0') adb('shell', 'cmd', 'window', 'user-rotation', 'free');
      fixture?.close();
    }
  }
}
main().catch((error) => { console.error(step + ': ' + error.message); process.exitCode = 1; });
