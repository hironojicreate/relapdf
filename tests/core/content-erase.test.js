import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import fontkit from '../../vendor/fontkit/fontkit.mjs';
import * as pdfjs from '../../vendor/pdfjs/pdf.min.mjs';
import { PDFDocument, StandardFonts, rgb } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { eraseInContent, eraseOnPage, parseContent, viewRectToPageRect } from '../../src/core/content-erase.js';
import { addSource, appendSourcePages, createDocument, duplicatePages, setAnnotations } from '../../src/core/page-list.js';
import { exportPdf } from '../../src/core/pdf-export.js';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const fontBytes = new Uint8Array(await readFile(new URL('../../vendor/fonts/BIZUDGothic-Regular.ttf', import.meta.url)));
const png = new Uint8Array(await readFile(new URL('../fixtures/photo-landscape.png', import.meta.url)));

/** PDF.js で読んだ1ページの文字（行ごと。x は行の始まり） */
async function textItems(bytes, pageIndex = 0) {
  const task = pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl: new URL('../../vendor/pdfjs/standard_fonts/', import.meta.url).pathname });
  const pdf = await task.promise;
  try {
    const page = await pdf.getPage(pageIndex + 1);
    const items = (await page.getTextContent()).items.filter((i) => i.str.trim());
    return items.map((i) => ({ text: i.str, x: Math.round(i.transform[4]), y: Math.round(i.transform[5]) }));
  } finally {
    await task.destroy();
  }
}
const allText = (items) => items.map((i) => i.text).join('|');

/** 日本語と英語の文字と画像のあるPDF（A4縦） */
async function samplePdf() {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const jp = await pdf.embedFont(fontBytes, { subset: true });
  const helvetica = await pdf.embedFont(StandardFonts.Helvetica);
  const image = await pdf.embedPng(png);
  const page = pdf.addPage([595, 842]);
  page.drawRectangle({ x: 50, y: 690, width: 400, height: 30, color: rgb(0.8, 0.9, 1) });
  page.drawText('お支払い期限：12月31日です', { x: 60, y: 700, size: 14, font: jp });
  page.drawText('Total 12000 yen', { x: 60, y: 650, size: 12, font: helvetica });
  page.drawText('残す行', { x: 60, y: 600, size: 14, font: jp });
  page.drawImage(image, { x: 300, y: 400, width: 200, height: 150 });
  return pdf.save();
}

test('命令を読む：文字列のエスケープ・16進・配列・インライン画像', () => {
  const src = new TextEncoder().encode('q 1 0 0 1 10 20 cm BT /F1 12 Tf (a\\(b\\)\\101) Tj [<0041> -200 (c)] TJ ET BI /W 2 /H 1 /BPC 8 /CS /G ID \x01\x02 EI Q');
  const ops = parseContent(src);
  assert.deepEqual(
    ops.map((o) => o.op),
    ['q', 'cm', 'BT', 'Tf', 'Tj', 'TJ', 'ET', 'BI', 'Q'],
  );
  assert.deepEqual([...ops[4].args[0].str], [...new TextEncoder().encode('a(b)A')]);
  assert.equal(ops[5].args[0].length, 3);
  assert.equal(ops[5].args[0][1], -200);
  assert.equal(new TextDecoder().decode(src.subarray(ops[1].start, ops[1].end)), '1 0 0 1 10 20 cm');
});

test('範囲に入った文字だけを消し、後ろの文字の位置はずらさない（1文字の幅だけ空けて進む）', () => {
  // 1文字の幅が 500（1000分の1）の1バイトのフォント。12pt なら1文字 6pt
  const font = { split: (b) => Array.from(b, (c) => [c, 1]), width: () => 500, scale: 0.001, vertical: false, verticalAdvance: -1000, isSpace: (c) => c === 32 };
  const src = new TextEncoder().encode('BT /F1 12 Tf 100 700 Td (ABCDEF) Tj ET');
  // C と D（x = 112〜124）を消す
  const result = eraseInContent(src, { rects: [{ x0: 111, y0: 690, x1: 125, y1: 720 }], font: () => font, xobject: () => null });
  assert.equal(result.removedGlyphs, 2);
  const text = new TextDecoder().decode(result.bytes);
  assert.match(text, /\[<4142> -1000 <4546>\] TJ/);
});

test('文字の間隔（Tc）と横の伸び（Tz）があっても、消した文字の幅を正しく空ける', () => {
  const font = { split: (b) => Array.from(b, (c) => [c, 1]), width: () => 500, scale: 0.001, vertical: false, verticalAdvance: -1000, isSpace: () => false };
  const src = new TextEncoder().encode('BT /F1 10 Tf 2 Tc 50 Tz 0 0 Td (AB) Tj ET');
  // 1文字の進み = (0.5*10 + 2) * 0.5 = 3.5。A は x=0〜3.5 の真ん中より前
  const result = eraseInContent(src, { rects: [{ x0: -1, y0: -5, x1: 2, y1: 10 }], font: () => font, xobject: () => null });
  assert.equal(result.removedGlyphs, 1);
  // 空ける数 = -(3.5 * 1000) / (10 * 0.5) = -700
  assert.match(new TextDecoder().decode(result.bytes), /\[-700 <42>\] TJ/);
});

test('ページの中身から文字・画像を消す（日本語・英語・画像）。範囲の外の文字は残る', async () => {
  const pdf = await PDFDocument.load(await samplePdf());
  const page = pdf.getPage(0);
  // 「12月31日」のあたり（x = 60 + 7文字 * 14 = 158 から）と、画像
  const result = eraseOnPage(page, [
    { x0: 158, y0: 695, x1: 212, y1: 715 },
    { x0: 290, y0: 390, x1: 510, y1: 560 },
  ]);
  assert.equal(result.removedImages, 1);
  assert.ok(result.removedGlyphs >= 5, `消した文字の数: ${result.removedGlyphs}`);
  const items = await textItems(await pdf.save());
  const text = allText(items);
  assert.doesNotMatch(text, /12月31日/, '消した文字は、検索・コピーでも出てこない');
  assert.match(text, /お支払い期限：/);
  assert.match(text, /です/);
  assert.match(text, /Total 12000 yen/);
  assert.match(text, /残す行/);
  // 後ろの「です」の位置は変わらない（全角7文字・半角4文字・全角2文字のあと）
  const after = items.find((i) => i.text === 'です');
  assert.ok(after, '「です」は別の文字として残る');
  assert.equal(after.x, 60 + 14 * 9 + 7 * 4);
});

test('英語の1語だけ消す（標準フォント）', async () => {
  const pdf = await PDFDocument.load(await samplePdf());
  // Helvetica 12pt の「12000」は x = 60 + 「Total 」の幅（約 33pt）から
  eraseOnPage(pdf.getPage(0), [{ x0: 92, y0: 645, x1: 124, y1: 662 }]);
  const text = allText(await textItems(await pdf.save()));
  assert.doesNotMatch(text, /12000/);
  assert.match(text, /Total/);
  assert.match(text, /yen/);
});

test('フォーム（XObject）の中の文字も消す。元のフォームは変えない', async () => {
  const src = await PDFDocument.load(await samplePdf());
  const out = await PDFDocument.create();
  const [embedded] = await out.embedPdf(src, [0]);
  const a = out.addPage([595, 842]);
  a.drawPage(embedded, { x: 0, y: 0 });
  const b = out.addPage([595, 842]);
  b.drawPage(embedded, { x: 0, y: 0 });
  await out.flush(); // pdf-lib は、ページを写すフォームを保存のときに作るので、先に作っておく
  const result = eraseOnPage(a, [{ x0: 55, y0: 645, x1: 300, y1: 665 }]);
  assert.ok(result.removedGlyphs > 0);
  const bytes = await out.save();
  assert.doesNotMatch(allText(await textItems(bytes, 0)), /Total/);
  assert.match(allText(await textItems(bytes, 1)), /Total/, '同じフォームを使う別のページは変わらない');
});

test('画面の割合の四角を、ページの座標にする（PDFにもともと付いている回転も）', () => {
  const box = { x: 0, y: 0, width: 600, height: 800 };
  const round = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Math.round(v)]));
  assert.deepEqual(round(viewRectToPageRect({ x: 0.1, y: 0.1, w: 0.2, h: 0.1 }, box, 0)), { x0: 60, y0: 640, x1: 180, y1: 720 });
  // 90度（右回り）：見た目は横 800 × 縦 600。見た目の左上はページの左下で、見た目の下へ進むとページの右へ進む
  assert.deepEqual(round(viewRectToPageRect({ x: 0, y: 0, w: 0.25, h: 0.5 }, box, 90)), { x0: 0, y0: 0, x1: 300, y1: 200 });
});

test('書き出し：消しゴムと「文字を直す」で、元の文字を消して新しい文字を書く。複製したページは変わらない', async () => {
  const pdfBytes = await samplePdf();
  let doc = addSource(createDocument(), { id: 'pdf1', kind: 'pdf', pageCount: 1 });
  doc = appendSourcePages(doc, 'pdf1', { ids: ['a'] });
  doc = duplicatePages(doc, ['a']).doc;
  const W = 595;
  const H = 842;
  // 「Total 12000 yen」の行を直す（上から 842-662 = 180pt あたり）。残す行は消しゴムで消す
  doc = setAnnotations(doc, 'a', [
    {
      id: 't1',
      type: 'text',
      x: 60 / W,
      y: 178 / H,
      text: '合計 15,000円',
      size: 12 / W,
      color: 'blue',
      width: 200 / W,
      marker: 'yellow',
      erase: { x: 55 / W, y: 175 / H, w: 120 / W, h: 22 / H },
    },
    { id: 'e1', type: 'erase', x: 55 / W, y: 225 / H, w: 100 / W, h: 25 / H },
  ]);
  const erased = [];
  const bytes = await exportPdf(doc, {
    getSourceBytes: async () => pdfBytes,
    getImage: async () => null,
    getFont: async () => ({ bytes: fontBytes, fontkit }),
    onErase: (info) => erased.push(info),
  });
  assert.deepEqual(
    erased.map((e) => [e.id, e.removed > 0]),
    [
      ['t1', true],
      ['e1', true],
    ],
  );
  const first = allText(await textItems(bytes, 0));
  assert.doesNotMatch(first, /Total/);
  assert.doesNotMatch(first, /残す行/);
  assert.match(first, /合計 15,000円/);
  assert.match(first, /お支払い期限/);
  const second = allText(await textItems(bytes, 1));
  assert.match(second, /Total 12000 yen/, '複製したページは元のまま');
  assert.match(second, /残す行/);
});

test('書き出し：写真のページなど消せるものがない範囲は、白で塗って隠す', async () => {
  const jpg = new Uint8Array(await readFile(new URL('../fixtures/photo-landscape.jpg', import.meta.url)));
  let doc = addSource(createDocument(), { id: 'img', kind: 'image', width: 400, height: 300 });
  doc = appendSourcePages(doc, 'img', { ids: ['p'] });
  doc = setAnnotations(doc, 'p', [{ id: 'e', type: 'erase', x: 0.2, y: 0.2, w: 0.3, h: 0.1 }]);
  const erased = [];
  const bytes = await exportPdf(doc, {
    getSourceBytes: async () => null,
    getImage: async () => ({ bytes: jpg, format: 'jpeg', width: 400, height: 300 }),
    onErase: (info) => erased.push(info),
  });
  assert.deepEqual(erased, [{ pageId: 'p', id: 'e', removed: 0 }]);
  const pdf = await PDFDocument.load(bytes);
  assert.equal(pdf.getPageCount(), 1);
});
