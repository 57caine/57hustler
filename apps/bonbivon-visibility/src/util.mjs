// 共通ユーティリティ。時計・乱数・ネットワークは使わない（再現性のため。時刻は呼び出し側が渡す）。
import { createHash } from 'node:crypto';

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');

export function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  }
  return obj;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/** 実在する暦日か（2026-02-30 や 2026-13-01 は不可。うるう年も判定）。 */
export function isCalendarDate(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || m < 1 || m > 12 || d < 1) return false;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export const isDateOnly = (s) => {
  if (typeof s !== 'string' || !DATE_ONLY.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  return isCalendarDate(y, m, d);
};
export const isIsoUtc = (s) => {
  if (typeof s !== 'string' || !ISO_UTC.test(s)) return false;
  if (!isDateOnly(s.slice(0, 10))) return false;
  const [hh, mm, ss] = s.slice(11, 19).split(':').map(Number);
  return hh < 24 && mm < 60 && ss < 60;
};
export const isDateOrIso = (s) => isDateOnly(s) || isIsoUtc(s);

export function isHttpsUrl(s) {
  if (typeof s !== 'string') return false;
  try {
    return new URL(s).protocol === 'https:';
  } catch {
    return false;
  }
}

export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * 86_400_000).toISOString().slice(0, 10);
}

/** 0=日 … 6=土（UTC日付として判定） */
export function weekday(dateStr) {
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** ISO週キー（例: 2026-W48） */
export function isoWeekKey(dateStr) {
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = Date.UTC(date.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((date - yearStart) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function normalizeText(s) {
  if (typeof s !== 'string') return null;
  return s.normalize('NFKC').toLowerCase().replace(/[\s・･\-‐_.,、。()（）「」『』"'’]/g, '');
}

export function normalizePhone(s) {
  if (typeof s !== 'string') return null;
  let digits = s.normalize('NFKC').replace(/[^\d+]/g, '');
  if (digits.startsWith('+81')) digits = `0${digits.slice(3)}`;
  digits = digits.replace(/\D/g, '');
  return digits || null;
}

/** 住所の表記ゆれ（全角半角・ハイフン類・丁目番地号・空白）を吸収する。 */
export function normalizeAddress(s) {
  if (typeof s !== 'string') return null;
  let t = s.normalize('NFKC').replace(/\s+/g, '');
  t = t.replace(/(?<=\d)[‐‑–—−ー-]+(?=\d)/g, '-');
  t = t.replace(/丁目|番地|番/g, '-').replace(/号/g, '');
  t = t.replace(/-+/g, '-').replace(/-(?=\D|$)/g, '');
  return t || null;
}

function bigrams(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

/** 文字バイグラムのJaccard類似度（重複投稿の検出用）。 */
export function similarity(a, b) {
  const x = bigrams(normalizeText(a) ?? '');
  const y = bigrams(normalizeText(b) ?? '');
  if (x.size === 0 || y.size === 0) return 0;
  let inter = 0;
  for (const g of x) if (y.has(g)) inter++;
  return inter / (x.size + y.size - inter);
}

/** 項目別の比較用正規化（電話・住所は表記ゆれを吸収、その他は文字列）。 */
export function normalizeFieldValue(field, v) {
  if (field === 'phone') return normalizePhone(v);
  if (field === 'address') return normalizeAddress(v);
  if (field === 'officialUrl' || field === 'reservationUrl') return normalizeUrl(v);
  return normalizeText(v);
}

/** URLの同一性判定用: https のみ、ホストは小文字・www除去、クエリ・フラグメント・末尾スラッシュを無視。 */
export function normalizeUrl(u) {
  if (typeof u !== 'string') return null;
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:' && x.protocol !== 'http:') return null;
    const path = x.pathname.replace(/\/+$/, '');
    return `https://${x.hostname.toLowerCase().replace(/^www\./, '')}${path}`;
  } catch {
    return null;
  }
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}
