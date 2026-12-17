// @ts-check
import { h, toggleClass } from './ui.js';
import { motionDots } from './motion.js';

export const AGENT_LIVE_MS = 60_000;
export const APPROVAL_MS = 180_000;

/** @param {{status?: string, agentAt?: number}[]} sessions @param {number} now */
export function agentDeadline(sessions, now) {
  let until = 0;
  for (const session of sessions) {
    const time = session?.agentAt;
    if (session?.status === 'open' && time > 0 && time <= now + 5000) until = Math.max(until, time + AGENT_LIVE_MS);
  }
  return until > now ? until : 0;
}

/** @param {Document} doc */
export function mcpBadge(doc) {
  return h('span.mcp-motion-badge.hidden', { 'aria-hidden': 'true' }, motionDots(doc));
}

/** @param {HTMLElement} dialog @param {boolean} danger @param {boolean} timed */
export function mountApprovalMotion(dialog, danger, timed) {
  const meter = h('span.approval-timer', { 'aria-hidden': 'true' }, h('span'));
  const edge = h('span.approval-edge', { 'aria-hidden': 'true' });
  if (timed) {
    meter.setAttribute('data-timed', '');
    meter.style.setProperty('--approval-duration', APPROVAL_MS + 'ms');
  }
  toggleClass(dialog, 'is-danger', danger);
  dialog.append(edge, meter);
  return () => { edge.remove(); meter.remove(); };
}

/** @param {{tool?: string}} entry */
export function isAgentActivity(entry) {
  return typeof entry?.tool === 'string' && entry.tool !== '（认证失败）';
}

/** @typedef {{id: string, target?: string}} PromptReceipt */

/**
 * The bridge replays pending prompts when the app unlocks. The snapshot identifies
 * them, but has no age, so only new receipts get a fresh countdown.
 * @template {PromptReceipt} Prompt
 * @param {Document} doc
 * @param {() => Promise<Prompt[]>} readPending
 */
export function approvalClock(doc, readPending) {
  /** @param {PromptReceipt} prompt */
  const key = ({ id, target }) => JSON.stringify([target || 'local', id]);
  let version = 0;
  let disposed = false;
  /** @type {Set<Set<string>>} */
  const reads = new Set();
  /** @type {Set<string> | null} */
  let queued = null;

  async function refresh() {
    const read = ++version;
    const cancelled = new Set();
    queued = null;
    reads.add(cancelled);
    try {
      const pending = (await readPending()).filter((prompt) => !cancelled.has(key(prompt)));
      if (read === version) queued = new Set(pending.map(key));
      return disposed ? [] : pending;
    } catch { return []; }
    finally { reads.delete(cancelled); }
  }

  function onVisibility() {
    if (doc.visibilityState === 'visible') refresh();
    else { version++; queued = null; }
  }

  doc.addEventListener('visibilitychange', onVisibility);
  return {
    refresh,
    /** @param {PromptReceipt} prompt */
    timed: (prompt) => doc.visibilityState === 'visible' && !!queued && !queued.has(key(prompt)),
    /** @param {PromptReceipt} prompt */
    cancel(prompt) {
      const id = key(prompt);
      queued?.delete(id);
      for (const cancelled of reads) cancelled.add(id);
    },
    dispose() {
      disposed = true;
      doc.removeEventListener('visibilitychange', onVisibility);
      version++;
      queued = null;
    },
  };
}
