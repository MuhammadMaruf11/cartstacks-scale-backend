// QR Code encoder (pure, dependency free): byte mode (UTF-8), error correction level M, versions 1-10
// (up to 213 bytes). That is plenty for what labels carry (a tracking / order number, or a short tracking URL).
// Returns the module matrix; a renderer draws the dark modules as rectangles. If a payload does not fit,
// `encodeQr` throws and the caller prints the human-readable text without a QR instead.

// [total codewords, EC codewords per block, number of blocks] for level M, versions 1..10.
const EC_M: Array<[number, number, number]> = [
  [26, 10, 1], [44, 16, 1], [70, 26, 1], [100, 18, 2], [134, 24, 2],
  [172, 16, 4], [196, 18, 4], [242, 22, 4], [292, 22, 5], [346, 26, 5],
];
const ALIGN: number[][] = [
  [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
];
export const QR_MAX_VERSION = 10;

function dataCodewords(version: number): number {
  const [total, ec, blocks] = EC_M[version - 1];
  return total - ec * blocks;
}
/** Max payload bytes in byte mode at level M for a version. */
export function qrByteCapacity(version: number): number {
  const countBits = version >= 10 ? 16 : 8;
  return Math.floor((dataCodewords(version) * 8 - 4 - countBits) / 8);
}
export const QR_MAX_BYTES = qrByteCapacity(QR_MAX_VERSION);

// ---- GF(256), polynomial 0x11D -------------------------------------------------------------------------------
const EXP = new Array<number>(512);
const LOG = new Array<number>(256);
(function init() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();
function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}
function rsGenerator(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}
function rsRemainder(data: number[], degree: number): number[] {
  const gen = rsGenerator(degree);
  const res = new Array<number>(degree).fill(0);
  for (const b of data) {
    const factor = b ^ res[0];
    res.shift();
    res.push(0);
    for (let i = 0; i < degree; i++) res[i] ^= gfMul(gen[i + 1], factor);
  }
  return res;
}

// ---- bit helpers ---------------------------------------------------------------------------------------------
function utf8(text: string): number[] {
  return Array.from(Buffer.from(text, 'utf8'));
}
function pushBits(bits: number[], value: number, length: number) {
  for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
}

function buildCodewords(bytes: number[], version: number): number[] {
  const [total, ecLen, blocks] = EC_M[version - 1];
  const dataLen = total - ecLen * blocks;
  const bits: number[] = [];
  pushBits(bits, 0b0100, 4); // byte mode
  pushBits(bits, bytes.length, version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(bits, b, 8);
  const capBits = dataLen * 8;
  pushBits(bits, 0, Math.min(4, capBits - bits.length)); // terminator
  while (bits.length % 8 !== 0) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    data.push(v);
  }
  for (let pad = 0xec; data.length < dataLen; pad ^= 0xec ^ 0x11) data.push(pad);

  // split into blocks (later blocks carry one extra data codeword), compute EC, interleave
  const base = Math.floor(dataLen / blocks);
  const extra = dataLen % blocks;
  const dBlocks: number[][] = [];
  let pos = 0;
  for (let i = 0; i < blocks; i++) {
    const size = base + (i >= blocks - extra ? 1 : 0);
    dBlocks.push(data.slice(pos, pos + size));
    pos += size;
  }
  const eBlocks = dBlocks.map((b) => rsRemainder(b, ecLen));
  const out: number[] = [];
  const maxD = Math.max(...dBlocks.map((b) => b.length));
  for (let i = 0; i < maxD; i++) for (const b of dBlocks) if (i < b.length) out.push(b[i]);
  for (let i = 0; i < ecLen; i++) for (const b of eBlocks) out.push(b[i]);
  return out;
}

// ---- matrix --------------------------------------------------------------------------------------------------
function bchFormat(data5: number): number {
  let rem = data5;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data5 << 10) | rem) ^ 0x5412;
}
function bchVersion(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penalty(m: boolean[][]): number {
  const n = m.length;
  let score = 0;
  for (let pass = 0; pass < 2; pass++) {
    const at = (i: number, j: number) => (pass === 0 ? m[i][j] : m[j][i]);
    for (let i = 0; i < n; i++) {
      let run = 1;
      for (let j = 1; j < n; j++) {
        if (at(i, j) === at(i, j - 1)) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else run = 1;
      }
      // finder-like 1:1:3:1:1 with 4 light modules on a side
      for (let j = 0; j + 10 < n + 0; j++) {
        const w = [] as boolean[];
        for (let k = 0; k < 11; k++) w.push(at(i, j + k));
        const a = [true, false, true, true, true, false, true, false, false, false, false];
        const b = [false, false, false, false, true, false, true, true, true, false, true];
        if (w.every((v, k) => v === a[k]) || w.every((v, k) => v === b[k])) score += 40;
      }
    }
  }
  for (let i = 0; i < n - 1; i++)
    for (let j = 0; j < n - 1; j++) {
      const v = m[i][j];
      if (v === m[i][j + 1] && v === m[i + 1][j] && v === m[i + 1][j + 1]) score += 3;
    }
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

function buildMatrix(codewords: number[], version: number): boolean[][] {
  const n = 17 + 4 * version;
  const mod: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const fn: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false)); // function modules
  const set = (r: number, c: number, dark: boolean) => {
    mod[r][c] = dark;
    fn[r][c] = true;
  };

  // finder patterns + separators
  for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
    for (let r = -1; r <= 7; r++)
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r, cc = c0 + c;
        if (rr < 0 || cc < 0 || rr >= n || cc >= n) continue;
        const inFinder = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark = inFinder && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        set(rr, cc, dark);
      }
  }
  // timing
  for (let i = 8; i < n - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // alignment
  const centers = ALIGN[version - 1];
  for (const r of centers)
    for (const c of centers) {
      if ((r === 6 && c === 6) || (r === 6 && c === n - 7) || (r === n - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++)
        for (let dc = -2; dc <= 2; dc++)
          set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  // reserve format areas (written later) + dark module
  for (let i = 0; i < 9; i++) {
    fn[8][i] = true;
    fn[i][8] = true;
  }
  for (let i = 0; i < 8; i++) {
    fn[8][n - 1 - i] = true;
    fn[n - 1 - i][8] = true;
  }
  set(n - 8, 8, true);
  // version info (>= 7)
  if (version >= 7) {
    const info = bchVersion(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((info >>> i) & 1) === 1;
      const a = n - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, bit);
      set(b, a, bit);
    }
  }

  // zig-zag data placement
  const bits: boolean[] = [];
  for (const cw of codewords) for (let i = 7; i >= 0; i--) bits.push(((cw >>> i) & 1) === 1);
  let bi = 0;
  const placed: Array<[number, number]> = [];
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? n - 1 - vert : vert;
        if (fn[r][c]) continue;
        mod[r][c] = bi < bits.length ? bits[bi] : false;
        bi++;
        placed.push([r, c]);
      }
    }
  }

  // pick the best mask
  let best: boolean[][] | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const m = mod.map((row) => row.slice());
    for (const [r, c] of placed) if (maskBit(mask, r, c)) m[r][c] = !m[r][c];
    writeFormat(m, mask);
    const s = penalty(m);
    if (s < bestScore) {
      bestScore = s;
      best = m;
    }
  }
  return best as boolean[][];
}

function writeFormat(m: boolean[][], mask: number) {
  const n = m.length;
  const bits = bchFormat((0b00 << 3) | mask); // EC level M = 00
  const bit = (i: number) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) m[i][8] = bit(i);
  m[7][8] = bit(6);
  m[8][8] = bit(7);
  m[8][7] = bit(8);
  for (let i = 9; i < 15; i++) m[8][14 - i] = bit(i);
  for (let i = 0; i < 8; i++) m[8][n - 1 - i] = bit(i);
  for (let i = 8; i < 15; i++) m[n - 15 + i][8] = bit(i);
  m[n - 8][8] = true; // dark module
}

/** Encodes `text` (UTF-8) and returns the square module matrix (true = dark). Throws if it does not fit. */
export function encodeQr(text: string): boolean[][] {
  if (typeof text !== 'string' || text.length === 0) throw new Error('QR: empty text');
  const bytes = utf8(text);
  let version = 0;
  for (let v = 1; v <= QR_MAX_VERSION; v++) {
    if (bytes.length <= qrByteCapacity(v)) {
      version = v;
      break;
    }
  }
  if (!version) throw new Error(`QR: payload of ${bytes.length} bytes does not fit (max ${QR_MAX_BYTES})`);
  return buildMatrix(buildCodewords(bytes, version), version);
}

/** True when `text` fits in a QR symbol this encoder can produce. */
export function qrFits(text: string): boolean {
  return typeof text === 'string' && text.length > 0 && utf8(text).length <= QR_MAX_BYTES;
}
