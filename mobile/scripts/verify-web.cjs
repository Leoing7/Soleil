// @ts-check
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const source = path.join(root, 'mobile/web');
const bundlePaths = ['android/app/src/main/assets/web', 'ios/SSHDeckApp/Resources/web'];
const webFiles = fs.readdirSync(source).sort();
for (const name of webFiles) {
  const content = fs.readFileSync(path.join(source, name), 'utf8');
  const literal = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color)\(/i;
  let checked = content;
  if (name === 'base.css') {
    const themes = /^:root(?:\[data-theme="light"\])?\s*\{[^{}]*\}/gm;
    assert.equal(content.match(themes)?.length, 2);
    checked = content.replace(themes, (block) => block.replace(/^\s*--[\w-]+:[^;{}]+;\s*$/gm, ''));
  }
  assert.doesNotMatch(checked, literal, name + ' uses literal colors');
  assert.doesNotMatch(content, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/, name + ' uses unsafe DOM sinks');
  if (name.endsWith('.js')) {
    assert.ok(content.startsWith('// @ts-check\n'), name + ' lacks a type-check header');
    assert.ok(content.trimEnd().split('\n').length <= 600, name + ' exceeds 600 lines');
  }
}
assert.match(fs.readFileSync(path.join(source, 'mobile.css'), 'utf8'), /prefers-reduced-motion: reduce/);

for (const name of webFiles.filter((name) => name.endsWith('.js') || name === 'index.html')) {
  const content = fs.readFileSync(path.join(source, name), 'utf8');
  const links = name === 'index.html' ? /(?:href|src)="([^"]+)"/g : /(?:from |import )'\.\/([^']+)'/g;
  for (const [, reference] of content.matchAll(links)) {
    assert.ok(webFiles.includes(reference) || ['xterm.js', 'addon-fit.js', 'xterm.css', 'markdown-lite.js'].includes(reference),
      name + ' references missing asset ' + reference);
  }
}

const [android, ios] = bundlePaths.map((relative) => path.join(root, relative));
const files = fs.readdirSync(android).sort();
assert.deepEqual(files, fs.readdirSync(ios).sort());
for (const name of files) {
  const androidCopy = fs.readFileSync(path.join(android, name));
  assert.deepEqual(androidCopy, fs.readFileSync(path.join(ios, name)), name + ' differs between bundles');
  if (webFiles.includes(name)) assert.deepEqual(androidCopy, fs.readFileSync(path.join(source, name)), name + ' differs from source');
}
assert.ok(webFiles.every((name) => files.includes(name)));
process.stdout.write('Verified ' + webFiles.length + ' shared sources and ' + files.length + ' identical packaged assets.\n');
