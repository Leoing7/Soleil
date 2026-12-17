'use strict';
// macOS: every Electron app ships the same main-executable LC_UUID, and local-network privacy
// keys its decision partly on that UUID, so ad-hoc builds never got the "allow local network"
// prompt. Give our executable its own stable UUID (derived from the appId), then ad-hoc sign.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

function patchUuid(exe, seed) {
  const buf = fs.readFileSync(exe);
  if (buf.readUInt32LE(0) !== 0xfeedfacf) throw new Error(`${exe}: expected a thin 64-bit Mach-O`);
  const ncmds = buf.readUInt32LE(16);
  let off = 32;
  for (let i = 0; i < ncmds; i++) {
    const cmd = buf.readUInt32LE(off);
    const size = buf.readUInt32LE(off + 4);
    if (cmd === 0x1b) { // LC_UUID
      const u = crypto.createHash('sha256').update(seed).digest().subarray(0, 16);
      u[6] = (u[6] & 0x0f) | 0x50;
      u[8] = (u[8] & 0x3f) | 0x80;
      u.copy(buf, off + 8);
      fs.writeFileSync(exe, buf);
      return u.toString('hex');
    }
    off += size;
  }
  throw new Error(`${exe}: no LC_UUID`);
}

exports.default = async (ctx) => {
  if (ctx.electronPlatformName !== 'darwin') return;
  const name = ctx.packager.appInfo.productFilename;
  const appPath = path.join(ctx.appOutDir, `${name}.app`);
  const uuid = patchUuid(path.join(appPath, 'Contents', 'MacOS', name), ctx.packager.appInfo.id);
  console.log(`  • LC_UUID -> ${uuid}`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
};
