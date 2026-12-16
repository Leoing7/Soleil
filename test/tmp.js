'use strict';
// Temporary folders for tests. They are removed when the process exits after a passing run, and
// kept (with their paths printed) after a failure so the logs inside can be read.
// SSHDECK_KEEP_TMP=1 keeps them always.
const fs = require('fs');
const os = require('os');
const path = require('path');

const dirs = [];

function cleanup(code) {
  // registered on first use, so a test's own exit handler that sets process.exitCode runs first
  if (code || process.exitCode || process.env.SSHDECK_KEEP_TMP) {
    console.log(`temporary files kept: ${dirs.join(' ')}`);
    return;
  }
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch (e) { console.log(`could not remove ${d}: ${e.message}`); }
  }
}

function mkTmp(prefix, parent = os.tmpdir()) {
  const d = fs.mkdtempSync(path.join(parent, `sshdeck-${prefix}-`));
  if (!dirs.length) process.on('exit', cleanup);
  dirs.push(d);
  return d;
}

module.exports = { mkTmp };
