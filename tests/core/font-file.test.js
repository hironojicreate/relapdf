import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import fontkit from '../../vendor/fontkit/fontkit.mjs';
import { PDFDocument, PDFName } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { InvalidFontError, extractFont, inspectFontFile } from '../../src/core/font-file.js';
import { normalizeAnnotation } from '../../src/core/annotations.js';
import { addSource, appendSourcePages, createDocument, setAnnotations } from '../../src/core/page-list.js';
import { exportPdf } from '../../src/core/pdf-export.js';

const read = async (path) => new Uint8Array(await readFile(new URL(path, import.meta.url)));

test('フォントのファイルを調べる：名前・形の種類・埋め込んでよいか', async () => {
  const [gothic] = inspectFontFile(await read('../../vendor/fonts/BIZUDGothic-Regular.ttf'));
  assert.deepEqual(gothic, { index: 0, name: 'BIZ UDGothic', outline: 'truetype', embeddable: true, subset: true });
  const [restricted] = inspectFontFile(await read('../fixtures/restricted.ttf'));
  assert.equal(restricted.embeddable, false, '埋め込み禁止の印があるフォントは使えない');
  assert.throws(() => inspectFontFile(new TextEncoder().encode('not a font file at all')), InvalidFontError);
  assert.throws(() => inspectFontFile(new TextEncoder().encode('wOFF0000000000000000')), /WOFF/);
});

test('まとめたファイル（.ttc）から、1つのフォントを取り出して使える', async () => {
  const ttc = await read('../fixtures/fonts-small.ttc');
  const list = inspectFontFile(ttc);
  assert.deepEqual(
    list.map((f) => f.name),
    ['BIZ UDGothic', 'BIZ UDMincho'],
  );
  const mincho = extractFont(ttc, 1);
  assert.deepEqual(
    inspectFontFile(mincho).map((f) => f.name),
    ['BIZ UDMincho'],
  );
  // 取り出したフォントは、pdf-lib で埋め込める
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(mincho, { subset: true });
  pdf.addPage().drawText('日本語', { x: 50, y: 50, size: 20, font });
  assert.ok((await pdf.save()).length > 1000);
  // まとめていないファイルは、そのまま
  const plain = await read('../fixtures/restricted.ttf');
  assert.equal(extractFont(plain), plain);
});

test('文字の注釈のフォント：ゴシックは持たない。おかしな値はエラー', () => {
  const base = { id: 'a', type: 'text', x: 0.1, y: 0.1, text: 'あ', size: 0.02, color: 'black' };
  assert.equal(normalizeAnnotation({ ...base, font: 'gothic' }).font, undefined);
  assert.equal(normalizeAnnotation({ ...base, font: 'mincho' }).font, 'mincho');
  assert.equal(normalizeAnnotation({ ...base, font: 'user:font_1' }).font, 'user:font_1');
  assert.throws(() => normalizeAnnotation({ ...base, font: 'comic' }), /フォントが不正です/);
});

test('書き出し：文字ごとに選んだフォントを埋め込む（同じフォントは1回だけ）', async () => {
  const pdfBytes = await read('../fixtures/sample-3pages.pdf');
  const gothic = await read('../../vendor/fonts/BIZUDGothic-Regular.ttf');
  const ttc = await read('../fixtures/fonts-small.ttc');
  let doc = addSource(createDocument(), { id: 'pdf1', kind: 'pdf', pageCount: 3 });
  doc = appendSourcePages(doc, 'pdf1', { ids: ['a', 'b', 'c'] });
  const text = (id, font) => ({ id, type: 'text', x: 0.1, y: 0.1, text: '日本語', size: 0.03, color: 'black', ...(font ? { font } : {}) });
  doc = setAnnotations(doc, 'a', [text('1'), text('2', 'mincho')]);
  doc = setAnnotations(doc, 'b', [text('3', 'user:x'), text('4', 'mincho')]);
  const calls = [];
  const bytes = await exportPdf(doc, {
    getSourceBytes: async () => pdfBytes,
    getImage: async () => null,
    getFont: async (key = 'gothic') => {
      calls.push(key);
      if (key === 'gothic') return { bytes: gothic, fontkit };
      // 明朝と読み込んだフォントの代わりに、小さなフォントを使う
      return { bytes: extractFont(ttc, key === 'mincho' ? 1 : 0), fontkit, subset: key === 'mincho' };
    },
  });
  assert.deepEqual(calls.sort(), ['gothic', 'mincho', 'user:x']);
  const pdf = await PDFDocument.load(bytes);
  const fontNames = (page) =>
    page.node
      .Resources()
      .lookup(PDFName.of('Font'))
      .entries()
      .map(([, ref]) => pdf.context.lookup(ref).get(PDFName.of('BaseFont')).decodeText())
      .filter((name) => name.includes('BIZ'))
      .map((name) => name.replace(/^.*\+/, '').replace(/-\d+$/, ''));
  assert.deepEqual(fontNames(pdf.getPage(0)).sort(), ['BIZUDGothic-Regular', 'BIZUDMincho-Regular']);
  // 2ページ目：読み込んだフォント（小さなゴシック）と明朝
  assert.deepEqual(fontNames(pdf.getPage(1)).sort(), ['BIZUDGothic-Regular', 'BIZUDMincho-Regular']);
});
