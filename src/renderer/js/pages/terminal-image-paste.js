// @ts-check
import { S, coreFor, featuresOf } from '../store.js';
import { errMsg, toast } from '../ui.js';
import { join } from './files-path.js';
import { readClipboardText } from './terminal-clipboard.js';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DRIVE_PATH = /^\/?[A-Za-z]:(?:\/|$)/;
const CONTROLS = /\p{Cc}/u;
const CONFLICT = '图片文件名已存在';

/** @param {unknown} value */
export function validateImagePasteDir(value) {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || value.length > 512 || /[\p{Cc}\\<>:"|?*]/u.test(value)) throw new Error('图片上传子目录无效');
  const dir = value.trim();
  if (dir && dir.split('/').some((part) => !part || part.startsWith(' ') || /[. ]$/.test(part))) {
    throw new Error('图片上传目录须为相对子目录，不能包含 . 或 .. 路径段');
  }
  return dir;
}

/** @param {Date} [date] @param {string} [suffix] */
export function clipboardImageName(date = new Date(), suffix = '') {
  const pad = (/** @type {number} */ number) => String(number).padStart(2, '0');
  const day = String(date.getFullYear()).padStart(4, '0') + pad(date.getMonth() + 1) + pad(date.getDate());
  const time = pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds());
  const name = `clip-${day}-${time}${suffix ? '-' + suffix : ''}.png`;
  if (!/^clip-\d{8}-\d{6}(?:-[a-f0-9]{4,12})?\.png$/.test(name)) throw new Error('图片文件名无效');
  return name;
}

function randomSuffix() {
  return Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** @param {unknown} path @returns {path is string} */
function absoluteRemotePath(path) {
  return typeof path === 'string' && (path.startsWith('/') || /^[A-Za-z]:\//.test(path)) && !CONTROLS.test(path)
    && !path.split('/').some((part) => part === '.' || part === '..');
}

/** @param {string} path */
export function quoteImagePath(path) {
  if (!absoluteRemotePath(path) || DRIVE_PATH.test(path)) throw new Error('无法安全插入图片路径');
  return "'" + path.replaceAll("'", "'\\''") + "'";
}

/** @typedef {{ target: string, hostId: string, sid: string | null, status: string, container?: unknown }} Pane */
/** @typedef {{ isCurrent: () => boolean, directory?: string, onUploaded?: () => void }} PasteOptions */
/** @typedef {(method: string, args: { path: string }) => Promise<any>} PathCall */

/** @param {PathCall} call @param {string} path */
async function pathExists(call, path) {
  try {
    await call('sftp.stat', { path });
    return true;
  } catch (error) {
    const message = errMsg(error);
    if (/链接目标不存在$/.test(message)) return true;
    if (error?.code === 'ENOENT' || error?.code === 2 || /(?:：不存在|: (?:No such file(?: or directory)?|File not found))$/i.test(message)) return false;
    throw error;
  }
}

/** @param {PathCall} call @param {string} path */
async function ensureDirectory(call, path) {
  try { await call('sftp.mkdir', { path }); }
  catch (error) {
    const result = await call('sftp.stat', { path }).catch(() => null);
    if (result?.type !== 'd') throw error;
  }
}

/** @param {Pane} pane @param {PasteOptions} options */
export async function pasteClipboardImage(pane, { isCurrent, directory, onUploaded }) {
  const { target, hostId, sid, container } = pane;
  const selectedTarget = S.target;
  const settings = () => S.local.cfg?.settings?.terminal;
  const current = () => !!sid && pane.status === 'open' && pane.sid === sid && pane.target === target && pane.hostId === hostId
    && pane.container === container && S.target === selectedTarget && settings()?.imagePaste !== false && isCurrent();
  if (!current()) return false;
  // The pane's guard has already checked plain text. The drawer has its own paste entry points.
  const inDrawer = directory !== undefined;
  if (inDrawer && (await readClipboardText() || !current())) return false;
  const subdir = inDrawer ? '' : validateImagePasteDir(settings()?.imagePasteDir);
  const date = new Date();
  const image = await window.deck.invoke('clip:readImage');
  if (!image || !current()) return false;
  if (image.bytes > MAX_IMAGE_BYTES) throw new Error('剪贴板图片超过 10 MiB');

  const call = (/** @type {string} */ method, /** @type {object} */ args) => coreFor(target, method, { hostId, ...args });
  const available = featuresOf(target);
  let remoteDir = directory;
  if (!inDrawer) {
    if (!container && (!available || available.includes('term.v4'))) {
      const cwd = await coreFor(target, 'term.cwd', { sid }).catch(() => null);
      if (!current()) return false;
      if (absoluteRemotePath(cwd?.path)) remoteDir = cwd.path;
    }
    if (!remoteDir) remoteDir = await call('sftp.home', {});
  }
  if (!current()) return false;
  if (!absoluteRemotePath(remoteDir)) throw new Error('无法获取有效的图片上传目录');
  for (const part of subdir ? subdir.split('/') : []) {
    remoteDir = join(remoteDir, part);
    await ensureDirectory(call, remoteDir);
    if (!current()) return false;
  }

  for (let attempt = 0; attempt < 5 && current(); attempt++) {
    const name = clipboardImageName(date, attempt ? randomSuffix() : '');
    const path = join(remoteDir, name);
    if (await pathExists(call, path)) continue;
    if (!current()) return false;
    let uploaded;
    try {
      uploaded = await window.deck.invoke('clip:uploadImage', { id: image.id, target, hostId, remoteDir, name });
    } catch (error) {
      if (errMsg(error) === CONFLICT) continue;
      throw error;
    }
    if (!current()) return false;
    const message = `已上传截图到 ${path}（${uploaded.width}×${uploaded.height}）`;
    if (!inDrawer && !container && !DRIVE_PATH.test(path)) {
      try { await coreFor(target, 'term.write', { sid, data: quoteImagePath(path), source: 'snippet' }); }
      catch (error) {
        if (current()) toast(`${message}。插入路径失败（${errMsg(error)}）`, 'error');
        return false;
      }
    }
    if (!current()) return false;
    const detail = inDrawer ? '' : container ? '。文件已保存到容器所在主机，可在目录抽屉中查看。'
      : DRIVE_PATH.test(path) ? '。请在 Windows 终端中输入该路径。' : '';
    toast(message + detail, 'ok');
    onUploaded?.();
    return true;
  }
  if (current()) throw new Error('图片文件名冲突，请重新粘贴');
  return false;
}
