// 1ページの見出し（しおり）を付ける画面（UI層）
//
// ページの［…］の「しおり作成」から開く。ページの題名らしい文字を候補として入れておく。

import { HEADING_MAX_LENGTH } from '../core/outline.js';

/**
 * @param {object} deps
 * @param {(pageId: string, heading: {title: string, level: number} | null) => void} deps.onApply 決定（null は外す）
 */
export function createHeadingDialog({ onApply }) {
  const $ = (selector) => document.querySelector(selector);
  const dialog = $('#heading-dialog');
  const form = $('#heading-form');
  const title = $('#heading-title');
  const level = $('#heading-level');
  const caption = $('#heading-page');
  const clear = form.querySelector('[data-action="heading-clear"]');
  title.maxLength = HEADING_MAX_LENGTH;
  let pageId = null;
  let token = 0;

  /**
   * @param {object} page
   * @param {number} index 何ページ目か（0始まり）
   * @param {() => Promise<string>} guess 見出しの候補（ページの題名らしい文字）
   */
  function open(page, index, guess) {
    pageId = page.id;
    const current = page.headings?.[0];
    caption.textContent = `${index + 1}ページ目に見出しを付けます。PDFのしおりになり、目次ページにも入ります。`;
    title.value = current?.title ?? '';
    title.placeholder = '例：第1章 はじめに';
    level.value = String(current?.level ?? 1);
    clear.hidden = !current;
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

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = title.value.trim();
    if (!text) {
      title.focus();
      return;
    }
    dialog.close();
    onApply(pageId, { title: text, level: Number(level.value) });
  });
  form.addEventListener('click', (event) => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'heading-cancel') dialog.close();
    else if (action === 'heading-clear') {
      dialog.close();
      onApply(pageId, null);
    }
  });
  dialog.addEventListener('close', () => (token += 1));

  return { open, isOpen: () => dialog.open };
}
