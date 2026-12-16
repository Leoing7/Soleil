import { copyChip, h, modal, btn, toast, errToast, errMsg, confirmBox, promptBox, checkbox } from '../ui.js';
import { S, coreFor, cfgOf, stateOf, featuresOf, hostLabel } from '../store.js';

const deck = window.deck;
const update = '请更新远程机器上的 Soleil';

export function authorizedKeys(host, target = S.target) {
  const features = featuresOf(target);
  if (features && !features.includes('keys.authorized')) { toast(update, 'error'); return; }
  const list = h('div.list');
  const source = new Map();
  let local = new Set();
  let data;
  let notes = S.local.cfg?.settings.keyNotes || {};
  let writing = false;
  const status = h('p.muted', '正在读取远端公钥…');
  const compare = btn('比对其他主机', { onClick: selectHosts });
  compare.disabled = true;
  modal({
    title: '远端公钥 · ' + hostLabel(host),
    size: 'wide', body: h('div.form.authorized-keys', status, list),
    actions: [{ label: '关闭' }, { label: '重新读取', left: true, onClick: async () => { await load(); return false; } }],
  });
  status.after(h('div.row', compare));
  load().catch(errToast);

  function noteKey(row) { return JSON.stringify([target, host.id, row.fingerprint]); }

  function draw() {
    status.textContent = data.file;
    compare.disabled = false;
    list.replaceChildren(...data.rows.map((row) => {
      if (row.kind !== 'key') return h('div.card.item', h('span.mono', String(row.line)),
        h('div.item-main', h('span.muted', row.kind === 'comment' ? '注释' : '无法识别'), h('div.mono', row.text)));
      const found = [...source].filter(([, fingerprints]) => fingerprints.has(row.fingerprint)).map(([other]) => '主机 ' + hostLabel(other));
      if (local.has(row.fingerprint)) found.unshift('本机');
      const id = noteKey(row);
      const note = btn('备注', { sm: true, onClick: async () => {
        const value = await promptBox({ title: '公钥备注', label: row.fingerprint, value: notes[id] || '', mono: false });
        if (value === null) return;
        try { notes = await deck.invoke('cfg:keyNote', { target, hostId: host.id, fingerprint: row.fingerprint, note: value }); draw(); }
        catch (err) { errToast(err); }
      } });
      const revoke = btn('吊销', { sm: true, kind: 'danger', disabled: row.protected || writing,
        title: row.protected ? '当前 SSH 登录正在使用此公钥' : '', onClick: () => remove(row).catch(errToast) });
      return h('div.card.item', h('span.mono', String(row.line)),
        h('div.item-main',
          h('div.item-title', h('span.mono', row.type), copyChip(row.fingerprint)),
          h('div.item-line', row.comment, row.options ? h('span.mono', row.options) : null),
          found.length ? h('div.muted', found.join(' · ')) : null,
          row.protected ? h('div.warn', '当前 SSH 登录正在使用') : null,
          notes[id] ? h('div.muted', notes[id]) : null),
        h('div.item-actions', note, revoke));
    }));
    if (!data.rows.length) list.append(h('p.muted', '该文件暂无公钥'));
  }

  async function load() {
    try {
      data = await coreFor(target, 'keys.authorized', { hostId: host.id });
      try { local = new Set(await coreFor('local', 'keys.publicFiles', {})); } catch (err) { errToast(err); }
      draw();
    } catch (err) {
      status.textContent = target !== 'local' && /未知方法/.test(errMsg(err)) ? update : errMsg(err);
    }
  }

  function selectHosts() {
    const connected = new Set((stateOf(target)?.conns || []).filter((c) => c.state === 'ready').map((c) => c.hostId));
    const choices = (cfgOf(target)?.hosts || []).filter((other) => other.id !== host.id)
      .map((other) => ({ other, check: checkbox(hostLabel(other), connected.has(other.id)) }));
    modal({
      title: '比对其他主机',
      body: h('div.form', h('p.muted', '读取所选主机上的公钥文件。'),
        ...(choices.length ? choices.map(({ check }) => check) : [h('p.muted', '暂无可比对的主机')])),
      actions: [
        { label: '取消' },
        ...(choices.length ? [{ label: '比对', kind: 'primary', onClick: async () => {
          source.clear();
          for (const { other, check } of choices) {
            if (!check.input.checked) continue;
            try { source.set(other, new Set(await coreFor(target, 'keys.publicFiles', { hostId: other.id }))); }
            catch (err) { toast(hostLabel(other) + '：' + errMsg(err), 'error'); }
          }
          draw();
          toast('公钥比对完成', 'ok');
        } }] : []),
      ],
    });
  }

  async function remove(row) {
    if (writing || row.protected) return;
    const selected = data;
    writing = true;
    draw();
    try {
      if (!await confirmBox({ title: '吊销远端公钥', message: '将备份公钥文件，然后删除第 ' + row.line + ' 行的公钥 ' + row.fingerprint + '。',
        okText: '确认吊销', danger: true })) return;
      if (selected.uncertain && !await confirmBox({ title: '确认当前登录仍可用',
        message: '无法确定当前登录使用的公钥。请确认仍有其他方式登录这台主机。',
        okText: '仍然吊销', danger: true })) return;
      const result = await coreFor(target, 'keys.revoke', {
        hostId: host.id, line: row.line, version: selected.version, acceptUncertain: selected.uncertain,
      });
      toast('已吊销公钥。备份：' + result.backup, 'ok');
      await load();
    } finally { writing = false; draw(); }
  }
}
