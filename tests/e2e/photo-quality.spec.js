// 画面テスト：撮影した写真の画質と明るさ（写真として撮る・ライト・明るさの自動補正・補正画面の明るさ）
import { test, expect } from '@playwright/test';

const cards = (page) => page.locator('.page-card');
const loadedThumbs = (page) => page.locator('.page-card .thumb img[src^="blob:"]');
const pageState = (page, i = 0) => page.evaluate((index) => window.__relapdf.getDoc().pages[index], i);

/** サムネイル全体の平均の明るさ（読めないときは NaN を返し、expect.poll でやり直す） */
const thumbBrightness = (page, i = 0) =>
  cards(page)
    .nth(i)
    .locator('.thumb img[src^="blob:"]')
    .evaluate(async (img) => {
      try {
        await img.decode();
      } catch {
        return NaN;
      }
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let sum = 0;
      for (let k = 0; k < d.length; k += 4) sum += d[k] + d[k + 1] + d[k + 2];
      return sum / (d.length / 4) / 3;
    });

/** 暗い部屋で撮ったような、暗い写真（紙は写っていない）を作る */
async function darkPhoto(page) {
  const base64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 800;
    c.height = 600;
    const g = c.getContext('2d');
    const gradient = g.createLinearGradient(0, 0, 800, 600);
    gradient.addColorStop(0, 'rgb(10, 8, 6)');
    gradient.addColorStop(1, 'rgb(80, 70, 60)');
    g.fillStyle = gradient;
    g.fillRect(0, 0, 800, 600);
    g.fillStyle = 'rgb(90, 30, 30)';
    g.beginPath();
    g.arc(400, 300, 120, 0, Math.PI * 2);
    g.fill();
    return c.toDataURL('image/jpeg', 0.95).split(',')[1];
  });
  return { name: 'dark.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(base64, 'base64') };
}

test('かんたんモードで暗い写真を選ぶと、明るさを自動で整える。補正画面で明るさを変えられる', async ({ page }) => {
  await page.goto('./');
  await page.click('[data-mode="easy"]');
  await page.setInputFiles('#input-photos', [await darkPhoto(page)]);
  await expect(loadedThumbs(page)).toHaveCount(1);
  expect((await pageState(page)).filter).toBe('auto');
  // 元の写真の平均はおよそ 45。自動で明るくなっている
  let auto = 0;
  await expect.poll(async () => (auto = await thumbBrightness(page))).toBeGreaterThan(80);

  // 補正画面：書類モードでないので、明るさの欄が出ている
  await cards(page).nth(0).locator('[data-op="perspective"].icon-btn').click();
  await expect(page.locator('#editor')).not.toHaveClass(/loading/);
  await expect(page.locator('#editor-auto')).toBeChecked();
  await expect(page.locator('#editor-brightness-field')).toBeVisible();
  // 書類モードにすると、明るさの欄は隠れる
  await page.locator('#editor-document').check();
  await expect(page.locator('#editor-brightness-field')).toBeHidden();
  await expect(page.locator('#editor-auto-field')).toBeHidden();
  await page.locator('#editor-document').uncheck();
  await page.locator('#editor-brightness').fill('0.5');
  await expect(page.locator('#editor-brightness-value')).toHaveText('+50');
  await page.click('[data-editor="remove"]'); // 4点補正はしないで、明るさだけ決める
  await expect.poll(async () => (await pageState(page)).brightness).toBe(0.5);
  expect((await pageState(page)).filter).toBe('auto');
  await expect.poll(() => thumbBrightness(page)).toBeGreaterThan(auto + 15);

  // 元に戻すと、明るさも戻る
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await pageState(page)).brightness).toBeUndefined();
});

test('カメラ：ライトをつけられない端末では、ライトのボタンを出さない', async ({ page }) => {
  await page.goto('./');
  await page.click('[data-mode="easy"]');
  await page.click('#empty [data-action="camera"]');
  await expect(page.locator('#camera-shutter')).toBeEnabled();
  await expect(page.locator('#camera-torch')).toBeHidden();
});

test('カメラ：ライトをつけられる端末では、ボタンでつけたり消したりできる', async ({ page }) => {
  await page.addInitScript(() => {
    // テスト用のカメラにはライトがないので、あるふりをする
    window.__torch = [];
    const capabilities = MediaStreamTrack.prototype.getCapabilities;
    MediaStreamTrack.prototype.getCapabilities = function () {
      return { ...capabilities.call(this), torch: true };
    };
    const apply = MediaStreamTrack.prototype.applyConstraints;
    MediaStreamTrack.prototype.applyConstraints = function (constraints) {
      const torch = constraints?.advanced?.find((c) => 'torch' in c);
      if (torch) {
        window.__torch.push(torch.torch);
        return Promise.resolve();
      }
      return apply.call(this, constraints);
    };
  });
  await page.goto('./');
  await page.click('[data-mode="easy"]');
  await page.click('#empty [data-action="camera"]');
  const torch = page.locator('#camera-torch');
  await expect(torch).toBeVisible();
  await expect(torch).toHaveAttribute('aria-pressed', 'false');
  await torch.click();
  await expect(torch).toHaveAttribute('aria-pressed', 'true');
  await torch.click();
  await expect(torch).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => window.__torch)).toEqual([true, false]);
});

/**
 * 写真として撮る仕組み（ImageCapture）を、決まった絵を返すものに置き換える。
 * 絵は赤い地の真ん中（縦横半分）が青い。fail なら撮るのに失敗する
 */
async function stubStillCapture(page, { width, height, fail = false }) {
  await page.addInitScript(
    ({ width, height, fail }) => {
      window.__takePhotoCalls = 0;
      window.ImageCapture = class {
        constructor(track) {
          this.track = track;
        }
        async takePhoto() {
          window.__takePhotoCalls += 1;
          if (fail) throw new Error('撮れませんでした');
          const canvas = new OffscreenCanvas(width, height);
          const g = canvas.getContext('2d');
          g.fillStyle = '#ff0000';
          g.fillRect(0, 0, width, height);
          g.fillStyle = '#0000ff';
          g.fillRect(width / 4, height / 4, width / 2, height / 2);
          return canvas.convertToBlob({ type: 'image/png' });
        }
      };
    },
    { width, height, fail },
  );
}

/** カメラを開いて、真ん中の半分（デジタルズーム2倍）を2回撮る。撮れた写真の大きさと、四隅の色を返す */
function captureTwice(page) {
  return page.evaluate(async () => {
    const camera = await import('/src/web/camera.js');
    const video = document.createElement('video');
    document.body.append(video);
    await camera.startCamera(video);
    const region = { sx: video.videoWidth / 4, sy: video.videoHeight / 4, sw: video.videoWidth / 2, sh: video.videoHeight / 2 };
    const results = [];
    for (let k = 0; k < 2; k++) {
      const frame = await camera.captureFrame(video, { region });
      const bitmap = await createImageBitmap(frame.blob);
      const c = new OffscreenCanvas(bitmap.width, bitmap.height);
      const g = c.getContext('2d');
      g.drawImage(bitmap, 0, 0);
      const at = (x, y) => [...g.getImageData(x, y, 1, 1).data.slice(0, 3)];
      results.push({
        still: frame.still,
        width: frame.width,
        height: frame.height,
        video: [video.videoWidth, video.videoHeight],
        corners: [at(3, 3), at(bitmap.width - 4, bitmap.height - 4)],
      });
    }
    camera.stopCamera(video.srcObject, video);
    return { results, calls: window.__takePhotoCalls };
  });
}

const isBlue = ([r, g, b]) => b > 200 && r < 60 && g < 60;

test('カメラ：写真として撮れる端末では、映像の1コマより細かい写真を使い、見えていた範囲だけを残す', async ({ page }) => {
  await page.goto('./');
  const video = await page.evaluate(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 3840 }, height: { ideal: 2160 } } });
    const s = stream.getVideoTracks()[0].getSettings();
    stream.getTracks().forEach((t) => t.stop());
    return [s.width, s.height];
  });
  // 映像と同じ向きで、1.25倍細かい写真が撮れるふりをする
  await stubStillCapture(page, { width: video[0] * 1.25, height: video[1] * 1.25 });
  await page.reload();
  const { results, calls } = await captureTwice(page);
  expect(calls).toBe(2);
  for (const r of results) {
    expect(r.still).toBe(true);
    expect(r.width).toBe(Math.min(3508, Math.round(r.video[0] * 1.25 * 0.5)));
    // 真ん中の半分を切り取ったので、四隅まで青い（写真の中の位置が合っている）
    for (const color of r.corners) expect(isBlue(color), JSON.stringify(color)).toBe(true);
  }
});

test('カメラ：写真の向きが映像と違うとき・撮れないときは、映像の1コマを使う', async ({ page }) => {
  await page.goto('./');
  // 縦横が逆の写真（向きを合わせられない）
  await stubStillCapture(page, { width: 2700, height: 4800 });
  await page.reload();
  let { results } = await captureTwice(page);
  for (const r of results) {
    expect(r.still).toBe(false);
    expect(r.width).toBe(Math.round(r.video[0] / 2));
  }

  // 撮るのに失敗したら、それからは試さない
  await stubStillCapture(page, { width: 8000, height: 4500, fail: true });
  await page.reload();
  let calls;
  ({ results, calls } = await captureTwice(page));
  expect(results.map((r) => r.still)).toEqual([false, false]);
  expect(calls).toBe(1);
});
