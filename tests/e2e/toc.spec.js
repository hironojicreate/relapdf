// 画面テスト：目次・しおり（見出し・目次ページ・元のしおりとリンクを残す）
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { openExportSettings } from './helpers.js';

const fixture = (name) => new URL(`../fixtures/${name}`, import.meta.url).pathname;
const cards = (page) => page.locator('.page-card');

/** できたPDFのしおり（題名と何ページ目か）と、各ページの文字・リンク */
async function readPdf(page, bytes) {
  return page.evaluate(async (b64) => {
    const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
    const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const pdf = await pdfjs.getDocument({ data }).promise;
    const outline = [];
    const walk = async (items, level) => {
      for (const item of items ?? []) {
        outline.push({ title: item.title, level, page: Array.isArray(item.dest) ? await pdf.getPageIndex(item.dest[0]) : null });
        await walk(item.items, level + 1);
      }
    };
    await walk(await pdf.getOutline(), 1);
    const pages = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const p = await pdf.getPage(i);
      const text = (await p.getTextContent()).items.map((item) => item.str).join(' ');
      const links = [];
      for (const a of await p.getAnnotations()) {
        if (a.subtype === 'Link') links.push(a.url ?? (Array.isArray(a.dest) ? await pdf.getPageIndex(a.dest[0]) : null));
      }
      pages.push({ text, links });
    }
    return { outline, pages };
  }, Buffer.from(bytes).toString('base64'));
}

test('見出しを付けて目次ページを作り、元のPDFのしおり・リンクも残す', async ({ page }) => {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('outline.pdf')]);
  await expect(page.locator('.page-card .thumb img[src^="blob:"]')).toHaveCount(4);

  // 3ページ目を選んでから開くと、そのページに見出しを足せる
  await cards(page).nth(2).click();
  await page.click('[data-action="open-toc"]');
  const dialog = page.locator('#toc-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#toc-original-count')).toHaveText('（しおり5件・リンク3件）');
  await expect(dialog.locator('#toc-keep')).toBeChecked();
  await expect(dialog.locator('#toc-preview-caption')).toHaveText('目次ページを作ると、ここに見本が出ます');
  await dialog.locator('[data-action="toc-add"]').click();
  const row = dialog.locator('.toc-row').first();
  await expect(row.locator('.toc-page')).toHaveValue(await cards(page).nth(2).getAttribute('data-id'));
  await row.locator('.toc-title').fill('第2部 データ');

  await dialog.locator('[data-toc="enabled"]').check();
  await dialog.locator('[data-toc="style"]').selectOption('band');
  await dialog.locator('[data-toc="color"]').selectOption('green');
  await expect(page.locator('#toc-preview-img')).toHaveAttribute('src', /^blob:/, { timeout: 20_000 });
  await expect(dialog.locator('#toc-preview-caption')).toHaveText('見本（1ページ目）');
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden();
  await openExportSettings(page);
  await expect(page.locator('#toc-status')).toContainText('見出し1件・目次ページ（モダン（色の帯））');
  await expect(cards(page).nth(2).locator('.badge')).toContainText('見出し');

  // ページの一覧に、目次ページのカードが入る（最初のページの前）
  const tocCard = page.locator('.toc-card');
  await expect(tocCard).toHaveCount(1);
  await expect(tocCard.locator('img')).toHaveAttribute('src', /^blob:/, { timeout: 20_000 });
  await expect(page.locator('#page-grid > li').first()).toHaveClass(/toc-card/);
  await expect(cards(page)).toHaveCount(4);

  // プレビューにも目次ページが入り、リンクを押すとそのページへ移る
  await cards(page).nth(0).locator('.thumb').dblclick();
  const preview = page.locator('#preview-dialog');
  await expect(page.locator('#preview-label')).toHaveText('2 / 5');
  await page.click('#preview-prev');
  await expect(page.locator('#preview-label')).toHaveText('1 / 5（目次）');
  const links = preview.locator('.preview-link');
  await expect(links).toHaveCount(5);
  await links.nth(2).click(); // 第2部 データ（4ページ目）
  await expect(page.locator('#preview-label')).toHaveText('4 / 5');
  // 元のPDFのリンク（Section 2.1 の名前の付いた行き先は、2ページ目の「3ページ目へ」）
  await page.click('#preview-prev');
  await expect(page.locator('#preview-label')).toHaveText('3 / 5');
  await expect(links).toHaveCount(1);
  await links.first().click();
  await expect(page.locator('#preview-label')).toHaveText('4 / 5');
  await page.click('#preview-prev');
  await page.click('#preview-prev');
  await expect(page.locator('#preview-label')).toHaveText('2 / 5');
  await expect(links).toHaveCount(2);
  await expect(links.nth(1)).toHaveAttribute('data-url', 'https://example.com/');
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();

  // 読み込み直しても残る
  await page.evaluate(() => window.__relapdf.flushSave());
  await page.reload();
  await openExportSettings(page);
  await expect(page.locator('#toc-status')).toContainText('見出し1件');

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export"]:visible')]);
  const result = await readPdf(page, await readFile(await download.path()));
  expect(result.pages).toHaveLength(5);
  expect(result.pages[0].text).toContain('目次');
  expect(result.pages[0].text).toContain('第2部 データ');
  expect(result.outline.map((e) => [e.title, e.level, e.page])).toEqual([
    ['目次', 1, 0],
    ['Chapter 1', 1, 1],
    ['Section 1.1', 2, 2],
    ['第2部 データ', 1, 3],
    ['Chapter 2', 2, 3],
    ['Section 2.1', 3, 3],
    ['Appendix', 2, 4],
  ]);
  // 元のリンク（3ページ目へ・ウェブ）は、目次ページの分だけずれた行き先になる
  expect(result.pages[1].links).toEqual([3, 'https://example.com/']);
  expect(result.pages[2].links).toEqual([3]);
  // 目次ページの行を押すと、そのページへ（中見出しまで）
  expect(result.pages[0].links).toEqual([1, 2, 3, 3, 4]);
});

test('すべて外すと、見出しと目次ページがなくなる', async ({ page }) => {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('sample-3pages.pdf')]);
  await expect(cards(page)).toHaveCount(3);
  await page.click('[data-action="open-toc"]');
  const dialog = page.locator('#toc-dialog');
  await dialog.locator('[data-action="toc-add"]').click();
  await dialog.locator('.toc-title').fill('はじめに');
  await dialog.locator('[data-action="toc-add"]').click();
  await expect(dialog.locator('.toc-row')).toHaveCount(2);
  await expect(dialog.locator('.toc-row').nth(1).locator('.toc-page')).toHaveValue(await cards(page).nth(1).getAttribute('data-id'));
  await dialog.locator('.toc-row').nth(1).locator('[data-action="toc-remove"]').click();
  await dialog.locator('[data-toc="enabled"]').check();
  await dialog.locator('button[type="submit"]').click();
  await openExportSettings(page);
  await expect(page.locator('#toc-status')).toContainText('見出し1件・目次ページ（シンプル）');
  await expect(page.locator('.toc-card img')).toHaveCount(1, { timeout: 20_000 });

  await page.click('[data-action="open-toc"]');
  await expect(dialog.locator('.toc-title')).toHaveValue('はじめに');
  await dialog.locator('[data-action="toc-clear"]').click();
  await expect(page.locator('#toast')).toContainText('目次・しおりを外しました');
  await expect(page.locator('#toc-status')).toBeHidden();
  await expect(page.locator('.toc-card')).toHaveCount(0);
});

test('ページの［…］から、複製と、しおり作成（見出し）ができる。目次ページのカードでレイアウトを編集する', async ({ page }) => {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('outline.pdf')]);
  await expect(page.locator('.page-card .thumb img[src^="blob:"]')).toHaveCount(4);
  await expect(page.locator('[data-op="move-left"]')).toHaveCount(0);

  // しおり作成：ページの題名らしい文字が候補に入る。目次ページがまだなければ、作る画面に入る
  await cards(page).nth(1).locator('[data-op="more"]').click();
  const menu = page.locator('#card-menu');
  await expect(menu).toBeVisible();
  await menu.locator('[data-menu="heading"]').click();
  await expect(menu).toBeHidden();
  const headingDialog = page.locator('#heading-dialog');
  await expect(headingDialog).toBeVisible();
  await expect(page.locator('#heading-title')).toHaveValue('Page 2', { timeout: 10_000 });
  await page.locator('#heading-level').selectOption('2');
  await headingDialog.locator('button[type="submit"]').click();
  const tocDialog = page.locator('#toc-dialog');
  await expect(tocDialog).toBeVisible();
  await expect(tocDialog.locator('[data-toc="enabled"]')).toBeChecked();
  await expect(tocDialog.locator('.toc-title')).toHaveValue('Page 2');
  await tocDialog.locator('button[type="submit"]').click();
  await expect(page.locator('.toc-card img')).toHaveCount(1, { timeout: 20_000 });
  await expect(cards(page).nth(1).locator('.badge')).toContainText('見出し');

  // 目次ページがあれば、見出しを付けるとそのまま反映する（作る画面には入らない）
  await cards(page).nth(3).locator('[data-op="more"]').click();
  await menu.locator('[data-menu="heading"]').click();
  await page.locator('#heading-title').fill('付録');
  await headingDialog.locator('button[type="submit"]').click();
  await expect(page.locator('#toast')).toContainText('目次ページに入ります');
  await expect(tocDialog).toBeHidden();
  expect(await page.evaluate(() => window.__relapdf.getDoc().pages[3].headings)).toEqual([{ title: '付録', level: 1 }]);

  // 複製：すぐ後ろにコピーが入る（見出しは写さない）
  await cards(page).nth(1).locator('[data-op="more"]').click();
  await menu.locator('[data-menu="duplicate"]').click();
  await expect(cards(page)).toHaveCount(5);
  const pages = await page.evaluate(() => window.__relapdf.getDoc().pages.map((p) => [p.content.pageIndex, p.headings?.length ?? 0]));
  expect(pages).toEqual([[0, 0], [1, 1], [1, 0], [2, 0], [3, 1]]);

  // 目次ページのカードを押すと、レイアウトを編集する画面
  await page.locator('.toc-card .thumb').click();
  await expect(tocDialog).toBeVisible();
  await tocDialog.locator('[data-toc="style"]').selectOption('classic');
  await tocDialog.locator('button[type="submit"]').click();
  await openExportSettings(page);
  await expect(page.locator('#toc-status')).toContainText('クラシック');
});
