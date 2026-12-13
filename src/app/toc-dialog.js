// 目次ページの画面（UI層）
//
// 目次ページの名前とレイアウト（デザイン・色・並べ方・入れる見出しの段・場所）を決める。
// 見出しは、各ページの［…］の「しおり作成」で付ける（heading-dialog.js）。ここでは見出しは変えない。
// - 目次ページがまだないとき：「目次ページを作る」。「作成」で作る
// - あるとき：「目次ページの編集」。「目次ページをなくす」でなくす（見出しはそのまま残る）
// 設定を変えるたびに、目次ページだけを実際のPDFから画像にして見本を出す。

import { TOC_COLORS, TOC_STYLES, normalizeToc } from '../core/outline.js';

const PREVIEW_DELAY = 400; // 入力が止まってから見本を作り直すまでの時間（ミリ秒）
const COLOR_NAMES = { navy: '紺', blue: '青', green: '緑', wine: 'えんじ', orange: 'オレンジ', charcoal: '墨（黒）' };

/**
 * @param {object} deps
 * @param {() => object} deps.getDoc 今のページリスト
 * @param {(toc: object) => void} deps.onApply 「作成」「決定」「目次ページをなくす」を押したとき（toc.page.enabled で作る・なくす）
 * @param {(toc: object) => Promise<{url: string|null, caption: string}>} deps.renderPreview 目次ページの見本
 */
export function createTocDialog({ getDoc, onApply, renderPreview }) {
  const $ = (selector) => document.querySelector(selector);
  const dialog = $('#toc-dialog');
  const form = $('#toc-form');
  const heading = $('#toc-heading');
  const meta = $('#toc-meta');
  const submit = $('#toc-submit');
  const removeButton = form.querySelector('[data-action="toc-remove-page"]');
  const keep = $('#toc-keep');
  const keepField = $('#toc-keep-field');
  const keepNote = $('#toc-original-count');
  const fields = [...form.querySelectorAll('[data-toc]')];
  const colorField = $('#toc-color-field');
  const image = $('#toc-preview-img');
  const spinner = $('#toc-preview-spinner');
  const caption = $('#toc-preview-caption');
  const errorBox = $('#toc-error');

  $('#toc-style').innerHTML = Object.entries(TOC_STYLES)
    .map(([value, label]) => `<option value="${value}">${label}</option>`)
    .join('');
  $('#toc-color').innerHTML = Object.keys(TOC_COLORS)
    .map((value) => `<option value="${value}">${COLOR_NAMES[value] ?? value}</option>`)
    .join('');

  let timer = 0;
  let token = 0;
  let previewUrl = null;

  /** 画面の入力から設定を作る（目次ページは作る設定にする） */
  function read() {
    // 目次ページの場所（ドラッグで決める）など、この画面にない設定は今のまま
    const page = { ...normalizeToc(getDoc().toc).page, enabled: true };
    for (const field of fields) {
      const key = field.dataset.toc;
      page[key] = key === 'depth' ? Number(field.value) : field.value;
    }
    return normalizeToc({ keepOriginal: keep.checked, page });
  }

  function write(toc) {
    keep.checked = toc.keepOriginal;
    for (const field of fields) field.value = String(toc.page[field.dataset.toc]);
  }

  function sync() {
    colorField.hidden = $('#toc-style').value === 'simple';
  }

  function open() {
    const doc = getDoc();
    if (doc.pages.length === 0) return;
    const toc = normalizeToc(doc.toc);
    const exists = toc.page.enabled;
    heading.textContent = exists ? '目次ページの編集' : '目次ページを作る';
    submit.textContent = exists ? '決定' : '作成';
    removeButton.hidden = !exists;
    const count = doc.pages.reduce((n, p) => n + (p.headings?.length ?? 0), 0);
    meta.textContent =
      count > 0
        ? `各ページの［…］の「しおり作成」で付けた見出し（今は${count}件）から、目次ページを作ります。PDFを作成するときに入ります。`
        : '各ページの［…］の「しおり作成」で付けた見出しから、目次ページを作ります。PDFを作成するときに入ります。';
    write(toc);
    // 読み込んだPDFのしおり・リンクの数
    const pdfs = Object.values(doc.sources).filter((s) => s.kind === 'pdf');
    const outlines = pdfs.reduce((n, s) => n + (s.outlineCount ?? 0), 0);
    const links = pdfs.reduce((n, s) => n + (s.linkCount ?? 0), 0);
    keepField.hidden = pdfs.length === 0;
    keepNote.textContent = outlines || links ? `（しおり${outlines}件・リンク${links}件）` : '';
    errorBox.textContent = '';
    image.removeAttribute('src');
    sync();
    dialog.showModal();
    schedulePreview(0);
  }

  function close() {
    clearTimeout(timer);
    token += 1;
    if (dialog.open) dialog.close();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    image.removeAttribute('src');
  }

  function schedulePreview(delay = PREVIEW_DELAY) {
    clearTimeout(timer);
    timer = setTimeout(updatePreview, delay);
  }

  async function updatePreview() {
    let toc;
    try {
      toc = read();
      errorBox.textContent = '';
    } catch (error) {
      errorBox.textContent = error.message;
      return;
    }
    const current = ++token;
    spinner.hidden = false;
    try {
      const { url, caption: text } = await renderPreview(toc);
      if (current !== token) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = url;
      if (url) image.src = url;
      else image.removeAttribute('src');
      caption.textContent = text;
    } catch (error) {
      console.error(error);
      if (current === token) errorBox.textContent = `見本を作れませんでした：${error.message}`;
    } finally {
      if (current === token) spinner.hidden = true;
    }
  }

  const changed = () => {
    sync();
    schedulePreview();
  };
  form.addEventListener('input', changed);
  form.addEventListener('change', changed);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    let toc;
    try {
      toc = read();
    } catch (error) {
      errorBox.textContent = error.message;
      return;
    }
    close();
    onApply(toc);
  });
  form.addEventListener('click', (event) => {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'toc-cancel') close();
    else if (action === 'toc-remove-page') {
      const toc = read();
      close();
      onApply({ ...toc, page: { ...toc.page, enabled: false } });
    }
  });
  dialog.addEventListener('close', () => {
    clearTimeout(timer);
    token += 1;
  });

  return { open, close, isOpen: () => dialog.open };
}
