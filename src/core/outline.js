// 目次・しおり（Core層）
//
// - 見出し：ページごとに付ける見出し（page.headings）。PDFのしおり（ブックマーク）と、目次ページの元になる
// - 目次の設定：ページリストの toc に持つ（元のPDFのしおり・リンクを残すか、目次ページを作るか、そのデザイン）
// - 目次ページの配置：見出しの一覧から、目次ページに描く文字・線・四角形と、押せる範囲（リンク）を計算する
//
// ここではPDFには触らない（PDFの読み書きは pdf-outline.js）。座標の単位はポイント、原点は左下（PDFと同じ）。

/** 見出しの段（1＝大見出し、2＝中見出し、3＝小見出し） */
export const HEADING_LEVELS = Object.freeze([1, 2, 3]);

/** 見出しの文字の長さの上限 */
export const HEADING_MAX_LENGTH = 200;

/** 目次ページのデザイン */
export const TOC_STYLES = Object.freeze({
  simple: 'シンプル',
  classic: 'クラシック（点線）',
  band: 'モダン（色の帯）',
  side: 'スタイリッシュ（左の線）',
  card: 'カード',
});

/** 目次ページの色（シンプル以外で使う） */
export const TOC_COLORS = Object.freeze({
  navy: [0.13, 0.25, 0.5],
  blue: [0.12, 0.42, 0.78],
  green: [0.1, 0.5, 0.38],
  wine: [0.62, 0.14, 0.24],
  orange: [0.86, 0.42, 0.08],
  charcoal: [0.22, 0.24, 0.28],
});

/** 目次ページの並べ方。auto は、1列で1ページに入りきらないときだけ2列にする */
export const TOC_COLUMNS = Object.freeze(['auto', '1', '2']);

/**
 * 目次ページを入れる場所。
 * - start：最初
 * - after：`after`（ページID）のページのすぐ後ろ（ドラッグで好きな場所に動かしたとき）
 * - after-first：表紙（1ページ目）の次（前の版の設定。読み込めるように残す）
 */
export const TOC_POSITIONS = Object.freeze(['start', 'after', 'after-first']);

/** 「目次に戻る」リンクの場所（画面で見たときの向きで） */
export const BACK_LINK_POSITIONS = Object.freeze(['top-right', 'top-left', 'bottom-right', 'bottom-left']);

/** 「目次に戻る」リンクの文字の長さの上限 */
export const BACK_LINK_MAX_LENGTH = 40;

/** 「目次に戻る」リンクの初期設定 */
export function defaultBackLink() {
  return { text: '目次に戻る', position: 'top-right' };
}

/**
 * 「目次に戻る」リンクの設定を確かめる。文字が空なら初期の文字にする。
 * @param {{text?: string, position?: string}} backLink
 */
export function normalizeBackLink(backLink) {
  if (!backLink || typeof backLink !== 'object') throw new Error('目次に戻るリンクの設定が不正です');
  const base = defaultBackLink();
  const text = String(backLink.text ?? '').replace(/\s+/g, ' ').trim().slice(0, BACK_LINK_MAX_LENGTH) || base.text;
  const position = backLink.position ?? base.position;
  if (!BACK_LINK_POSITIONS.includes(position)) throw new Error(`目次に戻るリンクの場所が不正です: ${position}`);
  return { text, position };
}

/**
 * 「目次に戻る」リンクの文字と押せる範囲を、画面で見たときの向きの座標（左下が原点）で求める。
 * @param {{text: string, position: string}} backLink
 * @param {{width: number, height: number, measure: (text: string, size: number) => number}} page
 * @returns {{text: {text: string, x: number, y: number, size: number}, underline: {x1: number, x2: number, y: number, width: number}, rect: {x: number, y: number, width: number, height: number}}}
 */
export function backLinkLayout(backLink, { width, height, measure }) {
  const s = Math.min(width, height) / 595;
  const size = 10 * s;
  const margin = 22 * s;
  const w = measure(backLink.text, size);
  const [vertical, horizontal] = backLink.position.split('-');
  const x = horizontal === 'right' ? width - margin - w : margin;
  const y = vertical === 'top' ? height - margin - size * 0.8 : margin;
  const pad = 4 * s;
  return {
    text: { text: backLink.text, x, y, size },
    underline: { x1: x, x2: x + w, y: y - 2 * s, width: 0.7 * s },
    rect: { x: x - pad, y: y - pad, width: w + pad * 2, height: size + pad * 2 },
  };
}

/** 見出しの札に出す文字（長ければ始めの数文字に「…」） */
export function headingBadge(title, max = 8) {
  const chars = [...title];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : title;
}

/** 目次の初期設定 */
export function defaultToc() {
  return {
    keepOriginal: true, // 読み込んだPDFのしおり・リンクを残す
    page: { enabled: false, title: '目次', style: 'simple', color: 'navy', columns: 'auto', position: 'start', depth: 2 },
  };
}

/**
 * 目次の設定を確かめ、足りない項目は初期値で埋めた新しい設定を返す。おかしな値はエラーにする。
 * @param {object|null|undefined} toc
 */
export function normalizeToc(toc) {
  const base = defaultToc();
  if (toc == null) return base;
  if (typeof toc !== 'object') throw new Error('目次の設定が不正です');
  const page = { ...base.page, ...(toc.page ?? {}) };
  page.enabled = Boolean(page.enabled);
  page.title = String(page.title ?? '').slice(0, HEADING_MAX_LENGTH);
  page.columns = String(page.columns);
  if (!TOC_STYLES[page.style]) throw new Error(`目次のデザインが不正です: ${page.style}`);
  if (!TOC_COLORS[page.color]) throw new Error(`目次の色が不正です: ${page.color}`);
  if (!TOC_COLUMNS.includes(page.columns)) throw new Error(`目次の並べ方が不正です: ${page.columns}`);
  if (!TOC_POSITIONS.includes(page.position)) throw new Error(`目次ページの場所が不正です: ${page.position}`);
  if (page.position === 'after') {
    if (typeof page.after !== 'string' || !page.after) throw new Error('目次ページを入れる場所のページがありません');
  } else delete page.after;
  if (!HEADING_LEVELS.includes(page.depth)) throw new Error(`目次に入れる見出しの段が不正です: ${page.depth}`);
  return { keepOriginal: toc.keepOriginal === undefined ? base.keepOriginal : Boolean(toc.keepOriginal), page };
}

/**
 * 目次ページを、ページの並びの何番目に入れるか（0〜ページ数）。
 * 後ろに付けるページがなくなっていれば、最初に入れる。
 * @param {object} page normalizeToc した設定の page
 * @param {string[]} pageIds ページの並び
 */
export function tocInsertIndex(page, pageIds) {
  if (page.position === 'after-first') return pageIds.length > 1 ? 1 : 0;
  if (page.position === 'after') {
    const index = pageIds.indexOf(page.after);
    return index < 0 ? 0 : index + 1;
  }
  return 0;
}

/**
 * 目次ページを index 番目（0〜ページ数）に入れる場所の設定。
 * 前にページがあれば「そのページの後ろ」、なければ「最初」。
 * @returns {{position: string, after?: string}}
 */
export function tocPositionAt(index, pageIds) {
  return index <= 0 || pageIds.length === 0 ? { position: 'start' } : { position: 'after', after: pageIds[Math.min(index, pageIds.length) - 1] };
}

/** 初期設定から変えたところがあるか（なければ、ページリストには null で持つ） */
export function isDefaultToc(toc) {
  return JSON.stringify(normalizeToc(toc)) === JSON.stringify(defaultToc());
}

/**
 * ページの見出しを確かめる。空の見出しは取り除く。
 * @param {Array<{title: string, level?: number}>} headings
 * @returns {Array<{title: string, level: number}>}
 */
export function normalizeHeadings(headings) {
  if (!Array.isArray(headings)) throw new Error('見出しが不正です');
  const out = [];
  for (const h of headings) {
    if (!h || typeof h !== 'object') throw new Error('見出しが不正です');
    const title = String(h.title ?? '').replace(/\s+/g, ' ').trim().slice(0, HEADING_MAX_LENGTH);
    const level = h.level ?? 1;
    if (!HEADING_LEVELS.includes(level)) throw new Error(`見出しの段が不正です: ${level}`);
    if (title) out.push({ title, level });
  }
  return out;
}

/** 目次・しおりの設定を短く説明する（画面の表示用）。何もなければ空の配列 */
export function describeToc(doc) {
  const list = [];
  const count = doc.pages.reduce((n, p) => n + (p.headings?.length ?? 0), 0);
  if (count > 0) list.push(`見出し${count}件`);
  const toc = normalizeToc(doc.toc);
  if (toc.page.enabled) list.push(`目次ページ（${TOC_STYLES[toc.page.style]}）`);
  return list;
}

/**
 * しおりの項目を、並びの順番にそろえて1つの一覧にする。
 * - 自分で付けた見出しは、そのページの元のしおりより前に置く
 * - 元のPDFのしおりは、その前にある自分の見出しの下の段に入れる（「第1章」の見出しの下に、結合したPDFのしおりが入る）
 * - 段は、すぐ前の項目より2段以上深くならないように詰める
 * @param {Array<{title: string, level: number, pageIndex: number, left?: number|null, top?: number|null}>} headings 自分で付けた見出し
 * @param {Array<{title: string, depth: number, pageIndex: number, seq: number, left?: number|null, top?: number|null}>} originals
 *   元のPDFのしおり（depth は1から。seq は元のしおりの中の順番）
 * @returns {Array<{title: string, level: number, pageIndex: number, original: boolean, left: number|null, top: number|null}>}
 */
export function mergeOutlineEntries(headings, originals) {
  const list = [
    ...headings.map((h, i) => ({ ...h, original: false, order: i })),
    ...originals.map((o) => ({ ...o, level: o.depth, original: true, order: 1e6 + o.seq })),
  ];
  list.sort((a, b) => a.pageIndex - b.pageIndex || a.order - b.order);
  let context = 0; // 直前の自分の見出しの段
  let previous = 0;
  const out = [];
  for (const item of list) {
    let level = item.original ? context + item.level : item.level;
    if (!item.original) context = item.level;
    level = Math.max(1, Math.min(level, previous + 1));
    previous = level;
    out.push({ title: item.title, level, pageIndex: item.pageIndex, original: item.original, left: item.left ?? null, top: item.top ?? null });
  }
  return out;
}

/**
 * 段の付いた一覧を、親子の形（木）にする。
 * @returns {Array<{entry: object, children: Array}>}
 */
export function outlineTree(entries) {
  const root = { level: 0, children: [] };
  const stack = [root];
  for (const entry of entries) {
    while (stack.length > 1 && stack[stack.length - 1].level >= entry.level) stack.pop();
    const node = { entry, level: entry.level, children: [] };
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  const strip = (nodes) => nodes.map(({ entry, children }) => ({ entry, children: strip(children) }));
  return strip(root.children);
}

/**
 * 出来上がったPDFの何ページ目かを、目次に書く番号にする。
 * ページ番号の書き込みがあれば、書き込む番号と同じにする（表紙に付けないときは、表紙は番号なし）。
 * @param {number} index 出来上がったPDFの何ページ目か（0始まり）
 * @param {object|null} marks normalizeMarks 済みの書き込みの設定
 */
export function pageLabel(index, marks) {
  const numbering = marks?.pageNumber;
  if (!numbering?.enabled) return String(index + 1);
  const numbered = numbering.skipFirst ? index - 1 : index;
  return numbered < 0 ? '' : String(numbering.start + numbered);
}

/** 色を白に近づける（amount：0＝そのまま、1＝白） */
function tint(color, amount) {
  return color.map((c) => c + (1 - c) * amount);
}

const BLACK = [0.13, 0.13, 0.15];
const GRAY = [0.45, 0.47, 0.5];
const LIGHT = [0.82, 0.84, 0.87];
const WHITE = [1, 1, 1];

/** デザインごとの、見出しの部分の高さ（基準の大きさに対する倍率）など */
const STYLE_METRICS = {
  simple: { head: 64, more: 40 },
  classic: { head: 84, more: 44 },
  band: { head: 104, more: 60 },
  side: { head: 96, more: 48 },
  card: { head: 92, more: 48 },
};

/**
 * 目次ページの配置を計算する。
 * @param {Array<{title: string, level: number, label: string}>} entries 目次に入れる項目（label はページ番号の文字）
 * @param {object} options
 * @param {number} options.width ページの幅（ポイント）
 * @param {number} options.height ページの高さ
 * @param {object} options.page normalizeToc 済みの目次ページの設定
 * @param {(text: string, size: number) => number} options.measure 文字の幅を測る
 * @returns {Array<{items: Array<object>, links: Array<{x: number, y: number, width: number, height: number, entry: number}>}>}
 *   目次ページごとの、描くもの（text / rect / line / circle）と、押せる範囲。items の座標は左下が原点
 */
export function layoutTocPages(entries, { width, height, page, measure }) {
  const s = Math.min(width, height) / 595; // A4の短辺を基準にした大きさ
  const style = page.style;
  const accent = style === 'simple' ? BLACK : TOC_COLORS[page.color];
  const metrics = STYLE_METRICS[style];
  const margin = 56 * s;
  const left = style === 'side' ? margin + 18 * s : margin;
  const right = width - margin;
  const bottom = margin + 18 * s; // 下の余白（ページ番号を書き込んでも重ならないように少し空ける）
  const rowHeight = 25 * s;
  const gap = 28 * s;

  const topOf = (first) => height - margin - (first ? metrics.head : metrics.more) * s;
  const rowsOn = (first) => Math.max(1, Math.floor((topOf(first) - bottom) / rowHeight));
  let columns = page.columns === 'auto' ? (entries.length > rowsOn(true) ? 2 : 1) : Number(page.columns);
  if ((right - left - gap) / 2 < 120 * s) columns = 1; // 細すぎるページは1列

  // ページに分ける（1列目を上から埋め、次に2列目）
  const pages = [];
  let index = 0;
  do {
    const first = pages.length === 0;
    const perPage = rowsOn(first) * columns;
    pages.push({ first, start: index, end: Math.min(entries.length, index + perPage) });
    index += perPage;
  } while (index < entries.length);

  const colWidth = (right - left - gap * (columns - 1)) / columns;
  const sizeOf = (level) => (level === 1 ? 12 : level === 2 ? 11 : 10) * s;
  const colorOf = (level) => (level === 1 && style !== 'simple' ? accent : level === 1 ? BLACK : level === 2 ? BLACK : GRAY);
  let chapter = 0; // スタイリッシュの「01」の番号
  const chapterNumbers = entries.map((e) => (e.level === 1 ? ++chapter : 0));

  /** 幅に入りきらない文字を「…」で省く */
  const fit = (text, size, max) => {
    if (measure(text, size) <= max) return text;
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (measure(`${text.slice(0, mid)}…`, size) <= max) lo = mid;
      else hi = mid - 1;
    }
    return `${text.slice(0, lo)}…`;
  };

  return pages.map(({ first, start, end }) => {
    const items = [];
    const links = [];
    const text = (t, x, y, size, color) => items.push({ type: 'text', text: t, x, y, size, color });
    const title = page.title.trim() || '目次';
    const shownTitle = first ? title : `${title}（続き）`;

    // ---- 見出しの部分 ----
    if (style === 'simple') {
      const size = (first ? 22 : 14) * s;
      text(fit(shownTitle, size, right - left), left, height - margin - size, size, BLACK);
    } else if (style === 'classic') {
      const size = (first ? 24 : 15) * s;
      const t = fit(shownTitle, size, right - left);
      const w = measure(t, size);
      const y = height - margin - size;
      text(t, (width - w) / 2, y, size, BLACK);
      const ruleY = y - 16 * s;
      items.push({ type: 'line', x1: left, y1: ruleY, x2: right, y2: ruleY, width: 1.2 * s, color: accent });
      items.push({ type: 'line', x1: left, y1: ruleY - 3 * s, x2: right, y2: ruleY - 3 * s, width: 0.5 * s, color: accent });
    } else if (style === 'band') {
      const bandHeight = (first ? 76 : 44) * s;
      items.push({ type: 'rect', x: 0, y: height - margin + 20 * s - bandHeight, width, height: bandHeight, color: accent });
      const size = (first ? 24 : 14) * s;
      text(fit(shownTitle, size, right - left), left, height - margin + 20 * s - bandHeight / 2 - size * 0.36, size, WHITE);
    } else if (style === 'side') {
      items.push({ type: 'rect', x: margin - 4 * s, y: bottom, width: 5 * s, height: height - margin - bottom, color: accent });
      if (first) text('CONTENTS', left, height - margin - 9 * s, 9 * s, GRAY);
      const size = (first ? 28 : 15) * s;
      text(fit(shownTitle, size, right - left), left, height - margin - (first ? 16 : 2) * s - size, size, accent);
    } else if (style === 'card') {
      const size = (first ? 24 : 15) * s;
      const t = fit(shownTitle, size, right - left);
      const w = measure(t, size);
      const y = height - margin - size;
      text(t, (width - w) / 2, y, size, BLACK);
      items.push({ type: 'rect', x: width / 2 - 18 * s, y: y - 14 * s, width: 36 * s, height: 3 * s, color: accent });
    }

    // ---- 項目 ----
    const top = topOf(first);
    const rows = rowsOn(first);
    for (let i = start; i < end; i++) {
      const k = i - start;
      const col = Math.floor(k / rows);
      const row = k % rows;
      const x0 = left + col * (colWidth + gap);
      const x1 = x0 + colWidth;
      const rowTop = top - row * rowHeight;
      const entry = entries[i];
      const size = sizeOf(entry.level);
      const baseline = rowTop - rowHeight * 0.66;
      let indent = (entry.level - 1) * 16 * s;
      const color = colorOf(entry.level);
      const numberSize = 10.5 * s;
      const label = entry.label;
      const labelWidth = label ? measure(label, numberSize) : 0;

      // ページ番号
      let numberLeft = x1 - labelWidth;
      if (style === 'card' && label) {
        const r = Math.max(9 * s, labelWidth / 2 + 4 * s);
        const cx = x1 - r;
        const cy = rowTop - rowHeight / 2;
        if (entry.level === 1) {
          items.push({ type: 'rect', x: x0, y: rowTop - rowHeight + 2.5 * s, width: colWidth, height: rowHeight - 5 * s, color: tint(accent, 0.9) });
        }
        items.push({ type: 'circle', cx, cy, r, color: entry.level === 1 ? accent : tint(accent, 0.75) });
        text(label, cx - labelWidth / 2, cy - numberSize * 0.36, numberSize, entry.level === 1 ? WHITE : BLACK);
        numberLeft = cx - r;
        if (entry.level === 1) indent += 8 * s;
      } else if (label) {
        text(label, numberLeft, baseline, numberSize, style === 'simple' || style === 'classic' ? BLACK : entry.level === 1 ? accent : GRAY);
      }

      // スタイリッシュ：大見出しに「01」を付ける
      if (style === 'side' && entry.level === 1) {
        const n = String(chapterNumbers[i]).padStart(2, '0');
        text(n, x0, baseline, size, accent);
        indent += measure('00', size) + 10 * s;
      } else if (style === 'side') {
        indent += measure('00', sizeOf(1)) + 10 * s;
      }

      const titleLeft = x0 + indent;
      const titleMax = Math.max(10 * s, numberLeft - 10 * s - titleLeft);
      const t = fit(entry.title, size, titleMax);
      text(t, titleLeft, baseline, size, color);

      // 点線（クラシック）・区切り線（モダン）
      if (style === 'classic' && label) {
        const from = titleLeft + measure(t, size) + 6 * s;
        const to = numberLeft - 6 * s;
        if (to - from > 6 * s) {
          items.push({ type: 'line', x1: from, y1: baseline + 1.5 * s, x2: to, y2: baseline + 1.5 * s, width: 1.1 * s, color: GRAY, dash: [0.01, 3.5 * s] });
        }
      } else if (style === 'band') {
        items.push({ type: 'line', x1: x0, y1: rowTop - rowHeight, x2: x1, y2: rowTop - rowHeight, width: 0.5 * s, color: LIGHT });
      }
      links.push({ x: x0, y: rowTop - rowHeight, width: colWidth, height: rowHeight, entry: i });
    }
    return { items, links };
  });
}
