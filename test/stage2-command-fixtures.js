'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { shq } = require('../src/core/rexec');

function optionsAt(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'options.json'), 'utf8'));
}

function seedWave7(sftpRoot, home, options) {
  const dir = path.join(sftpRoot, 'wave7');
  const bin = path.join(sftpRoot, 'stub-bin');
  const rootHome = path.join(dir, 'root-home');
  const auditFile = path.join(dir, 'audit.jsonl');
  const optionsFile = path.join(dir, 'options.json');
  const userCron = path.join(home, '.crontab');
  const rootCron = path.join(rootHome, '.crontab');
  const { userCron: initialUser, rootCron: initialRoot, sudoPassword, sudoLeavesInput, ...flags } = options;
  for (const name of [dir, bin, rootHome]) fs.mkdirSync(name, { recursive: true, mode: 0o700 });
  fs.writeFileSync(optionsFile, JSON.stringify({ platform: 'Linux', systemd: true, now: 1760000000, offset: '+0530', ...flags }), { mode: 0o600 });
  fs.writeFileSync(auditFile, '', { mode: 0o600 });
  if (initialUser !== null) fs.writeFileSync(userCron, initialUser ?? '0 3 * * * echo nightly fixture\nMAILTO=fixture@example.invalid\n', { mode: 0o600 });
  if (initialRoot !== null) fs.writeFileSync(rootCron, initialRoot ?? '15 4 * * * echo root fixture\n', { mode: 0o600 });
  for (const command of ['systemctl', 'journalctl', 'crontab', 'uname', 'date']) {
    const wrapper = '#!/bin/sh\nexec ' + shq(process.execPath) + ' ' + shq(__filename) + ' ' + command + ' "$@"\n';
    fs.writeFileSync(path.join(bin, command), wrapper, { mode: 0o700 });
  }
  fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/sh
printf '{"command":"sudo","args":[],"elevated":true}\\n' >> "$SSHDECK_W7_AUDIT"
noninteractive=0; read_password=0; root_home=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -k) shift ;;
    -n) noninteractive=1; shift ;;
    -S) read_password=1; shift ;;
    -H) root_home=1; shift ;;
    -p) shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done
case "$1" in true|sh) ;; *) exit 2;; esac
if [ -n "$SSHDECK_W7_SUDO_PASSWORD" ]; then
  if [ "$noninteractive" = 1 ]; then echo "sudo: a password is required" >&2; exit 1; fi
  if [ "$read_password" = 1 ] && { [ "$1" = true ] || [ "$SSHDECK_W7_SUDO_LEAVES" != 1 ]; }; then
    IFS= read -r supplied || exit 1
    [ "$supplied" = "$SSHDECK_W7_SUDO_PASSWORD" ] || exit 1
  fi
fi
export SSHDECK_W7_ELEVATED=1
if [ "$root_home" = 1 ]; then HOME="$SSHDECK_W7_ROOT_HOME"; export HOME; fi
exec "$@"
`, { mode: 0o700 });
  return { dir, auditFile, optionsFile, userCron, rootCron, env: {
    PATH: bin + ':/usr/bin:/bin', TMPDIR: dir, USERPROFILE: home,
    SSHDECK_W7_DIR: dir, SSHDECK_W7_AUDIT: auditFile, SSHDECK_W7_ROOT_HOME: rootHome,
    SSHDECK_W7_USER_HOME: home, SSHDECK_W7_SUDO_PASSWORD: sudoPassword || '', SSHDECK_W7_SUDO_LEAVES: sudoLeavesInput ? '1' : '0',
  } };
}

function readWave7Audit(server) {
  return fs.readFileSync(server.wave7.auditFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

const sysDefaults = [
  { name: 'ssh.service', active: 'active', sub: 'running', state: 'enabled', description: 'SSH fixture' },
  { name: 'queue.service', active: 'failed', sub: 'failed', state: 'disabled', description: 'Queue fixture' },
  { name: 'backup.service', active: 'inactive', sub: 'dead', state: 'disabled', description: 'Backup fixture', unloaded: true },
];
const userDefaults = [
  { name: 'sync.service', active: 'active', sub: 'running', state: 'enabled', description: 'User sync fixture' },
  { name: 'watch.service', active: 'inactive', sub: 'dead', state: 'disabled', description: 'File watcher fixture' },
];
const fail = (info, code = 1) => { process.stderr.write(info + '\n'); process.exitCode = code; };

function systemctl(dir, args, options, elevated) {
  const user = args[0] === '--user';
  const cmd = args[user ? 1 : 0];
  if (!options.systemd) return fail('System has not been booted with systemd as init system (PID 1). Can not operate.');
  if (user && options.userBus === 'missing') return fail('Failed to connect to bus: No medium found');
  if (cmd === 'show' && args.includes('--property=Version')) { console.log('252'); return; }
  const file = path.join(dir, user ? 'user-services.json' : 'system-services.json');
  const services = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : user ? userDefaults : sysDefaults;
  if (cmd === 'list-units') {
    for (const row of services) if (!row.unloaded) console.log([row.name, 'loaded', row.active, row.sub, row.description].join(' '));
    return;
  }
  if (cmd === 'list-unit-files') {
    for (const row of services) console.log(row.name + ' ' + row.state + ' disabled');
    return;
  }
  if (cmd === 'show') {
    const entered = new Date((options.now - 900) * 1000).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
    for (const name of args.slice(args.indexOf('--') + 1)) {
      const row = services.find((r) => r.name === name);
      if (row) console.log('Id=' + name + '\nActiveEnterTimestamp=' + (row.active === 'active' ? entered : '') + '\nDescription=' + row.description + '\n');
    }
    return;
  }
  if (!['start', 'stop', 'restart', 'enable', 'disable'].includes(cmd) || (!user && !elevated)) return fail('Unexpected or unprivileged systemctl invocation');
  const row = services.find((r) => r.name === args[args.indexOf('--') + 1]);
  if (!row || options.actionFailure === cmd) return fail('Fixture service refused ' + cmd);
  if (cmd === 'enable' || cmd === 'disable') row.state = cmd === 'enable' ? 'enabled' : 'disabled';
  else {
    row.active = cmd === 'stop' ? 'inactive' : 'active';
    row.sub = cmd === 'stop' ? 'dead' : 'running';
    row.unloaded = false;
  }
  fs.writeFileSync(file, JSON.stringify(services));
}

function journalctl(args, options, elevated, audit) {
  if (!args.includes('--user') && options.journalDenied && !elevated) {
    if (options.journalDenied === 'hint') { process.stderr.write('Hint: You are currently not seeing messages from other users and the system.\n'); return; }
    return fail('Permission denied');
  }
  if (!args.includes('-f')) return;
  const unit = args[args.indexOf('-u') + 1];
  console.log('journal fixture initial ' + unit);
  setTimeout(() => console.log('journal fixture continued ' + unit), 450);
  const keep = setInterval(() => {}, 1000);
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.once(signal, () => {
    clearInterval(keep);
    audit('journal-exit', []);
    process.exit(0);
  });
}

function crontab(dir, args, options, elevated) {
  const root = args[0] === '-u';
  if (root && (args[1] !== 'root' || !elevated)) return fail('Permission denied');
  const selected = path.join(root ? process.env.SSHDECK_W7_ROOT_HOME : process.env.SSHDECK_W7_USER_HOME, '.crontab');
  const command = args[root ? 2 : 0];
  if (command === '-l') {
    if (options.cronReadFailure) return fail('crontab: permission denied');
    if (!fs.existsSync(selected)) return fail('no crontab for ' + (root ? 'root' : 'tester'));
    process.stdout.write(fs.readFileSync(selected));
    return;
  }
  if (command === '-r') {
    if (fs.existsSync(selected)) fs.unlinkSync(selected);
    return;
  }
  if (command !== '-') return fail('Unexpected crontab invocation');
  const data = fs.readFileSync(0);
  const failure = options.cronFailure;
  if (failure) {
    delete options.cronFailure;
    fs.writeFileSync(path.join(dir, 'options.json'), JSON.stringify(options));
    if (failure === 'external-empty' || failure === 'external-prefix') {
      const external = data.subarray(0, failure === 'external-empty' ? 0 : 10);
      fs.writeFileSync(selected, external, { mode: 0o600 });
      return;
    }
    if (failure === 'partial-empty') fs.writeFileSync(selected, Buffer.alloc(0), { mode: 0o600 });
    if (failure === 'partial') fs.writeFileSync(selected, data.subarray(0, Math.max(1, Math.floor(data.length / 2))), { mode: 0o600 });
    if (failure === 'changed') fs.writeFileSync(selected, data, { mode: 0o600 });
    return fail('Fixture failed to install crontab');
  }
  fs.writeFileSync(selected, data, { mode: 0o600 });
}

function main() {
  const dir = process.env.SSHDECK_W7_DIR;
  if (!dir) throw new Error('isolated fixture directory required');
  const options = optionsAt(dir);
  const [command, ...args] = process.argv.slice(2);
  const elevated = process.env.SSHDECK_W7_ELEVATED === '1';
  const audit = (name, args) => fs.appendFileSync(path.join(dir, 'audit.jsonl'), JSON.stringify({ command: name, args, elevated, pid: process.pid }) + '\n');
  audit(command, args);
  if (command === 'systemctl') systemctl(dir, args, options, elevated);
  else if (command === 'journalctl') journalctl(args, options, elevated, audit);
  else if (command === 'crontab') crontab(dir, args, options, elevated);
  else if (command === 'uname') console.log(options.platform);
  else if (command === 'date') {
    if (args.length === 1 && args[0] === '+%s') console.log(options.now);
    else if (args.length === 1 && args[0] === '+%z') console.log(options.offset);
    else process.stdout.write(require('node:child_process').execFileSync('/bin/date', args));
  } else fail('Unexpected command');
}

if (require.main === module) main();
module.exports = { seedWave7, readWave7Audit };
