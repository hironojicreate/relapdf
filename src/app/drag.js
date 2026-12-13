// ドラッグでの並べ替え（UI層）
//
// - マウス：ページの絵をつかんで動かす
// - タッチ：ページを長押し（約0.4秒）してから動かす。かんたんモードの「つまみ」は押した瞬間から動かせる
// ドラッグ中は、落ちる場所に太い線と「○番目へ」を出す。画面の端に近づくと自動でスクロールする。
// 選んだページが複数あるとき（詳細モード）に、そのうちの1枚をつかむと、選んだページをまとめて動かす。
// 目次ページのカード（.toc-card）も、ほかのページと同じように動かせる（目次ページが2枚以上なら、まとめて動く）。

import { dropTargetAt, positionAfterMove } from '../web/reorder.js';

const MOUSE_THRESHOLD = 6; // マウスはこれだけ動かしたらドラッグとみなす（クリックと区別するため）
const LONG_PRESS = 400; // タッチでドラッグを始めるまでの長押しの時間（ミリ秒）
const TOUCH_SLOP = 10; // 長押しの間にこれ以上動いたら、ドラッグではなくスクロールとみなす
const EDGE = 80; // 画面の上下の端からこの距離に入ったら自動スクロール
const MARKER_GAP = 6; // 線をページの端からどれだけ離すか（ページの間のすき間の半分）

const ITEMS = '.page-card, .toc-card';

/** カードの名前（ページはページID、目次ページのカードは data-drag-key） */
function keyOf(card) {
  return card.dataset.dragKey ?? card.dataset.id;
}

/**
 * @param {HTMLElement} grid ページの一覧
 * @param {(key: string, insertBefore: number, keys: string[]) => void} onDrop
 *   離したとき。key はつかんだカードの名前、keys は今の並び（目次ページのカードも含む）の名前。
 *   insertBefore は「今の並び（keys）で、何番目のカードの前に入れるか」（0〜カードの数）
 */
export function enableDragReorder(grid, onDrop) {
  let state = null;
  const marker = createMarker();

  grid.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || state) return;
    const card = event.target.closest(ITEMS);
    if (!card) return;
    const handle = event.target.closest('[data-drag-handle]');
    const touch = event.pointerType !== 'mouse';
    // ボタン（つまみ以外）を押したときは、ドラッグにしない
    if (!handle && event.target.closest('button')) return;
    if (!handle && !touch && !event.target.closest('.thumb')) return;
    if (handle) event.preventDefault();
    state = {
      card,
      pointerId: event.pointerId,
      touch,
      startX: event.pageX,
      startY: event.pageY,
      x: event.clientX,
      y: event.clientY,
      started: false,
      target: null,
    };
    if (handle) begin();
    else if (touch) state.pressTimer = setTimeout(begin, LONG_PRESS);
  });

  function cards() {
    return [...grid.querySelectorAll(ITEMS)];
  }

  function begin() {
    if (!state || state.started) return;
    const list = cards();
    state.started = true;
    state.fromIndex = list.indexOf(state.card);
    // 選んだページのうちの1枚をつかんだときは、まとめて動かす。目次ページのカードは、目次ページをまとめて動かす
    state.toc = state.card.classList.contains('toc-card');
    const group = state.toc
      ? list.filter((c) => c.classList.contains('toc-card'))
      : state.card.classList.contains('selected')
        ? list.filter((c) => c.classList.contains('selected'))
        : [];
    // 選んだページは飛び飛びのこともあるので、いつも動かすとみなす。目次ページは続いているので、同じ場所なら動かさない
    state.multi = !state.toc && group.length > 1;
    state.movingIndexes = group.length > 1 ? group.map((c) => list.indexOf(c)) : [state.fromIndex];
    state.fromIndex = state.movingIndexes[0];
    state.pageFlags = list.map((c) => c.classList.contains('page-card'));
    state.keys = list.map(keyOf); // 離したときの並びは、つかんだときの並びで数える
    if (group.length > 1) state.card.dataset.dragCount = String(group.length);
    state.rects = list.map((c) => {
      const r = c.getBoundingClientRect();
      return { left: r.left + scrollX, top: r.top + scrollY, width: r.width, height: r.height };
    });
    state.card.classList.add('dragging');
    grid.classList.add('is-dragging');
    navigator.vibrate?.(10);
    try {
      state.card.setPointerCapture(state.pointerId);
    } catch {
      // 捕捉できなくても、window で動きを受け取れる
    }
    state.frame = requestAnimationFrame(autoScroll);
    follow();
  }

  function follow() {
    const pageX = state.x + scrollX;
    const pageY = state.y + scrollY;
    state.card.style.transform = `translate(${pageX - state.startX}px, ${pageY - state.startY}px)`;
    const target = dropTargetAt(state.rects, pageX, pageY);
    state.target = target;
    const to = positionAfterMove(target.insertBefore, state.movingIndexes);
    // 位置が変わらないとき（自分の前後に落とすとき）は、線を出さない
    const unchanged = !state.multi && to === state.fromIndex;
    if (unchanged || target.anchor < 0) {
      marker.hidden = true;
      return;
    }
    const r = state.rects[target.anchor];
    const x = target.side === 'before' ? r.left - MARKER_GAP : r.left + r.width + MARKER_GAP;
    Object.assign(marker.style, { left: `${x}px`, top: `${r.top - 4}px`, height: `${r.height + 8}px` });
    // 番号は、ページだけで数える（目次ページのカードは数えない）
    const pagesBefore = state.pageFlags.filter((isPage, i) => isPage && i < target.insertBefore && !state.movingIndexes.includes(i)).length;
    marker.querySelector('span').textContent = state.toc
      ? pagesBefore === 0
        ? '最初へ'
        : `${pagesBefore}ページ目の後ろへ`
      : `${pagesBefore + 1}番目へ`;
    marker.hidden = false;
  }

  function autoScroll() {
    if (!state?.started) return;
    let dy = 0;
    if (state.y < EDGE) dy = -Math.ceil((EDGE - state.y) / 6);
    else if (state.y > innerHeight - EDGE) dy = Math.ceil((state.y - (innerHeight - EDGE)) / 6);
    if (dy !== 0) {
      scrollBy(0, dy);
      follow();
    }
    state.frame = requestAnimationFrame(autoScroll);
  }

  function finish(commit) {
    if (!state) return;
    const { started, card, target, frame, pressTimer } = state;
    const movingIndexes = state.movingIndexes ?? [];
    const multi = state.multi;
    const fromIndex = state.fromIndex;
    const keys = state.keys;
    state = null;
    clearTimeout(pressTimer);
    if (!started) return;
    cancelAnimationFrame(frame);
    card.classList.remove('dragging');
    card.style.transform = '';
    delete card.dataset.dragCount;
    grid.classList.remove('is-dragging');
    marker.hidden = true;
    swallowNextClick();
    if (!commit || !target) return;
    if (!multi && positionAfterMove(target.insertBefore, movingIndexes) === fromIndex) return;
    onDrop(keyOf(card), target.insertBefore, keys);
  }

  // ドラッグを離した直後の「クリック」で、補正画面などが開いたり選択が変わったりしないようにする
  function swallowNextClick() {
    const swallow = (e) => {
      e.stopPropagation();
      e.preventDefault();
    };
    window.addEventListener('click', swallow, { capture: true, once: true });
    // クリックが起きなかった場合（タッチ操作など）に備えて、少しあとに外す
    setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 300);
  }

  window.addEventListener('pointermove', (event) => {
    if (!state || event.pointerId !== state.pointerId) return;
    state.x = event.clientX;
    state.y = event.clientY;
    if (!state.started) {
      const moved = Math.hypot(event.pageX - state.startX, event.pageY - state.startY);
      if (state.touch) {
        // 長押しの前に指が動いたら、スクロールとみなしてドラッグをやめる
        if (moved > TOUCH_SLOP) finish(false);
        return;
      }
      if (moved < MOUSE_THRESHOLD) return;
      begin();
    }
    event.preventDefault();
    follow();
  });
  window.addEventListener('pointerup', (event) => {
    if (state && event.pointerId === state.pointerId) finish(true);
  });
  window.addEventListener('pointercancel', (event) => {
    if (state && event.pointerId === state.pointerId) finish(false);
  });
  // ドラッグ中は、ページがスクロールしないようにする（タッチ）
  grid.addEventListener(
    'touchmove',
    (event) => {
      if (state?.started) event.preventDefault();
    },
    { passive: false },
  );
  // 長押しのときに、写真の保存などのメニューが出ないようにする
  grid.addEventListener('contextmenu', (event) => {
    if (state || event.target.closest('.page-card .thumb, .toc-card .thumb')) event.preventDefault();
  });
}

/** 落ちる場所の目印（太い線と「○番目へ」） */
function createMarker() {
  const marker = document.createElement('div');
  marker.className = 'drop-marker';
  marker.hidden = true;
  marker.setAttribute('aria-hidden', 'true');
  marker.innerHTML = '<span></span>';
  document.body.append(marker);
  return marker;
}
