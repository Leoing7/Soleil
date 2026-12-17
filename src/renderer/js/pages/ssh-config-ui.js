import { h, clear, btn, field, input, checkbox, modal, confirmBox, select, toast, errToast, setAttr } from '../ui.js';
import { S, remoteDef, subscribe, cfgOf } from '../store.js';
import { autoAlias } from '../names.js';
import { hostConfig } from './host-batch.js';

const deck = window.deck;
const dismissed = new Set();
const label = (src) => src.file + ':' + src.line;
const safe = fn => (...args) => Promise.resolve().then(() => fn(...args)).catch(errToast);

function copyInclude(status) {
  return btn('复制该行', {sm:true,onClick:safe(async () => { await deck.invoke('clip:write',status.include); toast('已复制 Include 行','ok'); })});
}
async function includePreview(target) {
  const preview = await hostConfig(target,'sshIncludePreview');
  if (preview.target) {
    modal({title:'SSH 配置是符号链接',body:h('div.form',h('p.mono',preview.target),h('code',preview.line),copyInclude({include:preview.line})),actions:[{label:'关闭'}]}); return;
  }
  if (await confirmBox({title:'添加 Include',message:h('pre.code',preview.diff),okText:'确认写入'})) await hostConfig(target,'sshIncludeApply',preview.token);
}

export function configBanner(target, status, hosts, editHost) {
  const box = h('div.ssh-config-banner');
  if (!status?.enabled || status.portable) return box;
  if (status.pending) {
    const check = checkbox('在 ~/.ssh/config 顶部添加 Include',!status.link);
    check.input.disabled = !!status.link;
    const preview = h('pre.code'), details = h('details',h('summary','查看配置改动'),preview);
    details.addEventListener('toggle',safe(async () => {
      if (details.open) preview.textContent = (await hostConfig(target,'sshIncludePreview')).diff || 'Include 已存在';
    }));
    const collisions = hosts.filter(x=>x.migrationAlias);
    box.append(h('section.card.set-card.form',h('strong','主机配置已升级'),h('div','主机已存入标准 SSH 配置。密码、密钥、隧道和笔记均已保留，原配置已备份。'),
      check,details,status.link ? h('div.row',h('code',status.link),copyInclude(status)) : null,
      collisions.length ? h('details',h('summary','迁移时因重名暂定别名'),collisions.map(x=>btn(x.alias,{sm:true,onClick:()=>editHost(x)}))) : null,
      btn('完成',{kind:'primary',onClick:safe(async () => {
        if (check.input.checked) {
          const p = await hostConfig(target,'sshIncludePreview');
          if (p.diff && !await confirmBox({title:'确认 SSH 配置改动',message:h('pre.code',p.diff),okText:'确认写入'})) return;
          await hostConfig(target,'sshIncludeApply',p.token);
        } else await hostConfig(target,'sshDismiss');
        toast('备份位于 '+status.backup,'ok');
      })})));
  } else if ((!status.covered || status.legacy) && !dismissed.has(target)) {
    box.append(h('div.callout.row',h('span','终端 SSH 配置'),btn('预览并添加',{sm:true,onClick:safe(()=>includePreview(target))}),copyInclude(status),
      btn('暂不修改',{sm:true,onClick:()=>{dismissed.add(target);clear(box);}})));
  }
  return box;
}

export function sshSettings() {
  const target = 'local', status = S.local.cfg?.sshConfig;
  if (!status) return null;
  return h('section#ssh-storage.ssh-storage-settings',h('div.section-title','本机 SSH 配置'),h('div.card.set-card.form',
    status.enabled ? [
      h('code',status.managed),h('div',status.portable ? '便携数据目录' : status.covered ? 'Include 已添加':'Include 尚未添加'),
      !status.portable && (!status.covered || status.legacy) ? btn('预览并添加',{sm:true,onClick:safe(()=>includePreview(target))}):null,
      status.backup ? h('div.muted','最近备份 '+status.backup):null,
      btn('回退到迁移前',{sm:true,onClick:safe(async () => {
        if (await confirmBox({title:'本机 SSH 配置回退到迁移前',message:'恢复本机升级时的主机和设置，并备份当前配置。',okText:'回退',danger:true})) await hostConfig(target,'sshUndo');
      })})] : btn('重新启用 SSH 配置',{onClick:safe(()=>hostConfig(target,'sshEnable'))})));
}

export function relink(x) {
  const target = S.target;
  const options = S.cfg.hosts.filter(h=>h.sshSource?.kind === 'manual').map(h=>({value:h.alias,label:h.alias}));
  if (!options.length) { toast('没有可关联的手写别名'); return; }
  const which = select(options,options[0].value);
  modal({title:'重新关联主机',body:field('配置中的别名',which),actions:[{label:'取消'},{label:'关联',kind:'primary',
    onClick:()=>hostConfig(target,'sshRelink',{id:x.id,alias:which.value})}]});
}
function editor(target,x) {
  if (target === 'local') return deck.invoke('app:openPath',x.sshSource.file).then(err=>{if(err) throw new Error(err);});
  const through = remoteDef(target)?.hostId;
  if (!through) throw new Error('找不到此远程机器的 SSH 连接');
  return deck.invoke('edit:open','local',through,x.sshSource.file,{});
}

export function aliasEditor(target,x,fields) {
  const control = input({value:x.alias || '',mono:true,'aria-label':'SSH 别名'}), hint = h('small.muted.mono');
  const src = x.sshSource, manual = src?.kind === 'manual', out = h('pre.code');
  const section = h('details',h('summary','ssh_config 预览'),out);
  const warn = h('div.callout.hidden'), info = h('div.form',warn);
  let edited = !!x.id, last = 0, timer;
  function update() {
    if (!edited) control.value = autoAlias(fields.name.value || fields.host.value);
    const alias = control.value;
    const collision = cfgOf(target)?.hosts.some(h=>h.id !== x.id && h.sshSource?.kind !== 'missing' && h.alias?.toLowerCase() === alias.toLowerCase());
    // eslint-disable-next-line no-control-regex -- Reject control characters in SSH syntax.
    const bad = !alias || /^[-.]/.test(alias) || !/^[\p{L}\p{N}_.+-]+$/u.test(alias) || /[\s*?!#"'=\\/,:%@\x00-\x1f\x7f-\x9f]/.test(alias) || alias.length>255;
    const message = collision ? 'SSH 别名已存在' : bad ? '请输入合法的 SSH 别名' : '';
    hint.textContent = message || '命令行：ssh '+alias;
    setAttr(control,'aria-invalid',message ? 'true':null);
    return message;
  }
  fields.name.addEventListener('input',update); fields.host.addEventListener('input',update);
  control.addEventListener('input',()=>{edited=true;update();}); update();
  if (manual) info.append(h('div.row', h('code',label(src)),btn('在编辑器中打开',{sm:true,onClick:safe(()=>editor(target,x))})),
    src.reason ? h('span.muted',src.reason+'，请在编辑器中修改连接参数') : '',
    src.forwards?.length ? btn('导入 '+src.forwards.length+' 条端口转发为隧道',{sm:true,onClick:safe(async () => {
      await hostConfig(target,'sshForwards',x.id); toast('已导入端口转发','ok');
    })}):'');
  const inherited = Object.entries(src?.origins || {}).filter(([,o])=>[o].flat().some(v=>v.inherited));
  if (inherited.length) section.append(h('div.muted',inherited.map(([k,o])=>h('div',k+' '+([o].flat()[0].value || '')+' · 继承自 '+label([o].flat()[0])))));
  return {control,field:field('SSH 别名',control,hint),info,section,update,
    connect(form,collect,reopen) {
      const refresh = async () => {
        if (!section.open || !form.isConnected) return;
        const seq = ++last;
        try { const v = await hostConfig(target,'sshHostPreview',collect()); if (seq===last) out.textContent=v.snippet; }
        catch(err) { if(seq===last) out.textContent=err.message; }
      };
      section.addEventListener('toggle',refresh);
      for (const ev of ['input','change','click']) form.addEventListener(ev,()=>{clearTimeout(timer);timer=setTimeout(refresh,160);});
      const unsubscribe = subscribe(kind=>{
        if (kind !== 'cfg' || !x.id || !form.isConnected) return;
        const current = cfgOf(target)?.hosts.find(h=>h.id===x.id);
        if (current?.sshSource?.version === src?.version) return;
        clear(warn);warn.classList.remove('hidden');warn.append('主机配置已在外部改变',btn('重新载入',{sm:true,onClick:()=>reopen(current)}));
      });
      return ()=>{clearTimeout(timer);unsubscribe();};
    },
    async consent(host) {
      const p = await hostConfig(target,'sshHostPreview',host);
      if (!p.confirm) return {};
      const message = h('div.form',p.warnings.map(w=>h('p.warn','手写 ProxyJump 引用：'+w)),h('pre.code',p.diff));
      return await confirmBox({title:'确认 SSH 配置改动',message,okText:'确认写入'}) ? {token:p.token} : null;
    }};
}
