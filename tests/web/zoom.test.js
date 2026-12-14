import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampZoom, pinchDistance, videoRegionToPhoto, visibleVideoRegion } from '../../src/web/zoom.js';

const near = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} ≈ ${b}`);

test('ズームなしなら、映像全体が見えている', () => {
  const r = visibleVideoRegion({ containerWidth: 390, containerHeight: 800, videoWidth: 1920, videoHeight: 1080 });
  assert.deepEqual(r, { sx: 0, sy: 0, sw: 1920, sh: 1080 });
});

test('縦長の画面で横長の映像を2倍にすると、横は半分、縦は（上下に余白があれば）全部見える', () => {
  const r = visibleVideoRegion({ containerWidth: 400, containerHeight: 800, videoWidth: 1600, videoHeight: 1200, zoom: 2 });
  near(r.sw, 800);
  near(r.sx, 400);
  near(r.sh, 1200); // 映像の高さ 300px × 2 = 600px は 800px に収まる
  near(r.sy, 0);
});

test('3倍にすると、縦も画面からはみ出して切り取られる', () => {
  const r = visibleVideoRegion({ containerWidth: 400, containerHeight: 800, videoWidth: 1600, videoHeight: 1200, zoom: 3 });
  near(r.sw, 1600 / 3);
  near(r.sh, 800 / 0.75); // 見えている高さ 800px ÷ 倍率（0.25 × 3）
  near(r.sy, (1200 - 800 / 0.75) / 2);
});

test('ピンチの距離と、ズームの値をそろえる', () => {
  assert.equal(pinchDistance({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
  assert.equal(clampZoom(2.345, 1, 4), 2.3);
  assert.equal(clampZoom(9, 1, 4), 4);
  assert.equal(clampZoom(0.5, 1, 4), 1);
});

test('写真として撮った画像：16:9 の映像は、4:3 の写真の長い辺いっぱいの中央にあたる', () => {
  // 縦長（端末を縦に持ったとき）：映像 1080×1920、写真 3024×4032。映像は写真の縦いっぱい・横は真ん中 2268px
  const r = videoRegionToPhoto(null, 1080, 1920, 3024, 4032);
  near(r.sy, 0);
  near(r.sh, 4032);
  near(r.sw, 2268);
  near(r.sx, 378);
  // デジタルズームで真ん中の半分を切り取ったとき
  const z = videoRegionToPhoto({ sx: 270, sy: 480, sw: 540, sh: 960 }, 1080, 1920, 3024, 4032);
  near(z.sw, 1134);
  near(z.sx, 945);
  near(z.sy, 1008);
  near(z.sh, 2016);
});

test('写真として撮った画像：縦長・横長の向きが映像と違えば、合わせない', () => {
  assert.equal(videoRegionToPhoto(null, 1080, 1920, 4032, 3024), null);
  assert.ok(videoRegionToPhoto(null, 1920, 1080, 4032, 3024));
});
