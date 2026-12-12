// 確かめるダイアログ（UI層）
//
// 「変更を捨てますか？」のように、取り返しのつかない操作の前に確かめる。
// 押し間違えても安全なよう、最初は「戻る」側のボタンに操作の位置を置く。Esc やスマホの「戻る」は「戻る」側と同じ。

/**
 * @returns {{
 *   ask: (options: { title: string, message?: string, ok: string, cancel: string, danger?: boolean }) => Promise<boolean>,
 *   cancel: () => void,
 *   isOpen: () => boolean,
 * }}
 */
export function createConfirmDialog() {
  const $ = (selector) => document.querySelector(selector);
  const dialog = $('#confirm-dialog');
  const okButton = $('#confirm-ok');
  const cancelButton = $('#confirm-cancel');
  let resolver = null;

  function ask({ title, message = '', ok, cancel, danger = false }) {
    finish(false); // 前のものが残っていたら、やめたことにする
    $('#confirm-title').textContent = title;
    $('#confirm-message').textContent = message;
    $('#confirm-message').hidden = !message;
    okButton.textContent = ok;
    cancelButton.textContent = cancel;
    okButton.classList.toggle('danger', danger);
    dialog.showModal();
    cancelButton.focus();
    return new Promise((resolve) => (resolver = resolve));
  }

  function finish(value) {
    const resolve = resolver;
    resolver = null;
    if (dialog.open) dialog.close();
    resolve?.(value);
  }

  dialog.addEventListener('click', (event) => {
    const action = event.target.closest('[data-confirm]')?.dataset.confirm;
    if (action) finish(action === 'ok');
  });
  // Esc で閉じたときなど
  dialog.addEventListener('close', () => finish(false));

  return { ask, cancel: () => finish(false), isOpen: () => dialog.open };
}
