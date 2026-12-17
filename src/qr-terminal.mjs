// qr-terminal.mjs — Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode,
// ECC Level L, Versions 1–10, up to 271 UTF-8 bytes) with compact Unicode
// half-block terminal rendering so operators can scan directly from SSH/CLI.

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, eccCount) {
  const gen = rsGenerator(eccCount);
  const rem = new Uint8Array(eccCount);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[eccCount - 1] = 0;
    for (let j = 0; j < eccCount; j++) {
      rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

// Version 1..10, ECC Level L: [version, totalDataBytes, eccPerBlock, blocks: [[count, dataPerBlock], ...], alignment]
const VERSION_SPECS = [
  null,
  { v: 1, data: 19, ecc: 7, blocks: [[1, 19]], align: [] },
  { v: 2, data: 34, ecc: 10, blocks: [[1, 34]], align: [6, 18] },
  { v: 3, data: 55, ecc: 15, blocks: [[1, 55]], align: [6, 22] },
  { v: 4, data: 80, ecc: 20, blocks: [[1, 80]], align: [6, 26] },
  { v: 5, data: 108, ecc: 26, blocks: [[1, 108]], align: [6, 30] },
  { v: 6, data: 136, ecc: 18, blocks: [[2, 68]], align: [6, 34] },
  { v: 7, data: 156, ecc: 20, blocks: [[2, 78]], align: [6, 22, 38] },
  { v: 8, data: 194, ecc: 24, blocks: [[2, 97]], align: [6, 24, 42] },
  { v: 9, data: 232, ecc: 30, blocks: [[2, 116]], align: [6, 26, 46] },
  { v: 10, data: 274, ecc: 18, blocks: [[2, 68], [2, 69]], align: [6, 28, 50] },
];

function selectVersion(byteLen) {
  for (let v = 1; v < VERSION_SPECS.length; v++) {
    const countBits = v < 10 ? 8 : 16;
    const capacityBytes = Math.floor((VERSION_SPECS[v].data * 8 - 4 - countBits) / 8);
    if (byteLen <= capacityBytes) return VERSION_SPECS[v];
  }
  throw new Error('qr_payload_too_long');
}

function buildCodewords(bytes, spec) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  // Mode 0100 = Byte mode
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.v < 10 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const totalBits = spec.data * 8;
  const term = Math.min(4, totalBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j];
    dataBytes.push(val);
  }
  let padToggle = 0;
  while (dataBytes.length < spec.data) {
    dataBytes.push(padToggle++ % 2 === 0 ? 0xec : 0x11);
  }

  // Split into RS blocks and interleave
  const dataBlocks = [];
  const eccBlocks = [];
  let offset = 0;
  for (const [count, blockLen] of spec.blocks) {
    for (let i = 0; i < count; i++) {
      const slice = dataBytes.slice(offset, offset + blockLen);
      offset += blockLen;
      dataBlocks.push(slice);
      eccBlocks.push(rsComputeEcc(slice, spec.ecc));
    }
  }

  const out = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
  }
  for (let i = 0; i < spec.ecc; i++) {
    for (const ecc of eccBlocks) out.push(ecc[i]);
  }
  return out;
}

function bchFormatBits(data5) {
  let rem = data5 << 10;
  for (let i = 4; i >= 0; i--) {
    if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
  }
  return ((data5 << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if ((rem >>> (i + 12)) & 1) rem ^= 0x1f25 << i;
  }
  return (version << 12) | rem;
}

export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  if (bytes.length === 0) throw new Error('qr_empty_payload');
  const spec = selectVersion(bytes.length);
  const size = spec.v * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6
          || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (isFunc[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i < 9; i++) {
    if (i !== 6) { setFunc(8, i, false); setFunc(i, 8, false); }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info (versions >= 7)
  if (spec.v >= 7) {
    const vbits = bchVersionBits(spec.v);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vbits >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits with mask 0: (r + c) % 2 === 0
  const codewords = buildCodewords(bytes, spec);
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        if ((r + c) % 2 === 0) bit ^= 1;
        modules[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Write format info (ECC L = 01, Mask 0 = 000 -> data5 = 01000 -> 0x77C4)
  // Per ISO/IEC 18004 Section 7.9:
  //   - Copy 1 (top-left): bit 0 (LSB) at (0,8) .. bit 5 at (5,8), bit 6 at (7,8),
  //     bit 7 at (8,8), bit 8 at (8,7), bit 9 at (8,5) .. bit 14 (MSB) at (8,0).
  //   - Copy 2: bits 0..7 horizontally along row 8 at (8, size-1) .. (8, size-8);
  //     bits 8..14 vertically along col 8 at (size-7, 8) .. (size-1, 8).
  //   - Mandatory dark module remains untouched at (size-8, 8) = 1.
  const fbits = bchFormatBits(0b01000);
  const fCoords1 = [
    [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8],
    [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
  ];
  for (let i = 0; i < 15; i++) {
    const dark = Boolean((fbits >>> i) & 1);
    const [r1, c1] = fCoords1[i];
    modules[r1][c1] = dark ? 1 : 0;
    if (i < 8) modules[8][size - 1 - i] = dark ? 1 : 0;
    else modules[size - 15 + i][8] = dark ? 1 : 0;
  }

  return { version: spec.v, size, modules };
}

// Render QR code using compact Unicode half-blocks (2 rows per terminal line).
// Default quietZone=4 matches ISO/IEC 18004 for reliable mobile camera scanning.
export function renderQrTerminal(text, { quietZone = 4, invert = true } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const full = size + quietZone * 2;
  const isDark = (r, c) => {
    const mr = r - quietZone;
    const mc = c - quietZone;
    if (mr < 0 || mc < 0 || mr >= size || mc >= size) return false;
    return modules[mr][mc] === 1;
  };

  // invert=true renders light modules with '█' (crisp on dark terminals);
  // invert=false renders dark modules with '█' (crisp on light terminals).
  const lines = [];
  for (let r = 0; r < full; r += 2) {
    let line = '';
    for (let c = 0; c < full; c++) {
      const top = isDark(r, c);
      const bot = r + 1 < full ? isDark(r + 1, c) : false;
      const topLit = invert ? !top : top;
      const botLit = invert ? !bot : bot;
      if (topLit && botLit) line += '█';
      else if (topLit && !botLit) line += '▀';
      else if (!topLit && botLit) line += '▄';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}
