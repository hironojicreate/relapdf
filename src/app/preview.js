// ページの大きなプレビュー（UI層）
//
// 詳細モードでページをダブルクリックすると開く。左右のボタンや矢印キーで前後のページへ。
// 目次ページ（PDFを作成するときに入るページ）も、並びの中に入れて見せる。
// ページの中のリンクは押せる：同じPDFの中へのリンクはそのページへ移り、ウェブのリンクは新しいタブで開く。

const PREVIEW_SIZE = 1800; // プレビューの画像の長辺

/**
 * @param {object} deps
 * @param {() => Promise<Array<{key: string, label?: string}>>} deps.getItems
 *   プレビューで見せる並び（ページと目次ページ）。key はページなら pageId、目次ページなら 'toc:0' など
 * @param {(item: object, maxSide: number) => Promise<Blob>} deps.renderItem 画像にする
 * @param {(item: object, index: number) => Promise<Array<{x: number, y: number, w: number, h: number, page?: number, url?: string}>>} deps.getLinks
 *   リンク（範囲は画像に対する0〜1の割合。page は並びの何番目へ移るか）
 */
export function createPreview({ getItems, renderItem, getLinks }) {
  const $ = (selector) => document.querySelector(selector);
  const dialog = $('#preview-dialog');
  const img = $('#preview-img');
  const label = $('#preview-label');
  const layer = $('#preview-links');
  let items = [];
  let index = 0;
  let url = null;
  let token = 0;
  let links = [];

  async function show(i) {
    if (items.length === 0) return;
    index = Math.min(items.length - 1, Math.max(0, i));
    const item = items[index];
    label.textContent = `${index + 1} / ${items.length}${item.label ? `（${item.label}）` : ''}`;
    $('#preview-prev').disabled = index === 0;
    $('#preview-next').disabled = index === items.length - 1;
    dialog.classList.add('loading');
    links = [];
    layer.replaceChildren();
    const mine = ++token;
    try {
      const [blob, found] = await Promise.all([
        renderItem(item, PREVIEW_SIZE),
        getLinks(item, index).catch((error) => {
          console.warn('リンクを読み取れませんでした', error);
          return [];
        }),
      ]);
      if (mine !== token) return; // 次のページに移った
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(blob);
      links = found;
      img.onload = () => placeLinks();
      img.src = url;
      img.alt = item.label ? item.label : `${index + 1}ページ目`;
    } catch (error) {
      console.error(error);
    } finally {
      if (mine === token) dialog.classList.remove('loading');
    }
  }

  /** 画像の見えている範囲（object-fit: contain で縮めた範囲）に合わせて、リンクの押せる範囲を置く */
  function placeLinks() {
    layer.replaceChildren();
    if (!links.length || !img.naturalWidth) return;
    const stage = layer.offsetParent ?? layer.parentElement;
    const box = img.getBoundingClientRect();
    const base = stage.getBoundingClientRect();
    const scale = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
    const width = img.naturalWidth * scale;
    const height = img.naturalHeight * scale;
    const left = box.left - base.left + (box.width - width) / 2;
    const top = box.top - base.top + (box.height - height) / 2;
    for (const link of links) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'preview-link';
      Object.assign(button.style, {
        left: `${left + link.x * width}px`,
        top: `${top + link.y * height}px`,
        width: `${link.w * width}px`,
        height: `${link.h * height}px`,
      });
      if (link.url) {
        button.dataset.url = link.url;
        button.title = `${link.url} を開く`;
      } else {
        button.dataset.page = String(link.page);
        const target = items[link.page];
        button.title = target?.label ? `${target.label}へ` : `${link.page + 1}ページ目へ`;
      }
      button.setAttribute('aria-label', button.title);
      layer.append(button);
    }
  }

  async function open(key) {
    if (!dialog.open) dialog.showModal();
    dialog.classList.add('loading');
    const mine = ++token;
    const list = await getItems();
    if (mine !== token) return;
    items = list;
    const i = items.findIndex((item) => item.key === key);
    show(i < 0 ? 0 : i);
  }

  dialog.addEventListener('close', () => {
    token += 1;
    if (url) URL.revokeObjectURL(url);
    url = null;
    links = [];
    layer.replaceChildren();
    img.removeAttribute('src');
  });
  dialog.addEventListener('click', (event) => {
    const link = event.target.closest('.preview-link');
    if (link) {
      if (link.dataset.url) window.open(link.dataset.url, '_blank', 'noopener');
      else show(Number(link.dataset.page));
      return;
    }
    const action = event.target.closest('[data-preview]')?.dataset.preview;
    if (action === 'prev') show(index - 1);
    else if (action === 'next') show(index + 1);
    else if (action === 'close' || event.target === dialog) dialog.close();
  });
  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') show(index - 1);
    else if (event.key === 'ArrowRight') show(index + 1);
  });
  window.addEventListener('resize', () => {
    if (dialog.open) placeLinks();
  });

  return { open, isOpen: () => dialog.open, close: () => dialog.close() };
}
