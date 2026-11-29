// 予約・集客効果の計測。クリック・電話・予約成立・来店・客単価・粗利を別指標として扱い、混同しない。
// 個人情報は集めない（許可リスト外のキーを持つイベントは拒否）。収集していない指標は 0 ではなく null。
import { fail } from './errors.mjs';
import { addDays, isDateOnly, weekday } from './util.mjs';

export const EVENT_TYPES = Object.freeze(['reservation_click', 'tel_click', 'reservation_confirmed', 'visit', 'spend_yen', 'gross_profit_yen']);
const ALLOWED_KEYS = new Set(['date', 'type', 'value', 'medium', 'campaign', 'content']);
const COUNT_TYPES = ['reservation_click', 'tel_click', 'reservation_confirmed', 'visit'];
const SAFE_TOKEN = /^[a-z0-9_-]{1,40}$/;

export function validateEvent(e) {
  if (!e || typeof e !== 'object') fail('INVALID_EVENT', 'イベントがオブジェクトではない');
  for (const k of Object.keys(e)) {
    if (!ALLOWED_KEYS.has(k)) fail('PII_OR_UNKNOWN_FIELD', `許可されていない項目（個人情報の可能性）: ${k}`);
  }
  if (!EVENT_TYPES.includes(e.type)) fail('INVALID_EVENT', `未知のイベント種別: ${String(e.type)}`);
  if (!isDateOnly(e.date)) fail('INVALID_EVENT', 'date は YYYY-MM-DD');
  if (['spend_yen', 'gross_profit_yen'].includes(e.type) && !Number.isFinite(e.value)) fail('INVALID_EVENT', `${e.type} には数値 value が必要`);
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

function windowStats(events, from, to, collected, closedWeekdays) {
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const openDays = days.filter((d) => !closedWeekdays.includes(weekday(d))).length;
  const inWin = events.filter((e) => e.date >= from && e.date <= to);
  const count = (t) => (collected[t] ? inWin.filter((e) => e.type === t).length : null);
  const sum = (t) => (collected[t] ? inWin.filter((e) => e.type === t).reduce((a, e) => a + e.value, 0) : null);
  const counts = Object.fromEntries(COUNT_TYPES.map((t) => [t, count(t)]));
  const spend = sum('spend_yen');
  const profit = sum('gross_profit_yen');
  const perOpenDay = Object.fromEntries(COUNT_TYPES.map((t) => [t, counts[t] === null || openDays === 0 ? null : counts[t] / openDays]));
  return {
    from,
    to,
    openDays,
    counts,
    perOpenDay,
    avgSpendYen: spend === null || counts.visit === null || counts.visit === 0 ? null : spend / counts.visit,
    grossProfitYen: profit,
    clickToConfirmedRate: counts.reservation_click && counts.reservation_confirmed !== null ? counts.reservation_confirmed / counts.reservation_click : null,
  };
}

/** 直近28日と、その直前28日を比較する。休業曜日は稼働日数で割って、曜日構成の違いを吸収。 */
export function compute(events, { asOf, collected, closedWeekdays = [] }) {
  if (!isDateOnly(asOf)) fail('INVALID_INPUT', 'asOf は YYYY-MM-DD');
  if (!collected || typeof collected !== 'object') fail('INVALID_INPUT', 'collected（どの指標を収集済みか）が必要');
  if (closedWeekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) fail('INVALID_INPUT', 'closedWeekdays は 0(日)〜6(土)');
  const valid = events.map(validateEvent);
  const current = windowStats(valid, addDays(asOf, -27), asOf, collected, closedWeekdays);
  const previous = windowStats(valid, addDays(asOf, -55), addDays(asOf, -28), collected, closedWeekdays);
  const delta = Object.fromEntries(COUNT_TYPES.map((t) => [t, current.perOpenDay[t] === null || previous.perOpenDay[t] === null ? null : current.perOpenDay[t] - previous.perOpenDay[t]]));
  return {
    asOf,
    current,
    previous,
    deltaPerOpenDay: delta,
    caveat: 'クリック数は予約成立・来店ではない。因果は断定しない。収集していない指標は null。',
  };
}
