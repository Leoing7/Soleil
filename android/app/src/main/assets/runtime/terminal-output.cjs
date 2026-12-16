'use strict';

// Keep one batch outstanding until xterm has parsed it. Pausing the channel
// also applies SSH window backpressure while a visible WebView is catching up.
class TerminalOutput {
  constructor(send) {
    this.send = send;
    this.seq = 0;
    this.detach();
  }

  detach() {
    const stream = this.session?.stream;
    this.session = null;
    this.queue = [];
    this.awaiting = 0;
    stream?.resume();
    stream?.stderr.resume();
  }

  attach(session) {
    this.detach();
    const backlog = session.backlog();
    this.session = session;
    if (backlog) this.offer({ sid: session.id, data: backlog });
  }

  offer({ sid, data }) {
    const session = this.session;
    if (!session || session.id !== sid || !data) return;
    session.stream?.pause();
    session.stream?.stderr.pause();
    this.queue.push(Buffer.from(data, 'base64'));
    this.sendNext();
  }

  acknowledge(seq) {
    if (!this.awaiting || seq !== this.awaiting) return;
    this.awaiting = 0;
    if (this.queue.length) this.sendNext();
    else {
      const stream = this.session?.stream;
      stream?.resume();
      stream?.stderr.resume();
    }
  }

  sendNext() {
    if (this.awaiting || !this.queue.length) return;
    const first = this.queue[0];
    const batch = first.subarray(0, 64 * 1024);
    if (batch.length === first.length) this.queue.shift();
    else this.queue[0] = first.subarray(batch.length);
    this.awaiting = ++this.seq;
    this.send('term.output', {
      sid: this.session.id, seq: this.awaiting, data: batch.toString('base64'),
    });
  }
}

module.exports = { TerminalOutput };
