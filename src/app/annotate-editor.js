// 文字・画像の編集の画面（UI層）
//
// ページを大きく表示し、その上に文字・四角・丸・線・矢印・マーカー・署名や印鑑の画像・ふつうの画像を置く。
// 「文字を直す」：元からある文字の行を押すと、その行の文字が入った文字の箱を作る。元の行は、書き出すときにPDFの中身から消す。
// 「消しゴム」：なぞった範囲の、元からある文字・画像を消す。
// 消したあとの見た目は、実際に1ページだけPDFにして描いた絵を、ページの絵として見せる。
// 注釈は「ユーザーの回転をかける前」のページの座標で持つ（annotations.js）。
// 画面では、回転前のページの座標（ピクセル）で描いたものを、SVG の transform でページと同じ向きに回して見せる。
// こうすると、指の位置を回転前の座標に戻すのも getScreenCTM の逆変換だけで済む。
// 画面の中で前後のページに移れる。見たページの編集中の注釈は覚えておき、「完了」でまとめて保存する
// （「キャンセル」なら、変えた内容があれば確かめてから、すべて捨てる）。
// 「1つ戻す」（Ctrl/⌘+Z）で、そのページの直前の変更を取り消せる。

import { ANNOTATION_COLORS, BUILTIN_FONTS, MARKER_COLORS, TEXT_SIZES, eraseRegions, fontKeyOf, inEraseRegion, textLines } from '../core/annotations.js';
import { newId } from '../core/page-list.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const LINE_WIDTH = 2 / 595; // 線の太さ（ページの幅に対する割合。A4で2pt）
const HIGHLIGHT_OPACITY = 0.35;
const MIN_DRAG = 6; // これより短いなぞり方は、図形にしない（画面のピクセル）
const STAGE_PADDING = 12;
const LINE_HEIGHT = 1.3; // 文字の行の間隔（annotations.js と同じ）
const FONT_FAMILY = '"RelaPDF Gothic", sans-serif'; // 書き出しと同じ BIZ UDゴシック（index.html の @font-face）。ほかのフォントは読み込んでから使う
const ERASE_PAD = 0.002; // 「文字を直す」で消す範囲を、行より少し広げる（ページの大きさに対する割合）

const css = (rgb) => `rgb(${rgb.map((v) => Math.round(v * 255)).join(',')})`;

/**
 * @param {object} deps
 * @param {(page: object, annotations: object[]) => Promise<Blob | {blob: Blob, covered: string[]}>} deps.renderPage
 *   ページの絵（ユーザーの回転をかけた向き）。消す範囲があれば、消したあとの絵。covered は、消せるものがなく白で隠す範囲
 * @param {(page: object) => Promise<Array<{text: string, x: number, y: number, w: number, h: number, baseline: number, size: number}>>} [deps.getTextLines]
 *   ページの文字の行（「文字を直す」で使う）
 * @param {(sourceId: string) => Promise<string>} deps.getImageUrl 画像の注釈の表示用URL
 * @param {() => Promise<{sourceId: string, width: number, height: number} | null>} deps.pickImage 署名・印鑑の画像を選んでもらう
 * @param {() => Promise<{sourceId: string, width: number, height: number} | null>} [deps.pickPicture] ふつうの画像を選んでもらう
 * @param {() => Promise<Array<{key: string, name: string}>>} [deps.listFonts] 読み込んだフォントの一覧
 * @param {() => Promise<string | null>} [deps.addFont] フォントを読み込んでもらう（読み込んだフォントのキーを返す）
 * @param {(key: string) => Promise<string>} [deps.fontFamily] 画面に文字を出すときの CSS のフォント名
 * @param {(changes: {pageId: string, annotations: object[]}[]) => void} deps.onApply 「完了」を押したとき（注釈を変えたページだけ）
 * @param {() => Promise<boolean>} [deps.confirmDiscard] 変えた内容を捨てて閉じてよいか、確かめる
 */
export function createAnnotator({
  renderPage,
  getTextLines = async () => [],
  getImageUrl,
  pickImage,
  pickPicture = async () => null,
  listFonts = async () => [],
  addFont = async () => null,
  fontFamily = async () => FONT_FAMILY,
  onApply,
  confirmDiscard = async () => true,
}) {
  const $ = (selector) => document.querySelector(selector);
  const root = $('#annotator');
  const stage = $('#annotator-stage');
  const img = $('#annotator-page');
  const svg = $('#annotator-svg');
  const textBox = $('#annotator-text');
  const hint = $('#annotator-hint');
  const sizeSelect = $('#annotator-size');
  const customSize = sizeSelect.querySelector('[value="custom"]');
  const markerSelect = $('#annotator-marker');
  const fontSelect = $('#annotator-font');
  const deleteButton = root.querySelector('[data-annot="delete"]');
  const undoButton = root.querySelector('[data-annot="undo"]');
  const nav = $('#annotator-nav');
  const pageLabel = $('#annotator-page-label');
  const prevButton = root.querySelector('[data-annot="prev"]');
  const nextButton = root.querySelector('[data-annot="next"]');

  let pages = []; // 開いたときのページの一覧
  let index = 0; // 今見ているページの位置
  let page = null;
  let list = []; // 編集中の注釈
  let undoStack = []; // 今のページの、変える前の注釈（JSON）。「1つ戻す」で使う
  const edits = new Map(); // 見たページの編集中の注釈 pageId → { list, undo }
  let tool = 'select';
  let color = 'red';
  let selectedId = null;
  let drag = null;
  let editing = null; // 文字の入力中 { id | null, x, y }
  let frame = null; // { base: {width, height}（回転前のページのピクセル）, view: {width, height}, rotation, scale }
  let pageUrl = null;
  const imageUrls = new Map();
  let opening = 0;
  let textLinesOfPage = null; // 今のページの文字の行（「文字を直す」を選んだときに読む）
  let shownEraseKey = '[]'; // 今のページの絵に反映した、消す範囲
  let covered = new Set(); // 消せるものがなく、白で隠す範囲（注釈のID）
  let backgroundTimer = 0;
  const measureContext = document.createElement('canvas').getContext('2d');
  let fontKey = 'gothic'; // 新しく置く文字のフォント
  const families = new Map([['gothic', FONT_FAMILY]]); // フォントのキー → CSS のフォント名（読み込み済み）
  const loadingFamilies = new Set();

  /** 画面で使う CSS のフォント名。まだ読み込んでいなければ読み込み始め、終わったら描き直す */
  function familyOf(key = 'gothic') {
    if (families.has(key)) return families.get(key);
    if (!loadingFamilies.has(key)) {
      loadingFamilies.add(key);
      fontFamily(key)
        .then((family) => families.set(key, family))
        .catch(() => families.set(key, FONT_FAMILY))
        .finally(() => {
          loadingFamilies.delete(key);
          draw();
        });
    }
    return FONT_FAMILY;
  }
  /** 使うフォントを読み込んでおく */
  const loadFamilies = (keys) =>
    Promise.all(
      [...new Set(keys)].filter((k) => !families.has(k)).map((k) => fontFamily(k).then((f) => families.set(k, f), () => families.set(k, FONT_FAMILY))),
    );

  /** 文字の幅（回転前のページのピクセル）。書き出しと同じフォントで測る */
  const measure = (text, size, key = 'gothic') => {
    measureContext.font = `${size}px ${familyOf(key)}`;
    return measureContext.measureText(text).width;
  };

  /** フォントを選ぶ欄の選択肢（ゴシック・明朝・読み込んだフォント・「読み込む」） */
  async function refreshFontOptions(extraKeys = []) {
    const users = await listFonts().catch(() => []);
    const options = [...Object.entries(BUILTIN_FONTS).map(([key, name]) => ({ key, name })), ...users];
    for (const key of extraKeys) {
      if (!options.some((o) => o.key === key)) options.push({ key, name: '見つからないフォント（ゴシックで書きます）' });
    }
    fontSelect.replaceChildren(
      ...options.map(({ key, name }) => new Option(name, key)),
      new Option('＋ フォントを読み込む…', '__add'),
    );
    const a = list.find((item) => item.id === selectedId);
    fontSelect.value = a?.type === 'text' ? fontKeyOf(a) : fontKey;
    if (!fontSelect.value) fontSelect.value = 'gothic';
  }
  const eraseKey = (items) => JSON.stringify(eraseRegions({ annotations: items }));

  /**
   * @param {object[]} allPages ページの一覧（前後のページに移れるように）
   * @param {number} startIndex 最初に開くページの位置
   */
  function open(allPages, startIndex = 0) {
    pages = allPages;
    edits.clear();
    page = null;
    setTool('select');
    root.hidden = false;
    document.body.classList.add('editor-open');
    return show(startIndex);
  }

  /** 見ているページを覚えておく（前後のページに移る前・完了の前） */
  function keepCurrent() {
    commitText();
    if (page) edits.set(page.id, { list, undo: undoStack });
  }

  /** i 番目のページを開く */
  async function show(i) {
    keepCurrent();
    index = i;
    page = pages[i];
    const kept = edits.get(page.id);
    list = kept ? kept.list : structuredClone(page.annotations ?? []);
    undoStack = kept ? kept.undo : [];
    selectedId = null;
    drag = null;
    frame = null;
    svg.innerHTML = '';
    nav.hidden = pages.length < 2;
    pageLabel.textContent = `${i + 1} / ${pages.length}ページ`;
    prevButton.disabled = i === 0;
    nextButton.disabled = i === pages.length - 1;
    undoButton.disabled = undoStack.length === 0;
    textLinesOfPage = null;
    clearTimeout(backgroundTimer);
    const token = ++opening;
    root.classList.add('loading');
    try {
      // 文字の幅を測るフォントを、先に読み込んでおく
      await document.fonts?.load(`16px ${FONT_FAMILY}`).catch(() => {});
      const fontKeys = list.filter((a) => a.type === 'text').map(fontKeyOf);
      await loadFamilies(fontKeys);
      await refreshFontOptions(fontKeys.filter((k) => k.startsWith('user:')));
      shownEraseKey = eraseKey(list);
      const rendered = await renderPage(page, list);
      if (token !== opening) return;
      await showBackground(rendered);
      if (token !== opening) return;
      if (tool === 'edit') loadTextLines();
      for (const a of list) if (a.type === 'image') await loadImageUrl(a.sourceId);
      if (token !== opening) return;
      const view = { width: img.naturalWidth, height: img.naturalHeight };
      const sideways = page.rotation === 90 || page.rotation === 270;
      frame = { view, base: sideways ? { width: view.height, height: view.width } : view, rotation: page.rotation, scale: 1 };
      root.classList.remove('loading');
      layout();
      if (!root.contains(document.activeElement) || document.activeElement === document.body) {
        root.querySelector('[data-annot="apply"]').focus();
      }
    } catch (error) {
      console.error(error);
      close();
    }
  }

  /** ページの絵を差し替える */
  async function showBackground(rendered) {
    const blob = rendered instanceof Blob ? rendered : rendered.blob;
    covered = new Set(rendered instanceof Blob ? [] : rendered.covered ?? []);
    const url = URL.createObjectURL(blob);
    const loaded = new Image();
    loaded.src = url;
    await loaded.decode();
    img.src = url;
    await img.decode();
    if (pageUrl) URL.revokeObjectURL(pageUrl);
    pageUrl = url;
  }

  /** 消す範囲が変わったら、少し待ってから、消したあとの絵を作り直す */
  function scheduleBackground() {
    if (!page || !frame) return;
    clearTimeout(backgroundTimer);
    const key = eraseKey(list);
    if (key === shownEraseKey) return;
    backgroundTimer = setTimeout(async () => {
      const token = opening;
      const target = page;
      shownEraseKey = key;
      root.classList.add('refreshing');
      try {
        const rendered = await renderPage(target, structuredClone(list));
        if (token !== opening || page !== target) return;
        await showBackground(rendered);
        const hidden = list.filter((a) => covered.has(a.id));
        if (hidden.length) hint.textContent = '消せる文字や画像が見つからなかった所は、白で塗って隠します（スキャンした書類・写真など）';
        draw();
      } catch (error) {
        console.error(error);
      } finally {
        if (token === opening) root.classList.remove('refreshing');
      }
    }, 250);
  }

  /** 「文字を直す」で押せる、ページの文字の行を読む */
  async function loadTextLines() {
    if (textLinesOfPage || !page) return;
    const target = page;
    try {
      const lines = await getTextLines(target);
      if (page !== target) return;
      textLinesOfPage = lines;
    } catch (error) {
      console.error(error);
      textLinesOfPage = [];
    }
    if (tool === 'edit') {
      hint.textContent = textLinesOfPage.length
        ? '直したい文字の行（青い枠）を押してください'
        : 'このページには、直せる文字が見つかりませんでした。スキャンした書類などは「消しゴム」で消してから「文字」で書いてください';
    }
    draw();
  }

  function close() {
    opening += 1;
    clearTimeout(backgroundTimer);
    textLinesOfPage = null;
    commitText();
    root.hidden = true;
    document.body.classList.remove('editor-open');
    page = null;
    pages = [];
    edits.clear();
    undoStack = [];
    frame = null;
    drag = null;
    svg.innerHTML = '';
    img.removeAttribute('src');
    if (pageUrl) URL.revokeObjectURL(pageUrl);
    pageUrl = null;
  }

  const isOpen = () => !root.hidden;

  /** 保存するときの注釈（空の文字は外す。直した行を空にしたときは、元の行を消すだけにする） */
  const cleaned = (items) =>
    items
      .map((a) => (a.type === 'text' && !a.text.trim() && a.erase ? { id: a.id, type: 'erase', ...a.erase } : a))
      .filter((a) => (a.type === 'text' ? a.text.trim() : true));

  /** 注釈を変えたページ */
  function changedPages() {
    keepCurrent();
    const changes = [];
    for (const p of pages) {
      const kept = edits.get(p.id);
      if (!kept) continue;
      const annotations = cleaned(kept.list);
      if (JSON.stringify(annotations) !== JSON.stringify(p.annotations ?? [])) changes.push({ pageId: p.id, annotations });
    }
    return changes;
  }

  /** キャンセル・Esc・スマホの「戻る」：変えた内容があれば、捨ててよいか確かめてから閉じる */
  async function requestClose() {
    if (!isOpen()) return;
    if (changedPages().length > 0 && !(await confirmDiscard())) return;
    close();
  }

  /**
   * 注釈を変える操作をする。変わったら、変える前の状態を「1つ戻す」のために取っておく。
   * @param {() => void} change
   */
  function record(change) {
    const before = JSON.stringify(list);
    change();
    remember(before);
  }

  /** 変える前の状態 before と今が違えば、「1つ戻す」のために取っておく */
  function remember(before) {
    if (JSON.stringify(list) === before) return;
    undoStack.push(before);
    undoButton.disabled = false;
    scheduleBackground();
  }

  /** 1つ戻す（今のページの直前の変更を取り消す） */
  function undoLast() {
    commitText();
    const before = undoStack.pop();
    undoButton.disabled = undoStack.length === 0;
    if (before === undefined) return;
    list = JSON.parse(before);
    selectedId = null;
    draw();
    scheduleBackground();
  }

  async function loadImageUrl(sourceId) {
    if (!imageUrls.has(sourceId)) imageUrls.set(sourceId, await getImageUrl(sourceId));
    return imageUrls.get(sourceId);
  }

  /** 画面の大きさに合わせて、ページの絵と注釈の位置を決める */
  function layout() {
    if (!frame || !isOpen()) return;
    const rect = stage.getBoundingClientRect();
    const scale = Math.min((rect.width - STAGE_PADDING * 2) / frame.view.width, (rect.height - STAGE_PADDING * 2) / frame.view.height);
    frame.scale = Math.max(0.01, scale);
    const width = frame.view.width * frame.scale;
    const height = frame.view.height * frame.scale;
    const left = (rect.width - width) / 2;
    const top = (rect.height - height) / 2;
    for (const el of [img, svg]) {
      Object.assign(el.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
    }
    svg.setAttribute('viewBox', `0 0 ${frame.view.width} ${frame.view.height}`);
    draw();
  }

  /** 回転前のページの座標を、画面の向きに回す変換 */
  function rootTransform() {
    const { width, height } = frame.view;
    switch (frame.rotation) {
      case 90:
        return `translate(${width},0) rotate(90)`;
      case 180:
        return `translate(${width},${height}) rotate(180)`;
      case 270:
        return `translate(0,${height}) rotate(270)`;
      default:
        return '';
    }
  }

  const el = (name, attrs = {}) => {
    const node = document.createElementNS(SVG_NS, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    return node;
  };

  /** 注釈をすべて描き直す */
  function draw() {
    if (!frame) return;
    const { width: W, height: H } = frame.base;
    const lw = LINE_WIDTH * W;
    const group = el('g', { id: 'annot-root', transform: rootTransform() });
    // ページ全体を覆う、指の位置を受け取るための透明な四角
    group.append(el('rect', { x: 0, y: 0, width: W, height: H, fill: 'transparent', class: 'annot-bg' }));
    // 「文字を直す」：押せる文字の行（もう直した・消した行は出さない）
    if (tool === 'edit' && textLinesOfPage) {
      const regions = eraseRegions({ annotations: list });
      textLinesOfPage.forEach((line, i) => {
        if (inEraseRegion(regions, line.x + line.w / 2, line.y + line.h / 2)) return;
        group.append(el('rect', { x: line.x * W, y: line.y * H, width: line.w * W, height: line.h * H, class: 'text-line', 'data-line': i, 'stroke-width': 1.5 / frame.scale }));
      });
    }
    for (const a of list) {
      const c = a.color ? css(ANNOTATION_COLORS[a.color]) : null;
      const g = el('g', { class: 'ann', 'data-id': a.id });
      switch (a.type) {
        case 'erase': {
          // 消しゴムの範囲（中身は、ページの絵から消えている）。白で隠す所は白く塗る
          const box = { x: a.x * W, y: a.y * H, width: a.w * W, height: a.h * H };
          if (covered.has(a.id)) g.append(el('rect', { ...box, fill: '#fff' }));
          g.append(el('rect', { ...box, class: 'erase-area', 'stroke-width': 1.5 / frame.scale }));
          break;
        }
        case 'rect':
        case 'highlight':
        case 'redact':
        case 'ellipse': {
          const x = a.x * W;
          const y = a.y * H;
          const w = a.w * W;
          const h = a.h * H;
          const shape =
            a.type === 'ellipse'
              ? el('ellipse', { cx: x + w / 2, cy: y + h / 2, rx: w / 2, ry: h / 2 })
              : el('rect', { x, y, width: w, height: h });
          if (a.type === 'redact') shape.setAttribute('fill', '#000');
          else if (a.type === 'highlight') shape.setAttribute('fill', c), shape.setAttribute('fill-opacity', HIGHLIGHT_OPACITY);
          else shape.setAttribute('fill', 'transparent'), shape.setAttribute('stroke', c), shape.setAttribute('stroke-width', lw);
          g.append(shape);
          break;
        }
        case 'line':
        case 'arrow': {
          const p1 = { x: a.x1 * W, y: a.y1 * H };
          const p2 = { x: a.x2 * W, y: a.y2 * H };
          g.append(el('line', { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, class: 'ann-hit', 'stroke-width': Math.max(lw * 6, 14 / frame.scale) }));
          g.append(el('line', { x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, stroke: c, 'stroke-width': lw, 'stroke-linecap': 'round' }));
          if (a.type === 'arrow') {
            const len = Math.hypot(p2.x - p1.x, p2.y - p1.y);
            const size = Math.min((14 / 595) * W, len * 0.4);
            for (const sign of [1, -1]) {
              const t = Math.atan2(p2.y - p1.y, p2.x - p1.x) + Math.PI + (sign * 25 * Math.PI) / 180;
              g.append(el('line', { x1: p2.x, y1: p2.y, x2: p2.x + Math.cos(t) * size, y2: p2.y + Math.sin(t) * size, stroke: c, 'stroke-width': lw, 'stroke-linecap': 'round' }));
            }
          }
          break;
        }
        case 'text': {
          // 直した行：元の行の範囲（ページの絵から消えている。白で隠す所は白く塗る）
          if (a.erase && covered.has(a.id)) {
            g.append(el('rect', { x: a.erase.x * W, y: a.erase.y * H, width: a.erase.w * W, height: a.erase.h * H, fill: '#fff' }));
          }
          if (a.erase && a.id === selectedId) {
            g.append(el('rect', { x: a.erase.x * W, y: a.erase.y * H, width: a.erase.w * W, height: a.erase.h * H, class: 'erase-area', 'stroke-width': 1.5 / frame.scale }));
          }
          // 文字の左上を原点にして、文字の向きに回す
          const inner = el('g', { transform: `translate(${a.x * W},${a.y * H}) rotate(${a.rotation ?? 0})`, class: 'ann-content' });
          const size = a.size * W;
          const lines = textLines(a, W, measure);
          if (a.width) {
            // 文字の箱：箱全体で押せるようにする
            inner.append(el('rect', { x: 0, y: 0, width: a.width * W, height: size * (lines.length - 1) * LINE_HEIGHT + size * 1.1, class: 'ann-hit text-box' }));
          }
          if (a.marker) {
            lines.forEach((line, i) => {
              if (!line.trim()) return;
              const pad = size * 0.08;
              inner.append(
                el('rect', {
                  x: -pad,
                  y: size * (i * LINE_HEIGHT - 0.06),
                  width: measure(line, size, fontKeyOf(a)) + pad * 2,
                  height: size * 1.16,
                  fill: css(MARKER_COLORS[a.marker]),
                  'fill-opacity': HIGHLIGHT_OPACITY,
                }),
              );
            });
          }
          const text = el('text', { 'font-size': size, fill: c, class: 'ann-text' });
          text.style.fontFamily = familyOf(fontKeyOf(a));
          lines.forEach((line, i) => {
            const span = el('tspan', { x: 0, y: size * (0.88 + i * LINE_HEIGHT) });
            span.textContent = line || ' ';
            text.append(span);
          });
          inner.append(text);
          g.append(inner);
          break;
        }
        case 'image': {
          const inner = el('g', { transform: `translate(${a.x * W},${a.y * H}) rotate(${a.rotation ?? 0})`, class: 'ann-content' });
          const image = el('image', { x: 0, y: 0, width: a.w * W, height: a.h * W, preserveAspectRatio: 'none' });
          image.setAttribute('href', imageUrls.get(a.sourceId) ?? '');
          inner.append(image);
          g.append(inner);
          break;
        }
        default:
          break;
      }
      group.append(g);
    }
    svg.replaceChildren(group);
    // 文字は、囲む四角で押せるようにする（文字の大きさは描いてから分かる）
    for (const g of group.querySelectorAll('.ann')) {
      const text = g.querySelector('.ann-text');
      if (text) {
        const box = text.getBBox();
        text.before(el('rect', { x: box.x - 4, y: box.y - 4, width: box.width + 8, height: box.height + 8, class: 'ann-hit' }));
      }
    }
    drawSelection(group);
    deleteButton.disabled = !selectedId;
  }

  /** 選んでいる注釈の枠と、大きさを変えるつまみ */
  function drawSelection(group) {
    const a = list.find((item) => item.id === selectedId);
    if (!a) return;
    const { width: W, height: H } = frame.base;
    const r = 9 / frame.scale; // つまみの大きさ（画面で約9px）
    const handle = (x, y, name, parent = group) =>
      parent.append(el('circle', { cx: x, cy: y, r, class: 'sel-handle', 'data-handle': name, 'stroke-width': 2 / frame.scale }));
    const outline = (x, y, w, h, parent = group) =>
      parent.append(el('rect', { x, y, width: w, height: h, class: 'sel-outline', 'stroke-width': 1.5 / frame.scale }));
    if (a.type === 'line' || a.type === 'arrow') {
      handle(a.x1 * W, a.y1 * H, 'p1');
      handle(a.x2 * W, a.y2 * H, 'p2');
    } else if (a.type === 'text' || a.type === 'image') {
      const node = group.querySelector(`.ann[data-id="${CSS.escape(a.id)}"] .ann-content`);
      const box = node.getBBox();
      outline(box.x - 4, box.y - 4, box.width + 8, box.height + 8, node);
      if (a.type === 'image') handle(a.w * W, a.h * W, 'resize', node);
      // 文字の箱の幅（右の辺の真ん中のつまみ）。動かすと、その幅で折り返す
      if (a.type === 'text') handle(a.width ? a.width * W : box.x + box.width, box.y + box.height / 2, 'width', node);
    } else {
      outline(a.x * W, a.y * H, a.w * W, a.h * H);
      handle((a.x + a.w) * W, (a.y + a.h) * H, 'resize');
    }
  }

  /** 画面の位置を、回転前のページのピクセル座標にする（node を指定すると、その要素の中の座標） */
  function toLocal(event, node = svg.querySelector('#annot-root')) {
    const point = svg.createSVGPoint();
    point.x = event.clientX;
    point.y = event.clientY;
    return point.matrixTransform(node.getScreenCTM().inverse());
  }

  function setTool(next) {
    commitText();
    tool = next;
    for (const button of root.querySelectorAll('[data-tool]')) button.setAttribute('aria-pressed', String(button.dataset.tool === tool));
    hint.textContent =
      tool === 'select'
        ? '押して選ぶと、動かしたり大きさを変えたりできます'
        : tool === 'edit'
          ? textLinesOfPage
            ? '直したい文字の行（青い枠）を押してください'
            : '文字の行を読み取っています…'
          : tool === 'text'
            ? '文字を置く場所を押してください'
            : tool === 'erase'
              ? '消したい所をなぞってください。中にある文字や画像が、PDFから消えます'
              : tool === 'redact'
                ? '隠す部分をなぞってください。墨消ししたページは、作成するときに画像になり、下の文字も消えます'
                : 'ページの上をなぞってください';
    svg.style.cursor = tool === 'select' ? 'default' : tool === 'edit' ? 'text' : 'crosshair';
    if (tool === 'edit') loadTextLines();
    draw();
  }

  function select(id) {
    selectedId = id;
    const a = list.find((item) => item.id === id);
    if (a?.color && a.type !== 'highlight') setColor(a.color, false);
    if (a?.type === 'text') {
      const key = Object.entries(TEXT_SIZES).find(([, v]) => Math.abs(v - a.size) < 1e-6)?.[0];
      customSize.hidden = Boolean(key);
      sizeSelect.value = key ?? 'custom';
      markerSelect.value = a.marker ?? '';
      fontSelect.value = fontKeyOf(a);
    }
    draw();
  }

  function setColor(next, applyToSelected = true) {
    color = next;
    for (const button of root.querySelectorAll('[data-color]')) button.setAttribute('aria-pressed', String(button.dataset.color === color));
    if (!applyToSelected) return;
    const a = list.find((item) => item.id === selectedId);
    if (a?.color && a.type !== 'highlight') {
      record(() => (a.color = color));
      draw();
    }
  }

  /** 新しく置く文字や画像の向き：画面で見て正しい向きになるよう、ページの回転と逆に回す */
  const uprightRotation = () => (360 - frame.rotation) % 360;

  // ---- 指・マウスの操作 ----

  svg.addEventListener('pointerdown', (event) => {
    if (!frame || event.button > 0) return;
    if (editing) {
      commitText();
      return;
    }
    const { width: W, height: H } = frame.base;
    const p = toLocal(event);
    event.preventDefault();
    const before = JSON.stringify(list); // 「1つ戻す」のため、変える前の状態

    if (tool === 'select') {
      const handle = event.target.closest('[data-handle]');
      const item = event.target.closest('.ann');
      if (handle && selectedId) {
        drag = { kind: handle.dataset.handle, id: selectedId, start: p, before };
      } else if (item) {
        const wasSelected = selectedId === item.dataset.id;
        if (!wasSelected) select(item.dataset.id);
        const a = list.find((x) => x.id === item.dataset.id);
        drag = { kind: 'move', id: a.id, start: p, original: structuredClone(a), moved: false, wasSelected, before };
      } else {
        select(null);
        return;
      }
      svg.setPointerCapture(event.pointerId);
      return;
    }
    if (tool === 'text') {
      startText(null, p.x / W, p.y / H);
      return;
    }
    if (tool === 'edit') {
      // もう置いた文字を押したら、それを書き直す
      const item = event.target.closest('.ann');
      const existing = item && list.find((x) => x.id === item.dataset.id);
      if (existing?.type === 'text') {
        select(existing.id);
        startText(existing.id, existing.x, existing.y);
        return;
      }
      const target = event.target.closest('.text-line');
      if (target) editLine(textLinesOfPage[Number(target.dataset.line)]);
      return;
    }
    // 図形・消しゴム：なぞった範囲で作る
    const a = { id: newId('ann'), type: tool };
    if (tool !== 'redact' && tool !== 'erase') a.color = tool === 'highlight' ? 'yellow' : color;
    if (tool === 'line' || tool === 'arrow') Object.assign(a, { x1: p.x / W, y1: p.y / H, x2: p.x / W, y2: p.y / H });
    else Object.assign(a, { x: p.x / W, y: p.y / H, w: 0, h: 0 });
    list.push(a);
    drag = { kind: 'create', id: a.id, start: p, startEvent: { x: event.clientX, y: event.clientY }, before };
    svg.setPointerCapture(event.pointerId);
  });

  svg.addEventListener('pointermove', (event) => {
    if (!drag || !frame) return;
    event.preventDefault();
    const { width: W, height: H } = frame.base;
    const p = toLocal(event);
    const a = list.find((item) => item.id === drag.id);
    if (!a) return;
    if (drag.kind === 'create') {
      if (a.type === 'line' || a.type === 'arrow') Object.assign(a, { x2: p.x / W, y2: p.y / H });
      else {
        const x0 = Math.min(drag.start.x, p.x);
        const y0 = Math.min(drag.start.y, p.y);
        Object.assign(a, { x: x0 / W, y: y0 / H, w: Math.abs(p.x - drag.start.x) / W, h: Math.abs(p.y - drag.start.y) / H });
      }
    } else if (drag.kind === 'move') {
      const dx = (p.x - drag.start.x) / W;
      const dy = (p.y - drag.start.y) / H;
      const o = drag.original;
      // 少しの指のぶれは、動かしたことにしない
      if (!drag.moved && Math.hypot(dx * W, dy * H) * frame.scale < 3) return;
      drag.moved = true;
      if (a.type === 'line' || a.type === 'arrow') Object.assign(a, { x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy });
      else Object.assign(a, { x: clamp(o.x + dx), y: clamp(o.y + dy) });
    } else if (drag.kind === 'p1' || drag.kind === 'p2') {
      const n = drag.kind === 'p1' ? 1 : 2;
      a[`x${n}`] = clamp(p.x / W);
      a[`y${n}`] = clamp(p.y / H);
    } else if (drag.kind === 'width') {
      // 文字の箱の幅（文字の向きの座標で）
      const local = toLocal(event, svg.querySelector(`.ann[data-id="${CSS.escape(a.id)}"] .ann-content`));
      a.width = Math.min(2, Math.max(a.size * 1.5, local.x / W));
    } else if (drag.kind === 'resize') {
      if (a.type === 'image') {
        // 画像は、画像の向きの座標で大きさを決め、縦横の比率は変えない
        const local = toLocal(event, svg.querySelector(`.ann[data-id="${CSS.escape(a.id)}"] .ann-content`));
        const ratio = a.h / a.w;
        const w = Math.max(0.02, local.x / W);
        Object.assign(a, { w, h: w * ratio });
      } else {
        Object.assign(a, { w: Math.max(0.005, p.x / W - a.x), h: Math.max(0.005, p.y / H - a.y) });
      }
    }
    draw();
  });

  const endDrag = (event) => {
    if (!drag) return;
    const current = drag;
    drag = null;
    if (current.kind === 'create') {
      const distance = Math.hypot(event.clientX - current.startEvent.x, event.clientY - current.startEvent.y);
      if (distance < MIN_DRAG) {
        // 押しただけのときは作らない（「1つ戻す」の対象にもしない）
        list = list.filter((item) => item.id !== current.id);
        hint.textContent = 'なぞって、大きさを決めてください';
        draw();
        return;
      }
      remember(current.before);
      // 作ったら「選ぶ」に戻し、すぐに動かしたり大きさを変えたりできるようにする
      setTool('select');
      select(current.id);
    } else {
      remember(current.before); // 動かした・大きさを変えた
      if (current.kind === 'move' && !current.moved) {
        const a = list.find((item) => item.id === current.id);
        // 選んである文字をもう一度押したら、書き直す
        if (a?.type === 'text' && current.wasSelected) startText(a.id, a.x, a.y);
      }
    }
  };
  svg.addEventListener('pointerup', endDrag);
  svg.addEventListener('pointercancel', endDrag);
  svg.addEventListener('dblclick', (event) => {
    const item = event.target.closest('.ann');
    const a = item && list.find((x) => x.id === item.dataset.id);
    if (a?.type === 'text') startText(a.id, a.x, a.y);
  });

  // ---- 文字の入力 ----

  /**
   * 「文字を直す」：元の文字の行から、同じ場所・同じくらいの大きさの文字の箱を作り、すぐ書き直せるようにする。
   * 元の行は、書き出すときに消す（erase）。
   */
  function editLine(line) {
    if (!line || !frame) return;
    commitText();
    const { width: W, height: H } = frame.base;
    // 文字認識（OCR）の行は、大きさと文字の並ぶ線が分からないので、行の高さから見積もる
    const size = Math.min(0.5, Math.max(0.004, line.size ?? ((line.h * H) / W) * 0.8));
    const baseline = line.baseline ?? line.y + line.h * 0.82;
    const before = JSON.stringify(list);
    const a = {
      id: newId('ann'),
      type: 'text',
      // 書き出しでは、文字の上から 0.88 文字分の所に、文字の並ぶ線が来る
      x: line.x,
      y: (baseline * H - 0.88 * size * W) / H,
      text: line.text,
      size,
      color: 'black',
      rotation: 0, // 元の行と同じ向き（回転前のページに対して横書き）
      // 箱の幅：元の行の幅（同じ文字でも書体で幅が変わるので、新しい書体で測った幅と大きいほう）に少し余裕を足す
      width: Math.min(2, Math.max(line.w, measure(line.text, size * W, fontKey) / W) + size * 0.3),
      erase: { x: line.x - ERASE_PAD, y: line.y - ERASE_PAD, w: line.w + ERASE_PAD * 2, h: line.h + ERASE_PAD * 2 },
    };
    if (markerSelect.value) a.marker = markerSelect.value;
    if (fontKey !== 'gothic') a.font = fontKey;
    list.push(a);
    select(a.id);
    startText(a.id, a.x, a.y, { before, created: true });
  }

  /** 文字の入力欄を、置く場所（画面）に出す */
  function startText(id, x, y, { before = null, created = false } = {}) {
    commitText();
    const a = id ? list.find((item) => item.id === id) : null;
    editing = { id, x, y, before, created };
    const { width: W, height: H } = frame.base;
    const point = svg.createSVGPoint();
    point.x = x * W;
    point.y = y * H;
    const screen = point.matrixTransform(svg.querySelector('#annot-root').getScreenCTM());
    const stageRect = stage.getBoundingClientRect();
    textBox.hidden = false;
    textBox.value = a?.text ?? '';
    Object.assign(textBox.style, {
      left: `${Math.min(screen.x - stageRect.left, stageRect.width - 180)}px`,
      top: `${Math.min(screen.y - stageRect.top, stageRect.height - 60)}px`,
      color: css(ANNOTATION_COLORS[a?.color ?? color]),
      fontFamily: familyOf(a ? fontKeyOf(a) : fontKey),
    });
    textBox.focus();
    if (created) textBox.select();
  }

  /** 入力した文字を、注釈にする（空なら消す） */
  function commitText() {
    if (!editing) return;
    const { id, x, y } = editing;
    const before = editing.before ?? JSON.stringify(list);
    editing = null;
    const value = textBox.value.replace(/\s+$/, '');
    textBox.hidden = true;
    if (id) {
      const index = list.findIndex((item) => item.id === id);
      const a = list[index];
      if (a && value) a.text = value;
      // 直した行を空にしたときは、元の行を消すだけにする
      else if (a?.erase) list[index] = { id: a.id, type: 'erase', ...a.erase };
      else list = list.filter((item) => item.id !== id);
    } else if (value) {
      const size = sizeSelect.value === 'custom' ? TEXT_SIZES.medium : TEXT_SIZES[sizeSelect.value];
      const a = { id: newId('ann'), type: 'text', x, y, text: value, size, color, rotation: uprightRotation() };
      if (markerSelect.value) a.marker = markerSelect.value;
      if (fontKey !== 'gothic') a.font = fontKey;
      list.push(a);
      selectedId = a.id;
      setTool('select');
    }
    remember(before);
    draw();
  }

  textBox.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      // 「文字を直す」で作ったばかりの箱は、作る前に戻す
      if (editing?.created) list = JSON.parse(editing.before);
      editing = null;
      textBox.hidden = true;
      draw();
    } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      commitText();
    }
  });
  textBox.addEventListener('blur', () => setTimeout(commitText, 0));

  // ---- 署名・印鑑の画像 ----

  async function placeImage(picker = pickImage) {
    commitText();
    const picked = await picker();
    if (!picked || !frame) return;
    await loadImageUrl(picked.sourceId);
    const { width: W, height: H } = frame.base;
    const rotation = uprightRotation();
    const sideways = rotation === 90 || rotation === 270;
    // 画面で見た幅が、ページの幅の約3割になる大きさで、ページの中央に置く
    const viewWidth = sideways ? H : W;
    let w = (viewWidth * 0.3) / W;
    let h = (w * picked.height) / picked.width;
    const maxH = ((sideways ? W : H) * 0.25) / W;
    if (h > maxH) {
      w *= maxH / h;
      h = maxH;
    }
    // 画像の左上（画像の向きで）を、画像の中心がページの中心に来る位置にする
    const cw = w * W;
    const ch = h * W;
    const center = { x: W / 2, y: H / 2 };
    const right = { 0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1] }[rotation];
    const down = { 0: [0, 1], 90: [-1, 0], 180: [0, -1], 270: [1, 0] }[rotation];
    const x = center.x - (right[0] * cw) / 2 - (down[0] * ch) / 2;
    const y = center.y - (right[1] * cw) / 2 - (down[1] * ch) / 2;
    const a = { id: newId('ann'), type: 'image', x: x / W, y: y / H, w, h, sourceId: picked.sourceId, rotation };
    record(() => list.push(a));
    setTool('select');
    select(a.id);
  }

  function removeSelected() {
    if (!selectedId) return;
    record(() => (list = list.filter((item) => item.id !== selectedId)));
    selectedId = null;
    draw();
  }

  function apply() {
    if (!page) return;
    const changes = changedPages();
    close();
    onApply(changes);
  }

  root.addEventListener('click', (event) => {
    const toolButton = event.target.closest('[data-tool]');
    if (toolButton) return setTool(toolButton.dataset.tool);
    const colorButton = event.target.closest('[data-color]');
    if (colorButton) return setColor(colorButton.dataset.color);
    const action = event.target.closest('[data-annot]')?.dataset.annot;
    if (action === 'apply') apply();
    else if (action === 'cancel') requestClose();
    else if (action === 'undo') undoLast();
    else if (action === 'prev' && index > 0) show(index - 1);
    else if (action === 'next' && index < pages.length - 1) show(index + 1);
    else if (action === 'delete') removeSelected();
    else if (action === 'image') placeImage();
    else if (action === 'picture') placeImage(pickPicture);
  });
  sizeSelect.addEventListener('change', () => {
    if (sizeSelect.value === 'custom') return;
    customSize.hidden = true;
    const a = list.find((item) => item.id === selectedId);
    if (a?.type === 'text') {
      record(() => (a.size = TEXT_SIZES[sizeSelect.value]));
      draw();
    }
  });
  fontSelect.addEventListener('change', async () => {
    const a = list.find((item) => item.id === selectedId);
    let key = fontSelect.value;
    if (key === '__add') {
      key = await addFont();
      await refreshFontOptions();
      if (!key) {
        fontSelect.value = a?.type === 'text' ? fontKeyOf(a) : fontKey;
        return;
      }
      fontSelect.value = key;
    }
    fontKey = key;
    await loadFamilies([key]);
    if (a?.type === 'text') {
      record(() => {
        if (key === 'gothic') delete a.font;
        else a.font = key;
      });
    }
    draw();
  });
  markerSelect.addEventListener('change', () => {
    const a = list.find((item) => item.id === selectedId);
    if (a?.type === 'text') {
      record(() => {
        if (markerSelect.value) a.marker = markerSelect.value;
        else delete a.marker;
      });
      draw();
    }
  });
  root.addEventListener('keydown', (event) => {
    if (event.target === textBox || event.target.closest('select')) return;
    const mod = event.ctrlKey || event.metaKey;
    if (event.key === 'Escape') {
      // Esc は、まず選んでいる注釈を外す。何も選んでいなければ閉じる（変えた内容があれば確かめる）
      event.preventDefault(); // 開いた確認のダイアログが、同じ Esc で閉じないように
      if (selectedId) select(null);
      else requestClose();
    } else if (mod && event.key.toLowerCase() === 'z' && !event.shiftKey) {
      event.preventDefault();
      undoLast();
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId) {
      event.preventDefault();
      removeSelected();
    }
  });
  window.addEventListener('resize', layout);
  // 説明の文字が折り返して、描く場所の大きさが変わったときも、位置を合わせ直す
  new ResizeObserver(() => layout()).observe(stage);

  return { open, close, requestClose, isOpen };
}

const clamp = (v) => Math.min(1.2, Math.max(-0.2, v));
