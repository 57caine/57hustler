// 設定の検証。「設定が未定義なら取引拒否」を型レベルで保証する。
//
// - 必須項目が1つでも欠ければ CONFIG_MISSING で例外。暗黙のデフォルト上限は存在しない。
// - 未知のキーは拒否（設定経由で想定外の経路を持ち込ませない）。
// - 証券会社・APIキー・口座・エンドポイント等のキーは FORBIDDEN_CONFIG_KEY で拒否（実注文経路なし）。
// - レバレッジ・信用・空売りを有効にする設定は拒否。
// - 有効化できる市場は日本株・米国株（現物相当）のみ。FX・暗号資産は調査/シミュレーションのみで仮想売買対象外。
import { InvestmentLabError } from './errors.mjs';
import { canonicalJson, deepFreeze, sha256Hex } from './util.mjs';

export const ENABLED_MARKETS = deepFreeze({
  JP_EQUITY: { currency: 'JPY' },
  US_EQUITY: { currency: 'USD' },
});

// [パス, 種別]  posint=1以上の整数 / nonneg=0以上の整数 / bps=1..10000の整数
const SPEC = [
  ['account.initialCashMinor', 'posint'],
  ['costs.feeBps', 'nonneg'],
  ['costs.minFeeMinor', 'nonneg'],
  ['costs.spreadBps', 'nonneg'],
  ['costs.slippageBps', 'nonneg'],
  ['risk.maxOrderValueMinor', 'posint'],
  ['risk.maxPositionValueMinor', 'posint'],
  ['risk.maxDailyLossMinor', 'posint'],
  ['risk.maxDrawdownBps', 'bps'],
  ['risk.staleAfterMs', 'posint'],
  ['sizing.fractionBps', 'bps'],
  ['data.maxJumpBps', 'posint'],
  ['report.regimeWindowBars', 'posint'],
  ['report.regimeThresholdBps', 'posint'],
];

const ALLOWED_PATHS = new Set(SPEC.map(([p]) => p));
const ALLOWED_TOP = new Set(['market', 'label', 'account', 'costs', 'risk', 'sizing', 'data', 'report']);
const FORBIDDEN_KEYS = new Set([
  'broker', 'brokerage', 'apikey', 'secret', 'token', 'password',
  'accountid', 'accountnumber', 'credentials', 'endpoint', 'webhook', 'orderurl',
]);

function getPath(obj, path) {
  return path.split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj);
}

function* leaves(obj, prefix = '') {
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) yield* leaves(v, p);
    else yield [p, v];
  }
}

function scanForbidden(obj, prefix = '') {
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (FORBIDDEN_KEYS.has(k.toLowerCase())) {
      throw new InvestmentLabError('FORBIDDEN_CONFIG_KEY', `config key "${p}" is forbidden: this lab has no real-order path`);
    }
    if (k === 'leverage' && v !== 1) {
      throw new InvestmentLabError('LEVERAGE_NOT_ALLOWED', `leverage must be absent or exactly 1 (got ${String(v)})`);
    }
    if ((k === 'margin' || k === 'allowShort' || k === 'short') && v !== false && v !== undefined) {
      throw new InvestmentLabError('SHORT_OR_MARGIN_NOT_ALLOWED', `"${p}" must be absent or false`);
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) scanForbidden(v, p);
  }
}

/**
 * @param {unknown} input 設定JSON
 * @returns 凍結済みの正規化設定（configHash付き）
 */
export function validateConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvestmentLabError('CONFIG_MISSING', 'config must be an object');
  }
  scanForbidden(input);

  const market = input.market;
  if (market === undefined) throw new InvestmentLabError('CONFIG_MISSING', 'market is required');
  if (!Object.hasOwn(ENABLED_MARKETS, market)) {
    throw new InvestmentLabError(
      'MARKET_NOT_ENABLED',
      `market "${String(market)}" is not enabled for paper trading (FX/crypto are research-only here)`,
    );
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_TOP.has(key)) throw new InvestmentLabError('CONFIG_UNKNOWN_KEY', `unknown top-level key "${key}"`);
  }
  for (const [path] of leaves(input)) {
    if (path === 'market' || path === 'label') continue;
    if (!ALLOWED_PATHS.has(path)) throw new InvestmentLabError('CONFIG_UNKNOWN_KEY', `unknown config key "${path}"`);
  }

  const missing = [];
  const invalid = [];
  for (const [path, kind] of SPEC) {
    const v = getPath(input, path);
    if (v === undefined) {
      missing.push(path);
      continue;
    }
    const isInt = Number.isSafeInteger(v);
    const ok =
      (kind === 'posint' && isInt && v >= 1) ||
      (kind === 'nonneg' && isInt && v >= 0) ||
      (kind === 'bps' && isInt && v >= 1 && v <= 10_000);
    if (!ok) invalid.push(`${path} (${kind}, got ${String(v)})`);
  }
  if (missing.length) {
    throw new InvestmentLabError('CONFIG_MISSING', `required settings not defined: ${missing.join(', ')}`, { missing });
  }
  if (invalid.length) {
    throw new InvestmentLabError('CONFIG_INVALID', `invalid settings: ${invalid.join('; ')}`, { invalid });
  }

  const normalized = {
    market,
    currency: ENABLED_MARKETS[market].currency,
    label: typeof input.label === 'string' ? input.label : '',
    account: { initialCashMinor: input.account.initialCashMinor },
    costs: {
      feeBps: input.costs.feeBps,
      minFeeMinor: input.costs.minFeeMinor,
      spreadBps: input.costs.spreadBps,
      slippageBps: input.costs.slippageBps,
    },
    risk: {
      maxOrderValueMinor: input.risk.maxOrderValueMinor,
      maxPositionValueMinor: input.risk.maxPositionValueMinor,
      maxDailyLossMinor: input.risk.maxDailyLossMinor,
      maxDrawdownBps: input.risk.maxDrawdownBps,
      staleAfterMs: input.risk.staleAfterMs,
    },
    sizing: { fractionBps: input.sizing.fractionBps },
    data: { maxJumpBps: input.data.maxJumpBps },
    report: {
      regimeWindowBars: input.report.regimeWindowBars,
      regimeThresholdBps: input.report.regimeThresholdBps,
    },
  };
  normalized.configHash = sha256Hex(canonicalJson(normalized));
  return deepFreeze(normalized);
}
