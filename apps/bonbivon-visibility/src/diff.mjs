// 外部媒体の掲載情報と店舗マスターの差分検知、同一媒体内の重複レコード検出。ネットワークは使わず、観測済みデータのみ扱う。
import { fail } from './errors.mjs';
import { baselineFor, nameMatchesStore } from './master.mjs';
import { isDateOrIso, isHttpsUrl, normalizeAddress, normalizePhone, normalizeText } from './util.mjs';

const NORMALIZERS = { phone: normalizePhone, address: normalizeAddress };
const norm = (field, v) => (NORMALIZERS[field] ?? normalizeText)(v);

export function diffAgainstMaster(master, observations) {
  const rows = observations.map((o) => {
    if (!o || typeof o.medium !== 'string' || !isHttpsUrl(o.url) || typeof o.field !== 'string' || !isDateOrIso(o.observedAt)) {
      fail('INVALID_OBSERVATION', 'medium・https url・field・observedAt が必要', { observation: o });
    }
    const base = baselineFor(master, o.field);
    let status;
    if (base.baseline === 'conflict') status = 'master_conflict';
    else if (base.value === null) status = 'no_baseline';
    else if (o.value === null || o.value === undefined) status = 'missing';
    else if (o.field === 'name') status = nameMatchesStore(master, o.value) ? 'match' : 'mismatch';
    else status = norm(o.field, o.value) === norm(o.field, base.value) ? 'match' : 'mismatch';
    return { medium: o.medium, url: o.url, field: o.field, observed: o.value ?? null, expected: base.value, baseline: base.baseline, status, note: o.note ?? null };
  });
  rows.sort((a, b) => `${a.medium}|${a.field}|${a.url}`.localeCompare(`${b.medium}|${b.field}|${b.url}`));
  const summary = { total: rows.length, match: 0, mismatch: 0, missing: 0, no_baseline: 0, master_conflict: 0 };
  for (const r of rows) summary[r.status]++;
  // 基準が候補（未承認）の比較は、承認が済むまで「修正指示」には使えない。
  const actionable = rows.filter((r) => r.status === 'mismatch' && r.baseline === 'verified');
  return { summary, actionableFixes: actionable, rows };
}

/**
 * 同一媒体内で同じ店舗と思われる掲載が複数ある場合を検出。
 * 名称・電話がともに不明の掲載は判定不能（unverifiable）として分け、重複とは言わない。
 */
export function detectDuplicates(master, listings) {
  const groups = new Map();
  const unverifiable = [];
  for (const l of listings) {
    if (!l || typeof l.id !== 'string' || typeof l.medium !== 'string') fail('INVALID_LISTING', 'id と medium が必要', { listing: l });
    const phone = normalizePhone(l.phone ?? '');
    const sameStore = nameMatchesStore(master, l.name ?? '') || (phone !== null && phone === normalizePhone(baselineFor(master, 'phone').value ?? ''));
    if (!l.name && !phone) {
      unverifiable.push({ id: l.id, medium: l.medium, url: l.url ?? null, reason: '名称・電話が未取得のため同一店舗か判定不能' });
      continue;
    }
    if (!sameStore) continue;
    if (!groups.has(l.medium)) groups.set(l.medium, []);
    groups.get(l.medium).push(l);
  }
  const duplicates = [];
  for (const [medium, items] of groups) {
    if (items.length >= 2) duplicates.push({ medium, ids: items.map((i) => i.id).sort(), urls: items.map((i) => i.url ?? null) });
  }
  duplicates.sort((a, b) => a.medium.localeCompare(b.medium));
  return { duplicates, unverifiable };
}
