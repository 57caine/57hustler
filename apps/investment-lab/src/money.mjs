// 金額は「通貨の最小単位の整数」（JPY=円、USD=セント）だけで扱う。
// 浮動小数点で金額を計算しない。乗除はBigIntで厳密に行い、結果が安全整数でなければ拒否する。
import { InvestmentLabError } from './errors.mjs';

export function assertSafeInt(name, value) {
  if (!Number.isSafeInteger(value)) {
    throw new InvestmentLabError('NON_INTEGER_MONEY', `${name} must be a safe integer (minor units), got ${String(value)}`);
  }
  return value;
}

function toResult(big, label) {
  const n = Number(big);
  if (!Number.isSafeInteger(n)) {
    throw new InvestmentLabError('MONEY_OVERFLOW', `${label} result is not a safe integer`);
  }
  return n;
}

function checkArgs(a, b, c) {
  assertSafeInt('a', a);
  assertSafeInt('b', b);
  assertSafeInt('c', c);
  if (a < 0 || b < 0 || c <= 0) {
    throw new InvestmentLabError('MONEY_DOMAIN', `mulDiv requires a>=0, b>=0, c>0 (got ${a}, ${b}, ${c})`);
  }
}

/** ceil(a*b/c)。コスト（手数料・不利方向のスリッページ）は常に切り上げて保守側に倒す。 */
export function mulDivCeil(a, b, c) {
  checkArgs(a, b, c);
  const A = BigInt(a);
  const B = BigInt(b);
  const C = BigInt(c);
  return toResult((A * B + C - 1n) / C, 'mulDivCeil');
}

/** floor(a*b/c)。 */
export function mulDivFloor(a, b, c) {
  checkArgs(a, b, c);
  return toResult((BigInt(a) * BigInt(b)) / BigInt(c), 'mulDivFloor');
}

/** round-half-up(num/den) を整数で。num は負でもよい。 */
export function roundDiv(num, den) {
  assertSafeInt('num', num);
  assertSafeInt('den', den);
  if (den <= 0) throw new InvestmentLabError('MONEY_DOMAIN', 'roundDiv requires den>0');
  const N = BigInt(num);
  const D = BigInt(den);
  const sign = N < 0n ? -1n : 1n;
  const abs = N < 0n ? -N : N;
  return toResult(sign * ((2n * abs + D) / (2n * D)), 'roundDiv');
}
