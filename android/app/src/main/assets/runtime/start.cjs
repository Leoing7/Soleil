'use strict';
try {
  require('./boot.cjs');
} catch {
  // Node runs once per process. Let the Java side show a recoverable restart screen.
  process.stderr.write('Android SSH core could not start\n');
  process.exitCode = 1;
}
