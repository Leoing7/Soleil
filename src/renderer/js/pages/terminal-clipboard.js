// @ts-check

/** @returns {Promise<string>} */
export function readClipboardText() { return window.deck.invoke('clip:read'); }

/** @param {import('@xterm/xterm').Terminal} term */
export function bindOscClipboard(term) {
  // OSC 52: a program on the server (tmux, vim ...) copies to this computer's clipboard
  term.parser.registerOscHandler(52, (data) => {
    const i = data.indexOf(';');
    const b64 = i >= 0 ? data.slice(i + 1) : '';
    if (!b64 || b64 === '?' || b64.length > 1.5 * 1024 * 1024) return true;
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
      window.deck.invoke('clip:write', new TextDecoder().decode(bytes)).catch(() => {});
    } catch {}
    return true;
  });
}
