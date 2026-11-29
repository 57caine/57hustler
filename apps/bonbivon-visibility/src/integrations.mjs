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
    ],
    evidence: [{ url: 'https://github.com/57caine/57hustler/issues/257', checked_at: checkedAt, result: 'Issue本文の受入条件を取得' }],
    approval: 'final',
  };
}
