import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import fontkit from '../../vendor/fontkit/fontkit.mjs';
import * as pdfjs from '../../vendor/pdfjs/pdf.min.mjs';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { addSource, appendSourcePages, createDocument } from '../../src/core/page-list.js';
import { exportPdf, inspectPdf } from '../../src/core/pdf-export.js';
import { loadCMap } from '../../src/core/bcmap.js';
import { substituteKey } from '../../src/core/missing-fonts.js';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const fixture = (name) => readFile(new URL(`../fixtures/${name}`, import.meta.url)).then((b) => new Uint8Array(b));
const getCMap = async (name) => new Uint8Array(await readFile(new URL(`../../vendor/pdfjs/cmaps/${name}.bcmap`, import.meta.url)));
const FONT_FILES = { gothic: '../../vendor/fonts/BIZUDGothic-Regular.ttf', mincho: '../../vendor/fonts-extra/BIZUDMincho-Regular.ttf' };
const getFont = async (key = 'gothic') => ({ bytes: new Uint8Array(await readFile(new URL(FONT_FILES[key], import.meta.url))), fontkit });

async function exportFixture(extra = {}) {
  const bytes = await fixture('missing-font.pdf');
  let doc = createDocument();
  doc = addSource(doc, { id: 'm', kind: 'pdf', pageCount: 4 });
  doc = appendSourcePages(doc, 'm', { ids: ['p1', 'p2', 'p3', 'p4'] });
  let result = null;
  const out = await exportPdf(doc, {
    getSourceBytes: async () => bytes,
    getFont,
    date: new Date('2026-12-13T00:00:00Z'),
    fixFonts: { getCMap, onResult: (r) => (result = r) },
    ...extra,
  });
  return { out, result };
}

/** 書き出したPDFの、Type0 フォントの辞書（ページの順） */
function type0Fonts(pdf) {
  const { context } = pdf;
  const fonts = [];
  for (const [, obj] of context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.get(PDFName.of('Subtype')) === PDFName.of('Type0')) fonts.push(obj);
  }
  return fonts;
}

const descendantOf = (pdf, font) => pdf.context.lookup(pdf.context.lookup(font.get(PDFName.of('DescendantFonts'))).get(0));

async function pageTexts(bytes) {
  const task = pdfjs.getDocument({
    data: bytes.slice(),
    cMapUrl: new URL('../../vendor/pdfjs/cmaps/', import.meta.url).pathname,
    cMapPacked: true,
    standardFontDataUrl: new URL('../../vendor/pdfjs/standard_fonts/', import.meta.url).pathname,
  });
  const pdf = await task.promise;
  const texts = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const content = await (await pdf.getPage(i)).getTextContent();
    texts.push(content.items.map((item) => item.str).join(''));
  }
  await task.destroy();
  return texts;
}

test('PDF.js の bcmap を読める（usecmap でつながった親も読む）', async () => {
  const h = await loadCMap('UniJIS-UCS2-H', getCMap);
  const v = await loadCMap('UniJIS-UCS2-V', getCMap);
  assert.equal(h.vertical, false);
  assert.equal(v.vertical, true);
  assert.equal(h.cids.get(0x3042), 843, 'あ');
  assert.equal(h.cids.get(0x3001), 634, '、（横書き）');
  assert.equal(v.cids.get(0x3001), 7887, '、（縦書き）');
  assert.equal(v.cids.get(0x6f22), 1533, '漢（縦書きでも同じ）');
  const sjis = await loadCMap('90ms-RKSJ-H', getCMap);
  assert.equal(sjis.cids.get(0x82a0), 843, 'Shift_JIS の あ');
  assert.ok(sjis.codespace.some((r) => r.size === 1) && sjis.codespace.some((r) => r.size === 2));
  const unicode = (await loadCMap('Adobe-Japan1-UCS2', getCMap)).unicode;
  assert.equal(unicode.get(843), 'あ');
  assert.equal(unicode.get(34), 'A');
  assert.equal(unicode.get(7891), 'ー', '縦書きの ー の CID も、文字は ー');
});

test('文字の形が入っていない日本語の文字があるページを調べられる', async () => {
  const info = await inspectPdf(await fixture('missing-font.pdf'));
  assert.deepEqual(info.missingFontPages, [0, 1, 2], '4ページ目（英語だけ）は対象外。2ページ目はフォームの中');
});

test('フォントの名前から、明朝とゴシックのどちらで代わりに描くかを決める', () => {
  for (const name of ['Ryumin-Light', 'HeiseiMin-W3', 'KozMinPr6N-Regular', 'ＭＳ 明朝', 'MS-Mincho', 'KyoukashoICA-Medium']) assert.equal(substituteKey(name), 'mincho', name);
  for (const name of ['GothicBBB-Medium', 'HeiseiKakuGo-W5', 'KozGoPr6N-Medium', 'ＭＳ ゴシック', 'MS-Gothic', 'ShinGoPro-Regular', 'Jun101-Light,MaruGo']) {
    assert.equal(substituteKey(name), 'gothic', name);
  }
});

test('書き出すとき、文字の形が入っていないフォントに形を入れる（縦書き・Shift_JIS・Identity-V・フォームの中）', async () => {
  const { out, result } = await exportFixture();
  assert.deepEqual(
    result.fonts.map((f) => [f.name, f.key]),
    [
      ['Ryumin-Light-UniJIS-UCS2-V', 'mincho'],
      ['GothicBBB-Medium-90ms-RKSJ-H', 'gothic'],
      ['KozMinPr6N-Regular-Identity-V', 'mincho'],
    ],
  );
  assert.deepEqual(result.failed, []);

  const pdf = await PDFDocument.load(out);
  const fonts = type0Fonts(pdf);
  for (const font of fonts) {
    const cidFont = descendantOf(pdf, font);
    const descriptor = pdf.context.lookup(cidFont.get(PDFName.of('FontDescriptor')));
    assert.ok(descriptor.get(PDFName.of('FontFile2')), `${font.get(PDFName.of('BaseFont'))} に形が入っている`);
    assert.ok(font.get(PDFName.of('ToUnicode')), '検索・コピーのための対応表');
  }
  // 決まった名前の CMap は、PDFの中に書く（Identity-V はそのまま）
  const encodings = fonts.map((f) => {
    const e = f.get(PDFName.of('Encoding'));
    return e instanceof PDFName ? e.decodeText() : pdf.context.lookup(e).dict.get(PDFName.of('CMapName')).decodeText();
  });
  assert.ok(encodings.includes('RelaPDF-UniJIS-UCS2-V'));
  assert.ok(encodings.includes('RelaPDF-90ms-RKSJ-H'));
  assert.ok(encodings.includes('Identity-V'));
  // 文字の幅は元のまま
  const ryumin = fonts.find((f) => /UniJIS/.test(encodings[fonts.indexOf(f)]));
  assert.ok(descendantOf(pdf, ryumin).get(PDFName.of('W')) instanceof PDFArray);

  // 文字として読める（PDF.js）
  const texts = await pageTexts(out);
  assert.match(texts[0], /「国語」の教科書。/);
  assert.match(texts[0], /ルールを守ろう、ぁぃぅ/);
  assert.match(texts[1], /横書きの本文：ABC/);
  assert.match(texts[2], /あいう/);
});

test('縦書きのフォントでは、「ー」などを縦書き用の形にする', async () => {
  const { out } = await exportFixture();
  const pdf = await PDFDocument.load(out);
  const font = type0Fonts(pdf).find((f) => {
    const e = f.get(PDFName.of('Encoding'));
    return e instanceof PDFName && e.decodeText() === 'Identity-V';
  });
  const cidFont = descendantOf(pdf, font);
  const map = decodePDFRawStream(pdf.context.lookup(cidFont.get(PDFName.of('CIDToGIDMap')))).decode();
  const fileStream = pdf.context.lookup(pdf.context.lookup(cidFont.get(PDFName.of('FontDescriptor'))).get(PDFName.of('FontFile2')));
  assert.ok(fileStream instanceof PDFRawStream);
  const face = fontkit.create(decodePDFRawStream(fileStream).decode());
  const glyphOf = (cid) => face.getGlyph((map[cid * 2] << 8) | map[cid * 2 + 1]);
  // ー（CID 7891）は縦長の線、あ（843）はふつうの形
  const bar = glyphOf(7891).bbox;
  assert.ok(bar.maxY - bar.minY > (bar.maxX - bar.minX) * 3, '縦書きの ー は縦に長い');
  assert.ok(glyphOf(843).id > 0);
});

test('明朝のフォントを読み込めなければ、ゴシックで形を入れる', async () => {
  const { result } = await exportFixture({
    getFont: async (key) => {
      if (key === 'mincho') throw new Error('オフライン');
      return getFont(key);
    },
  });
  assert.deepEqual(
    result.fonts.map((f) => f.key),
    ['gothic', 'gothic', 'gothic'],
  );
});

test('fixFonts を渡さなければ、フォントはそのまま', async () => {
  const { out } = await exportFixture({ fixFonts: undefined });
  const pdf = await PDFDocument.load(out);
  const ryumin = type0Fonts(pdf).find((f) => /Ryumin/.test(f.get(PDFName.of('BaseFont')).decodeText()));
  const descriptor = pdf.context.lookup(descendantOf(pdf, ryumin).get(PDFName.of('FontDescriptor')));
  assert.equal(descriptor.get(PDFName.of('FontFile2')), undefined);
});
