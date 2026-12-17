'use strict';
// File page: browsing and transfers (files and whole directories). Uses SFTP; when a server runs
// commands but has no SFTP, the same operations go through SSH commands (shellfs.js).
//
// Transfers keep a plan of what they move. When the connection drops they reconnect and go on
// where each file stopped (up to 5 times); a transfer that failed for good can be continued later
// (resume). Optional: a SHA-256 check of every file, folders packed into one tar.gz on the way
// (much faster for many small files), copies from one host straight to another, and every
// operation as root through sudo (POSIX hosts that run commands).
const path = require('path');
const log = require('./log');
const { shellFs } = require('./shellfs');
const { sftpFs } = require('./sftp-backend');
const { FileTransfers } = require('./sftp-transfers');
const fileOps = require('./sftp-ops');
const { checkPath, checkExpected, encode, posixText, NO_ATOMIC } = require('./sftp-text');
const { sleep, lsize, chunked, inside, localName, remoteName } = require('./sftp-support');

const NET_DOWN = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ECONNABORTED']);
const SUDO_KEEP_MS = 10 * 60 * 1000;

class Files extends FileTransfers {
  constructor(engine) {
    super();
    this.engine = engine;
    this.jobs = new Map();
    this.waiters = new Map();
    this.textWrites = new Map();
  }

  _record(e) { if (this.engine.activity) this.engine.activity.add(e); }

  // opts.sudo: as root through sudo (asks for the password when none is saved). A failure on a
  // connection that went away is marked connLost (transfers reconnect and go on).
  async _with(hostId, fn, opts = {}) {
    let c;
    try { c = await this.engine.pool.acquire(hostId, { interactive: true }); } catch (err) {
      // the server could not be reached (not refused credentials): a transfer that lost its
      // connection keeps retrying through this
      if (NET_DOWN.has(err.code) || /时被关闭|握手超时|连接超时|主机不可达|连接被重置|连接被拒绝/.test(err.message)) err.netDown = true;
      throw err;
    }
    try {
      const sudo = opts.sudo ? await this._sudo(c, hostId) : null;
      const b = sudo ? await shellFs(c, { sudo }) : await this._fs(c);
      return await fn(b, c, sudo);
    } catch (err) {
      if (c.state !== 'ready' || (await sleep(300), c.state !== 'ready')) err.connLost = true;
      throw err;
    } finally { c.unref(); }
  }

  // SFTP if the server offers it, else SSH commands. A server without SFTP is remembered for the
  // life of the connection. SSHDECK_XFER=exec forces commands (tests).
  async _fs(c) {
    if (!c._noSftp && process.env.SSHDECK_XFER !== 'exec') {
      try { return sftpFs(await c.sftp()); } catch (err) {
        if (err.code === 'NO_SFTP') c._noSftp = true;
        log.warn(`${this.engine.host(c.id)?.name || c.id}：${err.code === 'NO_SFTP' ? err.message : `SFTP 不可用（${err.message}）`}，文件操作改走 SSH 命令通道`);
      }
    }
    return shellFs(c);
  }

  // The command backend (packing, extracting, disk usage, server-side checksums), or null when
  // the host does not run commands (e.g. an SFTP-only account).
  async _cmd(c, b) {
    if (b && b.via === 'exec') return b;
    if (c._noExecFs) return null;
    try { return await shellFs(c); } catch { c._noExecFs = true; return null; }
  }

  async _needCmd(c, b, what) {
    const sh = await this._cmd(c, b);
    if (!sh) throw new Error(`${what}：该主机不允许执行命令`);
    return sh;
  }

  // The password sudo wants for this connection's user: none (NOPASSWD), a saved one (the user's
  // switch-user password or the login password), or one asked for (ask: false: never). Kept for 10 minutes.
  async _sudo(c, hostId, why = '以 root 身份管理文件', { ask = true } = {}) {
    if (c._sudo && Date.now() - c._sudo.at < SUDO_KEEP_MS) return c._sudo;
    const h = this.engine.host(hostId) || {};
    const login = h.username || (c.client && c.client.config && c.client.config.username) || '';
    // -k: cached credentials do not count, as with the commands that follow (sudoCmd)
    const probe = await c.exec(`sh -c 'sudo -k -n true 2>&1; echo "RC $?"'`, { timeoutMs: 20000 });
    const out = `${probe.stdout}${probe.stderr}`;
    if (/RC 0\b/.test(out)) { c._sudo = { pw: null, at: Date.now() }; return c._sudo; }
    if (/not found|command not found|没有那个文件/i.test(out) && !/password/i.test(out)) throw new Error('服务器上没有 sudo');
    if (/not in the sudoers|may not run sudo|not allowed to/i.test(out)) throw new Error(`${login || '该用户'} 没有 sudo 权限`);
    const works = async (pw) => {
      const r = await c.exec(`sh -c 'sudo -k -S -p "" true 2>/dev/null; echo "RC $?"'`, { timeoutMs: 20000, input: Buffer.from(`${pw}\n`) });
      return /RC 0\b/.test(r.stdout);
    };
    const saved = [(h.suPasswords || {})[login], h.password].filter((x, i, a) => x && a.indexOf(x) === i);
    for (const pw of saved) if (await works(pw)) { c._sudo = { pw, at: Date.now() }; return c._sudo; }
    if (!ask) throw new Error('需要输入 sudo 密码');
    for (let i = 0; i < 3; i++) {
      const ans = await this.engine.ask({ kind: 'password', hostId, title: '输入 sudo 密码', message: `${why}：${login ? `${login} 的` : ''}登录密码（sudo 需要）${i ? '，上次输入不正确' : ''}`, canRemember: true });
      if (!ans || !ans.value) throw new Error('已取消');
      if (await works(ans.value)) {
        if (ans.remember && login) this.engine.emitEvent('secret.remember', { hostId, field: `su:${login}`, value: ans.value });
        c._sudo = { pw: ans.value, at: Date.now() };
        return c._sudo;
      }
    }
    throw new Error('sudo 密码不正确');
  }

  home(hostId) {
    return this._with(hostId, (b) => b.home());
  }

  list(hostId, dir, opts = {}) {
    return this._with(hostId, async (b) => ({ ...(await b.list(dir)), via: b.via, sudo: !!b.sudo }), opts);
  }

  async mkdir(hostId, dir, opts = {}) {
    await this._with(hostId, (b) => b.mkdir(dir), opts);
    this._record({ kind: 'file', op: 'mkdir', hostId, paths: [dir], sudo: opts.sudo || undefined });
  }

  async rename(hostId, from, to, opts = {}) {
    await this._with(hostId, (b) => b.rename(from, to), opts);
    this._record({ kind: 'file', op: 'rename', hostId, paths: [from, to], sudo: opts.sudo || undefined });
  }

  async remove(hostId, paths, opts = {}) {
    const done = [];
    try {
      await this._with(hostId, async (b) => { for (const t of paths) { await b.remove(t); done.push(t); } }, opts);
    } finally {
      if (done.length) this._record({ kind: 'file', op: 'delete', hostId, paths: done, sudo: opts.sudo || undefined });
    }
  }

  async chmod(hostId, target, mode, recursive, opts = {}) {
    const m = Math.round(+mode);
    if (!(m >= 0 && m <= 0o7777)) throw new Error('权限值不对');
    await this._with(hostId, async (b, c) => {
      // a folder's whole content through one chmod -R when the host runs commands
      if (recursive && b.via === 'sftp') { const sh = await this._cmd(c, b); if (sh) { await sh.chmod(target, m, true); return; } }
      await b.chmod(target, m, !!recursive);
    }, opts);
    this._record({ kind: 'file', op: 'chmod', hostId, paths: [target], mode: m.toString(8).padStart(4, '0'), recursive: !!recursive || undefined, sudo: opts.sudo || undefined });
  }

  async extract(hostId, archive, dest, opts = {}) {
    await this._with(hostId, async (b, c) => (await this._needCmd(c, b, '解压')).extract(archive, dest), opts);
    this._record({ kind: 'file', op: 'extract', hostId, paths: [archive, dest], sudo: opts.sudo || undefined });
  }

  async archive(params) {
    const args = fileOps.archiveArgs(params);
    const { hostId } = params;
    const sudo = params.sudo === true;
    const result = await this._with(hostId, (_b, c, root) => fileOps.archive(c, args, root), { sudo });
    this._record({ kind: 'file', op: 'archive', hostId, paths: [result.path], sudo: sudo || undefined });
    return result;
  }

  async symlink(params) {
    const args = fileOps.symlinkArgs(params);
    const { hostId } = params;
    const sudo = params.sudo === true;
    const result = await this._with(hostId, (b, c, root) => fileOps.symlink(b, c, args, root), { sudo });
    this._record({ kind: 'file', op: 'symlink', hostId, paths: [result.path], sudo: sudo || undefined });
    return result;
  }

  readlink({ hostId, path, sudo = false }) {
    const file = fileOps.remotePath(path);
    return this._with(hostId, (b, c, root) => fileOps.readlink(b, c, file, root), { sudo: sudo === true });
  }

  usage(hostId, dir, opts = {}) {
    return this._with(hostId, async (b, c) => (await this._needCmd(c, b, '分析磁盘占用')).usage(dir), opts);
  }

  stat(hostId, target, opts = {}) {
    return this._with(hostId, (b) => b.stat(target), opts);
  }

  // SHA-256 of a remote file, computed on the server when it runs commands.
  hash(hostId, target, opts = {}) {
    return this._with(hostId, (b, c) => this.hashWith(b, c, target), opts);
  }

  async hashWith(b, c, target) { return ((await this._cmd(c, b)) || b).hash(target); }

  // A small remote file as base64 (previews).
  async readBytes(hostId, file, max = 20 * 1024 * 1024, opts = {}) {
    const buf = await this._with(hostId, (b) => b.readBytes(file, Math.min(+max || 0, 64 * 1024 * 1024)), opts);
    return buf.toString('base64');
  }

  // One file each way, waited for (the local editor). getFile resolves with the remote mtime.
  async getFile(hostId, remote, local, opts = {}) {
    return this._with(hostId, async (b) => {
      const st = await b.stat(remote);
      if (st.type === 'd') throw new Error(`${remote}：是文件夹`);
      await b.get(remote, local, () => {});
      return { size: st.size, mtime: st.mtime };
    }, opts);
  }

  async putFile(hostId, local, remote, opts = {}) {
    const r = await this._with(hostId, async (b) => {
      await b.put(local, remote, () => {});
      try { return await b.stat(remote); } catch { return { size: lsize(local), mtime: 0 }; }
    }, opts);
    this._record({ kind: 'transfer', direction: 'upload', hostId, names: [path.posix.basename(remote)], files: 1, bytes: r.size, status: 'done', source: opts.source, sudo: opts.sudo || undefined });
    return r;
  }

  counts(hostId, dir, opts = {}) {
    return this._with(hostId, (b) => (b.counts ? b.counts(dir) : {}), opts);
  }

  // Sizes go through `du`-like commands when the server runs commands (much faster than walking
  // a big tree over SFTP), else over SFTP.
  du(hostId, target, opts = {}) {
    return this._with(hostId, async (b, c) => {
      if (b.via === 'sftp' && !c._noExecFs) {
        let sh = null;
        // commands not allowed here (e.g. an SFTP-only account): walk over SFTP from now on
        try { sh = await shellFs(c); } catch { c._noExecFs = true; }
        if (sh) {
          try { return { ...(await sh.du(target)), via: 'exec' }; } catch (err) {
            if (err.timeout || /：(不存在|权限不足)/.test(err.message)) throw err;
            log.warn(`经命令统计 ${target} 失败（${err.message}），改走 SFTP`); // e.g. no find or stat there: this one over SFTP
          }
        }
      }
      return { ...(await b.du(target)), via: b.via };
    }, opts);
  }

  readText(hostId, file, max = 512 * 1024, opts = {}) {
    return this._with(hostId, (b) => b.readText(file, max), opts);
  }

  async _withText(hostId, sudo, operation) {
    const conn = await this.engine.pool.acquire(hostId, { interactive: true });
    try {
      const backend = sudo ? null : await this._fs(conn);
      return await operation(backend, conn);
    } finally { conn.unref(); }
  }

  async readTextForEdit(hostId, file, { sudo = false } = {}) {
    checkPath(hostId, file);
    return this._withText(hostId, sudo === true, async (b, conn) => {
      if (b?.readTextForEdit) return b.readTextForEdit(file);
      const root = sudo === true ? await this._sudo(conn, hostId, '以 root 身份读取远端文件') : null;
      return posixText(conn, file, null, {}, root);
    });
  }

  async writeText(hostId, file, text, opts = {}) {
    checkPath(hostId, file);
    checkExpected(opts);
    const bytes = encode(text);
    const sudo = opts.sudo === true;
    if (sudo && opts.confirmed !== true) throw new Error('请先确认以 root 身份保存远端文件');
    // Serialize inline writes on this host, even when paths are aliased.
    const prior = this.textWrites.get(hostId);
    const write = (async () => {
      if (prior) await prior.catch(() => {});
      return this._withText(hostId, sudo, async (b, conn) => {
        if (b?.writeTextAtomic) {
          try { return await b.writeTextAtomic(file, bytes, opts); }
          catch (err) { if (err.code !== NO_ATOMIC) throw err; }
        }
        const root = sudo ? await this._sudo(conn, hostId, '以 root 身份保存远端文件') : null;
        return posixText(conn, file, bytes, opts, root);
      });
    })();
    this.textWrites.set(hostId, write);
    try {
      const result = await write;
      this._record({ kind: 'file', op: 'edit', hostId, paths: [file], sudo: sudo || undefined });
      return result;
    } finally { if (this.textWrites.get(hostId) === write) this.textWrites.delete(hostId); }
  }
}

module.exports = { Files, sftpFs, chunked, inside, localName, remoteName };
