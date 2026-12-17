'use strict';
const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const src = path.resolve(__dirname, '../src');
const desktopOnly = new Map([
  ['shared/ssh-edit.js', 'Only the desktop and persistent core load the primary SSH editor.'],
  ['shared/host-batch.js', 'The desktop batch-entry parser is loaded lazily by ConfigStore.batchHosts; Android exposes individual entry and portable import.'],
]);
const needsIcu = /\\[pP]\{|\bIntl\b/g;

function* modules(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, item.name);
    if (item.isDirectory()) yield* modules(file);
    else if (item.isFile() && file.endsWith('.js')) yield file;
  }
}

test('packaged core and shared modules avoid ICU-dependent syntax and APIs', () => {
  const findings = [];
  for (const folder of ['core', 'shared']) {
    for (const file of modules(path.join(src, folder))) {
      const relative = path.relative(src, file).split(path.sep).join('/');
      if (desktopOnly.has(relative)) continue;
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(needsIcu)) {
        const line = source.slice(0, match.index).split('\n').length;
        findings.push(relative + ':' + line + ' ' + match[0]);
      }
    }
  }
  // rexec also tries TextDecoder for GB18030 inside try/catch, then falls back to UTF-8.
  assert.deepEqual(findings, [], 'The Android Node distribution is built without ICU');
});

test('the Android core entry dependencies leave desktop-only modules unloaded', () => {
  require('../src/core/engine');
  require('../src/shared/configstore');
  for (const [relative, reason] of desktopOnly) {
    const resolved = require.resolve(path.join(src, relative));
    assert.equal(require.cache[resolved], undefined, reason);
  }
});
