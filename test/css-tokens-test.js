'use strict';
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const directory = join(__dirname, '..', 'src', 'renderer', 'styles');
const paletteBlock = /^:root(?:\[data-theme="light"\])?\s*\{[^}]*\}/gm;
const colorLiteral = /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])|\brgba?\(/gi;
const withoutText = (text) => text.replace(/[^\n]/g, ' ');

test('renderer CSS keeps hex and RGB colors inside the two theme blocks', () => {
  const files = readdirSync(directory).filter((file) => file.endsWith('.css'));
  assert.ok(files.length > 0);
  const unexpected = [];
  for (const file of files) {
    let text = readFileSync(join(directory, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, withoutText);
    if (file === 'base.css') {
      const blocks = [...text.matchAll(paletteBlock)];
      assert.equal(blocks.length, 2);
      for (const [block] of blocks) {
        for (const line of block.split('\n')) {
          if (!line.trimStart().startsWith('--')) assert.doesNotMatch(line, colorLiteral);
        }
      }
      text = text.replace(paletteBlock, withoutText);
    }
    for (const match of text.matchAll(colorLiteral)) {
      const line = text.slice(0, match.index).split('\n').length;
      unexpected.push(file + ':' + line + ' ' + match[0]);
    }
  }
  assert.deepEqual(unexpected, []);
});

function luminance(color) {
  const weights = [0.2126, 0.7152, 0.0722];
  return weights.reduce((sum, weight, i) => {
    const channel = Number.parseInt(color.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
    return sum + weight * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  }, 0);
}

function contrast(foreground, background) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('both themes have readable text, and all light ANSI colors contrast with the terminal', () => {
  const source = readFileSync(join(directory, 'base.css'), 'utf8');
  const palettes = [...source.matchAll(paletteBlock)].map(([block]) => (
    new Map([...block.matchAll(/--([\w-]+):\s*(#[\da-f]{6})(?=;)/gi)].map(([, name, color]) => [name, color]))
  ));
  const expectContrast = (palette, ink, paper, minimum) => {
    const ratio = contrast(palette.get(ink), palette.get(paper));
    assert.ok(ratio >= minimum, ink + ' on ' + paper + ': ' + ratio.toFixed(2) + ' < ' + minimum);
  };
  for (const palette of palettes) {
    for (const paper of ['bg', 'bg-side', 'bg-card', 'bg-input', 'bg-term', 'bg-modal', 'bg-popover']) {
      expectContrast(palette, 'text', paper, 4.5);
      expectContrast(palette, 'text-2', paper, 4.5);
      expectContrast(palette, 'text-3', paper, 3);
      expectContrast(palette, 'text-4', paper, 3);
    }
    expectContrast(palette, 'on-accent', 'accent', 4.5);
    expectContrast(palette, 'on-danger', 'solid-danger', 4.5);
  }
  const light = palettes[1];
  for (const base of ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']) {
    expectContrast(light, 'term-' + base, 'bg-term', 4.5);
    expectContrast(light, 'term-bright-' + base, 'bg-term', 4.5);
  }
});

test('custom terminal themes meet ANSI and foreground contrast targets', async () => {
  const scripts = join(directory, '..', 'js');
  const sourceUrl = (source) => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  const motion = sourceUrl(readFileSync(join(scripts, 'motion.js')));
  const icons = sourceUrl(readFileSync(join(scripts, 'icons-extra.js')));
  const ui = sourceUrl(readFileSync(join(scripts, 'ui.js'), 'utf8').replace("'./motion.js'", JSON.stringify(motion))
    .replace("'./icons-extra.js'", JSON.stringify(icons)));
  const source = readFileSync(join(scripts, 'pages', 'terminal-palettes.js'), 'utf8').replace("'../ui.js'", JSON.stringify(ui));
  const { TERMINAL_PALETTES, PALETTE_THEMES } = await import(sourceUrl(source));
  assert.deepEqual(TERMINAL_PALETTES.map(({ id }) => id), ['default', 'nord', 'catppuccin', 'high-contrast']);
  const ansi = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
  for (const { id } of TERMINAL_PALETTES.slice(1)) {
    for (const variant of ['dark', 'light']) {
      const theme = PALETTE_THEMES[id][variant];
      const expectContrast = (ink, minimum) => {
        assert.match(theme[ink], /^#[0-9a-f]{6}$/i);
        const ratio = contrast(theme[ink], theme.background);
        assert.ok(ratio >= minimum, [id, variant, ink, ratio.toFixed(2), '<', minimum].join(' '));
      };
      assert.match(theme.background, /^#[0-9a-f]{6}$/i);
      expectContrast('foreground', variant === 'dark' ? 7 : 4.5);
      for (const color of ansi) {
        if (variant === 'dark' && color === 'black') continue;
        expectContrast(color, variant === 'dark' && color === 'brightBlack' ? 3 : 4.5);
      }
    }
  }
});
