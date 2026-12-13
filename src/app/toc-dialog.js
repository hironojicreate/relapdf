// 目次・しおりの画面（UI層）
//
// - 見出し：ページを選んで見出しを付ける。PDFのしおり（ビューアーの横に出る目次）になる
// - 読み込んだPDFのしおり・リンクを残すかどうか
// - 目次ページ：作るかどうか、デザイン・色・並べ方（多いときは2列）・入れる見出しの段・場所
// 目次ページを作るときは、設定を変えるたびに目次ページだけを実際のPDFから画像にして見本を出す。

import { HEADING_MAX_LENGTH, TOC_COLORS, TOC_STYLES, normalizeHeadings, normalizeToc } from '../core/outline.js';

const PREVIEW_DELAY = 400; // 入力が止まってから見本を作り直すまでの時間（ミリ秒）
const LEVEL_NAMES = { 1: '大見出し', 2: '中見出し', 3: '小見出し' };
const COLOR_NAMES = { navy: '紺', blue: '青', green: '緑', wine: 'えんじ', orange: 'オレンジ', charcoal: '墨（黒）' };

/**
 * @param {object} deps
 * @param {() => object} deps.getDoc 今のページリスト
 * @param {() => string[]} deps.getSelectedIds 選んでいるページ（見出しを足すときに使う）
 * @param {(headings: Record<string, Array>, toc: object) => void} deps.onApply 「決定」を押したとき
 * @param {(headings: Record<string, Array>, toc: object) => Promise<{url: string, caption: string}>} deps.renderPreview 目次ページの見本
 */
export function createTocDialog({ getDoc, getSelectedIds, onApply, renderPreview }) {
  const $ = (selector) => document.querySelector(selector);
  const dialog = $('#toc-dialog');
  const form = $('#toc-form');
  const rowsBox = $('#toc-rows');
  const empty = $('#toc-empty');
  const keep = $('#toc-keep');
  const keepNote = $('#toc-original-count');
  const pageSection = $('#toc-page-section');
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

  /** 見出しの1行（ページ・文字・段・削除） */
  function makeRow(pageId, heading = { title: '', level: 1 }) {
    const doc = getDoc();
    const row = document.createElement('div');
    row.className = 'toc-row';
    const page = document.createElement('select');
    page.className = 'toc-page';
    page.setAttribute('aria-label', 'ページ');
    page.innerHTML = doc.pages.map((p, i) => `<option value="${p.id}">${i + 1}ページ</option>`).join('');
    page.value = pageId;
    const title = document.createElement('input');
    title.type = 'text';
    title.className = 'toc-title';
    title.maxLength = HEADING_MAX_LENGTH;
    title.placeholder = '例：第1章 はじめに';
    title.autocomplete = 'off';
    title.setAttribute('aria-label', '見出し');
    title.value = heading.title;
    const level = document.createElement('select');
    level.className = 'toc-level';
    level.setAttribute('aria-label', '見出しの段');
    level.innerHTML = Object.entries(LEVEL_NAMES)
      .map(([value, label]) => `<option value="${value}">${label}</option>`)
      .join('');
    level.value = String(heading.level);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn subtle danger-text toc-remove';
    remove.dataset.action = 'toc-remove';
    remove.textContent = '削除';
    remove.setAttribute('aria-label', 'この見出しを削除');
    row.append(page, title, level, remove);
    return row;
  }

  /** 画面の入力から、ページごとの見出しを作る（すべてのページについて。見出しのないページは空の配列） */
  function readHeadings() {
    const doc = getDoc();
    const order = new Map(doc.pages.map((p, i) => [p.id, i]));
    const byPage = Object.fromEntries(doc.pages.map((p) => [p.id, []]));
    for (const row of rowsBox.querySelectorAll('.toc-row')) {
      const pageId = row.querySelector('.toc-page').value;
      if (!order.has(pageId)) continue;
      byPage[pageId].push({ title: row.querySelector('.toc-title').value, level: Number(row.querySelector('.toc-level').value) });
    }
    for (const id of Object.keys(byPage)) byPage[id] = normalizeHeadings(byPage[id]);
    return byPage;
  }

  function readToc() {
    const page = {};
    for (const field of fields) {
      const key = field.dataset.toc;
      page[key] = field.type === 'checkbox' ? field.checked : key === 'depth' ? Number(field.value) : field.value;
    }
    return normalizeToc({ keepOriginal: keep.checked, page });
  }

  function writeToc(toc) {
    keep.checked = toc.keepOriginal;
    for (const field of fields) {
      const value = toc.page[field.dataset.toc];
      if (field.type === 'checkbox') field.checked = Boolean(value);
      else field.value = String(value);
    }
  }

  /** 見出しの有無・目次ページを作るかどうかで、画面の表示を合わせる */
  function sync() {
    const count = rowsBox.querySelectorAll('.toc-row').length;
    empty.hidden = count > 0;
    const enabled = pageSection.querySelector('[data-toc="enabled"]').checked;
    pageSection.classList.toggle('on', enabled);
    colorField.hidden = $('#toc-style').value === 'simple';
  }

  /**
   * @param {object} [options]
   * @param {boolean} [options.createPage] 「目次ページを作る」にチェックを入れて開く（しおり作成から、目次ページがまだないとき）
   * @param {boolean} [options.focusLayout] 目次ページのレイアウトの欄を見せる（目次ページのカードから）
   */
  function open({ createPage = false, focusLayout = false } = {}) {
    const doc = getDoc();
    if (doc.pages.length === 0) return;
    rowsBox.replaceChildren();
    for (const page of doc.pages) for (const h of page.headings ?? []) rowsBox.append(makeRow(page.id, h));
    const toc = normalizeToc(doc.toc);
    if (createPage) toc.page.enabled = true;
    writeToc(toc);
    // 読み込んだPDFのしおり・リンクの数
    const pdfs = Object.values(doc.sources).filter((s) => s.kind === 'pdf');
    const outlines = pdfs.reduce((n, s) => n + (s.outlineCount ?? 0), 0);
    const links = pdfs.reduce((n, s) => n + (s.linkCount ?? 0), 0);
    keep.closest('label').hidden = pdfs.length === 0;
    keepNote.textContent = outlines || links ? `（しおり${outlines}件・リンク${links}件）` : '';
    errorBox.textContent = '';
    image.removeAttribute('src');
    sync();
    dialog.showModal();
    if (createPage || focusLayout) {
      pageSection.scrollIntoView({ block: 'start' });
      $('#toc-style').focus({ preventScroll: true });
    }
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

  /** 見出しを1行足す。選んでいるページのうち、まだ見出しのないページ（なければ、最後の見出しの次のページ） */
  function addRow() {
    const doc = getDoc();
    const used = new Set([...rowsBox.querySelectorAll('.toc-page')].map((s) => s.value));
    let pageId = getSelectedIds().find((id) => !used.has(id));
    if (!pageId) {
      const last = Math.max(-1, ...[...used].map((id) => doc.pages.findIndex((p) => p.id === id)));
      pageId = doc.pages[Math.min(last + 1, doc.pages.length - 1)].id;
    }
    const row = makeRow(pageId);
    // ページの順番に並ぶところへ入れる
    const index = doc.pages.findIndex((p) => p.id === pageId);
    const after = [...rowsBox.querySelectorAll('.toc-row')].find(
      (r) => doc.pages.findIndex((p) => p.id === r.querySelector('.toc-page').value) > index,
    );
    rowsBox.insertBefore(row, after ?? null);
    sync();
    row.querySelector('.toc-title').focus();
  }

  function schedulePreview(delay = PREVIEW_DELAY) {
    clearTimeout(timer);
    timer = setTimeout(updatePreview, delay);
  }

  async function updatePreview() {
    let toc;
    let headings;
    try {
      toc = readToc();
      headings = readHeadings();
      errorBox.textContent = '';
    } catch (error) {
      errorBox.textContent = error.message;
      return;
    }
    const current = ++token;
    if (!toc.page.enabled) {
      spinner.hidden = true;
      image.removeAttribute('src');
      caption.textContent = '目次ページを作ると、ここに見本が出ます';
      return;
    }
    spinner.hidden = false;
    try {
      const { url, caption: text } = await renderPreview(headings, toc);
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
    let headings;
    try {
      toc = readToc();
      headings = readHeadings();
    } catch (error) {
      errorBox.textContent = error.message;
      return;
    }
    close();
    onApply(headings, toc);
  });
  form.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    const action = button?.dataset.action;
    if (action === 'toc-cancel') close();
    else if (action === 'toc-add') {
      addRow();
      schedulePreview();
    } else if (action === 'toc-remove') {
      button.closest('.toc-row').remove();
      changed();
    } else if (action === 'toc-clear') {
      close();
      const doc = getDoc();
      onApply(Object.fromEntries(doc.pages.map((p) => [p.id, []])), null);
    }
  });
  dialog.addEventListener('close', () => {
    clearTimeout(timer);
    token += 1;
  });

  return { open, close, isOpen: () => dialog.open };
}
