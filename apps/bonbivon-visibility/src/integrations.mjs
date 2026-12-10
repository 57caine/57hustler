// 既存JARVIS・既存無料認証との接続点（読取り専用・ネットワークなし）。
// 値は一切出力せず「設定の有無」だけを返す。既存の fetch-free-gsc.mjs / fetch-ga4-analytics.ts と同じ環境変数を前提にする。
export function checkExistingAuth(env = {}) {
  const present = (k) => typeof env[k] === 'string' && env[k].length > 0;
  return {
    ga4ServiceAccount: present('GA4_SERVICE_ACCOUNT_KEY') ? 'present' : 'absent',
    note: 'GA4/GSC は既存の GA4_SERVICE_ACCOUNT_KEY を再利用する想定（新規認証・新規課金なし）。ボンビボンのGA4プロパティ/GSCサイトは公式サイト未特定のため null。',
    ga4PropertyId: null,
    gscSiteUrl: null,
    gbpAccess: 'unknown',
  };
}

/** 無料で使える権限の確認項目（実行はしない。値は未確認＝unknown のまま出力し、推測で埋めない）。 */
export function freePermissionChecklist() {
  return [
    { item: 'GA4 Data API（既存サービスアカウント流用）', cost: '無料枠内', status: 'unknown', needsOwner: 'ボンビボン用プロパティの閲覧権限付与' },
    { item: 'Search Console API（同上）', cost: '無料', status: 'unknown', needsOwner: '公式サイト特定後にプロパティ追加' },
    { item: 'Google Business Profile API', cost: '公式資料に料金記載なし=unknown', status: 'unknown', needsOwner: 'オーナー確認・API利用承認の条件確認' },
    { item: 'Instagram コンテンツ公開API', cost: '公式資料に料金記載なし=unknown', status: 'unknown', needsOwner: 'プロアカウント・権限承認。本実装では使わない' },
  ];
}

const FULL_SHA = /^[a-f0-9]{40}$/;
const ev = (url, checkedAt, result) => [{ url, checked_at: checkedAt, result }];

/** graph.mjs の implement イベント。コミットSHAは40桁のみ受理。 */
export function buildImplementEvent({ revision, commitSha, checkedAt, url }) {
  if (!FULL_SHA.test(commitSha ?? '')) throw new Error('40桁のコミットSHAが必要');
  return { type: 'implement', actor: 'Claude', revision, commit_sha: commitSha, evidence: ev(url, checkedAt, `commit ${commitSha}`) };
}

/** graph.mjs の verify イベント。受入条件と1対1。結果が渡されていない条件は not_run にする（合格を推測しない）。 */
export function buildVerifyEvent({ spec, revision, commitSha, results, checkedAt, url }) {
  if (!FULL_SHA.test(commitSha ?? '')) throw new Error('40桁のコミットSHAが必要');
  const checks = spec.acceptance.map((name) => {
    const r = results?.[name];
    return { name, result: r?.result ?? 'not_run', evidence: ev(url, checkedAt, r?.detail ?? '未実行') };
  });
  return { type: 'verify', actor: 'Claude', revision, commit_sha: commitSha, checks };
}

/** scripts/ceo-agent/graph.mjs の createTask に渡せる仕様。状態管理は既存JARVIS側に任せ、ここでは契約だけ作る。 */
export function buildJarvisTaskSpec({ checkedAt }) {
  return {
    task: 'https://github.com/57caine/57hustler/issues/257',
    owner: 'Claude',
    rollback: 'apps/bonbivon-visibility/ を削除するPRのRevert。既存ファイル・既存ワークフローは変更していない',
    acceptance: [
      '店舗マスターが承認なしの営業時間・臨時休業・価格・予約URLを配信しない',
      '媒体差分と同一媒体の重複を検出し、判定不能は断定しない',
      '独立セッションのみでAI推薦率・引用率を集計し、未測定はnull',
      '下書きは承認済み情報のみ・週3本上限・重複/期限切れ/未承認を拒否',
      'dry-run既定・publish=false・budget=0・未知の権限は拒否',
      '永続台帳で二重引渡し・自動再送を防ぎ、承認は本文ハッシュと有効期限に結び付く',
      '本文中の価格・時刻・URL・電話が承認済みの値と一致しない下書きを拒否する',
    ],
    evidence: [{ url: 'https://github.com/57caine/57hustler/issues/257', checked_at: checkedAt, result: 'Issue本文の受入条件を取得' }],
    approval: 'final',
  };
}
