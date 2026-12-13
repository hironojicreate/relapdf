// 文字に使うフォント（ブラウザ側）
//
// - ゴシック（BIZ UDゴシック、約3.4MB）：書き込み・注釈・フォーム入力などで使う。最初のキャッシュに入っている
// - 明朝（BIZ UD明朝、約4.7MB）：文字・画像の編集で選んだときだけ使う。初めて使ったときに Service Worker が別のキャッシュに入れる
// - 読み込んだフォント（user:ID）：利用者が選んだフォントのファイル。端末の中（user-fonts.js）に覚えておく
// フォントと fontkit（約0.8MB）は、使うときに初めて読み込む。

import { getUserFont } from './user-fonts.js';

const FILES = {
  gothic: '../../vendor/fonts/BIZUDGothic-Regular.ttf',
  mincho: '../../vendor/fonts-extra/BIZUDMincho-Regular.ttf',
};
const FAMILIES = { gothic: 'RelaPDF Gothic', mincho: 'RelaPDF Mincho' };

/** 読み込んだフォントが端末に見つからないときのエラー */
export class MissingFontError extends Error {
  constructor(key) {
    super('読み込んだフォントが見つかりません');
    this.name = 'MissingFontError';
    this.key = key;
  }
}

const cache = new Map(); // key → Promise<Uint8Array>
let fontkitPromise = null;

function loadFontkit() {
  fontkitPromise ??= import('../../vendor/fontkit/fontkit.mjs')
    .then((module) => module.default)
    .catch((error) => {
      fontkitPromise = null;
      throw error;
    });
  return fontkitPromise;
}

/** フォントの中身。読み込んだフォントは { bytes, subset } */
function fontData(key) {
  if (!cache.has(key)) {
    const task = (async () => {
      if (FILES[key]) {
        const response = await fetch(new URL(FILES[key], import.meta.url));
        if (!response.ok) throw new Error('日本語フォントを読み込めませんでした');
        return { bytes: new Uint8Array(await response.arrayBuffer()), subset: true };
      }
      const id = key.startsWith('user:') ? key.slice(5) : null;
      const font = id ? await getUserFont(id) : null;
      if (!font) throw new MissingFontError(key);
      return { bytes: font.bytes, subset: font.subset };
    })();
    task.catch(() => cache.delete(key)); // 次にもう一度試せるように
    cache.set(key, task);
  }
  return cache.get(key);
}

/**
 * PDFに埋め込むフォント。
 * @param {string} [key] gothic・mincho・user:ID
 * @returns {Promise<{bytes: Uint8Array, fontkit: object, subset: boolean}>}
 */
export async function loadFont(key = 'gothic') {
  const [data, fontkit] = await Promise.all([fontData(key), loadFontkit()]);
  return { ...data, fontkit };
}

/**
 * PDF.js の CMap（vendor/pdfjs/cmaps/*.bcmap）の中身。文字の形が入っていない日本語の文字に形を入れるときに使う（missing-fonts.js）
 * @param {string} name 例：'UniJIS-UCS2-V'
 */
export async function loadCMapFile(name) {
  if (!/^[\w-]+$/.test(name)) throw new Error(`CMap の名前が正しくありません: ${name}`);
  const response = await fetch(new URL(`../../vendor/pdfjs/cmaps/${name}.bcmap`, import.meta.url));
  if (!response.ok) throw new Error(`CMap を読み込めませんでした: ${name}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** 書き込み（ページ番号など）に使うフォント（ゴシック） */
export const loadMarkFont = () => loadFont('gothic');

/** 読み込んだフォントを消したとき、覚えている中身も捨てる */
export function forgetFont(key) {
  cache.delete(key);
  families.delete(key);
}

const families = new Map(); // key → Promise<string>

/**
 * 画面に文字を出すときの CSS のフォント名（フォントを読み込んでから返す）。
 * 見つからないフォントは、ゴシックで出す。
 * @returns {Promise<string>}
 */
export function fontFamily(key = 'gothic') {
  if (!families.has(key)) {
    const task = (async () => {
      const name = FAMILIES[key] ?? `RelaPDF ${key.replace(/[^\w-]/g, '_')}`;
      try {
        const source = FILES[key] ? `url("${new URL(FILES[key], import.meta.url).href}")` : (await fontData(key)).bytes;
        const face = new FontFace(name, source);
        await face.load();
        document.fonts.add(face);
        return `"${name}", sans-serif`;
      } catch (error) {
        console.warn('フォントを画面に出せませんでした', key, error);
        families.delete(key);
        return key === 'gothic' ? 'sans-serif' : fontFamily('gothic');
      }
    })();
    families.set(key, task);
  }
  return families.get(key);
}

/**
 * フォントに文字があるか（ひらがなの「あ」で、日本語に使えるかを見る）
 * @returns {Promise<boolean>}
 */
export async function hasJapanese(bytes) {
  try {
    const fontkit = await loadFontkit();
    return fontkit.create(bytes).hasGlyphForCodePoint(0x3042);
  } catch {
    return false;
  }
}
