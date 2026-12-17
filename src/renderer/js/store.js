// @ts-check
// Shared renderer state and a tiny pub/sub.
//
// The window can operate on this computer ("local") or on a remote machine that runs its own
// Soleil core. S.cfg / S.state always describe the machine currently selected (S.target);
// S.local and S.remotes keep every machine's copy.
export const S = {
  cfg: null,       // active machine: { hosts, tunnels, knownHosts, settings, remotes?, machine? }
  state: null,     // active machine's core snapshot { tunnels, conns, terms, jobs, core, remotes? }
  local: { cfg: null, state: null },
  remotes: {},     // remote id -> { cfg, state, link }
  target: 'local',
  targetEpoch: 0,
  info: null,      // app:info
  coreUp: true,
  page: null,
};

const deck = window.deck;
const subs = new Set();
export function subscribe(fn) { subs.add(fn); return () => subs.delete(fn); }
export function notify(kind, data) { for (const fn of subs) { try { fn(kind, data); } catch (e) { console.error(e); } } }

export const hostById = (id) => (S.cfg?.hosts || []).find((h) => h.id === id);
export const tunnelState = (id) => (S.state?.tunnels || []).find((t) => t.id === id);
export const connState = (hostId) => (S.state?.conns || []).find((c) => c.hostId === hostId);
export const hostLabel = (h) => (h ? h.name || h.host : '（已删除的主机）');
export const hostAddr = (h) => (h ? `${h.username ? h.username + '@' : ''}${h.host}${h.port && h.port !== 22 ? ':' + h.port : ''}` : '');

// ---- machines ----
export const isRemote = () => S.target !== 'local';
export const remoteDefs = () => S.local.cfg?.remotes || [];
export const remoteDef = (id) => remoteDefs().find((r) => r.id === id);
export const localHost = (id) => (S.local.cfg?.hosts || []).find((h) => h.id === id);
export function targetName(t = S.target) { return t === 'local' ? '本机' : (remoteDef(t)?.name || '远程机器'); }
export function cfgOf(t) { return t === 'local' ? S.local.cfg : S.remotes[t]?.cfg; }
export function stateOf(t) { return t === 'local' ? S.local.state : S.remotes[t]?.state; }
export function linkOf(id) { return S.remotes[id]?.link || (S.local.state?.remotes || []).find((l) => l.id === id) || null; }
// What the core of a remote machine offers (core.info features); null when not known yet or for this computer.
export function featuresOf(t) { return t === 'local' ? null : linkOf(t)?.info?.features || null; }

// Core calls for a given machine; remote ones are relayed by the local core.
export function coreFor(t, method, params) {
  return t === 'local' ? deck.core(method, params) : deck.core('remote.call', { id: t, method, params });
}

// A remote machine's hosts without switching the window to it (system monitor, log viewer).
export async function ensureRemote(id) {
  if (id === 'local') return;
  const r = S.remotes[id];
  if (r && r.cfg && r.link && r.link.status === 'connected') return;
  const link = await deck.core('remote.connect', { id });
  const cfg = await deck.core('remote.call', { id, method: 'cfg.get', params: [] });
  S.remotes[id] = { ...(S.remotes[id] || {}), ...(link ? { link } : {}), cfg };
}

export const api = {
  core: (method, params) => coreFor(S.target, method, params),
  // Configuration edits: the GUI's own store for this computer, the remote core's store otherwise.
  cfg: (name, ...args) => (S.target === 'local'
    ? deck.invoke(`cfg:${name}`, ...args)
    : deck.core('remote.call', { id: S.target, method: `cfg.${name}`, params: args })),
};
