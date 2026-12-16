'use strict';
const HOLDS = { 'conn.hold': 'conn.release', 'mon.watch': 'mon.unwatch', 'tail.open': 'tail.close', 'journal.open': 'tail.close' };
const RELEASES = new Set(Object.values(HOLDS));

// Leases belong to the renderer generation that requested them, including while the RPC is pending.
function createLeaseTracker(call, callTarget) {
  const leasesBy = new Map(); // webContents -> Set of "<target>\n<release method>\n<id>"
  const leaseOwners = new WeakMap();
  function releaseLease(key) {
    const [target, method, id] = key.split('\n');
    callTarget(target, method, { id }).catch(() => {});
  }

  function watchLeaseOwner(wc) {
    let owner = leaseOwners.get(wc);
    if (!owner) {
      owner = { generation: 0 };
      leaseOwners.set(wc, owner);
      const retire = () => {
        owner.generation++;
        const leases = leasesBy.get(wc);
        leasesBy.delete(wc);
        for (const key of leases || []) releaseLease(key);
      };
      wc.once('destroyed', retire);
      wc.on('render-process-gone', retire);
    }
    return owner;
  }

  async function callWithLease(wc, method, params) {
    const remote = method === 'remote.call';
    const target = remote ? params?.id : 'local';
    const op = remote ? params?.method : method;
    const args = (remote ? params?.params : params) || {};
    const release = Object.hasOwn(HOLDS, op) ? HOLDS[op] : null;
    const owner = release && !wc.isDestroyed() ? watchLeaseOwner(wc) : null;
    const generation = owner?.generation;
    const result = await call(method, params);
    if (RELEASES.has(op)) {
      const key = `${target}\n${op}\n${args.id}`;
      for (const leases of leasesBy.values()) leases.delete(key);
    } else if (release) {
      const id = typeof result === 'string' ? result : result?.id;
      if (typeof id === 'string') {
        const key = `${target}\n${release}\n${id}`;
        if (!owner || wc.isDestroyed() || generation !== owner.generation) releaseLease(key);
        else {
          if (!leasesBy.has(wc)) leasesBy.set(wc, new Set());
          leasesBy.get(wc).add(key);
        }
      }
    }
    return result;
  }

  function retireResult(wc, method, params, result) {
    const op = method === 'remote.call' ? params?.method : method;
    if (!Object.hasOwn(HOLDS, op)) return;
    const id = typeof result === 'string' ? result : result?.id;
    const target = method === 'remote.call' ? params?.id : 'local';
    const key = [target, HOLDS[op], id].join('\n');
    if (leasesBy.get(wc)?.delete(key)) releaseLease(key);
  }

  return { callWithLease, retireResult, clear: () => leasesBy.clear() };
}

module.exports = { createLeaseTracker };
