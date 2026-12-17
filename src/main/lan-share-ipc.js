// @ts-check
'use strict';

const crypto = require('node:crypto');
const { createLanShare } = require('./lan-share');

const hash = (text) => crypto.createHash('sha256').update(text).digest();

function createShareAccess({ store, clipboard, send, notebook = undefined }) {
  let owner = null;
  let copied = null;
  const idle = () => ({ state: 'idle' });
  const owns = (sender, id) => owner && owner.sender === sender && owner.id === id;

  function release(request) {
    if (owner !== request) return;
    owner = null;
    request.sender.removeListener('destroyed', request.retire);
    request.sender.removeListener('render-process-gone', request.retire);
  }

  const service = createLanShare({
    store, notebook,
    onEnd(id) {
      if (copied?.id !== id) return;
      const { length, digest } = copied;
      copied = null;
      try {
        const text = clipboard.readText();
        if (text.length === length && crypto.timingSafeEqual(digest, hash(text))) clipboard.writeText('');
      } finally { digest.fill(0); }
    },
    onState(state) {
      if (owner?.id === state.id && state.state !== 'sending') release(owner);
      send('share:ended', state);
    },
  });

  async function start(sender, options, continueSession) {
    if (owner) throw new Error('已有传输正在进行，请先停止');
    if (sender.isDestroyed()) throw new Error('发送窗口已关闭');
    const id = options?.id ?? crypto.randomUUID();
    const retire = () => {
      if (owner !== request) return;
      service.stop(id);
      release(request);
    };
    const request = { id, sender, retire };
    owner = request;
    sender.once('destroyed', retire);
    sender.once('render-process-gone', retire);
    try {
      return await service.start({ ...options, id }, () => {
        continueSession();
        return owner === request && !sender.isDestroyed();
      });
    } catch (err) {
      release(request);
      throw err;
    }
  }

  function copy(sender, id, uri) {
    if (!owns(sender, id) || !service.canCopy(id, uri)) throw new Error('配对链接已失效');
    clipboard.writeText(uri);
    copied?.digest.fill(0);
    copied = { id, length: uri.length, digest: hash(uri) };
    return true;
  }

  return {
    interfaces: service.interfaces,
    start,
    status: (sender, id) => typeof id === 'string' && (!owner || owns(sender, id)) ? service.status(id) : idle(),
    stop: (sender, id) => owns(sender, id) ? service.stop(id) : idle(),
    stopAll: () => service.stop(),
    copy,
  };
}

module.exports = { createShareAccess };
