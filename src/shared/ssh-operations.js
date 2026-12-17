'use strict';
const { snapshot, publish } = require('./ssh-files');
const { parseBind, parseDest } = require('./sshconfig');
const { stanza } = require('./ssh-edit');
const { newId } = require('./config-validators');

function forwards(host) {
  return (host.sshSource?.forwards || []).flatMap(([key,args]) => {
    const bind = parseBind(args[0]), dest = args[1] && parseDest(args[1]);
    if (args[1] && !dest || !Number.isInteger(bind.bindPort)) return [];
    const type = key === 'localforward' ? 'local' : key === 'dynamicforward' ? 'dynamic' : dest ? 'remote':'rdynamic';
    return [{hostId:host.id,name:host.alias+' '+bind.bindPort,type,...bind,...dest,...(!dest ? {proxyMode:'mixed'} : {}),autoStart:false}];
  });
}
function operation(store, name, value, stage) {
  const ssh = store.ssh;
  if (!ssh) throw new Error('当前后台不支持 SSH 配置');
  if (name === 'sshEnable' && ssh.disabled) {
    const before = snapshot(ssh.paths.disabled); publish([{before,bytes:null}]);
    try { ssh.disabled = false; store.data = ssh.load(store.data); ssh.watchDirs(); }
    catch (err) { ssh.disabled = true; publish([{before:snapshot(before.file),bytes:before.bytes}]); throw err; }
    return true;
  }
  if (ssh.disabled) throw new Error('SSH 配置尚未启用');
  switch (name) {
    case 'sshHostPreview': {
      const existing = store.data.hosts.find(h => h.id === value?.id);
      if (existing && value.sshSource?.version && value.sshSource.version !== existing.sshSource.version) throw new Error('主机已在外部改变，请重新载入');
      const hosts = [...store.data.hosts];
      const h = stage({...value,id:value.id || newId()},hosts);
      const plan = ssh.previewHost(hosts);
      return {...plan, snippet:stanza({...h,alias:h.alias || h.name,jump:h.sshJump ?? (hosts.find(x=>x.id===h.jumpHostId)?.alias || existing?.jump)})};
    }
    case 'sshIncludePreview': return ssh.include();
    case 'sshIncludeApply': store.data = ssh.include(value); return true;
    case 'sshDismiss': {
      const s = ssh.state(); publish([{before:snapshot(ssh.paths.state),bytes:Buffer.from(JSON.stringify({...s,pending:false}))}]); return true;
    }
    case 'sshUndo': ssh.undo(); store.data = new (require('./configstore').ConfigStore)(store.dir,store.codec).data; return true;
    case 'sshForwards': {
      const h = store.data.hosts.find(h => h.id === value);
      if (h?.sshSource?.kind !== 'manual') throw new Error('请选择手写主机');
      return store.batchTunnels(forwards(h));
    }
    case 'sshRelink': {
      const missing = ssh.notes.find(n => n.id === value?.id);
      const free = store.data.hosts.find(h => h.alias === value?.alias && h.sshSource?.kind === 'manual');
      if (!missing || !free || store.data.hosts.find(h => h.id === missing.id)?.sshSource.kind !== 'missing') throw new Error('无法关联该别名');
      if (store.data.tunnels.some(t=>t.hostId===free.id || t.viaHostIds?.includes(free.id)) || store.data.remotes.some(r=>r.hostId===free.id) ||
        store.data.hosts.some(h=>h.jumpHostId===free.id) || Object.values(store.data.settings.mcp.terminalHosts || {}).some(ids=>Array.isArray(ids) && ids.includes(free.id)) ||
        Object.keys(store.secrets).some(k=>k.startsWith('h:'+free.id+':')) || Object.keys(free).some(k=>['notes','group','tmux','env','syncs','bookmarks'].includes(k))) throw new Error('该别名已有自己的关联记录');
      ssh.check();
      const hosts = ssh.notes.filter(n=>n.id !== free.id).map(n=>n.id===missing.id ? {...n,alias:free.alias,origin:'manual'} : n);
      const disk = {...ssh.disk,hosts};
      publish([{before:ssh.configSnap,bytes:Buffer.from(JSON.stringify(disk,null,2)),backup:true}]);
      ssh.configSnap = snapshot(ssh.file); ssh.disk = disk; store.data = ssh.hydrate(); return true;
    }
    default: throw new Error('未知 SSH 配置操作');
  }
}
module.exports = { operation };
