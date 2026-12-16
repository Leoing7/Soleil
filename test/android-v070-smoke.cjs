'use strict';
// Uses a freshly provisioned, headless sshdeck-api36 and Mac loopback fixtures only.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes, randomInt } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { APP, ACTIVITY, connectWebView, emulator, until } = require('./android-adb.cjs');
const { button, nativePaste, privateFile, readDiagnostics, watchBridge } = require('./android-pair-smoke.cjs');
const { assertNoSecrets, encryptPair, oneShotPair } = require('./android-pair-fixture.cjs');
const { startFakeSshd } = require('./fake-sshd');

const serial = process.argv[2];
const output = process.argv[3];
const guest = '10.0.2.2';
const q = JSON.stringify;
const dialog = 'dialog[open]';
const group = '[data-tunnel-group="值班"]';
const production = '[data-host=prod]';
const pwdRow = '[data-entry=book-secret]';
const noteRow = '[data-entry=book-note]';
const cmdRow = '[data-entry=book-command]';
const dangerRow = '[data-entry=book-danger]';
const personal = () => randomBytes(20).toString('hex');

function focusedWindow(adb) {
  return /^\s*mCurrentFocus=Window\{([a-f0-9]+) /m.exec(adb('shell', 'dumpsys', 'activity', 'activities'))?.[1];
}

function terminalCall(body) {
  return "import('./terminal.js').then(({terminal:t})=>{" + body + '})';
}

function measurePss(adb, pid) {
  const report = adb('shell', 'dumpsys', 'meminfo', pid);
  const main = /\bTOTAL PSS:\s*(\d+)/.exec(report);
  if (!main) throw new Error('emulator did not report total PSS');
  return Number(main[1]);
}

function fakeShell(secret) {
  const received = [];
  let accepted = 0;
  function open(channel) {
    let line = '';
    let prompt = false;
    channel.write('welcome to fake sshd\r\n$ ');
    channel.on('data', (data) => {
      for (const character of data.toString('utf8')) {
        if (character === '\x15') { line = ''; channel.write('\r\n$ '); continue; }
        if (character !== '\r' && character !== '\n') { line += character; continue; }
        if (prompt) {
          if (line === secret) accepted++;
          channel.write(line === secret ? '\r\nfixture-password-accepted\r\n$ ' : '\r\nfixture-password-rejected\r\n$ ');
          prompt = false;
        } else if (line === 'fixture-password') {
          prompt = true;
          channel.write('\r\nPassword: ');
        } else {
          received.push(line);
          channel.write('\r\nfixture-command-accepted\r\n$ ');
        }
        line = '';
      }
    });
  }
  return { open, received, accepted: () => accepted };
}

async function fakeServer(password, secret) {
  const httpd = http.createServer((_request, response) => response.end('android-v070-forward'));
  httpd.listen(0, '127.0.0.1');
  await once(httpd, 'listening');
  const targetPort = httpd.address().port;
  const shell = fakeShell(secret);
  const direct = [];
  let sshd;
  function exec(channel, command) {
    if (command.includes('@@S') && command.includes('/proc/stat')) {
      channel.resume();
      let count = 0;
      const send = () => {
        count++;
        const cpu = [43 * count, 0, 0, 57 * count, 0, 0, 0, 0].join(' ');
        channel.write([
          '@@S ' + Math.floor(Date.now() / 1000), '@@stat', 'cpu ' + cpu, 'cpu0 ' + cpu,
          '@@mem', 'MemTotal: 8388608 kB', 'MemAvailable: 5242880 kB',
          '@@gpu', '0,GPU-fixture,Test GPU,31,1536,8192,48,40,150',
          '@@ps', '4242 tester 8.0 2.1 4096 fixture-worker --arg', '4243 tester 0.2 1.3 4096 fixture-agent',
          '@@load', '0.12 0.24 0.48 1/10 4242', '@@E', '',
        ].join('\n'));
      };
      send();
      const timer = setInterval(send, 1000);
      channel.once('close', () => clearInterval(timer));
      return true;
    }
    if (command.includes('ss -tlnpH')) {
      channel.write('LISTEN 0 128 0.0.0.0:' + targetPort + ' 0.0.0.0:* users:(("fixture-gateway",pid=4244,fd=3))\n');
    } else if (command === 'uname -s' || command.includes('uname -s')) channel.write('Linux\n');
    else if (command.includes('SDPOSIX')) channel.write('SDPOSIX\n');
    channel.exit(0);
    channel.end();
    return true;
  }
  try {
    sshd = await startFakeSshd({ password, fixture: {
      shell: shell.open, exec,
      allowForward: (destination) => {
        const local = destination.destIP === '127.0.0.1' && [targetPort, sshd.port].includes(destination.destPort);
        if (local) direct.push(destination.destPort);
        return local;
      },
    } });
  } catch (e) { httpd.close(); throw e; }
  return {
    sshd, shell, targetPort, direct,
    close() { sshd.close(); httpd.closeAllConnections(); httpd.close(); },
  };
}

function dataFor(fixture, password, secret, localPort, proxyPort) {
  const { sshd, targetPort } = fixture;
  const base = { port: sshd.port, username: 'tester', auth: 'password' };
  const host = (id, name, env, direct) => ({ ...base, id, name, env, host: direct ? guest : '127.0.0.1',
    ...(direct ? {} : { jumpHostId: 'prod' }) });
  const shared = { group: '值班', hostId: 'hop-b', viaHostIds: ['prod', 'hop-a'], bindHost: '127.0.0.1' };
  return {
    app: 'ssh-deck', format: 2, from: { host: 'Fixture Desktop' },
    hosts: [host('prod', '生产夹具', 'prod', true), host('hop-a', '测试跳板', 'staging'), host('hop-b', '实验出口', 'dev')],
    knownHosts: { [guest + ':' + sshd.port]: sshd.hostKey, ['127.0.0.1:' + sshd.port]: sshd.hostKey },
    tunnels: [
      { ...shared, id: 'route-forward', type: 'local', name: '两跳转发', bindPort: localPort,
        destHost: '127.0.0.1', destPort: targetPort },
      { ...shared, id: 'route-pac', type: 'dynamic', name: '分流代理', bindPort: proxyPort,
        pacMode: 'include', pacRules: ['example.test', '127.0.0.1'] },
    ],
    notebook: [
      { id: 'book-note', kind: 'note', title: '巡检手册', text: [
        '## 值班清单', '**安全渲染**', '<img src=x onerror=alert(1)>',
        '[拒绝](javascript:alert(1)) [文档](https://example.test/runbook)',
        '\x60\x60\x60sh', 'echo fixture', '\x60\x60\x60',
      ].join('\n') },
      { id: 'book-command', kind: 'cmd', title: '枚举巡检', machine: 'local', hostId: 'prod',
        text: 'echo {{区域|内网,外网=外网}} {{模式=快速}}' },
      { id: 'book-danger', kind: 'cmd', title: '护栏夹具', machine: 'local', hostId: 'prod', text: 'reboot' },
      { id: 'book-secret', kind: 'secret', title: '值班密码', machine: 'local', hostId: 'prod', user: 'tester' },
    ],
    secrets: { 'h:prod:password': password, 'h:hop-a:password': password, 'h:hop-b:password': password, 'nb:book-secret:secret': secret },
  };
}

async function main() {
  assert.ok(path.isAbsolute(output || ''), 'use an absolute screenshot directory');
  const { adb, name } = emulator(serial);
  assert.equal(name, 'sshdeck-api36');
  assert.equal(adb('shell', 'getconf', 'PAGESIZE').trim(), '4096');
  assert.equal(adb('shell', 'getprop', 'ro.build.version.sdk').trim(), '36');
  assert.ok(!(JSON.parse(privateFile(adb, 'config.json')).hosts || []).length, 'use a disposable clean app install');
  const password = personal();
  const secret = personal();
  const redactions = [password, secret];
  const started = Number(adb('shell', 'date', '+%s').trim());
  let phase = 'initial setup';
  let web, fixture, pairing, forwarded;
  let failed = false;
  const results = [];
  try {
    fixture = await fakeServer(password, secret);
    const bindPort = randomInt(30000, 39000);
    const proxyPort = randomInt(40000, 49000);
    const data = dataFor(fixture, password, secret, bindPort, proxyPort);
    const key = randomBytes(32);
    const envelope = encryptPair(data, key);
    pairing = await oneShotPair({ key, respond: (response) => response.end(JSON.stringify(envelope)) });
    redactions.push(key.toString('base64url'), pairing.token, envelope.data);
    adb('shell', 'am', 'start', '-n', ACTIVITY);
    web = await connectWebView(adb);
    const js = (code) => web.js(code);
    const painted = () => js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    const press = (scope, label) => until(() => button(web, scope, label), 'button ' + label);
    const element = (selector) => until(() => js('!!document.querySelector(' + q(selector) + ')'), selector);
    const click = (selector) => until(() => js('(() => {const e=document.querySelector(' + q(selector) +
      '); if (!e || e.disabled) return false; e.click(); return true;})()'), selector);
    const text = (selector, value) => until(() => js('document.querySelector(' + q(selector) +
      ')?.innerText.includes(' + q(value) + ')'), 'text in ' + selector);
    const change = (selector, value) => js('(() => {const e=document.querySelector(' + q(selector) +
      '); e.value=' + q(value) + '; e.dispatchEvent(new Event("input",{bubbles:true})); e.dispatchEvent(new Event("change",{bubbles:true})); return true;})()');
    const rpc = (method, params) => js("import('./bridge.js').then(({call})=>call(" + q(method) + ',' + q(params || {}) + '))');
    const nav = (page) => click('#bottom-nav [data-page=' + page + ']');
    const back = () => js('window.sshDeckBack()');
    const close = () => press(dialog, '关闭');
    const more = async (selector, name) => { await press(selector, '更多'); await press(dialog, name); };
    const clean = async () => {
      const page = await js('JSON.stringify({bridge:globalThis.pairSmokeMessages,text:document.body.innerText,inputs:' +
        '[...document.querySelectorAll("input,textarea")].map(x=>x.value)})');
      assertNoSecrets(page, redactions, 'fixture secrets stay out of the WebView and its bridge');
      assertNoSecrets(['config.json', 'secrets.json', 'notebook.json'].map((filename) =>
        privateFile(adb, filename)).join(''), redactions, 'fixture secrets stay out of Android plaintext files');
    };
    const shot = async (label, theme) => {
      await clean();
      fs.mkdirSync(output, { recursive: true });
      await web.screenshot(path.join(output, label + '-' + theme + '.png'));
    };
    const theme = async (name) => {
      await nav('settings');
      await click('#settings-page [data-theme-choice=' + name + ']');
      await press('#settings-page', '保存显示设置');
      await until(() => js('document.documentElement.dataset.theme === ' + q(name)), 'theme ' + name);
    };

    phase = 'core readiness and bridge capabilities';
    await web.send('Runtime.enable');
    await text('#header-actions', '添加');
    await nav('settings');
    const startup = /core_ready_ms=(\d+) node=([\d.]+) ssh2_native=false cpu_features=false/.exec(
      adb('logcat', '-d', '--pid', web.pid, '-s', 'SSHDeck:I'));
    assert.ok(startup, 'core must use the bundled JS ssh2 and Node runtime');
    const ready = { ms: Number(startup[1]), node: startup[2] };
    assert.deepEqual(await rpc('app.capabilities'), { platform: 'android', bgTunnels: true, remoteCore: false, qrPair: true, notebook: true, haptic: true });
    const idle = measurePss(adb, web.pid);
    await watchBridge(web);

    phase = 'Camera2 entry and cancellation';
    await press('#settings-page', '扫码从电脑导入');
    await until(() => adb('shell', 'dumpsys', 'window', 'displays').split('\n').some((line) => line.includes('mCurrentFocus') && line.includes('QrScanActivity')), 'Camera2 scanner launch');
    adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    await until(() => js('(() => {const {outgoing,incoming}=globalThis.pairSmokeMessages;' +
      'const scan=outgoing.map(m=>JSON.parse(m)).find(m=>m.method==="pair.scan");' +
      'return !!scan && incoming.map(m=>JSON.parse(m)).some(m=>m.id===scan.id && m.result===null);})()'),
    'camera result cancellation');

    phase = 'encrypted v0.7 LAN pair preview and confirmation';
    await press('#settings-page', '粘贴配对链接导入');
    await nativePaste(adb, pairing.uri(guest));
    await text('dialog[data-dialog=pair-preview]', '笔记本 4 条 · 加密密码：有');
    assert.equal(pairing.requests(), 1);
    assert.ok(!JSON.parse(privateFile(adb, 'notebook.json')).items);
    await press(dialog, '确认导入');
    await text('#notice', '笔记本 4 条');
    await nav('hosts');
    await text(production, '生产');
    const book = JSON.parse(privateFile(adb, 'notebook.json'));
    assert.ok(/^ka1:[A-Za-z0-9+/=]+$/.test(book.items.find(({ id }) => id === 'book-secret').secret));
    assert.ok(await js("import('./bridge.js').then(({call})=>call('notebook.readSecret',{id:'book-secret'}).then(()=>false,()=>true))"));
    results.push('PASS local AES-GCM notebook pairing, preview isolation, native Keystore ciphertext, legacy scanner launch');

    phase = 'start production terminal and verify paste guard';
    const hostGeometry = await js('(() => {const body=document.querySelector(".host-card");' +
      'const q=s=>body.querySelector(s).getBoundingClientRect();const style=getComputedStyle(body.querySelector(".quick-term"),"::after");' +
      'return [q(".avatar").width,q(".quick-term").width,style.top,document.querySelectorAll("#bottom-nav svg").length];})()');
    assert.deepEqual(hostGeometry, [38, 34, '-5px', 5]);
    await click('.host-card:has(' + production + ') .quick-term');
    await element('#terminal-page[data-prod]:not([hidden])');
    await until(() => js(terminalCall("return t.buffer.active.getLine(0)?.translateToString(true).includes('welcome to fake sshd')")), 'authenticated terminal output');
    assert.ok(await js('(() => {const head=document.querySelector("#terminal-head");const css=getComputedStyle(head);' +
      'const token=document.createElement("span");head.append(token);token.style.color="var(--red)";' +
      'const valid=Math.round(parseFloat(css.borderTopWidth))===2&&css.borderTopColor===getComputedStyle(token).color;token.remove();return valid;})()'));
    async function paste(value) {
      await js('(() => {const clipboardData=new DataTransfer(); clipboardData.setData("text/plain",' + q(value) +
        '); document.querySelector("#terminal-content").dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true})); return true;})()');
    }
    await paste('rm -rf /\n');
    await element('dialog[data-dialog=paste-preview]');
    await web.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await until(() => js('import("./terminal.js").then(({terminal})=>!terminal.options.cursorBlink&&' +
      'getComputedStyle(document.querySelector("dialog[open]")).animationName==="none")'),
    'reduced motion applies to both terminal and sheet');
    await web.send('Emulation.setEmulatedMedia', { features: [] });
    await press(dialog, '原样粘贴');
    await element('dialog[data-dialog=prod-guard]');
    await press(dialog, '取消');
    assert.strictEqual(fixture.shell.received.length, 0);
    await painted();
    await paste('echo one\necho two\n');
    await press(dialog, '粘贴不回车');
    await painted();
    await rpc('term.write', { sid: (await rpc('deck.status')).terms[0].sid, data: '\x15' });
    assert.strictEqual(fixture.shell.received.length, 0);
    await paste('echo paste-positive\n');
    await press(dialog, '原样粘贴');
    await until(() => fixture.shell.received.includes('echo paste-positive'), 'verbatim paste reaches fake shell');
    results.push('PASS paste preview choices, 2 px production line, production second confirmation and cancellation');

    phase = 'notebook Markdown, CRUD, enumeration, and production confirmation';
    await nav('notebook');
    await press(noteRow, '查看笔记');
    await text('dialog[data-dialog=notebook-note] .nb-md h2', '值班清单');
    assert.ok(await js('document.querySelector("dialog .nb-md").textContent.includes("<img")'));
    assert.equal(await js('document.querySelectorAll("dialog .nb-md img,dialog .nb-md script,dialog .nb-md a[href^=javascript]").length'), 0);
    assert.equal(await js('document.querySelector("dialog .nb-md a").protocol'), 'https:');
    await press(dialog, '复制');
    assert.equal(await rpc('clipboard.paste'), 'echo fixture');
    await press(dialog, '原文');
    await text('dialog .notebook-note pre', '## 值班清单');
    await close();
    await press('#header-actions', '新建');
    await press(dialog, '新建笔记');
    await change('dialog[open] [name=title]', '临时巡检');
    await change('dialog[open] [name=text]', '临时内容');
    await press(dialog, '保存');
    await change('#notebook-page [name=query]', '临时巡检');
    await text('#notebook-list', '临时巡检');
    assert.equal(await js('document.querySelectorAll("#notebook-list article").length'), 1);
    await more('#notebook-list article', '编辑');
    await change('dialog[open] [name=title]', '临时巡检更新');
    await press(dialog, '保存');
    await text('#notebook-list', '临时巡检更新');
    await more('#notebook-list article', '删除');
    await press(dialog, '确认');
    await text('#notebook-list', '没有符合条件的条目');
    await change('#notebook-page [name=query]', '');
    await change('#notebook-page [name=host]', 'local|hop-a');
    assert.ok(await js('!document.querySelector(' + q(cmdRow) + ')'));
    await change('#notebook-page [name=host]', 'local|prod');
    await press(dangerRow, '发送');
    await element('dialog[data-dialog=prod-guard]');
    await press(dialog, '取消');
    assert.ok(!fixture.shell.received.includes('reboot'));
    await press(cmdRow, '发送');
    assert.equal(await js('document.querySelector("dialog[open] select[name=param0]").value'), '外网');
    await change('dialog[open] select[name=param0]', '内网');
    await text('#command-preview', 'echo 内网 快速');
    await press(dialog, '发送');
    await until(() => fixture.shell.received.includes('echo 内网 快速'), 'enum command reaches fake shell');
    results.push('PASS notebook search, host filter, CRUD, safe Markdown links and code copy, enumerated command and production guard');

    phase = 'notebook password prompt and timed sensitive clipboard';
    await nav('notebook');
    await press(pwdRow, '输入终端');
    await press(dialog, '确认');
    await text('dialog[open] .notice', '当前终端未显示密码提示');
    await press(dialog, '取消');
    const normalWindow = await until(() => focusedWindow(adb), 'focused companion window');
    assert.equal(await rpc('notebook.secretShow', { id: 'book-secret' }), true);
    await until(() => { const current = focusedWindow(adb); return current && current !== normalWindow; }, 'secure reveal window focus');
    adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    await until(() => focusedWindow(adb) === normalWindow, 'secure reveal dismissed');
    await more(pwdRow, '复制密码');
    const copied = performance.now();
    await text('#notice', '45 秒后清理');
    assert.ok(await js("import('./bridge.js').then(({call})=>call('clipboard.paste').then(()=>false,()=>true))"));
    await nav('terminal');
    await rpc('term.write', { sid: (await rpc('deck.status')).terms[0].sid, data: 'fixture-password\r' });
    await until(() => js(terminalCall("const b=t.buffer.active; return b.getLine(b.baseY+b.cursorY)?.translateToString(true).includes('Password:')")), 'password prompt from fake shell');
    await nav('notebook');
    await press(pwdRow, '输入终端');
    await press(dialog, '确认');
    await until(() => fixture.shell.accepted() === 1, 'native-only password input');
    results.push('PASS no sending at shell prompt, password accepted at an actual prompt, sensitive clipboard excluded from WebView');

    phase = 'process search and listening TCP port to local tunnel prefill';
    await nav('hosts');
    await click(production);
    await text('#process-results', 'fixture-worker');
    await change('#process-search', '4242');
    assert.ok(await js('!document.querySelector("#process-results").textContent.includes("fixture-agent")'));
    await click('[data-section=ports]');
    await text('#ports-list', 'fixture-gateway');
    await press('[data-port="' + fixture.targetPort + '"]', '创建转发');
    assert.deepEqual(await js('[...document.querySelectorAll("dialog[open] :is([name=hostId],[name=destHost],[name=destPort])")].map(e=>e.value)'),
      ['prod', '127.0.0.1', String(fixture.targetPort)]);
    await press(dialog, '保存');
    await until(() => js('!document.querySelector("dialog[open]")'), 'forward editor save');
    const portTunnels = (await rpc('deck.config')).tunnels;
    assert.ok(portTunnels.some((row) => row.hostId === 'prod' && row.destHost === '127.0.0.1' &&
      row.destPort === fixture.targetPort && row.type === 'local'));
    results.push('PASS process-name and PID search, ports.list and wildcard IPv4 forward creation');

    phase = 'live file transfer speed and ETA';
    const filename = 'fixture-rate.bin';
    fs.writeFileSync(path.join(fixture.sshd.sftpRoot, fixture.sshd.home, filename), Buffer.alloc(8 * 1024 * 1024));
    fixture.sshd.slowReads(120);
    await click('[data-section=files]');
    const file = '[data-file="' + filename + '"]';
    await press(file, '操作 ' + filename);
    await press(dialog, '下载');
    await until(() => js('/[1-9][\\d.]* [KM]iB\\/s.+剩余 [0-9]/.test(document.querySelector(".transfer-progress")?.textContent || "")'),
      'positive transfer speed and ETA');
    await text('#notice', '文件已保存');
    results.push('PASS real SFTP download reports a positive sliding speed and ETA');

    phase = 'group start, two-hop transport, PAC save, and stop';
    await nav('tunnels');
    assert.deepEqual(await js('[...document.querySelectorAll("[data-tunnel=route-forward] .hop")].map(e=>e.textContent)'),
      ['生产夹具', '测试跳板', '实验出口']);
    await more('[data-tunnel=route-pac]', '编辑');
    await change('dialog[open] [name=pacMode]', 'exclude');
    await change('dialog[open] [name=pacRules]', 'example.test\n10.0.0.0/8');
    await press(dialog, '保存');
    await text('[data-tunnel=route-pac]', '匹配项直连');
    await more('[data-tunnel=route-pac]', '查看 PAC 规则');
    await text('dialog[data-dialog=tunnel-pac]', '10.0.0.0/8');
    await close();
    await press(group, '全部启动');
    await text(group, '运行 2 / 2');
    forwarded = adb('forward', 'tcp:0', 'tcp:' + bindPort).trim();
    await until(async () => {
      try {
        const reply = await fetch('http://127.0.0.1:' + forwarded);
        return reply.ok && await reply.text() === 'android-v070-forward';
      } catch { return false; }
    }, 'HTTP over the two-hop tunnel');
    assert.ok(fixture.direct.filter((port) => port === fixture.sshd.port).length >= 2);
    assert.ok(fixture.direct.includes(fixture.targetPort));
    const running = measurePss(adb, web.pid);
    await press(group, '全部停止');
    await text(group, '运行 0 / 2');
    results.push('PASS PAC rules save, group start/stop and HTTP over a two-intermediate-hop forward');

    phase = 'terminal command drawer, privacy, and tunnel toggle';
    await nav('terminal');
    assert.ok(await js('parseFloat(getComputedStyle(document.querySelector(".keycap")).height)===34'));
    await press('#terminal-keys', '快捷指令');
    await element('dialog[data-dialog=quick-notebook] [data-quick-entry=book-secret]');
    assert.equal(await js('document.querySelectorAll("dialog[data-dialog=quick-notebook] [data-quick-entry]").length'), 3);
    await click('[data-quick-entry=book-command]');
    await text('#command-preview', 'echo 外网 快速');
    await change('dialog[open] select[name=param0]', '内网');
    await press(dialog, '发送');
    await until(() => fixture.shell.received.filter((line) => line === 'echo 内网 快速').length === 2,
      'quick drawer parameterized command reaches the current terminal');
    await nav('tunnels');
    const localTunnel = '[data-tunnel=route-forward]';
    await click(localTunnel + ' [role=switch]');
    await element(localTunnel + '[data-running] [aria-checked=true]');
    assert.deepEqual(await js('(() => {const t=document.querySelector("[data-tunnel=route-forward] [role=switch]").getBoundingClientRect();return [t.width,t.height];})()'), [44, 26]);
    await until(async () => performance.now() - copied >= 46_000 && await rpc('clipboard.paste') === '',
      'password clipboard expiration', 50_000);
    await click(localTunnel + ' .endpoint');
    await element(localTunnel + ' .endpoint[data-copied]');
    assert.equal(await rpc('clipboard.paste'), '127.0.0.1:' + bindPort);
    await click(localTunnel + ' [role=switch]');
    await element(localTunnel + ' [aria-checked=false]');
    results.push('PASS 5 icon tabs, avatar and quick terminal geometry, notebook drawer filtering and enum send, 44 × 26 toggle and copy feedback');

    phase = 'dark and light screenshots for the review';
    for (const name of ['dark', 'light']) {
      await theme(name);
      await nav('hosts');
      await shot('hosts', name);
      await press('#header-actions', '隐私防窥');
      await until(() => js('document.documentElement.dataset.privacy === "1" && localStorage.getItem("mobilePrivacy") === "1" && ' +
        'getComputedStyle(document.querySelector(".host-address")).filter === "blur(5px)"'), 'privacy blur and storage');
      await shot('privacy', name);
      await press('#header-actions', '隐私防窥');
      await until(() => js('!document.documentElement.dataset.privacy'), 'privacy blur off');
      await press('#header-actions', '巡检');
      await until(() => js('(() => {const cards=[...document.querySelectorAll("[data-patrol-host]")];' +
        'return cards.length===3 && cards.every(c=>c.innerText.includes("43%") && c.innerText.includes("31%"));})()'),
      'complete CPU and GPU samples on all patrol cards');
      assert.ok(await js('(() => {const page=document.querySelector("#patrol-page");' +
        'return !page.innerText.includes("null") && [...page.querySelectorAll("[data-patrol-host]")].every(c=>c.scrollHeight<=c.clientHeight+1);})()'));
      await shot('patrol', name);
      await click('[data-patrol-host=hop-a]');
      await text('#page-title', '测试跳板');
      await nav('notebook');
      await press(noteRow, '查看笔记');
      await shot('notebook-markdown', name);
      await close();
      await nav('terminal');
      await element('#terminal-page[data-prod]:not([hidden])');
      await shot('terminal-prod', name);
      await press('#terminal-keys', '快捷指令');
      await element('dialog[data-dialog=quick-notebook]');
      await shot('terminal-quick', name);
      await click('[data-quick-entry=book-command]');
      await text('#command-preview', 'echo 外网 快速');
      await shot('notebook-parameters', name);
      await press(dialog, '取消');
      await nav('tunnels');
      await click(localTunnel + ' [role=switch]');
      await element(localTunnel + '[data-running]');
      await shot('tunnel-groups', name);
      await click(localTunnel + ' [role=switch]');
      await element(localTunnel + ' [aria-checked=false]');
    }
    phase = 'terminal with the software keyboard';
    await nav('terminal');
    adb('shell', 'input', 'tap', '120', '650');
    await element('html[data-keyboard]');
    assert.ok(await js('(() => {const bar=document.querySelector("#terminal-keys");' +
      'const bounds=bar.getBoundingClientRect();return bounds.height>0&&bounds.bottom<=visualViewport.height+1&&' +
      'getComputedStyle(document.querySelector("#bottom-nav")).display==="none";})()'));
    await shot('terminal-keyboard', 'light');
    adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    await until(() => js('!document.documentElement.hasAttribute("data-keyboard")'), 'IME dismissed');
    assert.deepEqual(await js('Array.from(new Set(globalThis.pairSmokeMessages.outgoing.map(JSON.parse)' +
      '.filter(m=>m.method==="app.haptic").map(m=>m.params.style))).sort()'),
    ['light', 'medium', 'success', 'warning']);
    results.push('PASS Android software keyboard keeps the terminal keycaps in view and all haptic styles cross the bridge');
    assert.equal(pairing.requests(), 1);
    assert.equal(web.exceptions.length, 0);
    await clean();
    results.push('PASS three-host patrol, 17 safe screenshots, password clipboard cleared, zero uncaught WebView exceptions');
    results.push('METRICS ' + JSON.stringify({ readyMs: ready.ms, node: ready.node, pssIdleKiB: idle, pssRunningKiB: running }));
  } catch (error) {
    failed = true;
    console.error('Android v0.7.0 smoke failed during ' + phase);
    if (/^(?:Timed out:|WebView expression failed at line|WebView timeout:)/.test(error?.message || '')) console.error(error.message);
    const sourceLine = /android-v070-smoke\.cjs:(\d+):\d+/.exec(error?.stack || '')?.[1];
    if (sourceLine) console.error('Check failed at smoke source line ' + sourceLine);
  } finally {
    if (forwarded) adb('forward', '--remove', 'tcp:' + forwarded);
    web?.close();
    fixture?.close();
    await pairing?.close();
    const failures = readDiagnostics(adb, started, redactions, web?.pid);
    for (const result of results) console.log(result);
    if (!failures.length) console.log('PASS Logcat has no fixture secret, Fatal or ANR');
    else for (const failure of failures) console.error('Android v0.7.0 diagnostics: ' + failure);
    if (failed || failures.length) process.exitCode = 1;
  }
}

main().catch(() => {
  // A command exception could contain sensitive output. Emit only a fixed message.
  console.error('Android v0.7.0 smoke setup or teardown failed');
  process.exitCode = 1;
});
