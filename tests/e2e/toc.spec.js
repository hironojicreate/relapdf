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

  // 3ページ目の［…］→ しおり作成で見出しを付けると、目次ページを作る画面に進む
  await cards(page).nth(2).locator('[data-op="more"]').click();
  await page.locator('#card-menu [data-menu="heading"]').click();
  await page.locator('#heading-title').fill('第2部 データ');
  await page.locator('#heading-dialog button[type="submit"]').click();
  const dialog = page.locator('#toc-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#toc-heading')).toHaveText('目次ページを作る');
  await expect(dialog.locator('#toc-submit')).toHaveText('作成');
  await expect(dialog.locator('[data-action="toc-remove-page"]')).toBeHidden();
  await expect(dialog.locator('#toc-original-count')).toHaveText('（しおり5件・リンク3件）');
  await expect(dialog.locator('#toc-keep')).toBeChecked();
  await dialog.locator('[data-toc="style"]').selectOption('band');
  await dialog.locator('[data-toc="color"]').selectOption('green');
  await expect(page.locator('#toc-preview-img')).toHaveAttribute('src', /^blob:/, { timeout: 20_000 });
  await expect(dialog.locator('#toc-preview-caption')).toHaveText('見本（1ページ目）');
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toBeHidden();
  await openExportSettings(page);
  await expect(page.locator('#toc-status')).toContainText('見出し1件・目次ページ（モダン（色の帯））');
  await expect(cards(page).nth(2).locator('.badge')).toHaveText('第2部 データ ↩');

  // ページの一覧に、目次ページのカードが入る（最初のページの前）
  const tocCard = page.locator('.toc-card');
  await expect(tocCard).toHaveCount(1);
  await expect(tocCard.locator('img')).toHaveAttribute('src', /^blob:/, { timeout: 20_000 });
  await expect(page.locator('#page-grid > li').first()).toHaveClass(/toc-card/);
  await expect(cards(page)).toHaveCount(4);

  // 目次ページのカードの画像を押すとプレビューが開き、リンクを押すとそのページへ移る
  await tocCard.locator('.thumb').click();
  const preview = page.locator('#preview-dialog');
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

test('上の「目次ページ」ボタンで作る・編集する・なくす。なくしても見出しは残る', async ({ page }) => {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('sample-3pages.pdf')]);
  await expect(cards(page)).toHaveCount(3);
  const dialog = page.locator('#toc-dialog');

  // 見出しがまだないときは、見本の代わりに付け方を知らせる
  await page.click('[data-action="open-toc"]');
  await expect(dialog.locator('#toc-heading')).toHaveText('目次ページを作る');
  await expect(dialog.locator('#toc-preview-caption')).toContainText('しおり作成', { timeout: 20_000 });
  await expect(dialog.locator('#toc-keep-field')).toBeVisible();
  await dialog.locator('[data-action="toc-cancel"]').click();

  await cards(page).nth(0).locator('[data-op="more"]').click();
  await page.locator('#card-menu [data-menu="heading"]').click();
  await page.locator('#heading-title').fill('はじめに');
  await page.locator('#heading-dialog button[type="submit"]').click();
  await expect(dialog).toBeVisible();
  await dialog.locator('#toc-submit').click();
  await openExportSettings(page);
  await expect(page.locator('#toc-status')).toContainText('見出し1件・目次ページ（シンプル）');
  await expect(page.locator('.toc-card img')).toHaveCount(1, { timeout: 20_000 });

  // 編集：カードの「レイアウトを編集」から。名前を変えて決定
  await page.locator('.toc-card [data-action="edit-toc-layout"]').click();
  await expect(dialog.locator('#toc-heading')).toHaveText('目次ページの編集');
  await dialog.locator('[data-toc="title"]').fill('もくじ');
  await dialog.locator('#toc-submit').click();
  await expect(page.locator('#toast')).toContainText('目次ページを変えました');
  expect(await page.evaluate(() => window.__relapdf.getDoc().toc.page.title)).toBe('もくじ');

  // なくす：見出しは残る
  await page.click('[data-action="open-toc"]');
  await dialog.locator('[data-action="toc-remove-page"]').click();
  await expect(page.locator('#toast')).toContainText('目次ページをなくしました');
  await expect(page.locator('.toc-card')).toHaveCount(0);
  await expect(page.locator('#toc-status')).toContainText('見出し1件');
  await expect(cards(page).nth(0).locator('.badge')).toHaveText('はじめに ↩');

  // 見出しがあるページは「しおり編集」。しおり（見出し）を削除すると「しおり作成」に戻る
  await cards(page).nth(0).locator('[data-op="more"]').click();
  await expect(page.locator('#card-menu [data-menu="heading"]')).toHaveText('しおり編集');
  await page.locator('#card-menu [data-menu="heading"]').click();
  await expect(page.locator('#heading-dialog-title')).toHaveText('しおり編集（見出し）');
  await expect(page.locator('#heading-title')).toHaveValue('はじめに');
  await expect(page.locator('#heading-dialog [data-action="heading-clear"]')).toHaveText('しおり（見出し）を削除');
  await page.locator('#heading-dialog [data-action="heading-clear"]').click();
  await expect(page.locator('#toc-status')).toBeHidden();
  await cards(page).nth(0).locator('[data-op="more"]').click();
  await expect(page.locator('#card-menu [data-menu="heading"]')).toHaveText('しおり作成');
});

test('ページの［…］から、複製と、しおり作成（見出し）ができる。目次ページのカードのボタンでレイアウトを編集する', async ({ page }) => {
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
  await expect(tocDialog.locator('#toc-heading')).toHaveText('目次ページを作る');
  await tocDialog.locator('button[type="submit"]').click();
  await expect(page.locator('.toc-card img')).toHaveCount(1, { timeout: 20_000 });
  await expect(cards(page).nth(1).locator('.badge')).toHaveText('Page 2 ↩');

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

  // 目次ページのカードの「レイアウトを編集」で、レイアウトを編集する画面
  await page.locator('.toc-card [data-action="edit-toc-layout"]').click();
  await expect(tocDialog).toBeVisible();
  await tocDialog.locator('[data-toc="style"]').selectOption('classic');
  await tocDialog.locator('button[type="submit"]').click();
  await openExportSettings(page);
  await expect(page.locator('#toc-status')).toContainText('クラシック');
});

test('しおり作成で「目次に戻る」リンクを付ける（文字と場所を変えられ、次も同じ設定から始まる）。札は見出しの文字', async ({ page }) => {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('outline.pdf')]);
  await expect(page.locator('.page-card .thumb img[src^="blob:"]')).toHaveCount(4);

  await cards(page).nth(1).locator('[data-op="more"]').click();
  await page.locator('#card-menu [data-menu="heading"]').click();
  const headingDialog = page.locator('#heading-dialog');
  await page.locator('#heading-title').fill('第1章 とても長い見出しの例です');
  // はじめから付ける設定になっている
  await expect(page.locator('#back-link-enabled')).toBeChecked();
  await expect(page.locator('#back-link-text')).toHaveValue('目次に戻る');
  await page.locator('#back-link-text').fill('もくじへ');
  await page.locator('#back-link-position').selectOption('bottom-left');
  await headingDialog.locator('button[type="submit"]').click();
  await page.locator('#toc-dialog #toc-submit').click();
  await expect(page.locator('.toc-card img')).toHaveCount(1, { timeout: 20_000 });
  // 札は見出しの始めの数文字と、目次に戻るリンクの印
  await expect(cards(page).nth(1).locator('.badge')).toHaveText('第1章 とても長… ↩');

  // 次のページでは、前に使った文字と場所から始まる
  await cards(page).nth(2).locator('[data-op="more"]').click();
  await page.locator('#card-menu [data-menu="heading"]').click();
  await expect(page.locator('#back-link-enabled')).toBeChecked();
  await expect(page.locator('#back-link-text')).toHaveValue('もくじへ');
  // 外すと、文字と場所の欄は隠れる
  await page.locator('#back-link-enabled').uncheck();
  await expect(page.locator('#back-link-text')).toBeHidden();
  await expect(page.locator('#back-link-position')).toHaveValue('bottom-left');
  await headingDialog.locator('[data-action="heading-cancel"]').click();

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export"]:visible')]);
  const result = await readPdf(page, await readFile(await download.path()));
  // 目次ページ（1ページ目）の次から元のページ。2ページ目（元の2ページ目）の「もくじへ」は目次ページへ
  expect(result.pages[2].text).toContain('もくじへ');
  expect(result.pages[2].links).toContain(0);
  expect(result.pages[3].links).not.toContain(0);
});

test('目次ページのカードを、ほかのページと同じようにドラッグで好きな場所へ動かせる', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'pc', 'マウスでのドラッグはPCで確かめる');
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('sample-3pages.pdf')]);
  await expect(cards(page)).toHaveCount(3);
  await cards(page).nth(0).locator('[data-op="more"]').click();
  await page.locator('#card-menu [data-menu="heading"]').click();
  await page.locator('#heading-title').fill('はじめに');
  await page.locator('#heading-dialog button[type="submit"]').click();
  await page.locator('#toc-dialog #toc-submit').click();
  await expect(page.locator('.toc-card img')).toHaveCount(1, { timeout: 20_000 });
  const order = () => page.locator('.page-grid > li').evaluateAll((items) => items.map((li) => (li.classList.contains('toc-card') ? '目次' : li.querySelector('.page-no').textContent)));
  expect(await order()).toEqual(['目次', '1', '2', '3']);

  // 目次ページを、2ページ目の後ろへ
  const drag = async (from, to) => {
    const a = await from.locator('.thumb').boundingBox();
    const b = await to.locator('.thumb').boundingBox();
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width * 0.8, b.y + b.height / 2, { steps: 8 });
    await page.mouse.up();
  };
  await drag(page.locator('.toc-card'), cards(page).nth(1));
  await expect(page.locator('#toast')).toContainText('目次ページを2ページ目の後ろに移動しました');
  await expect(page.locator('.toc-card img')).toHaveCount(1, { timeout: 20_000 });
  expect(await order()).toEqual(['1', '2', '目次', '3']);
  // 目次ページをつかんでも、ページを囲んで選んだことにはならない
  await expect(page.locator('.page-card.selected')).toHaveCount(0);

  // ページを目次ページの後ろへ動かしても、目次ページは同じ場所に残る（1ページ目を、目次ページの後ろへ）
  await drag(cards(page).nth(0), page.locator('.toc-card'));
  await expect(page.locator('.toc-card img')).toHaveCount(1, { timeout: 20_000 });
  expect(await order()).toEqual(['1', '目次', '2', '3']);
  expect(await page.evaluate(() => window.__relapdf.getDoc().pages.map((p) => p.content.pageIndex))).toEqual([1, 0, 2]);

  // 元に戻すと、目次ページも前の場所へ
  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.toc-card img')).toHaveCount(1, { timeout: 20_000 });
  expect(await order()).toEqual(['1', '2', '目次', '3']);

  // できたPDFでも、置いた場所に入る（目次ページは3ページ目。行を押すと「はじめに」の1ページ目へ）
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export"]:visible')]);
  const result = await readPdf(page, await readFile(await download.path()));
  expect(result.pages).toHaveLength(4);
  expect(result.pages[2].links).toContain(0);
  expect(result.outline.map((e) => [e.title, e.page])).toEqual([
    ['はじめに', 0],
    ['目次', 2],
  ]);
});
