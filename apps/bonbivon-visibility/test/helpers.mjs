// テスト用の合成データ（実店舗の承認済みデータではない）。
export const TEST_URL = 'https://example.test/listing/1';

export function rec(field, value, extra = {}) {
  return { field, value, source: TEST_URL, observedAt: '2026-11-20', verifiedBy: null, status: 'candidate', note: null, ...extra };
}

export function verified(field, value, extra = {}) {
  return rec(field, value, { status: 'verified', verifiedBy: 'owner-test', ...extra });
}

/** 店名・住所だけが承認済みのマスター（営業時間・価格・予約URLは未承認）。 */
export function masterWithName(extraRecords = []) {
  return {
    storeId: 'test-store',
    aliases: ['テスト亭', 'Test Tei'],
    area: '吉祥寺',
    records: [verified('name', 'テスト亭'), verified('address', '東京都武蔵野市吉祥寺本町2-14-5'), rec('phone', '0422-00-0000'), ...extraRecords],
  };
}

export const asset = (over = {}) => ({ id: 'a1', type: 'fact', description: '季節の前菜をお出ししています。', approvedBy: 'owner-test', approvedAt: '2026-11-20', ...over });
