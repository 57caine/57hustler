// 外部チャネルの能力レジストリ。2026-11-29に公式資料で確認できた範囲のみ記載。確認できないことは unknown とする。
// このPRではどのチャネルにも接続しない。api は「あり得る」ことの記録で、有効化の承認ではない。
export const CHANNEL_CAPABILITIES = Object.freeze({
  checkedAt: '2026-11-29',
  connected: false,
  fallback: 'manual-file（手動原稿のみ）',
  gbp: {
    postApi: 'あり（v4 accounts.locations.localPosts.create）',
    auth: 'OAuth スコープ business.manage 系が必要',
    accessApproval: '公式サポートでは、Business Profile API の利用に事前の有効化が必要と案内（承認条件・所要は未確認）',
    freeTier: '公式資料で料金・無料枠の明記を確認できず（unknown）',
    sources: ['https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts/create', 'https://developers.google.com/my-business/content/support'],
  },
  instagram: {
    postApi: 'あり（Content Publishing。プロフェッショナルアカウントが対象）',
    permissions: ['instagram_business_basic', 'instagram_business_content_publish', '（Facebook Login方式）instagram_content_publish + pages_read_engagement'],
    limits: '24時間で50投稿まで（media_publish の公式記載）。自分のアカウントのみ運用する場合は Standard Access で足りるとの記載',
    freeTier: '公式資料で料金の明記を確認できず（unknown）',
    sources: ['https://developers.facebook.com/documentation/instagram-platform/content-publishing', 'https://developers.facebook.com/documentation/instagram-platform/overview'],
  },
  unverified: ['Apple Business Connect', 'Bing Places', 'Facebook', 'Tripadvisor', 'ホットペッパー'],
});
