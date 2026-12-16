// @ts-check
import { call, notify } from './bridge.js';
import { activeTerminal, terminal } from './terminal.js';
import { refreshConfig } from './hosts.js';
import { refreshRemote } from './tunnel.js';
import { byId } from './ui.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const find = (selector) => document.querySelector(selector);
async function waitUntil(action) {
  for (let tick = 0; tick < 60; tick++) {
    const ready = action();
    if (ready) return ready;
    await delay(150);
  }
  throw new Error('Simulator view failed to load');
}

function terminalContains(text) {
  const buffer = terminal.buffer.active;
  let received = '';
  for (let index = 0; index < Math.min(48, buffer.length); index++) {
    const line = buffer.getLine(index);
    if (!line) continue;
    if (!line.isWrapped) received += '\n';
    received += line.translateToString(!buffer.getLine(index + 1)?.isWrapped);
  }
  return received.includes(text);
}

async function terminalReady() {
  const target = activeTerminal();
  if (!target) throw new Error('Simulator SSH fixture did not connect');
  await call('term.write', { sid: target.sid, data: 'ssh-deck-ios-smoke\r\n' });
  await waitUntil(() => terminalContains('welcome to fake sshd') && terminalContains('ssh-deck-ios-smoke'));
}

async function openQuickParameters() {
  find('.quick-book').click();
  const command = await waitUntil(() => find('dialog[data-dialog="quick-notebook"][open] [data-quick-entry="cmd"]'));
  command.click();
  return waitUntil(() => find('dialog[data-dialog="notebook-parameters"][open] select'));
}

export function installSmoke({ connect, go }) {
  // The DEBUG simulator host calls this only after importing its loopback fixtures.
  window.sshDeckSmoke = async (screen) => {
    if (screen !== 'lite' && screen !== 'lite-hosts') await call('ui.lite', { lite: false });
    await refreshConfig();
    const mask = screen === 'privacy';
    const masked = () => document.documentElement.dataset.privacy === '1';
    if (mask !== masked()) {
      find('button[aria-label="隐私防窥"]').click();
      await waitUntil(() => mask === masked());
    }
    switch (screen) {
      case 'lite-hosts':
        if (!document.documentElement.hasAttribute('data-lite') || !(await call('deck.config')).ui.lite) {
          throw new Error('Lite did not persist across a cold launch');
        }
        go({ page: 'hosts' });
        break;
      case 'hosts':
      case 'privacy':
        await connect('primary');
        go({ page: 'hosts' });
        break;
      case 'terminal':
      case 'quick':
      case 'parameters':
        await connect('primary');
        await terminalReady();
        if (screen === 'quick') {
          find('.quick-book').click();
          const row = await waitUntil(() => find('dialog[data-dialog="quick-notebook"][open] [data-quick-entry="cmd"]'));
          const sheet = row.closest('.dialog-body').getBoundingClientRect();
          if (row.getBoundingClientRect().right > sheet.right + 1 || row.scrollWidth > row.clientWidth + 1) {
            throw new Error('Quick command row overflows the sheet');
          }
        } else {
          const choice = await openQuickParameters();
          const dialog = choice.closest('dialog');
          const expectedRadius = matchMedia('(min-width: 721px)').matches ? '22px' : '0px';
          if (getComputedStyle(dialog).borderBottomLeftRadius !== expectedRadius) throw new Error('Unexpected sheet radius');
          if (screen === 'terminal') {
            choice.value = 'api-worker';
            choice.dispatchEvent(new Event('input', { bubbles: true }));
            dialog.querySelector('button[type="submit"]').click();
            await waitUntil(() => terminalContains('journalctl -u api-worker -n 50'));
          }
        }
        break;
      case 'inspect':
        go({ page: 'patrol' });
        await waitUntil(() => find('.patrol-host .dot.online') && find('.gpu-stat') && find('.patrol-host[data-alert]'));
        break;
      case 'devices': {
        go({ page: 'devices' });
        await waitUntil(() => find('[data-device="studio"] select') && find('[data-device="lab"]'));
        const devices = await call('devices.list');
        if (!devices.find((d) => d.id === 'studio')?.hasPassword || devices.some((d) => 'password' in d)) {
          throw new Error('Unexpected device credential view');
        }
        break;
      }
      case 'disks': {
        go({ page: 'detail', id: 'primary', section: 'files' });
        await waitUntil(() => find('[data-file="README.md"]'));
        find('#file-disks').click();
        await waitUntil(() => find('[data-disk-action="eject"]') && find('[data-disk-action="mount"]'));
        const system = find('.disk-row');
        if (!system.textContent.includes('系统盘') || system.querySelector('[data-disk-action]')) {
          throw new Error('System disk action exposed');
        }
        break;
      }
      case 'traffic':
        go({ page: 'tunnels' });
        await call('tunnel.start', { id: 'direct-fixture' });
        await waitUntil(() => find('[data-running] .live-button'));
        await call('app.smokeTraffic');
        find('[data-running] .live-button').click();
        await waitUntil(() => find('.live-connection') && find('.live-graph polyline')?.getAttribute('points'));
        break;
      case 'files':
      case 'image': {
        go({ page: 'detail', id: 'primary', section: 'files' });
        const name = screen === 'files' ? 'README.md' : 'fixture.png';
        const file = await waitUntil(() => find('[data-file="' + name + '"] button'));
        file.click();
        await waitUntil(() => find('#file-preview ' + (screen === 'files' ? 'pre' : 'img')));
        break;
      }
      case 'pair':
        await call('pair.paste');
        break;
      case 'notebook':
        go({ page: 'notebook' });
        await waitUntil(() => find('[data-entry="note"] button'));
        find('[data-entry="note"] button').click();
        await waitUntil(() => find('.nb-md'));
        break;
      case 'tunnels': {
        go({ page: 'tunnels' });
        const card = await waitUntil(() => find('[data-tunnel]'));
        card.querySelector('[role="switch"]').click();
        await waitUntil(() => find('[data-tunnel][data-running]'));
        await refreshRemote(byId('tunnels-page'));
        const remote = await waitUntil(() => find('[data-remote-tunnel] [role="switch"]'));
        if (remote.getAttribute('aria-checked') === 'false') remote.click();
        await waitUntil(() => find('[data-remote-tunnel][data-running]'));
        break;
      }
      case 'ssh-preview': {
        go({ page: 'settings' });
        find('[aria-label="导入 ssh_config 片段"]').click();
        const field = await waitUntil(() => find('[data-dialog="ssh-import"] textarea'));
        field.value = 'Host lab\n  HostName 127.0.0.1\n  User dev\n  LocalForward 3307 localhost:3306\n  Include ignored';
        field.closest('dialog').querySelector('[type="submit"]').click();
        await waitUntil(() => find('[data-dialog="ssh-preview"] pre'));
        break;
      }
      case 'settings':
      case 'lite': {
        go({ page: 'settings' });
        const control = await waitUntil(() => find('input[name="lite"]'));
        if (screen === 'lite' && !control.checked) control.click();
        await waitUntil(() => !control.disabled && control.checked === (screen === 'lite'));
        if ((await call('deck.config')).ui.lite !== control.checked ||
            document.documentElement.hasAttribute('data-lite') !== control.checked) throw new Error('Lite state mismatch');
        break;
      }
      default:
        return false;
    }
    await delay(450);
    notify('app.smokeDone', { screen });
    return true;
  };
}
