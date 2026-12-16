// @ts-check
const handlers = new Map();
const pending = new Map();
let sequence = 0;
let port;

function dispatch({ event, data, id, error, result }) {
  if (event) {
    for (const handle of handlers.get(event) || []) handle(data);
  } else if (pending.has(id)) {
    const { resolve, reject, timer } = pending.get(id);
    pending.delete(id);
    clearTimeout(timer);
    if (error) reject(new Error(error.message));
    else resolve(result);
  }
}

// Android and WKWebView use the same envelopes. WK supplies JSON strings through
// callAsyncJavaScript arguments rather than transferring a WebMessagePort.
window.sshDeckReceive = (message) => dispatch(JSON.parse(message));
window.addEventListener('message', (event) => {
  if (port || event.data !== 'sshdeck' || event.ports.length !== 1) return;
  port = event.ports[0];
  port.onmessage = (message) => dispatch(JSON.parse(message.data));
});

const wk = () => window.webkit?.messageHandlers?.sshdeck;
export const isIOS = () => !!wk();
let hapticAvailable = false;
export function setHapticAvailable(value) { hapticAvailable = value === true; }
export function haptic(style = 'light') {
  if (hapticAvailable) notify('app.haptic', { style });
}
function send(message) {
  const data = JSON.stringify(message);
  if (wk()) wk().postMessage(data);
  else port?.postMessage(data);
}

export function on(event, handler) {
  if (!handlers.has(event)) handlers.set(event, new Set());
  const items = handlers.get(event);
  items.add(handler);
  return () => items.delete(handler);
}

export function notify(method, params = {}) {
  send({ id: ++sequence, method, params });
}

export function call(method, params = {}) {
  if (!wk() && !port) return Promise.reject(new Error('本地核心未就绪'));
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('操作超时'));
    }, 120_000);
    pending.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
}
