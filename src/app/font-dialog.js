// フォントを読み込む画面（UI層）
//
// 利用者が選んだフォントのファイル（.ttf・.otf・.ttc）を調べ、PDFに埋め込めるものを端末に覚える。
// まとめたファイル（.ttc）は、中のフォントを1つ選んでもらい、そのフォントだけを取り出して覚える。
// 読み込んだフォントの一覧と、消すボタンも出す。

import { InvalidFontError, extractFont, inspectFontFile } from '../core/font-file.js';
import { hasJapanese } from '../web/fonts.js';
import { addUserFont, listUserFonts, removeUserFont } from '../web/user-fonts.js';

const MAX_FILE_SIZE = 64 * 1024 * 1024;

const formatBytes = (bytes) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))}KB` : `${(bytes / 1024 / 1024).toFixed(1)}MB`);

/**
 * @param {object} deps
 * @param {(key: string) => void} [deps.onRemoved] フォントを消したとき
 */
export function createFontDialog({ onRemoved = () => {} } = {}) {
  const $ = (selector) => document.querySelector(selector);
  const dialog = $('#font-dialog');
  const form = $('#font-form');
  const fileInput = $('#font-file');
  const choices = $('#font-choices');
  const note = $('#font-note');
  const errorBox = $('#font-error');
  const submit = $('#font-submit');
  const saved = $('#font-saved');
  const savedList = $('#font-list');

  let picked = null; // { bytes, fonts: [...] }
  let resolve = null;

  function reset() {
    picked = null;
    fileInput.value = '';
    choices.hidden = true;
    choices.replaceChildren();
    note.hidden = true;
    errorBox.textContent = '';
    submit.disabled = true;
  }

  async function renderSaved() {
    const fonts = await listUserFonts();
    saved.hidden = fonts.length === 0;
    savedList.replaceChildren(
      ...fonts.map((font) => {
        const li = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = `${font.name}（${formatBytes(font.size)}）`;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'btn subtle danger-text';
        remove.textContent = '削除';
        remove.dataset.fontRemove = font.id;
        li.append(name, remove);
        return li;
      }),
    );
  }

  /**
   * 画面を開く。読み込んだら、そのフォントのキー（user:ID）を返す。閉じたら null
   * @returns {Promise<string | null>}
   */
  function open() {
    reset();
    renderSaved();
    dialog.showModal();
    return new Promise((r) => (resolve = r));
  }

  function finish(value) {
    dialog.close();
    const r = resolve;
    resolve = null;
    r?.(value);
  }

  /** 選んでいるフォント（まとめたファイルなら、選んだもの） */
  const selected = () => picked?.fonts[Number(choices.querySelector('input:checked')?.value ?? 0)] ?? null;

  /** 選んだフォントについての注意を出す */
  function describe() {
    const font = selected();
    errorBox.textContent = '';
    note.hidden = true;
    submit.disabled = !font;
    if (!font) return;
    if (!font.embeddable) {
      errorBox.textContent = `「${font.name}」は、PDFへの埋め込みが禁じられているため使えません`;
      submit.disabled = true;
      return;
    }
    const notes = [];
    if (!font.subset) notes.push(`このフォントは、使う文字だけを取り出せないため、全部をPDFに入れます（PDFが約${formatBytes(font.bytesSize)}大きくなります）。`);
    if (!font.japanese) notes.push('このフォントには日本語（ひらがな）がありません。日本語の文字は □ になります。');
    if (notes.length) {
      note.textContent = notes.join('');
      note.hidden = false;
    }
  }

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    reset();
    try {
      if (file.size > MAX_FILE_SIZE) throw new InvalidFontError(`ファイルが大きすぎます（${formatBytes(MAX_FILE_SIZE)}まで）`);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const fonts = inspectFontFile(bytes);
      // まとめたファイルは、フォントごとに取り出して、大きさと日本語の有無を調べる
      for (const font of fonts) {
        font.bytes = extractFont(bytes, font.index);
        font.bytesSize = font.bytes.byteLength;
        font.japanese = await hasJapanese(font.bytes);
      }
      picked = { fonts };
      if (fonts.length > 1) {
        choices.replaceChildren(
          ...fonts.map((font, i) => {
            const label = document.createElement('label');
            label.className = 'choice';
            const input = document.createElement('input');
            input.type = 'radio';
            input.name = 'font-choice';
            input.value = String(i);
            input.checked = i === 0;
            const span = document.createElement('span');
            span.textContent = font.name;
            label.append(input, span);
            return label;
          }),
        );
        choices.hidden = false;
      }
      describe();
    } catch (error) {
      console.error(error);
      errorBox.textContent = error instanceof InvalidFontError ? error.message : 'フォントのファイルとして読めませんでした';
    }
  });
  choices.addEventListener('change', describe);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const font = selected();
    if (!font?.embeddable) return;
    submit.disabled = true;
    try {
      const meta = await addUserFont({ name: font.name, subset: font.subset, outline: font.outline }, font.bytes);
      finish(`user:${meta.id}`);
    } catch (error) {
      console.error(error);
      errorBox.textContent = '端末に保存できませんでした（空き容量が足りないかもしれません）';
      submit.disabled = false;
    }
  });
  form.addEventListener('click', async (event) => {
    if (event.target.closest('[data-action="font-pick"]')) fileInput.click();
    else if (event.target.closest('[data-action="font-cancel"]')) finish(null);
    const remove = event.target.closest('[data-font-remove]');
    if (remove) {
      await removeUserFont(remove.dataset.fontRemove);
      onRemoved(`user:${remove.dataset.fontRemove}`);
      renderSaved();
    }
  });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    finish(null);
  });

  return { open };
}
