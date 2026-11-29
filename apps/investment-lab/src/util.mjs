// 共通ユーティリティ。時計・乱数・ネットワークは使わない（再現性のため）。
import { createHash } from 'node:crypto';

/** キー順序に依存しない正規化JSON。ハッシュ・監査ログの再現性のために使う。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value === undefined ? null : value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** 再帰的に凍結する。モデル/戦略側が上限や設定を書き換えられないようにするため。 */
export function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) deepFreeze(obj[key]);
  }
  return obj;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/** UTC(Z)付きISO文字列のみ受け付ける。タイムゾーン曖昧な文字列は NaN。 */
export function isoToMs(text) {
  if (typeof text !== 'string' || !ISO_UTC.test(text)) return NaN;
  return Date.parse(text);
}

export function msToIso(ms) {
  return new Date(ms).toISOString();
}

export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}
