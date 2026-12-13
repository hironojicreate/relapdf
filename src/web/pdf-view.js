// PDFの表示（ブラウザ側）
//
// PDF.js は大きいので、PDFを初めて開いたときに読み込む。
// 同梱の vendor/pdfjs/ の legacy 版を使う（iOS 17 など少し古いSafariでも動くようにするため）。

import { fitLongSide } from '../core/layout.js';

const PDFJS_BASE = new URL('../../vendor/pdfjs/', import.meta.url);

let pdfjsPromise = null;
const documents = new Map(); // sourceId → Promise<PDFDocumentProxy>

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(new URL('pdf.min.mjs', PDFJS_BASE).href).then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', PDFJS_BASE).href;
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

/** PDFを開く（同じ元データは一度だけ開く） */
export function openPdf(sourceId, getBytes) {
  if (!documents.has(sourceId)) {
    const task = (async () => {
      const pdfjs = await loadPdfjs();
      // PDF.js はデータを作業用スレッドに渡すと元の配列が使えなくなるので、コピーを渡す
      const data = (await getBytes()).slice();
      return pdfjs.getDocument({
        data,
        cMapUrl: new URL('cmaps/', PDFJS_BASE).href,
        cMapPacked: true,
        standardFontDataUrl: new URL('standard_fonts/', PDFJS_BASE).href,
        wasmUrl: new URL('wasm/', PDFJS_BASE).href,
        iccUrl: new URL('iccs/', PDFJS_BASE).href,
        enableXfa: false,
      }).promise;
    })();
    task.catch(() => documents.delete(sourceId));
    documents.set(sourceId, task);
  }
  return documents.get(sourceId);
}

/** 開いたPDFを閉じて、メモリを解放する */
export async function closePdf(sourceId) {
  const task = documents.get(sourceId);
  documents.delete(sourceId);
  if (task) {
    try {
      await (await task).destroy();
    } catch {
      // 開くのに失敗していた場合は何もしない
    }
  }
}

/**
 * PDFの1ページを画像（Blob）にする。
 * @param {object} options
 * @param {number} [options.scale] 拡大率（1 = 72dpi）。maxSide を指定したときは、長辺がその大きさになるように決める
 * @param {number} [options.maxSide]
 * @param {number} [options.extraRotation] PDFにもともと付いている回転に足す回転（ユーザーの回転）
 * @param {string} [options.type] 'image/jpeg' | 'image/png'
 * @param {number} [options.quality] JPEGの画質
 */
export async function renderPdfPage(sourceId, getBytes, pageIndex, options = {}) {
  const { maxSide, extraRotation = 0, type = 'image/jpeg', quality = 0.9 } = options;
  const pdf = await openPdf(sourceId, getBytes);
  const page = await pdf.getPage(pageIndex + 1);
  try {
    const rotation = (((page.rotate + extraRotation) % 360) + 360) % 360;
    const base = page.getViewport({ scale: 1, rotation });
    const scale = maxSide ? fitLongSide(base.width, base.height, maxSide).width / base.width : (options.scale ?? 1);
    const viewport = page.getViewport({ scale, rotation });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;
    const blob = await new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('画像を作れませんでした'))), type, quality),
    );
    canvas.width = 0;
    canvas.height = 0;
    return blob;
  } finally {
    page.cleanup();
  }
}

/** PDFの1ページの大きさ（ポイント。PDFにもともと付いている回転をかけた向き） */
export async function pdfPageSize(sourceId, getBytes, pageIndex) {
  const pdf = await openPdf(sourceId, getBytes);
  const page = await pdf.getPage(pageIndex + 1);
  try {
    const { width, height } = page.getViewport({ scale: 1, rotation: page.rotate });
    return { width, height };
  } finally {
    page.cleanup();
  }
}

/**
 * PDFの1ページをサムネイルにして、表示用のURLを返す。
 * PDFにもともと付いている回転は反映する（ユーザーの回転は画面側で付ける）。
 */
export async function pdfThumbnailUrl(sourceId, getBytes, pageIndex, maxSide) {
  const blob = await renderPdfPage(sourceId, getBytes, pageIndex, { maxSide, quality: 0.8 });
  return URL.createObjectURL(blob);
}

/**
 * PDFの1ページのリンク（押せる範囲と行き先）を読む。
 * 範囲は、PDFにもともと付いている回転をかけた向きのページに対する0〜1の割合（左上が原点）。
 * @returns {Promise<Array<{x: number, y: number, w: number, h: number, page?: number, url?: string}>>}
 *   page は同じPDFの何ページ目か（0始まり）、url はウェブのリンク
 */
export async function pdfPageLinks(sourceId, getBytes, pageIndex) {
  const pdf = await openPdf(sourceId, getBytes);
  const page = await pdf.getPage(pageIndex + 1);
  try {
    const viewport = page.getViewport({ scale: 1, rotation: page.rotate });
    const links = [];
    for (const a of await page.getAnnotations({ intent: 'display' })) {
      if (a.subtype !== 'Link' || !a.rect) continue;
      // PDFの座標 → 画面の座標（viewport.transform は [a, b, c, d, e, f] の変換）
      const [ta, tb, tc, td, te, tf] = viewport.transform;
      const point = (x, y) => [ta * x + tc * y + te, tb * x + td * y + tf];
      const [x1, y1] = point(a.rect[0], a.rect[1]);
      const [x2, y2] = point(a.rect[2], a.rect[3]);
      const box = {
        x: Math.min(x1, x2) / viewport.width,
        y: Math.min(y1, y2) / viewport.height,
        w: Math.abs(x2 - x1) / viewport.width,
        h: Math.abs(y2 - y1) / viewport.height,
      };
      if (a.url && /^(https?:|mailto:)/i.test(a.url)) {
        links.push({ ...box, url: a.url });
        continue;
      }
      let dest = a.dest;
      if (typeof dest === 'string') dest = await pdf.getDestination(dest);
      if (!Array.isArray(dest) || !dest[0]) continue;
      try {
        const target = typeof dest[0] === 'number' ? dest[0] : await pdf.getPageIndex(dest[0]);
        links.push({ ...box, page: target });
      } catch {
        // 行き先のページが見つからない
      }
    }
    return links;
  } finally {
    page.cleanup();
  }
}

/**
 * ページの題名らしい文字（いちばん大きな文字の行）を探す。見出しの候補に使う。見つからなければ空の文字。
 */
export async function pdfPageTitleGuess(sourceId, getBytes, pageIndex) {
  const pdf = await openPdf(sourceId, getBytes);
  const page = await pdf.getPage(pageIndex + 1);
  try {
    const items = (await page.getTextContent()).items
      .filter((item) => item.str?.trim())
      .map((item) => ({ text: item.str, x: item.transform[4], y: item.transform[5], size: Math.hypot(item.transform[2], item.transform[3]) }));
    if (items.length === 0) return '';
    const max = Math.max(...items.map((i) => i.size));
    // いちばん大きな文字のうち、いちばん上の行
    const big = items.filter((i) => i.size >= max * 0.95).sort((a, b) => b.y - a.y);
    const line = big.filter((i) => Math.abs(i.y - big[0].y) < max * 0.6).sort((a, b) => a.x - b.x);
    return line
      .map((i) => i.text)
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
  } finally {
    page.cleanup();
  }
}

/**
 * ページの文字を行ごとに読む（「文字を直す」で、押せる行を出すため）。横書きの行だけ。
 * 位置は、PDFにもともと付いている回転をかけた向きのページに対する0〜1の割合（左上が原点。注釈と同じ）。
 * @returns {Promise<Array<{text: string, x: number, y: number, w: number, h: number, baseline: number, size: number}>>}
 *   baseline は文字の並ぶ線の高さ（割合）、size は文字の大きさ（ページの幅に対する割合）
 */
export async function pdfPageTextLines(sourceId, getBytes, pageIndex) {
  const pdf = await openPdf(sourceId, getBytes);
  const page = await pdf.getPage(pageIndex + 1);
  try {
    const viewport = page.getViewport({ scale: 1, rotation: page.rotate });
    const [va, vb, vc, vd, ve, vf] = viewport.transform;
    const toView = (x, y) => ({ x: va * x + vc * y + ve, y: vb * x + vd * y + vf });
    const items = [];
    for (const item of (await page.getTextContent()).items) {
      if (!item.str) continue;
      const [a, b, c, d, e, f] = item.transform;
      const size = Math.hypot(c, d);
      const len = Math.hypot(a, b);
      if (!(size > 0) || !(len > 0)) continue;
      const start = toView(e, f);
      const end = toView(e + (a / len) * item.width, f + (b / len) * item.width);
      // 画面で見て、左から右へ横に並ぶ文字だけ（縦書き・斜めの文字は対象にしない）
      if (end.x - start.x < -0.5 || Math.abs(end.y - start.y) > size * 0.2) continue;
      items.push({ text: item.str, x0: start.x, x1: Math.max(end.x, start.x), baseline: start.y, size });
    }
    items.sort((p, q) => p.baseline - q.baseline || p.x0 - q.x0);
    const lines = [];
    for (const item of items) {
      const line = lines.find(
        (l) =>
          Math.abs(l.baseline - item.baseline) < Math.max(l.size, item.size) * 0.35 &&
          Math.abs(l.size - item.size) < Math.max(l.size, item.size) * 0.35 &&
          item.x0 - l.x1 < Math.max(l.size, item.size) * 1.2 &&
          item.x0 > l.x0 - l.size * 0.5,
      );
      if (line) {
        const gap = item.x0 - line.x1;
        if (gap > line.size * 0.25 && !/\s$/.test(line.text) && !/^\s/.test(item.text)) line.text += ' ';
        line.text += item.text;
        line.x1 = Math.max(line.x1, item.x1);
        line.size = Math.max(line.size, item.size);
      } else lines.push({ ...item });
    }
    const vw = viewport.width;
    const vh = viewport.height;
    return lines
      .filter((l) => l.text.trim())
      .map((l) => {
        const top = l.baseline - l.size * 0.9;
        const bottom = l.baseline + l.size * 0.22;
        return {
          text: l.text.replace(/\s+/g, ' ').trim(),
          x: l.x0 / vw,
          y: top / vh,
          w: (l.x1 - l.x0) / vw,
          h: (bottom - top) / vh,
          baseline: l.baseline / vh,
          size: l.size / vw,
        };
      });
  } finally {
    page.cleanup();
  }
}
