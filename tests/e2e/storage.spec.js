// 画面テスト：端末内の保存領域（作業途中の自動保存・削除したときの片付け）
import { test, expect } from '@playwright/test';

const fixture = (name) => new URL(`../fixtures/${name}`, import.meta.url).pathname;
const cards = (page) => page.locator('.page-card');

/** 端末に保存されている元データ（写真・PDFの中身）の数 */
const storedSources = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const req = indexedDB.open('relapdf');
        req.onsuccess = () => {
          const db = req.result;
          const keys = db.transaction('sources').objectStore('sources').getAllKeys();
          keys.onsuccess = () => {
            resolve(keys.result.length);
            db.close();
          };
        };
      }),
  );

async function addPhotos(page, count) {
  await page.goto('./');
  await page.click('[data-mode="easy"]');
  const files = ['photo-landscape.jpg', 'photo-landscape.png', 'photo-exif-rotate90.jpg'].slice(0, count);
  await page.setInputFiles('#input-photos', files.map(fixture));
  await expect(cards(page)).toHaveCount(count);
  await expect.poll(() => storedSources(page)).toBe(count);
}

test('削除したページの中身は、元に戻せる間は端末に残し、読み込み直したら消す', async ({ page }) => {
  await addPhotos(page, 2);
  await cards(page).nth(0).locator('[data-op="delete"]').click();
  await expect(cards(page)).toHaveCount(1);
  await page.waitForTimeout(500);
  expect(await storedSources(page)).toBe(2); // 「元に戻す」で戻せる間は残す
  // 元に戻すと、写真も戻る
  await page.click('#workspace [data-action="undo"]');
  await expect(cards(page)).toHaveCount(2);
  await expect(page.locator('.page-card .thumb img[src^="blob:"]')).toHaveCount(2);

  // もう一度削除して読み込み直すと（履歴は消える）、使っていない中身は消える
  await cards(page).nth(0).locator('[data-op="delete"]').click();
  await expect(cards(page)).toHaveCount(1);
  await page.evaluate(() => window.__relapdf.flushSave());
  await page.reload();
  await expect(cards(page)).toHaveCount(1);
  await expect.poll(() => storedSources(page)).toBe(1);

  // 最初からやり直しても元に戻せる間は残し、読み込み直したら消す
  await page.click('[data-action="go-save"]');
  await page.click('#export-bar [data-action="restart"]');
  await expect(cards(page)).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(await storedSources(page)).toBe(1);
  await page.evaluate(() => window.__relapdf.flushSave());
  await page.reload();
  await expect(page.locator('#empty')).toBeVisible();
  await expect.poll(() => storedSources(page)).toBe(0);
});

test('作業の記録がないのに中身だけ残っていたら、起動したときに消す', async ({ page }) => {
  await addPhotos(page, 1);
  // アプリを閉じてから（閉じるときにも記録を保存するため）、作業の記録だけを消す（保存の途中で閉じた場合のつもり）
  await page.goto('./tests/fixtures/photo-landscape.png');
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const req = indexedDB.open('relapdf');
        req.onsuccess = () => {
          const tx = req.result.transaction('state', 'readwrite');
          tx.objectStore('state').clear();
          tx.oncomplete = () => resolve();
        };
      }),
  );
  await page.goto('./');
  await expect.poll(() => storedSources(page)).toBe(0);
});

test('端末の保存領域とのつながりが切れても、つなぎ直して保存を続ける（iPhoneで裏に回したとき）', async ({ page }) => {
  // 次の1回だけ、つながりが切れたことにする
  await page.addInitScript(() => {
    const original = IDBDatabase.prototype.transaction;
    window.__dropConnection = () => {
      IDBDatabase.prototype.transaction = function (...args) {
        IDBDatabase.prototype.transaction = original;
        this.close();
        throw new DOMException('The database connection is closing.', 'InvalidStateError');
      };
    };
  });
  await addPhotos(page, 1);
  await page.evaluate(() => window.__dropConnection());
  await page.setInputFiles('#input-photos', [fixture('photo-landscape.png')]);
  await expect(cards(page)).toHaveCount(2);
  await expect.poll(() => storedSources(page)).toBe(2);
  await expect(page.locator('#toast')).not.toHaveClass(/error/);

  await page.evaluate(() => window.__relapdf.flushSave());
  await page.reload();
  await expect(cards(page)).toHaveCount(2);
});
