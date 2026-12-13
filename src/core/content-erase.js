// 元からある文字・画像を、PDFの中身から本当に消す（Core層）
//
// PDFのページの中身（コンテンツストリーム）は「この位置にこの文字を書く」「この画像を描く」という命令の並び。
// 命令を順に読みながら、1文字ずつ・1枚ずつの位置を計算し、消す範囲に入ったものだけを命令から取り除く。
// 白で塗って隠すのと違い、消した文字はデータからなくなるので、検索・コピーでも出てこない。背景の色もそのまま残る。
//
// 文字を取り除くと、同じ命令の後ろの文字が前に詰まってしまうので、消した文字の幅だけ「空けて進む」数に置き換える
// （TJ 命令の数は、次の文字までの間隔を表す）。こうすると、残した文字の位置は変わらない。
//
// 座標はすべて、PDFのページの座標（ポイント・左下が原点。ページの回転をかける前）で扱う。

import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  StandardFontEmbedder,
  decodePDFRawStream,
} from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

// ---------------------------------------------------------------- 行列

const IDENTITY = Object.freeze([1, 0, 0, 1, 0, 0]);

/** 行列の掛け算（m1 をかけてから m2 をかける） */
function mul(m1, m2) {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

function apply(m, x, y) {
  return { x: x * m[0] + y * m[2] + m[4], y: x * m[1] + y * m[3] + m[5] };
}

// ---------------------------------------------------------------- 命令の読み取り

const WHITE = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);
const isRegular = (c) => !WHITE.has(c) && !DELIM.has(c);
const latin1 = (bytes, start, end) => String.fromCharCode(...bytes.subarray(start, end));

/**
 * コンテンツストリームを命令の並びにする。
 * 各命令は { op, args, start, end }（start〜end は、引数の最初から命令の終わりまでのバイトの位置）。
 * 文字列は { str: Uint8Array }、名前は { name }、配列は JavaScript の配列、辞書は { dict: [...] } で表す。
 * インライン画像（BI 〜 EI）は、1つの命令 { op: 'BI', dict } にまとめる。
 */
export function parseContent(bytes) {
  const ops = [];
  let i = 0;
  const n = bytes.length;
  let args = [];
  let argStart = -1;
  const stack = []; // 配列・辞書の入れ子

  const push = (value, start) => {
    if (stack.length) stack[stack.length - 1].items.push(value);
    else {
      if (argStart < 0) argStart = start;
      args.push(value);
    }
  };

  while (i < n) {
    const c = bytes[i];
    if (WHITE.has(c)) {
      i++;
      continue;
    }
    const start = i;
    if (c === 0x25) {
      // コメント
      while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++;
      continue;
    }
    if (c === 0x2f) {
      i++;
      while (i < n && isRegular(bytes[i])) i++;
      push({ name: latin1(bytes, start + 1, i) }, start);
      continue;
    }
    if (c === 0x28) {
      const out = [];
      let depth = 1;
      i++;
      while (i < n && depth > 0) {
        let b = bytes[i++];
        if (b === 0x5c) {
          b = bytes[i++];
          const map = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12 };
          if (map[b] !== undefined) out.push(map[b]);
          else if (b >= 0x30 && b <= 0x37) {
            let v = b - 0x30;
            for (let k = 0; k < 2 && bytes[i] >= 0x30 && bytes[i] <= 0x37; k++) v = v * 8 + (bytes[i++] - 0x30);
            out.push(v & 0xff);
          } else if (b === 13) {
            if (bytes[i] === 10) i++;
          } else if (b !== 10) out.push(b);
          continue;
        }
        if (b === 0x28) depth++;
        else if (b === 0x29 && --depth === 0) break;
        out.push(b);
      }
      push({ str: Uint8Array.from(out) }, start);
      continue;
    }
    if (c === 0x3c && bytes[i + 1] === 0x3c) {
      i += 2;
      stack.push({ type: 'dict', items: [], start });
      continue;
    }
    if (c === 0x3e && bytes[i + 1] === 0x3e) {
      i += 2;
      const top = stack.pop();
      if (top) push({ dict: top.items }, top.start);
      continue;
    }
    if (c === 0x3c) {
      i++;
      let hex = '';
      while (i < n && bytes[i] !== 0x3e) {
        const ch = String.fromCharCode(bytes[i++]);
        if (/[0-9a-fA-F]/.test(ch)) hex += ch;
      }
      i++;
      if (hex.length % 2) hex += '0';
      const out = new Uint8Array(hex.length / 2);
      for (let k = 0; k < out.length; k++) out[k] = parseInt(hex.slice(k * 2, k * 2 + 2), 16);
      push({ str: out, hex: true }, start);
      continue;
    }
    if (c === 0x5b) {
      i++;
      stack.push({ type: 'array', items: [], start });
      continue;
    }
    if (c === 0x5d) {
      i++;
      const top = stack.pop();
      if (top) push(top.items, top.start);
      continue;
    }
    if (c === 0x7b || c === 0x7d || c === 0x29 || c === 0x3e) {
      i++; // 使わない記号は読み飛ばす
      continue;
    }
    // 数・キーワード・命令
    while (i < n && isRegular(bytes[i])) i++;
    const word = latin1(bytes, start, i);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      push(Number(word), start);
      continue;
    }
    if (word === 'true' || word === 'false') {
      push(word === 'true', start);
      continue;
    }
    if (word === 'null') {
      push(null, start);
      continue;
    }
    if (stack.length) {
      stack[stack.length - 1].items.push({ keyword: word });
      continue;
    }
    if (word === 'BI') {
      // インライン画像：ID まで辞書、そのあと EI までが画像のデータ
      const dict = [];
      let j = i;
      const sub = parseUntilId(bytes, j);
      dict.push(...sub.items);
      j = sub.end; // ID の直後
      if (WHITE.has(bytes[j])) j++;
      const length = inlineLength(dict);
      let end = -1;
      if (length != null) {
        const k = j + length;
        const m = findEI(bytes, k);
        if (m >= 0 && m - k < 16) end = m;
      }
      if (end < 0) end = findEI(bytes, j);
      if (end < 0) end = n - 2;
      i = end + 2;
      ops.push({ op: 'BI', args: [], dict, start, end: i });
      args = [];
      argStart = -1;
      continue;
    }
    ops.push({ op: word, args, start: argStart >= 0 ? argStart : start, end: i });
    args = [];
    argStart = -1;
  }
  return ops;
}

/** BI のあとの辞書を ID まで読む */
function parseUntilId(bytes, from) {
  const items = [];
  let i = from;
  while (i < bytes.length) {
    while (i < bytes.length && WHITE.has(bytes[i])) i++;
    const start = i;
    if (bytes[i] === 0x2f) {
      i++;
      while (i < bytes.length && isRegular(bytes[i])) i++;
      items.push({ name: latin1(bytes, start + 1, i) });
      continue;
    }
    if (bytes[i] === 0x5b || bytes[i] === 0x3c || bytes[i] === 0x28) {
      // 配列などの値は中身を使わないので、閉じるまで読み飛ばす
      const close = { 0x5b: 0x5d, 0x3c: 0x3e, 0x28: 0x29 }[bytes[i]];
      while (i < bytes.length && bytes[i] !== close) i++;
      i++;
      items.push({ skipped: true });
      continue;
    }
    while (i < bytes.length && isRegular(bytes[i])) i++;
    if (i === start) {
      i++;
      continue;
    }
    const word = latin1(bytes, start, i);
    if (word === 'ID') return { items, end: i };
    items.push(/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word) ? Number(word) : { keyword: word });
  }
  return { items, end: i };
}

function inlineLength(dict) {
  for (let k = 0; k + 1 < dict.length; k++) {
    if ((dict[k]?.name === 'L' || dict[k]?.name === 'Length') && typeof dict[k + 1] === 'number') return dict[k + 1];
  }
  return null;
}

/** 前後が空白（か終わり）の EI を探す */
function findEI(bytes, from) {
  for (let k = Math.max(from, 1); k + 1 < bytes.length; k++) {
    if (bytes[k] === 0x45 && bytes[k + 1] === 0x49 && WHITE.has(bytes[k - 1]) && (k + 2 >= bytes.length || WHITE.has(bytes[k + 2]) || !isRegular(bytes[k + 2]))) {
      return k;
    }
  }
  return -1;
}

// ---------------------------------------------------------------- 命令を書き出す

function formatNumber(v) {
  if (!Number.isFinite(v)) return '0';
  const s = (Math.round(v * 1000) / 1000).toFixed(3);
  return s.replace(/\.?0+$/, '') || '0';
}

function hexString(bytes) {
  let s = '<';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return `${s}>`;
}

/** TJ の配列（文字列と数）を書き出す。数は続けば1つにまとめる */
function writeTJ(parts) {
  const merged = [];
  for (const p of parts) {
    const last = merged[merged.length - 1];
    if (typeof p === 'number' && typeof last === 'number') merged[merged.length - 1] = last + p;
    else if (p instanceof Uint8Array && last instanceof Uint8Array) {
      const joined = new Uint8Array(last.length + p.length);
      joined.set(last);
      joined.set(p, last.length);
      merged[merged.length - 1] = joined;
    } else merged.push(p);
  }
  const body = merged.filter((p) => !(typeof p === 'number' && Math.abs(p) < 1e-6)).map((p) => (typeof p === 'number' ? formatNumber(p) : hexString(p)));
  return `[${body.join(' ')}] TJ`;
}

// ---------------------------------------------------------------- フォント

// Adobe-Japan1 などの文字の番号（CID）が分からないときの、ASCII の文字の番号（UniJIS-UCS2-H などでは、半角の英数字は 1〜95）
const ASCII_CID_OFFSET = 31;

/**
 * フォントの情報を読む：文字の区切り方（1バイトか2バイトか）と、文字の幅（1000分の1の単位）
 * @param {PDFDict} fontDict
 */
export function readFont(fontDict, context) {
  const get = (dict, key) => {
    const v = dict?.get(PDFName.of(key));
    return v instanceof PDFRef ? context.lookup(v) : v;
  };
  const num = (v) => (v instanceof PDFNumber ? v.asNumber() : typeof v?.asNumber === 'function' ? v.asNumber() : null);
  const nameOf = (v) => (v instanceof PDFName ? v.decodeText() : null);
  const subtype = nameOf(get(fontDict, 'Subtype'));

  if (subtype === 'Type0') {
    const encoding = get(fontDict, 'Encoding');
    const encName = nameOf(encoding);
    const descendants = get(fontDict, 'DescendantFonts');
    const cidFont = descendants instanceof PDFArray ? context.lookup(descendants.get(0)) : null;
    const dw = num(get(cidFont, 'DW')) ?? 1000;
    const widths = new Map();
    const w = get(cidFont, 'W');
    if (w instanceof PDFArray) {
      const items = w.asArray().map((v) => (v instanceof PDFRef ? context.lookup(v) : v));
      for (let k = 0; k < items.length; ) {
        const first = num(items[k]);
        const next = items[k + 1];
        if (next instanceof PDFArray) {
          next.asArray().forEach((v, j) => widths.set(first + j, num(v instanceof PDFRef ? context.lookup(v) : v) ?? dw));
          k += 2;
        } else {
          const last = num(next);
          const width = num(items[k + 2]) ?? dw;
          if (first != null && last != null && last - first < 70000) for (let c = first; c <= last; c++) widths.set(c, width);
          k += 3;
        }
      }
    }
    const identity = encName === 'Identity-H' || encName === 'Identity-V';
    const vertical = encName ? /-V$/.test(encName) : false;
    const splitter = codeSplitter(encName, encoding instanceof PDFRawStream ? encoding : null);
    const cidOf = identity
      ? (code) => code
      : encName && /^Uni.*(UCS2|UTF16)/.test(encName)
        ? (code) => (code >= 0x20 && code <= 0x7e ? code - ASCII_CID_OFFSET : null)
        : () => null;
    const vw = get(cidFont, 'DW2');
    const verticalAdvance = vw instanceof PDFArray ? num(vw.get(1)) ?? -1000 : -1000;
    return {
      split: splitter,
      width: (code) => {
        const cid = cidOf(code);
        return cid != null && widths.has(cid) ? widths.get(cid) : dw;
      },
      vertical,
      verticalAdvance,
      scale: 0.001,
      isSpace: () => false,
    };
  }

  // 1バイトのフォント（Type1・TrueType・Type3）
  const firstChar = num(get(fontDict, 'FirstChar')) ?? 0;
  const widthsArray = get(fontDict, 'Widths');
  const widths = widthsArray instanceof PDFArray ? widthsArray.asArray().map((v) => num(v instanceof PDFRef ? context.lookup(v) : v) ?? 0) : null;
  const descriptor = get(fontDict, 'FontDescriptor');
  const missing = num(get(descriptor, 'MissingWidth')) ?? 0;
  let scale = 0.001;
  if (subtype === 'Type3') {
    const fm = get(fontDict, 'FontMatrix');
    scale = fm instanceof PDFArray ? num(fm.get(0)) ?? 0.001 : 0.001;
  }
  let standard = null;
  if (!widths) {
    const base = nameOf(get(fontDict, 'BaseFont'))?.replace(/^[A-Z]{6}\+/, '');
    standard = standardWidths(base);
  }
  return {
    split: (bytes) => Array.from(bytes, (b) => [b, 1]),
    width: (code) => {
      if (widths) {
        const w = widths[code - firstChar];
        return w === undefined ? missing : w;
      }
      return standard ? standard(code) : 500;
    },
    vertical: false,
    verticalAdvance: -1000,
    scale,
    isSpace: (code) => code === 32,
  };
}

const STANDARD_NAMES = {
  Helvetica: 'Helvetica',
  'Helvetica-Bold': 'Helvetica-Bold',
  'Helvetica-Oblique': 'Helvetica-Oblique',
  'Helvetica-BoldOblique': 'Helvetica-BoldOblique',
  'Times-Roman': 'Times-Roman',
  'Times-Bold': 'Times-Bold',
  'Times-Italic': 'Times-Italic',
  'Times-BoldItalic': 'Times-BoldItalic',
  Courier: 'Courier',
  'Courier-Bold': 'Courier-Bold',
  'Courier-Oblique': 'Courier-Oblique',
  'Courier-BoldOblique': 'Courier-BoldOblique',
  Arial: 'Helvetica',
  'Arial,Bold': 'Helvetica-Bold',
  TimesNewRoman: 'Times-Roman',
};

/** 標準の14フォントの文字の幅（Widths のないPDFのため）。ASCII の範囲だけ。分からなければ 500 */
function standardWidths(base) {
  const name = STANDARD_NAMES[base] ?? (base && /courier/i.test(base) ? 'Courier' : base && /times/i.test(base) ? 'Times-Roman' : 'Helvetica');
  let embedder = null;
  try {
    embedder = StandardFontEmbedder.for(name);
  } catch {
    return null;
  }
  const cache = new Map();
  return (code) => {
    if (code < 32 || code > 126) return 500;
    if (!cache.has(code)) cache.set(code, embedder.widthOfTextAtSize(String.fromCharCode(code), 1000));
    return cache.get(code);
  };
}

/** 2バイトのフォントの、文字の区切り方 */
function codeSplitter(encName, cmapStream) {
  // 埋め込まれた CMap は、codespacerange から長さを読む
  if (cmapStream) {
    try {
      const text = latin1(decodePDFRawStream(cmapStream).decode(), 0);
      const ranges = [];
      for (const block of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
        for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
          ranges.push({ len: m[1].length / 2, low: parseInt(m[1], 16), high: parseInt(m[2], 16) });
        }
      }
      if (ranges.length) {
        return (bytes) => {
          const codes = [];
          for (let i = 0; i < bytes.length; ) {
            let matched = 0;
            for (let len = 1; len <= 4 && !matched; len++) {
              if (i + len > bytes.length) break;
              let v = 0;
              for (let k = 0; k < len; k++) v = v * 256 + bytes[i + k];
              if (ranges.some((r) => r.len === len && v >= r.low && v <= r.high)) {
                codes.push([v, len]);
                matched = len;
              }
            }
            if (!matched) {
              const len = Math.min(2, bytes.length - i);
              codes.push([len === 2 ? bytes[i] * 256 + bytes[i + 1] : bytes[i], len]);
              matched = len;
            }
            i += matched;
          }
          return codes;
        };
      }
    } catch {
      // 読めなければ2バイトとみなす
    }
  }
  if (encName && /RKSJ/.test(encName)) {
    // Shift_JIS：0x81〜0x9F・0xE0〜0xFC で始まれば2バイト
    return (bytes) => {
      const codes = [];
      for (let i = 0; i < bytes.length; ) {
        const b = bytes[i];
        if (((b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc)) && i + 1 < bytes.length) {
          codes.push([b * 256 + bytes[i + 1], 2]);
          i += 2;
        } else {
          codes.push([b, 1]);
          i++;
        }
      }
      return codes;
    };
  }
  if (encName && /EUC/.test(encName)) {
    return (bytes) => {
      const codes = [];
      for (let i = 0; i < bytes.length; ) {
        const b = bytes[i];
        if ((b === 0x8e || (b >= 0xa1 && b <= 0xfe)) && i + 1 < bytes.length) {
          codes.push([b * 256 + bytes[i + 1], 2]);
          i += 2;
        } else {
          codes.push([b, 1]);
          i++;
        }
      }
      return codes;
    };
  }
  return (bytes) => {
    const codes = [];
    for (let i = 0; i + 1 < bytes.length; i += 2) codes.push([bytes[i] * 256 + bytes[i + 1], 2]);
    return codes;
  };
}

// ---------------------------------------------------------------- 消す処理

/** 点が範囲のどれかに入っているか。範囲は { x0, y0, x1, y1 } */
function inside(rects, p) {
  return rects.some((r) => p.x >= r.x0 && p.x <= r.x1 && p.y >= r.y0 && p.y <= r.y1);
}

/** 4つの角が作る四角のうち、範囲に入っている割合が大きいか（画像を消すかどうか） */
function mostlyInside(rects, m) {
  const corners = [apply(m, 0, 0), apply(m, 1, 0), apply(m, 0, 1), apply(m, 1, 1)];
  const box = {
    x0: Math.min(...corners.map((p) => p.x)),
    y0: Math.min(...corners.map((p) => p.y)),
    x1: Math.max(...corners.map((p) => p.x)),
    y1: Math.max(...corners.map((p) => p.y)),
  };
  const area = (box.x1 - box.x0) * (box.y1 - box.y0);
  if (area <= 0) return false;
  return rects.some((r) => {
    const w = Math.min(box.x1, r.x1) - Math.max(box.x0, r.x0);
    const h = Math.min(box.y1, r.y1) - Math.max(box.y0, r.y0);
    return w > 0 && h > 0 && (w * h) / area >= 0.5;
  });
}

/**
 * コンテンツストリームから、範囲に入った文字・画像を取り除く。
 * @param {Uint8Array} bytes 展開したコンテンツストリーム
 * @param {object} options
 * @param {Array<{x0:number,y0:number,x1:number,y1:number}>} options.rects 消す範囲（ページの座標）
 * @param {(name: string) => object | null} options.font フォントの名前 → readFont の結果
 * @param {(name: string) => 'image' | 'form' | null} options.xobject XObject の名前 → 種類
 * @param {(name: string, ctm: number[]) => string | null} [options.form] フォームの中も消すとき：新しい名前を返す（変えなければ null）
 * @param {number[]} [options.ctm] 最初の座標変換（フォームの中を消すときに使う）
 * @param {boolean} [options.text] 文字を消すか（初期値 true）
 * @param {boolean} [options.images] 画像を消すか（初期値 true）
 * @returns {{ bytes: Uint8Array, removedGlyphs: number, removedImages: number, changed: boolean }}
 */
export function eraseInContent(bytes, options) {
  const { rects, font: fontOf, xobject: xobjectOf, form: formOf } = options;
  const eraseText = options.text !== false;
  const eraseImages = options.images !== false;
  const ops = parseContent(bytes);

  let gs = { ctm: options.ctm ?? IDENTITY, font: null, size: 0, tc: 0, tw: 0, th: 1, tl: 0, rise: 0 };
  const stackGs = [];
  let tm = IDENTITY;
  let tlm = IDENTITY;
  const replacements = new Map(); // 命令の番号 → 置き換える文字列
  let removedGlyphs = 0;
  let removedImages = 0;

  /** 文字を並べる命令を、1文字ずつ見ていく。消すものがあれば、置き換える TJ を返す */
  const show = (parts) => {
    const font = gs.font;
    const out = [];
    let changed = false;
    const fs = gs.size;
    const th = gs.th;
    for (const part of parts) {
      if (typeof part === 'number') {
        const adv = (-part / 1000) * fs * (font?.vertical ? 1 : th);
        tm = font?.vertical ? mul([1, 0, 0, 1, 0, adv], tm) : mul([1, 0, 0, 1, adv, 0], tm);
        out.push(part);
        continue;
      }
      if (!part?.str) continue;
      if (!font) {
        out.push(part.str);
        continue;
      }
      // [文字の番号, バイト数] の並び
      const codes = font.split(part.str);
      let offset = 0;
      for (const [code, len] of codes) {
        const glyph = part.str.subarray(offset, offset + len);
        offset += len;
        const w0 = font.width(code) * font.scale;
        const trm = mul([fs * th, 0, 0, fs, 0, gs.rise], mul(tm, gs.ctm));
        const center = font.vertical ? apply(trm, 0, -0.38) : apply(trm, w0 / 2, 0.35);
        const adv = advanceGlyph(code, font);
        if (eraseText && inside(rects, center)) {
          changed = true;
          removedGlyphs++;
          // 文字の代わりに、同じ幅だけ空けて進む数を入れる
          const unit = fs * (font.vertical ? 1 : th);
          out.push(unit ? (-adv * 1000) / unit : 0);
        } else out.push(glyph);
      }
    }
    return changed ? writeTJ(out) : null;
  };

  /** 1文字ぶん進める（進んだ量を返す） */
  const advanceGlyph = (code, font) => {
    const fs = gs.size;
    const space = font.isSpace(code) ? gs.tw : 0;
    if (font.vertical) {
      const ty = (font.verticalAdvance / 1000) * fs + gs.tc + space;
      tm = mul([1, 0, 0, 1, 0, ty], tm);
      return ty;
    }
    const tx = (font.width(code) * font.scale * fs + gs.tc + space) * gs.th;
    tm = mul([1, 0, 0, 1, tx, 0], tm);
    return tx;
  };

  ops.forEach((o, index) => {
    const a = o.args;
    switch (o.op) {
      case 'q':
        stackGs.push(gs);
        gs = { ...gs };
        break;
      case 'Q':
        if (stackGs.length) gs = stackGs.pop();
        break;
      case 'cm':
        if (a.length === 6 && a.every((v) => typeof v === 'number')) gs = { ...gs, ctm: mul(a, gs.ctm) };
        break;
      case 'BT':
        tm = IDENTITY;
        tlm = IDENTITY;
        break;
      case 'Tf':
        gs = { ...gs, font: fontOf(a[0]?.name) ?? null, size: typeof a[1] === 'number' ? a[1] : gs.size };
        break;
      case 'Tc':
        gs = { ...gs, tc: a[0] ?? 0 };
        break;
      case 'Tw':
        gs = { ...gs, tw: a[0] ?? 0 };
        break;
      case 'Tz':
        gs = { ...gs, th: (a[0] ?? 100) / 100 };
        break;
      case 'TL':
        gs = { ...gs, tl: a[0] ?? 0 };
        break;
      case 'Ts':
        gs = { ...gs, rise: a[0] ?? 0 };
        break;
      case 'Td':
        tlm = mul([1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0], tlm);
        tm = tlm;
        break;
      case 'TD':
        gs = { ...gs, tl: -(a[1] ?? 0) };
        tlm = mul([1, 0, 0, 1, a[0] ?? 0, a[1] ?? 0], tlm);
        tm = tlm;
        break;
      case 'Tm':
        if (a.length === 6) {
          tlm = a.slice();
          tm = tlm;
        }
        break;
      case 'T*':
        tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm);
        tm = tlm;
        break;
      case 'Tj': {
        const r = show([a[0]]);
        if (r) replacements.set(index, r);
        break;
      }
      case 'TJ': {
        const r = show(Array.isArray(a[0]) ? a[0] : []);
        if (r) replacements.set(index, r);
        break;
      }
      case "'": {
        tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm);
        tm = tlm;
        const r = show([a[0]]);
        if (r) replacements.set(index, `T* ${r}`);
        break;
      }
      case '"': {
        gs = { ...gs, tw: a[0] ?? 0, tc: a[1] ?? 0 };
        tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm);
        tm = tlm;
        const r = show([a[2]]);
        if (r) replacements.set(index, `${formatNumber(a[0] ?? 0)} Tw ${formatNumber(a[1] ?? 0)} Tc T* ${r}`);
        break;
      }
      case 'Do': {
        const name = a[0]?.name;
        const kind = name ? xobjectOf(name) : null;
        if (kind === 'image' && eraseImages && mostlyInside(rects, gs.ctm)) {
          replacements.set(index, '');
          removedImages++;
        } else if (kind === 'form' && formOf) {
          const renamed = formOf(name, gs.ctm);
          if (renamed) replacements.set(index, `/${renamed} Do`);
        }
        break;
      }
      case 'BI':
        if (eraseImages && mostlyInside(rects, gs.ctm)) {
          replacements.set(index, '');
          removedImages++;
        }
        break;
      default:
        break;
    }
  });

  if (replacements.size === 0) return { bytes, removedGlyphs, removedImages, changed: false };
  // 置き換えない所は元のバイトのまま使う（ほかの命令を書き直して壊さないため）
  const chunks = [];
  let pos = 0;
  const encoder = new TextEncoder();
  ops.forEach((o, index) => {
    if (!replacements.has(index)) return;
    chunks.push(bytes.subarray(pos, o.start));
    chunks.push(encoder.encode(` ${replacements.get(index)} `));
    pos = o.end;
  });
  chunks.push(bytes.subarray(pos));
  const size = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return { bytes: out, removedGlyphs, removedImages, changed: true };
}

// ---------------------------------------------------------------- pdf-lib のページで消す

/** ページの中身（複数に分かれていれば、つなげたもの）を展開して返す */
export function pageContentBytes(page) {
  const { context } = page.doc;
  const contents = page.node.get(PDFName.of('Contents'));
  const resolved = contents instanceof PDFRef ? context.lookup(contents) : contents;
  const streams = resolved instanceof PDFArray ? resolved.asArray().map((r) => context.lookup(r)) : resolved ? [resolved] : [];
  const parts = streams.filter(Boolean).map((s) => streamBytes(s));
  const size = parts.reduce((sum, p) => sum + p.length + 1, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
    out[at++] = 10; // 分かれ目の命令がつながらないように改行を入れる
  }
  return out;
}

export function streamBytes(stream) {
  if (stream instanceof PDFRawStream) return decodePDFRawStream(stream).decode();
  // pdf-lib がこのPDFの中で作った中身（まだ圧縮前のものを取り出す）
  if (typeof stream.getUnencodedContents === 'function') return stream.getUnencodedContents();
  if (typeof stream.getContents === 'function') return stream.getContents();
  return new Uint8Array();
}

/** 辞書の中身を引く（参照なら先をたどる） */
function lookupIn(context, dict, key) {
  const v = dict?.get(PDFName.of(key));
  return v instanceof PDFRef ? context.lookup(v) : v;
}

/**
 * 1ページの、範囲に入った文字・画像を消す。ページの中身とリソースを新しく作って付け替える
 * （同じページを複製していても、もう一方は変わらない）。
 * @param {import('pdf-lib').PDFPage} page
 * @param {Array<{x0:number,y0:number,x1:number,y1:number}>} rects ページの座標の範囲
 * @param {{ text?: boolean, images?: boolean }} [options]
 * @returns {{ removedGlyphs: number, removedImages: number }}
 */
export function eraseOnPage(page, rects, options = {}) {
  const { context } = page.doc;
  if (!rects.length) return { removedGlyphs: 0, removedImages: 0 };
  // リソースは、親のページから受け継いでいることもある
  let resources = page.node.Resources();
  if (resources instanceof PDFRef) resources = context.lookup(resources);
  const result = eraseWithResources(context, pageContentBytes(page), resources, rects, options, IDENTITY, 0);
  if (result.changed) {
    const stream = context.flateStream(result.bytes);
    page.node.set(PDFName.of('Contents'), context.register(stream));
    if (result.resources) page.node.set(PDFName.of('Resources'), result.resources);
  }
  return { removedGlyphs: result.removedGlyphs, removedImages: result.removedImages };
}

const MAX_FORM_DEPTH = 8;

/** リソースを使って中身を消す。フォーム（XObject）の中も、写しを作って消す */
function eraseWithResources(context, bytes, resources, rects, options, ctm, depth) {
  const fonts = lookupIn(context, resources, 'Font');
  const xobjects = lookupIn(context, resources, 'XObject');
  const fontCache = new Map();
  const font = (name) => {
    if (!name) return null;
    if (!fontCache.has(name)) {
      let info = null;
      try {
        const dict = lookupIn(context, fonts, name);
        if (dict instanceof PDFDict) info = readFont(dict, context);
      } catch (error) {
        console.warn('フォントを読めませんでした', name, error);
      }
      fontCache.set(name, info);
    }
    return fontCache.get(name);
  };
  const xobject = (name) => {
    const x = lookupIn(context, xobjects, name);
    const subtype = x?.dict?.get(PDFName.of('Subtype'));
    if (!(subtype instanceof PDFName)) return null;
    if (subtype === PDFName.of('Image')) return 'image';
    if (subtype === PDFName.of('Form')) return 'form';
    return null;
  };

  let newXObjects = null; // 書き換えたフォームを入れる、XObject の辞書の写し
  let removedGlyphs = 0;
  let removedImages = 0;
  const form = (name, formCtm) => {
    if (depth >= MAX_FORM_DEPTH) return null;
    const stream = lookupIn(context, xobjects, name);
    if (!stream?.dict) return null;
    const matrix = lookupIn(context, stream.dict, 'Matrix');
    const m = matrix instanceof PDFArray && matrix.size() === 6 ? matrix.asArray().map((v) => v.asNumber?.() ?? 0) : IDENTITY;
    let formResources = lookupIn(context, stream.dict, 'Resources') ?? resources;
    const inner = eraseWithResources(context, streamBytes(stream), formResources, rects, options, mul(m, formCtm), depth + 1);
    removedGlyphs += inner.removedGlyphs;
    removedImages += inner.removedImages;
    if (!inner.changed) return null;
    // フォームの写しを作る（ほかのページや同じページの別の場所で使われていても変わらないように）
    const dict = stream.dict.clone(context);
    dict.delete(PDFName.of('Filter'));
    dict.delete(PDFName.of('DecodeParms'));
    dict.delete(PDFName.of('Length'));
    if (inner.resources) dict.set(PDFName.of('Resources'), inner.resources);
    const copy = context.flateStream(inner.bytes);
    for (const [key, value] of dict.entries()) copy.dict.set(key, value);
    if (!newXObjects) newXObjects = xobjects instanceof PDFDict ? xobjects.clone(context) : context.obj({});
    let fresh = `${name}_e`;
    for (let k = 1; newXObjects.has(PDFName.of(fresh)); k++) fresh = `${name}_e${k}`;
    newXObjects.set(PDFName.of(fresh), context.register(copy));
    return fresh;
  };

  const result = eraseInContent(bytes, { rects, font, xobject, form, ctm, text: options.text, images: options.images });
  let newResources = null;
  if (newXObjects) {
    newResources = resources instanceof PDFDict ? resources.clone(context) : context.obj({});
    newResources.set(PDFName.of('XObject'), newXObjects);
  }
  return {
    bytes: result.bytes,
    changed: result.changed,
    resources: newResources,
    removedGlyphs: result.removedGlyphs + removedGlyphs,
    removedImages: result.removedImages + removedImages,
  };
}

/**
 * 画面の座標（PDFにもともと付いている回転をかけたページに対する0〜1の割合・左上が原点）の四角を、
 * ページの座標（ポイント・左下が原点・回転をかける前）の範囲にする。
 * @param {{x:number,y:number,w:number,h:number}} r
 * @param {{x:number,y:number,width:number,height:number}} box CropBox
 * @param {number} baseRotation PDFにもともと付いている回転
 */
export function viewRectToPageRect(r, box, baseRotation) {
  const sideways = baseRotation === 90 || baseRotation === 270;
  const vw = sideways ? box.height : box.width;
  const vh = sideways ? box.width : box.height;
  const corners = [
    [r.x, r.y],
    [r.x + r.w, r.y + r.h],
  ].map(([u, v]) => {
    const x = u * vw;
    const y = (1 - v) * vh; // 見たときの向きのポイント（左下が原点）
    let p;
    switch (baseRotation) {
      case 90:
        p = { x: box.width - y, y: x };
        break;
      case 180:
        p = { x: box.width - x, y: box.height - y };
        break;
      case 270:
        p = { x: y, y: box.height - x };
        break;
      default:
        p = { x, y };
    }
    return { x: box.x + p.x, y: box.y + p.y };
  });
  return {
    x0: Math.min(corners[0].x, corners[1].x),
    y0: Math.min(corners[0].y, corners[1].y),
    x1: Math.max(corners[0].x, corners[1].x),
    y1: Math.max(corners[0].y, corners[1].y),
  };
}
