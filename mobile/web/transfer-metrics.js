// @ts-check
const WINDOW = 5000;

export class TransferMetrics {
  constructor() { this.samples = []; }

  update(done, total, now) {
    const previous = this.samples.at(-1);
    if (!Number.isFinite(done) || done < 0 || !Number.isFinite(total) || total < 0 ||
        (previous && done < previous.done)) return;
    this.samples.push({ done, now });
    this.total = total;
    while (this.samples.length > 2 && this.samples[1].now < now - WINDOW) this.samples.shift();
  }

  view(now) {
    const latest = this.samples.at(-1);
    if (!latest) return null;
    const first = this.samples.find((sample) => sample.now >= now - WINDOW) || latest;
    const elapsed = now - first.now;
    const rate = elapsed >= 100 && now - latest.now < WINDOW ? (latest.done - first.done) * 1000 / elapsed : 0;
    return { done: latest.done, total: this.total, rate, eta: rate > 0 ? Math.max(0, this.total - latest.done) / rate : null };
  }
}
