// @ts-check
import { prefersReducedMotion, setLiteUi, shakeElement } from './motion.js';

/** @param {NonNullable<Window['lockScreen']>} lock */
export function mountLockScreen(lock, doc = document) {
  const view = doc.defaultView;
  const card = /** @type {HTMLElement} */ (doc.querySelector('.lock-card'));
  const form = doc.getElementById('unlock');
  const password = /** @type {HTMLInputElement} */ (doc.getElementById('lock-password'));
  const message = doc.getElementById('lock-message');
  const unlock = /** @type {HTMLButtonElement} */ (form.querySelector('button[type=submit]'));
  const touch = /** @type {HTMLButtonElement} */ (doc.getElementById('lock-touch'));
  const quit = /** @type {HTMLButtonElement} */ (doc.getElementById('lock-quit'));
  let busy = true;
  let unlocked = false;
  let deadline = 0;
  let error = '';
  let timer;

  const remaining = () => Math.max(0, deadline - view.performance.now());

  function render() {
    view.clearTimeout(timer);
    const ms = remaining();
    if (!ms && deadline) {
      deadline = 0;
      error = '';
    }
    message.textContent = ms ? '请在 ' + Math.ceil(ms / 1000) + ' 秒后重试' : error;
    unlock.disabled = touch.disabled = busy || ms > 0;
    if (ms) timer = view.setTimeout(render, (ms % 1000 || 1000) + 15);
  }

  let liteVersion = 0;
  lock.onLite?.((lite) => { liteVersion++; setLiteUi(lite); });
  async function readStatus() {
    const version = liteVersion;
    const state = await lock.status();
    if (version === liteVersion && typeof state.lite === 'boolean') setLiteUi(state.lite);
    touch.classList.toggle('hidden', !state.touchAvailable || !state.touchId);
    deadline = state.retryAfter > 0 ? view.performance.now() + state.retryAfter : 0;
  }

  function markPasswordInvalid() {
    password.setAttribute('aria-invalid', 'true');
    password.focus();
    shakeElement(password);
  }

  function missingPassword() {
    if (busy || remaining()) return;
    error = '请输入解锁密码';
    markPasswordInvalid();
    render();
  }

  /** @param {() => Promise<LockScreenState>} run @param {boolean} byPassword */
  async function tryUnlock(run, byPassword) {
    if (busy || remaining()) return;
    busy = true;
    error = '';
    render();
    try {
      const state = await run();
      if (state.locked === false) {
        unlocked = true;
        card.inert = true;
        card.classList.add(prefersReducedMotion() ? 'hidden' : 'lock-revealing');
      }
    } catch (err) {
      error = String(err.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      if (byPassword) markPasswordInvalid();
      else { shakeElement(card); password.focus(); }
      await readStatus().catch(() => {});
    } finally {
      if (!unlocked) { busy = false; render(); }
    }
  }

  card.addEventListener('animationend', (event) => {
    if (event.target === card && event.animationName === 'lock-reveal') card.classList.add('hidden');
  });
  password.addEventListener('input', () => {
    if (!password.hasAttribute('aria-invalid')) return;
    password.removeAttribute('aria-invalid');
    error = '';
    render();
  });
  password.addEventListener('invalid', (event) => {
    event.preventDefault();
    missingPassword();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy || remaining()) return;
    const value = password.value;
    if (!value) { missingPassword(); return; }
    password.value = '';
    password.removeAttribute('aria-invalid');
    tryUnlock(() => lock.password(value), true);
  });
  touch.addEventListener('click', () => tryUnlock(() => lock.touch(), false));
  quit.addEventListener('click', () => lock.quit().catch(() => {}));
  render();
  readStatus().catch(() => {}).finally(() => { busy = false; render(); });
}

if (globalThis.window?.lockScreen) mountLockScreen(window.lockScreen);
