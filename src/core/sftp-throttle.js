// @ts-check
'use strict';

const { performance } = require('node:perf_hooks');
const { Transform } = require('node:stream');
const { cleanRateLimit } = require('../shared/config-validators');

const QUANTUM_MS = 50;
const WINDOW_MS = 3000;

class Throttle extends Transform {
  constructor(rateKBps, onBytes) {
    super();
    this.rate = rateKBps * 1024 / 1000;
    this.capacity = Math.max(1, Math.floor(this.rate * QUANTUM_MS));
    this.tokens = 0;
    this.updated = performance.now();
    this.pending = null;
    this.timer = null;
    this.blocked = false;
    this.sent = 0;
    this.onBytes = onBytes;
  }

  _transform(chunk, _encoding, callback) {
    this.pending = { chunk, callback, offset: 0 };
    this._send();
  }

  _read(size) {
    const blocked = this.blocked;
    this.blocked = false;
    super._read(size);
    if (blocked) this._send();
  }

  _send() {
    if (this.destroyed || !this.pending || this.timer || this.blocked) return;
    const now = performance.now();
    this.tokens = Math.min(this.capacity, this.tokens + (now - this.updated) * this.rate);
    this.updated = now;
    const { chunk, callback, offset } = this.pending;
    const length = Math.min(chunk.length - offset, this.capacity);
    if (this.tokens < length) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this._send();
      }, Math.ceil((length - this.tokens) / this.rate));
      return;
    }
    this.tokens -= length;
    const end = offset + length;
    const part = chunk.subarray(offset, end);
    this.sent += part.length;
    this.onBytes?.(this.sent);
    if (end === chunk.length) {
      this.pending = null;
      callback(null, part);
      return;
    }
    this.pending.offset = end;
    this.blocked = !this.push(part);
    if (!this.blocked) this._send();
  }

  _destroy(error, callback) {
    clearTimeout(this.timer);
    this.timer = null;
    const pending = this.pending;
    this.pending = null;
    if (pending) pending.callback(error);
    callback(error);
  }
}

function createThrottle(rateKBps, onBytes) {
  const rate = cleanRateLimit(rateKBps);
  return rate ? new Throttle(rate, onBytes) : null;
}

// Sample both transmitted and logical bytes. With archives those are different quantities.
function measureTransfer(job, now = Date.now()) {
  const wire = job._wireDone ?? job.done;
  const done = job.done;
  let points = job._ratePoints;
  const last = points?.[points.length - 1];
  if (!last || wire < last.wire || done < last.done) points = job._ratePoints = [{ time: now, wire, done }];
  else if (now - last.time >= 200) points.push({ time: now, wire, done });
  while (points.length > 1 && points[1].time <= now - WINDOW_MS) points.shift();

  const base = points[0];
  const next = points[1];
  const portion = next && base.time < now - WINDOW_MS ? (now - WINDOW_MS - base.time) / (next.time - base.time) : 0;
  const seconds = Math.min(WINDOW_MS, now - base.time) / 1000;
  const rate = (field) => (job.retry || seconds < 0.5 ? 0 : (jobValue(field) - base[field] - portion * ((next || base)[field] - base[field])) / seconds);
  const jobValue = (field) => field === 'wire' ? wire : done;
  const speed = rate('wire');
  const logicalSpeed = rate('done');
  job.speed = speed > 0 ? Math.round(speed) : undefined;
  job.eta = job.total > done && logicalSpeed > 0 && seconds >= 1 && points.length >= 3
    ? Math.ceil((job.total - done) / logicalSpeed) : undefined;
}

function resetTransferRate(job) {
  job.speed = undefined;
  job.eta = undefined;
  job._wireDone = undefined;
  job._ratePoints = undefined;
}

module.exports = { createThrottle, measureTransfer, resetTransferRate };
