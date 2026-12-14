import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyBrightness, brightnessFactor, applyDocumentFilter } from '../../src/core/color.js';

test('明るさの値を倍率にする（-1で半分、0でそのまま、+1で2倍）', () => {
  assert.equal(brightnessFactor(0), 1);
  assert.equal(brightnessFactor(1), 2);
  assert.equal(brightnessFactor(-1), 0.5);
  assert.equal(brightnessFactor(0.5), 1.414);
  assert.equal(brightnessFactor(5), 2, '範囲外は端の値にする');
  assert.equal(brightnessFactor('abc'), 1);
});

test('明るさを変える：色だけ変えて、透明度は変えない。白は白のまま', () => {
  const image = { data: new Uint8ClampedArray([100, 50, 200, 128, 255, 255, 255, 255]), width: 2, height: 1 };
  applyBrightness(image, 2);
  assert.deepEqual([...image.data], [200, 100, 255, 128, 255, 255, 255, 255]);
  applyBrightness(image, 0.5);
  assert.deepEqual([...image.data.slice(0, 4)], [100, 50, 128, 128]);
});

// ---- 書類モード ----

/** 左が暗く右が明るい（照明のムラ）紙に、文字の線と赤い印鑑がある絵 */
function unevenPage(width = 240, height = 320) {
  const data = new Uint8ClampedArray(width * height * 4);
  const paperAt = (x) => 140 + (x / width) * 100; // 140〜240
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const paper = paperAt(x);
      let rgb = [paper, paper * 0.98, paper * 0.94];
      if (y % 20 < 3 && x > 20 && x < 220) rgb = [paper * 0.3, paper * 0.3, paper * 0.3];
      if (Math.hypot(x - 180, y - 280) < 14) rgb = [paper * 0.85, paper * 0.25, paper * 0.25];
      data.set([...rgb, 255], (y * width + x) * 4);
    }
  }
  return { data, width, height };
}

const pixel = (img, x, y) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)];

test('書類モード：暗い所も明るい所も、紙は白に、文字は黒くなる', () => {
  const img = applyDocumentFilter(unevenPage());
  for (const x of [10, 60, 120, 200, 235]) {
    const [r, g, b] = pixel(img, x, 10);
    assert.ok(Math.min(r, g, b) >= 245, `紙 x=${x}: ${r},${g},${b}`);
  }
  for (const x of [30, 120, 210]) {
    const [r] = pixel(img, x, 41);
    assert.ok(r <= 60, `文字 x=${x}: ${r}`);
  }
});

test('書類モード：印鑑の赤は残る', () => {
  const [r, g, b] = pixel(applyDocumentFilter(unevenPage()), 180, 280);
  assert.ok(r > 180 && g < 80 && b < 80, `${r},${g},${b}`);
});

test('書類モード：大きな黒い文字の中も、白く抜けない', () => {
  const width = 200;
  const height = 200;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = x > 70 && x < 90 && y > 40 && y < 160 ? 40 : 220; // 太い縦棒（見出しの太い文字のつもり）
      data.set([v, v, v, 255], (y * width + x) * 4);
    }
  }
  const img = applyDocumentFilter({ data, width, height });
  assert.ok(pixel(img, 80, 100)[0] <= 40, '太い線の真ん中');
  assert.ok(pixel(img, 150, 100)[0] >= 245, '紙');
});

/** くっきりした影（右下が暗い）のかかった紙に、文字の線がある絵。noise を付けると暗い所ほどざらつく */
function shadowPage({ width = 300, height = 400, shade = 0.5, noise = 0 } = {}) {
  const data = new Uint8ClampedArray(width * height * 4);
  let seed = 1;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const light = x > 150 && y > 200 ? shade : 1;
      let v = 235 * light;
      if (y % 25 < 3 && x > 20 && x < 280) v *= 0.25;
      v += random() * noise;
      data.set([v, v, v, 255], (y * width + x) * 4);
    }
  }
  return { data, width, height };
}

test('書類モード：細い線や小さな文字の灰色は、濃くして残す（薄くしない）', () => {
  const width = 200;
  const height = 120;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // 紙は 235。1px の細い横線（ぼやけて 150 くらいの灰色に写ったもの）を何本か
      const v = y % 12 === 6 && x > 20 && x < 180 ? 150 : 235;
      data.set([v, v, v, 255], (y * width + x) * 4);
    }
  }
  const img = applyDocumentFilter({ data, width, height });
  assert.ok(pixel(img, 100, 54)[0] <= 120, `細い線: ${pixel(img, 100, 54)[0]}`);
  assert.ok(pixel(img, 100, 50)[0] >= 245, '紙');
});

test('書類モード：影のふちが灰色の帯で残らない', () => {
  const img = applyDocumentFilter(shadowPage());
  // 影の中の、ふちのすぐ近く（文字の行のあいだ）
  // 影の角のすぐそば（5px）は、少しだけ灰色が残ってよい
  for (const [x, y, min] of [[155, 215, 232], [165, 240, 240], [200, 210, 240], [290, 390, 240], [155, 390, 232]]) {
    const [r] = pixel(img, x, y);
    assert.ok(r >= min, `影の中 (${x}, ${y}): ${r}`);
  }
  assert.ok(pixel(img, 200, 251)[0] <= 60, '影の中の文字は黒い');
});

test('書類モード：暗い所のざらつきは白にそろえる', () => {
  const img = applyDocumentFilter(shadowPage({ shade: 0.35, noise: 12 }));
  let gray = 0;
  let total = 0;
  for (let y = 230; y < 400; y++) {
    for (let x = 180; x < 300; x++) {
      if (y % 25 < 6 || y % 25 > 22) continue; // 文字の行とそのまわりは数えない
      total += 1;
      if (pixel(img, x, y)[0] < 230) gray += 1;
    }
  }
  assert.ok(gray / total < 0.02, `灰色の点 ${((gray / total) * 100).toFixed(1)}%`);
});

test('署名の画像：白い紙を透明にし、インクは残す。色をそろえられる', async () => {
  const { removeWhiteBackground, opaqueBounds } = await import('../../src/core/color.js');
  const width = 40;
  const height = 20;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // 少し灰色がかった紙に、横線のインク（10〜29列、8〜11行）
      const ink = x >= 10 && x < 30 && y >= 8 && y < 12;
      const v = ink ? 40 : 225 + ((x + y) % 5);
      data.set([v, v, v, 255], (y * width + x) * 4);
    }
  }
  const image = removeWhiteBackground({ data, width, height }, { color: [200, 0, 0] });
  const alpha = (x, y) => image.data[(y * width + x) * 4 + 3];
  assert.equal(alpha(2, 2), 0, '紙は透明');
  assert.equal(alpha(15, 9), 255, 'インクは不透明');
  assert.deepEqual([...image.data.subarray((9 * width + 15) * 4, (9 * width + 15) * 4 + 3)], [200, 0, 0]);
  assert.deepEqual(opaqueBounds(image), { x: 10, y: 8, width: 20, height: 4 });
});

// ---- 明るさ ----

test('明るさの曲線：明るくしても白と黒はそのまま、まん中が明るくなる', async () => {
  const { applyBrightnessCurve } = await import('../../src/core/color.js');
  const image = { data: new Uint8ClampedArray([0, 128, 255, 200, 64, 64, 64, 255]), width: 2, height: 1 };
  applyBrightnessCurve(image, 1);
  assert.deepEqual([...image.data.slice(0, 4)], [0, 181, 255, 200]);
  assert.equal(image.data[4], 128);
  applyBrightnessCurve(image, 0);
  assert.equal(image.data[4], 128, '0 なら変えない');
});

/** 明るさが lo〜hi に広がる、なめらかな絵（暗い写真のつもり） */
function rampImage(lo, hi, width = 64, height = 64) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    const v = lo + ((hi - lo) * p) / (width * height - 1);
    data.set([v, v * 0.9, v * 0.8, 255], p * 4);
  }
  return { data, width, height };
}

const meanLevel = (img) => {
  let sum = 0;
  for (let i = 0; i < img.data.length; i += 4) sum += img.data[i];
  return sum / (img.data.length / 4);
};

test('明るさの自動補正：暗い写真は明るくなる（倍率には上限がある）', async () => {
  const { applyAutoLevels } = await import('../../src/core/color.js');
  const img = applyAutoLevels(rampImage(5, 90));
  assert.ok(meanLevel(img) > 110, `平均 ${meanLevel(img)}`);
  const veryDark = applyAutoLevels(rampImage(0, 20));
  assert.ok(Math.max(...veryDark.data.filter((_, i) => i % 4 === 0)) <= 120, 'とても暗い写真を真っ白にはしない');
});

test('明るさの自動補正：明るさのちょうどよい写真は、ほとんど変わらない', async () => {
  const { applyAutoLevels } = await import('../../src/core/color.js');
  const before = rampImage(0, 255);
  const mean = meanLevel(before);
  const img = applyAutoLevels(before);
  assert.ok(Math.abs(meanLevel(img) - mean) < 3, `${mean} → ${meanLevel(img)}`);
});
