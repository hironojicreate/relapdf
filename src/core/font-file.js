// フォントのファイルを調べる（Core層）
//
// 利用者が読み込んだフォント（.ttf・.otf・.ttc・.otc）について、名前・形の種類・PDFに埋め込んでよいかを読む。
// 複数のフォントを1つにまとめたファイル（.ttc・.otc。Windows や Mac の日本語フォントに多い）からは、
// 1つのフォントだけを取り出して、ふつうのフォントのファイルにする（pdf-lib は、まとめたファイルを読めないため）。

const tag = (view, offset) => String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));

/** フォントとして読めないファイルのエラー */
export class InvalidFontError extends Error {
  constructor(message = 'フォントのファイルとして読めませんでした') {
    super(message);
    this.name = 'InvalidFontError';
  }
}

const SFNT_VERSIONS = new Set(['\0\x01\0\0', 'OTTO', 'true']);

/** ファイルの中の、フォントの始まりの位置の一覧（まとめたファイルなら複数） */
function fontOffsets(view) {
  if (view.byteLength < 12) throw new InvalidFontError();
  const head = tag(view, 0);
  if (head === 'ttcf') {
    const count = view.getUint32(8);
    if (count < 1 || count > 256 || 12 + count * 4 > view.byteLength) throw new InvalidFontError();
    return Array.from({ length: count }, (_, i) => view.getUint32(12 + i * 4));
  }
  if (head === 'wOFF' || head === 'wOF2') throw new InvalidFontError('WOFF 形式のフォントは使えません。.ttf・.otf のファイルを選んでください');
  if (!SFNT_VERSIONS.has(head)) throw new InvalidFontError();
  return [0];
}

/** 1つのフォントの表（テーブル）の一覧 */
function tablesAt(view, offset) {
  if (offset + 12 > view.byteLength || !SFNT_VERSIONS.has(tag(view, offset))) throw new InvalidFontError();
  const count = view.getUint16(offset + 4);
  const tables = new Map();
  for (let i = 0; i < count; i++) {
    const at = offset + 12 + i * 16;
    if (at + 16 > view.byteLength) throw new InvalidFontError();
    const t = { tag: tag(view, at), checksum: view.getUint32(at + 4), offset: view.getUint32(at + 8), length: view.getUint32(at + 12) };
    if (t.offset + t.length > view.byteLength) throw new InvalidFontError();
    tables.set(t.tag, t);
  }
  return { version: tag(view, offset), tables };
}

/** name 表から名前を読む（日本語の名前があれば日本語、なければ英語） */
function readName(view, table) {
  if (!table) return '';
  const base = table.offset;
  const count = view.getUint16(base + 2);
  const storage = base + view.getUint16(base + 4);
  const records = [];
  for (let i = 0; i < count; i++) {
    const at = base + 6 + i * 12;
    records.push({
      platform: view.getUint16(at),
      encoding: view.getUint16(at + 2),
      language: view.getUint16(at + 4),
      id: view.getUint16(at + 6),
      length: view.getUint16(at + 8),
      offset: view.getUint16(at + 10),
    });
  }
  const decode = (r) => {
    const start = storage + r.offset;
    if (start + r.length > view.byteLength) return '';
    if (r.platform === 3 || r.platform === 0) {
      let s = '';
      for (let k = 0; k + 1 < r.length; k += 2) s += String.fromCharCode(view.getUint16(start + k));
      return s;
    }
    if (r.platform === 1 && r.encoding === 0) {
      let s = '';
      for (let k = 0; k < r.length; k++) s += String.fromCharCode(view.getUint8(start + k));
      return s;
    }
    return '';
  };
  // 4：フォントの名前（太さなども含む）、1：ファミリー名
  for (const id of [4, 1]) {
    for (const pick of [(r) => r.platform === 3 && r.language === 0x0411, (r) => r.platform === 3 && r.language === 0x0409, (r) => r.platform === 3, (r) => r.platform === 1]) {
      const r = records.find((x) => x.id === id && pick(x));
      const name = r ? decode(r).trim() : '';
      if (name) return name;
    }
  }
  return '';
}

/**
 * PDFへの埋め込みの許可（OS/2 表の fsType）。
 * 2：埋め込み禁止、0x200：形を使わず絵だけ（どちらも使えない）。0x100：一部だけの埋め込み禁止（全部を入れる）
 */
function embedding(view, table) {
  if (!table || table.length < 10) return { embeddable: true, subset: true, fsType: 0 };
  const fsType = view.getUint16(table.offset + 8);
  const restricted = (fsType & 0x000f) === 0x0002;
  const bitmapOnly = (fsType & 0x0200) !== 0;
  return { embeddable: !restricted && !bitmapOnly, subset: (fsType & 0x0100) === 0, fsType };
}

/**
 * フォントのファイルを調べる。
 * @param {Uint8Array} bytes
 * @returns {Array<{index: number, name: string, outline: 'truetype' | 'cff', embeddable: boolean, subset: boolean}>}
 *   まとめたファイルなら、中のフォントごと。outline が cff のフォントは、使う文字だけを取り出せないので、全部を埋め込む（subset: false）
 */
export function inspectFontFile(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return fontOffsets(view).map((offset, index) => {
    const { tables } = tablesAt(view, offset);
    const outline = tables.has('CFF ') || tables.has('CFF2') ? 'cff' : tables.has('glyf') ? 'truetype' : null;
    if (!outline) throw new InvalidFontError('文字の形のデータがないフォントは使えません');
    if (tables.has('CFF2')) throw new InvalidFontError('この形式（可変フォント）のフォントは使えません');
    for (const required of ['cmap', 'head', 'hhea', 'hmtx', 'maxp']) {
      if (!tables.has(required)) throw new InvalidFontError();
    }
    const allowed = embedding(view, tables.get('OS/2'));
    return {
      index,
      name: readName(view, tables.get('name')) || `フォント${index + 1}`,
      outline,
      embeddable: allowed.embeddable,
      // CFF の形のフォントは、使う文字だけを取り出すと壊れることがあるので、全部を埋め込む
      subset: allowed.subset && outline === 'truetype',
    };
  });
}

/**
 * まとめたファイル（.ttc・.otc）から、index 番目のフォントだけを取り出す。まとめていないファイルはそのまま返す。
 * @param {Uint8Array} bytes
 * @returns {Uint8Array}
 */
export function extractFont(bytes, index = 0) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offsets = fontOffsets(view);
  if (tag(view, 0) !== 'ttcf') return bytes;
  if (!(index >= 0 && index < offsets.length)) throw new InvalidFontError();
  const { version, tables } = tablesAt(view, offsets[index]);
  const list = [...tables.values()].sort((a, b) => (a.tag < b.tag ? -1 : 1));
  const headerSize = 12 + list.length * 16;
  const padded = (n) => (n + 3) & ~3;
  const size = headerSize + list.reduce((sum, t) => sum + padded(t.length), 0);
  const out = new Uint8Array(size);
  const w = new DataView(out.buffer);
  for (let k = 0; k < 4; k++) out[k] = version.charCodeAt(k);
  const n = list.length;
  const entrySelector = Math.floor(Math.log2(n));
  const searchRange = 2 ** entrySelector * 16;
  w.setUint16(4, n);
  w.setUint16(6, searchRange);
  w.setUint16(8, entrySelector);
  w.setUint16(10, n * 16 - searchRange);
  let at = headerSize;
  list.forEach((t, i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[rec + k] = t.tag.charCodeAt(k);
    w.setUint32(rec + 4, t.checksum);
    w.setUint32(rec + 8, at);
    w.setUint32(rec + 12, t.length);
    out.set(bytes.subarray(t.offset, t.offset + t.length), at);
    at += padded(t.length);
  });
  return out;
}
