// しおり（ブックマーク）とリンクの入ったテスト用のPDFを作る（一度だけ実行して、できたファイルをリポジトリに入れる）
//   node tests/fixtures/make-outline-pdf.js
//
// 4ページ。しおり：
//   Chapter 1（1ページ目） └ Section 1.1（2ページ目）
//   Chapter 2（行き先なし。中の項目をまとめるだけ） └ Section 2.1（3ページ目。名前の付いた行き先 sec21）
//   Appendix（4ページ目。GoTo の動作）
// リンク：1ページ目に「3ページ目へ」と「https://example.com/」、2ページ目に「sec21 へ」（名前の付いた行き先）
import { writeFile } from 'node:fs/promises';
import { PDFDocument, PDFHexString, PDFName, PDFString, StandardFonts } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.Helvetica);
const pages = [1, 2, 3, 4].map((n) => {
  const page = pdf.addPage([595, 842]);
  page.drawText(`Page ${n}`, { x: 60, y: 760, size: 28, font });
  return page;
});
const ctx = pdf.context;
const dest = (i, top = 842) => ctx.obj([pages[i].ref, 'XYZ', 0, top, null]);

// 名前の付いた行き先
const names = ctx.obj({ Dests: ctx.obj({ Names: [PDFString.of('sec21'), dest(2, 700)] }) });
pdf.catalog.set(PDFName.of('Names'), ctx.register(names));

// しおり
const root = ctx.nextRef();
const [c1, s11, c2, s21, app] = [0, 1, 2, 3, 4].map(() => ctx.nextRef());
const title = (t) => PDFHexString.fromText(t);
ctx.assign(c1, ctx.obj({ Title: title('Chapter 1'), Parent: root, Next: c2, First: s11, Last: s11, Count: 1, Dest: dest(0) }));
ctx.assign(s11, ctx.obj({ Title: title('Section 1.1'), Parent: c1, Dest: dest(1, 500) }));
ctx.assign(c2, ctx.obj({ Title: title('Chapter 2'), Parent: root, Prev: c1, Next: app, First: s21, Last: s21, Count: 1 }));
ctx.assign(s21, ctx.obj({ Title: title('Section 2.1'), Parent: c2, Dest: PDFString.of('sec21') }));
ctx.assign(app, ctx.obj({ Title: title('Appendix'), Parent: root, Prev: c2, A: ctx.obj({ S: 'GoTo', D: dest(3) }) }));
ctx.assign(root, ctx.obj({ Type: 'Outlines', First: c1, Last: app, Count: 5 }));
pdf.catalog.set(PDFName.of('Outlines'), root);

// リンク
const link = (page, rect, extra) => {
  const ref = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Link', Rect: rect, Border: [0, 0, 1], P: page.ref, ...extra }));
  page.node.set(PDFName.of('Annots'), ctx.obj([...(page.node.Annots()?.asArray() ?? []), ref]));
};
link(pages[0], [60, 700, 200, 720], { Dest: dest(2) });
link(pages[0], [60, 660, 200, 680], { A: ctx.obj({ S: 'URI', URI: PDFString.of('https://example.com/') }) });
link(pages[1], [60, 700, 200, 720], { Dest: PDFString.of('sec21') });

await writeFile(new URL('./outline.pdf', import.meta.url), await pdf.save());
console.log('outline.pdf を作りました');
