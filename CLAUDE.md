# RelaPDF 開発メモ

- 作業を始める前に `docs/handover.md`（引継書）を読み、終わったら更新する
- 設計方針と決定事項は `docs/design.md`、データ構造は `docs/page-list.md`
- `src/core/` はDOMやブラウザ専用APIに触らない。操作は元の状態を変更せず新しい状態を返す
- コードのコメント・ドキュメントは日本語。テストは `npm test`（Core等）と `npm run test:e2e`（画面）
- アプリのファイル（index.html、src/、vendor/、icons/、sw.js）を変えたら `npm run precache` でキャッシュ一覧を作り直す
- ライブラリは `vendor/` に同梱する（CDNは使わない）。MIT/Apache/OFL系のみ、AGPL系は使わない
- バージョンを上げるときは `src/app/version.js` と `package.json` の両方を変える
- 機能を付けたら真ん中の数字を上げる（0.7.2 → 0.8.0）。小さな修正でも、必ず末尾の数字を1つ上げる（0.7.1 → 0.7.2）
- main に上げると Vercel（https://relapdf.vercel.app/）に公開される
