// 画面テスト：M7（用紙サイズの変換・割付・トリミング）
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { PDFDocument } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

const fixture = (name) => new URL(`../fixtures/${name}`, import.meta.url).pathname;
const cards = (page) => page.locator('.page-card');

async function openPdf(page) {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('sample-3pages.pdf')]);
  await expect(page.locator('.page-card .thumb img[src^="blob:"]')).toHaveCount(3);
  await page.evaluate(() => document.querySelector('#page-grid').scrollIntoView());
}

async function exportPdf(page) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export"]:visible')]);
  return PDFDocument.load(await readFile(await download.path()));
}

test('用紙・割付：2in1にして、見本を見てから書き出す', async ({ page }) => {
  await openPdf(page);
  await page.click('[data-action="open-layout"]');
  const dialog = page.locator('#layout-dialog');
  await dialog.locator('[data-layout="nup"]').selectOption('2');
  await dialog.locator('[data-layout="margin"]').selectOption('small');
  await expect(page.locator('#layout-preview-img')).toHaveAttribute('src', /^blob:/, { timeout: 20_000 });
  await dialog.locator('button[type="submit"]').click();
  await expect(page.locator('#layout-status')).toContainText('A4に2ページずつ');

  const pdf = await exportPdf(page);
  expect(pdf.getPageCount()).toBe(2);
  const { width, height } = pdf.getPage(0).getSize();
  expect(Math.round(width)).toBe(842);
  expect(Math.round(height)).toBe(595);

  // 元に戻す
  await page.click('[data-action="open-layout"]');
  await dialog.locator('[data-action="layout-clear"]').click();
  await expect(page.locator('#layout-status')).toBeHidden();
  expect((await exportPdf(page)).getPageCount()).toBe(3);
});

test('トリミング：残す範囲を囲み、選んだページすべてに使う', async ({ page }) => {
  await openPdf(page);
  await cards(page).nth(0).locator('.thumb').click();
  await cards(page).nth(2).locator('.thumb').click();
  await page.click('[data-action="open-cropper"]');
  await expect(page.locator('#cropper')).toBeVisible();
  await expect(page.locator('#cropper')).not.toHaveClass(/loading/);
  await expect(page.locator('#cropper-all')).toBeChecked();
  // 下の辺の丸を、ページの真ん中まで上げる（上半分を残す）
  const img = await page.locator('#cropper-page').boundingBox();
  const dot = await page.locator('#cropper-svg [data-handle="s"] .dot').boundingBox();
  await page.mouse.move(dot.x + dot.width / 2, dot.y + dot.height / 2);
  await page.mouse.down();
  await page.mouse.move(dot.x + dot.width / 2, img.y + img.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.click('[data-crop="apply"]');
  await expect(page.locator('#toast')).toContainText('2ページをトリミングしました');
  await expect(cards(page).nth(0).locator('.badge')).toHaveText('トリミング');
  await expect(cards(page).nth(1).locator('.badge')).toHaveCount(0);

  const crops = await page.evaluate(() => window.__relapdf.getDoc().pages.map((p) => p.crop?.h ?? null));
  expect(crops[0]).toBeCloseTo(0.5, 1);
  expect(crops[1]).toBeNull();
  // 3ページ目（PDFにもともと90度の回転が付いている）も、画面で見て上半分
  expect(crops[2]).toBeCloseTo(0.5, 1);

  const pdf = await exportPdf(page);
  const box = pdf.getPage(0).getCropBox();
  expect(box.height).toBeCloseTo(842 / 2, 0);
});

test('トリミング：白紙もいっしょにトリミングでき、サムネイルと書き出しの両方に効く', async ({ page }) => {
  await openPdf(page);
  // 1ページ目のうしろに白紙を入れ、1ページ目と白紙の2枚を選ぶ
  await cards(page).nth(0).locator('.thumb').click();
  await page.click('[data-action="insert-blank"]');
  await expect(cards(page)).toHaveCount(4);
  await cards(page).nth(1).locator('.select-box').click();
  await expect(page.locator('.page-card.selected')).toHaveCount(2);

  await page.click('[data-action="open-cropper"]');
  await expect(page.locator('#cropper')).not.toHaveClass(/loading/);
  await expect(page.locator('#cropper-all')).toBeChecked();
  const img = await page.locator('#cropper-page').boundingBox();
  const dot = await page.locator('#cropper-svg [data-handle="s"] .dot').boundingBox();
  await page.mouse.move(dot.x + dot.width / 2, dot.y + dot.height / 2);
  await page.mouse.down();
  await page.mouse.move(dot.x + dot.width / 2, img.y + img.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.click('[data-crop="apply"]');
  await expect(page.locator('#toast')).toContainText('2ページをトリミングしました');

  // サムネイル：どちらも残した範囲（縦長のページの上半分＝横長）だけが、枠いっぱいに見える
  const landscape = async (locator) => {
    await expect(locator).toBeVisible();
    const box = await locator.boundingBox();
    return box.width / box.height;
  };
  await expect(cards(page).nth(0).locator('.thumb img[src^="blob:"]')).toBeVisible();
  await expect.poll(() => landscape(cards(page).nth(0).locator('.thumb img'))).toBeGreaterThan(1.2);
  expect(await landscape(cards(page).nth(1).locator('.thumb .blank'))).toBeGreaterThan(1.2);

  // プレビュー：書き出したときと同じく、残した範囲だけ
  if (test.info().project.name === 'pc') {
    for (const i of [0, 1]) {
      await cards(page).nth(i).locator('.thumb').dblclick();
      const preview = page.locator('#preview-dialog');
      await expect(preview).toBeVisible();
      await expect(preview).not.toHaveClass(/loading/);
      const ratio = await page.locator('#preview-img').evaluate((img) => img.naturalWidth / img.naturalHeight);
      expect(ratio).toBeGreaterThan(1.2);
      await page.keyboard.press('Escape');
      await expect(preview).toBeHidden();
    }
  }

  // 書き出し：どちらのページも上半分だけ
  const pdf = await exportPdf(page);
  for (const i of [0, 1]) {
    const box = pdf.getPage(i).getCropBox();
    const { height } = pdf.getPage(i).getMediaBox();
    expect(box.height).toBeCloseTo(height / 2, 0);
  }
});

test('トリミングしたページのうしろに入れる白紙は、トリミングしたあとの大きさにする', async ({ page }) => {
  await openPdf(page);
  // 1ページ目（A4縦）の上半分だけ残す
  await cards(page).nth(0).locator('.thumb').click();
  await page.click('[data-action="open-cropper"]');
  await expect(page.locator('#cropper')).not.toHaveClass(/loading/);
  const img = await page.locator('#cropper-page').boundingBox();
  const dot = await page.locator('#cropper-svg [data-handle="s"] .dot').boundingBox();
  await page.mouse.move(dot.x + dot.width / 2, dot.y + dot.height / 2);
  await page.mouse.down();
  await page.mouse.move(dot.x + dot.width / 2, img.y + img.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.click('[data-crop="apply"]');
  await expect(cards(page).nth(0).locator('.badge')).toHaveText('トリミング');

  // 白紙を入れると、トリミングしたあとの大きさ（A4の上半分＝横長）になる
  await page.click('[data-action="insert-blank"]');
  await expect(cards(page)).toHaveCount(4);
  const doc = await page.evaluate(() => window.__relapdf.getDoc());
  const crop = doc.pages[0].crop;
  const blank = doc.pages[1].content;
  expect(blank.type).toBe('blank');
  expect(blank.width).toBeCloseTo(595.28 * crop.w, 0);
  expect(blank.height).toBeCloseTo(841.89 * crop.h, 0);
  expect(blank.width).toBeGreaterThan(blank.height);

  // 書き出しても、白紙はトリミングしたページと同じ大きさ
  const pdf = await exportPdf(page);
  const cropped = pdf.getPage(0).getCropBox();
  const { width, height } = pdf.getPage(1).getSize();
  expect(width).toBeCloseTo(cropped.width, 0);
  expect(height).toBeCloseTo(cropped.height, 0);
});
