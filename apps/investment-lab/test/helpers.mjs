// テスト用ヘルパー。期待値は実装の式を再利用せず、テスト内にリテラルで手計算した数値を書く。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCalendar } from '../src/calendar.mjs';
import { validateConfig } from '../src/config.mjs';
import { buildDataset, parseBarsCsv } from '../src/data.mjs';
import { msToIso } from '../src/util.mjs';

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

export const readFixtureText = (name) => readFileSync(join(fixturesDir, name), 'utf8');
export const readFixtureJson = (name) => JSON.parse(readFixtureText(name));
export const jpCalendar = () => createCalendar(readFixtureJson('calendar_jp_2024.json'));
export const usCalendar = () => createCalendar(readFixtureJson('calendar_us_2024.json'));

/** 手計算用の設定（fixtures/config_*.json とは別。数値は各テストの期待値と対応）。 */
export function testConfigInput(overrides = {}) {
  const base = {
    market: 'JP_EQUITY',
    account: { initialCashMinor: 1_000_000 },
    costs: { feeBps: 10, minFeeMinor: 100, spreadBps: 10, slippageBps: 5 },
    risk: {
      maxOrderValueMinor: 600_000,
      maxPositionValueMinor: 600_000,
      maxDailyLossMinor: 200_000,
      maxDrawdownBps: 3000,
      staleAfterMs: 10 * 86_400_000,
    },
    sizing: { fractionBps: 5000 },
    data: { maxJumpBps: 3000 },
    report: { regimeWindowBars: 3, regimeThresholdBps: 200 },
  };
  const merged = structuredClone(base);
  for (const [section, values] of Object.entries(overrides)) {
    merged[section] = typeof values === 'object' ? { ...merged[section], ...values } : values;
  }
  return merged;
}
export const testConfig = (overrides) => validateConfig(testConfigInput(overrides));

export const FIXTURE_META = Object.freeze({
  source: 'FIXTURE:test',
  license: 'none',
  delayMinutes: 15,
  retrievedAt: '2026-11-29T00:00:00Z',
  isFixture: true,
  knownGaps: [],
});

/** [open, high, low, close] の配列から、カレンダー整合した行（parseBarsCsv と同じ形）を作る。 */
export function rowsFromOhlc({
  calendar, startDate, ohlc, symbol = 'T1', currency = 'JPY', source = 'FIXTURE:test',
  dataVersion = 'v1', delayMinutes = 15, skipIndexes = [],
}) {
  const days = calendar.tradingDays(startDate, calendar.coverage.to).slice(0, ohlc.length + skipIndexes.length);
  const rows = [];
  let k = 0;
  days.forEach((date, i) => {
    if (skipIndexes.includes(i)) return;
    const [open, high, low, close] = ohlc[k];
    const s = calendar.session(date);
    rows.push({
      line: k + 2, badWidth: false, symbol, market: calendar.market, currency,
      eventTime: msToIso(s.openMs), availableAt: msToIso(s.closeMs + delayMinutes * 60_000),
      open: String(open), high: String(high), low: String(low), close: String(close),
      volume: '1000', source, dataVersion,
    });
    k += 1;
  });
  return rows;
}

export function datasetFromRows(rows, { calendar = jpCalendar(), config = testConfig(), meta = FIXTURE_META, corporateActions = [] } = {}) {
  return buildDataset({ rows, meta, calendar, config, corporateActions });
}

export function datasetFromOhlc(opts) {
  const calendar = opts.calendar ?? jpCalendar();
  const rows = rowsFromOhlc({ ...opts, calendar });
  return datasetFromRows(rows, { calendar, config: opts.config ?? testConfig(), meta: opts.meta ?? FIXTURE_META, corporateActions: opts.corporateActions ?? [] });
}

/** 手計算テスト用の6本。買い→引け後に売り の動きが分かりやすい値。 */
export const SIX_BARS = Object.freeze([
  [10000, 10100, 9900, 10000],
  [10000, 10600, 9950, 10500],
  [10500, 10900, 10400, 10800],
  [10900, 11100, 10800, 11000],
  [11000, 11300, 10950, 11200],
  [11200, 11300, 11100, 11250],
]);

export function loadFixtureDataset(kind) {
  const calendar = kind === 'jp' ? jpCalendar() : usCalendar();
  const config = validateConfig(readFixtureJson(`config_${kind}.json`));
  const dataset = buildDataset({
    rows: parseBarsCsv(readFixtureText(`${kind}_bars.csv`)),
    meta: readFixtureJson(`${kind}_bars.meta.json`), calendar, config,
  });
  return { calendar, config, dataset };
}

/** 判断に必要な項目を満たした、テスト用のスクリプト戦略。 */
export function scriptedStrategy(name, fn) {
  return {
    meta: { name, params: {} },
    decide(ctx) {
      const action = fn(ctx) ?? 'hold';
      const last = ctx.view[ctx.view.length - 1];
      return {
        action, symbol: last.symbol,
        hypothesis: 'テスト用の仮説', falsification: 'テスト用の反証条件', invalidation: 'テスト用の無効化条件',
        sources: [{ name: 'test', observedAtMs: last.a }],
        regime: 'test', confidence: null, calibrated: false, setupQuality: 0, riskState: 'normal', toxicFlow: false,
      };
    },
  };
}
