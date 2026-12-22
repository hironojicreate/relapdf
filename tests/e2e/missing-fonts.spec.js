// 画面テスト：文字の形が入っていない日本語の文字（教科書のPDFなど）を、書き出すときに消えないようにする
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { PDFDict, PDFDocument, PDFName, PDFRef, PDFString } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { openExportSettings } from './helpers.js';

const fixture = (name) => new URL(`../fixtures/${name}`, import.meta.url).pathname;

/** できたPDFの、ページごとの「形が入っていない Type0 フォントの数」「形が入った Type0 フォントの数」「画像の数」 */
async function fontsByPage(bytes) {
  const pdf = await PDFDocument.load(bytes);
  const { context } = pdf;
  const look = (v) => (v instanceof PDFRef ? context.lookup(v) : v);
  return pdf.getPages().map((page) => {
    const result = { missing: 0, embedded: 0, images: 0 };
    const visit = (resources, depth = 0) => {
      resources = look(resources);
      if (!(resources instanceof PDFDict) || depth > 4) return;
      const fonts = look(resources.get(PDFName.of('Font')));
      if (fonts instanceof PDFDict) {
        for (const [, ref] of fonts.entries()) {
          const font = look(ref);
          if (font.get(PDFName.of('Subtype')) !== PDFName.of('Type0')) continue;
          const cid = look(look(font.get(PDFName.of('DescendantFonts'))).get(0));
          const descriptor = look(cid.get(PDFName.of('FontDescriptor')));
          if (descriptor?.get(PDFName.of('FontFile2')) || descriptor?.get(PDFName.of('FontFile3'))) result.embedded++;
          else result.missing++;
        }
      }
      const xobjects = look(resources.get(PDFName.of('XObject')));
      if (xobjects instanceof PDFDict) {
        for (const [, ref] of xobjects.entries()) {
          const x = look(ref);
          const subtype = x.dict.get(PDFName.of('Subtype'));
          if (subtype === PDFName.of('Image')) result.images++;
          else visit(x.dict.get(PDFName.of('Resources')), depth + 1);
        }
      }
    };
    visit(page.node.Resources());
    return result;
  });
}

async function load(page) {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('missing-font.pdf'), fixture('sample-3pages.pdf')]);
  await expect(page.locator('.page-card .thumb img[src^="blob:"]')).toHaveCount(7, { timeout: 20_000 });
  await openExportSettings(page);
}

test('文字の形が入っていない文字は、書き出すときに明朝・ゴシックの形を入れる', async ({ page }) => {
  await load(page);
  await expect(page.locator('#font-fix-field')).toBeVisible();
  await expect(page.locator('#font-fix')).toHaveValue('embed');
  await expect(page.locator('#font-hint')).toContainText('文字の形が入っていない文字があります（3ページ）');
  await expect(page.locator('#font-hint')).toContainText('明朝・ゴシックの形を入れます');

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export"]:visible')]);
  await expect(page.locator('#toast')).toContainText('文字の形が入っていない文字に、明朝・ゴシックの形を入れました');
  const pages = await fontsByPage(await readFile(await download.path()));
  expect(pages).toHaveLength(7);
  expect(pages.slice(0, 3).map((p) => p.missing)).toEqual([0, 0, 0]);
  expect(pages.slice(0, 3).every((p) => p.embedded >= 1)).toBe(true);
});

test('「ページを絵にする」を選ぶと、そのページだけを絵にする（設定は覚えている）', async ({ page }) => {
  await load(page);
  await page.locator('#font-fix').selectOption('image');
  await expect(page.locator('#font-hint')).toContainText('そのページを絵にします');

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export"]:visible')]);
  await expect(page.locator('#toast')).toContainText('3ページを絵にしました');
  const pages = await fontsByPage(await readFile(await download.path()));
  expect(pages).toHaveLength(7);
  for (const p of pages.slice(0, 3)) expect(p).toEqual({ missing: 0, embedded: 0, images: 1 });
  expect(pages[3].images).toBe(0); // 英語だけのページはそのまま

  await page.waitForTimeout(800); // 作業の保存を待つ
  await page.reload();
  await openExportSettings(page);
  await expect(page.locator('#font-fix')).toHaveValue('image');
});

test('文字の形が入っているPDFだけなら、設定と説明を出さない', async ({ page }) => {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('sample-3pages.pdf')]);
  await expect(page.locator('.page-card')).toHaveCount(3);
  await openExportSettings(page);
  await expect(page.locator('#font-fix-field')).toBeHidden();
  await expect(page.locator('#font-hint')).toBeHidden();
});

/** フォントを埋め込まない縦書きのPDF（1文字だけ）。advance は縦の送り、width は文字の幅（1000 = 1文字分） */
async function verticalPdf(text, { advance, width = 1000 }) {
  const pdf = await PDFDocument.create();
  const ctx = pdf.context;
  const font = ctx.obj({
    Type: 'Font',
    Subtype: 'Type0',
    BaseFont: 'Ryumin-Light-UniJIS-UCS2-V',
    Encoding: 'UniJIS-UCS2-V',
    DescendantFonts: [
      {
        Type: 'Font',
        Subtype: 'CIDFontType0',
        BaseFont: 'Ryumin-Light',
        CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Japan1'), Supplement: 2 },
        FontDescriptor: { Type: 'FontDescriptor', FontName: 'Ryumin-Light', Flags: 6, FontBBox: [-170, -331, 1024, 903], ItalicAngle: 0, Ascent: 752, Descent: -271, CapHeight: 737, StemV: 58 },
        DW: width,
        DW2: [880, -advance],
        W: [1, 95, 500], // 幅の表があるときだけ、PDF.js は代わりのフォントの幅を合わせる
      },
    ],
  });
  const page = pdf.addPage([200, 200]);
  page.node.setFontDictionary(PDFName.of('F1'), ctx.register(font));
  const hex = Array.from(text, (c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  page.node.addContentStream(ctx.register(ctx.stream(`BT /F1 100 Tf 1 0 0 1 100 180 Tm <${hex}> Tj ET`, {})));
  return Array.from(await pdf.save({ useObjectStreams: false }));
}

/** 画面用に描いた画像で、文字の黒い所の左右の端と幅を測る */
function inkOf(page, id, bytes) {
  return page.evaluate(
    async ([id, bytes]) => {
      const { renderPdfPage } = await import('/src/web/pdf-view.js');
      const blob = await renderPdfPage(id, async () => new Uint8Array(bytes), 0, { scale: 2, type: 'image/png' });
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let left = Infinity;
      let right = -1;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 128) continue;
        const x = (i / 4) % canvas.width;
        left = Math.min(left, x);
        right = Math.max(right, x);
      }
      return { left, right, width: right - left + 1 };
    },
    [id, bytes],
  );
}

test('縦の送りが狭い縦書きでも、文字を横につぶさずに表示する', async ({ page }) => {
  await page.goto('./');
  const normal = await inkOf(page, 'v-normal', await verticalPdf('国', { advance: 1000 }));
  const tight = await inkOf(page, 'v-tight', await verticalPdf('国', { advance: 700 }));
  expect(normal.width).toBeGreaterThan(100); // 1文字は200ピクセル
  expect(tight).toEqual(normal);

  // 文字の幅そのものが狭いときは、今までどおり幅に合わせ、行のまん中（200）に置く
  const narrow = await inkOf(page, 'v-narrow', await verticalPdf('国', { advance: 1000, width: 500 }));
  expect(narrow.width).toBeLessThan(normal.width * 0.6);
  expect(Math.abs((narrow.left + narrow.right) / 2 - 200)).toBeLessThan(10);
});
