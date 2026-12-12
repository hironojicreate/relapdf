// 画面テストで共通に使う操作

/**
 * スマホの詳細モードでは、書き出し欄の設定（ファイル名・圧縮・お知らせなど）がたたまれているので開く。
 * PC やかんたんモードでは、もともと開いているので何もしない。
 */
export async function openExportSettings(page) {
  const toggle = page.locator('#export-toggle');
  if ((await toggle.isVisible()) && (await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
}
