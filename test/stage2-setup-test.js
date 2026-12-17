'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { mkTmp } = require('./tmp');
const { isolateDriver, prepareProfile, launchArgs } = require('./smoke-isolation.cjs');

test('smoke isolates the driver and seeds separate Windows known folders for Electron', () => {
  const out = mkTmp('stage2-smoke-profile');
  const inherited = { Path: '/available', Home: '/never-use', userprofile: '/never-use', Ssh_Auth_Sock: '/never-use', Temp: '/never-use' };
  isolateDriver(out, inherited);
  assert.equal(inherited.HOME, path.join(out, 'driver-home'));
  assert.equal(inherited.USERPROFILE, inherited.HOME);
  assert.equal(inherited.TEMP, path.join(out, 'tmp'));
  assert.equal(inherited.Path, '/available');
  assert.equal(inherited.Ssh_Auth_Sock, undefined);

  const config = { settings: { terminal: { fontSize: 18 } } };
  const first = prepareProfile(path.join(out, 'first'), config, { platform: 'win32', inherited });
  const second = prepareProfile(path.join(out, 'second'), config, { platform: 'win32', inherited });
  assert.notEqual(first.env.HOME, second.env.HOME);
  assert.equal(first.env.HOME, first.env.USERPROFILE);
  for (const name of ['Downloads', 'Documents', 'Desktop']) {
    assert.ok(fs.statSync(path.join(first.env.USERPROFILE, name)).isDirectory());
    assert.ok(fs.statSync(path.join(second.env.USERPROFILE, name)).isDirectory());
  }
  assert.ok(fs.statSync(path.join(first.env.HOME, '.ssh', 'id_ed25519.pub')).isFile());
  assert.ok(fs.statSync(first.config.settings.downloadDir).isDirectory());
  assert.equal(first.config.settings.terminal.fontSize, 18);
  assert.deepEqual(config, { settings: { terminal: { fontSize: 18 } } });
  assert.equal(inherited.USERPROFILE, path.join(out, 'driver-home'));
  assert.ok(launchArgs('/fixture/app', true).includes('--inspect=127.0.0.1:0'));
  assert.ok(launchArgs('/fixture/app', false).includes('/fixture/app'));
  assert.ok(launchArgs(null, false).every((arg) => arg.startsWith('--')));
});

test('main IPC falls back to the isolated home when Windows known folders are unavailable', async () => {
  const os = require('node:os');
  const { registerIpc } = require('../src/main/main-ipc');
  const { terminalLogDir } = require('../src/main/known-folders');
  const root = mkTmp('stage2-folders');
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const dialogs = [];
  const handlers = new Map();
  const app = { getPath(name) {
    if (name === 'documents' || name === 'downloads') throw new Error('fixture known folder unavailable');
    return root;
  }, getVersion: () => 'fixture' };
  try {
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    assert.equal(os.homedir(), root);
    const normalLogDir = path.join(root, 'Soleil 终端记录');
    registerIpc({
      app, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
      core: { paths: { logDir: root }, info: null }, termLog: { dir: () => terminalLogDir(app) },
      senderWin: () => null, getWindow: () => null,
      dialog: { async showSaveDialog(_window, opts) { dialogs.push(opts); return { canceled: true }; } },
    });
    const invoke = (name, ...args) => handlers.get(name)({}, ...args);
    const info = invoke('app:info');
    assert.equal(info.downloads, root);
    assert.equal(info.documents, root);
    assert.equal(info.downloadsFallback, true);
    assert.equal(info.documentsFallback, true);
    await invoke('cfg:export', {});
    await invoke('term:export', 'fixture', 'fixture');
    assert.equal(dialogs.length, 2);
    for (const opts of dialogs) {
      assert.equal(path.dirname(opts.defaultPath), root);
      assert.ok(opts.message.includes(root));
      assert.ok(opts.title.includes(root));
    }
    assert.equal(invoke('term:logDir'), normalLogDir);
    const explicit = path.join(root, 'specified');
    assert.equal(terminalLogDir(app, explicit), explicit);
    assert.equal(terminalLogDir({ getPath: () => explicit }), path.join(explicit, 'Soleil 终端记录'));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('the Windows log smoke has room below MAX_PATH with a private short SSH fixture', async (t) => {
  const { startFakeSshd } = require('./fake-sshd');
  const share = mkTmp('stage3-ssh-fixture-root');
  const fixture = await startFakeSshd({ tmpDir: share });
  t.after(() => fixture.close());
  assert.equal(path.dirname(fixture.sftpRoot), share);
  assert.ok(fs.statSync(path.join(fixture.sftpRoot, fixture.home, 'README.md')).isFile());

  const checkout = 'D:/work/ssh-deck-v050s2/.ui-shots';
  const logStep = require('./gui-ui-t-steps.json').find((step) => step.auxWin?.kind === 'logview');
  const tail = logStep.auxWin.path.slice('__FAKEHOME__/'.length);
  const home = path.win32.join(path.basename(fixture.sftpRoot), fixture.home);
  const oldPath = path.win32.join(checkout, 'win-s2-t', 'tmp', home, tail);
  const shortPath = path.win32.join(checkout, home, tail);
  assert.ok(oldPath.length >= 260 && shortPath.length < 260, JSON.stringify({ old: oldPath.length, short: shortPath.length }));
});

test('the smoke driver fails and summarizes renderer regressions even after app exit 0', () => {
  const { spawnSync } = require('node:child_process');
  const root = mkTmp('stage3-smoke-result');
  const hook = path.join(root, 'fake-app.cjs');
  const steps = path.join(root, 'steps.json');
  const realSteps = path.join(root, 'real.json');
  fs.writeFileSync(steps, '[{"quit":true}]');
  fs.writeFileSync(realSteps, '[{"requiresExecReal":true}]');
  fs.writeFileSync(hook, `
    const fs = require('node:fs');
    const path = require('node:path');
    const { EventEmitter } = require('node:events');
    const { PassThrough } = require('node:stream');
    require('node:child_process').spawn = (_exe, _args, { env }) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      const out = path.dirname(env.SSHDECK_USERDATA);
      fs.writeFileSync(path.join(out, 'shots.log'), env.SSHDECK_TEST_SHOTS);
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    };
  `);
  const run = (out, file, log) => spawnSync(process.execPath,
    ['-r', hook, path.join(__dirname, 'gui-smoke.js'), path.join(root, out), file, '--app', 'fake'],
    { encoding: 'utf8', env: { ...process.env, SSHDECK_SMOKE_BIG: '1', SSHDECK_TEST_SHOTS: log }, timeout: 15000 });

  const bad = run('bad', steps, 'result\r\nconsole.error: REGRESSION aux-window-one\r\nREGRESSION aux-window-two\n');
  assert.equal(bad.status, 1, bad.stderr || bad.error?.message);
  assert.match(bad.stdout, /app exit=0/);
  assert.match(bad.stderr, /REGRESSION 汇总（2 条）\r?\nconsole.error: REGRESSION aux-window-one\r?\nREGRESSION aux-window-two/);

  const good = run('good', steps, 'clean\n');
  assert.equal(good.status, 0, good.stderr || good.error?.message);
  assert.equal(good.stderr, '');

  const missing = run('missing', realSteps, '');
  assert.equal(missing.status, 1, missing.stderr || missing.error?.message);
  assert.equal(missing.stderr.trim(), 'REGRESSION 此步骤需要 --exec-real');
  assert.equal(fs.existsSync(path.join(root, 'missing', 'profile')), false);
});
