'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { startAndroidFixture } = require('./android-fixture.cjs');

const taskId = '20261120-120000-test';
const service = 'deck-fixture.service';
const container = 'deck-fixture';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yK3sAAAAASUVORK5CYII=';
const b64 = (v) => Buffer.from(v).toString('base64');

async function companionFixture() {
  const calls = { taskRunning: true, serviceRunning: true, containerRunning: true, logStreams: 0, tmux: 0 };
  let jobLog = 'fixture task log\n';
  const follow = (ch, prefix) => {
    // ssh2 emits server-channel close after the readable side has drained.
    ch.resume();
    calls.logStreams++;
    let n = 0;
    const tick = () => ch.write(prefix + ' ' + (++n) + '\n');
    tick();
    const interval = setInterval(tick, 350);
    interval.unref();
    ch.on('close', () => { clearInterval(interval); calls.logStreams--; });
  };
  function extraExec(ch, raw, shell) {
    const tail = /"\$1" \| base64 -d\)"' sh ([A-Za-z0-9+/=]+)$/.exec(raw);
    const script = tail ? Buffer.from(tail[1], 'base64').toString('utf8') : raw;
    const replied = (stdout = '') => { ch.write(stdout); ch.exit(0); ch.end(); return true; };
    if (/^echo [a-zA-Z0-9_-]+$/.test(script)) return replied(script.slice(5) + '\n');
    if (script.includes('tmux has-session')) return replied('EXISTS\n');
    if (/^tmux new-session/.test(script)) { calls.tmux++; shell(ch); return true; }
    if (script.includes('.ssh-deck-jobs')) {
      if (script.includes('for d in')) {
        const row = [taskId, b64('deck-fixture-job'), 1795147200, '', calls.taskRunning ? '' : '-1', 4242, Number(calls.taskRunning),
          Buffer.byteLength(jobLog), b64('echo fixture'), b64('/home/tester')];
        return replied('J ' + row.join('\t') + '\n');
      }
      if (script.includes('tail -c')) return replied('SIZE ' + Buffer.byteLength(jobLog) + '\nDATA ' + b64(jobLog) + '\n');
      if (script.includes('STOPPED')) { calls.taskRunning = false; return replied('STOPPED\n'); }
    }
    const tag = /echo "@@([\da-f]+) bin \$D"/.exec(script)?.[1];
    if (tag) {
      const marker = '@@' + tag;
      const part = (section, text) => marker + ' sec ' + section + '\n' + text + '\n' + marker + ' rc ' + section + ' 0\n';
      let response = marker + ' bin docker\n';
      if (script.includes('sec ps')) {
        response += part('ver', 'Docker version 28.0.0') + part('ps', JSON.stringify({
          ID: container, Names: container, Image: 'fixture:1', State: calls.containerRunning ? 'running' : 'exited',
          Status: calls.containerRunning ? 'Up 3 minutes' : 'Exited (0)',
        }));
      } else {
        const verb = /sec act "\$D" (start|stop|restart) /.exec(script)?.[1];
        if (verb) calls.containerRunning = verb !== 'stop';
        response += part('act', container);
      }
      return replied(response);
    }
    if (script.includes(' logs -f ')) { follow(ch, 'fixture container log'); return true; }
    if (script.includes('journalctl') && script.includes(' -f ')) { follow(ch, 'fixture service log'); return true; }
    if (script.includes('sudo -k -n true')) return replied('RC 0\n');
    if (script.includes('journalctl')) return replied();
    if (script.includes('systemctl') && script.includes('show --property=Version')) return replied('257\n');
    if (script.includes('systemctl') && script.includes('list-units ')) return replied(service +
      (calls.serviceRunning ? ' loaded active running' : ' loaded inactive dead') + ' Soleil fixture\n');
    if (script.includes('systemctl') && script.includes('list-unit-files')) return replied(service + ' enabled\n');
    if (script.includes('systemctl') && script.includes('show --property=Id')) return replied('Id=' + service +
      '\nActiveEnterTimestamp=Thu 2026-11-19 12:00:00 UTC\nDescription=Soleil fixture\n');
    if (script.includes('systemctl --user')) {
      const verb = /systemctl --user (start|stop|restart) /.exec(script)?.[1];
      if (verb) { calls.serviceRunning = verb !== 'stop'; return replied(); }
    }
    if (script === "sh -c 'date +%s'") return replied('1795147200\n');
    return false;
  }
  const base = await startAndroidFixture({ sftp: true, jump: true, extraExec });
  const home = path.join(base.sshd.sftpRoot, base.sshd.home);
  const textName = 'fixture-text-' + process.pid + '.txt';
  fs.writeFileSync(path.join(home, 'fixture-image.png'), Buffer.from(png, 'base64'));
  fs.writeFileSync(path.join(home, textName), 'stage B transfer fixture\n');
  return { ...base, home, textName, calls, jobLog: (line) => { jobLog += line + '\n'; } };
}

module.exports = { companionFixture, taskId };
