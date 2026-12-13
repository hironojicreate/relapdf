// 1ページの見出し（しおり）を付ける画面（UI層）
//
// ページの［…］の「しおり作成」から開く。ページの題名らしい文字を候補として入れておく。
// このページに「目次に戻る」リンクを付けるか、その文字と場所も決める（前に使った文字と場所を覚えておく）。

import { BACK_LINK_MAX_LENGTH, HEADING_MAX_LENGTH, defaultBackLink, normalizeBackLink } from '../core/outline.js';

const BACK_LINK_KEY = 'relapdf:back-link'; // 前に使った「目次に戻る」の文字と場所

function lastBackLink() {
  try {
    return normalizeBackLink(JSON.parse(localStorage.getItem(BACK_LINK_KEY)) ?? defaultBackLink());
  } catch {
    return defaultBackLink();
  }
}

/**
 * @param {object} deps
 * @param {(pageId: string, heading: {title: string, level: number} | null, backLink: {text: string, position: string} | null) => void} deps.onApply
 *   決定（heading が null なら見出しを削除。backLink が null ならリンクを付けない）
 * @param {() => boolean} deps.hasTocPage 目次ページを作る設定か（説明の文を変える）
 */
export function createHeadingDialog({ onApply, hasTocPage }) {
  const $ = (selector) => document.querySelector(selector);
  const dialog = $('#heading-dialog');
  const form = $('#heading-form');
  const title = $('#heading-title');
  const level = $('#heading-level');
  const caption = $('#heading-page');
  const clear = form.querySelector('[data-action="heading-clear"]');
  const heading = $('#heading-dialog-title');
  const backSection = $('#back-link-section');
  const backEnabled = $('#back-link-enabled');
  const backText = $('#back-link-text');
  const backPosition = $('#back-link-position');
  const backNote = $('#back-link-note');
  title.maxLength = HEADING_MAX_LENGTH;
  backText.maxLength = BACK_LINK_MAX_LENGTH;
  let pageId = null;
  let token = 0;

  const sync = () => backSection.classList.toggle('on', backEnabled.checked);

  /**
   * @param {object} page
   * @param {number} index 何ページ目か（0始まり）
   * @param {() => Promise<string>} guess 見出しの候補（ページの題名らしい文字）
   */
  function open(page, index, guess) {
    pageId = page.id;
    const current = page.headings?.[0];
    // すでに見出しがあれば「しおり編集」、なければ「しおり作成」
    heading.textContent = current ? 'しおり編集（見出し）' : 'しおり作成（見出し）';
    caption.textContent = current
      ? `${index + 1}ページ目の見出しを変えます。PDFのしおりと、目次ページに入ります。`
      : `${index + 1}ページ目に見出しを付けます。PDFのしおりになり、目次ページにも入ります。`;
    title.value = current?.title ?? '';
    title.placeholder = '例：第1章 はじめに';
    level.value = String(current?.level ?? 1);
    clear.hidden = !current;
    const back = page.backLink ?? lastBackLink();
    // 新しく見出しを付けるときは、はじめから付ける。付け直しのときは、いまの状態のまま
    backEnabled.checked = current ? Boolean(page.backLink) : true;
    backText.value = back.text;
    backText.placeholder = defaultBackLink().text;
    backPosition.value = back.position;
    backNote.textContent = hasTocPage()
      ? '押すと目次ページへ移ります。'
      : '押すと目次ページへ移ります。目次ページを作ると、PDFに入ります（目次ページがないときは入りません）。';
    sync();
    dialog.showModal();
    title.focus();
    const mine = ++token;
    if (!current) {
      guess()
        .then((text) => {
          // 開いている間に、まだ何も書いていなければ候補を入れる
          if (mine === token && dialog.open && !title.value && text) {
            title.value = text;
            title.select();
          }
        })
        .catch((error) => console.warn('見出しの候補を作れませんでした', error));
    }
  }

  backEnabled.addEventListener('change', sync);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = title.value.trim();
    if (!text) {
      title.focus();
      return;
    }
    let backLink = null;
    if (backEnabled.checked) {
      backLink = normalizeBackLink({ text: backText.value, position: backPosition.value });
      try {
        localStorage.setItem(BACK_LINK_KEY, JSON.stringify(backLink));
      } catch {
        // 覚えておけなくても、付けることはできる
      }
    }
    dialog.close();
    onApply(pageId, { title: text, level: Number(level.value) }, backLink);
  });
  form.addEventListener('click', (event) => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'heading-cancel') dialog.close();
    else if (action === 'heading-clear') {
      dialog.close();
      onApply(pageId, null, null);
    }
  });
  dialog.addEventListener('close', () => (token += 1));

  return { open, isOpen: () => dialog.open };
}
