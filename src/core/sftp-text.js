// @ts-check
'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { posix } = require('node:path');
const { serverPlatform, commandOk, shCommand } = require('./admin-host');
const { shq } = require('./rexec');
const { sudoCmd } = require('./shellfs');
const { EDIT_SCRIPT } = require('./sftp-text-posix');

const MAX_TEXT = 512 * 1024;
const CONFLICT_MESSAGE = '远端文件已变更，请重新加载或确认覆盖';
const CONFLICT = 'SFTP_TEXT_CONFLICT';
const NO_ATOMIC = 'SFTP_TEXT_NO_ATOMIC_RENAME';
class InlineTextError extends Error {}
const stale = () => Object.assign(new InlineTextError(CONFLICT_MESSAGE), { code: CONFLICT });
const unsupported = () => Object.assign(new InlineTextError('此主机无法安全替换远端文件'), { code: NO_ATOMIC });
const unsafe = () => new InlineTextError('原地快改仅支持现有的普通文件');
const uncertain = () => new InlineTextError('无法核验保存结果，请重新加载文件');
const unverifiedMetadata = () => new InlineTextError('无法保留远端文件的 ACL 或扩展属性，已停止保存');
const tooLarge = () => new InlineTextError('文件超过 512 KiB');
const invalidText = () => new InlineTextError('文件须使用 UTF-8 纯文本编码');
const revisionOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

function checkPath(hostId, file) {
  if (typeof hostId !== 'string' || !hostId) throw new InlineTextError('主机无效');
  if (typeof file !== 'string' || !file.startsWith('/') || file.length > 4096 || file.includes('\0') ||
      file.endsWith('/') || Buffer.from(file, 'utf8').toString('utf8') !== file ||
      file.split('/').some((part) => part === '..' || part === '.')) throw new InlineTextError('远端文件路径无效');
}

function encode(text) {
  if (typeof text !== 'string' || text.includes('\0')) throw invalidText();
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT) throw tooLarge();
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.toString('utf8') !== text) throw invalidText();
  return bytes;
}

function decode(bytes) {
  if (bytes.length > MAX_TEXT) throw tooLarge();
  const text = bytes.toString('utf8');
  if (text.includes('\0') || !Buffer.from(text, 'utf8').equals(bytes)) throw invalidText();
  return text;
}

function checkExpected({ expectedMtime, expectedSize, expectedRevision, force }) {
  if (force !== true && (!Number.isSafeInteger(expectedMtime) || !Number.isSafeInteger(expectedSize) || expectedSize < 0)) {
    throw new InlineTextError('保存前请重新加载远端文件');
  }
  if (expectedRevision !== undefined && (typeof expectedRevision !== 'string' || !/^[0-9a-f]{64}$/.test(expectedRevision))) {
    throw new InlineTextError('远端文件版本无效');
  }
}

function state(st) { return { mtime: st.mtime, size: st.size }; }

function assertSimpleAttrs(st) {
  if (Object.keys(st.extended || {}).length) throw unverifiedMetadata();
}

function same(a, b) {
  return a.size === b.size && a.mtime === b.mtime && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid;
}

function sftpText(s, request, readHandle) {
  const call = (op, ...args) => request((cb) => s[op](...args, cb));
  const close = (h) => call('close', h);
  const stat = async (file) => {
    const st = await call('lstat', file).catch((err) => { if (err.code === 2) throw stale(); throw unsafe(); });
    if ((st.mode & 0o170000) !== 0o100000 || !Number.isSafeInteger(st.size) || st.size < 0 || !Number.isSafeInteger(st.mtime)) throw unsafe();
    return st;
  };
  const resolve = async (file) => {
    const dir = await call('realpath', posix.dirname(file));
    return [dir, posix.join(dir, posix.basename(file))];
  };
  const snapshot = async (file, before) => {
    if (before.size > MAX_TEXT) throw tooLarge();
    const h = await call('open', file, 'r');
    try {
      if (!same(before, await call('fstat', h))) throw stale();
      const bytes = await readHandle(h, MAX_TEXT);
      if (bytes.length !== before.size || !same(before, await call('fstat', h)) || !same(before, await stat(file))) throw stale();
      return bytes;
    } finally { await close(h).catch(() => {}); }
  };
  const safeErrors = (what, fn) => async (...args) => {
    try { return await fn(...args); }
    catch (err) { if (err instanceof InlineTextError) throw err; throw new InlineTextError(what); }
  };
  return {
    readTextForEdit: safeErrors('无法读取远端文件', async (file) => {
      const [, target] = await resolve(file);
      const before = await stat(target);
      const bytes = await snapshot(target, before);
      return { ...state(before), text: decode(bytes), revision: revisionOf(bytes) };
    }),
    writeTextAtomic: safeErrors('无法保存远端文件，请检查文件和上级目录权限', async (file, bytes, opts) => {
      if (typeof s.ext_openssh_rename !== 'function' || (s._extensions && s._extensions['posix-rename@openssh.com'] !== '1')) throw unsupported();
      const [dir, target] = await resolve(file);
      const before = await stat(target);
      if (opts.force !== true && (before.size !== opts.expectedSize || before.mtime !== opts.expectedMtime)) throw stale();
      if (before.size > MAX_TEXT) throw tooLarge();
      assertSimpleAttrs(before);
      const unchanged = async () => {
        if (opts.force !== true && opts.expectedRevision && revisionOf(await snapshot(target, before)) !== opts.expectedRevision) throw stale();
        const latest = await stat(target);
        if (!same(before, latest)) throw stale();
        assertSimpleAttrs(latest);
      };
      const temp = posix.join(dir, `.sshdeck-edit-${randomBytes(16).toString('hex')}`);
      let h = await call('open', temp, 'wx+', { mode: 0o600 });
      let replaced = false;
      try {
        const tempStat = await call('fstat', h);
        assertSimpleAttrs(tempStat);
        if (!Number.isInteger(tempStat.mode) || (tempStat.mode & 0o077) !== 0) throw unverifiedMetadata();
        if (bytes.length) await call('write', h, bytes, 0, bytes.length, 0);
        const written = await readHandle(h, bytes.length);
        if (!bytes.equals(written)) throw new InlineTextError('无法核验待保存文件');
        await unchanged();
        const attrs = { mode: before.mode & 0o7777 };
        if (Number.isInteger(before.uid) && Number.isInteger(before.gid) && (before.uid !== tempStat.uid || before.gid !== tempStat.gid)) {
          await call('fsetstat', h, { uid: before.uid, gid: before.gid });
        }
        await call('fsetstat', h, attrs);
        if (s._extensions?.['fsync@openssh.com'] === '1') await call('ext_openssh_fsync', h);
        const ready = await call('fstat', h);
        await close(h);
        h = null;
        const candidate = await stat(temp);
        if (!same(ready, candidate)) throw new InlineTextError('无法核验待保存文件');
        assertSimpleAttrs(ready);
        assertSimpleAttrs(candidate);
        if ((ready.mode & 0o7777) !== attrs.mode || ready.uid !== before.uid || ready.gid !== before.gid) throw new InlineTextError('无法保留原文件权限');
        await unchanged();
        await call('ext_openssh_rename', temp, target).catch((err) => {
          if (err.code === 8 || err.message === 'Server does not support this extended request') throw unsupported();
          if (err.code === 'ECONNRESET') throw uncertain();
          throw new InlineTextError('无法替换远端文件');
        });
        replaced = true;
        const after = await stat(target).catch(() => { throw uncertain(); });
        if (!same(ready, after)) throw uncertain();
        return { ...state(after), revision: revisionOf(bytes) };
      } finally {
        if (h !== null) await close(h).catch(() => {});
        if (!replaced) await call('unlink', temp).catch(() => {});
      }
    }),
  };
}

const remoteError = new Map([[21, stale], [22, unsafe], [23, tooLarge], [24, invalidText], [27, uncertain], [28, unsupported], [29, unverifiedMetadata]]);

async function posixText(conn, file, bytes, opts, sudo) {
  const platform = await serverPlatform(conn);
  if (platform !== 'Linux' && platform !== 'Darwin') throw unsupported();
  const writing = bytes !== null;
  const marker = randomBytes(16).toString('hex');
  const args = [Buffer.from(file, 'utf8').toString('base64'), marker, writing ? 'write' : 'read',
    String(bytes?.length || 0), opts.force === true ? '-' : String(opts.expectedMtime ?? '-'), opts.force === true ? '-' : String(opts.expectedSize ?? '-'),
    opts.force === true ? '-' : opts.expectedRevision || '-'];
  const script = `command -v python3 >/dev/null 2>&1 || exit 28; exec python3 -I -c ${shq(EDIT_SCRIPT)} ${args.map(shq).join(' ')}`;
  const prefix = sudo?.pw ? `${sudo.pw}\n` : '';
  const input = writing ? Buffer.concat([Buffer.from(`${prefix}${marker}\n`), bytes]) : prefix ? Buffer.from(prefix) : null;
  const result = await conn.exec(sudo ? sudoCmd(script) : shCommand(script), { input, timeoutMs: 20000, maxBytes: Math.ceil(MAX_TEXT * 4 / 3) + 4096 })
    .catch(() => { throw writing ? uncertain() : new InlineTextError('无法读取远端文件'); });
  if (result.timedOut || result.signal || result.truncated || result.code == null) throw writing ? uncertain() : new InlineTextError('无法读取远端文件');
  if (!commandOk(result)) throw (remoteError.get(result.code) || (() => new InlineTextError(writing ? '无法替换远端文件' : '无法读取远端文件')))();
  const metadata = /(?:^|\n)SSHDECK_TEXT (-?\d+) (\d+) ([0-9a-f]{64})(?:\n|$)/.exec(result.stdout);
  if (!metadata) throw writing ? uncertain() : new InlineTextError('远端文件读取结果不完整');
  const mtime = Number(metadata[1]);
  const size = Number(metadata[2]);
  const revision = metadata[3];
  if (!Number.isSafeInteger(mtime) || !Number.isSafeInteger(size) || size > MAX_TEXT) throw writing ? uncertain() : new InlineTextError('远端文件读取结果不完整');
  if (writing) {
    if (size !== bytes.length || revision !== revisionOf(bytes)) throw uncertain();
    return { mtime, size, revision };
  }
  const data = /^DATA ([A-Za-z0-9+/]*={0,2})$/m.exec(result.stdout);
  const received = data && Buffer.from(data[1], 'base64');
  if (!received || received.length !== size || received.toString('base64') !== data[1] || revisionOf(received) !== revision) throw new InlineTextError('远端文件读取结果不完整');
  return { mtime, size, revision, text: decode(received) };
}

module.exports = { checkPath, checkExpected, encode, sftpText, posixText, NO_ATOMIC };
