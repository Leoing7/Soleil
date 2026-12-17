// @ts-check
// ISO/IEC 18004 byte mode, error correction M. Entries are total codewords,
// check codewords per block, block count and alignment centers for each version.
/** @type {[number, number, number, number[]][]} */
const versions = [
  [26, 10, 1, []], [44, 16, 1, [6, 18]], [70, 26, 1, [6, 22]],
  [100, 18, 2, [6, 26]], [134, 24, 2, [6, 30]], [172, 16, 4, [6, 34]],
  [196, 18, 4, [6, 22, 38]], [242, 22, 4, [6, 24, 42]],
  [292, 22, 5, [6, 26, 46]], [346, 26, 5, [6, 28, 50]],
];
const bit = (value, offset) => (value >>> offset) & 1;

/** Multiplication in GF(256) modulo x^8 + x^4 + x^3 + x^2 + 1. */
function multiply(x, y) {
  let product = 0;
  for (let i = 7; i >= 0; i--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= bit(y, i) * x;
  }
  return product;
}

function checkwords(bytes, count) {
  const generator = new Uint8Array(count);
  generator[count - 1] = 1;
  for (let i = 0, root = 1; i < count; i++, root = multiply(root, 2)) {
    for (let j = 0; j < count; j++) generator[j] = multiply(generator[j], root) ^ (generator[j + 1] || 0);
  }
  const remainder = new Uint8Array(count);
  for (const byte of bytes) {
    const factor = byte ^ remainder[0];
    remainder.copyWithin(0, 1);
    remainder[count - 1] = 0;
    for (let i = 0; i < count; i++) remainder[i] ^= multiply(generator[i], factor);
  }
  return remainder;
}

/** @param {Uint8Array} bytes @param {number} version @param {boolean} utf8 */
function codewords(bytes, version, utf8) {
  const [total, checks, blocks] = versions[version - 1];
  const count = total - checks * blocks;
  const data = new Uint8Array(count);
  let head = 0;
  const write = (value, width) => {
    for (let i = width - 1; i >= 0; i--, head++) data[head >>> 3] |= bit(value, i) << (7 - (head & 7));
  };
  if (utf8) {
    write(0b0111, 4); // Extended channel interpretation.
    write(26, 8); // UTF-8.
  }
  write(0b0100, 4);
  write(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) write(byte, 8);
  write(0, Math.min(4, data.length * 8 - head));
  for (let i = Math.ceil(head / 8), pad = 0xec; i < data.length; i++, pad ^= 0xec ^ 0x11) data[i] = pad;

  const words = new Uint8Array(total);
  const small = Math.floor(count / blocks);
  const extra = count % blocks;
  for (let i = 0, offset = 0; i < blocks; i++) {
    const long = i >= blocks - extra;
    const block = data.subarray(offset, offset + small + Number(long));
    offset += block.length;
    for (let j = 0; j < small; j++) words[j * blocks + i] = block[j];
    if (long) words[small * blocks + i - (blocks - extra)] = block[small];
    const check = checkwords(block, checks);
    check.forEach((word, j) => { words[count + j * blocks + i] = word; });
    check.fill(0);
  }
  data.fill(0);
  return words;
}

function formatBits(mask) {
  let mod = mask;
  for (let i = 0; i < 10; i++) mod = (mod << 1) ^ ((mod >>> 9) * 0x537);
  return ((mask << 10) | mod) ^ 0x5412;
}

/** @param {Uint8Array[]} modules @param {number} mask */
function drawFormat(modules, mask) {
  const size = modules.length;
  const format = formatBits(mask);
  for (let i = 0; i < 6; i++) modules[i][8] = bit(format, i);
  modules[7][8] = bit(format, 6);
  modules[8][8] = bit(format, 7);
  modules[8][7] = bit(format, 8);
  for (let i = 9; i < 15; i++) modules[8][14 - i] = bit(format, i);
  for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = bit(format, i);
  for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = bit(format, i);
  modules[size - 8][8] = 1;
}

/** @param {number} version */
function createMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size).fill(2));
  for (let i = 0; i < size; i++) modules[i][6] = modules[6][i] = (i + 1) & 1;
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let y = Math.max(0, cy - 4); y <= Math.min(size - 1, cy + 4); y++) {
      for (let x = Math.max(0, cx - 4); x <= Math.min(size - 1, cx + 4); x++) {
        const radius = Math.max(Math.abs(x - cx), Math.abs(y - cy));
        modules[y][x] = Number(radius !== 2 && radius !== 4);
      }
    }
  }
  const centers = versions[version - 1][3];
  for (const y of centers) for (const x of centers) {
    if ((y === 6 && (x === 6 || x === size - 7)) || (x === 6 && y === size - 7)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      modules[y + dy][x + dx] = Number(Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  drawFormat(modules, 0);
  if (version >= 7) {
    let mod = version;
    for (let i = 0; i < 12; i++) mod = (mod << 1) ^ ((mod >>> 11) * 0x1f25);
    const word = (version << 12) | mod;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      modules[a][b] = modules[b][a] = bit(word, i);
    }
  }
  return modules;
}

const masks = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x, _y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
  (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
  (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
];

/** @param {Uint8Array[]} template @param {Uint8Array} words @param {number} mask */
function fillMatrix(template, words, mask) {
  const matrix = template.map((row) => row.slice());
  let offset = 0;
  let up = true;
  for (let right = matrix.length - 1; right > 0; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let i = 0; i < matrix.length; i++) {
      const y = up ? matrix.length - 1 - i : i;
      for (let x = right; x >= right - 1; x--) {
        if (matrix[y][x] !== 2) continue;
        matrix[y][x] = bit(words[offset >>> 3] || 0, 7 - (offset & 7)) ^ Number(masks[mask](x, y));
        offset++;
      }
    }
  }
  drawFormat(matrix, mask);
  return matrix;
}

/** @param {Uint8Array[]} matrix */
function penalty(matrix) {
  const size = matrix.length;
  let score = 0;
  let dark = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const value = matrix[y][x];
    dark += value;
    if (x > 0 && y > 0 && matrix[y - 1][x] === value && matrix[y][x - 1] === value && matrix[y - 1][x - 1] === value) score += 3;
  }
  for (const row of [true, false]) for (let line = 0; line < size; line++) {
    let last = -1;
    let run = 0;
    let pattern = 0;
    for (let i = 0; i < size + 4; i++) {
      const value = i >= size ? 0 : row ? matrix[line][i] : matrix[i][line];
      if (i < size) {
        run = value === last ? run + 1 : 1;
        if (run >= 5) score += run === 5 ? 3 : 1;
        last = value;
      }
      pattern = ((pattern << 1) | value) & 0x7ff;
      if (i >= 6 && (pattern === 0b00001011101 || pattern === 0b10111010000)) score += 40;
    }
  }
  return score + 10 * Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size));
}

/**
 * @param {string} text
 * @param {{mask?: number}} [options] A fixed mask allows comparison with QR reference vectors.
 */
export function encodeQr(text, { mask } = {}) {
  const bytes = new TextEncoder().encode(text);
  try {
    const utf8 = bytes.some((byte) => byte >= 0x80);
    const usedBits = bytes.length * 8 + (utf8 ? 12 : 0);
    const index = versions.findIndex(([total, checks, blocks], i) =>
      usedBits + (i < 9 ? 12 : 20) <= (total - checks * blocks) * 8);
    if (index < 0) throw new RangeError('配对链接过长，无法生成二维码');
    if (mask !== undefined && (!Number.isInteger(mask) || mask < 0 || mask >= masks.length)) throw new RangeError('二维码掩模无效');
    const version = index + 1;
    const template = createMatrix(version);
    const words = codewords(bytes, version, utf8);
    try {
      if (mask !== undefined) return { version, mask, matrix: fillMatrix(template, words, mask) };
      let winner = 0;
      let matrix = fillMatrix(template, words, winner);
      let lowest = penalty(matrix);
      for (let i = 1; i < masks.length; i++) {
        const candidate = fillMatrix(template, words, i);
        const score = penalty(candidate);
        if (score < lowest) {
          for (const row of matrix) row.fill(0);
          lowest = score;
          winner = i;
          matrix = candidate;
        } else {
          for (const row of candidate) row.fill(0);
        }
      }
      return { version, mask: winner, matrix };
    } finally {
      words.fill(0);
    }
  } finally {
    bytes.fill(0);
  }
}

/** @param {Uint8Array[]} matrix */
function qrGeometry(matrix) {
  const size = matrix.length + 8; // Four-module quiet zone on every side.
  const paths = [];
  for (let y = 0; y < matrix.length; y++) {
    const row = matrix[y];
    for (let x = 0; x < row.length;) {
      if (!row[x]) { x++; continue; }
      const start = x++;
      while (row[x]) x++;
      paths.push('M' + (start + 4) + ' ' + (y + 4) + 'h' + (x - start) + 'v1h-' + (x - start) + 'z');
    }
  }
  return { size, d: paths.join('') };
}

/** @param {Uint8Array[]} matrix */
export function createQrSvg(matrix) {
  const { size, d } = qrGeometry(matrix);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const background = document.createElementNS(ns, 'rect');
  const ink = document.createElementNS(ns, 'path');
  const attributes = (/** @type {SVGElement} */ node, /** @type {Record<string, string>} */ values) => {
    for (const [key, value] of Object.entries(values)) node.setAttribute(key, value);
  };
  attributes(svg, { viewBox: `0 0 ${size} ${size}`, width: '320', height: '320', role: 'img',
    'aria-label': '手机配对二维码', 'shape-rendering': 'crispEdges' });
  attributes(background, { width: String(size), height: String(size), fill: 'var(--qr-paper)' });
  attributes(ink, { fill: 'var(--qr-ink)', d });
  svg.append(background, ink);
  return svg;
}

/** @param {Uint8Array[]} matrix */
export function qrSvg(matrix) {
  const { size, d } = qrGeometry(matrix);
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + ' ' + size +
    '" width="320" height="320" role="img" aria-label="手机配对二维码" shape-rendering="crispEdges">' +
    '<rect width="' + size + '" height="' + size + '" fill="var(--qr-paper)"/>' +
    '<path fill="var(--qr-ink)" d="' + d + '"/></svg>';
}
