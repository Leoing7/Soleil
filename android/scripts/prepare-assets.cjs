'use strict';
const fs = require('node:fs');
const path = require('node:path');

const repo = path.resolve(__dirname, '..', '..');
const destination = path.resolve(process.argv[2]);
const lock = require('../../package-lock.json').packages;
const seen = new Set();
const asset = (...parts) => path.join(destination, ...parts);
const copy = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
};

function copyModuleFiles(from, to) {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const { name } = entry;
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const input = path.join(from, name);
    const output = path.join(to, name);
    if (entry.isDirectory()) copyModuleFiles(input, output);
    else if (entry.isFile() && (/\.(?:[cm]?js|json)$/.test(name) || /^LICEN[CS]E/i.test(name))) copy(input, output);
  }
}

function stageDependency(name, from = repo) {
  let installed;
  for (let parent = from; parent.startsWith(repo); parent = path.dirname(parent)) {
    const candidate = path.join(parent, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) { installed = candidate; break; }
    if (parent === repo) break;
  }
  if (!installed) throw new Error('Missing npm dependency: ' + name);
  const relative = path.relative(repo, installed);
  if (seen.has(relative)) return;
  seen.add(relative);
  const manifest = require(path.join(installed, 'package.json'));
  if ((lock[relative]?.version !== manifest.version) || name === 'cpu-features') {
    throw new Error('Unexpected Android dependency: ' + name);
  }
  copyModuleFiles(installed, asset('runtime', relative));
  for (const dependency of Object.keys(manifest.dependencies || {})) stageDependency(dependency, installed);
}

for (const folder of ['core', 'shared']) {
  const source = path.join(repo, 'src', folder);
  for (const file of fs.readdirSync(source)) {
    if (file.endsWith('.js')) copy(path.join(source, file), asset('runtime', 'src', folder, file));
  }
}
copy(path.join(repo, 'src/main/portable.js'), asset('runtime', 'src', 'main', 'portable.js'));
for (const name of ['ssh2', 'tar']) stageDependency(name);

const { stageWeb } = require('../../mobile/scripts/sync-web.cjs');
stageWeb(process.argv[3] ? path.resolve(process.argv[3]) : asset('web'));
