'use strict';
// GUI smoke test on any platform: fake sshd + echo server, a seeded throwaway profile, then the app
// (dev Electron, or a packaged executable) runs scripted steps and saves screenshots.
//   node test/gui-smoke.js <outDir> [steps.json] [--app <exe>] [--exec-real] [--seed-remote] [--mirror] [--offscreen]
// --mirror serves a fake Node.js download mirror for this machine and points the app at it.
// steps: see runShots() in src/main/main-smoke.js. Default: test/gui-smoke-steps.json.
// A first step with requiresExecReal: true requires the --exec-real fixture.
const { spawn } = require('child_process');
const { randomBytes } = require('node:crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { startFakeSshd, stopDeployedCore } = require('./fake-sshd');
const { startFakeMirror } = require('./fake-mirror');
const rt = require('../src/shared/noderuntime');
const wave5 = require('./v050-smoke-fixtures');
const { v070SshFixture, seedV070 } = require('./v070-gui-fixtures');
const { rdpFixture } = require('./remoteapp-fixture');
const { isolateDriver, prepareProfile, launchArgs, seedNativeSudo } = require('./smoke-isolation.cjs');

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const positional = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--app');
const out = path.resolve(positional[0] || 'gui-smoke-out');
const stepsFile = path.resolve(positional[1] || path.join(__dirname, 'gui-smoke-steps.json'));
const appExe = opt('--app');

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const stepSource = fs.readFileSync(stepsFile, 'utf8');
  const setup = JSON.parse(stepSource)[0];
  if (setup?.requiresExecReal && !flag('--exec-real')) {
    const message = 'REGRESSION 此步骤需要 --exec-real';
    fs.writeFileSync(path.join(out, 'shots.log'), message + '\n');
    console.error(message);
    process.exitCode = 1;
    return;
  }
  const rdp = setup?.remoteappFixture === true;
  if (rdp && (!flag('--offscreen') || flag('--exec-real') || process.env.SSHDECK_SMOKE_ROOT_FIXTURE === '1')) {
    throw new Error('RemoteApp screenshots require the offscreen fake-SSH fixture');
  }
  isolateDriver(out);
  const prof = path.join(out, 'profile');
  fs.rmSync(prof, { recursive: true, force: true });
  fs.mkdirSync(prof, { recursive: true });

  try { fs.unlinkSync(path.join(out, 'shots.log')); } catch {}

  const v070 = setup?.v070Fixture === true;
  const wave7Fixture = !!setup?.wave7Fixture;
  const posixWave7 = wave7Fixture && process.platform !== 'win32';
  const rootFixture = process.platform !== 'win32' && process.env.SSHDECK_SMOKE_ROOT_FIXTURE === '1';
  const execReal = flag('--exec-real') || rootFixture;
  // Keep fake homes under the test directory but independent of the output name. The real
  // Windows command channel cannot create the long log fixture beyond MAX_PATH.
  const tmpDir = process.platform === 'win32' ? path.join(__dirname, '..', '.ui-shots') : undefined;
  if (tmpDir) fs.mkdirSync(tmpDir, { recursive: true });
  const sshd = await startFakeSshd({
    tmpDir, execReal, realPaths: rootFixture, sftp: flag('--no-sftp') ? 'exit1' : true,
    wave7: posixWave7 ? { platform: 'Linux', journalDenied: 'hint' } : null,
    fixture: rdp ? rdpFixture().fixture : v070 ? v070SshFixture() : undefined,
  });
  if (rootFixture && !wave7Fixture) seedNativeSudo(sshd);
  if (setup?.designFileFixtures) {
    const home = path.join(sshd.sftpRoot, sshd.home);
    const fixtures = {
      'cover.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" rx="8" fill="#ac4d31"/></svg>',
      'archive.tar.gz': 'Archive icon fixture',
      'Makefile': 'all:\n\t@echo smoke test\n',
      'metrics.csv': 'sample,count\nrun,2\n',
      'plain.unknown': 'Unknown type fixture',
      'malformed.unknown': Buffer.from([0x61, 0xff, 0x28, 0xfe, 0x62]),
      'nul.csv': Buffer.from([0x61, 0x2c, 0, 0x62, 10]),
      'table.parquet': 'Binary table format fixture',
      'unicode.txt': '甲�乙',
    };
    for (const [name, content] of Object.entries(fixtures)) fs.writeFileSync(path.join(home, name), content);
    if (process.platform !== 'win32') {
      fs.symlinkSync('projects', path.join(home, 'project-link'));
      fs.symlinkSync('README.md', path.join(home, 'file-alias'));
    }
  }
  // a second server whose ~/projects is large (slow to size) and different from the first one's
  const sshd2 = await startFakeSshd({
    tmpDir, execReal: wave7Fixture && execReal, wave7: posixWave7 ? { platform: 'Darwin' } : null,
    fixture: rdp ? rdpFixture({ rdpEnabled: false, serviceStatus: 'Stopped' }, { registered: [] }).fixture :
      v070 ? v070SshFixture() : undefined,
  });
  const rdpHome = rdp ? await startFakeSshd({
    tmpDir, fixture: rdpFixture({ caption: 'Windows 11 Home', editionId: 'Core', rdpEnabled: false, serviceStatus: 'Missing' }).fixture,
  }) : null;
  if (setup?.wave5KeyFixtures) wave5.keyFixtures(sshd, sshd2);
  const bindPort = await wave5.trafficPort();
  const databasePort = await wave5.trafficPort();
  const bigCount = Number(process.env.SSHDECK_SMOKE_BIG || 4000);
  if (!Number.isSafeInteger(bigCount) || bigCount < 1) throw new Error('Invalid SSHDECK_SMOKE_BIG');
  for (let i = 0; i < bigCount; i++) fs.mkdirSync(path.join(sshd2.sftpRoot, sshd2.home, 'projects', `d${i}`), { recursive: true });
  fs.writeFileSync(path.join(sshd2.sftpRoot, sshd2.home, 'projects', 'big.bin'), Buffer.alloc(5 * 1024 * 1024));
  const echo = net.createServer((c) => c.pipe(c));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const echoPort = echo.address().port;
  let mirror = null;
  if (flag('--mirror')) {
    const target = rt.targetFor({ os: { win32: 'Windows', darwin: 'Darwin', linux: 'Linux' }[process.platform], arch: process.arch, libc: { kind: 'glibc', version: '2.35' } });
    const binary = process.platform === 'win32' ? fs.readFileSync(process.execPath)
      : Buffer.concat([Buffer.from(`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`), Buffer.from(`# ${'x'.repeat(1100 * 1024)}\n`)]);
    mirror = await startFakeMirror({ key: target.key, ext: target.ext, binary });
  }
  fs.writeFileSync(path.join(out, 'fake.json'), JSON.stringify({ sshPort: sshd.port, echoPort, mirror: mirror && mirror.base }));
  // __FAKEHOME__ in the steps: the first server's home as its commands see it (with --exec-real)
  const fakeHome = path.join(sshd.sftpRoot, sshd.home);
  fs.writeFileSync(path.join(out, 'steps.json'), stepSource.replace(/__FAKEHOME__/g, JSON.stringify(fakeHome.replace(/\\/g, '/')).slice(1, -1)));

  const mcpLockFixture = setup?.wave6McpLockFixture ? {
    port: await wave5.trafficPort(), key: randomBytes(32).toString('hex'),
  } : null;
  const cfg = {
    version: 1,
    hosts: mcpLockFixture ? [] : [
      { id: 'fake', name: '本机测试 sshd', group: '测试', host: '127.0.0.1', port: sshd.port, username: 'tester', auth: 'password' },
      { id: 'nopw', name: '测试（每次问密码）', group: '测试', host: 'localhost', port: sshd.port, username: 'tester', auth: 'password' },
      { id: 'fake2', name: '第二台测试 sshd', group: '测试', host: '127.0.0.1', port: sshd2.port, username: 'tester', auth: 'password' },
    ],
    tunnels: mcpLockFixture ? [] : [
      { id: 't1', name: 'Echo 服务', hostId: 'fake', type: 'local', bindPort, destHost: '127.0.0.1', destPort: echoPort, autoStart: true },
      { id: 't2', name: '数据库（手动）', hostId: 'fake', type: 'local', bindPort: databasePort, destHost: '127.0.0.1', destPort: 5432, autoStart: false },
    ],
    knownHosts: mcpLockFixture ? {} : { [`127.0.0.1:${sshd.port}`]: { ...sshd.hostKey, fingerprint: 'test' }, [`127.0.0.1:${sshd2.port}`]: { ...sshd2.hostKey, fingerprint: 'test' } },
    remotes: !mcpLockFixture && flag('--seed-remote') ? [{ id: 'r1', name: '测试服务器', hostId: 'fake' }] : [],
    settings: mcpLockFixture ? { mcp: {
      enabled: true, port: mcpLockFixture.port, requireKey: true, level: 'full', confirm: true, lan: false,
    } } : {},
  };
  if (rdpHome) {
    Object.assign(cfg.hosts[0], { name: '研发工作站', group: 'RDP 测试' });
    Object.assign(cfg.hosts[2], { name: '待配置工作站', group: 'RDP 测试', env: 'prod' });
    Object.assign(cfg.hosts[1], { id: 'rdp-home', name: '家庭版工作站', group: 'RDP 测试', host: '127.0.0.1', port: rdpHome.port });
    cfg.knownHosts[`127.0.0.1:${rdpHome.port}`] = rdpHome.hostKey;
    cfg.tunnels = [];
  }
  const v070Mcp = v070 ? await seedV070(cfg, prof) : undefined;
  // Keep Electron's hashed fallback socket within macOS's Unix socket path limit.
  const isolated = prepareProfile(prof, cfg, { tmp: path.join(__dirname, '..', '.ui-shots', 'tmp') });
  if (setup?.sshConfigFixture) fs.writeFileSync(path.join(isolated.env.HOME,'.ssh','config'),
    '# user header\nHost paper\n  HostName 127.0.0.1\n  User tester\n  Port 2222\n');
  fs.writeFileSync(path.join(prof, 'config.json'), JSON.stringify(isolated.config, null, 2));
  const pw = `raw:${Buffer.from('secret').toString('base64')}`;
  const secrets = mcpLockFixture ? { 'mcp:key': 'raw:' + Buffer.from(mcpLockFixture.key).toString('base64') }
    : { 'h:fake:password': pw, 'h:fake2:password': pw, ...(v070Mcp ? { 'mcp:key': v070Mcp } : {}) };
  if (rdpHome) secrets['h:rdp-home:password'] = pw;
  fs.writeFileSync(path.join(prof, 'secrets.json'), JSON.stringify(secrets), { mode: 0o600 });

  const exe = appExe || require('electron'); // plain node: require('electron') is the binary's path
  const argv = launchArgs(appExe ? null : path.join(__dirname, '..'), process.env.SSHDECK_SMOKE_INSPECT === '1');
  if ((rdp || flag('--offscreen')) && process.platform === 'darwin') argv.unshift('--disable-gpu', '--disable-gpu-compositing');
  const env = {
    ...isolated.env,
    SSHDECK_USERDATA: prof,
    SSHDECK_SHOTS: path.join(out, 'steps.json'),
    SSHDECK_SHOTS_FILE: path.join(out, 'export.sshdeck.json'),
    SSHDECK_NO_KEYCHAIN: '1',
    ...(flag('--offscreen') ? { SSHDECK_SHOTS_OFFSCREEN: '1' } : {}),
    ...(flag('--offscreen') && JSON.parse(stepSource).some(step=>step.visibleWindows) ? { SSHDECK_SHOTS_VISIBILITY:'1' } : {}),
    ...(mirror ? { SSHDECK_MIRROR_BASE: mirror.base } : {}),
  };
  const t0 = Date.now();
  const child = spawn(exe, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const traffic = setup?.wave5TrafficFixture ? wave5.sendTraffic(bindPort) : true;
  const logf = fs.createWriteStream(path.join(out, 'electron.log'));
  child.stdout.pipe(logf);
  child.stderr.pipe(logf);
  const timer = setTimeout(() => { console.log('timeout: killing the app'); child.kill(); }, 180000);
  const code = await new Promise((r) => child.on('exit', r));
  clearTimeout(timer);
  if (execReal) stopDeployedCore(path.join(sshd.sftpRoot, sshd.home, '.ssh-deck'));
  sshd.close(); sshd2.close(); rdpHome?.close(); echo.close();
  if (mirror) mirror.close();
  const shots = fs.readdirSync(out).filter((f) => f.endsWith('.png'));
  console.log(`app exit=${code} after ${Math.round((Date.now() - t0) / 1000)} s, ${shots.length} screenshots in ${out}`);
  let log;
  try { log = fs.readFileSync(path.join(out, 'shots.log'), 'utf8'); } catch { log = '(no shots.log)'; }
  console.log(log);
  const regressions = log.split(/\r?\n/).filter((line) => line.includes('REGRESSION') || line.startsWith('JS ERROR:'));
  if (regressions.length) {
    const summary = 'REGRESSION 汇总（' + regressions.length + ' 条）\n' + regressions.join('\n') + '\n';
    await new Promise((resolve) => process.stderr.write(summary, resolve));
  }
  if (path.basename(stepsFile) === 'gui-v5-h-steps.json') {
    const uris = fs.readFileSync(path.join(prof,'vscode-fixture.log'),'utf8').trim().split('\n').map(decodeURIComponent);
    if (!uris.includes('vscode://vscode-remote/ssh-remote+v5-隔离代码入口') || !uris.includes('vscode://vscode-remote/ssh-remote+v5-隔离代码入口/home/tester')) throw new Error('REGRESSION VS Code 别名或目录错误');
  }
  const missingShots = (v070 || rdp || setup?.sshConfigFixture) && JSON.parse(stepSource).some((step) => step.shot && !shots.includes(step.shot + '.png'));
  if (missingShots) console.error('REGRESSION 缺少预期截图');
  process.exit(code === 0 && await traffic && !regressions.length && !missingShots ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
