// 予約・集客効果の計測。クリック・電話・予約成立・来店・客単価・粗利を別指標として扱い、混同しない。
// 個人情報は集めない（許可リスト外のキーを持つイベントは拒否）。収集していない・取得範囲が足りない指標は 0 ではなく null。
//
// 単位の定義（集計の取り違えを防ぐため明示）:
//   reservation_click / tel_click : 1イベント=1クリック（予約・来店ではない）
//   reservation_confirmed        : 1イベント=1予約（組）
//   visit                        : 1イベント=1来店グループ（組）。partySize（任意・1〜50）があれば来店人数も集計
//   spend_yen                    : 1イベント=1来店グループの会計総額（円）
//   gross_profit_yen             : 1イベント=その粗利額（円）
import { fail } from './errors.mjs';
import { addDays, isDateOnly, weekday } from './util.mjs';

export const EVENT_TYPES = Object.freeze(['reservation_click', 'tel_click', 'reservation_confirmed', 'visit', 'spend_yen', 'gross_profit_yen']);
const ALLOWED_KEYS = new Set(['id', 'date', 'type', 'value', 'partySize', 'medium', 'campaign', 'content']);
const COUNT_TYPES = ['reservation_click', 'tel_click', 'reservation_confirmed', 'visit'];
const SAFE_TOKEN = /^[a-z0-9_-]{1,40}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function validateEvent(e) {
  if (!e || typeof e !== 'object') fail('INVALID_EVENT', 'イベントがオブジェクトではない');
  for (const k of Object.keys(e)) {
    if (!ALLOWED_KEYS.has(k)) fail('PII_OR_UNKNOWN_FIELD', `許可されていない項目（個人情報の可能性）: ${k}`);
  }
  if (typeof e.id !== 'string' || !SAFE_ID.test(e.id)) fail('INVALID_EVENT', 'id（英数字・_-、64字以内。個人情報を入れない）が必要');
  if (!EVENT_TYPES.includes(e.type)) fail('INVALID_EVENT', `未知のイベント種別: ${String(e.type)}`);
  if (!isDateOnly(e.date)) fail('INVALID_EVENT', 'date は実在する YYYY-MM-DD', { id: e.id });
  if (e.type === 'spend_yen' && !(Number.isFinite(e.value) && e.value >= 0)) fail('INVALID_EVENT', 'spend_yen には0以上の数値 value が必要', { id: e.id });
  if (e.type === 'gross_profit_yen' && !Number.isFinite(e.value)) fail('INVALID_EVENT', 'gross_profit_yen には数値 value が必要', { id: e.id });
  if (e.partySize !== undefined && !(e.type === 'visit' && Number.isInteger(e.partySize) && e.partySize >= 1 && e.partySize <= 50)) {
    fail('INVALID_EVENT', 'partySize は visit のみ・1〜50の整数', { id: e.id });
  }
  for (const k of ['medium', 'campaign', 'content']) {
    if (e[k] !== undefined && !SAFE_TOKEN.test(e[k])) fail('PII_OR_UNKNOWN_FIELD', `${k} は英小文字数字-_のみ（40字以内）`);
  }
  return e;
}

export function buildUtm(baseUrl, { source, medium, campaign, content }) {
  if (baseUrl === null) return null; // 予約URL未承認・未特定
  let u;
  try {
    u = new URL(baseUrl);
  } catch {
    fail('INVALID_URL', 'baseUrl が不正');
  }
  if (u.protocol !== 'https:') fail('INVALID_URL', 'https のみ');
  for (const [k, v] of Object.entries({ source, medium, campaign })) if (!SAFE_TOKEN.test(v ?? '')) fail('INVALID_UTM', `${k} が不正`);
  u.searchParams.set('utm_source', source);
  u.searchParams.set('utm_medium', medium);
  u.searchParams.set('utm_campaign', campaign);
  if (content) {
    if (!SAFE_TOKEN.test(content)) fail('INVALID_UTM', 'content が不正');
    u.searchParams.set('utm_content', content);
  }
  return u.href;
}

/**
 * collected: 指標ごとの「実際にデータを取得できた日付範囲」。
 *   { reservation_click: { from: '2026-10-01', to: '2026-11-29', source: 'ga4' }, ... }
 * 範囲が集計窓を完全に覆わない指標は、部分取得を0と誤認しないよう null にする（coverage: partial）。
 */
function validateCollected(collected) {
  if (!collected || typeof collected !== 'object' || Array.isArray(collected)) fail('INVALID_INPUT', 'collected（指標ごとの取得範囲）が必要');
  const out = {};
  for (const [type, range] of Object.entries(collected)) {
    if (!EVENT_TYPES.includes(type)) fail('INVALID_INPUT', `collected に未知の指標: ${type}`);
    if (!range || typeof range !== 'object' || !isDateOnly(range.from) || !isDateOnly(range.to) || range.from > range.to) fail('INVALID_INPUT', `collected.${type} は {from,to,source}（実在日付・from<=to）`);
    if (typeof range.source !== 'string' || !range.source) fail('INVALID_INPUT', `collected.${type}.source（取得元）が必要`);
    out[type] = { from: range.from, to: range.to, source: range.source };
  }
  return out;
}

function coverageOf(range, from, to) {
  if (!range) return 'none';
  if (range.from <= from && range.to >= to) return 'full';
  return range.to < from || range.from > to ? 'none' : 'partial';
}

function windowStats(events, from, to, collected, closedWeekdays, closedDates) {
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const isClosed = (d) => closedWeekdays.includes(weekday(d)) || closedDates.has(d);
  const openDays = days.filter((d) => !isClosed(d)).length;
  const inWin = events.filter((e) => e.date >= from && e.date <= to);
  const coverage = Object.fromEntries(EVENT_TYPES.map((t) => [t, coverageOf(collected[t], from, to)]));
  const ok = (t) => coverage[t] === 'full';
  const of = (t) => inWin.filter((e) => e.type === t);
  const counts = Object.fromEntries(COUNT_TYPES.map((t) => [t, ok(t) ? of(t).length : null]));
  const perOpenDay = Object.fromEntries(COUNT_TYPES.map((t) => [t, counts[t] === null || openDays === 0 ? null : counts[t] / openDays]));
  const visits = ok('visit') ? of('visit') : null;
  const guests = visits && visits.length > 0 && visits.every((v) => v.partySize !== undefined) ? visits.reduce((a, v) => a + v.partySize, 0) : null;
  const spends = ok('spend_yen') ? of('spend_yen') : null;
  const spendTotal = spends ? spends.reduce((a, e) => a + e.value, 0) : null;
  const profit = ok('gross_profit_yen') ? of('gross_profit_yen').reduce((a, e) => a + e.value, 0) : null;
  const click = counts.reservation_click;
  const confirmed = counts.reservation_confirmed;
  return {
    from,
    to,
    openDays,
    coverage,
    counts,
    perOpenDay,
    visitGroups: counts.visit,
    visitGuests: guests, // partySize が全来店に付いている場合のみ。欠けていれば null
    spendEvents: spends ? spends.length : null,
    // 客単価は「来店グループ当たりの会計総額」。1人当たりは人数が全件あり、会計件数=来店件数のときだけ算出。
    avgSpendPerGroupYen: spends && spends.length > 0 ? spendTotal / spends.length : null,
    avgSpendPerGuestYen: spends && guests !== null && counts.visit === spends.length && spends.length > 0 ? spendTotal / guests : null,
    grossProfitYen: profit,
    // 予約クリックと予約成立は同じ予約に紐づけていないため、この比は「コンバージョン率」ではない。
    confirmedToClickRatio: click !== null && confirmed !== null && click > 0 ? confirmed / click : null,
  };
}

/** 直近28日と、その直前28日を比較する。休業曜日・休業日は稼働日数から除いて、曜日構成の違いを吸収。 */
export function compute(events, { asOf, collected, closedWeekdays = [], closedDates = [] }) {
  if (!isDateOnly(asOf)) fail('INVALID_INPUT', 'asOf は実在する YYYY-MM-DD');
  const ranges = validateCollected(collected);
  if (!Array.isArray(closedWeekdays) || closedWeekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) fail('INVALID_INPUT', 'closedWeekdays は 0(日)〜6(土)');
  if (!Array.isArray(closedDates) || closedDates.some((d) => !isDateOnly(d))) fail('INVALID_INPUT', 'closedDates は実在する YYYY-MM-DD の配列');
  if (!Array.isArray(events)) fail('INVALID_INPUT', 'events は配列');
  const closed = new Set(closedDates);
  const ids = new Set();
  const valid = events.map((e) => {
    validateEvent(e);
    if (ids.has(e.id)) fail('DUPLICATE_EVENT_ID', `イベントIDが重複: ${e.id}（二重計上を防ぐため拒否）`);
    ids.add(e.id);
    if (e.type === 'visit' && (closed.has(e.date) || closedWeekdays.includes(weekday(e.date)))) fail('EVENT_ON_CLOSED_DAY', `休業日の来店イベント: ${e.id}（${e.date}）`, { id: e.id });
    return e;
  });
  const current = windowStats(valid, addDays(asOf, -27), asOf, ranges, closedWeekdays, closed);
  const previous = windowStats(valid, addDays(asOf, -55), addDays(asOf, -28), ranges, closedWeekdays, closed);
  const delta = Object.fromEntries(COUNT_TYPES.map((t) => [t, current.perOpenDay[t] === null || previous.perOpenDay[t] === null ? null : current.perOpenDay[t] - previous.perOpenDay[t]]));
  return {
    asOf,
    current,
    previous,
    deltaPerOpenDay: delta,
    caveat: 'クリック数は予約成立・来店ではない。因果は断定しない。取得範囲が窓を覆わない指標・未収集の指標は null（0ではない）。confirmedToClickRatio はコンバージョン率ではない。',
  };
}
