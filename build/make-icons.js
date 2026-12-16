// Render the app / tray icons with Electron's own Chromium. Run: npx electron build/make-icons.js
// Sources in build/icon-src (rendered from the Soleil SVG masters): app-1024.png is the full icon,
// app-small-1024.png the simplified one used at 32 px and below, tray-72.png a black template tinted per platform.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function writeIco(entries, outPath) {
  // ICO header: reserved(2)=0, type(2)=1 (icon), count(2)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  let offset = 6 + entries.length * 16;
  const dir = [];
  const bodies = [];
  for (const { size, png } of entries) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0); // width (0 = 256)
    entry.writeUInt8(size >= 256 ? 0 : size, 1); // height (0 = 256)
    entry.writeUInt8(0, 2); // color palette
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8); // byte size
    entry.writeUInt32LE(offset, 12); // data offset
    dir.push(entry);
    bodies.push(png);
    offset += png.length;
  }
  fs.writeFileSync(outPath, Buffer.concat([header, ...dir, ...bodies]));
}

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 200, height: 200 });
  await win.loadURL('about:blank');
  const root = path.join(__dirname, '..');
  const src = (name) => 'data:image/png;base64,' + fs.readFileSync(path.join(root, 'build', 'icon-src', name)).toString('base64');

  // mode 'direct': resize directly; mode 'tint:#rrggbb': paint the alpha mask
  const renderBuffer = async (url, size, mode) => {
    const data = await win.webContents.executeJavaScript(`new Promise((r) => { const i = new Image(); i.onload = () => {
      const c = document.createElement('canvas'); c.width = ${size}; c.height = ${size};
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(i, 0, 0, ${size}, ${size});
      const mode = ${JSON.stringify(mode)};
      if (mode.startsWith('tint:')) {
        const d = g.getImageData(0, 0, ${size}, ${size}); const p = d.data;
        const tint = [1, 3, 5].map((k) => parseInt(mode.slice(5).substr(k, 2), 16));
        for (let k = 0; k < p.length; k += 4) {
          p[k] = tint[0]; p[k + 1] = tint[1]; p[k + 2] = tint[2];
        }
        g.putImageData(d, 0, 0);
      }
      r(c.toDataURL('image/png')); }; i.src = ${JSON.stringify(url)}; })`);
    return Buffer.from(data.split(',')[1], 'base64');
  };

  const render = async (url, size, out, mode) => {
    fs.writeFileSync(out, await renderBuffer(url, size, mode));
  };

  const APP = src('app-1024.png');
  const APP_SMALL = src('app-small-1024.png');
  const appSrc = (size) => (size <= 32 ? APP_SMALL : APP);
  const TRAY = src('tray-72.png');

  await render(APP, 1024, path.join(root, 'build', 'icon.png'), 'direct');
  await render(APP, 256, path.join(root, 'src', 'assets', 'icon.png'), 'direct');

  // Windows .ico with 16/24/32/48/64/256
  const icoEntries = [];
  for (const s of [16, 24, 32, 48, 64, 256]) {
    icoEntries.push({ size: s, png: await renderBuffer(appSrc(s), s, 'direct') });
  }
  writeIco(icoEntries, path.join(root, 'build', 'icon.ico'));

  // macOS template images (black + alpha) at the menu bar's 16 pt, @1x/@2x
  for (const [name, size] of [['trayTemplate.png', 16], ['trayTemplate@2x.png', 32], ['trayActiveTemplate.png', 16], ['trayActiveTemplate@2x.png', 32]]) {
    await render(TRAY, size, path.join(root, 'src', 'assets', name), 'tint:#000000');
  }
  // Windows tray: idle grey, active Soleil blue (readable on light and dark taskbars)
  await render(TRAY, 32, path.join(root, 'src', 'assets', 'tray.png'), 'tint:#8f8d86');
  await render(TRAY, 32, path.join(root, 'src', 'assets', 'tray-active.png'), 'tint:#2D72DE');

  if (process.platform === 'darwin') {
    const set = path.join(root, 'build', 'icon.iconset');
    fs.mkdirSync(set, { recursive: true });
    for (const s of [16, 32, 128, 256, 512]) {
      await render(appSrc(s), s, path.join(set, `icon_${s}x${s}.png`), 'direct');
      await render(appSrc(s * 2), s * 2, path.join(set, `icon_${s}x${s}@2x.png`), 'direct');
    }
    execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(root, 'build', 'icon.icns')]);
    fs.rmSync(set, { recursive: true, force: true });
  }
  console.log('icons written');
  app.quit();
});
