// 画面テスト：使い勝手の改善（v0.7.1）
// 何でも元に戻せる・やり直せる、変えた内容を捨てる前の確認、注釈の「1つ戻す」と前後のページへの移動、
// スマホの詳細モードの書き出し欄、白紙の大きさ、段階を移ったときのお知らせ、かんたんモードの圧縮
import { test, expect } from '@playwright/test';
import { openExportSettings } from './helpers.js';

const fixture = (name) => new URL(`../fixtures/${name}`, import.meta.url).pathname;
const cards = (page) => page.locator('.page-card');
const getDoc = (page) => page.evaluate(() => window.__relapdf.getDoc());
const rotations = async (page) => (await getDoc(page)).pages.map((p) => p.rotation);
const annotations = (page, i = 0) => page.evaluate((index) => window.__relapdf.getDoc().pages[index].annotations ?? [], i);

async function openPdf(page) {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('sample-3pages.pdf')]);
  await expect(page.locator('.page-card .thumb img[src^="blob:"]')).toHaveCount(3);
  await page.evaluate(() => document.querySelector('#page-grid').scrollIntoView());
}

async function select(page, index) {
  if (!(await cards(page).nth(index).evaluate((el) => el.classList.contains('selected')))) {
    await cards(page).nth(index).locator('.select-box').click();
  }
}

/** ページの絵の上を、割合で指定してなぞる */
async function dragOn(page, [x1, y1], [x2, y2]) {
  const box = await page.locator('#annotator-page').boundingBox();
  await page.mouse.move(box.x + box.width * x1, box.y + box.height * y1);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 6 });
  await page.mouse.up();
}

async function waitAnnotator(page) {
  await expect(page.locator('#annotator')).toBeVisible();
  await expect(page.locator('#annotator')).not.toHaveClass(/loading/);
}

test('回転・移動・削除などを、ボタンで何回でも元に戻し、やり直せる', async ({ page }) => {
  await openPdf(page);
  const undoButton = page.locator('#workspace [data-action="undo"]');
  const redoButton = page.locator('#workspace [data-action="redo"]');
  // ファイルの追加も元に戻せる
  await expect(undoButton).toHaveAttribute('title', /追加/);
  await expect(redoButton).toBeDisabled();

  await cards(page).nth(0).locator('[data-op="rotate"]').click();
  await cards(page).nth(1).locator('[data-op="rotate"]').click();
  await cards(page).nth(2).locator('[data-op="delete"]').click();
  await expect(cards(page)).toHaveCount(2);
  await expect(undoButton).toHaveAttribute('title', /削除/);

  await undoButton.click();
  await expect(cards(page)).toHaveCount(3);
  await expect(page.locator('#toast')).toContainText('元に戻しました（削除）');
  await undoButton.click();
  expect(await rotations(page)).toEqual([90, 0, 0]);
  await undoButton.click();
  expect(await rotations(page)).toEqual([0, 0, 0]);
  await expect(undoButton).toHaveAttribute('title', /追加/);

  // やり直す
  await redoButton.click();
  expect(await rotations(page)).toEqual([90, 0, 0]);
  await expect(page.locator('#toast')).toContainText('やり直しました（回転）');
  // 別の操作をしたら、やり直しはできなくなる
  await cards(page).nth(2).locator('[data-op="rotate"]').click();
  await expect(redoButton).toBeDisabled();
});

test('キーボード：Ctrl/⌘+Z で元に戻し、Ctrl/⌘+Shift+Z でやり直す。お知らせの「元に戻す」は、その操作だけを戻す', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'pc', 'キーボードはPCだけ');
  await openPdf(page);
  await cards(page).nth(0).locator('[data-op="rotate"]').click();
  await page.keyboard.press('ControlOrMeta+z');
  expect(await rotations(page)).toEqual([0, 0, 0]);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  expect(await rotations(page)).toEqual([90, 0, 0]);

  // 削除のあとに別の操作をしてから、お知らせの「元に戻す」を押しても、別の操作は戻さない
  await cards(page).nth(2).locator('[data-op="delete"]').click();
  await expect(page.locator('#toast-action')).toHaveText('元に戻す');
  await cards(page).nth(0).locator('[data-op="rotate"]').click();
  await page.click('#toast-action');
  expect(await rotations(page)).toEqual([180, 0]);
  await expect(page.locator('#toast')).toContainText('上の「元に戻す」ボタンで順に戻してください');
});

test('注釈：「1つ戻す」で直前の変更を取り消し、前後のページに移って、まとめて保存する', async ({ page }) => {
  await openPdf(page);
  await select(page, 0);
  await page.click('[data-action="open-annotator"]');
  await waitAnnotator(page);
  await expect(page.locator('#annotator-page-label')).toHaveText('1 / 3ページ');
  const undoButton = page.locator('[data-annot="undo"]');
  await expect(undoButton).toBeDisabled();

  await page.click('[data-tool="rect"]');
  await dragOn(page, [0.1, 0.1], [0.4, 0.3]);
  await page.click('[data-tool="ellipse"]');
  await dragOn(page, [0.5, 0.5], [0.8, 0.7]);
  await expect(page.locator('#annotator-svg .ann')).toHaveCount(2);
  await undoButton.click();
  await expect(page.locator('#annotator-svg .ann')).toHaveCount(1);

  // 次のページに移って書き、前のページに戻っても、書いたものは残っている
  await page.click('[data-annot="next"]');
  await waitAnnotator(page);
  await expect(page.locator('#annotator-page-label')).toHaveText('2 / 3ページ');
  await expect(page.locator('#annotator-svg .ann')).toHaveCount(0);
  await page.click('[data-tool="line"]');
  await dragOn(page, [0.2, 0.2], [0.6, 0.6]);
  await page.click('[data-annot="prev"]');
  await waitAnnotator(page);
  await expect(page.locator('#annotator-svg .ann')).toHaveCount(1);

  await page.click('[data-annot="apply"]');
  await expect(page.locator('#toast')).toContainText('2ページの注釈を保存しました');
  expect((await annotations(page, 0)).map((a) => a.type)).toEqual(['rect']);
  expect((await annotations(page, 1)).map((a) => a.type)).toEqual(['line']);
  expect(await annotations(page, 2)).toEqual([]);

  // 2ページ分の注釈は、元に戻す1回で戻る
  await page.click('#workspace [data-action="undo"]');
  expect(await annotations(page, 0)).toEqual([]);
  expect(await annotations(page, 1)).toEqual([]);
});

test('注釈：キャンセル・Esc・「戻る」では、書いたものを捨てる前に確かめる', async ({ page }, testInfo) => {
  await openPdf(page);
  await select(page, 0);
  await page.click('[data-action="open-annotator"]');
  await waitAnnotator(page);
  await page.click('[data-tool="rect"]');
  await dragOn(page, [0.1, 0.1], [0.4, 0.3]);

  if (testInfo.project.name === 'pc') {
    // Esc は、まず選んでいる注釈を外すだけ（閉じない）
    await page.keyboard.press('Escape');
    await expect(page.locator('#annotator')).toBeVisible();
    await expect(page.locator('#annotator-svg .sel-outline')).toHaveCount(0);
    await expect(page.locator('#confirm-dialog')).toBeHidden();
    // 何も選んでいないときの Esc は、閉じる前に確かめる。Esc でもう一度押すと、編集に戻る
    await page.keyboard.press('Escape');
    await expect(page.locator('#confirm-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#confirm-dialog')).toBeHidden();
    await expect(page.locator('#annotator')).toBeVisible();
  }

  // スマホの「戻る」：確かめる。「編集に戻る」なら書いたものは残る
  await page.goBack();
  await expect(page.locator('#confirm-dialog')).toBeVisible();
  await page.click('#confirm-cancel');
  await expect(page.locator('#annotator')).toBeVisible();
  await expect(page.locator('#annotator-svg .ann')).toHaveCount(1);

  // キャンセル → 捨てて閉じる
  await page.click('[data-annot="cancel"]');
  await expect(page.locator('#confirm-title')).toHaveText('注釈の変更を捨てますか？');
  await page.click('#confirm-ok');
  await expect(page.locator('#annotator')).toBeHidden();
  expect(await annotations(page, 0)).toEqual([]);
});

test('トリミング：範囲を変えてからキャンセルすると、捨てる前に確かめる', async ({ page }) => {
  await openPdf(page);
  await select(page, 0);
  await page.click('[data-action="open-cropper"]');
  await expect(page.locator('#cropper')).not.toHaveClass(/loading/);
  // 何も変えずにキャンセル：すぐ閉じる
  await page.click('[data-crop="cancel"]');
  await expect(page.locator('#cropper')).toBeHidden();
  await expect(page.locator('#confirm-dialog')).toBeHidden();

  await page.click('[data-action="open-cropper"]');
  await expect(page.locator('#cropper')).not.toHaveClass(/loading/);
  const handle = page.locator('#cropper-svg [data-handle="se"]');
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 60, box.y - 80, { steps: 5 });
  await page.mouse.up();
  await page.click('[data-crop="cancel"]');
  await expect(page.locator('#confirm-dialog')).toBeVisible();
  await page.click('#confirm-ok');
  await expect(page.locator('#cropper')).toBeHidden();
  expect((await getDoc(page)).pages[0].crop ?? null).toBeNull();
});

test('白紙は、すぐ前のページと同じ大きさ・向きで入れる', async ({ page }) => {
  await openPdf(page);
  // 3ページ目は縦長のページに「90度回転」が付いている（画面では横長）
  await select(page, 2);
  await page.click('[data-action="insert-blank"]');
  await expect(cards(page)).toHaveCount(4);
  let blank = (await getDoc(page)).pages[3].content;
  expect([Math.round(blank.width), Math.round(blank.height)]).toEqual([842, 595]);

  // 1ページ目（縦長）：自分で回転すると、横長の白紙になる
  await cards(page).nth(2).locator('.select-box').click(); // 選択を外す
  await cards(page).nth(0).locator('[data-op="rotate"]').click();
  await select(page, 0);
  await page.click('[data-action="insert-blank"]');
  await expect(cards(page)).toHaveCount(5);
  blank = (await getDoc(page)).pages[1].content;
  expect([Math.round(blank.width), Math.round(blank.height)]).toEqual([842, 595]);
});

test('スマホの詳細モード：書き出し欄はたたんで、読み込んだページが見えるようにする', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'pc', 'スマホの画面だけ');
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('sample-3pages.pdf')]);
  await expect(page.locator('.page-card .thumb img[src^="blob:"]')).toHaveCount(3);
  await page.evaluate(() => scrollTo({ top: 0 }));

  await expect(page.locator('#file-name')).toBeHidden();
  await expect(page.locator('#export-bar [data-action="export"]')).toBeVisible();
  // 書き出し欄は画面の高さの4分の1より低く、1ページ目は画面の中に見えている
  const viewport = page.viewportSize();
  const bar = await page.locator('#export-bar').boundingBox();
  expect(bar.height).toBeLessThan(viewport.height / 4);
  const first = await cards(page).nth(0).boundingBox();
  expect(first.y).toBeLessThan(bar.y);

  // 「設定」で開く・たたむ
  await page.click('#export-toggle');
  await expect(page.locator('#export-toggle')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#file-name')).toBeVisible();
  await page.click('#export-toggle');
  await expect(page.locator('#file-name')).toBeHidden();

  // 道具のボタンは折り返さず、横に1列に並ぶ
  const tops = await page.locator('.tool-group').nth(1).locator('.btn').evaluateAll((buttons) => buttons.map((b) => b.offsetTop));
  expect(new Set(tops).size).toBe(1);
});

test('かんたんモード：「補正を外す」のお知らせは、次の段階に進むと消える', async ({ page }) => {
  await page.goto('./');
  await page.click('[data-mode="easy"]');
  await page.setInputFiles('#input-photos', [fixture('document-photo.jpg')]);
  await expect(page.locator('#toast-action')).toHaveText('補正を外す');
  await expect(page.locator('#toast')).toHaveClass(/show/);
  await page.click('[data-action="go-save"]');
  await expect(page.locator('#toast')).not.toHaveClass(/show/);
});

test('PDFの圧縮は、かんたんモードでも同じ設定を使い、そのことを保存の画面に出す', async ({ page }) => {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('sample-3pages.pdf')]);
  await expect(cards(page)).toHaveCount(3);
  await openExportSettings(page);
  await page.selectOption('#compress', 'strong');
  await page.click('[data-mode="easy"]');
  await page.click('[data-action="go-save"]');
  await expect(page.locator('#compress-status')).toBeVisible();
  await expect(page.locator('#compress-status')).toContainText('PDFの圧縮：強め');
});
