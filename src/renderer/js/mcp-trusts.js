// @ts-check
import { h, btn, toast, errToast, confirmBox, reconcile, setAttr, setText, toggleClass } from './ui.js';
import { S, targetName } from './store.js';

/** @typedef {{
 * grantId: string, sessionTag: string, client: string, scopeLabel: string,
 * target: string | null, hostName: string | null, expiresAt: number | null, untilExit: boolean
 * }} TrustGrant */

/** @param {number} milliseconds */
function remainingLabel(milliseconds) {
  const seconds = Math.ceil(milliseconds / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return '剩 ' + (hours ? hours + ' 小时 ' : '') + (minutes % 60) + ' 分 ' + (seconds % 60) + ' 秒';
}

export function createTrustPanel() {
  const deck = window.deck;
  /** @type {TrustGrant[]} */
  let grants = [];
  let status;
  let busy = false;
  let timer;
  const stopClock = () => { clearInterval(timer); timer = undefined; };
  const list = h('div.trust-list');
  const empty = h('div.muted.trust-empty');
  const count = h('span.badge.amber.hidden', { 'aria-live': 'polite' });
  const stop = btn('一键收回全部', { sm: true, kind: 'danger', icon: 'shieldOff', onClick: async () => {
    if (await confirmBox({ title: '收回全部免确认授权', message: `收回 ${grants.length} 项授权后，智能体的每次操作都需重新确认。`, okText: '全部收回', danger: true })) revoke({ all: true });
  } });
  const element = h('div.card.set-card.trust-panel',
    h('div.set-row.trust-head', h('div.label', h('b', '当前生效的免确认授权', count)), stop),
    empty, list);

  /**
   * @param {HTMLElement} el
   * @param {TrustGrant} grant
   * @param {number} now
   */
  function updateRow(el, grant, now) {
    const client = el.querySelector('.trust-client');
    const scope = el.querySelector('.trust-scope');
    const time = el.querySelector('.trust-time');
    const bar = el.querySelector('progress');
    const remove = el.querySelector('button');
    const duration = Math.max(1, Number(status?.trustMinutes) * 60_000 || 1);
    const remaining = Math.max(0, (grant.expiresAt ?? now) - now);
    setText(client, grant.client);
    setAttr(client, 'title', grant.client);
    const detail = [grant.scopeLabel, grant.target ? targetName(grant.target) : '', grant.hostName].filter(Boolean).join(' · ');
    setText(scope, detail);
    setAttr(scope, 'title', detail);
    setText(time, grant.untilExit ? '直到退出' : remainingLabel(remaining));
    toggleClass(bar, 'hidden', grant.untilExit);
    setAttr(bar, 'max', duration);
    setAttr(bar, 'value', Math.min(remaining, duration));
    remove.disabled = busy;
  }

  function render() {
    const now = Date.now();
    const active = grants.filter((grant) => grant.untilExit || (grant.expiresAt ?? 0) > now);
    const supported = Array.isArray(status?.trusts);
    const focused = list.contains(document.activeElement);
    stop.disabled = busy || !supported || !status.enabled;
    toggleClass(count, 'hidden', !active.length);
    setText(count, active.length ? active.length + ' 条' : '');
    toggleClass(empty, 'hidden', !!active.length);
    setText(empty, status && !supported ? '后台版本较旧，请更新后查看免确认授权' : '当前无生效中的免确认授权');
    reconcile(list, active, {
      key: (grant) => grant.grantId,
      create: (grant) => {
        const el = h('div.trust-row',
          h('div.trust-label', h('b.trust-client.ellipsis'), h('code.trust-tag.mono', grant.sessionTag),
            h('span.trust-scope.ellipsis')),
          h('div.trust-lifetime', h('span.trust-time'), h('progress.trust-progress', { 'aria-label': '授权剩余时长' })),
          btn('撤销', { sm: true, onClick: () => revoke({ grantId: grant.grantId }) }));
        updateRow(el, grant, now);
        return el;
      },
      update: (el, grant) => updateRow(el, grant, now),
    });
    if (focused && document.activeElement === document.body && !stop.disabled) stop.focus({ preventScroll: true });
    if (S.page !== 'settings' || !active.some((grant) => !grant.untilExit)) stopClock();
    else if (timer === undefined) {
      timer = setInterval(() => {
        if (!element.isConnected) stopClock();
        else render();
      }, 1000);
    }
  }

  /** @param {{grantId?: string, all?: boolean}} selection */
  async function revoke(selection) {
    if (busy || !element.isConnected) return;
    busy = true;
    render();
    try {
      const result = await deck.core('mcp.revokeTrust', selection);
      if (!element.isConnected) return;
      grants = result.trusts;
      toast(selection.all ? '已收回全部免确认授权' : result.count ? '已撤销授权' : '该授权已不再生效', 'ok');
    } catch (err) { errToast(err); }
    finally {
      busy = false;
      if (element.isConnected) render();
    }
  }

  return {
    element,
    refresh(next) {
      if (status === next && status !== undefined) return;
      status = next;
      grants = Array.isArray(next?.trusts) ? next.trusts : [];
      render();
    },
    dispose: stopClock,
  };
}
