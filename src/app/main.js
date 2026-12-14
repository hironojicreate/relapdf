// RelaPDF の画面（UI層）
//
// ページリスト（Core）の状態を持ち、操作のたびに新しい状態に置き換えて画面を描き直す。
// かんたんモードは「1 撮る・選ぶ → 2 確認 → 3 保存」の3ステップで進む。
// 作業中の状態は端末内に自動保存し、ページを読み込み直しても続きから再開する。

import {
  addSource,
  appendSourcePages,
  createBlankPage,
  createDocument,
  deserializeDocument,
  extractPages,
  insertPages,
  movePages,
  movePagesBefore,
  duplicatePages,
  newId,
  PAPER_SIZES,
  pruneSources,
  removePages,
  rotatePages,
  serializeDocument,
  setAnnotations,
  setCrop,
  setBrightness,
  setFilter,
  setFormValues,
  setLayout,
  setMarks,
  setOcr,
  setPerspective,
  setProperties,
  setHeadings,
  setBackLink,
  setToc,
  arrangeWithToc,
  TOC_SLOT,
} from '../core/page-list.js';
import { describeToc, headingBadge, normalizeToc, tocInsertIndex } from '../core/outline.js';
import { describeMarks, hasMarks } from '../core/marks.js';
import { eraseRegions, hasRedactions } from '../core/annotations.js';
import { COMPRESS_LEVELS } from '../core/compress.js';
import { EncryptedPdfError, exportPdf, hasValidEncryption, inspectPdf } from '../core/pdf-export.js';
import { defaultFileName, sanitizeFileName, stripExtension } from '../core/filename.js';
import { PAPER_MODES, QUALITY_PRESETS, displayPageSize } from '../core/layout.js';
import { createSourceStore, isQuotaError } from '../web/source-store.js';
import { imageThumbnailUrl, loadImageFile, loadPictureFile, prepareImageForExport, recompressJpeg } from '../web/image.js';
import { closePdf, pdfPageLinks, pdfPageSize, pdfPageTextLines, pdfPageTitleGuess, pdfThumbnailUrl, renderPdfPage } from '../web/pdf-view.js';
import { MissingFontError, fontFamily, forgetFont, loadCMapFile, loadFont } from '../web/fonts.js';
import { listUserFonts } from '../web/user-fonts.js';
import { createFontDialog } from './font-dialog.js';
import { downloadBlob } from '../web/save.js';
import { currentMode, saveMode } from '../web/mode.js';
import { loadDocumentMode } from '../web/document-mode.js';
import { setupUpdater } from '../web/updater.js';
import { setupInstall } from '../web/install.js';
import { createCameraView } from './camera-view.js';
import { enableDragReorder } from './drag.js';
import { enableMarqueeSelect } from './marquee.js';
import { createPerspectiveEditor } from './perspective-editor.js';
import { createStepHistory } from './navigation.js';
import { createToolsDialog } from './tools-dialog.js';
import { createMarksDialog } from './marks-dialog.js';
import { createTocDialog } from './toc-dialog.js';
import { createHeadingDialog } from './heading-dialog.js';
import { createFormsDialog } from './forms-dialog.js';
import { createPropertiesDialog } from './properties-dialog.js';
import { createOcrDialog } from './ocr-dialog.js';
import { recognizeLines } from '../web/ocr.js';
import { createPasswordPrompt, createProtectDialog } from './password-dialogs.js';
import { WrongPasswordError, decryptPdf, encryptPdf } from '../web/qpdf.js';
import { createLayoutDialog } from './layout-dialog.js';
import { createCropEditor } from './crop-editor.js';
import { createConfirmDialog } from './confirm-dialog.js';
import { cropFromDisplay, describeLayout } from '../core/imposition.js';
import { createAnnotator } from './annotate-editor.js';
import { createSignatureDialog } from './signature-dialog.js';
import { createPreview } from './preview.js';
import { IMAGE_FORMATS, renderPageImage } from '../web/page-image.js';
import { APP_VERSION } from './version.js';

const THUMB_SIZE = 360;
const UNDO_DURATION = 6000; // 「元に戻す」を押せる時間
const SAVE_DELAY = 300;

const $ = (selector) => document.querySelector(selector);
const els = {
  steps: $('#steps'),
  empty: $('#empty'),
  workspace: $('#workspace'),
  grid: $('#page-grid'),
  count: $('#page-count'),
  nextBar: $('#next-bar'),
  nextButton: $('#next-bar .btn'),
  nextLabel: $('#next-label'),
  nextCount: $('#next-count'),
  emptyTitleEasy: $('#empty-title-easy'),
  emptyLeadEasy: $('#empty-lead-easy'),
  captureMore: $('#capture-more'),
  captureCount: $('#capture-count'),
  captureRestart: $('#capture-restart'),
  emptyUndo: $('#empty-undo'),
  emptyUndoLabel: $('#empty-undo-label'),
  toastText: $('#toast-text'),
  toastAction: $('#toast-action'),
  exportBar: $('#export-bar'),
  saveSummary: $('#save-summary'),
  fileName: $('#file-name'),
  paper: $('#paper'),
  quality: $('#quality'),
  compress: $('#compress'),
  fontFix: $('#font-fix'),
  fontFixField: $('#font-fix-field'),
  fontHint: $('#font-hint'),
  inputPhotos: $('#input-photos'),
  inputCamera: $('#input-camera'),
  inputFiles: $('#input-files'),
  resultDialog: $('#result-dialog'),
  resultDone: $('#result-done'),
  selectionCount: $('#selection-count'),
  selectAllButton: $('#select-all'),
  mergeHint: $('#merge-hint'),
  marksStatus: $('#marks-status'),
  tocStatus: $('#toc-status'),
  formsStatus: $('#forms-status'),
  layoutStatus: $('#layout-status'),
  protectStatus: $('#protect-status'),
  openForms: $('#open-forms'),
  doneTitle: $('#done-title'),
  doneMeta: $('#done-meta'),
  busy: $('#busy'),
  busyText: $('#busy-text'),
  toast: $('#toast'),
  dropOverlay: $('#drop-overlay'),
  version: $('#app-version'),
  updateBanner: $('#update-banner'),
  updateBannerText: $('#update-banner-text'),
  exportToggle: $('#export-toggle'),
  compressStatus: $('#compress-status'),
  exportDot: $('#export-dot'),
  installButtons: document.querySelectorAll('[data-action="install"]'),
  installDialog: $('#install-dialog'),
};

const store = await createSourceStore();

// 見本用のPDF（目次ページのサムネイル・プレビューのリンク）の状態。描き直し（render）から使うので、先に用意しておく
let outputCache = null; // { doc, promise }
let whitePng = null;
let tocCardTimer = 0;
const tocThumbs = new Map(); // `${id}:${k}` → 表示用URL
const thumbnails = new Map(); // `${sourceId}:${pageIndex}` → Promise<string>（表示用URL）
let doc = createDocument();
let mode = currentMode();
let easyStep = 'confirm'; // ページがあるときの、かんたんモードの段階（'capture' | 'confirm' | 'save'）
let lastExport = null; // { blob, fileName }（もう一度ダウンロードするため）
let selected = new Set(); // 詳細モードで選んでいるページのID
let selectionAnchor = null; // Shift+クリックで範囲を選ぶときの起点

// ---- 状態の更新と「元に戻す」 ----
//
// ページリストは操作のたびに新しい状態になるので、前の状態をそのまま取っておけば元に戻せる。
// 削除したページの写真などの中身は、元に戻せる間（履歴に残っている間）は端末に残し、
// 履歴からも消えたら端末からも消す。履歴は画面の中だけに持つ（読み込み直すと消え、残った中身も起動時に片付ける）。

const HISTORY_LIMIT = 50;
let past = []; // 元に戻せる操作 { id, label, state: { doc, ui } }（古い順）
let future = []; // やり直せる操作（元に戻した順）
let historySeq = 0;

/** 今の状態。ui を付けると、ファイル名とかんたんモードの段階も一緒に戻す（最初からやり直すとき） */
function snapshot(withUi) {
  return { doc, ui: withUi ? { fileName: els.fileName.value, step: easyStep } : null };
}

/**
 * ページリストを新しい状態に置き換える。前の状態は「元に戻す」のために取っておく。
 * @param {object} next 新しいページリスト
 * @param {string} [label] 元に戻すときに見せる、操作の名前
 * @param {{ ui?: boolean }} [options] ui: ファイル名と段階も一緒に戻せるようにする
 * @returns {number} 履歴の番号（お知らせの「元に戻す」で、その操作を指すため）。変わらなければ 0
 */
function update(next, label = '変更', { ui = false } = {}) {
  if (next === doc) return 0;
  const id = ++historySeq;
  past.push({ id, label, state: snapshot(ui) });
  if (past.length > HISTORY_LIMIT) past.shift();
  future = [];
  doc = pruneSources(next).doc;
  if (doc.pages.length === 0) easyStep = 'confirm';
  collectSources();
  render();
  saveStateSoon();
  return id;
}

/** 元に戻す。戻したら true */
function undo() {
  const entry = past.pop();
  if (!entry) return false;
  future.push({ id: entry.id, label: entry.label, state: snapshot(Boolean(entry.state.ui)) });
  restoreSnapshot(entry.state);
  toast(`元に戻しました（${entry.label}）`, 'info', { action: { label: 'やり直す', run: redo }, duration: 4000 });
  return true;
}

/** 元に戻した操作を、もう一度行う */
function redo() {
  const entry = future.pop();
  if (!entry) return false;
  past.push({ id: entry.id, label: entry.label, state: snapshot(Boolean(entry.state.ui)) });
  restoreSnapshot(entry.state);
  toast(`やり直しました（${entry.label}）`);
  return true;
}

/** お知らせの「元に戻す」：そのあとに別の操作をしていたら、まちがって別の操作を戻さないようにする */
function undoEntry(id) {
  if (past.at(-1)?.id === id) undo();
  else toast('ほかの操作をしたあとなので、上の「元に戻す」ボタンで順に戻してください');
}

function restoreSnapshot({ doc: previous, ui }) {
  doc = previous;
  if (ui) els.fileName.value = ui.fileName;
  if (doc.pages.length === 0) easyStep = 'confirm';
  collectSources();
  if (ui) setStep(ui.step);
  else render();
  saveStateNow();
}

let knownSources = new Set(); // 今のページリストと履歴のどこかで使っている元データ

/** 今のページリストにも履歴にもない元データを、端末から消す */
function collectSources() {
  const keep = new Set();
  for (const state of [doc, ...past.map((e) => e.state.doc), ...future.map((e) => e.state.doc)]) {
    for (const id of Object.keys(state.sources)) keep.add(id);
  }
  for (const id of knownSources) if (!keep.has(id)) forgetSource(id);
  knownSources = keep;
}

function forgetSource(sourceId) {
  store.delete(sourceId);
  closePdf(sourceId);
  for (const [key, promise] of thumbnails) {
    if (key.startsWith(`${sourceId}:`)) {
      promise.then((url) => URL.revokeObjectURL(url)).catch(() => {});
      thumbnails.delete(key);
    }
  }
}

// ファイルの追加やカメラの写真など、時間のかかる変更は1つずつ順番に行う（追い越しで消えないように）
let work = Promise.resolve();
function serial(task) {
  const result = work.then(task);
  work = result.catch(() => {});
  return result;
}

// ---- 自動保存 ----

let saveTimer = 0;
function saveStateSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveStateNow, SAVE_DELAY);
}

let lastSaveErrorAt = 0;
function saveStateNow() {
  clearTimeout(saveTimer);
  const state = {
    doc: serializeDocument(doc),
    fileName: els.fileName.value,
    paper: els.paper.value,
    quality: els.quality.value,
    compress: els.compress.value,
    fontFix: els.fontFix.value,
    step: easyStep,
    savedAt: Date.now(),
  };
  return store.saveState(state).catch((error) => {
    console.warn(error);
    // 何度も続けて出さない（保存は操作のたびに行うため）
    if (Date.now() - lastSaveErrorAt < 60_000) return;
    lastSaveErrorAt = Date.now();
    toast(
      isQuotaError(error)
        ? '端末の空き容量が足りないため、作業途中の保存ができませんでした。端末の写真やアプリを整理すると直ります'
        : `作業途中の保存ができませんでした（${error?.name ?? 'エラー'}）。アプリを開き直すと直ることがあります`,
      'error',
    );
  });
}

/** 前回の作業が残っていれば、続きから再開する */
async function restoreState() {
  let state;
  try {
    state = await store.loadState();
  } catch (error) {
    console.warn('前回の作業を読み込めませんでした', error);
    return;
  }
  if (!state?.doc) {
    // 作業の記録がないのに中身だけ残っていたら（保存の途中で閉じた場合など）、消しておく
    for (const key of await store.keys().catch(() => [])) await store.delete(key);
    return;
  }
  let restored;
  try {
    restored = deserializeDocument(state.doc);
  } catch (error) {
    console.warn('前回の作業を読み込めませんでした', error);
    await store.clear();
    return;
  }
  // 中身が見つからない元データのページは外す（保存の途中で閉じた場合など）
  const keys = new Set(await store.keys());
  const missing = restored.pages
    .filter((p) => p.content.type !== 'blank' && !keys.has(p.content.sourceId))
    .map((p) => p.id);
  restored = pruneSources(removePages(restored, missing)).doc;
  for (const key of keys) {
    if (!restored.sources[key]) store.delete(key);
  }

  doc = restored;
  els.fileName.value = state.fileName ?? '';
  if (PAPER_MODES.includes(state.paper)) els.paper.value = state.paper;
  if (QUALITY_PRESETS[state.quality]) els.quality.value = state.quality;
  if (['none', ...Object.keys(COMPRESS_LEVELS)].includes(state.compress)) els.compress.value = state.compress;
  if (FONT_FIX_MODES.includes(state.fontFix)) els.fontFix.value = state.fontFix;
  easyStep = ['capture', 'confirm', 'save'].includes(state.step) ? state.step : 'confirm';
}

let persistRequested = false;
function requestPersistentStorage() {
  // ブラウザが容量不足のときに、保存したデータを勝手に消さないようお願いする
  if (persistRequested) return;
  persistRequested = true;
  navigator.storage?.persist?.().catch(() => {});
}

// ---- ファイルの読み込み ----

const isPdf = (file) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
const isImage = (file) => file.type.startsWith('image/') || /\.(jpe?g|png|gif|webp|heic|heif|bmp)$/i.test(file.name);

function addFiles(fileList) {
  const files = [...fileList];
  if (files.length === 0) return Promise.resolve();
  return serial(async () => {
    const before = doc;
    const unlockedBefore = unlockedCount;
    let next = doc;
    const errors = [];
    try {
      for (const [i, file] of files.entries()) {
        showBusy(files.length > 1 ? `読み込み中… ${i + 1} / ${files.length}` : '読み込み中…');
        try {
          next = await addFile(next, file);
        } catch (error) {
          console.error(error);
          errors.push(`${file.name}：${error.message}`);
        }
      }
    } finally {
      hideBusy();
      update(next, '追加');
      setStep('confirm');
    }
    if (errors.length > 0) toast(errors.join('\n'), 'error');
    else if (unlockedCount > unlockedBefore) toast('パスワードを外して読み込みました');
    else notifyAutoCorrected(autoCorrectedIds(before, next));
  });
}

async function addFile(current, file) {
  if (isPdf(file)) {
    let bytes = new Uint8Array(await file.arrayBuffer());
    let info;
    let unlocked = false;
    try {
      info = await inspectPdf(bytes);
    } catch (error) {
      if (!(error instanceof EncryptedPdfError)) throw error;
      // パスワード付きのPDF：パスワードを外してから読み込む（外したものを端末に保存する）
      bytes = await unlockPdf(bytes, file.name);
      info = await inspectPdf(bytes);
      unlocked = true;
    }
    const blob = unlocked ? new Blob([bytes], { type: 'application/pdf' }) : file;
    const { pageCount, formFieldCount, outlineCount, linkCount, missingFontPages } = info;
    const source = {
      kind: 'pdf',
      name: file.name,
      mimeType: 'application/pdf',
      byteLength: blob.size,
      pageCount,
      formFieldCount,
      outlineCount,
      linkCount,
      missingFontPages,
    };
    return addSourceWithBlob(current, source, blob);
  }
  if (isImage(file)) {
    const image = await loadImageFile(file);
    // かんたんモードで書類の写真を取り込んだときは、書類モードも付ける（設定がオンのとき）
    // 書類でない写真（または書類モードを使わない設定のとき）は、明るさを自動で整える
    if (image.corners && mode === 'easy' && loadDocumentMode()) image.filter = 'document';
    else if (mode === 'easy') image.filter = 'auto';
    return addImage(current, image, file.name);
  }
  throw new Error('対応していないファイルです（PDFか画像を選んでください）');
}

/**
 * 写真をページに加える。書類の四隅が見つかっていれば、4点補正を自動でかける。
 * image.filter があれば、その色補正（書類モード・明るさの自動補正）も付ける。
 */
async function addImage(current, image, name) {
  const source = {
    kind: 'image',
    name,
    mimeType: image.blob.type,
    byteLength: image.blob.size,
    width: image.width,
    height: image.height,
  };
  let next = await addSourceWithBlob(current, source, image.blob);
  const pageId = next.pages[next.pages.length - 1].id;
  if (image.corners) next = setPerspective(next, pageId, { corners: image.corners, aspect: 'free' });
  if (image.filter && image.filter !== 'none') next = setFilter(next, [pageId], image.filter);
  return next;
}

/** 新しく加わったページのうち、自動で補正したもののID */
function autoCorrectedIds(before, after) {
  const old = new Set(before.pages.map((p) => p.id));
  return after.pages.filter((p) => !old.has(p.id) && p.perspective).map((p) => p.id);
}

/** 自動で補正したことを知らせ、「補正を外す」で元の写真に戻せるようにする */
function notifyAutoCorrected(ids) {
  if (ids.length === 0) return;
  toast(ids.length > 1 ? `${ids.length}枚を自動で補正しました` : '自動で補正しました', 'info', {
    duration: 6000,
    action: {
      label: '補正を外す',
      run: () => {
        let next = doc;
        for (const id of ids) {
          if (next.pages.some((p) => p.id === id)) next = setPerspective(next, id, null);
        }
        update(next, '補正を外す');
      },
    },
  });
}

async function addSourceWithBlob(current, source, blob) {
  const withSource = addSource(current, source);
  const sourceId = Object.keys(withSource.sources).find((id) => !current.sources[id]);
  // 中身を先に保存してから、ページリストに入れる（途中で閉じても壊れないように）
  await store.put(sourceId, blob).catch(() => {});
  requestPersistentStorage();
  return appendSourcePages(withSource, sourceId);
}

// ---- カメラ ----

let cameraAutoIds = []; // カメラで撮って、自動で補正したページ（カメラを閉じたときに知らせる）

const camera = createCameraView({
  // 撮った写真をページに加え、そのページのIDを返す（「最後の1枚を取り消す」で使う）
  onCapture: (frame, number) =>
    serial(async () => {
      const name = `撮影_${new Date().toISOString().slice(0, 10).replaceAll('-', '')}_${String(number).padStart(2, '0')}.jpg`;
      const next = await addImage(doc, frame, name);
      easyStep = 'confirm';
      update(next, '撮影');
      const pageId = next.pages[next.pages.length - 1].id;
      if (frame.corners) cameraAutoIds.push(pageId);
      return pageId;
    }),
  onUndo: (pageId) =>
    serial(async () => {
      if (doc.pages.some((p) => p.id === pageId)) update(removePages(doc, [pageId]), '撮影の取り消し');
      cameraAutoIds = cameraAutoIds.filter((id) => id !== pageId);
    }),
  onDone: () => {
    setStep(doc.pages.length > 0 ? 'confirm' : 'capture');
    saveStateNow();
    notifyAutoCorrected(cameraAutoIds.filter((id) => doc.pages.some((p) => p.id === id)));
    cameraAutoIds = [];
  },
  onUseOsCamera: () => els.inputCamera.click(),
  onBusy: (text) => (text ? showBusy(text) : hideBusy()),
});

// ---- 変えた内容を捨てるときの確認 ----

const confirmDialog = createConfirmDialog();

/** 補正・注釈・トリミングの画面を、変えた内容を捨てて閉じてよいか確かめる */
function confirmDiscard(what) {
  return confirmDialog.ask({
    title: `${what}の変更を捨てますか？`,
    message: '「完了」を押していない変更は消えます。',
    ok: '捨てて閉じる',
    cancel: '編集に戻る',
    danger: true,
  });
}

// ---- 4点補正 ----

const editor = createPerspectiveEditor({
  confirmDiscard: () => confirmDiscard('補正'),
  getBlob: (page) => store.get(page.content.sourceId),
  onApply: (pageId, perspective, filter, brightness = 0) => {
    if (!doc.pages.some((p) => p.id === pageId)) return;
    const next = setBrightness(setFilter(setPerspective(doc, pageId, perspective), [pageId], filter), [pageId], brightness);
    update(next, '4点補正');
    toast(perspective ? '補正しました' : '補正を外しました');
  },
});

function openEditor(pageId) {
  const page = doc.pages.find((p) => p.id === pageId);
  if (page?.content.type === 'image') editor.open(page);
}

/**
 * 選んだ写真のページの書類モードを切り替える。
 * すべて書類モードならすべて外し、そうでなければすべて書類モードにする。
 */
function toggleDocumentMode(ids) {
  const targets = doc.pages.filter((p) => ids.includes(p.id) && p.content.type === 'image');
  if (targets.length === 0) {
    toast('書類モードは、写真のページだけに使えます');
    return;
  }
  const on = !targets.every((p) => p.filter === 'document');
  update(setFilter(doc, targets.map((p) => p.id), on ? 'document' : 'none'), '書類モード');
  toast(on ? `${targets.length}ページを書類モードにしました` : `${targets.length}ページの書類モードを外しました`);
}

// ---- 書き出し ----

/** 書き出すファイル名の元（拡張子なし） */
function baseFileName() {
  return stripExtension(sanitizeFileName(els.fileName.value || els.fileName.placeholder));
}

/**
 * ページリスト（またはその一部）をPDFにする。写真のページは用紙・画質の設定に合わせる。
 * @param {(text: string) => void} [progress] 進み具合の表示
 */
async function buildPdf(original, title, progress = showBusy) {
  progress('PDFを作成中…');
  // 文字の形が入っていない日本語の文字（missing-fonts.js）：形を入れるか、ページを絵にするか
  const fontFix = els.fontFix.value;
  const fontPages = fontFix === 'image' ? await missingFontPageKeys(original) : new Set();
  // 墨消しのあるページ（と、絵にする設定のときの、文字の形が入っていないページ）は、画像にしたページに置き換える
  // （墨消しは、黒く塗った下の文字のデータも消すため）
  const { doc: target, images } = await rasterizeRedactions(original, progress, (page) =>
    page.content.type === 'pdf' && fontPages.has(`${page.content.sourceId}:${page.content.pageIndex}`),
  );
  lastFontFix = { mode: fontFix, imagePages: images.size - original.pages.filter(hasRedactions).length, fonts: [] };
  const imageTotal = target.pages.filter((p) => p.content.type === 'image').length;
  let imageDone = 0;
  // PDFの圧縮。読み込んだPDFの中の大きな画像を縮小し直す（設定は詳細モードで変える。かんたんモードでも同じ設定を使う）
  const level = els.compress.value;
  const hasPdf = target.pages.some((p) => p.content.type === 'pdf');
  const compress =
    level !== 'none' && hasPdf
      ? {
          level,
          recompressJpeg: (input) => {
            progress('PDFの中の画像を圧縮中…');
            return recompressJpeg(input);
          },
          onResult: (result) => (lastCompression = result),
        }
      : undefined;
  lastCompression = null;
  const bytes = await exportPdf(target, {
    ...exportOptions(() => {
      imageDone += 1;
      progress(`PDFを作成中… ${imageDone} / ${imageTotal}`);
    }, images),
    title,
    compress,
    fixFonts: fontFix === 'embed' ? { getCMap: loadCMapFile, onResult: (result) => (lastFontFix.fonts = result.fonts) } : undefined,
  });
  if (!exportPassword) return bytes;
  progress('パスワードをかけています…');
  return encryptPdf(bytes, exportPassword);
}

const REDACT_DPI = 200; // 墨消ししたページを画像にするときの細かさ

/**
 * 墨消しのあるページを、ページ全体を画像にしたページに置き換えたページリストを作る。
 * 注釈（墨消しの黒い四角を含む）とフォーム入力をかけた1ページのPDFを、回転前の向きで画像にする。
 * 画像にしたページは、元のページと同じ大きさ・回転・トリミングで書き出す。
 * @returns {Promise<{doc: object, images: Map<string, object>}>} images は、置き換えたページの画像（仮の sourceId → 画像）
 */
async function rasterizeRedactions(target, progress, alsoImage = () => false) {
  const pages = target.pages.filter((page) => hasRedactions(page) || alsoImage(page));
  const images = new Map();
  let next = target;
  for (const [i, page] of pages.entries()) {
    progress(`${hasRedactions(page) ? '墨消ししたページ' : 'ページ'}を画像にしています… ${i + 1} / ${pages.length}`);
    const one = { ...extractPages(target, [page.id]), marks: null, layout: null };
    one.pages = one.pages.map(({ crop, ...p }) => ({ ...p, rotation: 0 }));
    const bytes = await exportPdf(one, exportOptions());
    const id = `redact-${++markPreviewCount}`;
    let blob;
    try {
      blob = await renderPdfPage(id, async () => bytes, 0, { scale: REDACT_DPI / 72, type: 'image/jpeg', quality: 0.9 });
    } finally {
      closePdf(id);
    }
    const bitmap = await createImageBitmap(blob);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    const sourceId = `redacted_${page.id}`;
    images.set(sourceId, {
      bytes: new Uint8Array(await blob.arrayBuffer()),
      format: 'jpeg',
      ...size,
      pageSize: { width: (size.width * 72) / REDACT_DPI, height: (size.height * 72) / REDACT_DPI },
    });
    next = addSource(next, { id: sourceId, kind: 'image', name: hasRedactions(page) ? '墨消し' : '絵にしたページ', ...size });
    // outlineOrigin：元のPDFのしおりの行き先を、画像にしたこのページに付け直すため
    const replaced = { ...page, content: { type: 'image', sourceId, pageIndex: 0 }, outlineOrigin: page.content, perspective: null, filter: 'none' };
    delete replaced.annotations;
    next = { ...next, pages: next.pages.map((p) => (p.id === page.id ? replaced : p)) };
  }
  return { doc: next, images };
}

/**
 * 文字に使うフォント。読み込んだフォントが端末に見つからなければ（消した・別の端末など）、ゴシックで書いて知らせる
 */
async function loadFontOrGothic(key = 'gothic') {
  try {
    return await loadFont(key);
  } catch (error) {
    if (!(error instanceof MissingFontError)) throw error;
    toast('読み込んだフォントが見つからないため、その文字はゴシックで書きました');
    return loadFont('gothic');
  }
}

const fontDialog = createFontDialog({ onRemoved: (key) => forgetFont(key) });

const FONT_FIX_MODES = ['embed', 'image', 'none'];

/** 最後に作ったPDFで、文字の形を入れたフォント・絵にしたページの数（お知らせに使う） */
let lastFontFix = null;

/** 文字の形が入っていない日本語の文字があるページ（「元データID:何ページ目か」）。前の版で読み込んだPDFは、ここで調べる */
async function missingFontPageKeys(target) {
  const keys = new Set();
  const used = new Set(target.pages.filter((p) => p.content.type === 'pdf').map((p) => p.content.sourceId));
  for (const sourceId of used) {
    let pages = doc.sources[sourceId]?.missingFontPages;
    if (!pages) {
      try {
        pages = (await inspectPdf(await store.bytes(sourceId))).missingFontPages;
      } catch (error) {
        console.warn('PDFのフォントを調べられませんでした', error);
        pages = [];
      }
    }
    for (const index of pages) keys.add(`${sourceId}:${index}`);
  }
  return keys;
}

/** 文字の形について、作ったPDFのお知らせ（何もしなかったときは空） */
function fontFixSummary() {
  if (!lastFontFix) return '';
  if (lastFontFix.mode === 'embed' && lastFontFix.fonts.length > 0) {
    const kinds = [...new Set(lastFontFix.fonts.map((f) => (f.key === 'gothic' ? 'ゴシック' : '明朝')))];
    return `・文字の形が入っていない文字に、${kinds.join('・')}の形を入れました`;
  }
  if (lastFontFix.mode === 'image' && lastFontFix.imagePages > 0) return `・${lastFontFix.imagePages}ページを絵にしました`;
  return '';
}

/** 最後に作ったPDFで、圧縮した画像の数と大きさ（お知らせに使う） */
let lastCompression = null;

/** 圧縮した結果の説明（圧縮しなかったときは空） */
function compressionSummary() {
  if (!lastCompression) return '';
  if (lastCompression.count === 0) return '・圧縮できる画像はありませんでした';
  return `・画像${lastCompression.count}枚を圧縮（${formatBytes(lastCompression.before)}→${formatBytes(lastCompression.after)}）`;
}

/** 書き出しの設定（用紙・画質）と、中身の取り出し方 */
function exportOptions(onImage = () => {}, readyImages = new Map()) {
  const paper = els.paper.value;
  const quality = els.quality.value;
  return {
    paper,
    getSourceBytes: (sourceId) => store.bytes(sourceId),
    getImage: async (page) => {
      onImage();
      // 墨消しで画像にしたページは、できている画像をそのまま使う
      if (readyImages.has(page.content.sourceId)) return readyImages.get(page.content.sourceId);
      return prepareImageForExport(await store.get(page.content.sourceId), {
        quality,
        paper,
        perspective: page.perspective,
        filter: page.filter,
        brightness: page.brightness ?? 0,
      });
    },
    getFont: loadFontOrGothic,
    getAnnotationImage: async (sourceId) => ({
      bytes: await store.bytes(sourceId),
      format: doc.sources[sourceId]?.mimeType === 'image/jpeg' ? 'jpeg' : 'png',
    }),
  };
}

// ---- 文字・画像の編集（注釈・署名） ----

// 署名・印鑑・ふつうの画像は、「完了」したときにページリストに登録する（それまでは端末に保存だけしておく）
const pendingAssets = new Map(); // sourceId → { width, height, byteLength, mimeType, name }
const assetUrls = new Map(); // sourceId → 表示用URL

async function assetUrl(sourceId) {
  if (!assetUrls.has(sourceId)) assetUrls.set(sourceId, URL.createObjectURL(await store.get(sourceId)));
  return assetUrls.get(sourceId);
}

const signatureDialog = createSignatureDialog({
  getRecent: () => {
    const assets = Object.values(doc.sources)
      .filter((s) => s.asset)
      .map((s) => ({ sourceId: s.id, width: s.width, height: s.height }));
    for (const [sourceId, info] of pendingAssets) assets.push({ sourceId, width: info.width, height: info.height });
    return assets.map((a) => ({ ...a, url: assetUrls.get(a.sourceId) ?? '' })).filter((a) => a.url);
  },
  createAsset: async (blob, width, height) => {
    const sourceId = newId('src');
    await store.put(sourceId, blob);
    pendingAssets.set(sourceId, { width, height, byteLength: blob.size });
    assetUrls.set(sourceId, URL.createObjectURL(blob));
    return sourceId;
  },
});

/**
 * 編集の画面に出すページの絵。消す範囲（消しゴム・直した行）があれば、1ページだけ実際にPDFにして、消したあとの絵にする。
 * @returns {Promise<Blob | {blob: Blob, covered: string[]}>} covered：消せるものがなく、白で隠した範囲
 */
async function renderEditorPage(page, annotations = []) {
  const regions = eraseRegions({ annotations });
  if (regions.length === 0 || !doc.pages.some((p) => p.id === page.id)) {
    return renderPageImage(page, store, { maxSide: 1600, format: 'jpeg' });
  }
  const one = { ...extractPages(doc, [page.id]), marks: null, layout: null };
  // 消す範囲だけを入れる（ほかの注釈は、画面の上に描く）
  const erase = regions.map(({ id, x, y, w, h }) => ({ id, type: 'erase', x, y, w, h }));
  one.pages = one.pages.map(({ crop, ocr, annotations: _, ...p }) => ({ ...p, annotations: erase }));
  const covered = [];
  const bytes = await exportPdf(one, {
    ...exportOptions(),
    onErase: ({ id, removed }) => {
      if (removed === 0) covered.push(id);
    },
  });
  const id = `edit-${++markPreviewCount}`;
  try {
    return { blob: await renderPdfPage(id, async () => bytes, 0, { maxSide: 1600, type: 'image/jpeg' }), covered };
  } finally {
    closePdf(id);
  }
}

/** 「文字を直す」で押せる文字の行。PDFの文字がなければ、文字認識（OCR）の結果を使う */
async function editorTextLines(page) {
  if (page.content.type === 'pdf') {
    const lines = await pdfPageTextLines(page.content.sourceId, () => store.bytes(page.content.sourceId), page.content.pageIndex);
    if (lines.length) return lines;
  }
  // 文字認識の行は、大きさと文字の並ぶ線を、行の高さから見積もる（編集の画面で決める）
  return (page.ocr?.lines ?? []).map((line) => ({ ...line, baseline: null, size: null }));
}

/** 写真などの画像を選んでもらう（「文字・画像の編集」の「画像」） */
function pickPicture() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.addEventListener(
      'change',
      async () => {
        const file = input.files?.[0];
        if (!file) return resolve(null);
        try {
          const picture = await loadPictureFile(file);
          const sourceId = newId('src');
          await store.put(sourceId, picture.blob);
          pendingAssets.set(sourceId, {
            width: picture.width,
            height: picture.height,
            byteLength: picture.blob.size,
            mimeType: picture.mimeType,
            name: stripExtension(file.name) || '画像',
          });
          assetUrls.set(sourceId, URL.createObjectURL(picture.blob));
          resolve({ sourceId, width: picture.width, height: picture.height });
        } catch (error) {
          console.error(error);
          toast('この画像は読み込めませんでした');
          resolve(null);
        }
      },
      { once: true },
    );
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.click();
  });
}

const annotator = createAnnotator({
  renderPage: renderEditorPage,
  getTextLines: editorTextLines,
  getImageUrl: assetUrl,
  pickImage: () => signatureDialog.open(),
  pickPicture,
  listFonts: async () => (await listUserFonts()).map((font) => ({ key: `user:${font.id}`, name: font.name })),
  addFont: () => fontDialog.open(),
  fontFamily,
  confirmDiscard: () => confirmDiscard('編集'),
  // 注釈を変えたページだけが来る。まとめて1つの操作として保存する（「元に戻す」1回で戻せる）
  onApply: (changes) => {
    const targets = changes.filter(({ pageId }) => doc.pages.some((p) => p.id === pageId));
    if (targets.length === 0) return;
    let next = doc;
    for (const { pageId, annotations } of targets) {
      for (const a of annotations) {
        if (a.type !== 'image' || next.sources[a.sourceId]) continue;
        const info = pendingAssets.get(a.sourceId);
        if (!info) continue;
        const { mimeType = 'image/png', name = '署名・印鑑', ...size } = info;
        next = addSource(next, { id: a.sourceId, kind: 'image', asset: true, name, mimeType, ...size });
        pendingAssets.delete(a.sourceId);
      }
      next = setAnnotations(next, pageId, annotations);
    }
    update(next, '文字・画像の編集');
    if (targets.length > 1) toast(`${targets.length}ページの編集を保存しました`);
    else {
      const count = targets[0].annotations.length;
      toast(count ? `編集を保存しました（${count}個）` : '編集を元に戻しました');
    }
  },
});

// ---- トリミング ----

const cropper = createCropEditor({
  confirmDiscard: () => confirmDiscard('トリミング'),
  renderPage: (page) => renderPageImage(page, store, { maxSide: 1600, format: 'jpeg' }),
  onApply: (rect, applyToAll) => {
    const targets = (applyToAll ? selectedIds() : [cropTarget]).map((id) => doc.pages.find((p) => p.id === id)).filter(Boolean);
    if (targets.length === 0) return;
    let next = doc;
    // 範囲は画面の向きで決めたので、ページごとの回転に合わせて回転前の向きに戻す
    for (const page of targets) next = setCrop(next, [page.id], rect ? cropFromDisplay(rect, page.rotation) : null);
    update(next, 'トリミング');
    toast(rect ? `${targets.length}ページをトリミングしました` : `${targets.length}ページのトリミングを外しました`);
  },
});
let cropTarget = null;

function openCropper() {
  const ids = selectedIds();
  cropTarget = ids[0];
  const page = doc.pages.find((p) => p.id === cropTarget);
  if (page) cropper.open(page, ids.length);
}

const layoutDialog = createLayoutDialog({
  getDoc: () => doc,
  onApply: (layout) => {
    update(setLayout(doc, layout), '用紙・割付');
    toast(layout ? `用紙・割付を設定しました（${describeLayout(layout)}）` : '用紙・割付を元に戻しました');
  },
  // 見本：最初の1枚分（割付の数だけ）のページをPDFにして、1枚目を画像にする
  renderPreview: async (layout) => {
    const ids = doc.pages.slice(0, layout.nup).map((p) => p.id);
    const part = { ...extractPages(doc, ids), layout };
    const bytes = await exportPdf(part, { ...exportOptions(), markNumbering: { offset: 0, total: doc.pages.length } });
    const id = `layout-preview-${++markPreviewCount}`;
    try {
      return URL.createObjectURL(await renderPdfPage(id, async () => bytes, 0, { maxSide: 900 }));
    } finally {
      closePdf(id);
    }
  },
});

// ---- 文字認識（OCR） ----

const OCR_DPI = 300; // 読み取る画像の細かさ（文字の読み取りには300dpiくらいがよい）

/**
 * 文字を読み取るための、ページの画像を作る。
 * 注釈・書き込み・トリミング・ユーザーの回転をかけずに、1ページのPDFにしてから画像にする
 * （位置を、注釈と同じ「ユーザーの回転をかける前のページ」の割合で表すため）。
 */
async function renderForOcr(page) {
  const one = { ...extractPages(doc, [page.id]), marks: null, layout: null };
  one.pages = one.pages.map(({ crop, annotations, ocr, ...p }) => ({ ...p, rotation: 0 }));
  const bytes = await exportPdf(one, exportOptions());
  const id = `ocr-${++markPreviewCount}`;
  try {
    return await renderPdfPage(id, async () => bytes, 0, { scale: OCR_DPI / 72, maxSide: 3500, type: 'image/png' });
  } finally {
    closePdf(id);
  }
}

async function recognizePages(pageIds) {
  let next = doc;
  let done = 0;
  try {
    for (const [i, id] of pageIds.entries()) {
      const page = next.pages.find((p) => p.id === id);
      if (!page) continue;
      const label = `文字を読み取り中… ${i + 1} / ${pageIds.length}ページ`;
      showBusy(i === 0 ? `${label}（初めてのときは、部品を読み込みます）` : label);
      const lines = await recognizeLines(await renderForOcr(page), (progress) => {
        showBusy(`${label}（${Math.round(progress * 100)}%）`);
      });
      next = setOcr(next, id, { lines, paper: page.content.type === 'image' ? els.paper.value : null });
      done += 1;
    }
  } catch (error) {
    console.error(error);
    toast(`文字を読み取れませんでした：${error.message}`, 'error');
    throw error;
  } finally {
    hideBusy();
    if (done > 0) update(next, '文字認識');
  }
  toast(`${done}ページの文字を読み取りました（PDFを作成すると、文字を検索・コピーできます）`, 'info', { duration: 5000 });
}

const ocrDialog = createOcrDialog({
  getDoc: () => doc,
  getSelectedIds: () => selectedIds(),
  recognize: (ids) => serial(() => recognizePages(ids)),
});

// ---- パスワード ----

const passwordPrompt = createPasswordPrompt();

/**
 * パスワード付きのPDFのパスワードを外す。編集などの制限だけのPDFは、聞かずに外す。
 * 開くときのパスワードが必要なら、聞く（違えばもう一度）。キャンセルしたらエラーにする。
 */
async function unlockPdf(bytes, name) {
  if (!(await hasValidEncryption(bytes))) {
    throw new Error('パスワード付きのPDFを読み込めませんでした（ファイルが壊れている可能性があります）');
  }
  try {
    return await decryptPdf(bytes);
  } catch (error) {
    if (!(error instanceof WrongPasswordError)) throw error;
  }
  hideBusy();
  let wrong = false;
  for (;;) {
    const password = await passwordPrompt.ask(name, wrong);
    if (password === null) throw new Error('パスワードが必要なため、読み込みませんでした');
    showBusy('パスワードを外しています…');
    try {
      const unlocked = await decryptPdf(bytes, password);
      unlockedCount += 1;
      return unlocked;
    } catch (error) {
      if (!(error instanceof WrongPasswordError)) throw error;
      hideBusy();
      wrong = true;
    }
  }
}
let unlockedCount = 0;

/** 書き出すPDFにかけるパスワード。端末には保存しない（アプリを閉じると消える） */
let exportPassword = '';

const protectDialog = createProtectDialog({
  getPassword: () => exportPassword,
  onApply: (password) => {
    exportPassword = password;
    render();
    toast(password ? 'パスワードを設定しました（PDFを作成するときにかけます）' : 'パスワードを外しました');
  },
});

const propertiesDialog = createPropertiesDialog({
  getDoc: () => doc,
  getDefaultTitle: () => baseFileName(),
  onApply: (properties) => {
    update(setProperties(doc, properties), 'プロパティ');
    toast(doc.properties ? 'プロパティを保存しました（PDFを作成するときに書き込みます）' : 'プロパティを外しました');
  },
});

/**
 * 白紙のページを、選んだページの後ろ（選んでいなければ最後）に入れる。
 * 大きさと向きは、すぐ前のページ（画面で見たときの大きさ）にそろえる。分からなければA4。
 */
function insertBlank() {
  return serial(async () => {
    const ids = selectedIds();
    const last = ids.length ? doc.pages.findIndex((p) => p.id === ids[ids.length - 1]) : doc.pages.length - 1;
    const size = (await neighborSize(doc.pages[last])) ?? PAPER_SIZES.A4;
    const page = createBlankPage(size);
    update(insertPages(doc, [page], last + 1), '白紙');
    toast(`白紙を${last + 2}番目に入れました`);
  });
}

/** ページを画面で見たときの大きさ（ポイント）。調べられなければ null */
async function neighborSize(page) {
  if (!page) return null;
  try {
    const { content } = page;
    const source = content.type === 'blank' ? null : doc.sources[content.sourceId];
    const pdfSize =
      content.type === 'pdf' ? await pdfPageSize(content.sourceId, () => store.bytes(content.sourceId), content.pageIndex) : null;
    return displayPageSize(page, source, els.paper.value, pdfSize);
  } catch (error) {
    console.warn('ページの大きさを調べられませんでした', error);
    return null;
  }
}

/** 注釈の画面を、選んでいるページ（なければ1ページ目）から開く。画面の中で前後のページにも移れる */
function openAnnotator() {
  const id = selectedIds()[0] ?? doc.pages[0]?.id;
  const index = doc.pages.findIndex((p) => p.id === id);
  if (index >= 0) annotator.open(doc.pages, index);
}

// ---- 書き込み（ページ番号・ヘッダー/フッター・透かし・スタンプ） ----

let markPreviewCount = 0;
const marksDialog = createMarksDialog({
  getDoc: () => doc,
  onApply: (marks) => {
    update(setMarks(doc, marks), '書き込み');
    toast(marks ? `書き込みを設定しました（${describeMarks(marks).join('・')}）` : '書き込みを外しました');
  },
  // 見本：1ページだけPDFにして、画像にする（表紙を数えないときは2ページ目）
  renderPreview: async (marks) => {
    const index = marks.pageNumber.enabled && marks.pageNumber.skipFirst && doc.pages.length > 1 ? 1 : 0;
    const blob = await renderAsExported(doc.pages[index], { maxSide: 900, marks });
    return { url: URL.createObjectURL(blob), pageNumber: index + 1 };
  },
});

// ---- 目次・しおり ----

const tocDialog = createTocDialog({
  getDoc: () => doc,
  onApply: (toc) => {
    const existed = normalizeToc(doc.toc).page.enabled;
    update(setToc(doc, toc), '目次ページ');
    if (!toc.page.enabled) toast('目次ページをなくしました（見出しとしおりは残っています）');
    else toast(existed ? '目次ページを変えました' : '目次ページを作りました（PDFを作成するときに入ります）');
  },
  // 見本：目次ページだけを画像にする。写真のページは同じ大きさの白紙に置き換えて、早く作る（目次の中身は変わらない）
  renderPreview: async (toc) => {
    const draft = {
      ...setToc(doc, toc),
      pages: doc.pages.map((page) => {
        const { annotations, ocr, ...rest } = page;
        if (page.content.type !== 'image') return rest;
        return { ...rest, content: { type: 'blank', ...PAPER_SIZES.A4 }, perspective: null, filter: 'none' };
      }),
    };
    let info = null;
    const bytes = await exportPdf(draft, { ...exportOptions(), onToc: (i) => (info = i), impose: false });
    if (!info) {
      return { url: null, caption: '目次に入れる見出しがありません。各ページの［…］の「しおり作成」で見出しを付けてください' };
    }
    const id = `toc-preview-${++markPreviewCount}`;
    try {
      const blob = await renderPdfPage(id, async () => bytes, info.pageIndex, { maxSide: 900 });
      const more = info.count > 1 ? `、目次は${info.count}ページ` : '';
      return { url: URL.createObjectURL(blob), caption: `見本（${info.pageIndex + 1}ページ目${more}）` };
    } finally {
      closePdf(id);
    }
  },
});

/**
 * 1ページだけ実際にPDFにして、画像にする（書き出したときと同じ見た目の見本）。
 * 書き込み・注釈・フォーム入力も入る。
 */
async function renderAsExported(page, { marks = doc.marks, ...render } = {}) {
  const index = doc.pages.indexOf(page);
  // 1ページだけの見本なので、用紙・割付はかけない
  const one = { ...extractPages(doc, [page.id]), marks, layout: null };
  const bytes = await exportPdf(one, {
    ...exportOptions(),
    markNumbering: { offset: index, total: doc.pages.length },
    // 目次ページがあるときは「目次に戻る」も見せる（1ページだけなので、リンクは付けない）
    showBackLinks: normalizeToc(doc.toc).page.enabled,
  });
  const id = `exact-preview-${++markPreviewCount}`;
  try {
    return await renderPdfPage(id, async () => bytes, 0, render);
  } finally {
    closePdf(id);
  }
}

// ---- フォーム入力 ----

const formsDialog = createFormsDialog({
  getDoc: () => doc,
  getBytes: (sourceId) => store.bytes(sourceId),
  onApply: (sourceId, values) => {
    if (!doc.sources[sourceId]) return;
    update(setFormValues(doc, sourceId, values), 'フォーム入力');
    const n = Object.keys(values).length;
    toast(n > 0 ? `フォームの入力を保存しました（${n}か所）。PDFを作成するときに書き込みます` : 'フォームの入力を外しました');
  },
  onError: (error) => {
    console.error(error);
    toast(`入力欄を読み取れませんでした：${error.message}`, 'error');
  },
});

async function createPdf() {
  if (doc.pages.length === 0) return;
  const fileName = sanitizeFileName(els.fileName.value || els.fileName.placeholder);
  try {
    const bytes = await buildPdf(doc, stripExtension(fileName));
    deliver(new Blob([bytes], { type: 'application/pdf' }), fileName, {
      title: 'PDFができました',
      summary: `${doc.pages.length}ページ${compressionSummary()}${fontFixSummary()}`,
    });
  } catch (error) {
    console.error(error);
    toast(`PDFを作成できませんでした：${error.message}`, 'error');
  } finally {
    hideBusy();
  }
}

/**
 * できたファイルを渡す。どちらのモードも、すぐにダウンロードする（送る機能は、必要になったら追加する）。
 * かんたんモード：終わったら「保存しました」の画面を出し、「新しく作る」などを選べるようにする
 * 詳細モード：お知らせだけ出して、そのまま作業を続けられるようにする
 */
function deliver(blob, fileName, { summary }) {
  lastExport = { blob, fileName };
  downloadBlob(blob, fileName);
  const message = `「${fileName}」をダウンロードしました（${summary}・${formatBytes(blob.size)}）`;
  if (mode === 'detail') toast(message, 'info', { duration: 4000 });
  else showDone('ダウンロードしました', `「${fileName}」（${summary}・${formatBytes(blob.size)}）`);
}

/** 保存が終わったことを、ダイアログで知らせる */
function showDone(title, message) {
  els.doneTitle.textContent = title;
  els.doneMeta.textContent = message;
  if (!els.resultDialog.open) els.resultDialog.showModal();
  els.doneTitle.focus();
}

function downloadAgain() {
  if (!lastExport) return;
  downloadBlob(lastExport.blob, lastExport.fileName);
  toast(`「${lastExport.fileName}」をもう一度ダウンロードしました`);
}

// ---- 最初からやり直す・削除（「元に戻す」で取り消せる） ----

/** すべてのページを消して①に戻る。上の「元に戻す」ボタンやお知らせから、いつでも元に戻せる */
function restart(message = 'すべて削除しました') {
  if (els.resultDialog.open) els.resultDialog.close();
  if (doc.pages.length === 0) {
    setStep('capture');
    return;
  }
  selected.clear();
  const id = update(createDocument(), 'すべて削除', { ui: true });
  els.fileName.value = '';
  setStep('capture');
  saveStateNow();
  toast(message, 'info', { action: { label: '元に戻す', run: () => undoEntry(id) }, duration: UNDO_DURATION });
}

/** ページを削除する（元に戻せる） */
function deletePages(pageIds) {
  if (pageIds.length === 0) return;
  for (const id of pageIds) selected.delete(id);
  const entry = update(removePages(doc, pageIds), '削除');
  toast(`${pageIds.length}ページを削除しました`, 'info', { action: { label: '元に戻す', run: () => undoEntry(entry) }, duration: UNDO_DURATION });
}

// ---- 描画 ----

/** 今のかんたんモードの段階（ページが0枚なら、いつも①） */
function currentStep() {
  if (doc.pages.length === 0) return 'capture';
  return easyStep;
}

/** 段階を移る（履歴の並びは render の中で整える） */
function setStep(step) {
  const before = currentStep();
  easyStep = step;
  render();
  if (currentStep() !== before) {
    scrollTo({ top: 0 });
    // 「補正を外す」などのボタン付きのお知らせは、前の段階の画面についてのものなので消す
    if (els.toast.classList.contains('has-action')) hideToast();
  }
}

function render() {
  const count = doc.pages.length;
  const easy = mode === 'easy';
  const step = currentStep();
  document.body.dataset.step = step;

  els.empty.hidden = easy ? step !== 'capture' : count > 0;
  els.workspace.hidden = count === 0 || (easy && step !== 'confirm');
  els.nextBar.hidden = !(easy && count > 0);
  els.exportBar.hidden = count === 0 || (easy && step !== 'save');
  els.count.textContent = `${count}ページ`;
  // ③はボタンの文字が長いので、ページ数は出さない（保存の画面に出ている）
  els.nextCount.textContent = step === 'save' ? '' : `（${count}ページ）`;
  // 画面下のボタン（親指で押しやすい場所）：①「確認へ進む」、②「保存へ進む」、③「PDFを作成（ダウンロードします）」
  const next = { capture: ['確認へ進む', 'go-confirm'], confirm: ['保存へ進む', 'go-save'], save: ['PDFを作成（ダウンロードします）', 'export'] }[step];
  els.nextLabel.textContent = next[0];
  els.nextButton.dataset.action = easy ? next[1] : '';
  // ①に戻ってきたとき（ページがあるとき）は、追加で撮れることと、やり直せることを伝える
  els.emptyTitleEasy.textContent = count > 0 ? '写真を追加する' : '写真をPDFに';
  els.emptyLeadEasy.hidden = count > 0;
  els.captureMore.hidden = count === 0;
  els.captureRestart.hidden = count === 0;
  els.captureCount.textContent = String(count);
  renderHistoryButtons(count);
  els.saveSummary.textContent = `${count}ページをPDFにします`;
  if (!els.fileName.value) els.fileName.placeholder = suggestedFileName();

  for (const item of els.steps.querySelectorAll('[data-step]')) {
    if (item.dataset.step === step) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
    // ページがないときは、②③には進めない
    item.disabled = count === 0 && item.dataset.step !== 'capture';
  }

  // 選んでいるページ（詳細モード）：なくなったページは外す
  for (const id of selected) if (!doc.pages.some((p) => p.id === id)) selected.delete(id);
  renderSelectionBar(count);
  // 読み込んだPDFのしおり・リンクを残さない設定のときだけ、注意を出す
  els.mergeHint.hidden = normalizeToc(doc.toc).keepOriginal || !Object.values(doc.sources).some((source) => source.kind === 'pdf');
  const toc = describeToc(doc);
  els.tocStatus.hidden = toc.length === 0;
  els.tocStatus.textContent = `目次・しおり：${toc.join('・')}（PDFを作成するときに入れます）`;
  const marks = describeMarks(doc.marks);
  els.marksStatus.hidden = marks.length === 0;
  els.marksStatus.textContent = `書き込み：${marks.join('・')}（PDFを作成するときに、すべてのページに書き込みます）`;
  els.protectStatus.hidden = !exportPassword;
  // かんたんモードには圧縮の欄がないので、圧縮する設定のときは知らせる
  const compressing = els.compress.value !== 'none' && Object.values(doc.sources).some((source) => source.kind === 'pdf');
  els.compressStatus.hidden = !(mode === 'easy' && compressing);
  els.compressStatus.textContent = `PDFの圧縮：${els.compress.selectedOptions[0]?.textContent ?? ''}（詳細モードで変えられます）`;
  // 文字の形が入っていない日本語の文字があるPDFを読み込んでいるときだけ、設定と説明を出す
  const fontPageCount = Object.values(doc.sources)
    .filter((source) => source.kind === 'pdf' && doc.pages.some((p) => p.content.type === 'pdf' && p.content.sourceId === source.id))
    .reduce((n, source) => n + (source.missingFontPages?.length ?? 0), 0);
  els.fontFixField.hidden = fontPageCount === 0;
  els.fontHint.hidden = fontPageCount === 0;
  els.fontHint.textContent =
    `※ 読み込んだPDFに、文字の形が入っていない文字があります（${fontPageCount}ページ）。ほかのアプリで本文が消えることがあるので、` +
    { embed: '作成するときに、明朝・ゴシックの形を入れます', image: '作成するときに、そのページを絵にします（文字の検索・コピーはできなくなります）', none: '形を入れない設定です' }[
      els.fontFix.value
    ] +
    (mode === 'easy' ? '（詳細モードで変えられます）' : '');
  els.updateBannerText.textContent = exportPassword
    ? '新しいバージョンがあります（更新すると、設定したパスワードは外れます）'
    : '新しいバージョンがあります';
  const layout = describeLayout(doc.layout);
  els.layoutStatus.hidden = !layout;
  els.layoutStatus.textContent = `用紙・割付：${layout}（PDFを作成するときに並べ直します）`;
  const filled = Object.values(doc.forms ?? {}).reduce((n, values) => n + Object.keys(values).length, 0);
  els.formsStatus.hidden = filled === 0;
  els.formsStatus.textContent = `フォーム入力：${filled}か所（PDFを作成するときに書き込み、入力欄は固定されます）`;
  // 隠さずに押せなくする（ボタンの位置を変えないため）
  els.openForms.disabled = !formsDialog.hasForms();
  els.openForms.title = els.openForms.disabled ? '入力欄（フォーム）のあるPDFを読み込むと使えます' : 'PDFの入力欄に文字を入れる';

  // たたんだ書き出し欄の「設定」に、お知らせ（書き込み・パスワードなど）があることを点で示す
  els.exportDot.hidden = ![els.marksStatus, els.tocStatus, els.formsStatus, els.layoutStatus, els.protectStatus, els.fontHint].some((el) => !el.hidden);

  const cards = doc.pages.map((page, index) => renderCard(page, index, count));
  els.grid.replaceChildren(...cards);
  placeTocCards();
  placeVersion();
  // スマホの「戻る」で、いつも ③→②→① の順に戻れるよう、履歴の並びを今の段階に合わせる
  if (historyReady && easy) stepHistory.sync(step);
}

let historyReady = false;

/** スマホの詳細モード：書き出し欄の設定（ファイル名・用紙・画質など）を開く・たたむ */
function toggleExportSettings() {
  const open = !els.exportBar.classList.contains('expanded');
  els.exportBar.classList.toggle('expanded', open);
  els.exportToggle.setAttribute('aria-expanded', String(open));
  placeVersion();
}

/** 「元に戻す」「やり直す」ボタン。ページがないとき（すべて削除したあとなど）は、最初の画面にも出す */
function renderHistoryButtons(count) {
  const last = past.at(-1);
  const next = future.at(-1);
  for (const button of document.querySelectorAll('[data-action="undo"]')) {
    button.disabled = !last;
    button.title = last ? `元に戻す：${last.label}（Ctrl+Z）` : '元に戻す';
  }
  for (const button of document.querySelectorAll('[data-action="redo"]')) {
    button.disabled = !next;
    button.title = next ? `やり直す：${next.label}（Ctrl+Shift+Z）` : 'やり直す';
  }
  els.emptyUndo.hidden = !(count === 0 && last);
  els.emptyUndoLabel.textContent = last ? `元に戻す（${last.label}）` : '';
}

/** バージョン表示が下のバー（保存へ進む・書き出し）に隠れないよう、バーの高さだけ上げる */
function placeVersion() {
  const bar = [els.nextBar, els.exportBar].find((el) => !el.hidden && el.offsetHeight > 0 && getComputedStyle(el).position !== 'static');
  document.body.classList.toggle('has-bottom-bar', Boolean(bar));
  document.documentElement.style.setProperty('--bottom-bar', `${bar ? bar.offsetHeight : 0}px`);
}

function renderSelectionBar(count) {
  const n = selected.size;
  els.selectionCount.textContent =
    n === 0 ? 'クリックで選択・解除（囲んでまとめて選択）、ダブルクリックで拡大' : `${n} / ${count} ページを選択中`;
  els.selectAllButton.textContent = n === count && count > 0 ? '選択を解除' : 'すべて選択';
  for (const button of document.querySelectorAll('[data-needs-selection]')) button.disabled = n === 0;
}

/**
 * 選択の見た目だけを更新する（ページの一覧は描き直さない）。
 * 描き直すとダブルクリックが届かなくなるため、選ぶ操作ではこちらを使う。
 */
function refreshSelection() {
  for (const card of els.grid.querySelectorAll('.page-card')) {
    const on = mode === 'detail' && selected.has(card.dataset.id);
    card.classList.toggle('selected', on);
    card.setAttribute('aria-selected', String(on));
    card.querySelector('.select-box')?.setAttribute('aria-pressed', String(on));
  }
  renderSelectionBar(doc.pages.length);
}

/** 選んでいるページのID（並び順） */
function selectedIds() {
  return doc.pages.filter((p) => selected.has(p.id)).map((p) => p.id);
}

/**
 * クリックでページを選ぶ（詳細モード）。押すたびに選ぶ・外すが切り替わる。
 * Shift を押しながらだと、前に押したページからそのページまでをまとめて選ぶ。
 */
function selectByClick(pageId, { shift = false } = {}) {
  const ids = doc.pages.map((p) => p.id);
  if (shift && selectionAnchor && ids.includes(selectionAnchor)) {
    const [a, b] = [ids.indexOf(selectionAnchor), ids.indexOf(pageId)].sort((x, y) => x - y);
    for (const id of ids.slice(a, b + 1)) selected.add(id);
  } else {
    if (selected.has(pageId)) selected.delete(pageId);
    else selected.add(pageId);
    selectionAnchor = pageId;
  }
  refreshSelection();
}

function selectAllToggle() {
  selected = selected.size === doc.pages.length ? new Set() : new Set(doc.pages.map((p) => p.id));
  refreshSelection();
}

function suggestedFileName() {
  const sources = Object.values(doc.sources).filter((source) => !source.asset); // 署名・印鑑の画像は数えない
  if (sources.length === 1 && sources[0].kind === 'pdf') return stripExtension(sources[0].name);
  return stripExtension(defaultFileName());
}

// 白紙のサムネイル：白紙の形（トリミングしたら残す範囲の形）で、正方形の枠に収める
// （回転前の形で置いてから回すので、枠が正方形なら回してもはみ出さない）
function sizeBlank(el, { content, crop }) {
  const width = content.width * (crop?.w ?? 1);
  const height = content.height * (crop?.h ?? 1);
  el.style.aspectRatio = `${width} / ${height}`;
  if (width > height) {
    el.style.width = 'calc(100% - 20px)';
    el.style.height = 'auto';
  }
}

function renderCard(page, index, count) {
  const li = document.createElement('li');
  li.className = 'page-card';
  li.dataset.id = page.id;
  const isSelected = mode === 'detail' && selected.has(page.id);
  li.classList.toggle('selected', isSelected);
  li.setAttribute('aria-selected', String(isSelected));

  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  const number = document.createElement('span');
  number.className = 'page-no';
  number.textContent = String(index + 1);
  thumb.append(number);

  const { content } = page;
  if (content.type === 'blank') {
    const blank = document.createElement('div');
    blank.className = 'blank';
    blank.style.transform = `rotate(${page.rotation}deg)`;
    sizeBlank(blank, page);
    thumb.append(blank);
  } else {
    const img = document.createElement('img');
    img.alt = `${index + 1}ページ目`;
    img.draggable = false;
    img.style.transform = `rotate(${page.rotation}deg)`;
    img.hidden = true;
    const spinner = document.createElement('div');
    spinner.className = 'spinner';
    thumb.append(spinner, img);
    // かんたんモードでは、写真をタップすると4点補正（詳細モードでは、クリックで選択・ダブルクリックで拡大）
    if (content.type === 'image' && mode === 'easy') {
      thumb.classList.add('clickable');
      thumb.dataset.op = 'perspective';
      thumb.title = 'タップして4点補正';
    }
    thumbnailFor(page)
      .then((url) => (page.crop ? croppedThumbnail(page, url) : url))
      .then((url) => {
        img.src = url;
        img.hidden = false;
        spinner.remove();
      })
      .catch((error) => {
        console.error(error);
        spinner.remove();
      });
  }

  // 印：4点補正をしたページ、注釈のあるページ
  const badges = [
    page.perspective ? '補正済み' : '',
    page.crop ? 'トリミング' : '',
    hasRedactions(page) ? '墨消し' : '',
    page.ocr ? 'OCR' : '',
    page.annotations?.length ? `注釈${page.annotations.length}` : '',
    // 見出しの文字（長ければ始めの数文字）。「目次に戻る」リンクがあれば ↩ を付ける
    page.headings?.length ? `${headingBadge(page.headings[0].title)}${page.backLink ? ' ↩' : ''}` : page.backLink ? '↩' : '',
  ].filter(Boolean);
  if (badges.length) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = badges.join('・');
    thumb.append(badge);
  }

  const source = content.type === 'blank' ? null : doc.sources[content.sourceId];
  const label = document.createElement('div');
  label.className = 'page-src';
  label.textContent = !source ? '白紙' : source.kind === 'pdf' ? `${source.name}・${content.pageIndex + 1}` : source.name;
  label.title = label.textContent;

  const actions = document.createElement('div');
  actions.className = 'page-actions';
  const grip = iconButton('drag', 'ドラッグして並べ替え', ICONS.grip, false, 'grip easy-only');
  grip.dataset.dragHandle = '';
  actions.append(
    grip,
    content.type === 'image' ? iconButton('perspective', '4点補正', ICONS.perspective) : '',
    iconButton('rotate', '右に回転', ICONS.rotate),
    // 詳細モード：［…］で、複製・しおり作成を出す（並べ替えはドラッグでする）
    iconButton('more', 'そのほかの操作（複製・しおり作成）', ICONS.more, false, 'detail-only'),
    iconButton('delete', '削除', ICONS.trash, false, 'danger'),
  );

  // 詳細モード：タッチ操作でも選べるよう、選択の丸を置く
  const check = document.createElement('button');
  check.type = 'button';
  check.className = 'select-box detail-only';
  check.dataset.op = 'select';
  check.setAttribute('aria-label', `${index + 1}ページ目を選ぶ`);
  check.setAttribute('aria-pressed', String(isSelected));
  check.innerHTML = ICONS.check;
  thumb.append(check);

  li.append(thumb, label, actions);
  return li;
}

function iconButton(op, label, icon, disabled = false, extraClass = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `icon-btn ${extraClass}`.trim();
  button.dataset.op = op;
  button.setAttribute('aria-label', label);
  button.title = label;
  button.disabled = disabled;
  button.innerHTML = icon;
  return button;
}

// サムネイルは同時に作りすぎないよう、順番に作る（iPhoneのメモリ対策）
let thumbnailQueue = Promise.resolve();
function thumbnailFor(page) {
  const { content, perspective, filter } = page;
  const brightness = page.brightness ?? 0;
  // 4点補正や書類モード・明るさが変われば、別のサムネイルとして作り直す
  const key = `${content.sourceId}:${content.pageIndex}:${perspective ? JSON.stringify(perspective) : ''}:${content.type === 'image' ? `${filter}:${brightness}` : ''}`;
  if (!thumbnails.has(key)) {
    const task = thumbnailQueue.then(async () => {
      if (!doc.sources[content.sourceId]) throw new Error('削除済みのページです');
      return content.type === 'pdf'
        ? pdfThumbnailUrl(content.sourceId, () => store.bytes(content.sourceId), content.pageIndex, THUMB_SIZE)
        : imageThumbnailUrl(await store.get(content.sourceId), THUMB_SIZE, { perspective, filter, brightness });
    });
    thumbnailQueue = task.catch(() => {});
    task.catch(() => thumbnails.delete(key));
    thumbnails.set(key, task);
  }
  return thumbnails.get(key);
}

/**
 * トリミングしたページのサムネイル：残す範囲だけを切り出す（書き出したときと同じ形）。
 * 範囲は回転前の向きなので、回転前のサムネイルから切り出してから、画面で回す。
 */
function croppedThumbnail(page, url) {
  const { content, crop } = page;
  const key = `${content.sourceId}:${content.pageIndex}:crop:${url}:${crop.x},${crop.y},${crop.w},${crop.h}`;
  if (!thumbnails.has(key)) {
    const task = (async () => {
      const img = new Image();
      img.src = url;
      await img.decode();
      const sx = crop.x * img.naturalWidth;
      const sy = crop.y * img.naturalHeight;
      const sw = Math.max(1, crop.w * img.naturalWidth);
      const sh = Math.max(1, crop.h * img.naturalHeight);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(sw);
      canvas.height = Math.round(sh);
      canvas.getContext('2d').drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
      return URL.createObjectURL(blob);
    })();
    task.catch(() => thumbnails.delete(key));
    thumbnails.set(key, task);
  }
  return thumbnails.get(key);
}

const svg = (body) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
  more: svg('<circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/>'),
  rotate: svg('<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>'),
  trash: svg('<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>'),
  perspective: svg('<path d="M6 5l13 2-1 12-13-2z"/><circle cx="6" cy="5" r="1.6" fill="currentColor"/><circle cx="19" cy="7" r="1.6" fill="currentColor"/><circle cx="18" cy="19" r="1.6" fill="currentColor"/><circle cx="5" cy="17" r="1.6" fill="currentColor"/>'),
  check: svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  grip: svg('<circle cx="9" cy="6" r="1.2"/><circle cx="15" cy="6" r="1.2"/><circle cx="9" cy="12" r="1.2"/><circle cx="15" cy="12" r="1.2"/><circle cx="9" cy="18" r="1.2"/><circle cx="15" cy="18" r="1.2"/>'),
};

// ---- お知らせ・処理中の表示 ----

let toastTimer = 0;
let toastActionRun = null;
/**
 * 画面の下にお知らせを出す。
 * @param {string} message
 * @param {'info'|'error'} [kind]
 * @param {{ action?: { label: string, run: () => void }, duration?: number }} [options] ボタン付きにするとき
 */
function toast(message, kind = 'info', { action, duration } = {}) {
  els.toastText.textContent = message;
  toastActionRun = action?.run ?? null;
  els.toastAction.hidden = !action;
  if (action) els.toastAction.textContent = action.label;
  els.toast.classList.toggle('error', kind === 'error');
  els.toast.classList.toggle('has-action', Boolean(action));
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, duration ?? (kind === 'error' ? 6000 : 2500));
}

function hideToast() {
  els.toast.classList.remove('show', 'has-action');
  toastActionRun = null;
}

function showBusy(text) {
  els.busyText.textContent = text;
  els.busy.hidden = false;
}

function hideBusy() {
  els.busy.hidden = true;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

// ---- モード ----

function applyMode(next) {
  mode = next;
  document.body.classList.toggle('mode-easy', mode === 'easy');
  document.body.classList.toggle('mode-detail', mode === 'detail');
  for (const button of document.querySelectorAll('[data-mode]')) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  }
  render();
}

function goToStep(step) {
  setStep(step);
  saveStateSoon();
}

// ---- 詳細モードの道具・プレビュー ----

const tools = createToolsDialog({
  getDoc: () => doc,
  getSelectedIndexes: () => doc.pages.map((p, i) => (selected.has(p.id) ? i : -1)).filter((i) => i >= 0),
  getBaseName: baseFileName,
  buildPdf,
  // 注釈（墨消しを含む）・トリミングのあるページは、書き出したときと同じ見た目で画像にする（墨消しした文字を出さないため）
  renderImage: (page, options) =>
    page.annotations?.length || page.crop
      ? renderAsExported(page, {
          marks: null,
          scale: (options.dpi ?? 150) / 72,
          maxSide: options.maxSide,
          type: IMAGE_FORMATS[options.format ?? 'jpeg'].type,
          quality: IMAGE_FORMATS[options.format ?? 'jpeg'].quality,
        })
      : renderPageImage(page, store, options),
  deliver,
  busy: (text) => (text ? showBusy(text) : hideBusy()),
  onError: (message) => toast(message, 'error'),
});

const preview = createPreview({
  // ページの並びに、目次ページ（PDFを作成するときに入るページ）も入れる
  getItems: async () => {
    const items = doc.pages.map((page) => ({ key: page.id, page }));
    const data = needsOutputPreview() ? await outputPreview().catch(() => null) : null;
    if (data?.toc) {
      const tocItems = Array.from({ length: data.toc.count }, (_, k) => ({ key: `toc:${k}`, toc: k, label: '目次' }));
      items.splice(data.toc.pageIndex, 0, ...tocItems);
    }
    return items;
  },
  // トリミング・書き込み・注釈・フォーム入力があるときは、書き出したときと同じ見た目にする
  renderItem: async (item, maxSide) => {
    if (item.toc !== undefined) {
      const data = await outputPreview();
      return renderPdfPage(data.id, async () => data.bytes, data.toc.pageIndex + item.toc, { maxSide });
    }
    const { page } = item;
    return page.annotations?.length ||
      (page.backLink && normalizeToc(doc.toc).page.enabled) ||
      page.crop ||
      hasMarks(doc.marks) ||
      (page.content.type === 'pdf' && doc.forms?.[page.content.sourceId])
      ? renderAsExported(page, { maxSide })
      : renderPageImage(page, store, { maxSide, format: 'jpeg' });
  },
  // リンクは、見本用に作ったPDF（割付をかけない）から読む。そのPDFのページの並びは、プレビューの並びと同じ
  getLinks: async (item, index) => {
    if (!needsOutputPreview()) return [];
    const data = await outputPreview();
    return pdfPageLinks(data.id, async () => data.bytes, index);
  },
});

// ---- 見本用のPDF（目次ページのサムネイル・プレビューのリンク） ----

/** 見本用のPDFが要るか：目次ページを作るとき、または読み込んだPDFのリンクを残すとき */
function needsOutputPreview() {
  const toc = normalizeToc(doc.toc);
  if (toc.page.enabled) return true;
  return toc.keepOriginal && Object.values(doc.sources).some((s) => s.kind === 'pdf' && s.linkCount > 0);
}


/** 写真のページの代わりに使う、白い小さな画像（見本では写真の中身は要らないので、早く作るため） */
async function whiteImage() {
  if (!whitePng) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 2;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 2, 2);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    whitePng = new Uint8Array(await blob.arrayBuffer());
  }
  return whitePng;
}

/**
 * 今のページリストを、見本用にPDFにする（ページリストが変わるまで使い回す）。
 * 割付はかけないので、ページの並びは画面のページ（と目次ページ）の並びと同じになる。
 * 写真の中身・注釈・文字認識は入れない（目次とリンクの見本には要らないので、早く作るため）。
 * @returns {Promise<{id: string, bytes: Uint8Array, toc: {pageIndex: number, count: number} | null}>}
 */
function outputPreview() {
  if (outputCache?.doc === doc) return outputCache.promise;
  const previous = outputCache;
  const target = doc;
  const id = `output-preview-${++markPreviewCount}`;
  const promise = (async () => {
    const draft = { ...target, pages: target.pages.map(({ annotations, ocr, ...page }) => page) };
    let toc = null;
    const bytes = await exportPdf(draft, {
      ...exportOptions(),
      getImage: async (page) => {
        const source = target.sources[page.content.sourceId];
        return { bytes: await whiteImage(), format: 'png', width: source?.width || 595, height: source?.height || 842 };
      },
      onToc: (info) => (toc = info),
      impose: false,
    });
    return { id, bytes, toc };
  })();
  outputCache = { doc: target, promise };
  previous?.promise.then((data) => closePdf(data.id)).catch(() => {});
  return promise;
}


/**
 * ページの一覧に、目次ページ（PDFを作成するときに入るページ）のカードを入れる。
 * すぐに仮のカードを置き、見本用のPDFができたら、目次ページの数だけサムネイル付きのカードにする。
 */
function placeTocCards() {
  clearTimeout(tocCardTimer);
  const toc = normalizeToc(doc.toc);
  if (!toc.page.enabled || doc.pages.length === 0) return;
  const at = tocInsertIndex(toc.page, doc.pages.map((p) => p.id));
  const insert = (cards) => {
    for (const card of els.grid.querySelectorAll('.toc-card')) card.remove();
    const before = els.grid.querySelectorAll('.page-card')[at] ?? null;
    for (const card of cards) els.grid.insertBefore(card, before);
  };
  insert([tocCard(0, null)]);
  const target = doc;
  tocCardTimer = setTimeout(async () => {
    try {
      const data = await outputPreview();
      if (doc !== target) return;
      if (!data.toc) {
        insert([]);
        return;
      }
      const urls = [];
      for (let k = 0; k < data.toc.count; k++) {
        const key = `${data.id}:${k}`;
        if (!tocThumbs.has(key)) {
          const blob = await renderPdfPage(data.id, async () => data.bytes, data.toc.pageIndex + k, { maxSide: 360, quality: 0.8 });
          tocThumbs.set(key, URL.createObjectURL(blob));
        }
        urls.push(tocThumbs.get(key));
      }
      // 古い見本のサムネイルは捨てる
      for (const [key, url] of tocThumbs) {
        if (!key.startsWith(`${data.id}:`)) {
          URL.revokeObjectURL(url);
          tocThumbs.delete(key);
        }
      }
      if (doc !== target) return;
      insert(urls.map((url, k) => tocCard(k, url, data.toc.count)));
    } catch (error) {
      console.error('目次ページの見本を作れませんでした', error);
      if (doc === target) insert([]);
    }
  }, 300);
}

/** 目次ページのカード（並べ替え・選択はできない。押すと目次・しおりの設定を開く） */
function tocCard(k, url, count = 1) {
  const li = document.createElement('li');
  li.className = 'toc-card';
  li.dataset.toc = String(k);
  li.dataset.dragKey = TOC_SLOT; // ドラッグで、ほかのページと同じように動かせる
  const thumb = document.createElement('div');
  thumb.className = 'thumb';
  const number = document.createElement('span');
  number.className = 'page-no';
  number.textContent = count > 1 ? `目次${k + 1}` : '目次';
  thumb.append(number);
  if (url) {
    const img = document.createElement('img');
    img.alt = '目次ページ';
    img.draggable = false;
    img.src = url;
    thumb.append(img);
  } else {
    const spinner = document.createElement('div');
    spinner.className = 'spinner';
    thumb.append(spinner);
  }
  const label = document.createElement('div');
  label.className = 'page-src';
  label.textContent = '目次ページ（作成時に入ります）';
  label.title = label.textContent;
  const actions = document.createElement('div');
  actions.className = 'page-actions';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn subtle toc-card-edit';
  button.dataset.action = 'edit-toc-layout';
  button.textContent = 'レイアウトを編集';
  actions.append(button);
  li.append(thumb, label, actions);
  return li;
}

/** スマホの「戻る」で閉じられる画面（カメラ・補正画面・ダイアログ）が開いていれば閉じる */
function closeOverlay() {
  // 確認のダイアログが出ていれば、「戻る」は「編集に戻る」と同じ
  if (confirmDialog.isOpen()) {
    confirmDialog.cancel();
    return true;
  }
  if (editor.isOpen()) {
    editor.requestClose();
    return true;
  }
  if (signatureDialog.isOpen()) {
    document.querySelector('#signature-dialog').close();
    return true;
  }
  if (annotator.isOpen()) {
    annotator.requestClose();
    return true;
  }
  if (cropper.isOpen()) {
    cropper.requestClose();
    return true;
  }
  if (camera.isOpen()) {
    camera.finish();
    return true;
  }
  for (const dialog of document.querySelectorAll('dialog[open]')) {
    if (dialog.open) {
      dialog.close();
      return true;
    }
  }
  return false;
}

const stepHistory = createStepHistory({
  onNavigate: (step) => {
    setStep(step);
    saveStateSoon();
  },
  closeOverlay,
});

// ---- 操作の受け付け ----

function onAction(action) {
  switch (action) {
    case 'camera':
      camera.open();
      break;
    case 'os-camera':
      els.inputCamera.click();
      break;
    case 'pick-photos':
      els.inputPhotos.click();
      break;
    case 'pick-files':
      els.inputFiles.click();
      break;
    case 'clear':
    case 'restart':
      restart();
      break;
    case 'undo':
      undo();
      break;
    case 'toggle-export':
      toggleExportSettings();
      break;
    case 'redo':
      redo();
      break;
    case 'go-confirm':
      goToStep('confirm');
      break;
    case 'go-save':
      goToStep('save');
      break;
    case 'back-to-confirm':
      goToStep('confirm');
      break;
    case 'export':
      createPdf();
      break;
    case 'download-again':
      downloadAgain();
      break;
    case 'close-result':
      els.resultDialog.close();
      break;
    case 'new-document':
      restart('新しく作り始めます');
      break;
    case 'select-all':
      selectAllToggle();
      break;
    case 'rotate-selected':
      if (selected.size > 0) update(rotatePages(doc, selectedIds(), 90), '回転');
      break;
    case 'delete-selected':
      deletePages(selectedIds());
      break;
    case 'open-cropper':
      openCropper();
      break;
    case 'open-layout':
      layoutDialog.open();
      break;
    case 'open-ocr':
      ocrDialog.open();
      break;
    case 'open-protect':
      protectDialog.open();
      break;
    case 'open-properties':
      propertiesDialog.open();
      break;
    case 'insert-blank':
      insertBlank();
      break;
    case 'open-annotator':
      openAnnotator();
      break;
    case 'open-forms':
      formsDialog.open();
      break;
    case 'open-marks':
      marksDialog.open();
      break;
    case 'open-toc':
      tocDialog.open();
      break;
    case 'edit-toc-layout':
      tocDialog.open();
      break;
    case 'document-selected':
      toggleDocumentMode(selectedIds());
      break;
    case 'open-extract':
      tools.open('extract');
      break;
    case 'open-split':
      tools.open('split');
      break;
    case 'open-images':
      tools.open('images');
      break;
    case 'apply-update':
      applyUpdate();
      break;
    case 'install':
      startInstall();
      break;
    case 'close-install':
      els.installDialog.close();
      break;
  }
}

// ---- ページの［…］メニュー（複製・しおり作成） ----

const cardMenu = document.querySelector('#card-menu');
let cardMenuPage = null;

function openCardMenu(pageId) {
  const button = els.grid.querySelector(`[data-id="${CSS.escape(pageId)}"] [data-op="more"]`);
  if (!button) return;
  if (!cardMenu.hidden && cardMenuPage === pageId) {
    closeCardMenu();
    return;
  }
  cardMenuPage = pageId;
  // すでに見出し（しおり）があるページは「しおり編集」
  const hasHeading = Boolean(doc.pages.find((p) => p.id === pageId)?.headings?.length);
  cardMenu.querySelector('#card-menu-heading').textContent = hasHeading ? 'しおり編集' : 'しおり作成';
  cardMenu.hidden = false;
  // ボタンのすぐ上（入りきらなければ下）に出す
  const rect = button.getBoundingClientRect();
  const menu = cardMenu.getBoundingClientRect();
  const left = Math.min(Math.max(8, rect.left + rect.width / 2 - menu.width / 2), window.innerWidth - menu.width - 8);
  const top = rect.top - menu.height - 6 >= 8 ? rect.top - menu.height - 6 : rect.bottom + 6;
  // 画面をスクロールしても、ボタンと一緒に動くように、ページ全体の座標で置く
  cardMenu.style.left = `${left + window.scrollX}px`;
  cardMenu.style.top = `${top + window.scrollY}px`;
  button.setAttribute('aria-expanded', 'true');
  cardMenu.querySelector('button').focus();
}

function closeCardMenu() {
  if (cardMenu.hidden) return;
  cardMenu.hidden = true;
  for (const b of els.grid.querySelectorAll('[data-op="more"][aria-expanded]')) b.removeAttribute('aria-expanded');
  cardMenuPage = null;
}

cardMenu.addEventListener('click', (event) => {
  const item = event.target.closest('[data-menu]')?.dataset.menu;
  const pageId = cardMenuPage;
  closeCardMenu();
  if (!item || !doc.pages.some((p) => p.id === pageId)) return;
  if (item === 'duplicate') {
    const { doc: next, newIds } = duplicatePages(doc, [pageId]);
    update(next, '複製');
    const index = doc.pages.findIndex((p) => p.id === newIds[0]);
    toast(`${index + 1}番目に複製しました`);
  } else if (item === 'heading') openHeadingDialog(pageId);
});
document.addEventListener('pointerdown', (event) => {
  if (!cardMenu.hidden && !event.target.closest('#card-menu, [data-op="more"]')) closeCardMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !cardMenu.hidden) {
    const pageId = cardMenuPage;
    closeCardMenu();
    els.grid.querySelector(`[data-id="${CSS.escape(pageId)}"] [data-op="more"]`)?.focus();
    event.stopPropagation();
  }
}, true);
window.addEventListener('resize', closeCardMenu);

const headingDialog = createHeadingDialog({
  hasTocPage: () => normalizeToc(doc.toc).page.enabled,
  onApply: (pageId, heading, backLink) => {
    const page = doc.pages.find((p) => p.id === pageId);
    if (!page) return;
    // 1つ目の見出しを置き換える（2つ以上付いているページは、2つ目からはそのまま）
    const rest = (page.headings ?? []).slice(1);
    let next = setHeadings(doc, { [pageId]: heading ? [heading, ...rest] : rest });
    next = setBackLink(next, pageId, backLink);
    update(next, '見出し');
    if (!heading) {
      toast('しおり（見出し）を削除しました');
      return;
    }
    if (normalizeToc(doc.toc).page.enabled) toast(`見出し「${heading.title}」を付けました（目次ページに入ります）`);
    else {
      // 目次ページがまだなければ、作る画面に入る（目次ページを作る、にチェックを入れて開く）
      toast(`見出し「${heading.title}」を付けました。目次ページも作るときは、レイアウトを決めて「作成」を押してください`);
      tocDialog.open();
    }
  },
});

/** 見出しの候補：ページの題名らしい文字（PDFのページ）、読み取った文字の最初の行（文字認識したページ） */
async function guessHeading(page) {
  if (page.content.type === 'pdf') {
    const text = await pdfPageTitleGuess(page.content.sourceId, () => store.bytes(page.content.sourceId), page.content.pageIndex);
    if (text) return text;
  }
  return page.ocr?.lines?.[0]?.text?.trim().slice(0, 80) ?? '';
}

function openHeadingDialog(pageId) {
  const index = doc.pages.findIndex((p) => p.id === pageId);
  if (index < 0) return;
  const page = doc.pages[index];
  headingDialog.open(page, index, () => guessHeading(page));
}

function onPageOp(op, pageId) {
  const index = doc.pages.findIndex((p) => p.id === pageId);
  if (index < 0) return;
  switch (op) {
    case 'rotate':
      update(rotatePages(doc, [pageId], 90), '回転');
      break;
    case 'more':
      openCardMenu(pageId);
      return;
    case 'delete':
      deletePages([pageId]);
      break;
    case 'select':
      selectByClick(pageId);
      return;
    case 'perspective':
      openEditor(pageId);
      return;
    default:
      return;
  }
  // 描き直したあとも、同じページの同じボタンに操作の位置を残す
  const button = els.grid.querySelector(`[data-id="${CSS.escape(pageId)}"] [data-op="${op}"]`);
  if (button && !button.disabled) button.focus();
}

document.addEventListener('click', (event) => {
  // 手順（①②③）のボタン。body にも data-step があるので、#steps の中だけを見る
  const stepTarget = event.target.closest('#steps [data-step]');
  if (stepTarget) {
    if (!stepTarget.disabled) goToStep(stepTarget.dataset.step);
    return;
  }
  if (event.target.closest('#toast-action')) {
    const run = toastActionRun;
    hideToast();
    run?.();
    return;
  }
  const actionTarget = event.target.closest('[data-action]');
  if (actionTarget) {
    onAction(actionTarget.dataset.action);
    return;
  }
  const modeTarget = event.target.closest('[data-mode]');
  if (modeTarget) {
    saveMode(modeTarget.dataset.mode);
    applyMode(modeTarget.dataset.mode);
    return;
  }
  const opTarget = event.target.closest('[data-op]');
  if (opTarget) onPageOp(opTarget.dataset.op, opTarget.closest('[data-id]').dataset.id);
});

// 選んだページのうちの1枚をドラッグしたときは、選んだページをまとめて動かす。
// 目次ページのカードも並びに入っているので、ページと目次ページの場所をまとめて決める
enableDragReorder(els.grid, (key, insertBefore, keys) => {
  if (key === TOC_SLOT) {
    update(arrangeWithToc(doc, reorderKeys(keys, [TOC_SLOT], insertBefore)), '目次ページの移動');
    const at = tocInsertIndex(normalizeToc(doc.toc).page, doc.pages.map((p) => p.id));
    toast(at === 0 ? '目次ページを最初に移動しました' : `目次ページを${at}ページ目の後ろに移動しました`);
    return;
  }
  const pageId = key;
  const ids = mode === 'detail' && selected.has(pageId) && selected.size > 1 ? selectedIds() : [pageId];
  if (keys.includes(TOC_SLOT)) update(arrangeWithToc(doc, reorderKeys(keys, ids, insertBefore)), '並べ替え');
  else update(movePagesBefore(doc, ids, insertBefore), '並べ替え');
  // 動かしたことがはっきり分かるよう、移動したページを光らせて、何番目になったかを知らせる
  const position = doc.pages.findIndex((p) => ids.includes(p.id)) + 1;
  for (const id of ids) els.grid.querySelector(`[data-id="${CSS.escape(id)}"]`)?.classList.add('just-moved');
  toast(ids.length > 1 ? `${ids.length}ページを${position}番目に移動しました` : `${position}番目に移動しました`);
});

/**
 * 並び（ページIDと目次ページの印）で、moving を insertBefore 番目の前に動かした並びを作る。
 * 目次ページが2枚以上あるときは、カードの数だけ印が並んでいるので、1つにまとめる。
 */
function reorderKeys(keys, moving, insertBefore) {
  const set = new Set(moving);
  const order = [
    ...keys.slice(0, insertBefore).filter((k) => !set.has(k)),
    ...moving,
    ...keys.slice(insertBefore).filter((k) => !set.has(k)),
  ];
  return order.filter((k, i) => k !== TOC_SLOT || order.indexOf(TOC_SLOT) === i);
}

// 詳細モード：ページのクリックで選ぶ、ダブルクリックで大きく見る
els.grid.addEventListener('click', (event) => {
  // 目次ページのカードの画像を押すと、プレビューを開く（リンクも試せる）。下のボタンでレイアウトを編集
  const tocCardEl = event.target.closest('.toc-card');
  if (tocCardEl) {
    if (event.target.closest('.thumb')) preview.open(`toc:${tocCardEl.dataset.toc}`);
    return;
  }
  if (mode !== 'detail' || event.target.closest('button')) return;
  const card = event.target.closest('.page-card');
  if (card) selectByClick(card.dataset.id, { shift: event.shiftKey });
});
// 詳細モード：ページのない所からマウスでドラッグすると、青い四角に入ったページをまとめて選ぶ
enableMarqueeSelect(document.body, {
  enabled: () => mode === 'detail' && doc.pages.length > 0 && !els.workspace.hidden && !editor.isOpen() && !camera.isOpen() && !annotator.isOpen() && !cropper.isOpen(),
  cards: () => [...els.grid.querySelectorAll('.page-card')],
  onSelect: (ids, { add }) => {
    selected = new Set(add ? [...selected, ...ids] : ids);
    refreshSelection();
  },
});
els.grid.addEventListener('dblclick', (event) => {
  if (mode !== 'detail' || event.target.closest('button')) return;
  const card = event.target.closest('.page-card');
  if (card) preview.open(card.dataset.id);

});
// ページ以外の場所をクリックしたら、選択を外す
els.workspace.addEventListener('click', (event) => {
  if (mode === 'detail' && selected.size > 0 && !event.target.closest('.page-card, button, input, select, label')) {
    selected.clear();
    refreshSelection();
  }
});

// キーボード操作：Ctrl/⌘+Z 元に戻す、Ctrl/⌘+Shift+Z・Ctrl+Y やり直す（両方のモード）
// 詳細モードでは、Ctrl/⌘+A すべて選択、Delete（Mac の delete キー＝Backspace も）削除、Esc 選択を外す
document.addEventListener('keydown', (event) => {
  if (document.querySelector('dialog[open]') || camera.isOpen() || editor.isOpen() || annotator.isOpen() || cropper.isOpen()) return;
  if (event.target.closest?.('input, select, textarea')) return;
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (mod && (key === 'y' || (key === 'z' && event.shiftKey))) {
    event.preventDefault();
    redo();
    return;
  }
  if (mod && key === 'z') {
    event.preventDefault();
    if (!undo()) toast('元に戻せる操作はありません');
    return;
  }
  if (mode !== 'detail') return;
  if (mod && key === 'a' && doc.pages.length > 0) {
    event.preventDefault();
    selected = new Set(doc.pages.map((p) => p.id));
    refreshSelection();
  } else if ((event.key === 'Delete' || event.key === 'Backspace') && selected.size > 0) {
    event.preventDefault();
    deletePages(selectedIds());
  } else if (event.key === 'Escape' && selected.size > 0) {
    selected.clear();
    refreshSelection();
  }
});

for (const input of [els.inputPhotos, els.inputCamera, els.inputFiles]) {
  input.addEventListener('change', () => {
    const files = [...input.files];
    input.value = ''; // 同じファイルをもう一度選べるようにする
    addFiles(files);
  });
}

for (const input of [els.fileName, els.paper, els.quality, els.compress, els.fontFix]) {
  input.addEventListener('change', saveStateSoon);
}
els.compress.addEventListener('change', render);
els.fontFix.addEventListener('change', render);

// ドラッグ＆ドロップでの追加
let dragDepth = 0;
const hasFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes('Files');
window.addEventListener('dragenter', (event) => {
  if (!hasFiles(event)) return;
  dragDepth += 1;
  els.dropOverlay.hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) els.dropOverlay.hidden = true;
});
window.addEventListener('dragover', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
window.addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  els.dropOverlay.hidden = true;
  addFiles(event.dataTransfer.files);
});

// ほかのアプリに切り替えるときは、待たずにすぐ保存する
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return;
  saveStateNow();
  // ほかのアプリに切り替えている間に、待っている更新を当てておく（戻ったときには新しいバージョン）
  if (updater.ready && canReloadNow()) applyUpdate();
});
window.addEventListener('pagehide', () => {
  saveStateNow();
  // パスワードは端末に保存しないので、読み込み直すと消える。次に開いたときに、そのことを知らせる
  if (exportPassword) setSessionFlag(PASSWORD_CLEARED_KEY);
});
// 戻る・進むでページがそのまま戻ってきたとき（パスワードも残っている）は、知らせない
window.addEventListener('pageshow', (event) => {
  if (event.persisted) takeSessionFlag(PASSWORD_CLEARED_KEY);
});

// ---- 自動アップデート ----

const UPDATED_KEY = 'relapdf:updated';
const PASSWORD_CLEARED_KEY = 'relapdf:password-cleared';

/**
 * 今すぐ読み込み直しても、作業のじゃまにならないか（カメラ・補正画面・ダイアログ・処理中でない）。
 * パスワードを設定している間も、自動では読み込み直さない（読み込み直すとパスワードが消えるため）
 */
function canReloadNow() {
  return (
    !exportPassword &&
    !camera.isOpen() &&
    !editor.isOpen() &&
    !annotator.isOpen() &&
    !cropper.isOpen() &&
    !document.querySelector('dialog[open]') &&
    els.busy.hidden
  );
}

const updater = setupUpdater({
  onReady: () => {
    // 作業中でなければすぐに、作業中なら案内を出して、切り替えるタイミングを選んでもらう
    // （すべて削除した直後など、ページがなくても「元に戻す」ができるうちは作業中とみなす）
    const idle = doc.pages.length === 0 && past.length === 0;
    if (canReloadNow() && (idle || document.hidden)) applyUpdate();
    else els.updateBanner.hidden = false;
  },
  beforeReload: async () => {
    await saveStateNow();
    setSessionFlag(UPDATED_KEY);
  },
});

function setSessionFlag(key) {
  try {
    sessionStorage.setItem(key, '1');
  } catch {
    // 保存できなくても動きには困らない（お知らせが出ないだけ）
  }
}

/** 印が付いていたら外して true を返す（一度だけ） */
function takeSessionFlag(key) {
  try {
    const flag = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    return flag === '1';
  } catch {
    return false;
  }
}

function applyUpdate() {
  els.updateBanner.hidden = true;
  showBusy('新しいバージョンに更新中…');
  updater.apply();
}


// ---- ホーム画面への追加 ----

const install = setupInstall(showInstallButtons);

function showInstallButtons(method) {
  for (const button of els.installButtons) button.hidden = !(method === 'prompt' || method === 'ios');
}

async function startInstall() {
  if (install.method === 'prompt') {
    const outcome = await install.prompt();
    if (outcome === 'accepted') toast('ホーム画面に追加しました');
  } else {
    els.installDialog.showModal();
  }
}

// ---- 起動 ----

els.version.textContent = `RelaPDF v${APP_VERSION}`;
window.addEventListener('resize', placeVersion);

await restoreState();
stepHistory.seed(currentStep());
historyReady = true;
applyMode(mode);
showInstallButtons(install.method);

knownSources = new Set(Object.keys(doc.sources));
const updated = takeSessionFlag(UPDATED_KEY);
if (takeSessionFlag(PASSWORD_CLEARED_KEY)) {
  // パスワードは端末に保存しないので、読み込み直すと外れる。気づかずにパスワードなしのPDFを作らないよう、はっきり知らせる
  toast(
    `${updated ? '新しいバージョンに更新したため、' : '読み込み直したため、'}設定したパスワードが外れました。PDFを作成する前に、もう一度設定してください`,
    'error',
    { duration: 10_000, action: { label: '設定する', run: () => protectDialog.open() } },
  );
} else if (updated) toast(`最新版（v${APP_VERSION}）に更新しました`);
else if (doc.pages.length > 0) toast('前回の続きから再開しました');

// 画面テストから状態を確かめるための入り口（アプリの動作には使わない）
window.__relapdf = { getDoc: () => doc, flushSave: () => saveStateNow(), checkForUpdate: () => updater.check() };
