// @ts-check
'use strict';
const { randomBytes } = require('node:crypto');
const { Notebook } = require('../src/shared/notebook');
const { RAW } = require('../src/shared/configstore');
const { trafficPort } = require('./v050-smoke-fixtures');

function v070SshFixture() {
  return {
    exec(stream, command) {
      if (command === 'echo SDPOSIX' || command === 'uname -s') {
        stream.write(command === 'uname -s' ? 'Linux\n' : 'SDPOSIX\n');
        stream.exit(0);
        stream.end();
        return true;
      }
      if (!command.includes('@@S ') || !command.includes('@@E')) return false;
      let t = Math.floor(Date.now() / 1000);
      let n = 0;
      const sample = () => {
        n += 100;
        stream.write([
          '@@S ' + t++, '@@stat', `cpu  ${n} 4 20 ${n * 5} 0 0 0 0`,
          '@@mem', 'MemTotal: 8388608 kB', 'MemAvailable: 5500000 kB',
          '@@net', `eth0: ${n * 4096} 0 0 0 0 0 0 0 ${n * 1024}`,
          '@@load', '0.20 0.24 0.31', '@@up', '142000.00 0',
          '@@df', 'Filesystem Type 1024-blocks Used Available Capacity Mounted on', '/dev/fixture ext4 41943040 10485760 31457280 25% /',
          '@@gpu', '0,GPU-fixture,测试 GPU,18,768,4096,49,28,100',
          '@@ps', '311 tester 3.1 0.6 62000 worker-fixture', '410 audit 1.2 0.4 41900 storage-fixture',
          '@@psm', '311 tester 3.1 0.6 62000 worker-fixture', '410 audit 1.2 0.4 41900 storage-fixture',
          '@@E', '',
        ].join('\n'));
      };
      const timer = setInterval(sample, 450).unref();
      stream.once('close', () => clearInterval(timer));
      sample();
      return true;
    },
  };
}

async function seedV070(config, profile) {
  const [first, , second] = config.hosts;
  Object.assign(first, { auth: 'auto', agentPath: 'none', keyPath: '~/.ssh/id_ed25519', env: 'dev' });
  Object.assign(second, { jumpHostId: first.id, env: 'staging' });
  config.tunnels[1].hostId = second.id;
  config.tunnels[1].bindPort = await trafficPort();
  config.tunnels.push({ id: 'test-pac', name: '实验室 PAC 代理', group: '测试', type: 'dynamic',
    hostId: second.id, bindHost: '127.0.0.1', bindPort: await trafficPort(),
    pacMode: 'include', pacRules: ['*.lab.internal', '10.0.0.0/8'], autoStart: false });
  config.settings.ui = { theme: 'dark' };
  config.settings.mcp = { enabled: true, port: await trafficPort(), requireKey: true, level: 'full', confirm: true, lan: false, trustMinutes: 10 };
  const notebook = new Notebook(profile, RAW);
  notebook.save({ kind: 'note', title: '巡检记录', text: '# 访问检查\n\n- 核对 **连接状态**\n- 查看测试进程\n\n> 回环环境\n\n```sh\necho ready\n```' });
  notebook.save({ kind: 'cmd', title: '选择测试环境', text: 'echo {{环境|测试,预览=预览}}' });
  return 'raw:' + Buffer.from(randomBytes(32).toString('hex')).toString('base64');
}

module.exports = { v070SshFixture, seedV070 };
