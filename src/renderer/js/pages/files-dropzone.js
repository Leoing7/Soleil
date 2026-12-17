// @ts-check
import { h, setText, toggleClass } from '../ui.js';

/** @param {string} [path] */
export const uploadHint = (path) => path ? '松手上传到 ' + path : '松手上传到当前目录';

/**
 * @param {HTMLElement} area
 * @param {HTMLElement} owner
 * @param {{
 *   describe: (event: DragEvent) => string | null,
 *   drop: (event: DragEvent) => void,
 *   clear?: () => void,
 * }} options
 */
export function bindDropzone(area, owner, { describe, drop, clear }) {
  const view = owner.ownerDocument.defaultView;
  const label = h('span.dropzone-label');
  const layer = h('div.motion-dropzone', { 'aria-hidden': 'true' }, label);
  owner.append(layer);
  let depth = 0;
  let pending;

  function reset() {
    view.clearTimeout(pending);
    pending = undefined;
    depth = 0;
    toggleClass(layer, 'dropzone-visible', false);
    clear?.();
  }

  /** @param {DragEvent} event */
  function mark(event) {
    if (!event.dataTransfer) return;
    const hint = describe(event);
    if (hint === null) return;
    view.clearTimeout(pending);
    pending = undefined;
    depth = event.type === 'dragenter' ? depth + 1 : Math.max(depth, 1);
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setText(label, hint);
    toggleClass(layer, 'dropzone-visible', !!hint);
  }

  /** @param {DragEvent} event */
  function leave(event) {
    if (!depth) return;
    depth--;
    const related = /** @type {Node | null} */ (event.relatedTarget);
    if (related?.nodeType && area.contains(related)) {
      depth = Math.max(1, depth);
      return;
    }
    // Native drags can omit relatedTarget on child transitions. A following enter or over
    // keeps the same layer visible; a real departure clears it even with unmatched enters.
    if (related && depth === 0) { reset(); return; }
    view.clearTimeout(pending);
    pending = view.setTimeout(reset, 55);
  }

  /** @param {DragEvent} event */
  function finish(event) {
    const accepted = !!event.dataTransfer && describe(event) !== null;
    reset();
    if (accepted) { event.preventDefault(); drop(event); }
  }

  area.addEventListener('dragenter', mark);
  area.addEventListener('dragover', mark);
  area.addEventListener('dragleave', leave);
  area.addEventListener('dragend', reset);
  area.addEventListener('drop', finish);
  return { reset, dispose() {
    reset();
    area.removeEventListener('dragenter', mark);
    area.removeEventListener('dragover', mark);
    area.removeEventListener('dragleave', leave);
    area.removeEventListener('dragend', reset);
    area.removeEventListener('drop', finish);
    layer.remove();
  } };
}
