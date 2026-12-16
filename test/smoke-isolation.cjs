'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fixtureEd25519 } = require('./v050-smoke-fixtures');

const replaced = new Set(['HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'SSH_AUTH_SOCK', 'ELECTRON_RUN_AS_NODE']);

function sandboxEnv(home, tmp, inherited) {
  const env = Object.fromEntries(Object.entries(inherited).filter(([key]) => !replaced.has(key.toUpperCase())));
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  return { ...env, HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
}

function isolateDriver(out, env = process.env) {
  const scoped = sandboxEnv(path.join(out, 'driver-home'), path.join(out, 'tmp'), env);
  for (const key of Object.keys(env)) if (replaced.has(key.toUpperCase())) delete env[key];
  Object.assign(env, scoped);
}

function prepareProfile(profile, config, { platform = process.platform, inherited = process.env,
  tmp = path.join(profile, 'tmp') } = {}) {
  const home = path.join(profile, 'fixture-home');
  const env = sandboxEnv(home, tmp, inherited);
  if (platform === 'win32') {
    for (const name of ['Downloads', 'Documents', 'Desktop']) fs.mkdirSync(path.join(home, name), { recursive: true });
  }
  const ssh = path.join(home, '.ssh');
  fs.mkdirSync(ssh, { recursive: true, mode: 0o700 });
  const fixtureKey = fixtureEd25519({ comment: 'gui-smoke-fixture' });
  fs.writeFileSync(path.join(ssh, 'id_ed25519'), fixtureKey.private, { mode: 0o600 });
  fs.writeFileSync(path.join(ssh, 'id_ed25519.pub'), fixtureKey.public + '\n', { mode: 0o644 });

  const downloadDir = path.join(profile, 'downloads');
  fs.mkdirSync(downloadDir, { recursive: true });
  const settings = {
    ...config.settings, downloadDir,
    terminal: { ...config.settings.terminal, logDir: path.join(profile, 'term-logs') },
  };
  return { config: { ...config, settings }, env };
}

function launchArgs(appRoot, inspect) {
  return [
    ...(inspect ? ['--inspect=127.0.0.1:0'] : []),
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    ...(appRoot ? [appRoot] : []),
  ];
}

function seedNativeSudo(server) {
  const file = path.join(server.sftpRoot, 'stub-bin', 'sudo');
  fs.writeFileSync(file, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in -k|-n|-S) shift ;; -p) shift 2 ;; --) shift; break ;; *) break ;; esac
done
exec "$@"
`, { mode: 0o755 });
}

module.exports = { isolateDriver, prepareProfile, launchArgs, seedNativeSudo };
