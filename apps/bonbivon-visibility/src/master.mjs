// 店舗マスター: 1事実=1レコード（field/value/source/observedAt/verifiedBy/status）。未確認は null。
// 営業時間・臨時休業・価格・予約URLは、人が承認（verified）するまで配信・投稿に使わない。
import { fail } from './errors.mjs';
import { isDateOrIso, isHttpsUrl, normalizeFieldValue, normalizeText } from './util.mjs';

export const FIELDS = Object.freeze(['name', 'address', 'phone', 'genre', 'officialUrl', 'hours', 'temporaryClosure', 'priceRange', 'reservationUrl']);
export const GATED_FIELDS = Object.freeze(['hours', 'temporaryClosure', 'priceRange', 'reservationUrl']);
export const STATUSES = Object.freeze(['candidate', 'verified', 'conflict', 'rejected']);

export function validateRecord(r) {
  if (!r || typeof r !== 'object') fail('INVALID_RECORD', 'レコードがオブジェクトではない');
  if (!FIELDS.includes(r.field)) fail('INVALID_RECORD', `未知のfield: ${String(r.field)}`);
  if (!STATUSES.includes(r.status)) fail('INVALID_RECORD', `未知のstatus: ${String(r.status)}`, { field: r.field });
  if (!(r.value === null || typeof r.value === 'string')) fail('INVALID_RECORD', 'value は文字列または null', { field: r.field });
  if (!(isHttpsUrl(r.source) || r.source === 'owner')) fail('INVALID_RECORD', 'source はhttps URL か owner', { field: r.field });
  if (!isDateOrIso(r.observedAt)) fail('INVALID_RECORD', 'observedAt は YYYY-MM-DD または ISO8601(Z)', { field: r.field });
  if (r.status === 'verified') {
    if (typeof r.verifiedBy !== 'string' || r.verifiedBy.trim() === '') fail('UNVERIFIED_APPROVAL', 'verified には承認者 verifiedBy が必須', { field: r.field });
    if (r.value === null) fail('INVALID_RECORD', 'verified の value を null にできない', { field: r.field });
  } else if (r.verifiedBy !== null && r.verifiedBy !== undefined) {
    fail('INVALID_RECORD', 'verified 以外に verifiedBy を付けない', { field: r.field });
  }
  return { field: r.field, value: r.value, source: r.source, observedAt: r.observedAt, verifiedBy: r.verifiedBy ?? null, status: r.status, note: r.note ?? null };
}

export function validateMaster(m) {
  if (!m || typeof m.storeId !== 'string' || !m.storeId) fail('INVALID_MASTER', 'storeId が必要');
  if (!Array.isArray(m.aliases) || m.aliases.some((a) => typeof a !== 'string' || !a)) fail('INVALID_MASTER', 'aliases は文字列配列');
  if (!Array.isArray(m.records)) fail('INVALID_MASTER', 'records は配列');
  const seen = new Set();
  const records = m.records.map((r) => {
    const v = validateRecord(r);
    const key = `${v.field}|${v.source}|${v.observedAt}|${v.value}`;
    if (seen.has(key)) fail('DUPLICATE_RECORD', '同一field・source・日時・値のレコードが重複', { field: v.field, source: v.source });
    seen.add(key);
    return v;
  });
  return { storeId: m.storeId, aliases: [...m.aliases], area: m.area ?? null, records };
}

const sameValue = (field, a, b) => normalizeFieldValue(field, a) === normalizeFieldValue(field, b);

/**
 * 項目の現在値を解決する。承認済み(verified)のみを値として採用。
 * 最新の判断が conflict、または同日の承認済み値が食い違う場合は fail-closed（値は null）。
 */
export function resolveField(master, field) {
  const recs = master.records.filter((r) => r.field === field && r.status !== 'rejected');
  if (recs.length === 0) return { value: null, status: 'unknown', record: null };
  const decided = recs.filter((r) => r.status === 'verified' || r.status === 'conflict');
  if (decided.length > 0) {
    const latest = decided.reduce((max, r) => (r.observedAt.slice(0, 10) > max ? r.observedAt.slice(0, 10) : max), '0000-00-00');
    const top = decided.filter((r) => r.observedAt.slice(0, 10) === latest);
    if (top.some((r) => r.status === 'conflict')) return { value: null, status: 'conflict', record: top.find((r) => r.status === 'conflict') };
    const verified = top.filter((r) => r.status === 'verified');
    if (verified.some((r) => !sameValue(field, r.value, verified[0].value))) return { value: null, status: 'conflict', record: verified[0] };
    // 承認済みの値と矛盾する新しい（または同日の）観測がある場合は、黙って承認値を使い続けない。要再承認として出力を止める。
    const day = verified[0].observedAt.slice(0, 10);
    const contradicting = recs.filter((r) => r.status === 'candidate' && r.value !== null && r.observedAt.slice(0, 10) >= day && !sameValue(field, r.value, verified[0].value));
    if (contradicting.length) {
      return { value: null, status: 'needs-reapproval', record: verified[0], approvedValue: verified[0].value, contradictedBy: contradicting.map((r) => ({ value: r.value, source: r.source, observedAt: r.observedAt })) };
    }
    return { value: verified[0].value, status: 'verified', record: verified[0] };
  }
  const cands = recs.filter((r) => r.status === 'candidate' && r.value !== null).sort((a, b) => b.observedAt.localeCompare(a.observedAt));
  return cands.length ? { value: null, status: 'unverified', record: cands[0], candidateValue: cands[0].value } : { value: null, status: 'unknown', record: null };
}

/** 比較用の基準値。承認済みがなければ候補値（baseline='candidate'）。 */
export function baselineFor(master, field) {
  const r = resolveField(master, field);
  if (r.status === 'verified') return { value: r.value, baseline: 'verified' };
  if (r.status === 'unverified') return { value: r.candidateValue, baseline: 'candidate' };
  return { value: null, baseline: r.status === 'conflict' || r.status === 'needs-reapproval' ? 'conflict' : 'none' };
}

/**
 * 配信用の出力。承認済み（verified）の値だけを含む。候補値・矛盾中の値は一切含めない（常に null）。
 * 候補を人が確認するための出力は exportForAudit（配信には使えない）。
 */
export function exportForDelivery(master) {
  const fields = {};
  for (const field of FIELDS) {
    const r = resolveField(master, field);
    fields[field] = r.status === 'verified' ? { value: r.value, status: 'verified' } : { value: null, status: r.status };
  }
  return { purpose: 'delivery', storeId: master.storeId, fields };
}

/** 監査・確認用の出力（人が読む）。候補値と再承認警告を含むが、配信・投稿には使ってはならない。 */
export function exportForAudit(master) {
  const fields = {};
  const warnings = [];
  for (const field of FIELDS) {
    const r = resolveField(master, field);
    fields[field] = { status: r.status, approvedValue: r.status === 'verified' ? r.value : (r.approvedValue ?? null), candidateValue: r.candidateValue ?? null };
    if (r.status === 'needs-reapproval') warnings.push({ field, code: 'NEEDS_REAPPROVAL', approvedValue: r.approvedValue, contradictedBy: r.contradictedBy, note: '承認済みの値と矛盾する観測あり。再承認まで配信を停止' });
    if (r.status === 'conflict') warnings.push({ field, code: 'CONFLICT', note: '承認・判断が食い違う。解消まで配信を停止' });
  }
  return { purpose: 'audit-only-not-for-delivery', storeId: master.storeId, fields, warnings };
}

export function nameMatchesStore(master, candidate) {
  const key = normalizeText(candidate);
  if (!key) return false;
  const names = [...master.aliases];
  const n = resolveField(master, 'name');
  if (n.candidateValue) names.push(n.candidateValue);
  if (n.value) names.push(n.value);
  return names.some((a) => normalizeText(a) === key);
}
