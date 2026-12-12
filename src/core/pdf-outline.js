// PDFのしおり（ブックマーク）とリンクの読み書き（Core層）
//
// pdf-lib でページをコピーすると、しおりは引き継がれず、ページ内のリンクは行き先のページを見失う。
// そこで、読み込んだPDFのしおりとリンクの行き先を「元のPDFの何ページ目か」として読み取っておき、
// 書き出したPDFのページに付け直す。

import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNull, PDFNumber, PDFRef, PDFString } from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

const N = (name) => PDFName.of(name);

/** 中のリンクの行き先を、コピーする前にしるしておくキー（書き出しの途中だけ使い、最後には残らない） */
const TARGET_KEY = 'RelaPdfTarget';

/** 参照をたどって中身を返す */
function resolve(pdf, obj) {
  return obj instanceof PDFRef ? pdf.context.lookup(obj) : obj;
}

/** PDFの文字（しおりの題名など）を、ふつうの文字にする */
function decodeText(obj) {
  if (obj instanceof PDFString || obj instanceof PDFHexString) return obj.decodeText();
  return '';
}

/** ページの参照 → 何ページ目か */
function pageIndexMap(pdf) {
  const map = new Map();
  pdf.getPages().forEach((page, i) => map.set(page.ref.toString(), i));
  return map;
}

/** 名前の付いた行き先（/Dests、/Names の /Dests）を探す */
function lookupNamedDest(pdf, name) {
  const catalog = pdf.catalog;
  const dests = resolve(pdf, catalog.get(N('Dests')));
  if (dests instanceof PDFDict) {
    const hit = resolve(pdf, dests.get(N(name)));
    if (hit) return hit;
  }
  const names = resolve(pdf, catalog.get(N('Names')));
  const tree = names instanceof PDFDict ? resolve(pdf, names.get(N('Dests'))) : null;
  return tree ? searchNameTree(pdf, tree, name, 0) : null;
}

function searchNameTree(pdf, node, name, depth) {
  if (!(node instanceof PDFDict) || depth > 32) return null;
  const list = resolve(pdf, node.get(N('Names')));
  if (list instanceof PDFArray) {
    for (let i = 0; i + 1 < list.size(); i += 2) {
      if (decodeText(resolve(pdf, list.get(i))) === name) return resolve(pdf, list.get(i + 1));
    }
  }
  const kids = resolve(pdf, node.get(N('Kids')));
  if (kids instanceof PDFArray) {
    for (let i = 0; i < kids.size(); i++) {
      const hit = searchNameTree(pdf, resolve(pdf, kids.get(i)), name, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * 行き先（/Dest の値、または GoTo の /D）を、何ページ目と、見せる位置にする。分からなければ null。
 * @returns {{pageIndex: number, left: number|null, top: number|null} | null}
 */
function resolveDest(pdf, dest, pages, depth = 0) {
  let d = resolve(pdf, dest);
  if (depth > 4 || !d) return null;
  if (d instanceof PDFName) return resolveDest(pdf, lookupNamedDest(pdf, d.decodeText()), pages, depth + 1);
  if (d instanceof PDFString || d instanceof PDFHexString) return resolveDest(pdf, lookupNamedDest(pdf, d.decodeText()), pages, depth + 1);
  if (d instanceof PDFDict) return resolveDest(pdf, d.get(N('D')), pages, depth + 1);
  if (!(d instanceof PDFArray) || d.size() < 1) return null;
  const target = d.get(0);
  let pageIndex = null;
  if (target instanceof PDFRef) pageIndex = pages.get(target.toString()) ?? null;
  else if (target instanceof PDFNumber) pageIndex = target.asNumber(); // 別のファイルへの行き先の書き方だが、念のため
  if (pageIndex == null || pageIndex < 0 || pageIndex >= pages.size) return null;
  const kind = d.get(1) instanceof PDFName ? d.get(1).decodeText() : 'Fit';
  const num = (i) => {
    const v = resolve(pdf, d.get(i));
    return v instanceof PDFNumber ? v.asNumber() : null;
  };
  let left = null;
  let top = null;
  if (kind === 'XYZ') (left = num(2)), (top = num(3));
  else if (kind === 'FitH' || kind === 'FitBH') top = num(2);
  else if (kind === 'FitR') (left = num(2)), (top = num(5));
  return { pageIndex, left, top };
}

/** しおりの項目・リンクの行き先（/Dest か、/A の GoTo）を読む */
function destOf(pdf, dict, pages) {
  const dest = dict.get(N('Dest'));
  if (dest) return resolveDest(pdf, dest, pages);
  const action = resolve(pdf, dict.get(N('A')));
  if (action instanceof PDFDict && action.get(N('S'))?.toString() === '/GoTo') return resolveDest(pdf, action.get(N('D')), pages);
  return null;
}

/**
 * PDFのしおりを、上から順の一覧にして読む。
 * 行き先のない項目（まとめるだけの項目）は、中の最初の項目と同じページを行き先にする。
 * @returns {Array<{title: string, depth: number, seq: number, pageIndex: number, left: number|null, top: number|null}>}
 */
export function readOutline(pdf) {
  const root = resolve(pdf, pdf.catalog.get(N('Outlines')));
  if (!(root instanceof PDFDict)) return [];
  const pages = pageIndexMap(pdf);
  const list = [];
  const seen = new Set();
  const walk = (first, depth) => {
    let firstTarget = null;
    let ref = first;
    while (ref && list.length < 5000) {
      const key = ref.toString();
      if (seen.has(key)) break; // 壊れたPDFで、輪になっているとき
      seen.add(key);
      const item = resolve(pdf, ref);
      if (!(item instanceof PDFDict)) break;
      const entry = { title: decodeText(resolve(pdf, item.get(N('Title')))).trim() || '（無題）', depth, seq: list.length, target: destOf(pdf, item, pages) };
      list.push(entry);
      const child = item.get(N('First'));
      const childTarget = child && depth < 32 ? walk(child, depth + 1) : null;
      if (!entry.target) entry.target = childTarget;
      firstTarget ??= entry.target;
      ref = item.get(N('Next'));
    }
    return firstTarget;
  };
  const first = root.get(N('First'));
  if (first) walk(first, 1);
  return list.filter((e) => e.target).map(({ target, ...e }) => ({ ...e, ...target }));
}

/** ページのリンク（/Subtype /Link の注釈）の数を数える */
export function countLinks(pdf) {
  let count = 0;
  for (const page of pdf.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const a = resolve(pdf, annots.get(i));
      if (a instanceof PDFDict && a.get(N('Subtype'))?.toString() === '/Link') count += 1;
    }
  }
  return count;
}

/**
 * コピーする前に、元のPDFのページの注釈を整える。
 * - 注釈の /P（どのページの注釈か）を外す（コピーするときにページがもう1つ写されてしまうため）
 * - 中のリンク（同じPDFの別のページへ）は、行き先を「何ページ目か」のしるしに置き換える（finishLinks で付け直す）
 * - keep が false なら、リンクをすべて外す
 * @param {PDFDocument} pdf 元のPDF（この中身を書き換える）
 * @param {number[]} pageIndexes コピーするページ
 */
export function prepareLinks(pdf, pageIndexes, keep) {
  const pages = pageIndexMap(pdf);
  const all = pdf.getPages();
  for (const index of new Set(pageIndexes)) {
    const node = all[index].node;
    const annots = node.Annots();
    if (!annots) continue;
    const kept = [];
    for (let i = 0; i < annots.size(); i++) {
      const ref = annots.get(i);
      const a = resolve(pdf, ref);
      if (!(a instanceof PDFDict)) continue;
      a.delete(N('P'));
      if (a.get(N('Subtype'))?.toString() !== '/Link') {
        kept.push(ref);
        continue;
      }
      if (!keep) continue;
      const action = resolve(pdf, a.get(N('A')));
      const internal = a.get(N('Dest')) || (action instanceof PDFDict && action.get(N('S'))?.toString() === '/GoTo');
      if (internal) {
        const target = destOf(pdf, a, pages);
        if (!target) continue; // 行き先が分からないリンクは外す
        a.delete(N('Dest'));
        a.delete(N('A'));
        const mark = pdf.context.obj({ Page: target.pageIndex });
        if (target.left != null) mark.set(N('Left'), PDFNumber.of(target.left));
        if (target.top != null) mark.set(N('Top'), PDFNumber.of(target.top));
        a.set(N(TARGET_KEY), mark);
      }
      kept.push(ref);
    }
    node.set(N('Annots'), pdf.context.obj(kept));
  }
}

/**
 * 書き出したPDFの中のリンクに、行き先のページを付け直す。行き先のページが入っていなければ、リンクを外す。
 * @param {PDFDocument} out
 * @param {Array<(pageIndex: number) => number | null>} targetOf ページごとに、元のPDFの何ページ目かを、書き出したPDFの何ページ目かにする関数
 *   （元のPDFからコピーしたページでなければ null）
 */
export function finishLinks(out, targetOf) {
  const pages = out.getPages();
  pages.forEach((page, i) => {
    const annots = page.node.Annots();
    if (!annots) return;
    const kept = [];
    let changed = false;
    for (let k = 0; k < annots.size(); k++) {
      const ref = annots.get(k);
      const a = resolve(out, ref);
      const mark = a instanceof PDFDict ? resolve(out, a.get(N(TARGET_KEY))) : null;
      if (!(mark instanceof PDFDict)) {
        kept.push(ref);
        continue;
      }
      changed = true;
      a.delete(N(TARGET_KEY));
      const num = (key) => {
        const v = mark.get(N(key));
        return v instanceof PDFNumber ? v.asNumber() : null;
      };
      const to = targetOf[i]?.(num('Page'));
      if (to == null) continue;
      a.set(N('Dest'), makeDest(out, pages[to], { left: num('Left'), top: num('Top') }));
      kept.push(ref);
    }
    if (changed) page.node.set(N('Annots'), out.context.obj(kept));
  });
}

/**
 * 行き先（ページと、見せる位置）を作る。位置が分からなければ、ページのいちばん上
 * （回転したページは、どこが上かがビューアーによって違うので、ページだけを指す）。
 */
export function makeDest(pdf, page, { left = null, top = null } = {}) {
  let y = top;
  if (y == null && page.getRotation().angle % 360 === 0) {
    const box = page.getCropBox();
    y = box.y + box.height;
  }
  const n = (v) => (v == null ? PDFNull : PDFNumber.of(Math.round(v * 100) / 100));
  return pdf.context.obj([page.ref, N('XYZ'), n(left), n(y), PDFNull]);
}

/**
 * ページにリンクを付ける。
 * @param {{x: number, y: number, width: number, height: number}} rect ページの座標（回転前）
 * @param {{uri: string} | {page: PDFPage, left?: number|null, top?: number|null}} target
 */
export function addLink(pdf, page, rect, target) {
  const dict = pdf.context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height].map((v) => Math.round(v * 100) / 100),
    Border: [0, 0, 0],
    F: 4, // 印刷する（枠は描かない）
  });
  if (target.uri) dict.set(N('A'), pdf.context.obj({ S: 'URI', URI: PDFString.of(target.uri) }));
  else dict.set(N('Dest'), makeDest(pdf, target.page, target));
  const ref = pdf.context.register(dict);
  const annots = page.node.Annots();
  if (annots) annots.push(ref);
  else page.node.set(N('Annots'), pdf.context.obj([ref]));
}

/**
 * ページのリンクを読み出す（割付で新しい用紙に並べ直すとき、リンクを付け直すため）。
 * 同じPDFの中への行き先は、何ページ目かにする。読めないリンク（別のファイルへ、など）は入れない。
 * @returns {Array<Array<{rect: number[], uri?: string, target?: {pageIndex: number, left: number|null, top: number|null}}>>} ページごと
 */
export function readLinks(pdf) {
  const pages = pageIndexMap(pdf);
  return pdf.getPages().map((page) => {
    const annots = page.node.Annots();
    const list = [];
    if (!annots) return list;
    for (let i = 0; i < annots.size(); i++) {
      const a = resolve(pdf, annots.get(i));
      if (!(a instanceof PDFDict) || a.get(N('Subtype'))?.toString() !== '/Link') continue;
      const rectObj = resolve(pdf, a.get(N('Rect')));
      if (!(rectObj instanceof PDFArray) || rectObj.size() !== 4) continue;
      const rect = [0, 1, 2, 3].map((k) => resolve(pdf, rectObj.get(k))?.asNumber?.() ?? 0);
      const action = resolve(pdf, a.get(N('A')));
      if (action instanceof PDFDict && action.get(N('S'))?.toString() === '/URI') {
        const uri = resolve(pdf, action.get(N('URI')));
        const text = uri instanceof PDFString || uri instanceof PDFHexString ? uri.decodeText() : '';
        if (text) list.push({ rect, uri: text });
        continue;
      }
      const target = destOf(pdf, a, pages);
      if (target) list.push({ rect, target });
    }
    return list;
  });
}

/** ページのリンクをすべて外す */
export function removeLinks(pdf) {
  for (const page of pdf.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    const kept = [];
    for (let i = 0; i < annots.size(); i++) {
      const a = resolve(pdf, annots.get(i));
      if (!(a instanceof PDFDict) || a.get(N('Subtype'))?.toString() !== '/Link') kept.push(annots.get(i));
    }
    page.node.set(N('Annots'), pdf.context.obj(kept));
  }
}

/**
 * しおりを書き込む（今あるしおりは置き換える）。PDFを開いたとき、しおりの欄を出すようにする。
 * @param {Array<{entry: {title: string}, dest: {page: PDFPage, left?: number|null, top?: number|null}, children: Array}>} tree
 */
export function writeOutline(pdf, tree) {
  if (tree.length === 0) return;
  const { context } = pdf;
  const rootRef = context.nextRef();
  /** 項目を作り、見えている項目の数（開いている子も含む）を返す */
  const build = (nodes, parentRef, depth) => {
    const refs = nodes.map(() => context.nextRef());
    let visible = 0;
    nodes.forEach((node, i) => {
      const dict = context.obj({});
      dict.set(N('Title'), PDFHexString.fromText(node.entry.title));
      dict.set(N('Parent'), parentRef);
      dict.set(N('Dest'), makeDest(pdf, node.dest.page, node.dest));
      if (i > 0) dict.set(N('Prev'), refs[i - 1]);
      if (i < nodes.length - 1) dict.set(N('Next'), refs[i + 1]);
      visible += 1;
      if (node.children.length) {
        const childRefs = build(node.children, refs[i], depth + 1);
        dict.set(N('First'), childRefs.refs[0]);
        dict.set(N('Last'), childRefs.refs[childRefs.refs.length - 1]);
        // 大見出しは開いておき（中見出しが見える）、それより下は閉じておく
        const open = depth === 0;
        dict.set(N('Count'), PDFNumber.of(open ? childRefs.visible : -childRefs.visible));
        if (open) visible += childRefs.visible;
      }
      context.assign(refs[i], dict);
    });
    return { refs, visible };
  };
  const top = build(tree, rootRef, 0);
  context.assign(
    rootRef,
    context.obj({ Type: 'Outlines', First: top.refs[0], Last: top.refs[top.refs.length - 1], Count: top.visible }),
  );
  pdf.catalog.set(N('Outlines'), rootRef);
  pdf.catalog.set(N('PageMode'), N('UseOutlines'));
}
