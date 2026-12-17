// Folders a host's users go back to: bookmarks (saved with the host, shared by the files page and
// terminals) and recently opened folders (this computer only, per machine and host).
import { cfgOf, coreFor } from './store.js';

const RECENT_MAX = 15;
const key = (target, hostId) => `sshdeck.recent.${target}.${hostId}`;
const read = (k) => { try { const v = JSON.parse(localStorage.getItem(k) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };

export function recent(target, hostId) { return read(key(target, hostId)).filter((x) => typeof x === 'string'); }

export function addRecent(target, hostId, p) {
  if (!p || !hostId) return;
  const list = [p, ...recent(target, hostId).filter((x) => x !== p)].slice(0, RECENT_MAX);
  try { localStorage.setItem(key(target, hostId), JSON.stringify(list)); } catch {}
}

const hostOn = (target, hostId) => (cfgOf(target)?.hosts || []).find((x) => x.id === hostId);
export function bookmarks(target, hostId) { return (hostOn(target, hostId)?.bookmarks || []).slice(); }
export const isBookmarked = (target, hostId, p) => bookmarks(target, hostId).includes(p);

// Saved through the configuration of the machine the host belongs to.
export async function setBookmark(target, hostId, p, on) {
  const h = hostOn(target, hostId);
  if (!h) throw new Error('主机不存在');
  const list = bookmarks(target, hostId).filter((x) => x !== p);
  if (on) list.unshift(p);
  const next = { ...h, bookmarks: list };
  for (const k of ['hasPassword', 'hasPassphrase', 'suUsers']) delete next[k];
  if (target === 'local') return window.deck.invoke('cfg:saveHost', next, {});
  return coreFor('local', 'remote.call', { id: target, method: 'cfg.saveHost', params: [next, {}] });
}
