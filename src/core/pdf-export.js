// ページリスト → PDF の書き出し、PDFの読み込み確認（Core層）
//
// pdf-lib を使う。ブラウザでもNode.jsでも同じファイルを読み込めるよう、vendor/ の同梱版を相対パスで読む。
// 画像の加工（縮小・4点補正・色補正）はブラウザ側で行い、出来上がった画像だけを受け取る。

import {
  PDFDocument,
  PDFName,
  TextRenderingMode,
  beginText,
  degrees,
  endText,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  rotateAndSkewTextDegreesAndTranslate,
  setCharacterSqueeze,
  setFontAndSize,
  setTextRenderingMode,
  showText,
} from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import { imagePageLayout } from './layout.js';
import { hasMarks, marksForPage, normalizeMarks, toPageSpace } from './marks.js';
import { compressImages } from './compress.js';
import { fillAndFlatten, readFormFields } from './forms.js';
import { annotationItems, eraseRegions, fontKeyOf, inEraseRegion } from './annotations.js';
import { eraseOnPage, viewRectToPageRect } from './content-erase.js';
import { embedMissingFonts, pagesWithMissingFonts } from './missing-fonts.js';
import { cropToPageBox, hasLayout, normalizeLayout, planSheets } from './imposition.js';
import { normalizeRotation } from './page-list.js';
import { countLinks, finishLinks, addLink, prepareLinks, readLinks, readOutline, writeOutline } from './pdf-outline.js';
import { backLinkLayout, layoutTocPages, mergeOutlineEntries, normalizeToc, outlineTree, pageLabel, tocInsertIndex } from './outline.js';

export const APP_NAME = 'RelaPDF';

/** パスワード付き（暗号化された）PDFを読み込もうとしたときのエラー */
export class EncryptedPdfError extends Error {
  constructor() {
    super('パスワード付きのPDFは、今はまだ使えません');
    this.name = 'EncryptedPdfError';
  }
}

/**
 * 暗号化の情報（/Encrypt）がそろっているか。そろっていれば、パスワードを聞いて開ける見込みがある。
 * そろっていなければ、ファイルが壊れている。
 */
export async function hasValidEncryption(bytes) {
  try {
    const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    const encrypt = pdf.context.lookup(pdf.context.trailerInfo.Encrypt);
    if (!encrypt?.get) return false;
    return ['Filter', 'O', 'U', 'R'].every((key) => encrypt.get(PDFName.of(key)) !== undefined);
  } catch {
    return false;
  }
}

/** PDFとして読めなかったときのエラー */
export class InvalidPdfError extends Error {
  constructor(cause) {
    super('PDFを読み込めませんでした。ファイルが壊れているか、PDFではない可能性があります');
    this.name = 'InvalidPdfError';
    this.cause = cause;
  }
}

/**
 * PDFを読み込めるか確かめ、ページ数を返す。
 * 書き出しに使う pdf-lib で読めるかどうかを、読み込んだ時点で確かめておくため。
 */
export async function inspectPdf(bytes) {
  const pdf = await loadPdf(bytes);
  let formFieldCount = 0;
  try {
    formFieldCount = readFormFields(pdf).length;
  } catch (error) {
    // 入力欄が壊れていても、ページを使うことはできる
    console.warn('PDFの入力欄を読み取れませんでした', error);
  }
  // 元のしおり・リンクの数（目次・しおりの画面で見せる）
  let outlineCount = 0;
  let linkCount = 0;
  try {
    outlineCount = readOutline(pdf).length;
    linkCount = countLinks(pdf);
  } catch (error) {
    console.warn('PDFのしおり・リンクを読み取れませんでした', error);
  }
  // 文字の形が入っていない日本語の文字があるページ（書き出すときに形を入れる・絵にする）
  let missingFontPages = [];
  try {
    missingFontPages = pagesWithMissingFonts(pdf);
  } catch (error) {
    console.warn('PDFのフォントを調べられませんでした', error);
  }
  return { pageCount: pdf.getPageCount(), formFieldCount, outlineCount, linkCount, missingFontPages };
}

/**
 * ページリストをPDFにする。
 * @param {object} doc ページリスト
 * @param {object} options
 * @param {(sourceId: string) => Promise<Uint8Array>} options.getSourceBytes PDFの元データの中身を返す
 * @param {(page: object) => Promise<{bytes: Uint8Array, format: 'jpeg'|'png', width: number, height: number, pageSize?: {width: number, height: number}}>} options.getImage
 *   画像ページの、加工済みの画像を返す。width/height は加工前の元画像の大きさ（配置の計算に使う）。
 *   pageSize があれば、用紙の設定に関係なくその大きさ（ポイント）のページにして、画像をいっぱいに置く（墨消しで画像にしたページ）
 * @param {'a4'|'image'} [options.paper] 写真を置く用紙
 * @param {string} [options.title] PDFのタイトル
 * @param {Date} [options.date] 作成日時
 * @param {(key?: string) => Promise<{bytes: Uint8Array, fontkit: object, subset?: boolean}>} [options.getFont]
 *   文字に使うフォント。key はフォントの種類（annotations.js の fontKeyOf。省略するとゴシック）
 *   書き込み（doc.marks）に使う日本語フォントと fontkit を返す。書き込みがあるときだけ呼ぶ
 * @param {{ level: 'standard'|'strong', recompressJpeg: Function, onResult?: (result: object) => void }} [options.compress]
 *   読み込んだPDFの中の画像を縮小し直す（compress.js）。写真のページは画質の設定で縮小済みなので対象外
 * @param {{ getCMap: (name: string) => Promise<Uint8Array>, onResult?: (result: object) => void }} [options.fixFonts]
 *   文字の形が入っていない日本語の文字に、明朝・ゴシックの形を入れる（getFont('mincho'|'gothic') を使う）
 * @param {(sourceId: string) => Promise<{bytes: Uint8Array, format: 'png'|'jpeg'}>} [options.getAnnotationImage]
 *   注釈の画像（署名・印鑑）の中身を返す。画像の注釈があるときだけ呼ぶ
 * @param {{ offset: number, total: number }} [options.markNumbering]
 *   書き込みのページ番号の数え方を変える（見本として一部のページだけ書き出すとき。offset は最初のページが元の何ページ目か）
 * @param {boolean} [options.showBackLinks] 目次ページがなくても「目次に戻る」の文字を書く（1ページだけの見本用。リンクは付けない）
 * @param {boolean} [options.impose] false にすると、用紙・割付の設定があっても並べ直さない（画面の見本用）
 * @param {(info: {pageIndex: number, count: number}) => void} [options.onToc]
 *   目次ページを入れたとき、出来上がったPDFの何ページ目から何ページ入れたかを知らせる（目次の見本に使う）
 * @returns {Promise<Uint8Array>}
 */
export async function exportPdf(doc, options) {
  const { getSourceBytes, getImage, getFont, getAnnotationImage, markNumbering, compress, onToc, paper = 'a4', title, date = new Date() } = options;
  // impose: false のときは、割付で並べ直さない（画面の見本用。目次のページ番号は割付したときと同じにする）
  const imposeSheets = options.impose !== false;
  if (doc.pages.length === 0) throw new Error('ページがありません');
  const toc = normalizeToc(doc.toc);

  // 書き出しの順番：ページを作る → 注釈 → トリミング → リンク・目次ページ → 用紙サイズの変換・割付 → 書き込み（ページ番号など）→ しおり
  const out = await createOutput(doc, { title, date });

  // PDFのページは元データごとにまとめてコピーする（フォントなどの共有データを重複させないため）
  // 元のしおりは、ここで「元のPDFの何ページ目か」として読み取っておく
  const { copied, outlines } = await copyPdfPages(doc, out, getSourceBytes, getFont, toc.keepOriginal);
  // この時点で out に入っているのは、読み込んだPDFのページの中身だけ（写真はまだ入れていない）
  if (compress) {
    const result = await compressImages(out, compress.level, { recompressJpeg: compress.recompressJpeg });
    compress.onResult?.(result);
  }

  const built = []; // { pdfPage, page, baseRotation, cropArea }
  for (const page of doc.pages) {
    const { content } = page;
    let pdfPage;
    let baseRotation = 0;
    // トリミングの範囲をかける場所。写真のページは、用紙の余白を除いた写真の部分（画面で写真に対して範囲を決めるため）
    let cropArea = null;

    if (content.type === 'pdf') {
      pdfPage = copied.get(page.id);
      baseRotation = pdfPage.getRotation().angle;
      out.addPage(pdfPage);
    } else if (content.type === 'image') {
      const image = await getImage(page);
      const embedded = image.format === 'png' ? await out.embedPng(image.bytes) : await out.embedJpg(image.bytes);
      if (image.pageSize) {
        pdfPage = out.addPage([image.pageSize.width, image.pageSize.height]);
        pdfPage.drawImage(embedded, { x: 0, y: 0, width: image.pageSize.width, height: image.pageSize.height });
      } else {
        const layout = imagePageLayout(image.width, image.height, paper);
        pdfPage = out.addPage([layout.pageWidth, layout.pageHeight]);
        pdfPage.drawImage(embedded, { x: layout.x, y: layout.y, width: layout.width, height: layout.height });
        cropArea = { x: layout.x, y: layout.y, width: layout.width, height: layout.height };
      }
    } else if (content.type === 'blank') {
      pdfPage = out.addPage([content.width, content.height]);
    } else {
      throw new Error(`ページの種類が不正です: ${content.type}`);
    }

    // PDFにもともと付いている回転に、ユーザーの回転を足す
    pdfPage.setRotation(degrees(normalizeRotation(baseRotation + page.rotation)));
    built.push({ pdfPage, page, baseRotation: normalizeRotation(baseRotation), cropArea });
  }

  // 日本語フォントは、PDFごとに、使うときに1回だけ埋め込む（使う文字だけ。全部入れると数MBになるため）
  const fonts = new Map();
  // フォントの種類（ゴシック・明朝・読み込んだフォント）ごとに、使うときに1回だけ埋め込む
  const fontFor = (pdf, key = 'gothic') => {
    if (!fonts.has(pdf)) fonts.set(pdf, new Map());
    const byKey = fonts.get(pdf);
    if (!byKey.has(key)) {
      byKey.set(
        key,
        (async () => {
          if (!getFont) throw new Error('文字の書き込みに使うフォントがありません');
          const { bytes, fontkit, subset = true } = await getFont(key);
          pdf.registerFontkit(fontkit);
          return pdf.embedFont(bytes, { subset });
        })(),
      );
    }
    return byKey.get(key);
  };


  // 消しゴム・文字を直した所：元からある文字・画像を、PDFの中身から消す。
  // 消せるものがなかった範囲（写真のページ・スキャンした書類など、文字が絵になっている所）は、白で塗って隠す
  const covers = new Map(); // page.id → 白で塗る範囲
  for (const { pdfPage, page, baseRotation } of built) {
    const regions = eraseRegions(page);
    if (regions.length === 0) continue;
    const box = pdfPage.getCropBox();
    const list = [];
    for (const r of regions) {
      let removed = 0;
      if (page.content.type === 'pdf') {
        const result = eraseOnPage(pdfPage, [viewRectToPageRect(r, box, baseRotation)]);
        removed = result.removedGlyphs + result.removedImages;
      }
      if (removed === 0) list.push(r);
      options.onErase?.({ pageId: page.id, id: r.id, removed });
    }
    covers.set(page.id, list);
  }

  // 文字の形が入っていない日本語の文字に、同梱のフォント（明朝・ゴシック）の形を入れる（missing-fonts.js）。
  // 代わりのフォントを持たないアプリで、本文だけが消えてしまうのを防ぐ。
  // 割付（impose）の前に行う（割付のあとは、ページの中身がフォームの中に入り、まだ書き出されていないため）
  if (options.fixFonts && built.some(({ page }) => page.content.type === 'pdf')) {
    const result = await embedMissingFonts(out, { getCMap: options.fixFonts.getCMap, getFont: (key) => getFont(key) });
    options.fixFonts.onResult?.(result);
  }

  const annotated = built.filter(({ page }) => page.annotations?.length);
  if (annotated.length > 0) await drawAnnotations(out, annotated, { loadFont: (key) => fontFor(out, key), getAnnotationImage, covers });

  // 文字認識（OCR）の結果を、見えない文字として重ねる（文字を検索・コピーできるようにする）
  // 写真のページは、読み取ったときと用紙の設定が違うと位置が合わないので、重ねない
  const recognized = built.filter(({ page }) => page.ocr?.lines.length && (page.content.type !== 'image' || page.ocr.paper === paper));
  if (recognized.length > 0) await drawOcrText(recognized, await fontFor(out));

  // トリミング：ページの見せる範囲（CropBox）を狭める
  for (const { pdfPage, page, baseRotation, cropArea } of built) {
    if (!page.crop) continue;
    const box = cropToPageBox(page.crop, cropArea ?? pdfPage.getCropBox(), baseRotation);
    pdfPage.setCropBox(box.x, box.y, box.width, box.height);
  }

  // 元のPDFの何ページ目か → 書き出したPDFの何ページ目か（同じページを何度も使っていれば、最初のもの）
  const firstIndex = new Map();
  doc.pages.forEach((page, i) => {
    const origin = page.outlineOrigin ?? page.content;
    const key = origin.type === 'pdf' ? `${origin.sourceId}:${origin.pageIndex}` : null;
    if (key && !firstIndex.has(key)) firstIndex.set(key, i);
  });
  // 元のPDFの中のリンクに、行き先のページを付け直す（行き先のページを入れていなければ、リンクを外す）
  finishLinks(
    out,
    doc.pages.map((page) =>
      page.content.type === 'pdf' ? (n) => (n == null ? null : firstIndex.get(`${page.content.sourceId}:${n}`) ?? null) : null,
    ),
  );

  // しおりの項目：自分で付けた見出しと、元のPDFのしおり
  const headings = [];
  doc.pages.forEach((page, i) => {
    for (const h of page.headings ?? []) headings.push({ title: h.title, level: h.level, pageIndex: i });
  });
  const originals = [];
  let seq = 0;
  for (const [sourceId, items] of outlines) {
    for (const item of items) {
      const pageIndex = firstIndex.get(`${sourceId}:${item.pageIndex}`);
      if (pageIndex === undefined) continue; // 行き先のページを入れていない
      // 画像にしたページ（墨消し）は、位置の座標が変わるので、ページだけを指す
      const samePage = doc.pages[pageIndex].content.type === 'pdf';
      originals.push({ ...item, pageIndex, seq: seq++, left: samePage ? item.left : null, top: samePage ? item.top : null });
    }
  }
  let entries = mergeOutlineEntries(headings, originals);

  // 目次ページ
  const layout = hasLayout(doc.layout) ? normalizeLayout(doc.layout) : null;
  let tocInfo = null;
  if (toc.page.enabled) {
    const result = await insertTocPages(out, entries, toc.page, {
      at: tocInsertIndex(toc.page, doc.pages.map((p) => p.id)),
      font: await fontFor(out),
      label: (i) => pageLabel(layout ? Math.floor(i / layout.nup) : i, hasMarks(doc.marks) ? normalizeMarks(doc.marks) : null),
    });
    if (result) ({ entries, info: tocInfo } = result);
  }

  // 「目次に戻る」リンク（目次ページがあるときだけ。見本では、文字だけ書く）
  const backPages = doc.pages.map((page, i) => ({ page, i })).filter(({ page }) => page.backLink);
  if (backPages.length && (tocInfo || options.showBackLinks)) {
    const font = await fontFor(out);
    for (const { page, i } of backPages) {
      const index = tocInfo && i >= tocInfo.pageIndex ? i + tocInfo.count : i;
      drawBackLink(out, out.getPage(index), page.backLink, font, tocInfo ? out.getPage(tocInfo.pageIndex) : null);
    }
  }

  // 用紙サイズの変換・割付：ページを新しい用紙に並べ直す（リンクとしおりの行き先も、並べ直した用紙に移す）
  let result = out;
  let destOf = (entry) => ({ page: out.getPage(entry.pageIndex), left: entry.left, top: entry.top });
  if (layout && imposeSheets) {
    const imposed = await impose(out, layout, doc, { title, date });
    result = imposed.pdf;
    destOf = (entry) => imposed.destOf(entry.pageIndex, entry);
    moveLinks(readLinks(out), imposed);
  }
  if (tocInfo) onToc?.({ pageIndex: layout && imposeSheets ? Math.floor(tocInfo.pageIndex / layout.nup) : tocInfo.pageIndex, count: tocInfo.count });

  if (hasMarks(doc.marks)) {
    await drawMarks(result, normalizeMarks(doc.marks), { loadFont: () => fontFor(result), date, numbering: markNumbering });
  }

  // しおり
  const withDest = (nodes) => nodes.map((node) => ({ ...node, dest: destOf(node.entry), children: withDest(node.children) }));
  writeOutline(result, withDest(outlineTree(entries)));
  return result.save();
}

/**
 * 目次ページを作って入れる。目次に入れる見出しがなければ何もしない（null を返す）。
 * @returns {Promise<{entries: Array, info: {pageIndex: number, count: number}} | null>}
 *   entries は、目次ページを入れたあとのページ番号にずらし、目次ページ自体も加えたしおりの項目
 */
async function insertTocPages(out, entries, settings, { at, font, label }) {
  const listed = entries.filter((e) => e.level <= settings.depth);
  if (listed.length === 0) return null;
  const measure = (text, size) => font.widthOfTextAtSize(text, size);
  // 目次ページの大きさは、最初のページを画面で見たときの大きさにそろえる
  const first = viewOf(out.getPage(0));
  const size = { width: first.width, height: first.height };
  // 目次ページの数は、見出しの数だけで決まる（ページ番号の文字には関係ない）
  const count = layoutTocPages(
    listed.map((e) => ({ ...e, label: '' })),
    { ...size, page: settings, measure },
  ).length;
  const shift = (e) => ({ ...e, pageIndex: e.pageIndex >= at ? e.pageIndex + count : e.pageIndex });
  const moved = entries.map(shift);
  const shown = moved.filter((e) => e.level <= settings.depth);
  const pages = layoutTocPages(
    shown.map((e) => ({ ...e, label: label(e.pageIndex) })),
    { ...size, page: settings, measure },
  );
  const tocPages = pages.map((_, k) => out.insertPage(at + k, [size.width, size.height]));
  pages.forEach(({ items, links }, k) => {
    drawTocItems(tocPages[k], items, font);
    for (const link of links) {
      const target = shown[link.entry];
      addLink(out, tocPages[k], link, { page: out.getPage(target.pageIndex), left: target.left, top: target.top });
    }
  });
  // しおりに、目次ページ自体も入れる
  const tocEntry = { title: settings.title.trim() || '目次', level: 1, pageIndex: at, original: false, left: null, top: null };
  const index = moved.findIndex((e) => e.pageIndex >= at);
  const next = [...moved];
  next.splice(index < 0 ? next.length : index, 0, tocEntry);
  return { entries: next, info: { pageIndex: at, count } };
}

/**
 * 「目次に戻る」の文字を書き、押すと目次ページへ移るリンクを付ける（toc がなければ文字だけ）。
 * 位置は画面で見たときの向きで決め、回転したページでは回転前の座標に戻す。
 */
function drawBackLink(out, pdfPage, backLink, font, toc) {
  const view = viewOf(pdfPage);
  const layout = backLinkLayout(backLink, { ...view, measure: (text, size) => font.widthOfTextAtSize(text, size) });
  const color = [0.1, 0.35, 0.8];
  const { text, underline, rect } = layout;
  drawItems(
    pdfPage,
    [
      { type: 'text', text: text.text, x: text.x, y: text.y, size: text.size, angle: 0, color, opacity: 1 },
      { type: 'line', x1: underline.x1, y1: underline.y, x2: underline.x2, y2: underline.y, width: underline.width, color, opacity: 1 },
    ],
    { font },
  );
  if (!toc) return;
  const a = toPageSpace(view.rotation, view.box, rect.x, rect.y);
  const b = toPageSpace(view.rotation, view.box, rect.x + rect.width, rect.y + rect.height);
  const box = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
  addLink(out, pdfPage, box, { page: toc });
}

/** 目次ページに、文字・四角形・線・丸を描く（目次ページは回転させないので、そのままの座標で描く） */
function drawTocItems(page, items, font) {
  for (const item of items) {
    const color = rgb(...item.color);
    if (item.type === 'text') page.drawText(item.text, { x: item.x, y: item.y, size: item.size, font, color });
    else if (item.type === 'rect') page.drawRectangle({ x: item.x, y: item.y, width: item.width, height: item.height, color });
    else if (item.type === 'circle') page.drawEllipse({ x: item.cx, y: item.cy, xScale: item.r, yScale: item.r, color });
    else if (item.type === 'line') {
      page.drawLine({
        start: { x: item.x1, y: item.y1 },
        end: { x: item.x2, y: item.y2 },
        thickness: item.width,
        color,
        dashArray: item.dash,
        lineCap: item.dash ? 1 : 0,
      });
    }
  }
}

/** ページを画面で見たときの大きさ（回転・トリミングをかけたあと） */
function viewOf(pdfPage) {
  const rotation = normalizeRotation(pdfPage.getRotation().angle);
  const box = pdfPage.getCropBox();
  const sideways = rotation === 90 || rotation === 270;
  return { width: sideways ? box.height : box.width, height: sideways ? box.width : box.height, rotation, box };
}

/** 割付で並べ直した用紙に、元のページのリンクを付け直す */
function moveLinks(linksByPage, imposed) {
  linksByPage.forEach((links, i) => {
    for (const link of links) {
      const [x1, y1, x2, y2] = link.rect;
      const a = imposed.toSheet(i, x1, y1);
      const b = imposed.toSheet(i, x2, y2);
      if (!a || !b) continue;
      const rect = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
      const sheet = imposed.pdf.getPage(a.sheet);
      if (link.uri) addLink(imposed.pdf, sheet, rect, { uri: link.uri });
      else addLink(imposed.pdf, sheet, rect, imposed.destOf(link.target.pageIndex, link.target));
    }
  });
}

/** 書き出すPDFを作り、作成日やプロパティを入れる */
async function createOutput(doc, { title, date }) {
  // updateMetadata: false にしないと、保存時に作成者などが pdf-lib の名前で上書きされる
  const out = await PDFDocument.create({ updateMetadata: false });
  out.setProducer(APP_NAME);
  out.setCreator(APP_NAME);
  out.setCreationDate(date);
  out.setModificationDate(date);
  // プロパティ（設定されていれば、ファイル名から付けたタイトルより優先する）
  const props = doc.properties ?? {};
  if (props.title || title) out.setTitle(props.title || title);
  if (props.author) out.setAuthor(props.author);
  if (props.subject) out.setSubject(props.subject);
  if (props.keywords) out.setKeywords(props.keywords.split(/[,、，]\s*/).filter(Boolean));
  return out;
}

/**
 * ページを、新しい用紙に並べ直したPDFを作る（用紙サイズの変換・割付。imposition.js）。
 * 元のページは、画面で見たときの向き（回転をかけた向き）で置く。
 * @returns {Promise<{pdf: PDFDocument, toSheet: Function, destOf: Function}>}
 *   toSheet(i, x, y)：元の i ページ目の座標を、用紙の座標にする（{sheet, x, y}）
 *   destOf(i, {left, top})：元の i ページ目への行き先を、用紙への行き先にする（リンク・しおり用）
 */
async function impose(out, layout, doc, meta) {
  // 画像やフォントは、保存するときに初めて書き込まれる。ページを写す前に書き込んでおかないと、写したページから抜け落ちる
  await out.flush();
  const sheetsPdf = await createOutput(doc, meta);
  const pages = out.getPages();
  const views = pages.map(viewOf);
  const embedded = await sheetsPdf.embedPages(
    pages,
    views.map(({ box }) => ({ left: box.x, bottom: box.y, right: box.x + box.width, top: box.y + box.height })),
  );
  const placements = []; // 元のページごとに、どの用紙のどこに置いたか
  planSheets(views, layout).forEach((sheet, sheetIndex) => {
    const page = sheetsPdf.addPage([sheet.width, sheet.height]);
    for (const cell of sheet.cells) {
      const { box, rotation } = views[cell.index];
      const w = box.width * cell.scale; // 回転前の大きさ
      const h = box.height * cell.scale;
      // 右に回して置くと、左下の角がずれるので、その分だけ動かす
      let { x, y } = cell;
      if (rotation === 90) y += w;
      else if (rotation === 180) (x += w), (y += h);
      else if (rotation === 270) x += h;
      page.drawPage(embedded[cell.index], { x, y, xScale: cell.scale, yScale: cell.scale, rotate: degrees(-rotation) });
      placements[cell.index] = { sheet: sheetIndex, x, y, scale: cell.scale, rotation, box, cell };
      if (layout.border) {
        page.drawRectangle({ x: cell.x, y: cell.y, width: cell.width, height: cell.height, borderColor: rgb(0.6, 0.6, 0.6), borderWidth: 0.5 });
      }
    }
  });
  const toSheet = (i, px, py) => {
    const p = placements[i];
    if (!p) return null;
    // 元のページの座標 → 写した範囲の左下を原点に → 縮小 → 左に回す（-rotation 度）→ 置いた位置へ
    const qx = (px - p.box.x) * p.scale;
    const qy = (py - p.box.y) * p.scale;
    const rad = (-p.rotation * Math.PI) / 180;
    const cos = Math.round(Math.cos(rad));
    const sin = Math.round(Math.sin(rad));
    return { sheet: p.sheet, x: p.x + qx * cos - qy * sin, y: p.y + qx * sin + qy * cos };
  };
  const destOf = (i, { left = null, top = null } = {}) => {
    const p = placements[i];
    const page = sheetsPdf.getPage(p.sheet);
    // 位置が決まっていて、回転していないページなら、その位置へ。そうでなければ、置いた枠の左上へ
    if (top != null && p.rotation === 0) {
      const q = toSheet(i, left ?? p.box.x, top);
      return { page, left: null, top: q.y };
    }
    return { page, left: null, top: p.cell.y + p.cell.height };
  };
  return { pdf: sheetsPdf, toSheet, destOf };
}

/** 注釈（文字・図形・署名や印鑑の画像）を描く */
async function drawAnnotations(out, annotated, { loadFont, getAnnotationImage, covers }) {
  // 使っているフォントの種類ごとに埋め込む
  const fontsByKey = new Map();
  for (const { page } of annotated) {
    for (const a of page.annotations) {
      if (a.type !== 'text' || !a.text.trim()) continue;
      const key = fontKeyOf(a);
      if (!fontsByKey.has(key)) fontsByKey.set(key, await loadFont(key));
    }
  }
  const font = fontsByKey.get('gothic') ?? fontsByKey.values().next().value ?? null;
  const images = new Map(); // sourceId → 埋め込んだ画像（同じ画像は1回だけ埋め込む）
  for (const { pdfPage, page, baseRotation } of annotated) {
    for (const a of page.annotations) {
      if (a.type !== 'image' || images.has(a.sourceId)) continue;
      if (!getAnnotationImage) throw new Error('注釈の画像がありません');
      const image = await getAnnotationImage(a.sourceId);
      images.set(a.sourceId, image.format === 'png' ? await out.embedPng(image.bytes) : await out.embedJpg(image.bytes));
    }
    // 注釈の座標の基準：PDFにもともと付いている回転をかけたページ（ユーザーの回転をかける前）
    const box = pdfPage.getCropBox();
    const sideways = baseRotation === 90 || baseRotation === 270;
    const frame = {
      width: sideways ? box.height : box.width,
      height: sideways ? box.width : box.height,
      rotation: page.rotation,
      measure: font ? (text, size, key) => (fontsByKey.get(key) ?? font).widthOfTextAtSize(text, size) : null,
      covers: covers.get(page.id) ?? [],
    };
    drawItems(pdfPage, annotationItems(page.annotations, frame), { font, fonts: fontsByKey, images });
  }
}

/** 文字認識の結果を、見えない文字（描かないが、検索・コピーできる）としてページに重ねる */
async function drawOcrText(recognized, font) {
  for (const { pdfPage, page, baseRotation } of recognized) {
    const box = pdfPage.getCropBox();
    const sideways = baseRotation === 90 || baseRotation === 270;
    const frame = { width: sideways ? box.height : box.width, height: sideways ? box.width : box.height, rotation: page.rotation };
    // 消しゴムで消した所の文字は重ねない
    const regions = eraseRegions(page);
    const lines = page.ocr.lines.filter((line) => !inEraseRegion(regions, line.x + line.w / 2, line.y + line.h / 2));
    if (lines.length === 0) continue;
    // 1行ずつ、行の高さを文字の大きさにした「文字の注釈」として位置を求める
    const texts = lines.map((line, i) => ({
      id: `ocr${i}`,
      type: 'text',
      x: line.x,
      y: line.y,
      text: line.text,
      size: Math.min(0.5, (line.h * frame.height) / frame.width),
      color: 'black',
    }));
    const items = annotationItems(texts, frame);
    items.forEach((item, i) => {
      // 文字の幅を、読み取った行の幅にそろえる（検索で見つけた文字の位置が、絵の文字と合うように）
      const width = font.widthOfTextAtSize(item.text, item.size);
      const target = lines[i].w * frame.width;
      item.squeeze = width > 0 ? (target / width) * 100 : 100;
      item.invisible = true;
    });
    drawItems(pdfPage, items, { font });
  }
}

/** すべてのページに、書き込み（ページ番号など）をする */
async function drawMarks(out, marks, { loadFont, date, numbering }) {
  const font = await loadFont();
  const measure = (text, size) => font.widthOfTextAtSize(text, size);
  const pages = out.getPages();
  const offset = numbering?.offset ?? 0;
  const total = numbering?.total ?? pages.length;
  pages.forEach((pdfPage, i) => {
    const rotation = normalizeRotation(pdfPage.getRotation().angle);
    const box = pdfPage.getCropBox();
    const sideways = rotation === 90 || rotation === 270;
    const view = { width: sideways ? box.height : box.width, height: sideways ? box.width : box.height };
    drawItems(pdfPage, marksForPage(marks, { ...view, index: offset + i, total, date, measure }), { font });
  });
}

/** ページごとに、見えない文字に使うフォントの名前（同じページで何度も登録しないため） */
const fontKeys = new WeakMap();

/**
 * 画面で見たときの向きの座標（ポイント・左下が原点）で表した内容を、ページに描く。
 * 回転したページでは、回転前の座標に戻して、文字や図形も一緒に回す（marks.js の toPageSpace）。
 */
function drawItems(pdfPage, items, { font, fonts, images }) {
  const rotation = normalizeRotation(pdfPage.getRotation().angle);
  const box = pdfPage.getCropBox();
  const place = (x, y) => toPageSpace(rotation, box, x, y);
  for (const item of items) {
    const color = item.color ? rgb(...item.color) : undefined;
    if (item.type === 'line') {
      const a = place(item.x1, item.y1);
      const b = place(item.x2, item.y2);
      pdfPage.drawLine({ start: { x: a.x, y: a.y }, end: { x: b.x, y: b.y }, thickness: item.width, color, opacity: item.opacity, lineCap: 1 });
      continue;
    }
    if (item.type === 'ellipse') {
      const c = place(item.cx, item.cy);
      pdfPage.drawEllipse({
        x: c.x,
        y: c.y,
        xScale: item.rx,
        yScale: item.ry,
        rotate: degrees(normalizeRotation(c.angle + item.angle)),
        borderColor: color,
        borderWidth: item.borderWidth,
        borderOpacity: item.opacity,
      });
      continue;
    }
    const p = place(item.x, item.y);
    const rotate = degrees(normalizeRotation(p.angle + item.angle));
    if (item.type === 'text' && item.invisible) {
      // 見えない文字（文字の描き方「描かない」）。pdf-lib の drawText では指定できないので、命令を直接書く
      if (!fontKeys.has(pdfPage)) fontKeys.set(pdfPage, pdfPage.node.newFontDictionary(font.name, font.ref));
      const key = fontKeys.get(pdfPage);
      pdfPage.pushOperators(
        pushGraphicsState(),
        beginText(),
        setFontAndSize(key, item.size),
        setTextRenderingMode(TextRenderingMode.Invisible),
        setCharacterSqueeze(item.squeeze ?? 100),
        rotateAndSkewTextDegreesAndTranslate(normalizeRotation(p.angle + item.angle), 0, 0, p.x, p.y),
        showText(font.encodeText(item.text)),
        endText(),
        popGraphicsState(),
      );
    } else if (item.type === 'text') {
      pdfPage.drawText(item.text, { x: p.x, y: p.y, size: item.size, font: fonts?.get(item.font) ?? font, color, opacity: item.opacity, rotate });
    } else if (item.type === 'image') {
      pdfPage.drawImage(images.get(item.sourceId), { x: p.x, y: p.y, width: item.width, height: item.height, rotate });
    } else if (item.fill) {
      pdfPage.drawRectangle({ x: p.x, y: p.y, width: item.width, height: item.height, color, opacity: item.opacity, rotate });
    } else {
      pdfPage.drawRectangle({
        x: p.x,
        y: p.y,
        width: item.width,
        height: item.height,
        borderColor: color,
        borderWidth: item.borderWidth,
        borderOpacity: item.opacity,
        rotate,
      });
    }
  }
}

/**
 * PDFのページを、元データごとにまとめてコピーする。
 * 元のしおりも読み取る（keepOriginal のとき。並びに出てくる順）。リンクは、コピーする前に行き先をしるしておく（pdf-outline.js）。
 * @returns {Promise<{copied: Map<string, PDFPage>, outlines: Map<string, Array>}>}
 */
async function copyPdfPages(doc, out, getSourceBytes, getFont, keepOriginal) {
  const bySource = new Map();
  const origins = new Set(); // しおりを読むPDF（墨消しで画像にしたページの、元のPDFも）
  for (const page of doc.pages) {
    const origin = page.outlineOrigin ?? page.content;
    if (origin.type === 'pdf') origins.add(origin.sourceId);
    if (page.content.type !== 'pdf') continue;
    const list = bySource.get(page.content.sourceId) ?? [];
    list.push(page);
    bySource.set(page.content.sourceId, list);
  }

  const outlines = new Map();
  const readOriginal = (sourceId, src) => {
    if (!keepOriginal) return;
    try {
      outlines.set(sourceId, readOutline(src));
    } catch (error) {
      console.warn('PDFのしおりを読み取れませんでした', error);
    }
  };
  for (const sourceId of origins) {
    if (!bySource.has(sourceId)) {
      if (keepOriginal) readOriginal(sourceId, await loadPdf(await getSourceBytes(sourceId)));
    } else outlines.set(sourceId, []); // 並びの順番を保つため、先に場所を取っておく
  }

  const copied = new Map();
  for (const [sourceId, pages] of bySource) {
    const src = await loadPdf(await getSourceBytes(sourceId));
    readOriginal(sourceId, src);
    try {
      prepareLinks(
        src,
        pages.map((p) => p.content.pageIndex),
        keepOriginal,
      );
    } catch (error) {
      console.warn('PDFのリンクを読み取れませんでした', error);
    }
    // フォーム入力があれば、入力欄に値を入れて平坦化してからコピーする（forms.js）
    const values = doc.forms?.[sourceId];
    if (values && Object.keys(values).length > 0) {
      if (!getFont) throw new Error('フォーム入力に使うフォントがありません');
      const { bytes, fontkit } = await getFont();
      src.registerFontkit(fontkit);
      fillAndFlatten(src, values, await src.embedFont(bytes, { subset: true }));
    }
    const result = await out.copyPages(
      src,
      pages.map((p) => p.content.pageIndex),
    );
    pages.forEach((p, i) => copied.set(p.id, result[i]));
  }
  if (!keepOriginal) for (const [id, list] of outlines) if (list.length === 0) outlines.delete(id);
  return { copied, outlines };
}

async function loadPdf(bytes) {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (error) {
    if (error?.constructor?.name === 'EncryptedPDFError' || /encrypted/i.test(error?.message ?? '')) {
      throw new EncryptedPdfError();
    }
    throw new InvalidPdfError(error);
  }
}
