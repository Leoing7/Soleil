'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');

const web = '../mobile/web/';
globalThis.window = { addEventListener() {} };

test('mobile notebook parameters match desktop enum, default and repeated name semantics', async () => {
  const { paramsOf, fill } = await import(web + 'notebook-parameters.js');
  const text = 'echo {{名称}} {{方向=北}} {{区域|内网,外网=外网}} {{区域}}';
  assert.deepEqual(paramsOf(text), [
    { name: '名称', def: '' },
    { name: '方向', def: '北' },
    { name: '区域', def: '外网', options: ['内网', '外网'] },
  ]);
  assert.equal(fill(text, { 名称: '检查', 区域: '内网' }), 'echo 检查 北 内网 内网');
  assert.equal(fill('{{值|a,a,b=z}} {{__proto__=safe}}', {}), 'a safe');
});

test('production input identifies destructive commands and safe paste removes Enter keys', async () => {
  const { dangerOf, withoutEnter } = await import(web + 'terminal-paste.js');
  for (const text of ['rm -rf /', 'sudo /bin/rm --recursive -- /', 'mkfs.ext4 /dev/test',
    'dd if=fixture of=/dev/test', 'shutdown -h now', 'reboot', 'docker --context fake system prune',
    "psql -c 'DROP DATABASE sample'", 'DROP\nTABLE sample']) assert.ok(dangerOf(text));
  assert.equal(dangerOf('pwd\nprintf hello'), '');
  assert.equal(withoutEnter('pwd\r\nwhoami\n', false), 'pwd whoami');
  assert.equal(withoutEnter('pwd\nwhoami\r\n', true), 'pwd\nwhoami');
  assert.equal(withoutEnter('pwd\x1b[201~\r', true), 'pwd');
});

test('port prefill picks a local socket and handles wildcard IPv4 and IPv6', async () => {
  const { forwardForPort } = await import(web + 'monitor.js');
  const def = forwardForPort('host', { addr: '0.0.0.0', port: 80 }, [{ type: 'dynamic', bindPort: 10080 }]);
  assert.deepEqual(def, {
    type: 'local', hostId: 'host', bindPort: 10081, destHost: '127.0.0.1',
    destPort: 80, name: 'TCP 80', autoStart: false,
  });
  assert.equal(forwardForPort('host', { addr: '::', port: 8080 }).destHost, '::1');
});

test('transfer speed and ETA use a sliding window and expire when progress stalls', async () => {
  const { TransferMetrics } = await import(web + 'transfer-metrics.js');
  const transfer = new TransferMetrics();
  transfer.update(0, 8000, 0);
  transfer.update(2000, 8000, 1000);
  assert.deepEqual(transfer.view(1000), { done: 2000, total: 8000, rate: 2000, eta: 3 });
  transfer.update(4000, 8000, 5500);
  transfer.update(6000, 8000, 6500);
  assert.deepEqual(transfer.view(6500), { done: 6000, total: 8000, rate: 2000, eta: 1 });
  assert.deepEqual(transfer.view(11500), { done: 6000, total: 8000, rate: 0, eta: null });
});
