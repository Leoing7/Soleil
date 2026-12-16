'use strict';
// Real memory use the way Activity Monitor counts it (phys_footprint). Electron processes map a
// large shared framework, so RSS overstates them by ~50 MB each. macOS only; null elsewhere.
const { execFile } = require('child_process');

function footprints(pids) {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin' || !pids.length) { resolve(null); return; }
    execFile('/usr/bin/footprint', ['-f', 'bytes', ...pids.map(String)], { timeout: 3000 }, (err, out) => {
      if (!out) { resolve(null); return; }
      const map = {};
      const re = /\[(\d+)\]: \d+-bit\s+Footprint: (\d+) B/g;
      let m;
      while ((m = re.exec(out))) map[m[1]] = +m[2];
      resolve(map);
    });
  });
}

module.exports = { footprints };
