'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { companionFixture } = require('./android-companion-fixture.cjs');
const { encryptSecrets } = require('../src/main/portable');
const { APP, ACTIVITY, until, emulator, connectWebView } = require('./android-adb.cjs');

const [serial, output] = process.argv.slice(2);
if (!serial || !output) {
  console.error('Usage: node test/android-stage-b.cjs emulator-5554 /absolute/output');
  process.exit(2);
}
const { adb, name } = emulator(serial);
assert.equal(name, 'sshdeck-api36', 'Use the dedicated 4 KB Stage B emulator');
const dir = path.resolve(output);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const record = (step) => console.log('PASS ' + step);
const quote = JSON.stringify;
const base = 'https://appassets.androidplatform.net/assets/web/';
const guestFiles = [];
const adbForwarded = new Set();
const pids = new Set();
const dialogSelector = 'dialog[open]';
let w;
let step = 'launch';

const dom = (selector) => 'document.querySelector(' + quote(selector) + ')';
const has = (selector, text) => w.js(dom(selector) + '?.textContent.includes(' + quote(text) + ') || false');
const check = (label, selector, text) => until(() => has(selector, text), label);
const rpc = (method, params = {}) => w.js("import('./bridge.js').then(m=>m.call(" + quote(method) + ',' + quote(params) + '))');
const terminal = (expression) => w.js("import('./terminal.js').then(({terminal:t})=>{" + expression + '})');
const selected = () => rpc('deck.status');
const click = (selector) => w.js(dom(selector) + '.click(); true');
const tab = (page) => click('#bottom-nav button[data-page="' + page + '"]');
const section = (value) => click('#host-tabs button[data-section="' + value + '"]');
const row = (attr, value) => '[' + attr + '="' + value + '"]';

async function press(scope, text, exact = true) {
  await until(() => w.js('(() => {const b=[...(' + dom(scope) + '?.querySelectorAll("button") || [])].find(b=>!b.disabled && ' +
    (exact ? 'b.textContent.trim()===' : 'b.textContent.includes(') + quote(text) + (exact ? '' : ')') +
    '); if(!b) return false; b.click(); return true;})()'), 'button ' + text);
}
async function fields(values, selector = dialogSelector) {
  await w.js('(() => {const f=' + dom(selector) + '; for(const [k,v] of Object.entries(' + quote(values) +
    ')){const i=f.querySelector("[name="+k+"]"); if(i.type==="checkbox") i.checked=v; else i.value=String(v);' +
    'i.dispatchEvent(new Event("change",{bubbles:true}));} return true;})()');
}

function guestNodes() {
  const target = '/data/local/tmp/ssh-deck-stage-b.xml';
  try {
    if (!adb('shell', 'uiautomator', 'dump', target).includes('dumped to')) return [];
    return adb('shell', 'cat', target).match(/<node [^>]*>/g) || [];
  } catch { return []; }
}

function tapNative(pred) {
  const node = guestNodes().find(pred);
  const bounds = node && /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
  if (!bounds) return false;
  const [left, top, right, bottom] = bounds.slice(1).map(Number);
  adb('shell', 'input', 'tap', (left + right >> 1).toString(), (top + bottom >> 1).toString());
  return true;
}
const nativeText = (str) => (node) => node.includes('text="' + str + '"');
const nativeById = (id) => (node) => node.includes(':id/' + id + '"');

function launch() { adb('shell', 'am', 'start', '-W', '-n', ACTIVITY); }
function stopApp() { adb('shell', 'am', 'force-stop', APP); }
function appPid() { return adb('shell', 'pidof ' + APP + ' || true').trim(); }
async function openWeb({ failed = false } = {}) {
  const web = await connectWebView(adb);
  pids.add(web.pid);
  await web.send('Runtime.enable');
  await web.send('Page.enable');
  if (!failed) {
    await until(() => web.js(dom('#header-actions .primary') + '?.textContent === "添加"'), 'Android companion ready');
    assert.match(adb('logcat', '-d', '--pid', web.pid, '-s', 'SSHDeck:I'), /node=18\.20\.4 ssh2_native=false cpu_features=false/);
  }
  return web;
}
function closeWeb() {
  if (!w) return;
  assert.equal(w.exceptions.length, 0, 'WebView must handle all errors');
  w.close();
  w = null;
}
async function shot(file) {
  step = 'capture ' + file;
  const target = path.join(dir, file + '.png');
  try { await w.screenshot(target); }
  catch (error) {
    if (!error.message.includes('Page.captureScreenshot')) throw error;
    adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP');
    await w.screenshot(target);
  }
}
function installInput(name, value) {
  const local = path.join(dir, name);
  const guest = '/sdcard/Download/' + name;
  fs.writeFileSync(local, value, { mode: 0o600 });
  try { adb('push', local, guest); }
  finally { fs.truncateSync(local, 0); }
  guestFiles.push(guest);
  return name;
}

async function chooseDocument(filename) {
  let navigated = false;
  await until(() => {
    if (tapNative(nativeText(filename))) return true;
    if (!navigated && tapNative((node) => node.includes('content-desc="Show roots"') || node.includes('content-desc="Open navigation drawer"'))) {
      navigated = true;
      tapNative(nativeText('Downloads'));
    }
    return false;
  }, 'System file picker and selected document', 25_000);
}

async function addHost(fixture, name, key, jumpHostId) {
  step = 'add fixture host';
  await press('#header-actions', '添加');
  await fields({ name, group: '模拟器夹具', host: key ? '127.0.0.1' : '10.0.2.2', port: fixture.sshd.port, username: 'tester',
    auth: key ? 'key' : 'password', tmux: key, tmuxName: key ? 'deckfixture' : '', jumpHostId: jumpHostId || '',
    ...(key ? { passphrase: fixture.passphrase } : { password: fixture.password }) });
  if (key) {
    const filename = installInput('deck-key-' + Date.now() + '.key', fixture.privateKey);
    await press(dialogSelector, '从文件导入私钥');
    await chooseDocument(filename);
    await check('native private key import', dialogSelector, filename);
  }
  await press(dialogSelector, '保存');
  await check('saved host ' + name, '#host-list', name);
  const config = await rpc('deck.config');
  return config.hosts.find((h) => h.name === name);
}

async function hostAndTerminal(fixture) {
  const password = await addHost(fixture, '密码主机', false);
  const key = await addHost(fixture, '跳板目标', true, password.id);
  assert.equal(key.jumpHostId, password.id);
  assert.equal(key.hasPrivateKey, true);
  step = 'import fixture configuration';
  const foreign = 'portable-stage-b';
  const phrase = randomBytes(16).toString('hex');
  const exported = installInput('deck-config-' + Date.now() + '.json', JSON.stringify({
    app: 'ssh-deck', format: 2,
    hosts: [{ id: foreign, name: '桌面导入', host: '10.0.2.2', port: fixture.sshd.port, username: 'tester', group: '桌面',
      startup: 'untrusted config command' }],
    tunnels: [
      { id: 'imported-socks', name: '桌面 SOCKS5', type: 'dynamic', hostId: foreign, bindPort: 42580, proxyMode: 'socks5', autoStart: true },
      { id: 'imported-privileged', type: 'dynamic', hostId: foreign, bindPort: 443 },
    ],
    secrets: encryptSecrets({ ['h:' + foreign + ':password']: fixture.password }, phrase),
  }));
  await press('#header-actions', '导入');
  await chooseDocument(exported);
  await check('portable import preview', dialogSelector, '主机 1 台');
  await check('unsupported tunnel counted in preview', dialogSelector, '跳过 1 项');
  await fields({ passphrase: phrase });
  await press(dialogSelector, '导入');
  await check('portable host available', '#host-list', '桌面导入');
  const imported = await rpc('deck.config');
  assert.ok(!imported.hosts.find((h) => h.id === foreign).startup);
  assert.equal(imported.tunnels.find((t) => t.id === 'imported-socks').proxyMode, 'socks5');
  assert.equal(imported.tunnels.find((t) => t.id === 'imported-socks').autoStart, false);
  assert.equal(imported.tunnels.some((t) => t.id === 'imported-privileged'), false);
  assert.equal(await w.js("import('./bridge.js').then(m=>m.call('tunnel.save'," +
    quote({ hostId: foreign, bindPort: 42581, type: 'dynamic', proxyPass: randomBytes(8).toString('hex') }) +
    ").then(()=>false,()=>true))"), true);
  await fields({ search: '桌面导入' }, '#hosts-page');
  await w.js(dom('[name=search]') + '.dispatchEvent(new Event("input")); true');
  assert.equal(await w.js("document.querySelectorAll('[data-host]').length"), 1);
  await fields({ search: '' }, '#hosts-page');
  await w.js(dom('[name=search]') + '.dispatchEvent(new Event("input")); true');
  await shot('01-hosts-light');
  step = 'host and terminal operations';
  record('host groups, search, encrypted desktop SAF import and private key SAF import');

  await click(row('data-host', key.id));
  for (const address of ['10.0.2.2', '127.0.0.1']) {
    await check('SSH fingerprint for ' + address, '[data-dialog="ssh-prompt"]', address);
    await press('[data-dialog="ssh-prompt"]', '信任');
  }
  await check('GPU monitor', '#monitor-metrics', 'Test GPU');
  await check('VRAM monitor', '#monitor-metrics', '显存');
  await check('disk monitor', '#monitor-metrics', '磁盘 /');
  await check('load monitor', '#monitor-metrics', '0.24 / 0.42 / 0.66');
  await press('#detail-content', '刷新');
  await check('monitor sample after refresh', '#monitor-status', '采样中');
  await w.js("(() => {const node=document.querySelector('#monitor-metrics'); for(const [type,y] of [['touchstart',80],['touchend',190]]){const t=new Touch({identifier:11,target:node,clientY:y}); node.dispatchEvent(new TouchEvent(type,{bubbles:true,touches:type==='touchstart'?[t]:[],changedTouches:[t]}));} return true;})()");
  await check('monitor sample after swipe refresh', '#monitor-status', '采样中');
  await check('CPU delta available', '#monitor-metrics', '43%');
  assert.equal(await w.js("document.querySelector('#detail-content').getBoundingClientRect().top >= document.querySelector('.app-header').getBoundingClientRect().bottom"), true);
  await shot('02-overview-light');
  await press('#detail-content', '编辑主机');
  await fields({ notes: '模拟器测试备注' });
  await press(dialogSelector, '保存');
  await until(async () => (await rpc('deck.config')).hosts.find((host) => host.id === key.id)?.notes === '模拟器测试备注', 'edit preserves jump and encrypted key');
  await stopDialog();
  await press('#detail-content', '连接诊断');
  await check('0.5 diagnostics', '#diagnosis-result', '连接诊断通过');
  await check('SFTP diagnostics', '#diagnosis-result', 'SFTP 可用');
  await stopDialog();
  record('jump host, connection diagnostics, five monitor metrics and refresh');

  await press('#header-actions', '终端');
  await until(() => tapNative(nativeById('permission_allow_button')), 'notification permission prompt');
  await check('terminal in tmux', '#terminal-state', 'tmux deckfixture');
  assert.ok(fixture.calls.tmux > 0);
  await terminal("t.input('probe-stageb\\r',true); return true;");
  await until(() => terminal("const b=t.buffer.active; for(let i=0;i<b.length;i++)if(b.getLine(i).translateToString(true).includes('[probe-stageb]'))return true; return false;"), 'terminal output');
  await w.js("(() => { const node=document.querySelector('#terminal'); const fire=(type,gap)=>{const list=[0,1].map(i=>new Touch({identifier:i,target:node,clientX:40+i*gap,clientY:90}));node.dispatchEvent(new TouchEvent(type,{bubbles:true,cancelable:true,touches:type==='touchend'?[]:list,changedTouches:list}));};fire('touchstart',40);fire('touchmove',54);fire('touchend',54);return true;})()");
  await until(async () => (await rpc('settings.get')).font > 14, 'pinch persists larger font');
  await terminal('t.selectLines(0,0); return true;');
  await w.js("(() => {const target=document.querySelector('#terminal'); const point=new Touch({identifier:12,target,clientX:28,clientY:47});target.dispatchEvent(new TouchEvent('touchstart',{bubbles:true,touches:[point]})); return true;})()");
  await check('long press opens terminal clipboard', dialogSelector, '终端剪贴板');
  await press(dialogSelector, '复制');
  await press('#terminal-head', '剪贴板');
  await press(dialogSelector, '粘贴');
  await stopDialog();
  await w.js('window.sshDeckBack()');
  assert.equal((await selected()).sessions, 1);
  await tab('hosts');
  await click(row('data-host', password.id));
  await press('#header-actions', '终端');
  await until(async () => (await selected()).terms.filter((term) => term.status === 'open').length === 2 &&
    await w.js("!document.querySelector('#terminal-page').hidden"), 'two simultaneous open terminals');
  await check('both tabs', '#sessions', '跳板目标');
  await press('#sessions', '跳板目标');
  await check('selected tmux terminal', '#terminal-state', 'tmux');
  fixture.sshd.refuse(true);
  fixture.sshd.dropAll();
  await check('disconnect notice and retry', '#terminal-state', '重连');
  fixture.sshd.refuse(false);
  await until(async () => (await selected()).terms.every((t) => t.status === 'open'), 'automatic terminal reconnect');
  await shot('03-terminal-light');
  await landscapeTerminal();
  await tab('hosts');
  record('two terminals, Android back preserves sessions, tmux, input, pinch, long press, clipboard, automatic reconnect');
  return key;
}

async function stopDialog() {
  if (await w.js('!!' + dom(dialogSelector))) await w.js('window.sshDeckBack()');
}

async function landscapeTerminal() {
  const autoRotate = adb('shell', 'settings', 'get', 'system', 'accelerometer_rotation').trim();
  const saved = adb('shell', 'settings', 'get', 'system', 'user_rotation').trim();
  try {
    adb('shell', 'cmd', 'window', 'user-rotation', 'lock', '1');
    await until(() => w.js("innerWidth > innerHeight && document.querySelector('#terminal').getBoundingClientRect().height > 60"),
      'landscape terminal and usable viewport');
    await shot('03b-terminal-landscape-light');
  } finally {
    if (autoRotate === '0' && /^[0-3]$/.test(saved)) adb('shell', 'cmd', 'window', 'user-rotation', 'lock', saved);
    else adb('shell', 'cmd', 'window', 'user-rotation', 'free');
  }
  await until(() => w.js('innerWidth < innerHeight'), 'portrait rotation restored');
}

async function filesAndAdmin(fixture, host) {
  step = 'file and admin operations';
  await click(row('data-host', host.id));
  await section('files');
  const listing = '#file-list';
  await check('SFTP listing', listing, fixture.textName);
  await press(row('data-file', fixture.textName), fixture.textName, false);
  await check('text preview', '#file-preview', 'stage B transfer fixture');
  await press(dialogSelector, '下载');
  await check('download finished', '#notice', '文件已保存');
  const download = '/sdcard/Download/' + fixture.textName;
  guestFiles.push(download);
  assert.match(adb('shell', 'cat', download), /stage B transfer fixture/);
  await stopDialog();
  await press(row('data-file', 'fixture-image.png'), 'fixture-image.png', false);
  await until(() => w.js(dom('#file-preview img') + '?.naturalWidth === 1'), 'image preview');
  await stopDialog();
  const upload = installInput('deck-upload-' + Date.now() + '.txt', 'SAF upload stage B\n');
  await press('#detail-content', '上传文件');
  await chooseDocument(upload);
  await check('uploaded file shown', listing, upload);
  assert.equal(fs.readFileSync(path.join(fixture.home, upload), 'utf8'), 'SAF upload stage B\n');
  await press(row('data-file', upload), '操作');
  await press(dialogSelector, '重命名');
  await fields({ name: 'renamed-stage-b.txt' });
  await press(dialogSelector, '重命名');
  await check('confirmed rename', listing, 'renamed-stage-b.txt');
  await press(row('data-file', 'renamed-stage-b.txt'), '操作');
  await press(dialogSelector, '删除');
  assert.equal(fs.existsSync(path.join(fixture.home, 'renamed-stage-b.txt')), true);
  await press(dialogSelector, '确认');
  await until(() => !fs.existsSync(path.join(fixture.home, 'renamed-stage-b.txt')), 'confirmed delete');
  record('SFTP browsing, image and text previews, MediaStore download, SAF upload, confirmed rename and delete');

  await section('jobs');
  await check('task list', '#jobs-list', 'deck-fixture-job');
  await press('#jobs-list', '日志');
  await check('task log', '#live-log', 'fixture task log');
  fixture.jobLog('appended while following');
  await check('task live follow', '#live-log', 'appended while following');
  await stopDialog();
  await press('#jobs-list', '停止');
  assert.equal(fixture.calls.taskRunning, true);
  await press(dialogSelector, '确认');
  await until(() => !fixture.calls.taskRunning, 'confirmed task stop');
  await stopDialog();

  await section('containers');
  await check('container list', '#containers-list', 'fixture:1');
  await press('#containers-list', '日志');
  await check('container log', '#live-log', 'fixture container log 2');
  await stopDialog();
  await until(() => fixture.calls.logStreams === 0, 'container log stream closed');
  for (const [action, running] of [['停止', false], ['启动', true], ['重启', true]]) {
    await press('#containers-list', action);
    await press(dialogSelector, '确认');
    await until(() => fixture.calls.containerRunning === running, 'container ' + action);
    await until(() => w.js('!'+dom(dialogSelector)), 'container confirmation dismissed');
  }

  await section('services');
  await fields({ scope: 'user' }, '#detail-content');
  await check('user service list', '#services-list', 'deck-fixture.service');
  await press('#services-list', '日志');
  await check('journal live follow', '#live-log', 'fixture service log 2');
  await stopDialog();
  await until(() => fixture.calls.logStreams === 0, 'journal stream closed');
  for (const [action, running] of [['停止', false], ['启动', true], ['重启', true]]) {
    await press('#services-list', action);
    await press(dialogSelector, '确认');
    await until(() => fixture.calls.serviceRunning === running, 'service ' + action);
    await until(() => w.js('!'+dom(dialogSelector)), 'service confirmation dismissed');
  }
  await fields({ scope: 'system' }, '#detail-content');
  await check('system service list', '#services-list', 'deck-fixture.service');
  await press('#services-list', 'root 日志');
  await press(dialogSelector, '确认');
  await check('system journal with confirmed sudo', '#live-log', 'fixture service log 2');
  await stopDialog();
  await until(() => fixture.calls.logStreams === 0, 'privileged journal stream closed');
  await shot('04-services-light');
  record('task, Docker and systemd lists, live logs and confirmed lifecycle actions');
}

async function setAppearance(theme) {
  await tab('settings');
  await check('keep connected statuses', '#settings-page', '后台限制');
  await check('ColorOS guidance', '#settings-page', '自启动 / 耗电 / 后台');
  await fields({ theme }, '#settings-page');
  await press('#settings-page', '保存显示设置');
  await until(() => w.js('document.documentElement.dataset.theme===' + quote(theme)), 'selected theme');
}

async function addTunnel(hostId, name, port, target, autoStart) {
  await press('#header-actions', '添加');
  await fields({ name, hostId, bindPort: port, destHost: '127.0.0.1', destPort: target, autoStart });
  await press(dialogSelector, '保存');
  await check('tunnel listed', '#tunnel-list', name);
  return (await rpc('deck.config')).tunnels.find((t) => t.name === name);
}

async function traffic(port) {
  const forwarded = adb('forward', 'tcp:0', 'tcp:' + port).trim();
  adbForwarded.add(forwarded);
  try {
    const out = await fetch('http://127.0.0.1:' + forwarded + '/probe', { signal: AbortSignal.timeout(1200) });
    return out.ok && (await out.text()).includes('sshdeck-stage-a');
  } catch { return false; }
  finally { adb('forward', '--remove', 'tcp:' + forwarded); adbForwarded.delete(forwarded); }
}

function foregroundService() {
  return /isForeground=true/.test(adb('shell', 'dumpsys', 'activity', 'services', APP));
}
function androidNotification() { return adb('shell', 'dumpsys', 'notification', '--noredact').split(/\n\s*NotificationRecord/).find((chunk) =>
  chunk.includes('pkg=' + APP) && chunk.includes('id=401')) || ''; }

async function tunnelsAndRecovery(fixture, host) {
  step = 'tunnel operations';
  await setAppearance('dark');
  await shot('05-settings-dark');
  await tab('hosts');
  await shot('06-hosts-dark');
  await tab('tunnels');
  const port = 42000 + (process.pid % 1800) * 2;
  const automatic = await addTunnel(host.id, '自动本地转发', port, fixture.httpPort, true);
  const manual = await addTunnel(host.id, '手动本地转发', port + 1, fixture.httpPort, false);
  for (const def of [automatic, manual]) await press(row('data-tunnel', def.id), '启动');
  await until(() => traffic(port), 'automatic profile forwards bytes');
  await until(() => traffic(port + 1), 'manual profile forwards bytes');
  await until(() => w.js("Array.from(document.querySelectorAll('.tunnel-traffic')).some(x=>x.textContent!=='上行 0 B · 下行 0 B')"), 'live traffic visible');
  step = 'running tunnel notification';
  fs.writeFileSync(path.join(dir, 'running-service.txt'), adb('shell', 'dumpsys', 'activity', 'services', APP));
  fs.writeFileSync(path.join(dir, 'running-notification.txt'), androidNotification());
  await until(() => foregroundService() && androidNotification().includes('隧道 2'), 'foreground counts');
  await shot('07-tunnels-dark');

  const original = w.pid;
  closeWeb();
  adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  adb('shell', 'run-as', APP, 'kill', '-9', original);
  const relaunchedByService = await until(() => {
    const pid = appPid();
    return /^\d+$/.test(pid) && pid !== original && foregroundService() && pid;
  }, 'START_STICKY starts a new process without Activity', 30_000);
  pids.add(relaunchedByService);
  await until(() => traffic(port), 'auto tunnel restored by sticky foreground service', 30_000);
  assert.equal(await traffic(port + 1), false);
  await until(() => androidNotification().includes('终端 0 · 隧道 1'), 'sticky notification counts');
  launch();
  w = await openWeb();
  await tab('terminal');
  await check('closed terminal preserved', '#terminal-state', '上次会话已断开');
  await press('#terminal-head', '重连');
  await check('one tap reconnect', '#terminal-state', '已连接');
  await shot('08-terminal-dark');
  await androidBack();
  closeWeb();
  stopApp();
  await until(() => !appPid(), 'force stop really removes process');
  launch();
  w = await openWeb();
  await until(() => traffic(port), 'auto tunnel restored by Activity reopen');
  assert.equal(await traffic(port + 1), false);
  await until(() => androidNotification().includes('终端 0 · 隧道 1'), 'Activity notification counts');
  record('tunnel transfer, traffic/notification counts, sticky process restore, force-stop reopen, manual tunnel stays off and one-tap terminal recovery');
  return port;
}

async function androidBack() { adb('shell', 'input', 'keyevent', 'KEYCODE_BACK'); }

async function appLockAndBoundary(fixture, port) {
  step = 'native lock and security boundaries';
  await tab('settings');
  await press('#settings-page', '设置应用锁');
  const password = randomBytes(10).toString('hex');
  await fields({ enabled: true, password, timeout: 1 });
  await press(dialogSelector, '保存');
  await check('app lock enabled', '#settings-page', '后台 1 秒后锁定');
  closeWeb();
  adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
  await until(() => !adb('shell', 'dumpsys', 'window').split('\n').some((line) => line.includes('mCurrentFocus=') && line.includes(APP)),
    'Activity is in the background');
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.ok(await traffic(port), 'Automatic forwarding remains live while locked');
  launch();
  await until(() => guestNodes().some(nativeText('应用已锁定')), 'native lock gate');
  await androidBack();
  launch();
  await until(() => guestNodes().some(nativeText('应用已锁定')), 'Android back cannot bypass the native gate');
  assert.ok(!androidNotification().includes('密码主机') && !androidNotification().includes('跳板目标'), 'Generic notification text');
  await until(() => tapNative((node) => node.includes('class="android.widget.EditText"')), 'native lock password');
  // Keep the generated test password out of argv, shell history and command output.
  execFileSync('adb', ['-s', serial, 'shell', 'sh'], { input: 'input text ' + password + '\n', timeout: 10000, stdio: ['pipe', 'ignore', 'ignore'] });
  await until(() => tapNative(nativeText('解锁')), 'native unlock button');
  w = await openWeb();
  const disk = adb('shell', 'run-as', APP, 'cat', 'no_backup/deck/config.json',
    'no_backup/deck/secrets.json', 'shared_prefs/deck-access.xml', 'no_backup/deck/terminal-sessions.json');
  for (const secret of [password, fixture.password, fixture.passphrase, ...fixture.privateKey.trim().split('\n')]) {
    assert.ok(!disk.includes(secret), 'Credential material is absent from plaintext app files');
  }
  assert.match(disk, /ka1:/);
  assert.match(adb('shell', 'run-as', APP, 'ls', '-l', 'no_backup/deck/core.sock'), /^srw-------/);
  assert.match(adb('shell', 'ls /data/user/0/dev.sshdeck.android/no_backup/deck/core.sock 2>&1 || true'), /Permission denied/);
  assert.equal(await w.js("('fetch' in window) && Promise.all(['https://example.invalid/','file:///etc/passwd'," +
    quote(base + 'not-allowlisted.js') + "].map(u=>fetch(u).then(r=>!r.ok,()=>true))).then(values=>values.every(Boolean))"), true);
  assert.equal(await w.js("import('./bridge.js').then(m=>m.call('transfer.download',{}).then(()=>false,()=>true))"), true);
  const pkg = adb('shell', 'dumpsys', 'package', APP);
  assert.doesNotMatch(pkg, /READ_EXTERNAL_STORAGE|WRITE_EXTERNAL_STORAGE|MANAGE_EXTERNAL_STORAGE/);
  await tab('settings');
  await press('#settings-page', '设置应用锁');
  await fields({ enabled: false, current: password });
  await press(dialogSelector, '保存');
  await check('app lock disabled after test', '#settings-page', '未启用');
  adb('shell', 'cmd', 'statusbar', 'expand-notifications');
  await until(() => tapNative(nativeText('全部断开')), 'notification disconnect action');
  adb('shell', 'cmd', 'statusbar', 'collapse');
  await until(() => !foregroundService() && !androidNotification(), 'idle foreground service removed');
  assert.equal(await traffic(port), false);
  record('native password lock and generic notification, encrypted files, private socket, RPC and WebView isolation, notification disconnect');
}

async function main() {
  const fixture = await companionFixture();
  try {
    assert.match(adb('shell', 'pm', 'clear', APP), /Success/);
    adb('shell', 'input', 'keyevent', 'KEYCODE_WAKEUP');
    adb('shell', 'wm', 'dismiss-keyguard');
    launch();
    w = await openWeb();
    const host = await hostAndTerminal(fixture);
    await filesAndAdmin(fixture, host);
    const port = await tunnelsAndRecovery(fixture, host);
    await appLockAndBoundary(fixture, port);
    closeWeb();
    const log = [...pids].map((pid) => adb('logcat', '-d', '--pid', pid, '-s', 'SSHDeck:I', 'AndroidRuntime:E')).join('\n');
    assert.doesNotMatch(log, /FATAL EXCEPTION|Fatal signal/);
    assert.ok(!log.includes(fixture.password) && !log.includes(fixture.passphrase), 'Logcat contains no credentials');
    fs.writeFileSync(path.join(dir, 'logcat.txt'), log);
    record('no fatal Android or WebView errors during the emulator run');
  } finally {
    if (w) {
      try {
        const monitorState = await w.js(dom('#monitor-status') + '?.textContent');
        if (monitorState && !monitorState.includes('采样中')) console.log('Monitor status:', monitorState);
      } catch {}
    }
    w?.close();
    for (const forwarded of adbForwarded) adb('forward', '--remove', 'tcp:' + forwarded);
    adb('shell', 'mkdir', '-p', '/sdcard/Download/_rubbish/2026-11-20');
    for (const file of guestFiles) {
      adb('shell', 'truncate', '-s', '0', file);
      adb('shell', 'mv', file, '/sdcard/Download/_rubbish/2026-11-20/');
    }
    stopApp();
    fixture.close();
  }
}
main().catch((error) => { console.error(step + ': ' + error.message); process.exitCode = 1; });
