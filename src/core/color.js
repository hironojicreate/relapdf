// 色の調整（Core層）
//
// 画像は { data: Uint8ClampedArray(RGBA), width, height }（ブラウザの ImageData と同じ形）で受け取る。
// 書類モード（背景を白く・文字をくっきり）もここにある。

/** 明るさの調整の範囲。-1 で半分の明るさ、+1 で2倍の明るさ */
export const BRIGHTNESS_MIN = -1;
export const BRIGHTNESS_MAX = 1;

/**
 * 明るさの値（-1〜+1）を、色にかける倍率にする。
 * 画面のプレビュー（CSS の brightness()）と、撮った写真の両方で同じ倍率を使う。
 */
export function brightnessFactor(amount) {
  const a = Math.min(BRIGHTNESS_MAX, Math.max(BRIGHTNESS_MIN, Number(amount) || 0));
  return Math.round(2 ** a * 1000) / 1000;
}

/** 画像の明るさを変える（元の配列を書き換える）。白くなりすぎた部分は白のまま */
export function applyBrightness(image, factor) {
  if (factor === 1) return image;
  const { data } = image;
  // 0〜255 の結果を先に計算しておいて、表から引く（速くするため）
  const table = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) table[i] = Math.round(i * factor);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = table[data[i]];
    data[i + 1] = table[data[i + 1]];
    data[i + 2] = table[data[i + 2]];
  }
  return image;
}

/**
 * 明るさを変える（写真のページの「明るさ」。元の配列を書き換える）。amount は -1〜+1（0 でそのまま）。
 * 倍率をかけるのではなく、まん中の明るさを動かす曲線にする（白は白、黒は黒のままで、白飛びしない）
 */
export function applyBrightnessCurve(image, amount) {
  const a = Math.min(1, Math.max(-1, Number(amount) || 0));
  if (a === 0) return image;
  const exponent = 2 ** -a; // +1 で 0.5 乗（明るく）、-1 で 2 乗（暗く）
  const table = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) table[v] = Math.round(255 * (v / 255) ** exponent);
  return applyTable(image, table);
}

// ---- 明るさの自動補正 ----

const AUTO_DARK_PERCENTILE = 0.005; // この割合より暗い画素は、黒とみなしてよい
const AUTO_LIGHT_PERCENTILE = 0.995; // この割合より明るい画素は、白とみなしてよい
const AUTO_MAX_GAIN = 2.5; // 明るくする倍率の上限（暗すぎる写真を無理に明るくして、ざらつかせない）
const AUTO_MAX_BLACK = 40; // これより明るい所は、黒に寄せない（もともと淡い写真の色を濃くしすぎない）
const AUTO_TARGET_MIDDLE = 0.45; // まん中の明るさがこれより暗いときに持ち上げる（0〜1）
const AUTO_LIFT = 0.7; // 足りない分のどれだけを持ち上げるか（全部ではなく、元の雰囲気を残す）
const AUTO_MIN_EXPONENT = 0.6; // まん中を持ち上げる曲線の強さの上限

/**
 * 明るさを自動で整える（元の配列を書き換える）。暗い写真を明るく、白っぽくかすんだ写真を引き締める。
 * 1. いちばん暗い所と明るい所を調べ、それが黒と白になるよう幅を広げる（倍率には上限を付ける）
 * 2. それでもまん中の明るさが暗いときは、曲線でまん中を持ち上げる（白は白のまま）
 * もともと明るさがちょうどよい写真は、ほとんど変わらない
 */
export function applyAutoLevels(image) {
  const { data } = image;
  const total = data.length / 4;
  if (!total) return image;
  // 黒とまん中は明るさで、白はいちばん明るい色（赤・緑・青の大きい方）で調べる（色が白飛びしないように）
  const histogram = new Uint32Array(256);
  const highest = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) {
    histogram[luminance(data[i], data[i + 1], data[i + 2])] += 1;
    highest[Math.max(data[i], data[i + 1], data[i + 2])] += 1;
  }
  const percentile = (q, counts = histogram) => {
    let count = 0;
    for (let v = 0; v < 256; v++) {
      count += counts[v];
      if (count >= total * q) return v;
    }
    return 255;
  };
  const black = Math.min(percentile(AUTO_DARK_PERCENTILE), AUTO_MAX_BLACK);
  const white = Math.max(percentile(AUTO_LIGHT_PERCENTILE, highest), black + 1);
  const gain = Math.min(AUTO_MAX_GAIN, 255 / (white - black));
  const middle = Math.min(1, ((percentile(0.5) - black) * gain) / 255);
  const target = middle + (AUTO_TARGET_MIDDLE - middle) * AUTO_LIFT;
  const exponent =
    middle > 0 && middle < AUTO_TARGET_MIDDLE ? Math.max(AUTO_MIN_EXPONENT, Math.log(target) / Math.log(middle)) : 1;
  const table = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    const t = Math.min(1, Math.max(0, ((v - black) * gain) / 255));
    table[v] = Math.round(255 * t ** exponent);
  }
  return applyTable(image, table);
}

/** 赤・緑・青のそれぞれに、0〜255 の変換表をかける（透明度は変えない） */
function applyTable(image, table) {
  const { data } = image;
  for (let i = 0; i < data.length; i += 4) {
    data[i] = table[data[i]];
    data[i + 1] = table[data[i + 1]];
    data[i + 2] = table[data[i + 2]];
  }
  return image;
}

// ---- 書類モード ----

const DOC_GRID = 48; // 明るさのムラを調べるときに、長辺を何マスに分けるか
const DOC_PERCENTILE = 0.9; // マスの中で、この割合より明るい画素を「紙の白」とみなす
const DOC_MIN_BACKGROUND = 48; // これより暗い所は紙とみなさない（暗い所を無理に白くしない）
const DOC_BLACK = 40; // 白くそろえたあと、これより暗い所は黒にする
const DOC_WHITE = 220; // 白くそろえたあと、これより明るい所は白にする
const DOC_WHITE_PER_GAIN = 5; // 暗い所を明るくした分だけ、白にする基準を下げる（ざらつきを白に飛ばすため）
const DOC_WHITE_MIN = 180; // 白にする基準の下限
const DOC_DENOISE = 0.8; // ざらつきを抑えるぼかしの強さ（ピクセル）
const DOC_DENOISE_FROM = 1.3; // 紙をこの倍率より明るくした所（暗く写った所）から、ぼかしを効かせ始める
const DOC_DENOISE_FULL = 2.8; // この倍率より明るくした所は、ぼかしを全部効かせる
const DOC_SHARPEN_RADIUS = 2; // 輪郭を強めるときに比べる、広いぼかしの強さ（ピクセル）
const DOC_SHARPEN = 0.6; // 輪郭を強める量
const DOC_INK = 1.3; // 白と黒の間（細い線・小さな文字の灰色）を濃くする曲線の強さ（1 で直線）
const DOC_COLORFUL = 60; // 色の強さ（明るさとの差）がこれ以上の所には、濃くする曲線をかけない

/**
 * 書類モード：影や照明のムラを消して紙を白くし、文字をくっきりさせる（元の配列を書き換える）。
 * 1. 画像を小さなマスに分け、マスごとに「紙の白」の明るさを調べる（文字の黒は無視する）
 * 2. 大きな文字のマスでも紙の明るさを取れるよう、まわりのマスで補う（影のふちは広げない）
 * 3. 各画素をその場所の紙の明るさで割って、紙を白にそろえる（色の付いた印鑑などの色は残る）
 * 4. 輪郭を強めて、白と黒の幅を広げる。白と黒の間は曲線で濃くする（明朝の細い線や小さな文字が、
 *    薄い灰色にならないように）。暗い所を大きく明るくした所ほど、少しぼかしてざらつきを抑え、
 *    白にする基準を下げる（暗い写真のざらつきが灰色の点で残らないように）
 */
export function applyDocumentFilter(image) {
  const { data, width, height } = image;
  if (!width || !height) return image;
  const block = Math.max(2, Math.ceil(Math.max(width, height) / DOC_GRID));
  const gw = Math.ceil(width / block);
  const gh = Math.ceil(height / block);

  // 1. マスごとの紙の明るさ
  let grid = new Float32Array(gw * gh);
  const histogram = new Uint32Array(256);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      histogram.fill(0);
      const x0 = gx * block;
      const y0 = gy * block;
      const x1 = Math.min(width, x0 + block);
      const y1 = Math.min(height, y0 + block);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 4;
          histogram[luminance(data[i], data[i + 1], data[i + 2])] += 1;
        }
      }
      const target = (x1 - x0) * (y1 - y0) * DOC_PERCENTILE;
      let count = 0;
      let level = 0;
      while (level < 255 && count + histogram[level] < target) count += histogram[level++];
      grid[gy * gw + gx] = level;
    }
  }

  // 2. まわりのマスの明るい方を取って文字のマスを埋め（大きな文字の対策）、そのあと暗い方を取って、
  //    影のふちで広がった明るい所を元に戻す（影のふちが灰色の帯で残らないように）。マスの間は下で補間するので、なめらかにつながる
  grid = gridFilter(grid, gw, gh, Math.max);
  grid = gridFilter(grid, gw, gh, Math.max);
  grid = gridFilter(grid, gw, gh, Math.min);
  grid = gridFilter(grid, gw, gh, Math.min);

  /** (x, y) の紙の明るさ（マスの中心の間で補間する） */
  const paperAt = (x, y) => {
    const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / block - 0.5));
    const gy0 = Math.floor(fy);
    const gy1 = Math.min(gh - 1, gy0 + 1);
    const ty = fy - gy0;
    const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / block - 0.5));
    const gx0 = Math.floor(fx);
    const gx1 = Math.min(gw - 1, gx0 + 1);
    const tx = fx - gx0;
    const top = grid[gy0 * gw + gx0] * (1 - tx) + grid[gy0 * gw + gx1] * tx;
    const bottom = grid[gy1 * gw + gx0] * (1 - tx) + grid[gy1 * gw + gx1] * tx;
    return Math.max(DOC_MIN_BACKGROUND, top * (1 - ty) + bottom * ty);
  };

  // 3. 紙の明るさで割って白にそろえたときの明るさ（大きな画像でもメモリを使いすぎないよう 0〜255 で持つ）
  const n = width * height;
  const level = new Uint8ClampedArray(n);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const i = p * 4;
      level[p] = (luminance(data[i], data[i + 1], data[i + 2]) * 255) / paperAt(x, y);
    }
  }

  // 4. ざらつきを抑え（暗く写った所だけ少しぼかす）、輪郭を強める（広くぼかした絵との差を足す）
  const work = new Uint8ClampedArray(n);
  const smooth = gaussianBlur(level, width, height, DOC_DENOISE, work, new Uint8ClampedArray(n));
  const wide = gaussianBlur(smooth, width, height, DOC_SHARPEN_RADIUS, work, new Uint8ClampedArray(n));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const i = p * 4;
      const paper = paperAt(x, y);
      const gain = 255 / paper;
      const white = Math.max(DOC_WHITE_MIN, DOC_WHITE - DOC_WHITE_PER_GAIN * (gain - 1));
      const denoise = Math.min(1, Math.max(0, (gain - DOC_DENOISE_FROM) / (DOC_DENOISE_FULL - DOC_DENOISE_FROM)));
      const value = level[p] + (smooth[p] - level[p]) * denoise;
      const sharp = value + DOC_SHARPEN * (value - wide[p]);
      // 色（印鑑の赤など）は、明るさとの差として残す。白に近い所ほど弱める（紙の色ムラを残さない）
      const r = data[i] * gain;
      const g = data[i + 1] * gain;
      const b = data[i + 2] * gain;
      const l = (r * 77 + g * 150 + b * 29) / 256;
      // 濃くする曲線は、色の付いた所には弱くかける（印鑑の赤が暗くならないように）
      const colorful = Math.min(1, Math.max(Math.abs(r - l), Math.abs(g - l), Math.abs(b - l)) / DOC_COLORFUL);
      const ink = 1 + (DOC_INK - 1) * (1 - colorful);
      const t = Math.min(1, Math.max(0, (sharp - DOC_BLACK) / (white - DOC_BLACK))) ** ink;
      const keep = 1 - t * t;
      const v = t * 255;
      data[i] = v + (r - l) * keep;
      data[i + 1] = v + (g - l) * keep;
      data[i + 2] = v + (b - l) * keep;
    }
  }
  return image;
}

/**
 * 0〜255 の明るさの絵をぼかす（横と縦に分けてかける）。work は途中に使う入れ物、out は結果を入れる所（src と同じでもよい）
 */
function gaussianBlur(src, width, height, sigma, work, out) {
  const radius = Math.max(1, Math.ceil(sigma * 2.5));
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let k = -radius; k <= radius; k++) {
    kernel[k + radius] = Math.exp(-(k * k) / (2 * sigma * sigma));
    sum += kernel[k + radius];
  }
  for (let k = 0; k < kernel.length; k++) kernel[k] /= sum;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let a = 0;
      for (let k = -radius; k <= radius; k++) {
        const xx = x + k < 0 ? 0 : x + k >= width ? width - 1 : x + k;
        a += src[row + xx] * kernel[k + radius];
      }
      work[row + x] = a;
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let a = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = y + k < 0 ? 0 : y + k >= height ? height - 1 : y + k;
        a += work[yy * width + x] * kernel[k + radius];
      }
      out[y * width + x] = a;
    }
  }
  return out;
}

function luminance(r, g, b) {
  return (r * 77 + g * 150 + b * 29) >> 8;
}

/** マス目の各マスを、自分と上下左右・斜めのマス（3×3）の値でまとめ直す */
function gridFilter(grid, gw, gh, combine) {
  const out = new Float32Array(grid.length);
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const values = [];
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          const yy = y + dy;
          if (xx >= 0 && xx < gw && yy >= 0 && yy < gh) values.push(grid[yy * gw + xx]);
        }
      }
      out[y * gw + x] = combine(...values);
    }
  }
  return out;
}

// ---- 署名・印鑑の画像 ----

/**
 * 白い紙の部分を透明にする（元の配列を書き換える）。署名や印鑑の写真を、ページに重ねて置けるようにするため。
 * 紙の白さを画像の明るい方から調べ、それより暗い所（インク）ほど不透明にする。境目はなめらかにする。
 * @param {{data: Uint8ClampedArray, width: number, height: number}} image
 * @param {{ color?: number[] | null }} [options] color を指定すると、インクの色をその色（0〜255のRGB）にそろえる
 */
export function removeWhiteBackground(image, { color = null } = {}) {
  const { data } = image;
  const histogram = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) histogram[luminance(data[i], data[i + 1], data[i + 2])] += 1;
  // 明るい方から10%の明るさを「紙の白」とする
  const total = data.length / 4;
  let count = 0;
  let white = 255;
  while (white > 0 && count + histogram[white] < total * 0.1) count += histogram[white--];
  white = Math.max(white, 120);
  const hi = white - 28; // これより明るい所は完全に透明
  const lo = white * 0.6; // これより暗い所は完全に不透明
  for (let i = 0; i < data.length; i += 4) {
    const l = luminance(data[i], data[i + 1], data[i + 2]);
    const alpha = Math.min(1, Math.max(0, (hi - l) / (hi - lo)));
    if (color) {
      data[i] = color[0];
      data[i + 1] = color[1];
      data[i + 2] = color[2];
    }
    data[i + 3] = Math.round(alpha * data[i + 3]);
  }
  return image;
}

/** 透明でない部分を囲む範囲（すべて透明なら null） */
export function opaqueBounds(image, minAlpha = 16) {
  const { data, width, height } = image;
  let left = width;
  let right = -1;
  let top = height;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] < minAlpha) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return null;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}
