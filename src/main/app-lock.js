'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { cleanSecurity } = require('../shared/config-validators');

const threshold = 5;
const wait = 30_000;
const maxBytes = 1024;
const secret = 'lock:hash';
const format = 'scrypt-1';

function acceptable(value) {
  return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= maxBytes;
}

function makeVerifier(value) {
  const salt = crypto.randomBytes(16);
  const digest = crypto.scryptSync(value, salt, 32);
  return [format, salt.toString('base64'), digest.toString('base64')].join(':');
}

function matches(value, encoded) {
  if (!acceptable(value) || !encoded) return false;
  const [type, salt, digest] = encoded.split(':');
  if (type !== format || !salt || !digest) return false;
  const raw = Buffer.from(salt, 'base64');
  const wanted = Buffer.from(digest, 'base64');
  return raw.length === 16 && wanted.length === 32 && crypto.timingSafeEqual(wanted, crypto.scryptSync(value, raw, 32));
}

function readActivity(file) {
  if (!file) return null;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number.isFinite(saved.at) ? saved : null;
  } catch { return null; }
}

class AppLock extends EventEmitter {
  constructor(store, { now = Date.now, touchId, activityFile, onError = () => {} } = {}) {
    super();
    this.store = store;
    this.now = now;
    this.touchId = touchId;
    this.activityFile = activityFile;
    this.onError = onError;
    const saved = readActivity(activityFile);
    this.lastActive = saved ? Math.min(this.now(), saved.at) : this.now();
    this.locked = this.settings().enabled && (!!saved?.locked || !saved || this.idle());
    this.epoch = 0;
    this.failures = this.locked && Number.isInteger(saved?.failures) ? Math.min(threshold - 1, Math.max(0, saved.failures)) : 0;
    this.retryAt = this.locked && Number.isFinite(saved?.retryAt) ? Math.min(this.now() + wait, saved.retryAt) : 0;
    this.pendingTouch = false;
  }

  settings() { return cleanSecurity(this.store.data.settings.security); }

  view() {
    return { ...this.settings(), locked: this.locked, touchAvailable: !!this.touchId?.available(), retryAfter: Math.max(0, this.retryAt - this.now()) };
  }

  saveActivity() {
    if (!this.activityFile || !this.settings().enabled) return;
    const tmp = this.activityFile + '.' + process.pid + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify({ at: this.lastActive, locked: this.locked, failures: this.failures, retryAt: this.retryAt }), { mode: 0o600 });
      fs.renameSync(tmp, this.activityFile);
    } catch (err) { this.onError(err); }
    finally { try { fs.unlinkSync(tmp); } catch {} }
  }

  configure(patch = {}) {
    if (this.checkIdle()) throw new Error('应用已锁定');
    const current = this.settings();
    if (current.enabled && !matches(patch.current, this.store.getSecret(secret))) throw new Error('当前密码不正确');
    if (patch.idleMinutes !== undefined &&
        (!Number.isInteger(patch.idleMinutes) || patch.idleMinutes < 1 || patch.idleMinutes > 240)) {
      throw new Error('空闲时间须在 1–240 分钟之间');
    }
    const next = cleanSecurity({ ...current, ...patch });
    let verifier;
    if (!next.enabled) verifier = null;
    else if (!current.enabled || patch.password || patch.repeat) {
      if (!acceptable(patch.password)) throw new Error('请输入解锁密码');
      if (patch.password !== patch.repeat) throw new Error('两次输入的密码不一致');
      verifier = makeVerifier(patch.password);
    }
    this.store.setLocalSecurity(next, verifier);
    this.lastActive = this.now();
    this.saveActivity();
    this.emit('change', this.view());
    return this.view();
  }

  idle() { return this.now() - this.lastActive >= this.settings().idleMinutes * 60_000; }

  checkIdle() {
    if (this.settings().enabled && this.idle()) this.lock();
    return this.locked;
  }

  activity() {
    if (!this.checkIdle()) this.lastActive = this.now();
    return !this.locked;
  }

  systemLock() {
    if (this.settings().lockOnSystem) this.lock();
  }

  lock() {
    if (!this.settings().enabled || this.locked) return false;
    this.locked = true;
    this.epoch++;
    this.saveActivity();
    this.emit('change', this.view());
    return true;
  }

  finish() {
    this.locked = false;
    this.epoch++;
    this.failures = 0;
    this.retryAt = 0;
    this.lastActive = this.now();
    this.saveActivity();
    this.emit('change', this.view());
    return this.view();
  }

  checkWait() {
    const delay = this.retryAt - this.now();
    if (delay > 0) throw new Error('请在 ' + Math.ceil(delay / 1000) + ' 秒后重试');
  }

  unlock(password) {
    if (!this.locked) return this.view();
    this.checkWait();
    if (matches(password, this.store.getSecret(secret))) return this.finish();
    if (++this.failures >= threshold) {
      this.failures = 0;
      this.retryAt = this.now() + wait;
    }
    this.saveActivity();
    this.checkWait();
    throw new Error('解锁密码不正确');
  }

  async unlockTouch() {
    if (!this.locked) return this.view();
    this.checkWait();
    if (!this.view().touchId || !this.touchId?.available()) throw new Error('请使用应用锁密码解锁');
    if (this.pendingTouch) throw new Error('Touch ID 验证正在进行');
    this.pendingTouch = true;
    const epoch = this.epoch;
    try {
      try { await this.touchId.prompt(); }
      catch { throw new Error('Touch ID 未通过，请使用应用锁密码'); }
      if (this.locked && epoch === this.epoch) { this.checkWait(); this.finish(); }
      return this.view();
    } finally { this.pendingTouch = false; }
  }
}

module.exports = { AppLock };
