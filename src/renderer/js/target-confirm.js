// A confirmation belongs to one visit to a machine, even if the user switches away and back.
import { S, subscribe, targetName } from './store.js';
import { h, modal, errToast } from './ui.js';

export function confirmTarget(title, message, okText, execute) {
  const { target, targetEpoch } = S;
  const current = () => S.target === target && S.targetEpoch === targetEpoch;
  const dialog = modal({
    title: title + ' · ' + targetName(target),
    size: 'narrow',
    body: typeof message === 'string' ? h('p', message) : message,
    actions: [{ label: '取消' }, { label: okText, kind: 'solid-danger', value: true }],
    onClose(accepted) {
      unsubscribe();
      if (accepted && current()) execute(target).catch(errToast);
    },
  });
  const unsubscribe = subscribe((kind) => {
    if (kind === 'target' && !current()) dialog.close();
  });
}
