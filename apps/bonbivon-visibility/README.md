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

## コマンド（すべてローカルのJSON/HTMLを読むだけ。コマンドごとに使えるフラグを固定し、未知・重複・値なし・不正な数値は終了コード2で拒否）

```
npm test
node src/cli.mjs master-check --master data/store-master.seed.json     # delivery（配信用: 承認済みのみ）と audit（確認用: 候補・警告）を分けて出力
node src/cli.mjs diff --master data/store-master.seed.json --observations data/observations.seed.json --listings data/listings.seed.json
node src/cli.mjs visibility-protocol --models modelA,modelB --runs 3
node src/cli.mjs visibility --master data/store-master.seed.json --sessions sessions.json [--models modelA,modelB --min-runs 3]
node src/cli.mjs site-audit --url https://... --html page.html --robots robots.txt --sitemap sitemap.xml [--headers headers.txt]
node src/cli.mjs drafts --master M.json --asset asset.json --channel instagram --now 2026-11-30T09:00:00Z [--existing drafts.json]
node src/cli.mjs approve --draft draft.json --approved-by NAME --approved-at 2026-11-30T08:00:00Z --expires-at 2026-12-07   # 内容ハッシュに結合した承認記録を出力
node src/cli.mjs drafts ... --out DIR --no-dry-run --permissions read-local,write-local-files --ledger LEDGER_DIR --approval approval.json --approvers NAME[,NAME]
node src/cli.mjs ledger-list --ledger LEDGER_DIR
node src/cli.mjs ledger-clear --ledger LEDGER_DIR --id DRAFT_ID --by NAME --reason TEXT --at 2026-11-30T09:00:00Z
node src/cli.mjs metrics --events events.json --collected collected.json --as-of 2026-11-29 [--closed-weekdays 1 --closed-dates 2026-12-31]
node src/cli.mjs channels | auth-check | jarvis-spec --checked-at 2026-11-29T00:00:00Z
```

`--publish`、`--budget` が 0 以外、未知の権限は終了コード 2 で拒否されます。`--approved-by` のような自己申告フラグは `drafts` にはありません。

## 安全設計（受入条件 6）

- 営業時間・臨時休業・価格・予約URLは、`status: verified` と `verifiedBy` が揃うまで配信・投稿に使われません（未承認は常に `null`）。
- **配信用の出力は承認済みの値だけ**です。候補値・矛盾中の値は `exportForAudit`（確認用・配信不可）にだけ出ます。
- 最新の判断が `conflict`、または承認済み値が食い違う項目は `null`（fail-closed）。**承認済みの値と矛盾する、同日以降の新しい観測がある場合は `needs-reapproval`** として、その項目（住所・営業時間など重要情報を含む全項目）の出力を止め、再承認まで配信しません。
- 暦日は実在する日付のみ（`2026-02-30`・`2025-02-29`・時刻 `24:00:00` は拒否）。
- 下書きは承認済みの店名と、承認者・承認日つきの素材のみ。承認前の時間・価格・URL・臨時休業、根拠のない断定表現（最高・必ず等）、店名の詰め込み、既存下書きとの重複、週3本超、期限切れ（既定14日）を拒否します。
- **本文の重要情報は、承認済みでも「承認値と一致」が必要**です。承認済みの価格と異なる金額、承認済みの営業時間と異なる時刻、承認済みの予約URL・公式サイトURL以外のURL、承認済みでない電話番号、承認文言と異なる臨時休業は、自由文（素材の説明文）経由でも拒否します。
- 引渡しは手動原稿ファイルの出力のみ。アダプターはこのモジュールが発行した手動ファイル出力に限り、複製・差し替え・外部アダプターの注入は `ADAPTER_NOT_ALLOWED` で拒否します。
- **承認は内容に結合**されます（本文・事実・素材・期限・チャネルのハッシュ）。承認後に1文字でも変われば `APPROVAL_MISMATCH`。承認には承認者の許可リスト（`--approvers`）と有効期限が必要で、素材も引渡し直前に再検証します（内容変更・取消し・欠落を拒否）。
- **引渡し台帳は永続**です（`--ledger`）。1下書き=1ファイルの排他作成（`wx`）で、別プロセスが同時に実行しても成功は1つだけ。出力先を変えても二重に引き渡せません。失敗は自動再送せず、`ledger-clear`（解除者・理由・日時が必須、`audit.jsonl` に追記）まで再実行をブロックします。
- **週3本の上限は台帳の週スロット**で保証します（同時実行でも超えない）。`--existing` の下書き一覧による上限確認も併用します。

### 承認の限界（正直な記載）

オフラインの本実装では、承認者の**本人性そのもの**（なりすまし）は証明できません。ここで担保するのは「許可リストにある名前」「承認時点の内容への結合」「失効」「監査記録」までです。本人確認が必要なら、GitHub のレビュー承認や署名を使う別の設計が必要で、今回は実装していません（追加課金・外部連携を伴うため、オーナー判断の対象）。

## 測定・計測の定義

- **AI推薦率**: 固定8質問×独立セッションの記録のみ。セッションには実際の質問文・質問セットhash・収集条件（参照元を求めたか）を保存し、改変した質問は集計しません。モデル×8質問の計画に対し、**欠測セル・標本不足・実施率を出力**し、欠測があるときの全体値は `reliable: false`（観測できた分だけの値で、比較に使わない）。`minRuns` などは1以上の整数のみ。
- **引用**: 店舗固有ページ（マスター出典のURLまたはその配下）のみ「引用」。カテゴリ・検索・ランキング一覧は `listingCitationRuns` として別指標。URLは正規化（www・クエリ・末尾スラッシュ差を無視、前方一致の誤判定なし）。「言及あり＋引用」は `citedWithMention`。
- **予約・集客**: 取得範囲（`collected.<指標>={from,to,source}`）が28日窓を完全に覆う指標だけ集計し、部分取得は `null`（0にしない）。イベントは `id` 必須で重複を拒否、日付は実在日のみ、休業日（曜日・個別日）の来店は拒否。来店は「組」、人数は `partySize` が全件あるときだけ。客単価は1組当たり（1人当たりは会計件数=来店件数のときのみ）。`confirmedToClickRatio` は同じ予約に紐づけていないため**コンバージョン率ではありません**。
- **公式サイト監査**: noindex（meta robots・`X-Robots-Tag`）、sitemap index、robots の最長一致判定に対応。ただし**検索結果への掲載・AI引用を保証するものではなく**、出力の `limitations` に制約を明記します。

## JARVIS・無料権限・Vercel への影響（2026-11-29 確認）

- JARVIS 連携は `jarvis-spec` でタスク仕様を出力するだけです。定期実行・実データ取得は接続していません。既存の予約処理（Claude の予約タスク、GitHub Actions）は変更していません。
- 無料権限の確認: `auth-check` は `GA4_SERVICE_ACCOUNT_KEY` の有無のみ返します（値は出さない）。`channels` は公式資料で確認した範囲の能力表で、どのチャネルにも未接続です。GBP・Instagram の料金・無料枠・利用承認は公式資料で明記を確認できていません。
- 隔離E2E: `test/e2e-cli.test.mjs` が実際に別プロセスを起動し、台帳の排他・失敗の持ち越し・承認の結合を一時ディレクトリだけで検証します（ネットワーク・外部API・課金なし）。
- **Vercel への影響（設定は変更していません）**: ルートの `scripts/vercel-ignore-lens-navi.sh` は `apps/` を除外対象にしていないため、`apps/` 配下の変更でも lens-navi と 57hustler の2つの Vercel プロジェクトが、**このブランチのPreviewビルドを起動し、mainへのマージ時には本番ビルドも起動します**（`VERCEL_GIT_PREVIOUS_SHA=origin/main` でスクリプトを実行し、終了コード1=ビルドを確認）。ceo-dashboard・school-navi 等は自分のディレクトリ配下のみ見るため `apps/` では起動しません（ただし最初のPreview作成時のみ起動する場合あり）。このアプリは Vercel に載せないので、`:!apps` を除外リストに足せば不要なビルドを避けられます。ルートの共通スクリプトの変更になるため、オーナー判断を待っています。追加課金は発生していません。

## 報告を分けるための区分

- **コード・テスト**: 本PR（`npm test` 60件。うち別プロセスE2E 3件）。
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
