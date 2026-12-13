// 利用者が読み込んだフォントの置き場所（ブラウザ側）
//
// フォントは大きい（日本語なら数MB〜20MB）ので、作業中の状態とは別のデータベース（relapdf-fonts）に置く。
// 一覧（名前など）と中身を別の場所に分け、一覧を出すときに中身を読まないようにする。
// データは端末の外には出ない。IndexedDB が使えない環境では、メモリだけに持つ（閉じると消える）。

const DB_NAME = 'relapdf-fonts';
const DB_VERSION = 1;
const META = 'meta'; // id → { id, name, subset, outline, size, addedAt }
const DATA = 'data'; // id → ArrayBuffer

let dbPromise = null;
const memory = { meta: new Map(), data: new Map() };

function openDatabase() {
  dbPromise ??= new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
      if (!db.objectStoreNames.contains(DATA)) db.createObjectStore(DATA);
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => (dbPromise = null); // つながりが切れたら、次につなぎ直す
      resolve(db);
    };
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function run(db, stores, mode, operation) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result;
    const request = operation(tx);
    if (request) request.onsuccess = () => (result = request.result);
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('保存できませんでした'));
  });
}

/** 読み込んだフォントの一覧（新しい順） */
export async function listUserFonts() {
  const db = await openDatabase();
  const list = db ? ((await run(db, META, 'readonly', (tx) => tx.objectStore(META).getAll())) ?? []) : [...memory.meta.values()];
  return list.sort((a, b) => b.addedAt - a.addedAt);
}

/**
 * フォントを覚える。
 * @param {{name: string, subset: boolean, outline: string}} info
 * @param {Uint8Array} bytes
 * @returns {Promise<object>} 覚えたフォントの情報（id 付き）
 */
export async function addUserFont(info, bytes) {
  const id = `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const meta = { id, name: info.name, subset: info.subset, outline: info.outline, size: bytes.byteLength, addedAt: Date.now() };
  const buffer = bytes.slice().buffer;
  const db = await openDatabase();
  if (db) {
    await run(db, [META, DATA], 'readwrite', (tx) => {
      tx.objectStore(DATA).put(buffer, id);
      tx.objectStore(META).put(meta, id);
    });
  } else {
    memory.meta.set(id, meta);
    memory.data.set(id, buffer);
  }
  return meta;
}

/** フォントの中身。見つからなければ null */
export async function getUserFont(id) {
  const db = await openDatabase();
  const [meta, data] = db
    ? await Promise.all([
        run(db, META, 'readonly', (tx) => tx.objectStore(META).get(id)),
        run(db, DATA, 'readonly', (tx) => tx.objectStore(DATA).get(id)),
      ])
    : [memory.meta.get(id), memory.data.get(id)];
  if (!meta || !data) return null;
  return { ...meta, bytes: new Uint8Array(data) };
}

/** フォントを消す */
export async function removeUserFont(id) {
  const db = await openDatabase();
  if (db) {
    await run(db, [META, DATA], 'readwrite', (tx) => {
      tx.objectStore(META).delete(id);
      tx.objectStore(DATA).delete(id);
    });
  } else {
    memory.meta.delete(id);
    memory.data.delete(id);
  }
}
