'use strict';

const { remotePathInfo } = require('./file-integrity');
const { detect, win } = require('./shellfs');
const { shScript, shq, psScript, psq } = require('./rexec');

// MCP previews authorize named ordinary files. Never remove a replacement directory recursively.
async function deletePreviewFile(backend, conn, target, expected, version, check) {
  const item = await remotePathInfo(backend, conn, target);
  if (item?.type !== 'f' || JSON.stringify(await version()) !== JSON.stringify(expected.mark)) {
    throw new Error('待删除文件已变化，请重新预览：' + target);
  }
  check?.();
  if (backend.via === 'sftp') {
    const sftp = await conn.sftp();
    await new Promise((resolve, reject) => sftp.unlink(target, (err) => err ? reject(err) : resolve()));
    return;
  }
  const windows = await detect(conn) === 'windows';
  const cmd = windows ? psScript('[IO.File]::Delete(' + psq(win(target)) + ')') : shScript('unlink ' + shq(target));
  const result = await conn.exec(cmd, { timeoutMs: 15000, maxBytes: 4096 });
  if (result.code !== 0 || result.signal || result.timedOut || result.truncated) throw new Error('无法删除已预览的文件：' + target);
}

module.exports = { deletePreviewFile };
