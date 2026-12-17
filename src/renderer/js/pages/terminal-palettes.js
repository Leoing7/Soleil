// @ts-check
import { cssColor } from '../ui.js';

export const TERMINAL_PALETTES = [
  { id: 'default', label: '默认暖灰' },
  { id: 'nord', label: 'Nord 冰蓝' },
  { id: 'catppuccin', label: 'Catppuccin 柔和' },
  { id: 'high-contrast', label: '高对比度' },
];

const ANSI_KEYS = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
];

/** @returns {import('@xterm/xterm').ITheme} */
function theme(background, foreground, cursor, selectionBackground, ansi) {
  return {
    background, foreground, cursor, cursorAccent: background, selectionBackground,
    ...Object.fromEntries(ANSI_KEYS.map((key, i) => [key, ansi[i]])),
  };
}

export const PALETTE_THEMES = {
  nord: {
    dark: theme('#2e3440', '#eceff4', '#88c0d0', '#434c5e', [
      // Red was #bf616a, magenta #b48ead and brightBlack #4c566a.
      '#3b4252', '#e88e98', '#a3be8c', '#ebcb8b', '#81a1c1', '#b993b2', '#88c0d0', '#e5e9f0',
      '#7a879f', '#e88e98', '#b8cea9', '#f3dba6', '#96b6d5', '#c9a4c3', '#8fbcbb', '#eceff4',
    ]),
    light: theme('#eceff4', '#2e3440', '#365e79', '#c8d6e4', [
      // Nord light ANSI originals, in order:
      // #3b4252 #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #88c0d0 #d8dee9
      // #4c566a #bf616a #a3be8c #ebcb8b #81a1c1 #b48ead #8fbcbb #eceff4
      '#3b4252', '#963c46', '#415d31', '#6c4a13', '#365e79', '#784c74', '#26636c', '#535e71',
      '#4c566a', '#a14650', '#486537', '#795518', '#3f6486', '#80517a', '#316768', '#626d81',
    ]),
  },
  catppuccin: {
    dark: theme('#1e1e2e', '#cdd6f4', '#f5e0dc', '#45475a', [
      // Mocha brightBlack was #585b70.
      '#45475a', '#f38ba8', '#a6e3a1', '#f9e2af', '#89b4fa', '#f5c2e7', '#94e2d5', '#bac2de',
      '#656881', '#eba0ac', '#a6e3a1', '#f9e2af', '#b4befe', '#f5c2e7', '#89dceb', '#cdd6f4',
    ]),
    light: theme('#eff1f5', '#4c4f69', '#8a3e59', '#ccd0da', [
      // Latte ANSI originals, in order:
      // #5c5f77 #d20f39 #40a02b #df8e1d #1e66f5 #8839ef #179299 #acb0be
      // #6c6f85 #d20f39 #40a02b #df8e1d #1e66f5 #8839ef #179299 #bcc0cc
      '#5c5f77', '#d20f39', '#307320', '#805300', '#1c61ec', '#8839ef', '#166a70', '#5b6077',
      '#63667c', '#a91e44', '#3c721c', '#8a4c00', '#315bb5', '#793db4', '#176b75', '#636b80',
    ]),
  },
  'high-contrast': {
    dark: theme('#141413', '#ffffff', '#ffffff', '#42423e', [
      '#303030', '#ff8080', '#8cff95', '#fff08c', '#a6c9ff', '#ffb0ff', '#96ffff', '#ededed',
      '#767676', '#ff9696', '#b6ffbc', '#fff6b0', '#c6ddff', '#ffd0ff', '#c0ffff', '#ffffff',
    ]),
    light: theme('#ffffff', '#171717', '#171717', '#d8d8d8', [
      '#252525', '#a60000', '#126122', '#704e00', '#003898', '#741074', '#005760', '#484848',
      '#555555', '#b21515', '#086b26', '#805300', '#0044ae', '#861386', '#00606b', '#686868',
    ]),
  },
};

const THEME_COLORS = {
  background: 'bg-term', foreground: 'term-fg', cursor: 'accent', cursorAccent: 'bg-term', selectionBackground: 'selection',
  ...Object.fromEntries(ANSI_KEYS.map((key) => [key, 'term-' + key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())])),
};

/** @returns {import('@xterm/xterm').ITheme} */
export function terminalTheme(palette) {
  const root = document.documentElement;
  const variant = root.dataset.theme === 'light' ? 'light' : 'dark';
  const custom = PALETTE_THEMES[palette]?.[variant];
  if (custom) return custom;
  const styles = getComputedStyle(root);
  return Object.fromEntries(Object.entries(THEME_COLORS).map(([color, token]) => [color, cssColor(token, styles)]));
}
