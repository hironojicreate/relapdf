import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import fontkit from '../../vendor/fontkit/fontkit.mjs';
import * as pdfjs from '../../vendor/pdfjs/pdf.min.mjs';
import { PDFDocument } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import {
  TOC_STYLES,
  defaultToc,
  layoutTocPages,
  mergeOutlineEntries,
  normalizeHeadings,
  normalizeToc,
  outlineTree,
  headingBadge,
  normalizeBackLink,
  pageLabel,
  tocInsertIndex,
} from '../../src/core/outline.js';
import {
  addSource,
  appendSourcePages,
  createBlankPage,
  createDocument,
  deserializeDocument,
  extractPages,
  insertPages,
  movePages,
  removePages,
  rotatePages,
  serializeDocument,
  setBackLink,
  setHeadings,
  setLayout,
  setMarks,
  setToc,
  splitDocument,
  arrangeWithToc,
  TOC_SLOT,
  validateDocument,
} from '../../src/core/page-list.js';
import { exportPdf, inspectPdf } from '../../src/core/pdf-export.js';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('../../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;

const fixture = (name) => readFile(new URL(`../fixtures/${name}`, import.meta.url)).then((b) => new Uint8Array(b));
const fontBytes = await readFile(new URL('../../vendor/fonts/BIZUDGothic-Regular.ttf', import.meta.url)).then((b) => new Uint8Array(b));
const measure = (text, size) => text.length * size; // 1文字＝文字の大きさの幅として測る（テスト用）

/** outline.pdf（しおり5件・リンク3件の4ページ）と、白紙1ページ */
async function setup() {
  const bytes = await fixture('outline.pdf');
  let doc = addSource(createDocument(), { id: 'pdf1', kind: 'pdf', pageCount: 4 });
  doc = appendSourcePages(doc, 'pdf1', { ids: ['a', 'b', 'c', 'd'] });
  const options = {
    getSourceBytes: async () => bytes,
    getImage: async () => null,
    getFont: async () => ({ bytes: fontBytes, fontkit }),
    date: new Date('2026-12-12T00:00:00Z'),
  };
  return { doc, options };
}

/** PDF.js で読んだ、しおり（題名・段・何ページ目か）とリンク */
const openPdf = async (bytes) => {
  const task = pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl: new URL('../../vendor/pdfjs/standard_fonts/', import.meta.url).pathname });
  const pdf = await task.promise;
  pdf.destroy = () => task.destroy();
  return pdf;
};

async function inspect(bytes) {
  const pdf = await openPdf(bytes);
  const flat = [];
  const pageOf = async (dest) => (Array.isArray(dest) ? pdf.getPageIndex(dest[0]) : null);
  const walk = async (items, level) => {
    for (const item of items ?? []) {
      flat.push({ title: item.title, level, page: await pageOf(item.dest) });
      await walk(item.items, level + 1);
    }
  };
  await walk(await pdf.getOutline(), 1);
  const links = [];
  for (let i = 0; i < pdf.numPages; i++) {
    const page = await pdf.getPage(i + 1);
    for (const a of await page.getAnnotations()) {
      if (a.subtype !== 'Link') continue;
      links.push({ page: i, url: a.url ?? null, to: await pageOf(a.dest), rect: a.rect });
    }
  }
  const pageCount = pdf.numPages;
  await pdf.destroy();
  return { outline: flat, links, pageCount };
}

test('目次の設定：初期値で埋め、おかしな値はエラーにする', () => {
  assert.deepEqual(normalizeToc(null), defaultToc());
  const toc = normalizeToc({ page: { enabled: 1, style: 'band', columns: 2 } });
  assert.equal(toc.page.enabled, true);
  assert.equal(toc.page.columns, '2');
  assert.equal(toc.keepOriginal, true);
  assert.throws(() => normalizeToc({ page: { style: 'xxx' } }));
  assert.throws(() => normalizeToc({ page: { depth: 5 } }));
  assert.deepEqual(normalizeHeadings([{ title: '  第1章\n はじめに ' }, { title: ' ', level: 2 }]), [{ title: '第1章 はじめに', level: 1 }]);
  assert.throws(() => normalizeHeadings([{ title: 'x', level: 4 }]));
});

test('見出しはページと一緒に動き、自動保存から戻せる。取り出すときは目次ページを入れない', async () => {
  const { doc } = await setup();
  let next = setHeadings(doc, { c: [{ title: '第2章', level: 1 }], a: [{ title: '第1章' }] });
  next = setToc(next, { page: { enabled: true } });
  next = movePages(next, ['c'], 0);
  assert.deepEqual(next.pages[0].headings, [{ title: '第2章', level: 1 }]);
  assert.deepEqual(deserializeDocument(serializeDocument(next)), next);
  assert.equal(extractPages(next, ['a']).toc?.page?.enabled ?? false, false);
  assert.equal(splitDocument(next, [2])[1].toc?.page?.enabled ?? false, false);
  assert.equal(setToc(next, defaultToc()).toc, undefined, '初期設定なら持たない');
  // 空の見出しで外す
  assert.equal(setHeadings(next, { c: [] }).pages[0].headings, undefined);
});

test('しおりの項目：元のしおりは、その前の自分の見出しの下に入れる', () => {
  const entries = mergeOutlineEntries(
    [
      { title: '第1部', level: 1, pageIndex: 0 },
      { title: '第2部', level: 1, pageIndex: 3 },
    ],
    [
      { title: 'A', depth: 1, pageIndex: 0, seq: 0 },
      { title: 'A-1', depth: 2, pageIndex: 1, seq: 1 },
      { title: 'B', depth: 3, pageIndex: 4, seq: 2 }, // 段が飛んでいても詰める
    ],
  );
  assert.deepEqual(
    entries.map((e) => [e.title, e.level]),
    [
      ['第1部', 1],
      ['A', 2],
      ['A-1', 3],
      ['第2部', 1],
      ['B', 2],
    ],
  );
  const tree = outlineTree(entries);
  assert.equal(tree.length, 2);
  assert.equal(tree[0].children[0].children[0].entry.title, 'A-1');
});

test('目次ページの番号：ページ番号の書き込みと同じ数え方にする', () => {
  assert.equal(pageLabel(0, null), '1');
  const marks = { pageNumber: { enabled: true, start: 1, skipFirst: true } };
  assert.equal(pageLabel(0, marks), '');
  assert.equal(pageLabel(3, marks), '3');
});

test('目次ページの配置：多いときは2列、さらに多いときは次のページへ', () => {
  const make = (n) => Array.from({ length: n }, (_, i) => ({ title: `見出し${i + 1}`, level: i % 3 === 0 ? 1 : 2, label: String(i + 1) }));
  const page = { ...defaultToc().page, enabled: true };
  const size = { width: 595, height: 842, measure };
  const one = layoutTocPages(make(10), { ...size, page });
  assert.equal(one.length, 1);
  const xs = new Set(one[0].links.map((l) => Math.round(l.x)));
  assert.equal(xs.size, 1, '少なければ1列');
  const two = layoutTocPages(make(40), { ...size, page });
  assert.equal(two.length, 1, '2列なら1ページに入る');
  assert.equal(new Set(two[0].links.map((l) => Math.round(l.x))).size, 2);
  const many = layoutTocPages(make(200), { ...size, page });
  assert.ok(many.length >= 3);
  assert.equal(
    many.reduce((n, p) => n + p.links.length, 0),
    200,
    'すべての見出しに押せる範囲がある',
  );
  // 1列と決めたら、多くても1列
  const single = layoutTocPages(make(40), { ...size, page: { ...page, columns: '1' } });
  assert.ok(single.length >= 2);
  assert.equal(new Set(single.flatMap((p) => p.links.map((l) => Math.round(l.x)))).size, 1);
  // どのデザインでも、文字が用紙からはみ出さない
  for (const style of Object.keys(TOC_STYLES)) {
    const long = [{ title: 'とても長い見出し'.repeat(20), level: 1, label: '12' }, ...make(30)];
    for (const p of layoutTocPages(long, { ...size, page: { ...page, style } })) {
      for (const item of p.items.filter((i) => i.type === 'text')) {
        assert.ok(item.x >= 0 && item.x + measure(item.text, item.size) <= 595 + 0.01, `${style}: ${item.text.slice(0, 10)}`);
        assert.ok(item.y > 0 && item.y < 842);
      }
    }
  }
});

test('書き出し：元のPDFのしおり・リンクを残す（ページを入れ替え・削除しても行き先が合う）', async () => {
  const { doc, options } = await setup();
  assert.deepEqual(await inspectPdf(await fixture('outline.pdf')), { pageCount: 4, formFieldCount: 0, outlineCount: 5, linkCount: 3, missingFontPages: [] });

  // そのまま
  let result = await inspect(await exportPdf(doc, options));
  assert.deepEqual(
    result.outline.map((e) => [e.title, e.level, e.page]),
    [
      ['Chapter 1', 1, 0],
      ['Section 1.1', 2, 1],
      ['Chapter 2', 1, 2],
      ['Section 2.1', 2, 2],
      ['Appendix', 1, 3],
    ],
  );
  assert.deepEqual(
    result.links.map((l) => [l.page, l.url, l.to]),
    [
      [0, null, 2],
      [0, 'https://example.com/', null],
      [1, null, 2],
    ],
  );

  // 3ページ目を先頭に動かし、4ページ目を削除する
  const changed = removePages(movePages(doc, ['c'], 0), ['d']);
  const bytes = await exportPdf(changed, options);
  result = await inspect(bytes);
  assert.deepEqual(
    result.outline.map((e) => [e.title, e.page]),
    [
      ['Chapter 2', 0],
      ['Section 2.1', 0],
      ['Chapter 1', 1],
      ['Section 1.1', 2],
    ],
    'Appendix は行き先のページがないので外れる',
  );
  assert.deepEqual(
    result.links.map((l) => [l.page, l.url, l.to]),
    [
      [1, null, 0],
      [1, 'https://example.com/', null],
      [2, null, 0],
    ],
  );
  // ページを写すときに、リンクの行き先のページがもう1つ写されていない（以前はファイルが大きくなっていた）
  const pdf = await PDFDocument.load(bytes);
  const pageObjects = pdf.context.enumerateIndirectObjects().filter(([, o]) => o?.get?.(pdf.context.obj('Type'))?.toString() === '/Page');
  assert.equal(pageObjects.length, 3);

  // 残さない設定
  result = await inspect(await exportPdf(setToc(doc, { keepOriginal: false }), options));
  assert.equal(result.outline.length, 0);
  assert.equal(result.links.length, 0);
});

test('書き出し：見出しからしおりと目次ページを作る（表紙の次に入れ、押すとそのページへ）', async () => {
  const { doc: base, options } = await setup();
  let doc = insertPages(base, [createBlankPage({ width: 595, height: 842 }, 'cover')], 0);
  doc = setHeadings(doc, { a: [{ title: '第1章 はじめに', level: 1 }], c: [{ title: '第2章 まとめ', level: 1 }, { title: '2.1 結果', level: 2 }] });
  doc = setToc(doc, { page: { enabled: true, style: 'band', position: 'after-first', depth: 2 } });
  doc = setMarks(doc, { pageNumber: { enabled: true, skipFirst: true } });
  let info = null;
  const bytes = await exportPdf(doc, { ...options, onToc: (i) => (info = i) });
  assert.deepEqual(info, { pageIndex: 1, count: 1 });
  const result = await inspect(bytes);
  assert.equal(result.pageCount, 6);
  // 目次ページ（2ページ目）の押せる範囲は、見出しと元のしおり（2段目まで）
  const tocLinks = result.links.filter((l) => l.page === 1);
  // 第1章(→2) Chapter 1(→2、第1章の下で2段目) 第2章(→4) 2.1(→4)。Section 1.1 や、2.1 の下に入る元のしおりは3段目なので入れない
  assert.deepEqual(
    tocLinks.map((l) => l.to),
    [2, 2, 4, 4],
  );
  assert.deepEqual(
    result.outline.filter((e) => e.level === 1).map((e) => [e.title, e.page]),
    [
      ['目次', 1],
      ['第1章 はじめに', 2],
      ['第2章 まとめ', 4],
    ],
  );
  assert.deepEqual(
    result.outline.find((e) => e.title === 'Appendix'),
    { title: 'Appendix', level: 3, page: 5 },
    '元のしおりは、前の見出しの下に入る',
  );
  // 目次ページの文字：ページ番号は書き込みと同じ数え方（表紙を数えないので、目次ページが「1」、第1章は「2」）
  const pdf = await openPdf(bytes);
  const text = (await (await pdf.getPage(2)).getTextContent()).items.map((i) => i.str).join('|');
  assert.match(text, /目次/);
  assert.match(text, /\|2\|第1章 はじめに\|/);
  assert.match(text, /\|4\|第2章 まとめ\|/);
  await pdf.destroy();
});

test('書き出し：2in1 にまとめても、リンクとしおりの行き先は並べ直した用紙を指す', async () => {
  const { doc: base, options } = await setup();
  let doc = setHeadings(base, { d: [{ title: '付録', level: 1 }] });
  doc = rotatePages(doc, ['b'], 90);
  doc = setToc(doc, { page: { enabled: true, style: 'card' } });
  doc = setLayout(doc, { paper: 'A4', nup: 2 });
  let info = null;
  const result = await inspect(await exportPdf(doc, { ...options, onToc: (i) => (info = i) }));
  // 目次1 + 4ページ = 5ページ → 3枚
  assert.equal(result.pageCount, 3);
  assert.deepEqual(info, { pageIndex: 0, count: 1 });
  const out = result.outline.map((e) => [e.title, e.page]);
  assert.deepEqual(out.find(([t]) => t === '付録'), ['付録', 2]);
  assert.deepEqual(out.find(([t]) => t === 'Chapter 2'), ['Chapter 2', 1]);
  // 1ページ目（2枚目の左右の右側＝用紙の右半分）にあった「3ページ目へ」のリンクは、用紙1の中に入る
  const moved = result.links.filter((l) => l.page === 0 && l.to === 1 && l.rect[0] > 842 / 2);
  assert.ok(moved.length >= 1, JSON.stringify(result.links));
  for (const l of result.links) {
    assert.ok(l.rect[0] >= 0 && l.rect[2] <= 842 + 0.1 && l.rect[1] >= 0 && l.rect[3] <= 595 + 0.1, JSON.stringify(l.rect));
  }
});

test('見出しの札：長ければ始めの数文字', () => {
  assert.equal(headingBadge('第1章 はじめに'), '第1章 はじめに');
  assert.equal(headingBadge('第2章 とても長い見出しの例'), '第2章 とても長…');
  assert.deepEqual(normalizeBackLink({ text: '  ' }), { text: '目次に戻る', position: 'top-right' });
  assert.throws(() => normalizeBackLink({ position: 'middle' }));
});

test('書き出し：「目次に戻る」リンクは、目次ページがあるときだけ入り、押すと目次ページへ（回転したページも）', async () => {
  const { doc: base, options } = await setup();
  let doc = setHeadings(base, { b: [{ title: '第1章', level: 1 }] });
  doc = setBackLink(doc, 'b', { text: 'もくじへ', position: 'bottom-left' });
  doc = setBackLink(doc, 'c', { text: '目次に戻る', position: 'top-right' });
  doc = rotatePages(doc, ['c'], 90);
  doc = setToc(doc, { keepOriginal: false });
  // 目次ページがなければ入れない
  let result = await inspect(await exportPdf(doc, options));
  assert.equal(result.links.length, 0);

  doc = setToc(doc, { keepOriginal: false, page: { enabled: true, position: 'after-first' } });
  const bytes = await exportPdf(doc, options);
  result = await inspect(bytes);
  // 1ページ目, 目次, b, c, d
  assert.equal(result.pageCount, 5);
  const back = result.links.filter((l) => l.page !== 1);
  assert.deepEqual(back.map((l) => [l.page, l.to]), [[2, 1], [3, 1]]);
  const pdf = await openPdf(bytes);
  const text = (await (await pdf.getPage(3)).getTextContent()).items.map((i) => i.str).join('|');
  assert.match(text, /もくじへ/);
  // 左下：押せる範囲はページの左下の近く（595×842）
  const [x1, y1] = back[0].rect;
  assert.ok(x1 < 60 && y1 < 60, JSON.stringify(back[0].rect));
  // 右に90度回したページの右上は、回転前のページでは左上（右に回すと、左上の角が右上に来る）
  const r = back[1].rect;
  assert.ok(r[0] < 60 && r[3] > 780, JSON.stringify(r));
  await pdf.destroy();
});

test('目次ページの場所：ドラッグで好きな場所に置き、ページを動かす・消すときも場所を保つ', async () => {
  const { doc: base } = await setup();
  let doc = setToc(base, { page: { enabled: true } });
  const ids = () => doc.pages.map((p) => p.id);
  const at = () => tocInsertIndex(normalizeToc(doc.toc).page, ids());
  assert.equal(at(), 0);
  // b の後ろへ
  doc = arrangeWithToc(doc, ['a', 'b', TOC_SLOT, 'c', 'd']);
  assert.deepEqual(normalizeToc(doc.toc).page.position, 'after');
  assert.equal(doc.toc.page.after, 'b');
  assert.equal(at(), 2);
  assert.ok(validateDocument(doc));
  // ページの並べ替えと一緒に（c を目次ページの前へ）
  doc = arrangeWithToc(doc, ['a', 'b', 'c', TOC_SLOT, 'd']);
  assert.deepEqual(ids(), ['a', 'b', 'c', 'd']);
  assert.equal(doc.toc.page.after, 'c');
  doc = arrangeWithToc(doc, ['d', 'a', 'b', 'c', TOC_SLOT]);
  assert.deepEqual(ids(), ['d', 'a', 'b', 'c']);
  assert.equal(at(), 4);
  // すぐ前のページを消すと、その前に残るページの後ろ（同じ場所）に残る
  doc = removePages(doc, ['c']);
  assert.equal(doc.toc.page.after, 'b');
  assert.equal(at(), 3);
  doc = removePages(doc, ['d', 'a', 'b']);
  assert.equal(normalizeToc(doc.toc).page.position, 'start');
  assert.equal(doc.toc.page.after, undefined);
  // 最初へ
  doc = arrangeWithToc(setToc(base, { page: { enabled: true, position: 'after', after: 'a' } }), [TOC_SLOT, 'a', 'b', 'c', 'd']);
  assert.equal(normalizeToc(doc.toc).page.position, 'start');
  // 並びがおかしいときはエラー
  assert.throws(() => arrangeWithToc(doc, ['a', 'b', 'c', 'd']));
  assert.throws(() => arrangeWithToc(doc, ['a', 'b', TOC_SLOT, 'c']));
  assert.throws(() => normalizeToc({ page: { position: 'after' } }));
  // 前の版の「表紙の次」も読める。後ろに付けるページがなくなっていれば最初
  assert.equal(tocInsertIndex(normalizeToc({ page: { position: 'after-first' } }).page, ['a', 'b']), 1);
  assert.equal(tocInsertIndex(normalizeToc({ page: { position: 'after', after: 'zz' } }).page, ['a', 'b']), 0);
});

test('書き出し：目次ページは、置いた場所（3ページ目の後ろ）に入る', async () => {
  const { doc: base, options } = await setup();
  let doc = setHeadings(base, { a: [{ title: '第1章', level: 1 }], d: [{ title: '第2章', level: 1 }] });
  doc = setToc(doc, { keepOriginal: false, page: { enabled: true } });
  doc = arrangeWithToc(doc, ['a', 'b', 'c', TOC_SLOT, 'd']);
  let info = null;
  const result = await inspect(await exportPdf(doc, { ...options, onToc: (i) => (info = i) }));
  assert.deepEqual(info, { pageIndex: 3, count: 1 });
  assert.equal(result.pageCount, 5);
  // 目次ページ（4ページ目）の行は、第1章→1ページ目、第2章→5ページ目
  assert.deepEqual(
    result.links.filter((l) => l.page === 3).map((l) => l.to),
    [0, 4],
  );
  assert.deepEqual(
    result.outline.map((e) => [e.title, e.page]),
    [
      ['第1章', 0],
      ['目次', 3],
      ['第2章', 4],
    ],
  );
});
