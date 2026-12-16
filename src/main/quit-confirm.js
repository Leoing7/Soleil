'use strict';

// Quitting from the tray or with Cmd+Q drops every tunnel and terminal; ask first when any are in use.

/** The dialog to show before quitting, or null when nothing would be cut off. */
function quitPrompt(state) {
  const running = (state?.tunnels || []).filter((t) => t.status === 'running').length;
  const terms = (state?.terms || []).filter((t) => t.status === 'open').length;
  if (!running && !terms) return null;
  const what = [running ? `${running} 条隧道` : '', terms ? `${terms} 个终端会话` : ''].filter(Boolean).join('、');
  return {
    type: 'warning', buttons: ['完全退出', '取消'], defaultId: 1, cancelId: 1,
    message: '完全退出 Soleil？',
    detail: `${what}将断开。若只想关闭界面，可改用轻量模式，隧道和终端保持运行。`,
  };
}

async function confirmQuit(dialog, state) {
  const prompt = quitPrompt(state);
  if (!prompt) return true;
  const { response } = await dialog.showMessageBox(prompt);
  return response === 0;
}

module.exports = { quitPrompt, confirmQuit };
