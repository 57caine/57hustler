# ボンビボン LLMO・MEO・SEO 集客基盤（Issue #257）

Draft PR 用の隔離実装です。**dry-run 既定 / publish=false / budget=0 / 依存なし / ネットワーク接続なし**。
本番公開・マージ・外部投稿・店舗情報の更新・追加課金は行いません（コードにも存在しません）。

## 範囲と、既存実装との関係

| 領域 | この実装 | 既存・他AIとの重複回避 |
|---|---|---|
| 店舗情報の一元管理 | `src/master.mjs` | 該当する既存実装なし（`ボンビボン`・Restaurant関連の既存コードはリポジトリ内に0件） |
| 外部媒体の差分・重複検知 | `src/diff.mjs` | 同上 |
| AI推薦率・引用率 | `src/ai-visibility.mjs` | `ceo-dashboard/lib/jarvis/` の3AI合議（#242/#243/#251）とは別目的。AIに質問を実行する処理は持たず、独立セッションの記録を集計するだけ |
| 公式サイト監査 | `src/site-audit.mjs` | 既存の `scripts/check-lens-revenue-path.mjs` はレンズナビ専用で未使用 |
| 下書き生成 | `src/drafts.mjs` | 既存のThreads投稿スクリプトは使わない・触らない |
| 効果計測 | `src/metrics.mjs` | GA4/GSC は既存 `GA4_SERVICE_ACCOUNT_KEY` の再利用前提（`auth-check` で有無のみ確認）。既存の `affiliate_click` 計測は変更しない |
| JARVIS 連携 | `src/integrations.mjs` | `scripts/ceo-agent/graph.mjs` の `createTask` に渡せる仕様を出力（状態管理は既存JARVISに任せる）。ワークフロー・既存ファイルは未変更 |

## コマンド（すべてローカルのJSON/HTMLを読むだけ）

```
npm test
node src/cli.mjs master-check --master data/store-master.seed.json
node src/cli.mjs diff --master data/store-master.seed.json --observations data/observations.seed.json --listings data/listings.seed.json
node src/cli.mjs visibility-protocol --models modelA,modelB --runs 3
node src/cli.mjs visibility --master data/store-master.seed.json --sessions sessions.json
node src/cli.mjs site-audit --url https://... --html page.html --robots robots.txt --sitemap sitemap.xml
node src/cli.mjs drafts --master M.json --asset asset.json --channel instagram --now 2026-11-30 [--existing drafts.json] [--out DIR --approved-by NAME --no-dry-run --permissions read-local,write-local-files]
node src/cli.mjs metrics --events events.json --collected collected.json --as-of 2026-11-29 [--closed-weekdays 1]
node src/cli.mjs channels | auth-check | jarvis-spec --checked-at 2026-11-29T00:00:00Z
```

`--publish`、`--budget` が 0 以外、未知の権限は終了コード 2 で拒否されます。

## 安全設計（受入条件 6）

- 営業時間・臨時休業・価格・予約URLは、`status: verified` と `verifiedBy` が揃うまで配信・投稿に使われません（未承認は常に `null`）。
- 最新の判断が `conflict`、または承認済み値が食い違う項目は `null`（fail-closed）。
- 下書きは承認済みの店名と、承認者・承認日つきの素材のみ。承認前の時間・価格・URL・臨時休業、根拠のない断定表現（最高・必ず等）、店名の詰め込み、既存下書きとの重複、週3本超、期限切れ（既定14日）を拒否します。
- 引渡しは手動原稿ファイルの出力のみ。未承認は拒否、失敗は自動再送せず、人が `clearFailure` するまで再実行をブロックします。
- 引渡し直前にマスターと再照合します（承認後に情報が変わった場合に誤情報を出さないため）。

## 報告を分けるための区分

- **コード・テスト**: 本PR（`npm test` 39件）。
- **実データ**: `data/*.seed.json` は Issue #257 の公開情報監査（2026-11-29）をそのまま**候補**として記録したもの。承認済みの値は0件。
- **公開実績**: なし（公開・投稿・店舗情報の更新は行っていません）。
- **AI推薦率**: 独立セッションの測定は未実施のため推薦率・引用率は `null`。このチャットでの回答や検索結果への掲載は独立AI測定としては扱いません。

## チャネルAPI（公式資料で確認、2026-11-29）

`src/channels.mjs` に出典つきで記載。GBP の localPosts.create と Instagram の Content Publishing は公式資料上に存在します。ただし GBP の API 利用承認条件、両者の料金・無料枠は公式資料で明記を確認できず、**未接続・手動原稿のみ**としています。Apple / Bing / Facebook / Tripadvisor / ホットペッパーは未調査です。

## 未確定事項（オーナー判断・確認が必要）

1. 公式サイトの有無・管理権限（未特定のため、サイト監査と GA4/GSC 設定は実行できない）。
2. 店名の正式表記（「ル・ボン・ヴィボン」は候補。`ボンビボン` は Issue 題名にある呼称を別名として登録）。
3. 住所（食べログ 2-14-5 と商店会 1-31-3 が不一致）、営業時間（媒体間で不一致、値は未取得）、ランチ休止の扱い。
4. kaiten-portal の2掲載（467312 / 519834）は名称・電話が未取得のため、重複とは断定していない。
5. 独立AI測定の実施方法（手動の新規セッションで固定8質問×複数回）と対象モデル。
