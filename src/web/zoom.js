// カメラのズームの計算（ブラウザ側の部品。画面には触らない純粋な関数）
//
// カメラ自体がズームできない機種では、映像を拡大して表示し（デジタルズーム）、
// 撮るときは「画面に見えている範囲」だけを切り取る。見たままが写真になる。

/**
 * 画面に見えている映像の範囲を、映像のピクセル座標で求める。
 * 映像は表示エリアに収まるように置き（object-fit: contain）、中央を基準に zoom 倍に拡大している前提。
 * @returns {{ sx: number, sy: number, sw: number, sh: number }}
 */
export function visibleVideoRegion({ containerWidth, containerHeight, videoWidth, videoHeight, zoom = 1 }) {
  const fit = Math.min(containerWidth / videoWidth, containerHeight / videoHeight) * zoom;
  // 表示されている映像の大きさ（はみ出した部分も含む）と、表示エリアの中で見えている幅・高さ
  const shownWidth = Math.min(containerWidth, videoWidth * fit);
  const shownHeight = Math.min(containerHeight, videoHeight * fit);
  const sw = shownWidth / fit;
  const sh = shownHeight / fit;
  return { sx: (videoWidth - sw) / 2, sy: (videoHeight - sh) / 2, sw, sh };
}

/** ピンチの2本の指の距離 */
export function pinchDistance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** ズームの値を範囲に収め、0.1刻みにそろえる */
export function clampZoom(value, min, max) {
  return Math.round(Math.min(max, Math.max(min, value)) * 10) / 10;
}

/**
 * 映像の範囲（映像のピクセル座標）を、静止画（写真として撮った画像）のピクセル座標に移す。
 * 映像は、静止画の中央を同じ縦横比で切り出したもの（16:9 の映像と 4:3 の写真など）とみなす。
 * 縦長・横長の向きが違うときは、合わせられないので null を返す（映像の1コマを使う）。
 * @returns {{ sx: number, sy: number, sw: number, sh: number } | null}
 */
export function videoRegionToPhoto(region, videoWidth, videoHeight, photoWidth, photoHeight) {
  if (!(videoWidth > 0 && videoHeight > 0 && photoWidth > 0 && photoHeight > 0)) return null;
  if (videoWidth > videoHeight !== photoWidth > photoHeight && videoWidth !== videoHeight && photoWidth !== photoHeight) return null;
  const scale = Math.min(photoWidth / videoWidth, photoHeight / videoHeight);
  const offsetX = (photoWidth - videoWidth * scale) / 2;
  const offsetY = (photoHeight - videoHeight * scale) / 2;
  const r = region ?? { sx: 0, sy: 0, sw: videoWidth, sh: videoHeight };
  return { sx: offsetX + r.sx * scale, sy: offsetY + r.sy * scale, sw: r.sw * scale, sh: r.sh * scale };
}
