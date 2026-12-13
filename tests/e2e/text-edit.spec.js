// 画面テスト：文字・画像の編集（元からある文字を直す・消しゴム・画像を置く）
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const fixture = (name) => new URL(`../fixtures/${name}`, import.meta.url).pathname;
const cards = (page) => page.locator('.page-card');
const annotations = (page, i = 0) => page.evaluate((index) => window.__relapdf.getDoc().pages[index].annotations ?? [], i);

test.skip(({ isMobile }) => isMobile, '文字・画像の編集は詳細モード（PC）で確かめる');

async function openEditor(page) {
  await page.goto('./');
  await page.click('[data-mode="detail"]');
  await page.setInputFiles('#input-files', [fixture('text-edit.pdf')]);
  await expect(page.locator('.page-card .thumb img[src^="blob:"]')).toHaveCount(1);
  await cards(page).nth(0).locator('.thumb').click();
  await expect(page.locator('[data-action="open-annotator"]')).toHaveText('文字・画像の編集');
  await page.click('[data-action="open-annotator"]');
  await expect(page.locator('#annotator')).toBeVisible();
  await expect(page.locator('#annotator-title')).toHaveText('文字・画像の編集');
  await expect(page.locator('#annotator')).not.toHaveClass(/loading/);
  return page.locator('#annotator-page').boundingBox();
}

/** ページの絵の上を、割合で指定してなぞる */
async function dragOn(page, box, [x1, y1], [x2, y2]) {
  await page.mouse.move(box.x + box.width * x1, box.y + box.height * y1);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 6 });
  await page.mouse.up();
}

/** できたPDFの文字（ページごとに、文字のかたまりの一覧） */
async function readTexts(page, bytes) {
  return page.evaluate(async (b64) => {
    const pdfjs = await import('/vendor/pdfjs/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
    const pdf = await pdfjs.getDocument({ data: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) }).promise;
    const p = await pdf.getPage(1);
    return (await p.getTextContent()).items.map((item) => item.str).join('|');
  }, Buffer.from(bytes).toString('base64'));
}

/** 消したあとの絵ができるまで待つ */
async function waitBackground(page) {
  await page.waitForTimeout(400);
  await expect(page.locator('#annotator')).not.toHaveClass(/refreshing/);
}

test('元の文字の行を押して書き直し、消しゴムで別の行と画像を消す。元の文字は検索にも出てこない', async ({ page }) => {
  const box = await openEditor(page);

  // 文字を直す：押せる行が出る（上から「お支払い…」「Total…」「残す行」）
  await page.click('[data-tool="edit"]');
  const lines = page.locator('#annotator-svg .text-line');
  await expect(lines).toHaveCount(3);
  await lines.nth(1).click();
  const input = page.locator('#annotator-text');
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('Total 12000 yen');
  await page.keyboard.type('合計 15,000円'); // 入っている文字は選んであるので、置き換わる
  await page.keyboard.press('Control+Enter');
  await expect(input).toBeHidden();
  // 直した行は、押せる行から外れる
  await expect(lines).toHaveCount(2);

  // 直した文字の箱に、マーカーと色を付ける
  await page.click('[data-tool="select"]');
  const textItem = page.locator('#annotator-svg .ann .ann-text');
  await textItem.click();
  await page.selectOption('#annotator-marker', 'yellow');
  await page.click('[data-color="blue"]');
  await expect(page.locator('#annotator-size')).toHaveValue('custom'); // 元の行と同じ大きさ

  // 消しゴム：「残す行」（上から 842-600 = 242pt あたり）と画像
  await page.click('[data-tool="erase"]');
  await dragOn(page, box, [55 / 595, 225 / 842], [160 / 595, 250 / 842]);
  await page.click('[data-tool="erase"]');
  await dragOn(page, box, [290 / 595, 285 / 842], [510 / 595, 450 / 842]);
  await waitBackground(page);
  await page.click('[data-annot="apply"]');
  await expect(page.locator('#annotator')).toBeHidden();

  const list = await annotations(page);
  const text = list.find((a) => a.type === 'text');
  expect(text).toMatchObject({ text: '合計 15,000円', marker: 'yellow', color: 'blue' });
  expect(text.erase).toBeTruthy();
  expect(list.filter((a) => a.type === 'erase')).toHaveLength(2);

  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export"]:visible')]);
  const texts = await readTexts(page, await readFile(await download.path()));
  expect(texts).toContain('合計 15,000円');
  expect(texts).toContain('お支払い期限');
  expect(texts).not.toContain('Total');
  expect(texts).not.toContain('残す行');
});

test('直した行を空にすると、元の行を消すだけになる。Esc で、直す前に戻る', async ({ page }) => {
  await openEditor(page);
  await page.click('[data-tool="edit"]');
  const lines = page.locator('#annotator-svg .text-line');
  await expect(lines).toHaveCount(3);
  // Esc：作った文字の箱はなくなる
  await lines.nth(0).click();
  await page.keyboard.press('Escape');
  await expect(lines).toHaveCount(3);
  // 空にして決める：消すだけ
  await lines.nth(2).click();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Control+Enter');
  await expect(lines).toHaveCount(2);
  await waitBackground(page);
  await page.click('[data-annot="apply"]');
  const list = await annotations(page);
  expect(list.map((a) => a.type)).toEqual(['erase']);
});

test('ふつうの画像を、そのままの見た目でページに置く', async ({ page }) => {
  await openEditor(page);
  const chooser = page.waitForEvent('filechooser');
  await page.click('[data-annot="picture"]');
  await (await chooser).setFiles(fixture('photo-landscape.jpg'));
  await expect(page.locator('#annotator-svg .ann image')).toHaveCount(1);
  await page.click('[data-annot="apply"]');
  const list = await annotations(page);
  expect(list.map((a) => a.type)).toEqual(['image']);
  const source = await page.evaluate((id) => window.__relapdf.getDoc().sources[id], list[0].sourceId);
  expect(source.mimeType).toBe('image/jpeg');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export"]:visible')]);
  expect((await readFile(await download.path())).length).toBeGreaterThan(5000);
});

test('文字のフォントを明朝や、読み込んだフォント（.ttc から1つ選ぶ）にする。埋め込み禁止のフォントは使えない', async ({ page }) => {
  const box = await openEditor(page);
  // 明朝で文字を置く
  await page.selectOption('#annotator-font', 'mincho');
  await page.click('[data-tool="text"]');
  await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.5);
  await page.keyboard.type('明朝の文字');
  await page.keyboard.press('Control+Enter');
  // 置いた文字は選ばれたままなので、外してから次のフォントを選ぶ（選んだ文字があれば、そのフォントが変わる）
  await page.click('[data-tool="select"]');
  await page.mouse.click(box.x + box.width * 0.9, box.y + box.height * 0.95);

  // フォントを読み込む：埋め込み禁止のフォントは断る
  await page.selectOption('#annotator-font', '__add');
  const dialog = page.locator('#font-dialog');
  await expect(dialog).toBeVisible();
  await page.setInputFiles('#font-file', fixture('restricted.ttf'));
  await expect(page.locator('#font-error')).toContainText('埋め込みが禁じられている');
  await expect(page.locator('#font-submit')).toBeDisabled();
  // まとめたファイルから、2つ目のフォントを選んで読み込む
  await page.setInputFiles('#font-file', fixture('fonts-small.ttc'));
  await expect(page.locator('#font-choices input')).toHaveCount(2);
  await page.locator('#font-choices input').nth(1).check();
  await page.click('#font-submit');
  await expect(dialog).toBeHidden();
  await expect(page.locator('#annotator-font option:checked')).toHaveText('BIZ UDMincho');

  await page.click('[data-tool="text"]');
  await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.6);
  await page.keyboard.type('日本語');
  await page.keyboard.press('Control+Enter');
  await page.click('[data-annot="apply"]');

  const list = await annotations(page);
  expect(list.map((a) => a.font)).toEqual(['mincho', expect.stringMatching(/^user:/)]);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('[data-action="export"]:visible')]);
  const texts = await readTexts(page, await readFile(await download.path()));
  expect(texts).toContain('明朝の文字');
  expect(texts).toContain('日本語');
});
