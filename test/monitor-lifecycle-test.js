'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTick } = require('node:timers/promises');
const test = require('node:test');
const { Monitor } = require('../src/core/monitor');

test('a stopped Monitor sampler discards samples already in the SSH channel', async () => {
  const stream = new EventEmitter();
  stream.stderr = new EventEmitter();
  stream.close = () => {};
  const conn = {
    _shellKind: Promise.resolve('posix'),
    exec: async () => ({ stdout: 'Linux' }),
    client: { exec: (_command, cb) => cb(null, stream) },
    unref() {},
  };
  const samples = [];
  const monitor = new Monitor({
    pool: { acquire: async () => conn },
    host: () => ({}),
    emitEvent: (event, sample) => { if (event === 'mon.sample') samples.push(sample); },
  });
  const handle = monitor.watch('fixture', 2);
  await nextTick();
  const sample = Buffer.from('@@S 1\n@@mem\nMemTotal: 100 kB\nMemAvailable: 50 kB\n@@E\n');
  stream.emit('data', sample);
  assert.equal(samples.length, 1);
  monitor.unwatch(handle.id);
  stream.emit('data', sample);
  assert.equal(samples.length, 1);
});
