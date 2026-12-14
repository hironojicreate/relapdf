// 4点補正の画面（UI層）
//
// 写真の上に四角形を表示し、四隅の丸（角）と辺の中点の丸をつまんで、書類の四隅に合わせてもらう。
// つまんでいる間は、指で隠れる部分を拡大した「ルーペ」を表示する。
// 画面にはページの回転をかけた向きで表示し、保存するときに回転前の座標に戻す。
// 「書類モード」のスイッチで、そのページの色補正（背景を白く・文字をくっきり）も切り替えられる。
// 書類モードでないときは「明るさを自動で」と「明るさ」も変えられ、写真の見え方にすぐ反映する。
// 書類の端が写真からはみ出していることもあるので、四隅は写真の外（画面の端まで）にも動かせる。
// まだ補正していない写真は、自動で見つけた書類の四隅（見つからなければ少し内側）から始める。

import { fitLongSide } from '../core/layout.js';
import { applyAutoLevels, applyBrightnessCurve } from '../core/color.js';
import { PERSPECTIVE_MARGIN } from '../core/page-list.js';
import { defaultCorners, fromDisplayPoint, isConvexQuad, toDisplayPoint } from '../core/perspective.js';
import { drawImageClipped } from '../web/canvas-util.js';
import { decodeImage } from '../web/image.js';
import { detectCorners } from '../web/detect-image.js';

const DISPLAY_LONG_SIDE = 1600; // 補正画面に表示する画像の長辺（メモリを節約するため縮小する）
const LOUPE_ZOOM = 3;
const STAGE_PADDING = 22; // 角の丸が画面の端で切れないための余白
const HINT = '書類の四隅に、丸を合わせてください';

/**
 * @param {object} options
 * @param {(page: object) => Promise<Blob>} options.getBlob 写真の中身を返す
 * @param {(pageId: string, perspective: object|null, filter: string, brightness: number) => void} options.onApply 「完了」「補正しない」を押したとき
 * @param {() => Promise<boolean>} [options.confirmDiscard] 変えた内容を捨てて閉じてよいか、確かめる
 */
export function createPerspectiveEditor({ getBlob, onApply, confirmDiscard = async () => true }) {
  const $ = (selector) => document.querySelector(selector);
  const root = $('#editor');
  const stage = $('#editor-stage');
  const canvas = $('#editor-canvas');
  const overlay = $('#editor-overlay');
  const loupe = $('#editor-loupe');
  const a4Toggle = $('#editor-a4');
  const documentToggle = $('#editor-document');
  const autoToggle = $('#editor-auto');
  const autoField = $('#editor-auto-field');
  const brightnessField = $('#editor-brightness-field');
  const brightnessInput = $('#editor-brightness');
  const brightnessLabel = $('#editor-brightness-value');
  const hint = root.querySelector('.editor-hint');

  let page = null;
  let base = null; // 回転をかけて縮小した表示用の画像（canvas）。明るさの補正をかけたもの
  let plain = null; // 明るさの補正をかける前の、表示用の画像の画素
  let detected = null; // 自動で見つけた四隅（回転前の向き。見つからなければ null）
  let corners = []; // 画面の向きでの四隅（0〜1）
  let box = null; // 画像を表示している位置と大きさ（stage の中、CSSピクセル）
  let drag = null;
  let opening = 0;
  let initial = null; // 開いたときの状態（変えたかどうかを調べるため）

  const currentState = () =>
    JSON.stringify({ corners, a4: a4Toggle.checked, filter: currentFilter(), brightness: currentBrightness() });

  /** スイッチの状態から決まる色補正 */
  function currentFilter() {
    if (documentToggle.checked) return 'document';
    return autoToggle.checked ? 'auto' : 'none';
  }

  /** 明るさ（書類モードのときは使わないので 0） */
  function currentBrightness() {
    return documentToggle.checked ? 0 : Number(brightnessInput.value) || 0;
  }

  /** 書類モードかどうかで、明るさの欄を出し分け、表示の値をそろえる */
  function syncTone() {
    const isDocument = documentToggle.checked;
    autoField.hidden = isDocument;
    brightnessField.hidden = isDocument;
    const value = Number(brightnessInput.value) || 0;
    brightnessLabel.textContent = value === 0 ? '±0' : `${value > 0 ? '+' : '−'}${Math.round(Math.abs(value) * 100)}`;
  }

  /** 表示用の画像に、明るさの補正をかけ直す（書類モードは、四隅を合わせやすいよう元の写真のまま見せる） */
  function renderTone() {
    if (!base || !plain) return;
    const image = new ImageData(new Uint8ClampedArray(plain.data), plain.width, plain.height);
    if (currentFilter() === 'auto') applyAutoLevels(image);
    applyBrightnessCurve(image, currentBrightness());
    base.getContext('2d').putImageData(image, 0, 0);
    layout();
  }
  const hasChanges = () => initial !== null && currentState() !== initial;

  async function open(target) {
    initial = null;
    page = target;
    const token = ++opening;
    root.hidden = false;
    document.body.classList.add('editor-open');
    root.classList.add('loading');
    a4Toggle.checked = page.perspective?.aspect === 'a4';
    documentToggle.checked = page.filter === 'document';
    autoToggle.checked = page.filter === 'auto';
    brightnessInput.value = String(page.brightness ?? 0);
    syncTone();
    hint.textContent = HINT;
    setCorners(page.perspective?.corners ?? defaultCorners());
    try {
      const prepared = await prepareBase(await getBlob(page), page.rotation);
      if (token !== opening) return; // 準備中に閉じられた
      base = prepared.canvas;
      plain = base.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, base.width, base.height);
      detected = prepared.detected;
      if (!page.perspective && detected) setCorners(detected);
      initial = currentState();
      root.classList.remove('loading');
      renderTone();
      root.querySelector('[data-editor="apply"]').focus();
    } catch (error) {
      console.error(error);
      close();
    }
  }

  function close() {
    opening += 1;
    root.hidden = true;
    document.body.classList.remove('editor-open');
    loupe.hidden = true;
    drag = null;
    page = null;
    detected = null;
    if (base) {
      base.width = 0;
      base.height = 0;
    }
    base = null;
    plain = null;
  }

  function isOpen() {
    return !root.hidden;
  }

  /** キャンセル・Esc・スマホの「戻る」：変えた内容があれば、捨ててよいか確かめてから閉じる */
  async function requestClose() {
    if (!isOpen()) return;
    if (hasChanges() && !(await confirmDiscard())) return;
    close();
  }

  /** 回転前の向きの四隅（0〜1）を、画面の向きにして表示する */
  function setCorners(original) {
    corners = original.map((c) => toDisplayPoint(c, page.rotation));
    drawOverlay();
  }

  /** 写真を縮小し、ページの回転をかけた向きで描いておく。書類の四隅もここで探す */
  async function prepareBase(blob, rotation) {
    const decoded = await decodeImage(blob);
    try {
      const found = detectCorners(decoded.source, decoded.width, decoded.height);
      const size = fitLongSide(decoded.width, decoded.height, DISPLAY_LONG_SIDE);
      const sideways = rotation === 90 || rotation === 270;
      const c = document.createElement('canvas');
      c.width = sideways ? size.height : size.width;
      c.height = sideways ? size.width : size.height;
      const ctx = c.getContext('2d');
      ctx.translate(c.width / 2, c.height / 2);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.drawImage(decoded.source, -size.width / 2, -size.height / 2, size.width, size.height);
      return { canvas: c, detected: found };
    } finally {
      decoded.close();
    }
  }

  /** 画面の大きさに合わせて、画像と四角形の位置を決め直す */
  function layout() {
    if (!base || !isOpen()) return;
    const rect = stage.getBoundingClientRect();
    const availW = Math.max(1, rect.width - STAGE_PADDING * 2);
    const availH = Math.max(1, rect.height - STAGE_PADDING * 2);
    const scale = Math.min(availW / base.width, availH / base.height);
    const width = Math.round(base.width * scale);
    const height = Math.round(base.height * scale);
    box = { left: Math.round((rect.width - width) / 2), top: Math.round((rect.height - height) / 2), width, height };

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    Object.assign(canvas.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${width}px`, height: `${height}px` });
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(base, 0, 0, canvas.width, canvas.height);

    overlay.setAttribute('viewBox', `0 0 ${rect.width} ${rect.height}`);
    overlay.setAttribute('width', rect.width);
    overlay.setAttribute('height', rect.height);
    drawOverlay();
  }

  const toStage = (p) => ({ x: box.left + p.x * box.width, y: box.top + p.y * box.height });

  function drawOverlay() {
    if (!box) return;
    const pts = corners.map(toStage);
    const quad = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ') + ' Z';
    const rect = stage.getBoundingClientRect();
    const outer = `M0,0 h${rect.width} v${rect.height} h${-rect.width} Z`;
    let html = `<path class="shade" d="${outer} ${quad}" fill-rule="evenodd"/>`;
    html += `<path class="quad" d="${quad}"/>`;
    pts.forEach((p, i) => {
      const q = pts[(i + 1) % 4];
      const m = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
      html += `<g class="handle mid" data-handle="m${i}" role="button" aria-label="辺${i + 1}を動かす">`;
      html += `<circle class="hit" cx="${m.x}" cy="${m.y}" r="22"/><circle class="dot" cx="${m.x}" cy="${m.y}" r="7"/></g>`;
    });
    pts.forEach((p, i) => {
      html += `<g class="handle corner" data-handle="c${i}" role="button" aria-label="角${i + 1}を動かす">`;
      html += `<circle class="hit" cx="${p.x}" cy="${p.y}" r="26"/><circle class="dot" cx="${p.x}" cy="${p.y}" r="12"/></g>`;
    });
    overlay.innerHTML = html;
  }

  /** 画面上の位置を、画像に対する割合（0〜1）にする */
  function toNormalized(clientX, clientY) {
    const rect = stage.getBoundingClientRect();
    return { x: (clientX - rect.left - box.left) / box.width, y: (clientY - rect.top - box.top) / box.height };
  }

  const clampMargin = (v) => Math.min(1 + PERSPECTIVE_MARGIN, Math.max(-PERSPECTIVE_MARGIN, v));

  /** 丸を動かせる範囲（写真の外は PERSPECTIVE_MARGIN まで。ただし画面の外には出さない） */
  function bounds() {
    const rect = stage.getBoundingClientRect();
    return {
      minX: Math.max(-PERSPECTIVE_MARGIN, -box.left / box.width),
      maxX: Math.min(1 + PERSPECTIVE_MARGIN, (rect.width - box.left) / box.width),
      minY: Math.max(-PERSPECTIVE_MARGIN, -box.top / box.height),
      maxY: Math.min(1 + PERSPECTIVE_MARGIN, (rect.height - box.top) / box.height),
    };
  }

  overlay.addEventListener('pointerdown', (event) => {
    const handle = event.target.closest('[data-handle]');
    if (!handle || !box) return;
    event.preventDefault();
    const id = handle.dataset.handle;
    drag = {
      kind: id[0],
      index: Number(id.slice(1)),
      pointerId: event.pointerId,
      start: toNormalized(event.clientX, event.clientY),
      startCorners: corners.map((c) => ({ ...c })),
    };
    overlay.setPointerCapture(event.pointerId);
    showLoupe();
  });

  overlay.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    const p = toNormalized(event.clientX, event.clientY);
    const dx = p.x - drag.start.x;
    const dy = p.y - drag.start.y;
    const next = drag.startCorners.map((c) => ({ ...c }));
    const b = bounds();
    const move = (i) => {
      next[i] = {
        x: Math.min(b.maxX, Math.max(b.minX, drag.startCorners[i].x + dx)),
        y: Math.min(b.maxY, Math.max(b.minY, drag.startCorners[i].y + dy)),
      };
    };
    if (drag.kind === 'c') move(drag.index);
    else {
      // 辺の中点を動かすと、その辺の両端の角が一緒に動く
      move(drag.index);
      move((drag.index + 1) % 4);
    }
    // ねじれた形になる動きは受け付けない
    if (!isConvexQuad(next)) return;
    corners = next;
    drawOverlay();
    showLoupe();
  });

  const endDrag = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag = null;
    loupe.hidden = true;
  };
  overlay.addEventListener('pointerup', endDrag);
  overlay.addEventListener('pointercancel', endDrag);

  /** つまんでいる丸のまわりを拡大して表示する */
  function showLoupe() {
    if (!drag || !base) return;
    const point =
      drag.kind === 'c'
        ? corners[drag.index]
        : {
            x: (corners[drag.index].x + corners[(drag.index + 1) % 4].x) / 2,
            y: (corners[drag.index].y + corners[(drag.index + 1) % 4].y) / 2,
          };
    // 指の反対側に出す（左上をつまんでいるときは右上に）
    loupe.classList.toggle('right', point.x < 0.5 && point.y < 0.45);
    loupe.hidden = false;

    const size = loupe.width;
    const ctx = loupe.getContext('2d');
    ctx.fillStyle = '#20242c';
    ctx.fillRect(0, 0, size, size);
    const cssSize = loupe.getBoundingClientRect().width || size / 2;
    const region = (cssSize / LOUPE_ZOOM) * (base.width / box.width);
    const bx = point.x * base.width;
    const by = point.y * base.height;
    // 写真の外にかかる部分は切り取って描く（Safari で引き伸ばされないように）
    drawImageClipped(
      ctx,
      base,
      { sx: bx - region / 2, sy: by - region / 2, sw: region, sh: region, dx: 0, dy: 0, dw: size, dh: size },
      base.width,
      base.height,
    );
    // 四角形の線
    const toLoupe = (c) => ({
      x: ((c.x * base.width - (bx - region / 2)) / region) * size,
      y: ((c.y * base.height - (by - region / 2)) / region) * size,
    });
    ctx.strokeStyle = 'rgba(47, 109, 246, .95)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    corners.map(toLoupe).forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.closePath();
    ctx.stroke();
    // 中心の十字
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(size / 2 - 14, size / 2);
    ctx.lineTo(size / 2 + 14, size / 2);
    ctx.moveTo(size / 2, size / 2 - 14);
    ctx.lineTo(size / 2, size / 2 + 14);
    ctx.stroke();
  }

  function apply() {
    if (!page) return;
    const value = {
      corners: corners
        .map((c) => fromDisplayPoint(c, page.rotation))
        .map((c) => ({ x: clampMargin(c.x), y: clampMargin(c.y) })),
      aspect: a4Toggle.checked ? 'a4' : 'free',
    };
    const id = page.id;
    const filter = currentFilter();
    const brightness = currentBrightness();
    close();
    onApply(id, value, filter, brightness);
  }

  function remove() {
    if (!page) return;
    const id = page.id;
    const filter = currentFilter();
    const brightness = currentBrightness();
    close();
    onApply(id, null, filter, brightness);
  }

  root.addEventListener('click', (event) => {
    const action = event.target.closest('[data-editor]')?.dataset.editor;
    if (action === 'apply') apply();
    else if (action === 'cancel') requestClose();
    else if (action === 'remove') remove();
    else if (action === 'reset') setCorners(defaultCorners());
    else if (action === 'brightness-reset') {
      brightnessInput.value = '0';
      syncTone();
      renderTone();
    }
    else if (action === 'detect') {
      if (!page || !base) return;
      if (detected) {
        setCorners(detected);
        hint.textContent = HINT;
      } else {
        hint.textContent = '書類の四隅を見つけられませんでした。丸を動かして合わせてください';
      }
    }
  });
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault(); // 開いた確認のダイアログが、同じ Esc で閉じないように
      requestClose();
    }
  });
  for (const input of [documentToggle, autoToggle]) {
    input.addEventListener('change', () => {
      syncTone();
      renderTone();
    });
  }
  brightnessInput.addEventListener('input', () => {
    syncTone();
    renderTone();
  });
  window.addEventListener('resize', layout);
  // 説明の文字が変わって、表示する場所の大きさが変わったときも、位置を合わせ直す
  new ResizeObserver(() => layout()).observe(stage);

  return { open, close, requestClose, isOpen };
}
