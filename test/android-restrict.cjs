'use strict';
const assert = require('node:assert/strict');
const { writeFileSync, mkdirSync } = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { APP, ACTIVITY, until, emulator, connectWebView } = require('./android-adb.cjs');
const { startAndroidFixture } = require('./android-fixture.cjs');

const [serial, output, only] = process.argv.slice(2);
if (!serial || !output) {
  console.error('Usage: node test/android-restrict.cjs emulator-5554 /absolute/output');
  process.exit(2);
}
const { adb, name } = emulator(serial);
assert.equal(name, 'sshdeck-api36');
const out = path.resolve(output);
mkdirSync(out, { recursive: true, mode: 0o700 });
const NOTIFY = 'android.permission.POST_NOTIFICATIONS';
const port = 46000 + process.pid % 1400;
const results = [];
const pids = new Set();
let page;
let host;
let auto;
let tunnel;
let fixture;

const rpc = (method, params = {}) => page.js("import('./bridge.js').then(m=>m.call(" +
  JSON.stringify(method) + ',' + JSON.stringify(params) + '))');
const state = () => rpc('deck.status');
const settings = () => rpc('settings.get');
const home = () => adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
const pid = () => adb('shell', 'pidof ' + APP + ' || true').trim();
const service = () => /isForeground=true/.test(adb('shell', 'dumpsys', 'activity', 'services', APP));
const notification = () => adb('shell', 'dumpsys', 'notification', '--noredact').split(/\n\s*NotificationRecord/)
  .find((part) => part.includes('pkg=' + APP) && part.includes('id=401')) || '';
const counts = (terminals, tunnels) => notification().includes('终端 ' + terminals + ' · 隧道 ' + tunnels);

function detach() {
  if (page) {
    page.close();
    page = null;
  }
}

async function open({ failed = false } = {}) {
  detach();
  adb('shell', 'am', 'start', '-W', '-n', ACTIVITY);
  page = await connectWebView(adb);
  pids.add(page.pid);
  await page.send('Runtime.enable');
  if (failed) await until(() => page.js("document.querySelector('#header-actions')?.textContent.includes('重启应用')"), 'core restart notice');
  else await until(() => page.js("(() => { const title=document.querySelector('#page-title')?.textContent; return !!title && !title.includes('正在启动本地核心'); })()"),
    'native core ready');
}

async function httpProbe(forward, timeout = 1_500) {
  try {
    const response = await fetch('http://127.0.0.1:' + forward + '/probe', { signal: AbortSignal.timeout(timeout) });
    return response.ok && (await response.text()).startsWith('sshdeck-stage-a');
  } catch { return false; }
}

async function probe(port) {
  const forward = adb('forward', 'tcp:0', 'tcp:' + port).trim();
  try { return await httpProbe(forward); }
  finally { adb('forward', '--remove', 'tcp:' + forward); }
}

const recovery = async () => {
  await open();
  await until(() => probe(port), 'auto tunnel restored');
  const current = await state();
  assert.equal(current.tunnels.find((t) => t.id === auto).status, 'running');
  assert.ok(current.terms.some((term) => term.sid === tunnel && term.status === 'closed' && term.lost));
  await until(() => counts(0, 1), 'restored foreground counts');
  await rpc('term.reconnect', { sid: tunnel });
  await until(() => counts(1, 1), 'notification after one-click resume');
};

async function setup() {
  detach();
  adb('shell', 'am', 'force-stop', APP);
  await open();
  await until(() => probe(port), 'auto tunnel on the fresh process');
  for (const each of (await state()).terms) await rpc('term.close', { sid: each.sid });
  const term = await rpc('term.open', { hostId: host, cols: 80, rows: 24 });
  tunnel = term.sid;
  await until(() => counts(1, 1) && service(), 'initial terminal and tunnel in foreground notification');
  assert.equal(await probe(port), true);
}

async function discoverHost() {
  await open();
  const address = '10.0.2.2';
  // Answer only the public fingerprint shown by this run's loopback fixture.
  await page.js("import('./bridge.js').then(m=>m.on('prompt', p => { if (p.kind==='hostkey' && p.host===" +
    JSON.stringify(address) + " && p.port===" + fixture.sshd.port + ") m.notify('prompt.answer',{id:p.id,answer:{accept:true}}); }))");
  await rpc('host.save', { host: address, port: fixture.sshd.port, username: 'tester', name: 'Stage B emulator',
    auth: 'password', password: fixture.password });
  host = (await rpc('deck.config')).hosts[0].id;
  await rpc('tunnel.save', { hostId: host, type: 'local', name: 'Stage B auto', bindPort: port,
    destHost: '127.0.0.1', destPort: fixture.httpPort, autoStart: true });
  auto = (await rpc('deck.config')).tunnels[0].id;
  // First interactive connection saves the synthetic public host key for later noninteractive starts.
  await rpc('tunnel.start', { id: auto });
  assert.ok(await probe(port));
}

function restorePolicy() {
  const commands = [
    ['shell', 'dumpsys', 'deviceidle', 'unforce'],
    ['shell', 'dumpsys', 'battery', 'reset'],
    // The AOSP default for this specific operation is MODE_ALLOWED, not MODE_DEFAULT.
    ['shell', 'cmd', 'appops', 'set', APP, 'RUN_ANY_IN_BACKGROUND', 'allow'],
    ['shell', 'am', 'set-standby-bucket', APP, 'active'],
    ['shell', 'dumpsys', 'deviceidle', 'whitelist', '-' + APP],
    ['shell', 'pm', 'grant', APP, NOTIFY],
    ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'],
    ['shell', 'wm', 'dismiss-keyguard'],
  ];
  const retries = [];
  for (const args of commands) {
    try { adb(...args); } catch { retries.push(args); }
  }
  for (const args of retries) adb(...args);
}

async function scenario(id, run) {
  try {
    await setup();
    const actual = await run();
    results.push({ id, result: 'pass', actual });
  } catch (error) {
    results.push({ id, result: 'fail', actual: error.message });
    detach();
    adb('shell', 'am', 'force-stop', APP);
  } finally {
    restorePolicy();
    console.log(JSON.stringify(results.at(-1)));
    writeFileSync(path.join(out, 'results.jsonl'), results.map((result) => JSON.stringify(result)).join('\n') + '\n');
  }
}

async function backgroundKill() {
  const before = page.pid;
  detach();
  home();
  adb('shell', 'am', 'kill', APP);
  await sleep(2_000);
  const outcome = pid() === before ? 'retained' : 'killed';
  if (outcome === 'retained') {
    const info = { foreground: service(), notification: counts(1, 1), forwarding: await probe(port) };
    if (info.foreground && info.notification && info.forwarding) {
      return 'am kill retained the foreground-service process, notification 1/1 and forwarding continued';
    }
    await open();
    await until(() => probe(port), 'tunnel available on reopening after am kill');
    const term = (await state()).terms.find((term) => term.sid === tunnel);
    if (term?.status === 'closed') await rpc('term.reconnect', { sid: tunnel });
    await until(() => counts(1, 1), 'correct counts after reopening the retained process');
    return 'am kill retained the process (while background ' + JSON.stringify(info) + '); reopening reconciled terminal and tunnel counts';
  }
  await recovery();
  return 'am kill ended the process and reopening restored only the auto tunnel, then terminal reconnect';
}

async function forceStop() {
  detach();
  home();
  adb('shell', 'am', 'force-stop', APP);
  await sleep(1_500);
  assert.equal(pid(), '');
  assert.equal(service(), false);
  assert.equal(await probe(port), false);
  await recovery();
  const saved = adb('shell', 'run-as', APP, 'cat', 'no_backup/deck/secrets.json');
  assert.ok(saved.includes('ka1:') && !saved.includes(fixture.password));
  return 'no automatic restart, reopening restored the tunnel with the saved credential and offered terminal reconnect';
}

async function sticky() {
  const before = page.pid;
  detach();
  home();
  await sleep(1_200);
  // A debuggable app can signal its own PID. Rooting adbd is unnecessary.
  adb('shell', 'run-as', APP, 'kill', '-9', before);
  const next = await until(() => {
    const candidate = pid();
    return /^\d+$/.test(candidate) && candidate !== before && service() && candidate;
  }, 'system sticky restart', 35_000);
  pids.add(next);
  await until(() => probe(port), 'sticky tunnel recovery');
  await until(() => counts(0, 1), 'sticky notification refresh');
  return 'new foreground process without opening Activity, restored tunnel and showed 0 terminals / 1 tunnel';
}

async function removeRecent() {
  const before = page.pid;
  const size = /(\d+)x(\d+)/.exec(adb('shell', 'wm', 'size'));
  assert.ok(size);
  const x = Math.round(+size[1] / 2);
  const bottom = Math.round(+size[2] * .6);
  const top = Math.round(+size[2] * .12);
  const activityListed = () => adb('shell', 'dumpsys', 'activity', 'recents').split('\n').some((line) =>
    line.includes('Recent #') && line.includes(APP));
  assert.ok(activityListed(), 'app begins in Recents');
  detach();
  adb('shell', 'input', 'keyevent', 'KEYCODE_APP_SWITCH');
  await sleep(600);
  adb('shell', 'input', 'swipe', String(x), String(bottom), String(x), String(top), '370');
  await until(() => !activityListed(), 'task removed from Recents', 10_000);
  assert.equal(pid(), before);
  assert.equal(await probe(port), true);
  assert.ok(counts(1, 1));
  return 'upward swipe removed the task; foreground process, terminal count and working tunnel survived';
}

async function standby() {
  detach();
  home();
  const states = [];
  for (const [name, number] of [['restricted', '45'], ['rare', '40']]) {
    adb('shell', 'am', 'set-standby-bucket', APP, name);
    const actual = adb('shell', 'am', 'get-standby-bucket', APP).trim();
    assert.ok([number, name].includes(actual), 'requested standby bucket is applied');
    assert.ok(service() && counts(1, 1));
    assert.ok(await probe(port));
    states.push(name + '=' + actual);
    adb('shell', 'am', 'set-standby-bucket', APP, 'active');
  }
  return states.join(', ') + '; foreground service and forwarding continued';
}

const showSettings = async () => {
  await page.js("document.querySelector('#bottom-nav [data-page=settings]').click(); true");
  await until(() => page.js("document.querySelector('#settings-page').textContent.includes('保持连接')"), 'keep-connected screen');
};

async function restrictBackground() {
  detach();
  home();
  adb('shell', 'cmd', 'appops', 'set', APP, 'RUN_ANY_IN_BACKGROUND', 'ignore');
  await sleep(2_500);
  const forwarding = await probe(port);
  const foreground = service();
  await open();
  await showSettings();
  await until(async () => (await settings()).backgroundRestricted, 'system background restriction detected');
  assert.equal(await page.js("Array.from(document.querySelectorAll('#settings-page .section-head')).some(r=>r.textContent.includes('后台限制已限制'))"), true);
  await page.screenshot(path.join(out, 'background-restricted.png'));
  return 'settings reported restricted; after applying in background, foreground=' + foreground + ', forwarding=' + forwarding;
}

async function batteryExemption() {
  const observed = [];
  for (const enabled of [false, true, false]) {
    adb('shell', 'dumpsys', 'deviceidle', 'whitelist', (enabled ? '+' : '-') + APP);
    await until(async () => (await settings()).batteryExempt === enabled, 'battery exemption state');
    detach();
    home();
    await open();
    await showSettings();
    const term = enabled ? '电池优化豁免已豁免' : '电池优化豁免未豁免';
    await until(() => page.js("document.querySelector('#settings-page').textContent.includes(" + JSON.stringify(term) + ')'), 'rendered exemption');
    assert.ok(await probe(port));
    observed.push(String(enabled));
  }
  return 'Android API and settings both observed ' + observed.join(' → ');
}

async function deepIdle() {
  const unexempt = await idleProbe(false);
  await setup();
  const exempt = await idleProbe(true);
  assert.ok(exempt, 'HTTP probe in Doze with Soleil exempt from battery optimization');
  await open();
  assert.equal((await state()).terms.find((term) => term.sid === tunnel).status, 'open');
  assert.equal(await rpc('term.write', { sid: tunnel, data: 'probe-doze\r' }), true);
  return 'in IDLE, forwarding without exemption=' + unexempt +
    ', with exemption=' + exempt + '; existing terminal accepted input after the exempt test';
}

async function idleProbe(exempt) {
  if (exempt) adb('shell', 'dumpsys', 'deviceidle', 'whitelist', '+' + APP);
  const forward = adb('forward', 'tcp:0', 'tcp:' + port).trim();
  detach();
  home();
  try {
    adb('shell', 'dumpsys', 'battery', 'unplug');
    adb('shell', 'dumpsys', 'deviceidle', 'force-idle');
    await until(() => adb('shell', 'dumpsys', 'deviceidle', 'get', 'deep').trim() === 'IDLE', 'forced deep idle');
    await sleep(3_000);
    return await httpProbe(forward, 7_000);
  } finally {
    adb('emu', 'event', 'send', '1:143:1', '0:0:0', '1:143:0', '0:0:0');
    restorePolicy();
    adb('forward', '--remove', 'tcp:' + forward);
  }
}

async function revokeNotification() {
  detach();
  home();
  adb('shell', 'pm', 'revoke', APP, NOTIFY);
  await until(async () => !notification() && !service() && !await probe(port), 'invisible service and listening port absent');
  await open();
  await showSettings();
  assert.equal((await settings()).notifications, false);
  await until(() => page.js("document.querySelector('#settings-page').textContent.includes('通知权限未允许')"), 'notification settings guidance');
  await page.screenshot(path.join(out, 'notifications-revoked.png'));
  const current = await state();
  assert.equal(current.forwards, 0);
  assert.equal(current.sessions, 0);
  assert.equal(service(), false);
  assert.equal(await probe(port), false);
  return 'notification revocation stopped the existing service; reopening skipped auto-start and displayed the system-settings link';
}

async function coreFailure() {
  const initial = page.pid;
  detach();
  adb('shell', 'am', 'force-stop', APP);
  const locations = adb('shell', 'run-as', APP, 'find', 'code_cache', '-name', 'boot.cjs').trim().split(/\r?\n/);
  assert.equal(locations.length, 1);
  const boot = locations[0];
  assert.match(boot, /^code_cache\/node-\d+\/boot\.cjs$/);
  const saved = boot + '.b-fixture';
  const asApp = (...args) => adb('shell', 'run-as', APP, ...args);
  asApp('mv', boot, saved);
  try {
    await open({ failed: true });
    assert.notEqual(page.pid, initial);
    assert.ok(!service() && !notification());
    assert.ok(!adb('logcat', '-d', '--pid', page.pid, '-s', 'AndroidRuntime:E').includes('FATAL EXCEPTION'),
      'the boot fault surfaced in the recovery UI without crashing the Android process');
    await page.screenshot(path.join(out, 'core-failure.png'));
    asApp('mv', saved, boot);
    await page.js("document.querySelector('#header-actions .primary').click(); true");
    const old = page.pid;
    detach();
    await until(() => /^\d+$/.test(pid()) && pid() !== old, 'restart button starts another process');
    await recovery();
  } finally {
    try { asApp('mv', saved, boot); } catch {}
  }
  return 'missing copied boot file caused a handled core exit; restart button started a new process and restored the auto tunnel';
}

async function main() {
  fixture = await startAndroidFixture();
  try {
    assert.match(adb('shell', 'pm', 'clear', APP), /Success/);
    restorePolicy();
    await discoverHost();
    const scenarios = [
      ['1-am-kill', backgroundKill], ['2-force-stop', forceStop], ['3-sticky', sticky],
      ['4-recents', removeRecent], ['5-standby-buckets', standby], ['6-appops', restrictBackground],
      ['7-battery-exemption', batteryExemption], ['8-deep-idle', deepIdle], ['9-notification-revoked', revokeNotification],
      ['10-core-restart', coreFailure],
    ].filter(([id]) => !only || id === only);
    assert.ok(scenarios.length, 'Unknown emulator scenario');
    for (const [id, run] of scenarios) await scenario(id, run);
    assert.ok(results.every(({ result }) => result === 'pass'), 'One or more restrictions did not meet expectations');
  } finally {
    detach();
    restorePolicy();
    adb('shell', 'am', 'force-stop', APP);
    const end = {
      deep: adb('shell', 'dumpsys', 'deviceidle', 'get', 'deep').trim(),
      appOp: adb('shell', 'cmd', 'appops', 'get', APP, 'RUN_ANY_IN_BACKGROUND').trim(),
      bucket: adb('shell', 'am', 'get-standby-bucket', APP).trim(),
      exempt: adb('shell', 'dumpsys', 'deviceidle', 'whitelist').includes(',' + APP + ','),
      notification: adb('shell', 'dumpsys', 'package', APP).includes(NOTIFY + ': granted=true'),
    };
    writeFileSync(path.join(out, 'restored-policy.json'), JSON.stringify(end, null, 2) + '\n');
    const logs = [...pids].map((pid) => adb('logcat', '-d', '--pid', pid, '-s', 'SSHDeck:I', 'AndroidRuntime:E')).join('\n');
    writeFileSync(path.join(out, 'logcat.txt'), logs);
    fixture.close();
  }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
