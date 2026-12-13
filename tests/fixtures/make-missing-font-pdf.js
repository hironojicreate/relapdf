// 「文字の形が入っていない日本語のフォント」を使ったテスト用のPDFを作る（一度だけ実行して、できたファイルをリポジトリに入れる）
//   node tests/fixtures/make-missing-font-pdf.js
//
// 教科書などのPDFのように、本文のフォントを埋め込まず、名前（Ryumin-Light など）と決まった CMap だけを書いている。
// 代わりのフォントを持たないアプリでは、本文だけが消えて、埋め込んであるルビだけが見える。
//   1ページ目：縦書きの本文（Ryumin-Light・UniJIS-UCS2-V）と、埋め込んだルビ（BIZ UDゴシック）
//   2ページ目：横書き（GothicBBB-Medium・90ms-RKSJ-H、Shift_JIS）。フォーム（XObject）の中に書く
//   3ページ目：縦書き（Identity-V。文字の番号がそのまま Adobe-Japan1 の CID）
//   4ページ目：英語だけ（Helvetica。対象外）
import { readFile, writeFile } from 'node:fs/promises';
import fontkit from '../../vendor/fontkit/fontkit.mjs';
import { PDFDocument, PDFName, PDFString, StandardFonts } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

const pdf = await PDFDocument.create();
pdf.registerFontkit(fontkit);
const ctx = pdf.context;
const ruby = await pdf.embedFont(new Uint8Array(await readFile(new URL('../../vendor/fonts/BIZUDGothic-Regular.ttf', import.meta.url))), { subset: true });
const helvetica = await pdf.embedFont(StandardFonts.Helvetica);

/** 埋め込まない CID フォント */
function cidFont(baseFont, encoding, { flags = 6 } = {}) {
  const descriptor = ctx.obj({
    Type: 'FontDescriptor',
    FontName: baseFont,
    Flags: flags,
    FontBBox: [-170, -331, 1024, 903],
    ItalicAngle: 0,
    Ascent: 752,
    Descent: -271,
    CapHeight: 737,
    StemV: 58,
  });
  const descendant = ctx.obj({
    Type: 'Font',
    Subtype: 'CIDFontType0',
    BaseFont: baseFont,
    CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Japan1'), Supplement: 2 },
    FontDescriptor: ctx.register(descriptor),
    DW: 1000,
    W: [1, 95, 500, 231, 632, 500],
  });
  return ctx.register(
    ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: `${baseFont}-${encoding}`, Encoding: encoding, DescendantFonts: [ctx.register(descendant)] }),
  );
}

const utf16 = (s) => Array.from(s, (c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
const sjis = (s) => {
  // Shift_JIS（テストに使う文字だけ）
  const table = { 横: '89a1', 書: '8f91', き: '82ab', の: '82cc', 本: '967b', 文: '95b6', '：': '8146', 国: '8d91', 語: '8cea' };
  return Array.from(s, (c) => table[c] ?? c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
};

// 1ページ目：縦書き
{
  const page = pdf.addPage([595, 842]);
  const body = cidFont('Ryumin-Light', 'UniJIS-UCS2-V');
  page.node.setFontDictionary(PDFName.of('F1'), body);
  const lines = ['「国語」の教科書。', 'ルールを守ろう、ぁぃぅ', '雲のほそくたなびきたる'];
  let ops = '';
  lines.forEach((line, i) => {
    ops += `BT /F1 20 Tf 1 0 0 1 ${480 - i * 44} 760 Tm <${utf16(line)}> Tj ET\n`;
  });
  page.drawText('ルビ', { x: 504, y: 770, size: 8, font: ruby });
  page.drawText('こくご', { x: 504, y: 730, size: 8, font: ruby });
  page.node.addContentStream(ctx.register(ctx.stream(ops, {})));
}

// 2ページ目：横書き（Shift_JIS）を、フォームの中に書く
{
  const page = pdf.addPage([595, 842]);
  const font = cidFont('GothicBBB-Medium', '90ms-RKSJ-H', { flags: 4 });
  const form = ctx.register(
    ctx.stream(`BT /G1 18 Tf 60 700 Td <${sjis('横書きの本文：ABC')}> Tj ET`, {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 595, 842],
      Resources: { Font: { G1: font } },
    }),
  );
  page.node.setXObject(PDFName.of('X1'), form);
  page.node.addContentStream(ctx.register(ctx.stream('q /X1 Do Q', {})));
}

// 3ページ目：Identity-V（Adobe-Japan1 の CID を直接書く）
{
  const page = pdf.addPage([595, 842]);
  const font = cidFont('KozMinPr6N-Regular', 'Identity-V');
  page.node.setFontDictionary(PDFName.of('F3'), font);
  // あ=843、い=845、う=847、ー（縦）=7891、。（縦）=7888
  const cids = [843, 845, 847, 7891, 7888].map((c) => c.toString(16).padStart(4, '0')).join('');
  page.node.addContentStream(ctx.register(ctx.stream(`BT /F3 24 Tf 1 0 0 1 300 760 Tm <${cids}> Tj ET`, {})));
}

// 4ページ目：英語だけ
{
  const page = pdf.addPage([595, 842]);
  page.drawText('English only', { x: 60, y: 760, size: 20, font: helvetica });
}

await writeFile(new URL('./missing-font.pdf', import.meta.url), await pdf.save({ useObjectStreams: false }));
