'use strict';

const NOTEPAD = { alias: 'notepad', name: '记事本', path: 'C:\\Windows\\System32\\notepad.exe', args: '' };
const CALC = { name: '计算器', path: 'C:\\Windows\\System32\\calc.exe', args: '' };
const PAINT = { name: '画图', path: 'C:\\Windows\\System32\\mspaint.exe', args: '', workingDir: 'C:\\Windows' };
const TERMINAL = { name: 'Windows PowerShell', path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: '' };

function send(ch, text = '', code = 0) {
  if (text) ch.write(text);
  ch.exit(code);
  ch.end();
  return true;
}

function sendJson(ch, data) {
  return send(ch, `fake OpenSSH banner\r\n@@RDP_JSON_START@@${JSON.stringify(data)}@@RDP_JSON_END@@\r\n`);
}

function rdpFixture(overrides = {}, { installed = [NOTEPAD, CALC, PAINT, TERMINAL], registered = [NOTEPAD],
  running = [{ pid: 202, processName: 'notepad', title: '工作笔记 - 记事本', path: NOTEPAD.path }] } = {}) {
  const status = { os: 'windows', caption: 'Windows 11 Pro', editionId: 'Professional', build: '26100',
    isAdmin: true, rdpEnabled: true, rdpPort: 3389, serviceStatus: 'Running', allowListDisabled: false, ...overrides };
  const registry = new Map(registered.map((app) => [app.alias, app]));
  const operations = [];
  const fixture = {
    allowForward: ({ destIP }) => destIP === '127.0.0.1',
    exec(ch, script) {
      if (script.trim() === 'echo SDPOSIX') return send(ch, status.os === 'windows' ? '' : 'SDPOSIX\n');
      if (script.includes("'SDWIN'")) return send(ch, 'SDWIN\r\n');
      if (status.os !== 'windows' && script.includes('case "$(uname -s)"')) return sendJson(ch, status);
      const method = /^# Soleil RDP (\w+)$/m.exec(script)?.[1];
      if (!method) return false;
      operations.push({ method, script });
      switch (method) {
        case 'probe': return sendJson(ch, { ...status, registeredCount: registry.size });
        case 'apps': return sendJson(ch, { installed, running, registered: [...registry.values()] });
        case 'configure': {
          const deny = /-Name 'fDenyTSConnections' -Value ([01])/.exec(script)?.[1];
          if (deny !== undefined) status.rdpEnabled = deny === '0';
          if (script.includes('Start-Service -Name TermService')) status.serviceStatus = 'Running';
          const allow = /-Name 'fDisabledAllowList' -Value ([01])/.exec(script)?.[1];
          if (allow !== undefined) status.allowListDisabled = allow === '1';
          break;
        }
        case 'registerApp': {
          const alias = /Join-Path \$applications '([^']+)'/.exec(script)?.[1];
          if (registry.has(alias)) return send(ch, 'ERR 此应用别名已存在\n', 1);
          const read = (name) => new RegExp(`-Name '${name}' -Value '((?:[^']|'')*)' -Type String`)
            .exec(script)?.[1].replaceAll("''", "'") ?? '';
          registry.set(alias, { alias, name: read('Name'), path: read('Path'), args: read('RequiredCommandLine') });
          break;
        }
        case 'unregisterApp': registry.delete(/Join-Path \$applications '([^']+)'/.exec(script)?.[1]); break;
        default: return send(ch, 'ERR Unexpected fake RDP operation\n', 1);
      }
      return send(ch);
    },
  };
  return { fixture, status, registry, operations };
}

module.exports = { rdpFixture, NOTEPAD, CALC, PAINT };
