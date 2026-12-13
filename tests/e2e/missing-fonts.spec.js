// 画面テスト：文字の形が入っていない日本語の文字（教科書のPDFなど）を、書き出すときに消えないようにする
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { PDFDict, PDFDocument, PDFName, PDFRef } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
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
