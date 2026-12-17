// @ts-check
import { h, icon, btn, iconBtn, bytes, duration, errToast, reconcile, setAttr, setText, toggleClass, pager } from '../ui.js';
import { motionCheck, transientMotion } from '../motion.js';

/** @param {HTMLElement} el */
export function transferProgress(el) {
  const flash = transientMotion(el, 'transfer-sweep', 560);
  let last;
  /** @param {string} status */
  function update(status) {
    if (status === last) return;
    if (last === 'running' && status === 'done') flash.play();
    else flash.stop();
    last = status;
    setAttr(el, 'data-transfer', status);
  }
  return { update, dispose: flash.stop };
}

function transferLabel(x, pct, measured) {
  const size = x.via ? x.total / 2 : x.total;
  if (x.status === 'running') {
    const phase = !x.via ? '' : x.phase === 2
      ? (x.kind === 'upload' ? ' · 第 2 步：传到主机' : ' · 第 2 步：传回本机')
      : ' · 第 1 步：传到中转机器';
    const speed = measured && x.speed > 0 ? `${bytes(x.speed)}/s` : null;
    const eta = measured && x.eta > 0 ? `剩余 ${duration(x.eta * 1000)}` : null;
    return [pct + '%' + phase, speed, eta, bytes(size), x.files > 1 ? `${x.filesDone}/${x.files} 个文件` : null].filter(Boolean).join(' · ');
  }
  if (x.status === 'done') return '完成 · ' + bytes(size) + (x.verify ? ' · 已校验' : '');
  return x.status === 'cancelled' ? '已取消' : x.error;
}

export function transferQueue(root, actions) {
  const list = h('div.transfer-rows');
  const footer = h('div.row.transfer-footer', btn('清除已完成', { sm: true, kind: 'ghost', onClick: actions.clear }));
  let latest = [];
  const paging = pager({ size: 20, onChange: () => paint(latest) });
  root.append(list, paging.bar, footer);
  const rows = new WeakMap();
  let nodes = new Map();
  const key = (job) => JSON.stringify([job.target, job.id]);

  function create(job) {
    let current = job;
    const name = h('span');
    const host = h('span.muted');
    const fill = h('i');
    const progress = h('div.transfer-progress', h('div.bar', fill), motionCheck(root.ownerDocument, 'transfer-check'));
    const motion = transferProgress(progress);
    const label = h('div.muted.transfer-label.ellipsis');
    const retry = h('span.muted', '重连中');
    const resume = btn('继续', { sm: true, title: '从中断处继续', onClick: () => actions.resume(current).catch(errToast) });
    const cancel = iconBtn('x', '取消传输', () => actions.cancel(current).catch(errToast));
    const reveal = iconBtn('folderOpen', '在文件夹中显示', async () => {
      try {
        if (current.localTarget) await window.deck.invoke('app:showItem', current.localTarget);
        else if (current.localDir) {
          const error = await window.deck.invoke('app:openPath', current.localDir);
          if (error) throw new Error(error);
        }
      } catch (err) { errToast(err); }
    });
    const ic = job.kind === 'upload' ? 'upload' : job.kind === 'copy' ? 'send' : job.kind === 'sync' ? 'refresh' : 'download';
    const row = h('div.job', icon(ic), h('div.grow.ellipsis', name, host), progress, label, retry, resume, cancel, reveal);
    function update(x) {
      current = x;
      const pct = x.status === 'done' ? 100 : x.total ? Math.min(100, Math.round(x.done / x.total * 100)) : 0;
      const text = transferLabel(x, pct, actions.canMeasure?.(x) ?? x.target === 'local');
      setAttr(row, 'class', 'job ' + x.status);
      setText(name, x.label);
      setText(host, '  ' + actions.hostName(x));
      if (fill.style.width !== pct + '%') fill.style.width = pct + '%';
      setText(label, text);
      setAttr(label, 'title', text);
      setAttr(retry, 'title', x.current || null);
      toggleClass(retry, 'hidden', x.status !== 'running' || !x.retry);
      toggleClass(resume, 'hidden', x.status !== 'error' || !x.resumable);
      toggleClass(cancel, 'hidden', x.status !== 'running');
      toggleClass(reveal, 'hidden', x.kind !== 'download' || x.status !== 'done' || x.target !== 'local' || !x.localDir);
      motion.update(x.status);
    }
    rows.set(row, { update, dispose: motion.dispose });
    update(job);
    return row;
  }

  const paint = (jobs) => {
    latest = jobs;
    const previous = nodes;
    nodes = reconcile(list, paging.slice(jobs), { key, create, update: (row, job) => rows.get(row).update(job) });
    for (const [id, row] of previous) if (!nodes.has(id)) rows.get(row).dispose();
    toggleClass(footer, 'hidden', !jobs.some((job) => job.status !== 'running'));
    toggleClass(root, 'hidden', !jobs.length);
  };
  return paint;
}
