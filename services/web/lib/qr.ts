/*
 * QR code encoder (ISO/IEC 18004) for the MFA enrolment screen. The site has
 * no internet, so the code is drawn here rather than by an outside service.
 * Byte mode, error correction level M, versions 1 to 14 (up to 362 bytes),
 * which is plenty for an otpauth URI.
 */

/** Error correction codewords per block and the blocks' data sizes, level M. */
const BLOCKS_M: ReadonlyArray<{ ec: number; groups: ReadonlyArray<[count: number, data: number]> }> = [
  { ec: 10, groups: [[1, 16]] },
  { ec: 16, groups: [[1, 28]] },
  { ec: 26, groups: [[1, 44]] },
  { ec: 18, groups: [[2, 32]] },
  { ec: 24, groups: [[2, 43]] },
  { ec: 16, groups: [[4, 27]] },
  { ec: 18, groups: [[4, 31]] },
  { ec: 22, groups: [[2, 38], [2, 39]] },
  { ec: 22, groups: [[3, 36], [2, 37]] },
  { ec: 26, groups: [[4, 43], [1, 44]] },
  { ec: 30, groups: [[1, 50], [4, 51]] },
  { ec: 22, groups: [[6, 36], [2, 37]] },
  { ec: 22, groups: [[8, 37], [1, 38]] },
  { ec: 24, groups: [[4, 40], [5, 41]] },
];
export const MAX_VERSION = BLOCKS_M.length;

/** Format bits for level M (ISO table 12). */
const EC_LEVEL_M = 0;

export const dataCodewords = (version: number): number => (BLOCKS_M[version - 1] as (typeof BLOCKS_M)[number]).groups.reduce((s, [n, d]) => s + n * d, 0);

/** Modules left for data and error correction after the function patterns. */
export function rawDataModules(version: number): number {
  let n = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (version >= 7) n -= 36;
  }
  return n;
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const size = version * 4 + 17;
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const out = [6];
  for (let pos = size - 7; out.length < count; pos -= step) out.splice(1, 0, pos);
  return out;
}

// GF(256) with the QR polynomial x^8 + x^4 + x^3 + x^2 + 1.
function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsDivisor(degree: number): number[] {
  const out = new Array<number>(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      out[j] = gfMul(out[j] as number, root);
      if (j + 1 < degree) out[j] = (out[j] as number) ^ (out[j + 1] as number);
    }
    root = gfMul(root, 0x02);
  }
  return out;
}

/** Reed-Solomon error correction codewords for one block. */
export function rsRemainder(data: readonly number[], degree: number): number[] {
  const divisor = rsDivisor(degree);
  const out = new Array<number>(degree).fill(0);
  for (const b of data) {
    const factor = b ^ (out.shift() as number);
    out.push(0);
    for (let i = 0; i < degree; i++) out[i] = (out[i] as number) ^ gfMul(divisor[i] as number, factor);
  }
  return out;
}

/** UTF-8 bytes, written out so the module runs the same in the browser and in Node tests. */
export function utf8(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return out;
}

export interface QrCode {
  version: number;
  mask: number;
  size: number;
  /** modules[row][column], true for dark. */
  modules: boolean[][];
}

/**
 * Encodes text in the smallest version that holds it. The mask is chosen by
 * the standard's penalty score unless one is given (the tests fix it to
 * compare against a reference encoder). Throws when the text is too long.
 */
export function encodeQr(text: string, opts: { minVersion?: number; mask?: number } = {}): QrCode {
  const bytes = utf8(text);
  let version = opts.minVersion ?? 1;
  const bitsFor = (v: number) => 4 + (v <= 9 ? 8 : 16) + bytes.length * 8;
  while (version <= MAX_VERSION && bitsFor(version) > dataCodewords(version) * 8) version++;
  if (version > MAX_VERSION) throw new Error(`text too long for a QR code (${bytes.length} bytes)`);

  // Bit stream: mode, length, data, terminator, padding.
  const capacity = dataCodewords(version) * 8;
  const bits: number[] = [];
  const put = (value: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0xec; data.length < capacity / 8; pad ^= 0xec ^ 0x11) data.push(pad);

  // Split into blocks, add error correction, interleave.
  const spec = BLOCKS_M[version - 1] as (typeof BLOCKS_M)[number];
  const blocks: { data: number[]; ec: number[] }[] = [];
  let at = 0;
  for (const [count, len] of spec.groups) {
    for (let i = 0; i < count; i++) {
      const d = data.slice(at, at + len);
      at += len;
      blocks.push({ data: d, ec: rsRemainder(d, spec.ec) });
    }
  }
  const codewords: number[] = [];
  const longest = Math.max(...blocks.map((b) => b.data.length));
  for (let i = 0; i < longest; i++) for (const b of blocks) if (i < b.data.length) codewords.push(b.data[i] as number);
  for (let i = 0; i < spec.ec; i++) for (const b of blocks) codewords.push(b.ec[i] as number);

  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fn = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const setFn = (row: number, col: number, dark: boolean) => {
    (modules[row] as boolean[])[col] = dark;
    (fn[row] as boolean[])[col] = true;
  };

  for (let i = 0; i < size; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }
  for (const [r, c] of [
    [3, 3],
    [3, size - 4],
    [size - 4, 3],
  ] as const) {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const rr = r + dr;
        const cc = c + dc;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFn(rr, cc, dist !== 2 && dist !== 4);
      }
    }
  }
  const align = alignmentPositions(version);
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      const corner = (i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0);
      if (corner) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) setFn((align[i] as number) + dr, (align[j] as number) + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
      }
    }
  }
  const drawFormat = (mask: number) => {
    const d = (EC_LEVEL_M << 3) | mask;
    let rem = d;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const f = ((d << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((f >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) setFn(i, 8, bit(i));
    setFn(7, 8, bit(6));
    setFn(8, 8, bit(7));
    setFn(8, 7, bit(8));
    for (let i = 9; i < 15; i++) setFn(8, 14 - i, bit(i));
    for (let i = 0; i < 8; i++) setFn(8, size - 1 - i, bit(i));
    for (let i = 8; i < 15; i++) setFn(size - 15 + i, 8, bit(i));
    setFn(size - 8, 8, true);
  };
  drawFormat(0); // reserves the area; drawn again once the mask is known
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const v = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((v >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(b, a, dark);
      setFn(a, b, dark);
    }
  }

  // Codewords in two-column zigzags from the bottom right, skipping the timing column.
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const col = right - j;
        const row = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (!(fn[row] as boolean[])[col] && i < codewords.length * 8) {
          (modules[row] as boolean[])[col] = (((codewords[i >>> 3] as number) >>> (7 - (i & 7))) & 1) === 1;
          i++;
        }
      }
    }
  }

  const applyMask = (mask: number) => {
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if ((fn[r] as boolean[])[c]) continue;
        let flip: boolean;
        switch (mask) {
          case 0: flip = (r + c) % 2 === 0; break;
          case 1: flip = r % 2 === 0; break;
          case 2: flip = c % 3 === 0; break;
          case 3: flip = (r + c) % 3 === 0; break;
          case 4: flip = (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0; break;
          case 5: flip = ((r * c) % 2) + ((r * c) % 3) === 0; break;
          case 6: flip = (((r * c) % 2) + ((r * c) % 3)) % 2 === 0; break;
          default: flip = (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
        }
        if (flip) (modules[r] as boolean[])[c] = !(modules[r] as boolean[])[c];
      }
    }
  };

  let mask = opts.mask;
  if (mask === undefined) {
    let best = Infinity;
    for (let m = 0; m < 8; m++) {
      applyMask(m);
      drawFormat(m);
      const score = penalty(modules);
      if (score < best) {
        best = score;
        mask = m;
      }
      applyMask(m); // masking twice undoes it
    }
  }
  applyMask(mask as number);
  drawFormat(mask as number);
  return { version, mask: mask as number, size, modules };
}

/** The standard's mask penalty (ISO 18004 7.8.3). Lower is easier to scan. */
export function penalty(m: boolean[][]): number {
  const size = m.length;
  let score = 0;
  const at = (r: number, c: number, byRow: boolean) => (byRow ? (m[r] as boolean[])[c] : (m[c] as boolean[])[r]) as boolean;
  for (const byRow of [true, false]) {
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c <= size; c++) {
        if (c < size && at(r, c, byRow) === at(r, c - 1, byRow)) {
          run++;
        } else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      // 1:1:3:1:1 finder-like patterns with four light modules on one side.
      for (let c = 0; c + 10 < size; c++) {
        const s = Array.from({ length: 11 }, (_, k) => at(r, c + k, byRow));
        const a = [true, false, true, true, true, false, true, false, false, false, false];
        if (a.every((v, k) => s[k] === v) || a.every((v, k) => s[10 - k] === v)) score += 40;
      }
    }
  }
  for (let r = 0; r + 1 < size; r++) {
    for (let c = 0; c + 1 < size; c++) {
      const v = (m[r] as boolean[])[c];
      if ((m[r] as boolean[])[c + 1] === v && (m[r + 1] as boolean[])[c] === v && (m[r + 1] as boolean[])[c + 1] === v) score += 3;
    }
  }
  const dark = m.reduce((s, row) => s + row.filter(Boolean).length, 0);
  score += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
  return score;
}

/** One SVG path for the dark modules, in module units, offset by the quiet zone. */
export function qrSvgPath(qr: QrCode, quiet = 4): string {
  const parts: string[] = [];
  qr.modules.forEach((row, r) =>
    row.forEach((dark, c) => {
      if (dark) parts.push(`M${c + quiet} ${r + quiet}h1v1h-1z`);
    }),
  );
  return parts.join('');
}
