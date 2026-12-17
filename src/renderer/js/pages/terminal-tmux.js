// @ts-check
import { h, icon, clear, btn, errMsg, errToast, toast, modal, confirmBox, promptBox, duration } from '../ui.js';
import { cfgOf, coreFor, hostLabel } from '../store.js';

const hostOf = (v) => (cfgOf(v.target)?.hosts || []).find((x) => x.id === v.hostId);
const call = (v, method, params) => coreFor(v.target, method, params);

export async function tmuxDialog(v, openNew) {
  const host = hostOf(v);
  const list = h('div.tmux-list', h('div.muted', '正在读取…'));
  const m = modal({
    title: `tmux 会话 · ${hostLabel(host)}`,
    body: h('div', list, h('p.faint', { style: { fontSize: '12px', marginTop: '10px' } }, '接入已有会话会在新标签页中打开。关闭标签页只是断开，会话在服务器上继续运行。')),
    actions: [
      { label: '新建会话…', left: true, onClick: async () => {
        const name = await promptBox({ title: '新建 tmux 会话', label: '会话名（字母、数字、- 和 _）', value: `sshdeck-${Math.random().toString(36).slice(2, 6)}` });
        if (!name) return false;
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) { toast('会话名只能含字母、数字、- 和 _', 'error'); return false; }
        openNew(v.hostId, v.target, { tmux: name });
        return true;
      } },
      { label: '关闭', kind: 'primary' },
    ],
  });
  try {
    const items = await call(v, 'term.tmuxList', { hostId: v.hostId });
    clear(list);
    if (!items.length) list.append(h('div.muted', '服务器上没有 tmux 会话'));
    for (const x of items) {
      list.append(h('div.tmux-row',
        icon('layers'), h('b.mono', x.name),
        h('span.muted', `${x.windows} 个窗口${x.attached ? ` · ${x.attached} 处已接入` : ''}${x.created ? ` · 创建于 ${duration(Date.now() - x.created * 1000)}前` : ''}`),
        h('span.grow'),
        btn('接入', { sm: true, onClick: () => { m.close(); openNew(v.hostId, v.target, { tmux: x.name }); } }),
        btn('结束', { sm: true, kind: 'ghost', onClick: async () => {
          if (!(await confirmBox({ title: '结束 tmux 会话', message: `结束会话「${x.name}」？其中运行的程序会一并结束。`, okText: '结束', danger: true }))) return;
          try { await call(v, 'term.tmuxKill', { hostId: v.hostId, name: x.name }); m.close(); tmuxDialog(v, openNew); } catch (err) { errToast(err); }
        } })));
    }
  } catch (err) { clear(list).append(h('div', { style: { color: 'var(--red)' } }, errMsg(err))); }
}
