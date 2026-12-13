// 文字の形が入っていない日本語の文字に、形を入れる（Core層）
//
// PDFの中の文字は「どのフォントの、どの番号の文字か」だけを持ち、文字の形はフォントのデータとして埋め込むのがふつう。
// ところが、教科書などのPDFには、日本語のフォントを埋め込まず「明朝（Ryumin-Light など）の UniJIS-UCS2-V の文字」の
// ように名前だけを書いているものがある。表示するアプリが自分の持っている日本語フォントで代わりに描けば見えるが、
// 代わりを持たないアプリ（スマホのアプリや、PDFを画像にする部品など）では、その文字だけが消えてしまう
// （ルビだけ埋め込まれていて、本文だけが消える、など）。
//
// ここでは、そういうフォント（埋め込まれていない日本語の CID フォント）を見つけ、使われている文字だけを
// 同梱のフォント（BIZ UD明朝・BIZ UDゴシック）から取り出して埋め込む。
// - 文字の番号（CID）はそのまま使い、CID → 新しいフォントの文字の形 の表（CIDToGIDMap）を作る。
//   文字の幅（W・W2）は元のまま使えるので、文字の位置は変わらない
// - UniJIS-UCS2-V のような決まった名前の CMap は、PDFの外の表を知らないアプリでは読めないので、
//   使われている文字の分だけ、PDFの中に CMap を書く
// - 縦書き（-V）のフォントは、「ー」「、」「（」などを縦書き用の形にする（フォントの vert の置き換え）
// - 検索・コピーできるよう、文字の対応表（ToUnicode）がなければ付ける

import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFString } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { loadCMap } from './bcmap.js';
import { pageContentBytes, parseContent, streamBytes } from './content-erase.js';

// 日本語（Adobe-Japan1）の、決まった名前の CMap（PDF.js の cmaps にあるもの）
const JAPANESE_CMAPS = new Set(
  (
    '78-EUC-H 78-EUC-V 78-H 78-RKSJ-H 78-RKSJ-V 78-V 78ms-RKSJ-H 78ms-RKSJ-V 83pv-RKSJ-H 90ms-RKSJ-H 90ms-RKSJ-V ' +
    '90msp-RKSJ-H 90msp-RKSJ-V 90pv-RKSJ-H 90pv-RKSJ-V Add-H Add-RKSJ-H Add-RKSJ-V Add-V EUC-H EUC-V Ext-H Ext-RKSJ-H ' +
    'Ext-RKSJ-V Ext-V H V NWP-H NWP-V RKSJ-H RKSJ-V UniJIS-UCS2-H UniJIS-UCS2-HW-H UniJIS-UCS2-HW-V UniJIS-UCS2-V ' +
    'UniJIS-UTF16-H UniJIS-UTF16-V UniJIS-UTF32-H UniJIS-UTF32-V UniJIS-UTF8-H UniJIS-UTF8-V UniJIS2004-UTF16-H ' +
    'UniJIS2004-UTF16-V UniJIS2004-UTF32-H UniJIS2004-UTF32-V UniJIS2004-UTF8-H UniJIS2004-UTF8-V UniJISPro-UCS2-HW-V ' +
    'UniJISPro-UCS2-V UniJISPro-UTF8-V UniJISX0213-UTF32-H UniJISX0213-UTF32-V UniJISX02132004-UTF32-H UniJISX02132004-UTF32-V'
  ).split(' '),
);

const MAX_FORM_DEPTH = 8;

const lookup = (context, v) => (v instanceof PDFRef ? context.lookup(v) : v);
const get = (context, dict, key) => (dict instanceof PDFDict ? lookup(context, dict.get(PDFName.of(key))) : undefined);
const nameOf = (v) => (v instanceof PDFName ? v.decodeText() : null);
const textOf = (v) => (v instanceof PDFString || v instanceof PDFHexString ? v.decodeText() : null);

/** フォントの名前を読む（Shift_JIS で書かれた日本語の名前（ＭＳ 明朝など）も読む） */
function fontName(v) {
  if (!(v instanceof PDFName)) return '';
  const raw = v.decodeText();
  if (!/[\x80-\xff]/.test(raw)) return raw;
  try {
    return new TextDecoder('shift_jis').decode(Uint8Array.from(raw, (c) => c.charCodeAt(0) & 0xff));
  } catch {
    return raw;
  }
}

/**
 * フォントが「埋め込まれていない日本語の CID フォント」なら、その情報を返す。違えば null
 * @returns {{ name: string, encoding: string|null, encodingStream: PDFRawStream|null, vertical: boolean, cidFont: PDFDict } | null}
 */
export function missingFontInfo(fontDict, context) {
  if (!(fontDict instanceof PDFDict)) return null;
  if (nameOf(get(context, fontDict, 'Subtype')) !== 'Type0') return null;
  const descendants = get(context, fontDict, 'DescendantFonts');
  const cidFont = descendants instanceof PDFArray ? lookup(context, descendants.get(0)) : null;
  if (!(cidFont instanceof PDFDict)) return null;
  const descriptor = get(context, cidFont, 'FontDescriptor');
  if (descriptor instanceof PDFDict && ['FontFile', 'FontFile2', 'FontFile3'].some((k) => descriptor.has(PDFName.of(k)))) return null;
  const encodingValue = get(context, fontDict, 'Encoding');
  const encoding = nameOf(encodingValue);
  const encodingStream = encodingValue instanceof PDFRawStream ? encodingValue : null;
  const ordering = textOf(get(context, get(context, cidFont, 'CIDSystemInfo'), 'Ordering'));
  const japanese = ordering === 'Japan1' || (encoding && JAPANESE_CMAPS.has(encoding));
  if (!japanese) return null;
  // 決まった名前の CMap は、PDF.js の cmaps にあるもの（と Identity）だけ扱う
  if (encoding && !encoding.startsWith('Identity-') && !JAPANESE_CMAPS.has(encoding)) return null;
  if (!encoding && !encodingStream) return null;
  let vertical = encoding ? /-V$/.test(encoding) : false;
  if (encodingStream) {
    const wmode = encodingStream.dict.get(PDFName.of('WMode'));
    vertical = wmode instanceof PDFNumber && wmode.asNumber() === 1;
  }
  return {
    name: fontName(get(context, fontDict, 'BaseFont')) || fontName(get(context, cidFont, 'BaseFont')),
    encoding,
    encodingStream,
    vertical,
    cidFont,
  };
}

/**
 * PDFの中で、埋め込まれていない日本語のフォントで書かれた文字を集める。
 * ページの中身・フォーム（XObject）・注釈の見た目の中を調べる。
 * @param {import('pdf-lib').PDFDocument} pdf
 * @returns {{ fonts: Map<PDFDict, {info: object, strings: Set<string>}>, pages: number[] }}
 *   strings：そのフォントで書かれた文字列（バイトを1文字ずつの文字にしたもの）。pages：そういう文字があるページ（0から）
 */
export function scanMissingFonts(pdf) {
  const { context } = pdf;
  const fonts = new Map();
  const checked = new Map(); // フォントの辞書 → 情報（違えば null）
  const visitedForms = new Set();
  const formFound = new Map(); // フォーム → 中にそういう文字があったか
  const pages = [];

  const infoOf = (dict) => {
    if (!checked.has(dict)) {
      let info = null;
      try {
        info = missingFontInfo(dict, context);
      } catch (error) {
        console.warn('フォントを調べられませんでした', error);
      }
      checked.set(dict, info);
    }
    return checked.get(dict);
  };

  // 1つの中身（コンテンツストリーム）を調べる。見つけたら true
  const walk = (bytes, resources, depth) => {
    if (!(resources instanceof PDFDict)) return false;
    const fontRes = get(context, resources, 'Font');
    const xobjects = get(context, resources, 'XObject');
    let ops;
    try {
      ops = parseContent(bytes);
    } catch (error) {
      console.warn('ページの中身を読めませんでした', error);
      return false;
    }
    let found = false;
    let current = null; // { dict, info } 今の文字のフォント
    const stack = [];
    const add = (str) => {
      if (!current?.info || !str?.str) return;
      let entry = fonts.get(current.dict);
      if (!entry) {
        entry = { info: current.info, strings: new Set() };
        fonts.set(current.dict, entry);
      }
      entry.strings.add(String.fromCharCode(...str.str));
      found = true;
    };
    for (const { op, args } of ops) {
      switch (op) {
        case 'q':
          stack.push(current);
          break;
        case 'Q':
          if (stack.length) current = stack.pop();
          break;
        case 'Tf': {
          const name = args[0]?.name;
          const dict = name ? get(context, fontRes, name) : null;
          current = dict instanceof PDFDict ? { dict, info: infoOf(dict) } : null;
          break;
        }
        case 'Tj':
        case "'":
          add(args[0]);
          break;
        case '"':
          add(args[2]);
          break;
        case 'TJ':
          if (Array.isArray(args[0])) for (const item of args[0]) if (item?.str) add(item);
          break;
        case 'Do': {
          if (depth >= MAX_FORM_DEPTH) break;
          const ref = xobjects instanceof PDFDict ? xobjects.get(PDFName.of(args[0]?.name ?? '')) : null;
          const stream = lookup(context, ref);
          if (!stream?.dict || nameOf(stream.dict.get(PDFName.of('Subtype'))) !== 'Form') break;
          const key = ref instanceof PDFRef ? ref : stream;
          // 同じフォームは1回だけ調べる（ただし、見つかったかどうかはページごとに知りたいので覚えておく）
          if (visitedForms.has(key)) {
            if (formFound.get(key)) found = true;
            break;
          }
          visitedForms.add(key);
          const inner = walk(streamBytes(stream), get(context, stream.dict, 'Resources') ?? resources, depth + 1);
          formFound.set(key, inner);
          if (inner) found = true;
          break;
        }
        default:
      }
    }
    return found;
  };

  pdf.getPages().forEach((page, index) => {
    let found = false;
    try {
      const resources = lookup(context, page.node.Resources());
      found = walk(pageContentBytes(page), resources, 0);
      // 注釈の見た目（フォームの入力欄の文字など）
      const annots = lookup(context, page.node.get(PDFName.of('Annots')));
      if (annots instanceof PDFArray) {
        for (const a of annots.asArray()) {
          const ap = get(context, lookup(context, a), 'AP');
          const normal = get(context, ap, 'N');
          // 見た目が状態ごと（オン・オフなど）に分かれていれば、その中身を全部
          const streams = normal instanceof PDFDict ? normal.entries().map(([, v]) => lookup(context, v)) : [normal];
          for (const s of streams) {
            if (!s?.dict) continue;
            if (walk(streamBytes(s), get(context, s.dict, 'Resources'), 1)) found = true;
          }
        }
      }
    } catch (error) {
      console.warn('ページのフォントを調べられませんでした', error);
    }
    if (found) pages.push(index);
  });
  return { fonts, pages };
}

/** 埋め込まれていない日本語の文字があるページ（0から） */
export function pagesWithMissingFonts(pdf) {
  return scanMissingFonts(pdf).pages;
}

// ---------------------------------------------------------------- 文字の番号

/** PDFの中に書かれた CMap（文字）から、文字の区切り（codespacerange）と CID の対応を読む */
function parseTextCMap(text) {
  const codespace = [];
  const cids = new Map();
  const hex = (h) => parseInt(h, 16);
  for (const block of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) codespace.push({ size: m[1].length / 2, low: hex(m[1]), high: hex(m[2]) });
  }
  for (const block of text.matchAll(/begincidrange([\s\S]*?)endcidrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(\d+)/g)) {
      const low = hex(m[1]);
      const high = hex(m[2]);
      if (high - low > 70000) continue;
      for (let c = low; c <= high; c++) cids.set(c, Number(m[3]) + (c - low));
    }
  }
  for (const block of text.matchAll(/begincidchar([\s\S]*?)endcidchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*(\d+)/g)) cids.set(hex(m[1]), Number(m[2]));
  }
  const wmode = /\/WMode\s+(\d)/.exec(text);
  return { codespace, cids, vertical: wmode?.[1] === '1' };
}

/** 文字列（バイト）を、codespacerange に合わせて文字の番号に区切る */
function splitCodes(bytes, codespace) {
  const codes = [];
  for (let i = 0; i < bytes.length; ) {
    let matched = 0;
    for (let len = 1; len <= 4 && !matched; len++) {
      if (i + len > bytes.length) break;
      let v = 0;
      for (let k = 0; k < len; k++) v = v * 256 + bytes[i + k];
      if (codespace.some((r) => r.size === len && v >= r.low && v <= r.high)) {
        codes.push({ code: v, size: len });
        matched = len;
      }
    }
    if (!matched) {
      const len = Math.min(2, bytes.length - i);
      codes.push({ code: len === 2 ? bytes[i] * 256 + bytes[i + 1] : bytes[i], size: len });
      matched = len;
    }
    i += matched;
  }
  return codes;
}

/** 文字の番号（UTF-16 のバイト）を文字にする（Uni…-UCS2 / UTF16 の CMap で、対応表に文字がないとき） */
function utf16Code(code, size) {
  if (size === 2) return String.fromCharCode(code);
  if (size === 4) return String.fromCharCode(code >>> 16, code & 0xffff);
  return null;
}

/** フォントの名前から、明朝とゴシックのどちらで代わりに描くかを決める（分からなければ明朝） */
export function substituteKey(name) {
  const n = name ?? '';
  // 角ゴ・丸ゴ・ゴシック・Sans、「KozGoPr6N」「ShinGoPro」「HeiseiKakuGo-W5」のような Go（大文字の G）
  return /goth|kaku|maru|sans|gtc|jun\d|ゴシック|ｺﾞｼｯｸ/i.test(n) || /Go(?=Pr\d|Std|Pro|W\d|[-_ ,]|$)/.test(n) ? 'gothic' : 'mincho';
}

const hex = (n, size) => `<${n.toString(16).padStart(size * 2, '0')}>`;
const utf16Hex = (s) => `<${Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, '0')).join('')}>`;

/** CMap の文字（100件ごとに区切る） */
function cmapText({ name, vertical, codespace, entries, kind }) {
  const lines = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (' + (kind === 'cid' ? 'Japan1) /Supplement 6' : 'UCS) /Supplement 0') + ' >> def',
    `/CMapName /${name} def`,
    '/CMapType ' + (kind === 'cid' ? 1 : 2) + ' def',
  ];
  if (kind === 'cid') lines.push(`/WMode ${vertical ? 1 : 0} def`);
  for (let i = 0; i < codespace.length; i += 100) {
    const part = codespace.slice(i, i + 100);
    lines.push(`${part.length} begincodespacerange`, ...part.map((r) => `${hex(r.low, r.size)} ${hex(r.high, r.size)}`), 'endcodespacerange');
  }
  const begin = kind === 'cid' ? 'cidchar' : 'bfchar';
  for (let i = 0; i < entries.length; i += 100) {
    const part = entries.slice(i, i + 100);
    lines.push(`${part.length} begin${begin}`, ...part.map((e) => `${hex(e.code, e.size)} ${kind === 'cid' ? e.cid : utf16Hex(e.text)}`), `end${begin}`);
  }
  lines.push('endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end');
  return new TextEncoder().encode(lines.join('\n'));
}

/** 使っている codespacerange だけにする（決まった CMap の codespace は大きく重なることもあるので、そのまま全部書く） */
function usedCodespace(codespace, entries) {
  const used = codespace.filter((r) => entries.some((e) => e.size === r.size && e.code >= r.low && e.code <= r.high));
  return used.length ? used : codespace;
}

async function collect(stream) {
  const parts = [];
  await new Promise((resolve, reject) => {
    stream.on('data', (d) => parts.push(d));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  const size = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const TAG_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
function subsetTag(n) {
  let s = '';
  for (let i = 0; i < 3; i++) {
    s = TAG_LETTERS[n % 26] + s;
    n = Math.floor(n / 26);
  }
  return `RPD${s}`;
}

/**
 * 埋め込まれていない日本語のフォントに、同梱のフォントから形を入れる（PDFを書き換える）。
 * @param {import('pdf-lib').PDFDocument} pdf
 * @param {object} options
 * @param {(name: string) => Promise<Uint8Array>} options.getCMap PDF.js の cmaps の bcmap ファイルの中身
 * @param {(key: 'mincho'|'gothic') => Promise<{bytes: Uint8Array, fontkit: object}>} options.getFont
 * @returns {Promise<{ fonts: Array<{name: string, key: string, glyphs: number}>, failed: string[] }>}
 */
export async function embedMissingFonts(pdf, { getCMap, getFont }) {
  const { context } = pdf;
  const { fonts } = scanMissingFonts(pdf);
  const result = { fonts: [], failed: [] };
  if (fonts.size === 0) return result;

  const cmapCache = new Map();
  const cmap = (name) => {
    if (!cmapCache.has(name)) cmapCache.set(name, loadCMap(name, getCMap));
    return cmapCache.get(name);
  };
  const faceCache = new Map();
  const face = (key) => {
    if (!faceCache.has(key)) {
      faceCache.set(
        key,
        (async () => {
          let data;
          try {
            data = await getFont(key);
          } catch (error) {
            if (key === 'gothic') throw error;
            console.warn('明朝のフォントを読み込めなかったので、ゴシックを使います', error);
            return face('gothic');
          }
          return { key, font: data.fontkit.create(data.bytes) };
        })(),
      );
    }
    return faceCache.get(key);
  };
  let toUnicode;
  try {
    toUnicode = (await cmap('Adobe-Japan1-UCS2')).unicode;
  } catch (error) {
    console.warn('文字の対応表を読み込めませんでした', error);
    result.failed.push(...[...fonts.values()].map((f) => f.info.name));
    return result;
  }

  let count = 0;
  for (const [fontDict, { info, strings }] of fonts) {
    try {
      // 文字の番号 → CID
      let codespace;
      let cidOf;
      if (info.encodingStream) {
        const parsed = parseTextCMap(String.fromCharCode(...streamBytes(info.encodingStream)));
        codespace = parsed.codespace.length ? parsed.codespace : [{ size: 2, low: 0, high: 0xffff }];
        cidOf = (code) => parsed.cids.get(code);
      } else if (info.encoding.startsWith('Identity-')) {
        codespace = [{ size: 2, low: 0, high: 0xffff }];
        cidOf = (code) => code;
      } else {
        const map = await cmap(info.encoding);
        codespace = map.codespace;
        cidOf = (code) => map.cids.get(code);
      }
      const unicodeCodes = info.encoding && /^Uni.*-(UCS2|UTF16)-/.test(info.encoding);

      // 使われている文字
      const used = new Map(); // code → { code, size, cid, text }
      for (const s of strings) {
        const bytes = Uint8Array.from(s, (c) => c.charCodeAt(0));
        for (const { code, size } of splitCodes(bytes, codespace)) {
          if (used.has(code)) continue;
          const cid = cidOf(code);
          if (cid == null) continue;
          const text = toUnicode.get(cid) ?? (unicodeCodes ? utf16Code(code, size) : null);
          used.set(code, { code, size, cid, text });
        }
      }
      if (used.size === 0) continue;

      const { key, font } = await face(substituteKey(info.name));
      // CID → 新しいフォントの文字の形
      const subset = font.createSubset();
      const gidOfCid = new Map();
      for (const e of used.values()) {
        if (gidOfCid.has(e.cid) || !e.text) continue;
        let glyph;
        if (info.vertical) glyph = font.layout(e.text, ['vert']).glyphs[0];
        else glyph = font.glyphForCodePoint(e.text.codePointAt(0));
        if (!glyph || glyph.id === 0) continue;
        gidOfCid.set(e.cid, subset.includeGlyph(glyph));
      }
      if (gidOfCid.size === 0) continue;
      const fontBytes = await collect(subset.encodeStream());

      const maxCid = Math.max(...gidOfCid.keys());
      const cidToGid = new Uint8Array((maxCid + 1) * 2);
      for (const [cid, gid] of gidOfCid) {
        cidToGid[cid * 2] = gid >> 8;
        cidToGid[cid * 2 + 1] = gid & 0xff;
      }

      const tag = subsetTag(count++);
      const baseName = `${tag}+${font.postscriptName ?? (key === 'gothic' ? 'BIZUDGothic-Regular' : 'BIZUDMincho-Regular')}`;
      const scale = 1000 / font.unitsPerEm;
      const oldDescriptor = get(context, info.cidFont, 'FontDescriptor');
      const flags = get(context, oldDescriptor, 'Flags');
      const fontFile = context.flateStream(fontBytes, { Length1: fontBytes.length });
      const descriptor = context.obj({
        Type: 'FontDescriptor',
        FontName: baseName,
        Flags: flags instanceof PDFNumber ? flags.asNumber() : 4,
        FontBBox: [font.bbox.minX, font.bbox.minY, font.bbox.maxX, font.bbox.maxY].map((v) => Math.round(v * scale)),
        ItalicAngle: 0,
        Ascent: Math.round(font.ascent * scale),
        Descent: Math.round(font.descent * scale),
        CapHeight: Math.round((font.capHeight || font.ascent) * scale),
        StemV: 80,
        FontFile2: context.register(fontFile),
      });
      const cidFont = context.obj({
        Type: 'Font',
        Subtype: 'CIDFontType2',
        BaseFont: baseName,
        FontDescriptor: context.register(descriptor),
        CIDToGIDMap: context.register(context.flateStream(cidToGid)),
      });
      const systemInfo = info.cidFont.get(PDFName.of('CIDSystemInfo'));
      cidFont.set(PDFName.of('CIDSystemInfo'), systemInfo ?? context.obj({ Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Japan1'), Supplement: 6 }));
      // 文字の幅（横書き・縦書き）は元のまま
      for (const k of ['DW', 'W', 'DW2', 'W2']) {
        const v = info.cidFont.get(PDFName.of(k));
        if (v !== undefined) cidFont.set(PDFName.of(k), v);
      }

      const entries = [...used.values()].sort((a, b) => a.code - b.code);
      fontDict.set(PDFName.of('BaseFont'), PDFName.of(baseName));
      fontDict.set(PDFName.of('DescendantFonts'), context.obj([context.register(cidFont)]));
      // 決まった名前の CMap は、使っている文字の分だけ PDF の中に書く（Identity と、もともと中にあるものはそのまま）
      if (info.encoding && !info.encoding.startsWith('Identity-')) {
        const name = `RelaPDF-${info.encoding}`;
        const stream = context.flateStream(
          cmapText({ name, vertical: info.vertical, codespace: usedCodespace(codespace, entries), entries, kind: 'cid' }),
          {
            Type: 'CMap',
            CMapName: name,
            CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Japan1'), Supplement: 6 },
            WMode: info.vertical ? 1 : 0,
          },
        );
        fontDict.set(PDFName.of('Encoding'), context.register(stream));
      }
      // 検索・コピーのための、文字の対応表
      if (!fontDict.has(PDFName.of('ToUnicode'))) {
        const withText = entries.filter((e) => e.text);
        if (withText.length) {
          const stream = context.flateStream(
            cmapText({ name: 'RelaPDF-UCS', codespace: usedCodespace(codespace, withText), entries: withText, kind: 'unicode' }),
          );
          fontDict.set(PDFName.of('ToUnicode'), context.register(stream));
        }
      }
      result.fonts.push({ name: info.name, key, glyphs: gidOfCid.size });
    } catch (error) {
      console.warn('文字の形を入れられませんでした', info.name, error);
      result.failed.push(info.name);
    }
  }
  return result;
}
