/**
 * DMMアフィリエイトAPIで「まだアフィリエイト対象として取得できるか」を判定する。
 *
 * - API正常応答で該当content_idが返る → available
 * - API正常応答で0件 → unavailable（販売終了などで対象外）
 * - 通信エラー・API異常 → unknown（削除判定には使わない）
 */

export type Availability = 'available' | 'unavailable' | 'unknown';

interface DMMItemListResponse {
  result?: {
    status?: number;
    message?: string;
    items?: { content_id: string }[];
  };
}

export async function checkDmmAvailability(contentId: string): Promise<Availability> {
  const apiId = process.env.DMM_API_ID;
  const affiliateId = process.env.DMM_AFFILIATE_ID;
  if (!apiId || !affiliateId) return 'unknown';

  const params = new URLSearchParams({
    api_id: apiId,
    affiliate_id: affiliateId,
    site: 'FANZA',
    service: 'digital',
    floor: 'videoa',
    cid: contentId,
    hits: '1',
    output: 'json',
  });

  try {
    const res = await fetch(`https://api.dmm.com/affiliate/v3/ItemList?${params}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return 'unknown';
    const data = (await res.json()) as DMMItemListResponse;
    if (data.result?.status !== 200) return 'unknown';
    const items = data.result.items ?? [];
    if (items.some(i => i.content_id === contentId)) return 'available';
    return items.length === 0 ? 'unavailable' : 'unknown';
  } catch {
    return 'unknown';
  }
}
