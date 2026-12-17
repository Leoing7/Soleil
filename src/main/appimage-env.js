// @ts-check
'use strict';

// An AppImage starts Soleil with its own folders in front of PATH, LD_LIBRARY_PATH and the XDG data
// folders. Programs that Soleil starts (FreeRDP, editors, the user's own tools) must not pick up the
// AppImage's copies of their libraries, so those entries are taken out again at startup. Electron
// itself does not need them: its libraries sit next to the executable.
const VARS = ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR'];

/** @param {Record<string, string | undefined>} env */
function hostEnv(env) {
  const root = env.APPDIR;
  if (!env.APPIMAGE || !root || !root.startsWith('/')) return { ...env };
  const prefix = root.endsWith('/') ? root : root + '/';
  const inside = (/** @type {string} */ dir) => dir === root || dir.startsWith(prefix);
  const out = { ...env };
  for (const name of VARS) {
    const value = out[name];
    if (value === undefined) continue;
    const kept = value.split(':').filter((dir) => dir && !inside(dir));
    if (kept.length) out[name] = kept.join(':');
    else delete out[name];
  }
  return out;
}

/** @param {Record<string, string | undefined>} [env] */
function restoreHostEnv(env = process.env) {
  const clean = hostEnv(env);
  for (const name of VARS) {
    if (clean[name] === undefined) delete env[name];
    else env[name] = clean[name];
  }
}

module.exports = { hostEnv, restoreHostEnv };
