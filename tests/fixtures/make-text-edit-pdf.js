// 「文字・画像の編集」のテスト用のPDFを作る（一度だけ実行して、できたファイルをリポジトリに入れる）
//   node tests/fixtures/make-text-edit-pdf.js
//
// A4縦1ページ。上から：
//   色の付いた帯の上に「お支払い期限：12月31日です」（BIZ UDゴシック 14pt、x=60, 文字の並ぶ線 y=700）
//   「Total 12000 yen」（Helvetica 12pt、y=650）
//   「残す行」（BIZ UDゴシック 14pt、y=600）
//   画像（x=300〜500, y=400〜550）
import { readFile, writeFile } from 'node:fs/promises';
import fontkit from '../../vendor/fontkit/fontkit.mjs';
import { PDFDocument, StandardFonts, rgb } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

const read = async (path) => new Uint8Array(await readFile(new URL(path, import.meta.url)));
const pdf = await PDFDocument.create();
pdf.registerFontkit(fontkit);
const jp = await pdf.embedFont(await read('../../vendor/fonts/BIZUDGothic-Regular.ttf'), { subset: true });
const helvetica = await pdf.embedFont(StandardFonts.Helvetica);
const image = await pdf.embedPng(await read('./photo-landscape.png'));
const page = pdf.addPage([595, 842]);
page.drawRectangle({ x: 50, y: 690, width: 400, height: 30, color: rgb(0.8, 0.9, 1) });
page.drawText('お支払い期限：12月31日です', { x: 60, y: 700, size: 14, font: jp });
page.drawText('Total 12000 yen', { x: 60, y: 650, size: 12, font: helvetica });
page.drawText('残す行', { x: 60, y: 600, size: 14, font: jp });
page.drawImage(image, { x: 300, y: 400, width: 200, height: 150 });
await writeFile(new URL('./text-edit.pdf', import.meta.url), await pdf.save({ useObjectStreams: false }));
