// @ts-check
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const FILE_NAME = /^clip-\d{8}-\d{6}(?:-[a-f0-9]{4,12})?\.png$/;
const WINDOWS_DIR = /^\/?[A-Za-z]:\//;
const TTL = 60 * 1000;
const CONFLICT = '图片文件名已存在';
const UPDATE = '请更新远程后台后再上传剪贴板图片';

function checkDestination({ target, hostId, remoteDir, name }) {
  if (typeof name !== 'string' || FILE_NAME.exec(name)?.[0] !== name ||
      typeof target !== 'string' || !target || target.length > 64 ||
      typeof hostId !== 'string' || !hostId || hostId.length > 64 ||
      typeof remoteDir !== 'string' || remoteDir.length > 4096 ||
      !(remoteDir.startsWith('/') || WINDOWS_DIR.test(remoteDir)) || /[\p{Cc}\\]/u.test(remoteDir) ||
      remoteDir.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new Error('图片上传目标无效');
  }
}

function createClipboardImages({ clipboard, core, enabled, activeSession }) {
  const captures = new Map();
  const uploads = new Map();

  function retire(sender) {
    const capture = captures.get(sender);
    if (!capture) return;
    captures.delete(sender);
    clearTimeout(capture.timer);
    sender.removeListener('destroyed', capture.retire);
    sender.removeListener('render-process-gone', capture.retire);
    capture.png.fill(0);
  }

  function read(sender) {
    retire(sender);
    if (!enabled() || clipboard.readText() !== '' || sender.isDestroyed()) return null;
    const image = clipboard.readImage();
    if (image.isEmpty()) return null;
    const png = image.toPNG();
    if (png.length > MAX_IMAGE_BYTES) throw new Error('剪贴板图片超过 10 MiB');
    if (!png.length) return null;
    const { width, height } = image.getSize();
    const id = randomUUID();
    const end = () => retire(sender);
    const timer = setTimeout(end, TTL).unref();
    captures.set(sender, { id, png, width, height, timer, retire: end, continueSession: activeSession(), claimed: false });
    sender.once('destroyed', end);
    sender.once('render-process-gone', end);
    return { id, width, height, bytes: png.length };
  }

  function clean(upload) {
    if (upload.file) { try { fs.unlinkSync(upload.file); } catch {} }
    if (upload.dir) { try { fs.rmdirSync(upload.dir); } catch {} }
  }

  async function upload(sender, args = {}) {
    checkDestination(args);
    const { id, target, hostId, remoteDir, name } = args;
    const capture = captures.get(sender);
    function assertCurrent() {
      if (!enabled() || !capture || capture.id !== id || capture.claimed || captures.get(sender) !== capture || sender.isDestroyed()) {
        throw new Error('剪贴板图片已失效，请重新粘贴');
      }
      capture.continueSession();
    }
    assertCurrent();
    const local = target === 'local';
    const listing = await (local ? core.call('sftp.list', { hostId, path: remoteDir }, 30000)
      : core.call('remote.call', { id: target, method: 'sftp.list', params: { hostId, path: remoteDir } }, 30000));
    assertCurrent();
    if (!Array.isArray(listing?.entries)) throw new Error('无法检查图片上传目录');
    const canonical = typeof listing.path === 'string' ? listing.path : remoteDir;
    const windows = WINDOWS_DIR.test(canonical) || WINDOWS_DIR.test(remoteDir);
    const compare = (value) => windows ? value.toLowerCase() : value;
    const occupied = listing.entries.some((entry) => typeof entry.name === 'string' && compare(entry.name) === compare(name));
    const key = JSON.stringify([target, hostId, compare(canonical.replace(/\/+$/, '')), compare(name)]);
    if (occupied || uploads.has(key)) throw new Error(CONFLICT);

    capture.claimed = true;
    clearTimeout(capture.timer);
    let retry = false;
    const task = { dir: '', file: '', jobId: '', cancelled: false, cancel: null };
    task.cancel = () => {
      if (task.cancelled) return;
      task.cancelled = true;
      if (task.jobId) core.call('sftp.cancel', { id: task.jobId }).catch(() => {});
      clean(task);
    };
    uploads.set(key, task);
    sender.once('destroyed', task.cancel);
    sender.once('render-process-gone', task.cancel);
    try {
      task.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshdeck-clip-'));
      task.file = path.join(task.dir, name);
      fs.writeFileSync(task.file, capture.png, { mode: 0o600, flag: 'wx' });
      capture.png.fill(0);
      const params = { hostId, paths: [task.file], remoteDir, noClobber: true };
      const result = await (local ? core.call('sftp.upload', params) : core.call('remote.relayUpload', { id: target, ...params }));
      task.jobId = result.id;
      if (task.cancelled) core.call('sftp.cancel', { id: task.jobId }).catch(() => {});
      const outcome = await core.call('xfer.waitResult', { id: task.jobId }, 15 * 60 * 1000);
      capture.continueSession();
      if (outcome.conflict && !task.cancelled && captures.get(sender) === capture && enabled()) {
        capture.png = fs.readFileSync(task.file);
        capture.claimed = false;
        capture.timer = setTimeout(capture.retire, TTL).unref();
        retry = true;
        throw new Error(CONFLICT);
      }
      if (outcome.status !== 'done' || task.cancelled) throw new Error('上传未完成');
      return { width: capture.width, height: capture.height };
    } catch (error) {
      if (retry || error.message === UPDATE) throw error;
      task.cancel();
      throw new Error('图片上传失败');
    } finally {
      if (!retry && captures.get(sender) === capture) retire(sender);
      sender.removeListener('destroyed', task.cancel);
      sender.removeListener('render-process-gone', task.cancel);
      clean(task);
      uploads.delete(key);
    }
  }

  function clear() {
    for (const sender of captures.keys()) retire(sender);
    for (const task of uploads.values()) task.cancel();
  }
  return { read, upload, clear };
}

module.exports = { createClipboardImages };
