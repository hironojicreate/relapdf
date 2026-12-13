// PDF.js の「バイナリ形式の CMap」（vendor/pdfjs/cmaps/*.bcmap）を読む（Core層）
//
// CMap は「文字の番号（PDFの中の文字列のバイト）→ フォントの中の文字の番号（CID）」や
// 「CID → Unicode」の対応表。日本語のPDFでは、フォントを埋め込まずに UniJIS-UCS2-V などの
// 決まった名前の CMap だけを書いていることがあり、その中身はPDFの外（このファイル）にある。
//
// 形式は PDF.js（Apache 2.0）の BinaryCMapReader と同じ読み方をしている。

const MAX_NUM_SIZE = 16;

class Reader {
  constructor(data) {
    this.data = data;
    this.pos = 0;
    this.tmp = new Uint8Array(19);
  }

  byte() {
    return this.pos < this.data.length ? this.data[this.pos++] : -1;
  }

  number() {
    let n = 0;
    let last;
    do {
      const b = this.byte();
      if (b < 0) throw new Error('CMap の終わりが壊れています');
      last = !(b & 0x80);
      n = (n << 7) | (b & 0x7f);
    } while (!last);
    return n;
  }

  signed() {
    const n = this.number();
    return n & 1 ? ~(n >>> 1) : n >>> 1;
  }

  hex(out, size) {
    out.set(this.data.subarray(this.pos, this.pos + size + 1));
    this.pos += size + 1;
  }

  hexNumber(out, size) {
    const stack = this.tmp;
    let sp = 0;
    let last;
    do {
      const b = this.byte();
      if (b < 0) throw new Error('CMap の終わりが壊れています');
      last = !(b & 0x80);
      stack[sp++] = b & 0x7f;
    } while (!last);
    let i = size;
    let buffer = 0;
    let bufferSize = 0;
    while (i >= 0) {
      while (bufferSize < 8 && sp > 0) {
        buffer |= stack[--sp] << bufferSize;
        bufferSize += 7;
      }
      out[i] = buffer & 255;
      i--;
      buffer >>= 8;
      bufferSize -= 8;
    }
  }

  hexSigned(out, size) {
    this.hexNumber(out, size);
    const sign = out[size] & 1 ? 255 : 0;
    let c = 0;
    for (let i = 0; i <= size; i++) {
      c = ((c & 1) << 8) | out[i];
      out[i] = (c >> 1) ^ sign;
    }
  }

  string() {
    const length = this.number();
    let s = '';
    for (let i = 0; i < length; i++) s += String.fromCharCode(this.number());
    return s;
  }
}

const toInt = (a, size) => {
  let n = 0;
  for (let i = 0; i <= size; i++) n = (n << 8) | a[i];
  return n >>> 0;
};
const toBytes = (a, size) => Array.from(a.subarray(0, size + 1));
const addHex = (a, b, size) => {
  let c = 0;
  for (let i = size; i >= 0; i--) {
    c += a[i] + b[i];
    a[i] = c & 255;
    c >>= 8;
  }
};
const incHex = (a, size) => {
  let c = 1;
  for (let i = size; i >= 0 && c > 0; i--) {
    c += a[i];
    a[i] = c & 255;
    c >>= 8;
  }
};

/** UTF-16BE のバイトの並びを文字列にする */
function utf16(bytes) {
  let s = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  return s;
}

/**
 * 1つの bcmap ファイルを読む（usecmap で参照している親の CMap は読まない）。
 * @param {Uint8Array} data
 * @returns {{ vertical: boolean, useCMap: string|null, codespace: Array<{size:number, low:number, high:number}>,
 *   cids: Map<number, number>, unicode: Map<number, string> }}
 *   cids：文字の番号 → CID。unicode：番号（CID）→ 文字（ToUnicode 用の CMap のとき）
 */
export function parseBinaryCMap(data) {
  const r = new Reader(data);
  const header = r.byte();
  const result = { vertical: !!(header & 1), useCMap: null, codespace: [], cids: new Map(), unicode: new Map() };
  const start = new Uint8Array(MAX_NUM_SIZE);
  const end = new Uint8Array(MAX_NUM_SIZE);
  const char = new Uint8Array(MAX_NUM_SIZE);
  const charCode = new Uint8Array(MAX_NUM_SIZE);
  const tmp = new Uint8Array(MAX_NUM_SIZE);
  const cidRange = (low, high, cid) => {
    for (let code = low; code <= high; code++) result.cids.set(code, cid + (code - low));
  };
  const bfRange = (low, high, dst) => {
    const bytes = dst.slice();
    for (let code = low; code <= high; code++) {
      result.unicode.set(code, utf16(bytes));
      // 最後のバイトを1つ進める（PDF.js と同じく、あふれたら1つ前のバイトに繰り上げる）
      const last = bytes.length - 1;
      if (bytes[last] + 1 > 255) {
        bytes[last - 1] += 1;
        bytes[last] = 0;
      } else bytes[last] += 1;
    }
  };
  const ucs2 = 1;
  let b;
  while ((b = r.byte()) >= 0) {
    const type = b >> 5;
    if (type === 7) {
      const kind = b & 0x1f;
      if (kind === 0) r.string(); // 説明の文
      else if (kind === 1) result.useCMap = r.string();
      continue;
    }
    const sequence = !!(b & 0x10);
    const size = b & 15;
    if (size + 1 > MAX_NUM_SIZE) throw new Error('CMap の形式が正しくありません');
    const count = r.number();
    let code;
    switch (type) {
      case 0: // codespacerange
        r.hex(start, size);
        r.hexNumber(end, size);
        addHex(end, start, size);
        result.codespace.push({ size: size + 1, low: toInt(start, size), high: toInt(end, size) });
        for (let i = 1; i < count; i++) {
          incHex(end, size);
          r.hexNumber(start, size);
          addHex(start, end, size);
          r.hexNumber(end, size);
          addHex(end, start, size);
          result.codespace.push({ size: size + 1, low: toInt(start, size), high: toInt(end, size) });
        }
        break;
      case 1: // notdefrange（使わない）
        r.hex(start, size);
        r.hexNumber(end, size);
        addHex(end, start, size);
        r.number();
        for (let i = 1; i < count; i++) {
          incHex(end, size);
          r.hexNumber(start, size);
          addHex(start, end, size);
          r.hexNumber(end, size);
          addHex(end, start, size);
          r.number();
        }
        break;
      case 2: // cidchar
        r.hex(char, size);
        code = r.number();
        result.cids.set(toInt(char, size), code);
        for (let i = 1; i < count; i++) {
          incHex(char, size);
          if (!sequence) {
            r.hexNumber(tmp, size);
            addHex(char, tmp, size);
          }
          code = r.signed() + (code + 1);
          result.cids.set(toInt(char, size), code);
        }
        break;
      case 3: // cidrange
        r.hex(start, size);
        r.hexNumber(end, size);
        addHex(end, start, size);
        code = r.number();
        cidRange(toInt(start, size), toInt(end, size), code);
        for (let i = 1; i < count; i++) {
          incHex(end, size);
          if (sequence) start.set(end);
          else {
            r.hexNumber(start, size);
            addHex(start, end, size);
          }
          r.hexNumber(end, size);
          addHex(end, start, size);
          code = r.number();
          cidRange(toInt(start, size), toInt(end, size), code);
        }
        break;
      case 4: // bfchar
        r.hex(char, ucs2);
        r.hex(charCode, size);
        result.unicode.set(toInt(char, ucs2), utf16(toBytes(charCode, size)));
        for (let i = 1; i < count; i++) {
          incHex(char, ucs2);
          if (!sequence) {
            r.hexNumber(tmp, ucs2);
            addHex(char, tmp, ucs2);
          }
          incHex(charCode, size);
          r.hexSigned(tmp, size);
          addHex(charCode, tmp, size);
          result.unicode.set(toInt(char, ucs2), utf16(toBytes(charCode, size)));
        }
        break;
      case 5: // bfrange
        r.hex(start, ucs2);
        r.hexNumber(end, ucs2);
        addHex(end, start, ucs2);
        r.hex(charCode, size);
        bfRange(toInt(start, ucs2), toInt(end, ucs2), toBytes(charCode, size));
        for (let i = 1; i < count; i++) {
          incHex(end, ucs2);
          if (sequence) start.set(end);
          else {
            r.hexNumber(start, ucs2);
            addHex(start, end, ucs2);
          }
          r.hexNumber(end, ucs2);
          addHex(end, start, ucs2);
          r.hex(charCode, size);
          bfRange(toInt(start, ucs2), toInt(end, ucs2), toBytes(charCode, size));
        }
        break;
      default:
        throw new Error(`CMap の形式が正しくありません（${type}）`);
    }
  }
  return result;
}

/**
 * 名前の付いた CMap を、usecmap でつながった親の CMap も含めて読む（子の対応が親より優先）。
 * @param {string} name 例：'UniJIS-UCS2-V'
 * @param {(name: string) => Promise<Uint8Array>} getCMap bcmap ファイルの中身を返す
 */
export async function loadCMap(name, getCMap) {
  const chain = [];
  const seen = new Set();
  let next = name;
  while (next && !seen.has(next) && chain.length < 8) {
    seen.add(next);
    const parsed = parseBinaryCMap(await getCMap(next));
    chain.push(parsed);
    next = parsed.useCMap;
  }
  const merged = { vertical: chain[0].vertical, codespace: [], cids: new Map(), unicode: new Map() };
  for (const part of chain.reverse()) {
    merged.codespace.push(...part.codespace);
    for (const [k, v] of part.cids) merged.cids.set(k, v);
    for (const [k, v] of part.unicode) merged.unicode.set(k, v);
  }
  return merged;
}
