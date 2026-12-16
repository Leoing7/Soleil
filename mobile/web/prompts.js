// @ts-check
import { call, notify, on } from './bridge.js';
import { checkbox, input, label, modal, muted } from './ui.js';

const queue = [];
let active;
let dialog;

function advance() {
  if (active || queue.length === 0) return;
  const data = queue.shift();
  active = data;
  let accepted = false;
  let cancelled = false;
  const kind = data.kind;
  const hostKey = kind === 'hostkey';
  const interactive = kind === 'kbd';
  const form = hostKey
    ? [muted(data.host + ':' + data.port + ' · ' + data.keyType), muted(data.fingerprint), muted('请核对指纹，然后选择是否信任。')]
    : [data.message ? muted(data.message) : null,
      ...(interactive ? data.prompts.map((p, i) => label(p.prompt || '输入', input('value' + i, '', { type: p.echo ? 'text' : 'password', maxlength: 4096 })))
        : [label(kind === 'passphrase' ? '口令' : '密码', input('value', '', { type: 'password', maxlength: 4096, required: true }))]),
      data.canRemember ? checkbox('保存到本机', 'remember') : null];
  dialog = modal(hostKey ? '确认主机密钥' : data.title || 'SSH 认证', form, {
    id: 'ssh-prompt', accept: hostKey ? '信任' : '继续', submit: async (fields, _, root) => {
      let answer = { value: fields.get('value'), remember: fields.has('remember') };
      if (hostKey) answer = { accept: true };
      if (interactive) answer = { values: data.prompts.map((_, i) => fields.get('value' + i)) };
      await call('prompt.answer', { id: data.id, answer });
      root.reset();
      accepted = true;
    },
  });
  dialog.addEventListener('close', () => {
    if (!accepted && !cancelled) notify('prompt.answer', { id: data.id, answer: null });
    active = null;
    dialog = null;
    advance();
  }, { once: true });
  dialog.cancelPrompt = () => { cancelled = true; dialog.close(); };
}

on('prompt', (data) => {
  queue.push(data);
  advance();
});
on('prompt.cancel', ({ id }) => {
  if (active?.id === id) dialog?.cancelPrompt();
  const position = queue.findIndex((p) => p.id === id);
  if (position >= 0) queue.splice(position, 1);
});
on('deck.hidden', () => {
  queue.length = 0;
  dialog?.cancelPrompt();
});
