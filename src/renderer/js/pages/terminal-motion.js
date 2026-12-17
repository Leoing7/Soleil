// @ts-check
import { h } from '../ui.js';
import { prefersReducedMotion, transientMotion } from '../motion.js';
import { reconnectBanner } from '../reconnect-banner.js';
import { bindDropzone, uploadHint } from './files-dropzone.js';

/** @param {{el: HTMLElement, status: string}} pane @param {(files: File[]) => void} upload @param {() => boolean} [visible] */
export function paneMotion(pane, upload, visible = () => true) {
  const dropzone = bindDropzone(pane.el, pane.el, {
    describe: (event) => pane.status === 'open' && event.dataTransfer.types.includes('Files') ? uploadHint() : null,
    drop: (event) => upload([...event.dataTransfer.files]),
  });
  const outline = h('span.snippet-outline', { 'aria-hidden': 'true' });
  pane.el.append(outline);
  const injection = transientMotion(outline, 'snippet-injected', 280, 'terminal-snippet');
  let queued = false;
  function flushInjection() {
    if (!queued) return;
    if (pane.status !== 'open') { clearInjection(); return; }
    if (visible()) {
      queued = false;
      injection.play();
    }
  }
  function clearInjection() {
    queued = false;
    injection.stop();
  }
  const retry = reconnectBanner(pane.el.ownerDocument);
  retry.el.classList.add('pane-reconnect');
  pane.el.append(retry.el);
  return {
    resetDrop: dropzone.reset,
    retry,
    inject() {
      if (prefersReducedMotion()) return;
      queued = true;
      flushInjection();
    },
    flushInjection,
    clearInjection,
    dispose() {
      clearInjection();
      retry.hide();
      retry.el.remove();
      outline.remove();
      dropzone.dispose();
    },
  };
}

/**
 * @template T
 * @param {Promise<T>} request
 * @param {{status: string, motion: {inject: () => void}}} pane
 * @param {() => unknown} attachedPane
 */
export function flashSentSnippet(request, pane, attachedPane) {
  return request.then((result) => {
    if (result && pane?.status === 'open' && pane === attachedPane()) pane.motion.inject();
    return result;
  });
}
