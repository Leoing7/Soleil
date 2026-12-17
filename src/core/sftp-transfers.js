// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const log = require('./log');
const { rjoin, rparent, sleep, lsize, localName, inside, remoteName, counter, sha256File } = require('./sftp-support');
const { createThrottle, measureTransfer, resetTransferRate } = require('./sftp-throttle');

// Waits before reconnecting a broken transfer (seconds). Tests shorten them.
const RETRY_S = /^[\d.,]+$/.test(process.env.SSHDECK_RETRY_S || '') ? process.env.SSHDECK_RETRY_S.split(',').map(Number) : [2, 5, 10, 20, 30];
let jobSeq = 0;

class FileTransfers {
  // ---- transfers ----

  // opts.hidden: a step of a relayed transfer (not listed, not recorded); opts.relay: the second
  // leg on a remote machine of a relayed transfer (listed by the machine that started it instead);
  // opts.source / opts.agent: started by an agent over MCP (kept in the operation log).
  _job(kind, hostId, label, opts = {}) {
    const job = {
      id: `j${++jobSeq}`, kind, hostId, label, status: 'running', error: null,
      total: 0, done: 0, files: 0, filesDone: 0, current: '', startedAt: Date.now(), endedAt: 0, cancelled: false,
      names: opts.names || [], hidden: !!opts.hidden, relay: !!opts.relay,
      source: opts.source || undefined, agent: opts.agent || undefined,
      verify: opts.verify ? true : undefined, pack: opts.pack ? true : undefined, sudo: opts.sudo ? true : undefined,
      toHostId: opts.toHostId || undefined, quiet: opts.quiet ? true : undefined, _integrity: opts.integrity,
    };
    measureTransfer(job);
    this.jobs.set(job.id, job);
    this.engine.touchState();
    return job;
  }
  _finish(job, err) {
    job.status = err ? (job.cancelled ? 'cancelled' : 'error') : 'done';
    job.error = err ? err.message : null;
    job.conflict = err?.code === 'DESTINATION_EXISTS' || undefined;
    job.endedAt = Date.now();
    job.current = '';
    job.retry = undefined;
    resetTransferRate(job);
    if (!err && job._localCandidate && fs.existsSync(job._localCandidate)) job.localTarget = job._localCandidate;
    // a transfer that failed can be continued while it is listed (not a packed one: the archive
    // starts over, there is nothing to continue)
    job.resumable = !!(err && !job.cancelled && job._plan && job._resume) || undefined;
    if (!job.resumable) job._plan = null;
    this.engine.touchState();
    for (const w of this.waiters.get(job.id) || []) w(job);
    this.waiters.delete(job.id);
    if (job.hidden) { setTimeout(() => { this.jobs.delete(job.id); }, 60 * 1000).unref(); return; }
    this.engine.emitEvent('transfer.done', { id: job.id, status: job.status, error: job.error, label: job.label, relay: job.relay || undefined, quiet: job.quiet });
    log.info(`传输${job.status === 'done' ? '完成' : '结束'}：${job.label}${job.error ? '（' + job.error + '）' : ''}`);
    if (!job.relay) this._record({ kind: 'transfer', direction: job.kind, hostId: job.hostId, toHostId: job.toHostId, host: job.hostName || undefined, via: job.viaName || undefined, names: job.names, files: job.files, bytes: job.via ? Math.round(job.total / 2) : job.total, status: job.status, error: job.error || undefined, source: job.source, client: job.agent, pack: job.pack, verify: job.verify, sudo: job.sudo });
    // keep finished jobs for a while so the UI can show them (failed ones longer: they can be continued)
    setTimeout(() => { if (this.jobs.get(job.id) === job) { this.jobs.delete(job.id); this.engine.touchState(); } }, (job.resumable ? 6 * 60 : 10) * 60 * 1000).unref();
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.cancelled = true;
    job._rateStream?.destroy(new Error('已取消'));
  }
  clearFinished() { for (const [id, j] of this.jobs) if (j.status !== 'running') this.jobs.delete(id); this.engine.touchState(); }
  jobList() {
    return [...this.jobs.values()].filter((j) => !j.hidden).map((j) => {
      if (j.status === 'running') measureTransfer(j);
      const o = {};
      for (const [k, v] of Object.entries(j)) if (k !== 'cancelled' && !k.startsWith('_')) o[k] = v;
      return o;
    });
  }

  activeCount() { let n = 0; for (const j of this.jobs.values()) if (j.status === 'running') n++; return n; }
  job(id) { return this.jobs.get(id) || null; }

  // Resolves with the job once it has finished.
  wait(id) {
    const j = this.jobs.get(id);
    if (!j) return Promise.reject(new Error('传输任务不存在'));
    if (j.status !== 'running') return Promise.resolve(j);
    return new Promise((resolve) => {
      if (!this.waiters.has(id)) this.waiters.set(id, []);
      this.waiters.get(id).push(resolve);
    });
  }

  // Run a job's steps; a dropped connection is retried (2, 5, 10, 20, 30 s later), every step
  // going on where it stopped.
  _run(job, run) {
    job._run = run;
    (async () => {
      for (let attempt = 0; ; attempt++) {
        resetTransferRate(job);
        measureTransfer(job);
        try { job._integrity?.check(); await run(); return; } catch (err) {
          if (job.cancelled || job._noClobber || !(err.connLost || (attempt > 0 && err.netDown)) || attempt >= RETRY_S.length) throw err;
          job.retry = attempt + 1;
          job.current = `连接中断，${RETRY_S[attempt]} 秒后重连（第 ${attempt + 1} 次）`;
          this.engine.touchState();
          log.warn(`${job.label}：连接中断（${err.message}），${RETRY_S[attempt]} 秒后重连`);
          await sleep(RETRY_S[attempt] * 1000);
          if (job.cancelled) throw new Error('已取消');
          job.retry = undefined;
        }
      }
    })().then(() => this._finish(job), (err) => this._finish(job, err));
  }
  // Continue a transfer that failed: a new job with the same plan, every file going on where it
  // stopped.
  resume(id) {
    const old = this.jobs.get(id);
    if (!old || old.status !== 'error' || !old._plan || !old._resume) throw new Error('该传输无法继续（可能已过期）');
    const job = this._job(old.kind, old.hostId, old.label.endsWith('（继续）') ? old.label : `${old.label}（继续）`, {
      names: old.names, source: old.source, agent: old.agent, verify: old.verify, pack: old.pack, sudo: old.sudo, toHostId: old.toHostId, integrity: old._integrity,
    });
    Object.assign(job, { total: old.total, files: old.files, filesDone: old.filesDone, done: old.done });
    if (old.localDir) Object.assign(job, { localDir: old.localDir, _localCandidate: old._localCandidate });
    job._plan = old._plan;
    job._resume = old._resume;
    this.jobs.delete(old.id);
    this._run(job, () => job._resume(job));
    return { id: job.id };
  }
  _throttle(job, onBytes) {
    const stream = createThrottle(this.engine.config?.settings?.files?.rateLimitKBps, onBytes);
    if (stream) job._rateStream = stream;
    return stream;
  }

  async _streamTransfer(job, stream, send, receive) {
    // Command backends may attach their listeners after establishing an SSH channel.
    stream.on('error', () => {});
    const run = (action) => Promise.resolve().then(() => action(stream)).catch((err) => { stream.destroy(err); throw err; });
    try {
      if (job.cancelled) { stream.destroy(); throw new Error('已取消'); }
      const [outgoing, incoming] = await Promise.allSettled([run(send), run(receive)]);
      if (job.cancelled) throw new Error('已取消');
      if (incoming.status === 'rejected' && incoming.reason?.code === 'DESTINATION_EXISTS') throw incoming.reason;
      if (outgoing.status === 'rejected') throw outgoing.reason;
      if (incoming.status === 'rejected') throw incoming.reason;
      return incoming.value;
    } finally {
      if (job._rateStream === stream) job._rateStream = undefined;
    }
  }

  async _get(job, b, it, onBytes, start) {
    let output;
    const throttle = this._throttle(job, () => onBytes(start + output.bytesWritten));
    if (!throttle) return b.get(it.remote, it.local, onBytes, start);
    try {
      if (start) fs.truncateSync(it.local, start);
      output = fs.createWriteStream(it.local, start ? { flags: 'r+', start } : {});
      await this._streamTransfer(job, throttle, (flow) => b.copyOut(it.remote, flow, { start }), (flow) => pipeline(flow, output));
    } finally {
      if (output) onBytes(start + output.bytesWritten);
      throttle.destroy();
      if (job._rateStream === throttle) job._rateStream = undefined;
    }
  }

  async _put(job, b, it, onBytes, start) {
    const progress = (n) => onBytes(start + n);
    const noClobber = job._noClobber === true;
    const stream = this._throttle(job, progress) || (noClobber ? counter(progress) : null);
    if (!stream) return b.put(it.local, it.remote, onBytes, start);
    if (noClobber) job._rateStream = stream;
    try {
      const size = fs.statSync(it.local).size;
      const got = await this._streamTransfer(job, stream,
        (flow) => pipeline(fs.createReadStream(it.local, { start }), flow),
        (flow) => b.copyIn(flow, it.remote, { start, noClobber, size }));
      if (got !== size) throw new Error(`上传到 ${it.remote}：仅写入 ${got}/${size} 字节`);
    } finally {
      stream.destroy();
      if (job._rateStream === stream) job._rateStream = undefined;
    }
  }

  _packedStream(job, initial = 0) {
    const progress = (n) => {
      job._wireDone = initial + n;
      this._progress(job);
    };
    job._wireDone = initial;
    return this._throttle(job, progress) || counter(progress);
  }
  // Check a file moved by a job when the job asks for it.
  async _verify(job, localOrNull, remoteSide, other) {
    if (!job.verify) return;
    job.current = `校验 ${path.posix.basename(remoteSide.path)}`;
    this.engine.touchState();
    const a = await remoteSide.hash();
    const b = localOrNull ? await sha256File(localOrNull) : await other.hash();
    if (a !== b) throw new Error(`校验失败：${remoteSide.path} 两边的 SHA-256 不一致`);
  }
  // opts: { verify, pack, sudo, label, hidden, relay, source, agent }
  download(hostId, remotePaths, localDir, opts = {}) {
    const label = opts.label || (remotePaths.length === 1 ? `下载 ${path.posix.basename(remotePaths[0])}` : `下载 ${remotePaths.length} 项`);
    const destination = path.resolve(localDir);
    const job = this._job('download', hostId, label, { ...opts, names: remotePaths.map((r) => path.posix.basename(r)) });
    job.localDir = destination;
    if (remotePaths.length === 1) job._localCandidate = inside(job.localDir, job.names[0]);
    const sudo = !!opts.sudo;
    const step = (j) => this._with(hostId, async (b, c) => {
      if (j._integrity) await j._integrity(j, [{ hostId, backend: b, conn: c }]);
      if (!j._plan.items) j._plan.items = await this._planDown(j, b, remotePaths, localDir);
      const cmd = j.verify ? (await this._cmd(c, b)) || b : null;
      for (const it of j._plan.items) {
        if (j.cancelled) throw new Error('已取消');
        if (it.done) continue;
        if (j._integrity) await j._integrity.item(j, it, [{ hostId, backend: b, conn: c }]);
        if (it.dir) { fs.mkdirSync(it.dir, { recursive: true }); it.done = true; continue; }
        j.current = it.remote;
        const have = it.off ? lsize(it.local) : -1;
        const start = have > 0 ? Math.min(it.off, have) : 0;
        await this._get(j, b, it, (n) => { it.off = n; j.done = it.base + n; this._progress(j); }, start);
        await this._verify(j, it.local, { path: it.remote, hash: () => cmd.hash(it.remote) });
        it.done = true;
        j.done = it.base + it.size;
        j.filesDone++;
      }
    }, { sudo });
    if (opts.pack) {
      job._plan = { packed: true };
      // after a fallback (and on the retries that follow) the files go one by one
      this._run(job, () => (job._resume ? job._resume(job)
        : this._with(hostId, async (b, c) => {
          if (job._integrity) await job._integrity(job, [{ hostId, backend: b, conn: c }]);
          return this._packDown(job, b, c, remotePaths, localDir);
        }, { sudo }).catch((err) => this._packFallback(job, err, step))));
      return { id: job.id };
    }
    job._plan = {};
    job._resume = step;
    this._run(job, () => step(job));
    return { id: job.id };
  }
  // Windows' own tar.exe could not pack or unpack (names outside the system's code page): nothing
  // was written yet on the receiving side that a plain transfer would not write again, so the
  // same transfer goes on file by file.
  _packFallback(job, err, step) {
    if (!err.packFallback || job.cancelled) throw err;
    log.warn(`${job.label}：${err.message}，改为逐个文件传输`);
    Object.assign(job, { total: 0, done: 0, files: 0, filesDone: 0, current: '', pack: undefined });
    resetTransferRate(job);
    job._plan = {};
    job._resume = step;
    this.engine.touchState();
    return step(job);
  }
  async _planDown(job, b, remotePaths, localDir) {
    const plan = [];
    const seen = new Set(); // real paths of directories, against symlink loops
    const walk = async (remote, local, known) => {
      const st = known || await b.stat(remote);
      if (st.type === 'd') {
        const { path: real, entries } = await b.list(remote);
        if (seen.has(real)) return;
        seen.add(real);
        plan.push({ dir: local });
        for (const e of entries) {
          const r = rjoin(remote, e.name); const l = inside(local, e.name);
          if (!l) { job.skipped = (job.skipped || 0) + 1; log.warn(`download: unsafe name skipped: ${JSON.stringify(e.name).slice(0, 200)}`); continue; }
          if (e.type === 'd' || (e.type === 'l' && e.target === 'd')) await walk(r, l, { type: 'd' });
          else if (e.type === 'f') await walk(r, l, { type: 'f', size: e.size });
          else if (e.type === 'l' && e.target) await walk(r, l); // the size of what it points at
          // broken links are skipped
        }
      } else {
        plan.push({ remote, local, size: st.size, base: job.total, off: 0 });
        job.total += st.size;
        job.files++;
      }
    };
    for (const r of remotePaths) {
      const l = inside(localDir, path.posix.basename(r));
      if (!l) throw new Error(`文件名无法保存到本机：${path.posix.basename(r)}`);
      await walk(r, l);
    }
    return plan;
  }

  // Folders (and files) of one remote folder as one tar.gz, unpacked here on the way.
  async _packDown(job, b, c, remotePaths, localDir) {
    const tar = require('tar');
    const sh = await this._needCmd(c, b, '打包下载');
    const dir = rparent(remotePaths[0]);
    if (remotePaths.some((r) => rparent(r) !== dir)) throw new Error('打包下载：所选项目须在同一文件夹');
    const names = remotePaths.map((r) => path.posix.basename(r.replace(/\/+$/, '')));
    for (const n of names) if (!remoteName(n) || !localName(n)) throw new Error(`文件名无法保存到本机：${n}`);
    job.current = '统计大小…';
    this.engine.touchState();
    job.total = 0; job.done = 0;
    for (const r of remotePaths) { try { const u = await sh.du(r); job.total += u.bytes; job.files += u.files; } catch {} }
    fs.mkdirSync(localDir, { recursive: true });
    job.current = '打包传输中';
    let unsafe = 0;
    const unpack = tar.x({
      cwd: localDir,
      preservePaths: false,
      onwarn: (code, msg) => { unsafe++; log.warn(`打包下载：${code} ${msg}`); },
      filter: (_p, entry) => { if (entry.type === 'File') { job.done += entry.size || 0; job.filesDone++; this._progress(job); } return true; },
    });
    await this._streamTransfer(job, this._packedStream(job), (flow) => sh.packOut(dir, names, flow), (flow) => pipeline(flow, unpack));
    if (unsafe) job.skipped = unsafe;
    job.done = Math.max(job.done, job.total);
  }
  upload(hostId, localPaths, remoteDir, opts = {}) {
    const label = opts.label || (localPaths.length === 1 ? `上传 ${path.basename(localPaths[0])}` : `上传 ${localPaths.length} 项`);
    const noClobber = opts.noClobber === true;
    if (noClobber && (opts.pack || localPaths.length !== 1 || !fs.lstatSync(localPaths[0]).isFile())) {
      throw new Error('排它上传需要一个普通文件');
    }
    const job = this._job('upload', hostId, label, { ...opts, names: localPaths.map((l) => path.basename(l)) });
    job._noClobber = noClobber;
    const sudo = !!opts.sudo;
    const step = (j) => this._with(hostId, async (b, c) => {
      if (j._integrity) await j._integrity(j, [{ hostId, backend: b, conn: c }]);
      if (!j._plan.items) j._plan.items = this._planUp(j, localPaths, remoteDir);
      const cmd = j.verify ? (await this._cmd(c, b)) || b : null;
      for (const it of j._plan.items) {
        if (j.cancelled) throw new Error('已取消');
        if (it.done) continue;
        if (j._integrity) await j._integrity.item(j, it, [{ hostId, backend: b, conn: c }]);
        if (it.dir) { await b.mkdirp(it.dir); it.done = true; continue; }
        j.current = it.local;
        let start = 0;
        if (it.off) { const have = await b.size(it.remote); start = have > 0 ? Math.min(it.off, have) : 0; }
        await this._put(j, b, it, (n) => { it.off = n; j.done = it.base + n; this._progress(j); }, start);
        await this._verify(j, it.local, { path: it.remote, hash: () => cmd.hash(it.remote) });
        it.done = true;
        j.done = it.base + it.size;
        j.filesDone++;
      }
    }, { sudo });
    if (opts.pack) {
      job._plan = { packed: true };
      this._run(job, () => (job._resume ? job._resume(job)
        : this._with(hostId, async (b, c) => {
          if (job._integrity) await job._integrity(job, [{ hostId, backend: b, conn: c }]);
          return this._packUp(job, b, c, localPaths, remoteDir);
        }, { sudo }).catch((err) => this._packFallback(job, err, step))));
      return { id: job.id };
    }
    job._plan = {};
    job._resume = noClobber ? null : step;
    this._run(job, () => step(job));
    return { id: job.id };
  }
  _planUp(job, localPaths, remoteDir) {
    const plan = [];
    const walk = (local, remote) => {
      const st = fs.statSync(local);
      if (st.isDirectory()) {
        plan.push({ dir: remote });
        for (const n of fs.readdirSync(local)) walk(path.join(local, n), rjoin(remote, n));
      } else if (st.isFile()) {
        plan.push({ local, remote, size: st.size, base: job.total, off: 0 });
        job.total += st.size;
        job.files++;
      }
    };
    for (const l of localPaths) walk(l, rjoin(remoteDir, path.basename(l)));
    return plan;
  }

  // Local files and folders as one tar.gz, unpacked on the server on the way.
  async _packUp(job, b, c, localPaths, remoteDir) {
    const tar = require('tar');
    const sh = await this._needCmd(c, b, '打包上传');
    const groups = new Map();
    for (const l of localPaths) {
      const dir = path.dirname(l);
      if (!groups.has(dir)) groups.set(dir, []);
      groups.get(dir).push(path.basename(l));
    }
    job.total = 0; job.done = 0; job.files = 0; job.filesDone = 0;
    for (const l of localPaths) this._planUp({ get total() { return job.total; }, set total(v) { job.total = v; }, get files() { return job.files; }, set files(v) { job.files = v; } }, [l], remoteDir);
    for (const [dir, names] of groups) {
      if (job.cancelled) throw new Error('已取消');
      job.current = `打包传输：${names.length === 1 ? names[0] : `${names.length} 项`}`;
      this.engine.touchState();
      const pack = tar.c({
        gzip: { level: 1 }, cwd: dir, portable: true, follow: false,
        filter: (_p, st) => { if (st && st.isFile && st.isFile()) { job.done += st.size; job.filesDone++; this._progress(job); } return true; },
      }, names);
      const stream = this._packedStream(job, job._wireDone);
      await this._streamTransfer(job, stream, (flow) => pipeline(pack, flow), (flow) => sh.packIn(flow, remoteDir));
    }
    job.done = job.total;
  }
  // Copy files and folders from one host straight to another (through this core), without
  // touching this computer's disk. opts.pack: as one tar.gz (both hosts must run commands).
  // opts.sudo: the source is read as root (root mode of the file page it was started from); the
  // destination is written as its login user.
  copy(hostId, paths, toHostId, toDir, opts = {}) {
    const dst = this.engine.host(toHostId);
    if (!dst) throw new Error('目标主机不存在');
    if (!paths.length) throw new Error('没有要复制的项目');
    const label = opts.label || `复制 ${paths.length === 1 ? path.posix.basename(paths[0]) : `${paths.length} 项`} → ${dst.name || dst.host}`;
    const job = this._job('copy', hostId, label, { ...opts, toHostId, names: paths.map((r) => path.posix.basename(r)) });
    const step = (j) => this._with(hostId, (bs, cs) => this._with(toHostId, async (bd, cd) => {
      if (j._integrity) await j._integrity(j, [{ hostId, backend: bs, conn: cs }, { hostId: toHostId, backend: bd, conn: cd }]);
      if (j.pack) {
        try { await this._packCopy(j, bs, cs, bd, cd, paths, toDir); return; } catch (err) {
          if (!err.packFallback || j.cancelled) throw err;
          log.warn(`${j.label}：${err.message}，改为逐个文件复制`);
          Object.assign(j, { total: 0, done: 0, files: 0, filesDone: 0, current: '', pack: undefined });
          resetTransferRate(j);
          this.engine.touchState();
        }
      }
      if (!j._plan.items) j._plan.items = await this._planCopy(j, bs, paths, toDir);
      const cmdS = j.verify ? (await this._cmd(cs, bs)) || bs : null;
      const cmdD = j.verify ? (await this._cmd(cd, bd)) || bd : null;
      for (const it of j._plan.items) {
        if (j.cancelled) throw new Error('已取消');
        if (it.done) continue;
        if (j._integrity) await j._integrity.item(j, it, [{ hostId, backend: bs, conn: cs }, { hostId: toHostId, backend: bd, conn: cd }]);
        if (it.dir) { await bd.mkdirp(it.dir); it.done = true; continue; }
        j.current = it.src;
        let start = 0;
        if (it.off) { const have = await bd.size(it.dst); start = have > 0 ? Math.min(it.off, have) : 0; }
        const progress = (n) => { it.off = n; j.done = it.base + n; this._progress(j); };
        const pt = this._throttle(j, (n) => progress(start + n)) || counter(progress, start);
        await this._streamTransfer(j, pt, (flow) => bs.copyOut(it.src, flow, { start }), (flow) => bd.copyIn(flow, it.dst, { start }));
        await this._verify(j, null, { path: it.dst, hash: () => cmdD.hash(it.dst) }, { hash: () => cmdS.hash(it.src) });
        it.done = true;
        j.done = it.base + it.size;
        j.filesDone++;
      }
    }), { sudo: !!opts.sudo });
    job._plan = {};
    job._resume = step;
    this._run(job, () => step(job));
    return { id: job.id };
  }
  async _planCopy(job, b, paths, toDir) {
    const plan = [];
    const seen = new Set();
    const walk = async (src, dst, known) => {
      const st = known || await b.stat(src);
      if (st.type === 'd') {
        const { path: real, entries } = await b.list(src);
        if (seen.has(real)) return;
        seen.add(real);
        plan.push({ dir: dst });
        for (const e of entries) {
          if (!remoteName(e.name)) continue;
          const s2 = rjoin(src, e.name); const d2 = rjoin(dst, e.name);
          if (e.type === 'd' || (e.type === 'l' && e.target === 'd')) await walk(s2, d2, { type: 'd' });
          else if (e.type === 'f') await walk(s2, d2, { type: 'f', size: e.size });
          else if (e.type === 'l' && e.target) await walk(s2, d2);
        }
      } else {
        plan.push({ src, dst, size: st.size, base: job.total, off: 0 });
        job.total += st.size;
        job.files++;
      }
    };
    for (const src of paths) {
      const n = remoteName(path.posix.basename(src.replace(/\/+$/, '')));
      if (!n) throw new Error(`无法复制：${src}`);
      await walk(src, rjoin(toDir, n));
    }
    return plan;
  }
  async _packCopy(job, bs, cs, bd, cd, paths, toDir) {
    const shS = await this._needCmd(cs, bs, '打包复制');
    const shD = await this._needCmd(cd, bd, '打包复制');
    const dir = rparent(paths[0]);
    if (paths.some((r) => rparent(r) !== dir)) throw new Error('打包复制：所选项目须在同一文件夹');
    const names = paths.map((r) => path.posix.basename(r.replace(/\/+$/, '')));
    job.current = '统计大小…';
    this.engine.touchState();
    job.total = 0; job.done = 0; job.files = 0;
    for (const r of paths) { try { const u = await shS.du(r); job.total += u.bytes; job.files += u.files; } catch {} }
    job.current = '打包传输中（进度按压缩后的数据估算）';
    const progress = (n) => { job._wireDone = n; job.done = Math.min(job.total, n); this._progress(job); };
    await this._streamTransfer(job, this._throttle(job, progress) || counter(progress),
      (flow) => shS.packOut(dir, names, flow), (flow) => shD.packIn(flow, toDir));
    job.done = job.total;
    job.filesDone = job.files;
  }

  _progress(job) {
    const now = Date.now();
    if (now - (job._last || 0) < 250) return;
    job._last = now;
    measureTransfer(job, now);
    this.engine.touchState();
  }
}

module.exports = { FileTransfers };
