'use strict';
// Run only on a fresh, headless sshdeck-api36 with the baseline APK and SoleilProbe installed.
const assert = require('node:assert/strict');
const { randomInt } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { APP, ACTIVITY, connectWebView, emulator, until } = require('./android-adb.cjs');
const { button, nativePaste, privateFile, readDiagnostics, watchBridge } = require('./android-pair-smoke.cjs');
const { assertNoSecrets } = require('./android-pair-fixture.cjs');
const { startLab } = require('./android-soleil-fixture.cjs');

const serial = process.argv[2];
const out = path.resolve(__dirname, '../android/smoke-out/soleil-1.0.2');
const apk = path.resolve(__dirname, '../android/build/outputs/ssh-deck-android-1.0.2-3-debug.apk');
const guest = '10.0.2.2';
const deviceId = 'abcde01234567890';
const q = JSON.stringify;
let phase = 'isolated emulator preflight';
async function run() {
  const { adb, name } = emulator(serial);
  assert.equal(name, 'sshdeck-api36');
  assert.equal(adb('shell', 'getprop', 'ro.kernel.qemu').trim(), '1');
  assert.equal(adb('shell', 'getprop', 'ro.build.version.sdk').trim(), '36');
  assert.equal(adb('shell', 'getconf', 'PAGESIZE').trim(), '4096');
  assert.equal(JSON.parse(privateFile(adb, 'config.json')).hosts?.length || 0, 0);
  assert.match(adb('shell', 'dumpsys', 'package', APP), /versionCode=2 /);
  assert.match(adb('shell', 'pm', 'path', 'dev.sshdeck.probe'), /base.apk/);
  fs.mkdirSync(out, { recursive: true });
  const lab = await startLab();
  const started = Number(adb('shell', 'date', '+%s').trim());
  const hard = adb('shell', 'settings get secure show_ime_with_hard_keyboard').trim();
  let web, socket, forward, timer;
  const js = (text) => web.js(text);
  const wait = (expr) => until(() => js(expr), phase, 15000);
  const see = (selector) => wait('!!document.querySelector(' + q(selector) + ')');
  const click = (selector) => until(() => js('(()=>{const e=document.querySelector(' + q(selector) +
    ');if (!e || e.disabled) return false;e.click();return true;})()'), phase, 12000);
  const press = (scope, text) => until(() => button(web, scope, text), phase, 12000);
  const nav = (key) => click('#bottom-nav button[data-page=' + key + ']');
  const text = (scope, part) => wait('document.querySelector(' + q(scope) + ')?.textContent.includes(' + q(part) + ')');
  const rpc = (method, params = {}) => js("import('./bridge.js').then(({call})=>call(" + q(method) + ',' + q(params) + '))');
  async function start() {
    adb('shell', 'am', 'start', '-n', ACTIVITY);
    web = await connectWebView(adb);
    await web.send('Runtime.enable');
    await see('#header-actions [aria-label=添加]');
    await watchBridge(web);
    assert.match(adb('logcat', '-d', '--pid', web.pid, '-s', 'SSHDeck:I'), /node=18\.20\.4 ssh2_native=false cpu_features=false/);
  }
  async function pair(data) {
    const server = await lab.pair(data);
    try {
      await nav('settings');
      await press('#settings-page', '粘贴配对链接导入');
      await nativePaste(adb, server.uri(guest));
      await see('dialog[open][data-dialog=pair-preview]');
      if (data.devices) {
        await text('dialog[open]', '远程桌面 2 台');
        assert.equal((await rpc('devices.list')).length, 0);
      }
      await press('dialog[open]', '确认导入');
      await text('#notice', '已导入主机');
      assert.equal(server.requests(), 1);
      await nav('hosts');
      await see('[data-host=lab]');
    } finally { await server.close(); }
  }
  async function shot(page, theme) {
    await sleep(330);
    const state = await js('JSON.stringify([document.body.innerText,globalThis.pairSmokeMessages])');
    assertNoSecrets(state, lab.secrets, 'WebView credential boundary');
    assert.ok(await js('document.body.scrollWidth<=innerWidth+1 && document.querySelector("#viewport").scrollWidth<=innerWidth+1'));
    await web.screenshot(path.join(out, theme + '-' + page + '.png'));
  }

  try {
    adb('shell', 'settings put secure show_ime_with_hard_keyboard 1');
    phase = 'baseline pairing';
    await start();
    const legacy = lab.config(guest);
    legacy.notebook = [{ id: 'old-note', kind: 'secret', title: '运维凭据' }];
    legacy.secrets['nb:old-note:secret'] = lab.credential();
    await pair(legacy);
    const oldData = ['config.json', 'secrets.json', 'notebook.json'].map((file) => privateFile(adb, file));
    assert.ok(oldData[1].includes('ka1:') && oldData[2].includes('ka1:'));
    assertNoSecrets(oldData.join(''), lab.secrets, 'baseline encryption');
    web.close();
    web = null;
    phase = 'install -r and same Keystore';
    assert.match(adb('install', '-r', '-g', apk), /Success/);
    assert.match(adb('shell', 'dumpsys', 'package', APP), /versionCode=3 /);
    await start();
    for (const [i, file] of ['secrets.json', 'notebook.json'].entries()) assert.ok(privateFile(adb, file) === oldData[i + 1]);
    assert.equal((await rpc('notebook.list')).some((n) => n.id === 'old-note'), true);
    const ready = /core_ready_ms=(\d+)/.exec(adb('logcat', '-d', '--pid', web.pid, '-s', 'SSHDeck:I'))[1];
    console.log('PASS baseline upgrade, original notebook and encrypted data preserved, core ready ms', ready);
    phase = 'Soleil device and SSH pairing';
    const bindPort = randomInt(30000, 49000);
    const fresh = lab.config(guest);
    fresh.hosts = ['预发布集群', '开发环境'].map((name, i) => ({ ...fresh.hosts[0], alias: 'lab' + i, name, id: 'other' + i,
      env: i ? 'dev' : 'staging', group: i ? '本地实验室' : '华东' }));
    fresh.tunnels = [
      { id: 'live', name: '数据同步', hostId: 'lab', type: 'local', bindPort, destHost: '127.0.0.1', destPort: lab.port, group: '研发网络' },
      { id: 'back', name: '预发布预览', hostId: 'other0', type: 'remote', bindHost: '*', bindPort: 12801,
        destHost: '127.0.0.1', destPort: 8080, group: '研发网络' },
    ];
    fresh.devices = [
      { id: deviceId, name: '设计工作站', group: '工作室', username: 'tester', host: '127.0.0.1', port: lab.port,
        route: { kind: 'ssh', hostId: 'lab' }, wolMac: '02:00:00:00:00:01', apps: [{ name: '编辑器', program: '||editor' }] },
      { id: 'fedcba9876543210', name: '测试桌面', host: '127.0.0.1', port: lab.port, group: '工作室' },
    ];
    fresh.secrets = { ['d:' + deviceId + ':password']: lab.credential() };
    await pair(fresh);
    assert.equal((await rpc('devices.list')).length, 2);
    assert.ok(await js("import('./bridge.js').then(({call})=>call('devices.readSecret',{id:" + q(deviceId) + "}).then(()=>false,()=>true))"));
    const files = ['config.json', 'secrets.json', 'notebook.json'].map((file) => privateFile(adb, file));
    assert.ok(JSON.parse(files[1])['d:' + deviceId + ':password'].startsWith('ka1:'));
    files.push(adb('shell', 'run-as', APP, 'cat', 'no_backup/deck/devices.json'));
    assertNoSecrets(files.join(''), lab.secrets, 'no credential on disk');
    phase = 'device one-shot ACTION_VIEW, no password and SSH echo';
    await click('#hosts-page [data-host-type=devices]');
    const card = '[data-device="' + deviceId + '"]';
    await press(card, '连接');
    await until(() => adb('logcat', '-d', '-T', started + '.000', '-s', 'SoleilProbe:I').includes('DONE PASS'), phase, 16000);
    await until(() => adb('shell', 'dumpsys', 'window', 'displays').split('\n')
      .some((line) => line.includes('mCurrentFocus') && line.includes(ACTIVITY.split('/')[0])), phase);
    await wait('document.hasFocus() && !document.hidden');
    await press(card, '关闭转发');
    await until(async () => (await rpc('deck.status')).forwards === 0, phase);
    console.log('PASS encrypted pairing, device Keystore, FileProvider single read and SSH loopback probe');
    phase = 'share chooser and cancelled file cleanup';
    await press('[data-device="fedcba9876543210"]', '分享 .rdp');
    const chooserFocused = () => /mCurrentFocus=[^\n]*ChooserActivity/.test(adb('shell', 'dumpsys', 'window', 'displays'));
    await until(chooserFocused, phase, 8000);
    // The resolver can be in its opening animation before it accepts the first back gesture.
    for (let n = 0; n < 3 && chooserFocused(); n++) {
      await sleep(750);
      if (chooserFocused()) adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    }
    await until(() => !adb('shell', 'run-as', APP, 'ls', 'cache/soleil-rdp').trim(), phase, 9000);
    await wait('document.hasFocus() && !document.hidden');
    phase = 'device editor create, update and delete';
    await click('#header-actions [aria-label=添加设备]');
    await js("document.querySelector('dialog [name=name]').value='临时设备';document.querySelector('dialog [name=host]').value='127.0.0.1'");
    await press('dialog[open]', '保存');
    await text('#devices-page', '临时设备');
    const added = (await rpc('devices.list')).find((device) => device.name === '临时设备');
    const addedCard = '[data-device="' + added.id + '"]';
    await click(addedCard + ' [aria-label=编辑设备]');
    await js("document.querySelector('dialog[open] [name=name]').value='已修改设备'");
    await press('dialog[open]', '保存');
    await text(addedCard, '已修改设备');
    await click(addedCard + ' [aria-label=删除设备]');
    await press('dialog[open]', '确认');
    await wait('document.querySelectorAll("[data-device]").length===2');
    phase = 'launch live data tunnel';
    await nav('tunnels');
    await click('[data-tunnel=back] [aria-label=更多]');
    await press('dialog[open]', '编辑');
    await see('[data-dialog=tunnel-edit] [name=bindHost]');
    assert.equal(await js("document.querySelector('dialog[open] [name=bindHost]').value"), '*');
    await text('dialog[open]', 'GatewayPorts');
    await press('dialog[open]', '取消');
    await click('[data-tunnel=live] [role=switch]');
    await see('[data-tunnel=live][data-running]');
    forward = adb('forward', 'tcp:0', 'tcp:' + bindPort).trim();
    socket = net.connect(Number(forward), '127.0.0.1');
    socket.on('error', () => {});
    socket.resume();
    let ticks = 0;
    timer = setInterval(() => {
      if (!socket.destroyed && !socket.writableNeedDrain) socket.write(Buffer.alloc(1024 * (1 + ticks++ % 12), 65));
    }, 125);
    await until(async () => (await rpc('traffic.live', { id: 'live' })).rate.down > 0, phase);
    phase = 'restored host authentication';
    await nav('hosts');
    await click('.host-card:has([data-host=lab]) .quick-term');
    await see('#terminal-head[data-status=open]');
    await wait("import('./terminal.js').then(({terminal:t})=>t.buffer.active.getLine(0)?.translateToString(true).includes('welcome to fake sshd'))");
    await js("import('./terminal.js').then(({terminal:t})=>t.blur())");
    if (await js("document.documentElement.hasAttribute('data-keyboard')")) adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    await wait("!document.documentElement.hasAttribute('data-keyboard')");
    console.log('PASS system sharing, cancelled URI cleanup, restored SSH login, bidirectional traffic');
    for (const theme of ['dark', 'light', 'lite']) {
      phase = theme + ' appearance';
      await nav('settings');
      const tone = theme === 'light' ? 'light' : 'dark';
      await click('[data-theme-choice=' + tone + ']');
      await press('#settings-page', '保存显示设置');
      await wait('document.documentElement.dataset.theme===' + q(tone));
      if (theme === 'lite') {
        await click('input[name=lite]');
        await until(async () => (await rpc('deck.config')).ui.lite === true, phase);
        assert.ok(await js("document.documentElement.hasAttribute('data-lite') && getComputedStyle(document.body).backgroundImage==='none'"));
      }
      await nav('hosts');
      await nav('settings');
      await shot('appearance', theme);
      phase = theme + ' hosts and devices';
      await nav('hosts');
      await shot('hosts', theme);
      await click('#hosts-page [data-host-type=devices]');
      await see(card);
      await shot('devices', theme);
      phase = theme + ' tunnel card and live drawer';
      await nav('tunnels');
      await wait("/[1-9][0-9.]* [KM]iB\\/s/.test(document.querySelector('[data-tunnel=live] .live-counters strong')?.textContent)");
      await shot('tunnels', theme);
      await click('[data-tunnel=live] .live-button');
      await see('.live-connection');
      assert.ok(await js("[...document.querySelectorAll('.live-graph')].every(n=>n.textContent.includes('峰值')&&n.querySelector('polyline').getAttribute('points'))"));
      await js("window.firstConnection = document.querySelector('.live-connection'); true");
      await sleep(1150);
      assert.ok(await js("window.firstConnection===document.querySelector('.live-connection')"));
      await shot('traffic', theme);
      if (theme === 'dark') {
        await web.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        assert.equal(await js("getComputedStyle(document.querySelector('dialog[open]')).animationName"), 'none');
        await web.send('Emulation.setEmulatedMedia', { features: [] });
      }
      await press('dialog[open]', '关闭');
      phase = theme + ' files and disks';
      await nav('hosts');
      await click('[data-host=lab]');
      await click('[data-section=files]');
      await see('[data-file="README.md"]');
      await shot('files', theme);
      await click('#file-disks');
      await see('[data-disk-action=eject]');
      await shot('disks', theme);
      await click('[data-disk-action=mount]');
      await see('[data-disk-action=unmount]');
      await click('[data-disk-action=unmount]');
      await press('[data-dialog=disk-confirm]', '卸载');
      await see('[data-disk-action=mount]');
      await click('[data-disk-action=eject]');
      await press('[data-dialog=disk-confirm]', '取消');
      await click('.disk-open');
      await wait("document.querySelector('[name=path]').value==='/'");
      phase = theme + ' terminal IME';
      await nav('terminal');
      await see('#terminal-head[data-status=open]');
      if (!await js("document.documentElement.hasAttribute('data-keyboard')")) adb('shell', 'input', 'tap', '440', '600');
      await wait("document.documentElement.hasAttribute('data-keyboard')");
      await sleep(400);
      assert.ok(await js("Math.abs(document.getElementById('terminal-keys').getBoundingClientRect().bottom-innerHeight)<2"));
      await shot('terminal-ime', theme);
      // Capture the emulator's own display, including the IME. The app keeps FLAG_SECURE.
      const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'soleil-ime-'));
      assert.match(adb('emu', 'screenrecord', 'screenshot', directory), /OK/);
      const [name] = fs.readdirSync(directory).filter((f) => f.endsWith('.png'));
      const image = fs.readFileSync(path.join(directory, name));
      assert.ok(image.length > 50_000);
      fs.writeFileSync(path.join(out, theme + '-keyboard.png'), image);
      adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
      await wait("!document.documentElement.hasAttribute('data-keyboard')");
      await shot('terminal', theme);
      console.log('PASS appearance, devices, live reconciliation, disk actions and IME', theme);
    }
    phase = 'stop and clear rate';
    const pss = /TOTAL PSS:\s+(\d+)/.exec(adb('shell', 'dumpsys', 'meminfo', web.pid));
    console.log('Active PSS KiB', Number(pss[1]));
    await rpc('tunnel.stop', { id: 'live' });
    const stopped = await rpc('traffic.live', { id: 'live' });
    assert.ok(stopped.rate.up === 0 && stopped.rate.down === 0 && stopped.traffic.up > 0 && stopped.traffic.down > 0);
    await rpc('deck.disconnect');
    phase = 'ssh_config preview and commit';
    await nav('settings');
    await press('#settings-page', '导入片段');
    await js("document.querySelector('[data-dialog=ssh-import] textarea').value='Host local-demo\\n  HostName 127.0.0.1\\n  User tester'");
    await press('[data-dialog=ssh-import]', '预览');
    await text('[data-dialog=ssh-preview]', 'local-demo');
    await press('[data-dialog=ssh-preview]', '导入');
    await text('#notice', '已导入 1 台主机');
    await press('#settings-page', '导出片段');
    await text('[data-dialog=ssh-export]', 'local-demo');
    await press('[data-dialog=ssh-export]', '取消');
    assert.deepEqual(web.exceptions, []);
    web.close();
    web = null;
    phase = 'cold restart and Logcat';
    adb('shell', 'am', 'force-stop', APP);
    await start();
    await wait("document.documentElement.hasAttribute('data-lite')");
    assert.equal((await rpc('devices.list')).length, 2);
    const idle = /TOTAL PSS:\s+(\d+)/.exec(adb('shell', 'dumpsys', 'meminfo', web.pid));
    console.log('Cold restart PSS KiB', Number(idle[1]));
    // The fresh AVD's first boot can produce >12 MiB across the log buffers.
    // Keep every buffer, handle the output only in memory and report categories only.
    const diagnostics = readDiagnostics((...args) => execFileSync('adb', ['-s', serial, ...args], {
      encoding: 'utf8', timeout: 45_000, maxBuffer: 64 * 1024 ** 2, stdio: ['ignore', 'pipe', 'pipe'],
    }), started, lab.secrets, web.pid);
    if (diagnostics.length) console.error('Logcat checks:', diagnostics.join(', '));
    assert.deepEqual(diagnostics, []);
    console.log('PASS stopped zero, SSH config, cold restart persistence, no fixture secrets, Fatal or ANR');
  } finally {
    clearInterval(timer);
    socket?.destroy();
    if (forward) adb('forward', '--remove', 'tcp:' + forward);
    web?.close();
    lab.close();
    if (hard === '0' || hard === '1') adb('shell', 'settings put secure show_ime_with_hard_keyboard ' + hard);
  }
}

run().catch((e) => {
  const line = /android-soleil-smoke\.cjs:(\d+)/.exec(e.stack)?.[1];
  console.error('FAIL', phase, e.name, 'line', line);
  process.exitCode = 1;
});
