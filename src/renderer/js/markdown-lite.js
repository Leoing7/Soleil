// @ts-check

const HEADING = /^[ \t]{0,3}(#{1,3})[ \t]+(.*)$/;
const LIST = /^[ \t]{0,3}(?:([-*])|(\d{1,9})\.)[ \t]+(.*)$/;
const QUOTE = /^[ \t]{0,3}>[ \t]?(.*)$/;
const RULE = /^[ \t]{0,3}---[ \t]*$/;
const FENCE = /^[ \t]{0,3}```([^`]*)$/;
const CLOSE_FENCE = /^[ \t]{0,3}```[ \t]*$/;
const INLINE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^[\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g;

/** @typedef {(text: string, button: HTMLButtonElement) => void | Promise<unknown>} CopyCode */
/** @typedef {(url: string) => void | Promise<unknown>} OpenLink */

/** @param {string} raw */
function webLink(raw) {
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
  } catch {}
  return null;
}

/** @param {HTMLElement} parent @param {string} text @param {OpenLink} open */
function appendInline(parent, text, open) {
  let pos = 0;
  for (const match of text.matchAll(INLINE)) {
    const [token, code, bold, label, rawUrl] = match;
    parent.append(document.createTextNode(text.slice(pos, match.index)));
    pos = match.index + token.length;
    if (code !== undefined) {
      const element = document.createElement('code');
      element.textContent = code;
      parent.append(element);
    } else if (bold !== undefined) {
      const element = document.createElement('strong');
      appendInline(element, bold, open);
      parent.append(element);
    } else {
      const url = webLink(rawUrl);
      if (!url) { parent.append(document.createTextNode(token)); continue; }
      const element = document.createElement('a');
      element.href = url;
      element.rel = 'noopener noreferrer';
      element.addEventListener('click', (event) => {
        event.preventDefault();
        open(url);
      });
      element.addEventListener('auxclick', (event) => {
        event.preventDefault();
        if (event.button === 1) open(url);
      });
      appendInline(element, label, open);
      parent.append(element);
    }
  }
  parent.append(document.createTextNode(text.slice(pos)));
}

/** @param {string} text @param {CopyCode} copy */
function codeBlock(text, copy) {
  const box = document.createElement('div');
  box.className = 'nb-md-code';
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = text;
  pre.append(code);
  const button = document.createElement('button');
  button.className = 'btn sm nb-md-copy';
  button.type = 'button';
  button.textContent = '复制';
  button.setAttribute('aria-label', '复制代码');
  button.addEventListener('click', () => copy(text, button));
  box.append(pre, button);
  return box;
}

/** @param {string} text @param {{copy?: CopyCode, open?: OpenLink}} [actions] */
export function renderMarkdown(text, {
  copy = (value) => window.deck.invoke('clip:write', value).catch(() => {}),
  open = (url) => window.deck.invoke('app:openExternal', url).catch(() => {}),
} = {}) {
  const root = document.createElement('div');
  root.className = 'nb-md';
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let group = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) { group = null; continue; }
    const heading = HEADING.exec(line);
    if (heading) {
      group = null;
      const element = document.createElement('h' + heading[1].length);
      appendInline(element, heading[2], open);
      root.append(element);
      continue;
    }
    if (RULE.test(line)) {
      group = null;
      root.append(document.createElement('hr'));
      continue;
    }
    if (FENCE.test(line)) {
      group = null;
      const code = [];
      while (++i < lines.length && !CLOSE_FENCE.test(lines[i])) code.push(lines[i]);
      root.append(codeBlock(code.join('\n'), copy));
      continue;
    }

    const list = LIST.exec(line);
    const quote = QUOTE.exec(line);
    const kind = list ? (list[1] ? 'ul' : 'ol') : quote ? 'blockquote' : 'p';
    if (!group || group.localName !== kind) {
      group = document.createElement(kind);
      if (list?.[2]) group.setAttribute('start', list[2]);
      root.append(group);
    } else if (!list) {
      group.append(document.createTextNode('\n'));
    }
    if (list) {
      const element = document.createElement('li');
      appendInline(element, list[3], open);
      group.append(element);
    } else {
      appendInline(group, quote ? quote[1] : line, open);
    }
  }
  return root;
}
