// Display one whole grapheme (including joined emoji), even for non-BMP names.
const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
export function avatarInitial(name) {
  const first = graphemes ? graphemes.segment(name)[Symbol.iterator]().next().value?.segment : Array.from(name)[0];
  return (first || '').toUpperCase();
}

export function autoAlias(name) {
  const alias = name.normalize('NFC').replace(/[^\p{L}\p{N}_.-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '');
  return Array.from(alias).slice(0, 120).join('');
}
