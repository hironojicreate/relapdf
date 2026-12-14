import { test } from 'node:test';
import assert from 'node:assert/strict';
import { displayPageSize, fitLongSide, imagePageLayout, targetImageSize } from '../../src/core/layout.js';

const A4 = { short: 595.28, long: 841.89 };

test('A4：縦長の写真は縦向きのA4に、左右中央に収める', () => {
  const l = imagePageLayout(3000, 4000, 'a4');
  assert.equal(l.pageWidth, A4.short);
  assert.equal(l.pageHeight, A4.long);
  assert.equal(l.width, A4.short);
  assert.ok(l.height < A4.long);
  assert.ok(Math.abs(l.y - (A4.long - l.height) / 2) < 0.01);
  assert.equal(l.x, 0);
});

test('A4：横長の写真は横向きのA4にする', () => {
  const l = imagePageLayout(4000, 3000, 'a4');
  assert.equal(l.pageWidth, A4.long);
  assert.equal(l.pageHeight, A4.short);
  assert.equal(l.height, A4.short);
});

test('A4比率ちょうどの写真は余白なしで全面に置く', () => {
  const l = imagePageLayout(2480, 3508, 'a4');
  assert.ok(Math.abs(l.width - A4.short) < 0.5);
  assert.ok(Math.abs(l.height - A4.long) < 0.5);
});

test('写真のサイズのまま：用紙は写真と同じ比率で、長辺がA4の長辺', () => {
  const l = imagePageLayout(4000, 1000, 'image');
  assert.equal(l.pageWidth, A4.long);
  assert.equal(l.pageHeight, 210.47);
  assert.deepEqual([l.x, l.y], [0, 0]);
});

test('画質に合わせて縮小する（拡大はしない）', () => {
  // A4縦いっぱい（幅595.28pt＝8.27インチ）なら、標準200dpiで約1654px、高画質300dpiで約2480px
  const std = targetImageSize(2480, 3508, 'standard');
  assert.ok(Math.abs(std.width - 1654) <= 1);
  assert.equal(std.jpegQuality, 0.85);
  const high = targetImageSize(2480, 3508, 'high');
  assert.ok(Math.abs(high.width - 2480) <= 1);
  const small = targetImageSize(400, 300, 'high');
  assert.deepEqual([small.width, small.height], [400, 300]);
  assert.throws(() => targetImageSize(400, 300, 'ultra'), /画質/);
});

test('長辺を上限までに縮小する', () => {
  assert.deepEqual(fitLongSide(4032, 3024, 2016), { width: 2016, height: 1512 });
  assert.deepEqual(fitLongSide(100, 50, 2016), { width: 100, height: 50 });
  assert.throws(() => imagePageLayout(0, 10));
  assert.throws(() => imagePageLayout(10, 10, 'letter'), /用紙/);
});

test('ページの見た目の大きさ（白紙を前のページにそろえるため）：回転すると縦横が入れ替わる', () => {
  const blank = { content: { type: 'blank', width: 595.28, height: 841.89 }, rotation: 0 };
  assert.deepEqual(displayPageSize(blank, null), { width: 595.28, height: 841.89 });
  assert.deepEqual(displayPageSize({ ...blank, rotation: 90 }, null), { width: 841.89, height: 595.28 });

  // PDFのページは、調べた大きさにユーザーの回転をかける。分からなければ null
  const pdf = { content: { type: 'pdf', sourceId: 's', pageIndex: 0 }, rotation: 270 };
  assert.deepEqual(displayPageSize(pdf, null, 'a4', { width: 300, height: 500 }), { width: 500, height: 300 });
  assert.equal(displayPageSize(pdf, null, 'a4', null), null);
});

test('トリミングしたページの見た目の大きさ：残す範囲の大きさにしてから回転をかける', () => {
  // 上半分だけ残した縦長のページは、横長になる
  const blank = { content: { type: 'blank', width: 600, height: 800 }, rotation: 0, crop: { x: 0, y: 0, w: 1, h: 0.5 } };
  assert.deepEqual(displayPageSize(blank, null), { width: 600, height: 400 });
  // 範囲は回転前の向き。右に90度回すと縦横が入れ替わる
  assert.deepEqual(displayPageSize({ ...blank, rotation: 90 }, null), { width: 400, height: 600 });
  // PDFのページも同じ
  const pdf = { content: { type: 'pdf', sourceId: 's', pageIndex: 0 }, rotation: 0, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.25 } };
  assert.deepEqual(displayPageSize(pdf, null, 'a4', { width: 400, height: 800 }), { width: 200, height: 200 });
});

test('トリミングした写真のページの見た目の大きさ：用紙の余白を除いた写真の部分に範囲をかける', () => {
  const photo = { content: { type: 'image', sourceId: 's', pageIndex: 0 }, rotation: 0, perspective: null, crop: { x: 0, y: 0, w: 0.5, h: 1 } };
  const size = displayPageSize(photo, { width: 4000, height: 3000 }, 'a4');
  assert.ok(Math.abs(size.width - (A4.short * 4) / 3 / 2) < 0.01);
  assert.ok(Math.abs(size.height - A4.short) < 0.01);
});

test('写真のページの見た目の大きさ：用紙の設定と4点補正をかけた形で決める', () => {
  const photo = { content: { type: 'image', sourceId: 's', pageIndex: 0 }, rotation: 0, perspective: null };
  const landscape = { width: 4000, height: 3000 };
  assert.deepEqual(displayPageSize(photo, landscape, 'a4'), { width: A4.long, height: A4.short });
  // 横長の写真でも、縦長の書類に補正していれば縦向き
  const corners = [
    { x: 0.3, y: 0 },
    { x: 0.7, y: 0 },
    { x: 0.7, y: 1 },
    { x: 0.3, y: 1 },
  ];
  const corrected = { ...photo, perspective: { corners, aspect: 'free' } };
  assert.deepEqual(displayPageSize(corrected, landscape, 'a4'), { width: A4.short, height: A4.long });
  // 「写真のサイズ」なら、長辺をA4の長辺にそろえた写真の形
  const size = displayPageSize(photo, landscape, 'image');
  assert.equal(size.width, A4.long);
  assert.ok(Math.abs(size.height - (A4.long * 3) / 4) < 0.01);
});
