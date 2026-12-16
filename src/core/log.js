'use strict';
const fs = require('fs');
const path = require('path');

const MAX_FILE = 1024 * 1024;
const RING = 400;
let file = null;
let written = 0;
const ring = [];
const listeners = new Set();

function init(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, 'core.log');
    try { if (fs.statSync(file).size > MAX_FILE) fs.renameSync(file, file + '.1'); } catch {}
  } catch { file = null; }
}

function fmt(a) {
  if (a instanceof Error) return a.message;
  if (typeof a === 'string') return a;
  try { return JSON.stringify(a); } catch { return String(a); }
}

function write(level, args) {
  const entry = { t: Date.now(), level, msg: args.map(fmt).join(' ') };
  ring.push(entry);
  if (ring.length > RING) ring.shift();
  for (const fn of listeners) { try { fn(entry); } catch {} }
  const line = `${new Date(entry.t).toISOString()} [${level}] ${entry.msg}\n`;
  if (!file) { process.stderr.write(line); return; }
  written += line.length;
  if (written > MAX_FILE) {
    written = 0;
    try { fs.renameSync(file, file + '.1'); } catch {}
  }
  fs.appendFile(file, line, () => {});
}

module.exports = {
  init,
  info: (...a) => write('info', a),
  warn: (...a) => write('warn', a),
  error: (...a) => write('error', a),
  recent: () => ring.slice(),
  onEntry: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
};
