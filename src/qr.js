/**
 * 逆流-方舟 · 极简二维码编码器
 *
 * 只做资料身份页真正需要的那一种：Byte 模式 + 纠错等级 L + 版本 1–5（单块）。
 * 容量 106 字节，足够放下 https://ark.example.com/v/<12位校验码> 这类短链；
 * 超出容量直接抛错，不静默降级——二维码画错比不画更糟。
 *
 * 不使用固定掩码评估（penalty），始终用掩码 0：(r + c) % 2 === 0，
 * 与 Python qrcode 的 mask_pattern=0 输出做过逐模块对拍。
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(function buildGalois() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gmul(a, b) {
  if (!a || !b) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function polyMul(a, b) {
  const out = new Array(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) out[i + j] ^= gmul(a[i], b[j]);
  }
  return out;
}

// 生成多项式 ∏(x - α^i)，低次项在前
function genPoly(n) {
  let g = [1];
  for (let i = 0; i < n; i++) g = polyMul(g, [1, GF_EXP[i]]);
  return g;
}

function rsEcc(data, n) {
  const g = genPoly(n);
  const buf = new Uint8Array(data.length + n);
  buf.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = buf[i];
    if (!coef) continue;
    for (let j = 1; j < g.length; j++) buf[i + j] ^= gmul(g[j], coef);
  }
  return buf.slice(data.length);
}

// 版本 1–5、纠错 L：数据码字数 / 纠错码字数 / 对齐图案中心坐标
const VERSIONS = {
  1: { data: 19, ecc: 7, align: [] },
  2: { data: 34, ecc: 10, align: [6, 18] },
  3: { data: 55, ecc: 15, align: [6, 22] },
  4: { data: 80, ecc: 20, align: [6, 26] },
  5: { data: 108, ecc: 26, align: [6, 30] }
};

function utf8Bytes(text) {
  return new TextEncoder().encode(String(text));
}

function pickVersion(len) {
  for (let v = 1; v <= 5; v++) {
    // 4bit 模式 + 8bit 长度 + 数据，按位算容量
    if (VERSIONS[v].data * 8 >= 4 + 8 + len * 8) return v;
  }
  throw new Error('qr_overflow');
}

function buildDataCodewords(bytes, ver) {
  const cap = VERSIONS[ver].data * 8;
  const bits = [];
  const push = (val, n) => {
    for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  // 终结符
  for (let i = 0; i < 4 && bits.length < cap; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out.push(v);
  }
  const total = VERSIONS[ver].data;
  let pad = true;
  while (out.length < total) {
    out.push(pad ? 0xec : 0x11);
    pad = !pad;
  }
  return Uint8Array.from(out);
}

function bchTypeInfo(data) {
  let d = data << 10;
  const digit = (x) => {
    let n = 0;
    while (x) {
      n++;
      x >>>= 1;
    }
    return n;
  };
  while (digit(d) - digit(0x537) >= 0) d ^= 0x537 << (digit(d) - digit(0x537));
  return ((data << 10) | d) ^ 0x5412;
}

function buildMatrix(text) {
  const bytes = utf8Bytes(text);
  const ver = pickVersion(bytes.length);
  const conf = VERSIONS[ver];
  const size = 17 + ver * 4;

  const dataCw = buildDataCodewords(bytes, ver);
  const eccCw = rsEcc(dataCw, conf.ecc);
  const codewords = new Uint8Array(dataCw.length + eccCw.length);
  codewords.set(dataCw);
  codewords.set(eccCw, dataCw.length);

  // null = 未定；true = 深色
  const m = Array.from({ length: size }, () => new Array(size).fill(null));

  const dark = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) m[r][c] = v;
  };

  const placeFinder = (r0, c0) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const r = r0 + dy;
        const c = c0 + dx;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inner = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
        const isDark =
          inner &&
          (dx === 0 || dx === 6 || dy === 0 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
        dark(r, c, !!isDark);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(size - 7, 0);
  placeFinder(0, size - 7);

  // 时序图案
  for (let i = 8; i < size - 8; i++) {
    const v = i % 2 === 0;
    if (m[6][i] === null) m[6][i] = v;
    if (m[i][6] === null) m[i][6] = v;
  }

  // 对齐图案
  for (const r of conf.align) {
    for (const c of conf.align) {
      if (m[r][c] !== null) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const isDark = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
          dark(r + dy, c + dx, isDark);
        }
      }
    }
  }

  // 静默模块
  dark(size - 8, 8, true);

  // 格式信息（L = 0b01，掩码 0）
  const bits = bchTypeInfo((0b01 << 3) | 0);
  for (let i = 0; i < 15; i++) {
    const bit = ((bits >> i) & 1) === 1;
    if (i < 6) m[i][8] = bit;
    else if (i < 8) m[i + 1][8] = bit;
    else m[size - 15 + i][8] = bit;
  }
  for (let i = 0; i < 15; i++) {
    const bit = ((bits >> i) & 1) === 1;
    if (i < 8) m[8][size - i - 1] = bit;
    else if (i < 9) m[8][15 - i - 1 + 1] = bit;
    else m[8][15 - i - 1] = bit;
  }

  // 数据区之字形填充
  let inc = -1;
  let row = size - 1;
  let bitIndex = 7;
  let byteIndex = 0;
  const maskOn = (r, c) => (r + c) % 2 === 0;

  for (let col0 = size - 1; col0 > 0; col0 -= 2) {
    // 跳过第 6 列（纵向时序图案）时只影响本轮，不能把循环变量一起改掉
    let col = col0;
    if (col <= 6) col -= 1;
    for (;;) {
      for (let k = 0; k < 2; k++) {
        const c = col - k;
        if (m[row][c] !== null) continue;
        let v = false;
        if (byteIndex < codewords.length) v = ((codewords[byteIndex] >> bitIndex) & 1) === 1;
        if (maskOn(row, c)) v = !v;
        m[row][c] = v;
        bitIndex -= 1;
        if (bitIndex === -1) {
          byteIndex += 1;
          bitIndex = 7;
        }
      }
      row += inc;
      if (row < 0 || row >= size) {
        row -= inc;
        inc = -inc;
        break;
      }
    }
  }

  return m.map((line) => line.map((v) => v === true));
}

/**
 * 生成二维码 SVG（可直接内联进 HTML）
 * @param {string} text 二维码内容（建议 ≤ 106 字节）
 * @param {{module?:number, border?:number, dark?:string, light?:string}} opts
 */
export function qrSvg(text, opts) {
  const o = opts || {};
  const mod = o.module || 4;
  const border = o.border === undefined ? 4 : o.border;
  const darkColor = o.dark || '#111';
  const lightColor = o.light || '#fff';
  const m = buildMatrix(text);
  const n = m.length;
  const total = (n + border * 2) * mod;

  let path = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!m[r][c]) continue;
      const x = (c + border) * mod;
      const y = (r + border) * mod;
      path += `M${x} ${y}h${mod}v${mod}h-${mod}z`;
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" ` +
    `viewBox="0 0 ${total} ${total}" role="img" aria-label="二维码">` +
    `<rect width="${total}" height="${total}" fill="${lightColor}"/>` +
    `<path d="${path}" fill="${darkColor}"/></svg>`
  );
}

// 供脚本对拍用
export const __internal = { buildMatrix, rsEcc, genPoly };
