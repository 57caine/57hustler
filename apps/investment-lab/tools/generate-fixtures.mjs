#!/usr/bin/env node
// 架空(FIXTURE)の日足データ生成。線形合同法の固定シードなので完全に再現可能。実在銘柄・実在価格とは無関係。
// 使い方: node tools/generate-fixtures.mjs   （fixtures/ 配下のCSVを再生成）
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCalendar } from '../src/calendar.mjs';
import { msToIso } from '../src/util.mjs';

export const FIXTURE_SOURCE = 'FIXTURE:synthetic-lcg-v1';
export const FIXTURE_DATA_VERSION = 'fixture-v1';
export const HEADER = 'symbol,market,currency,eventTime,availableAt,open,high,low,close,volume,source,dataVersion';

export function generateCsv({ calendar, symbol, market, currency, startCloseMinor, seed, delayMinutes = 15 }) {
  let state = seed >>> 0;
  const rnd = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state;
  };
  const lines = [HEADER];
  let prevClose = startCloseMinor;
  for (const date of calendar.tradingDays(calendar.coverage.from, calendar.coverage.to)) {
    const s = calendar.session(date);
    const gapBps = (rnd() % 101) - 50;
    const open = Math.max(1, prevClose + Math.trunc((prevClose * gapBps) / 10_000));
    const retBps = (rnd() % 401) - 195;
    const close = Math.max(1, open + Math.trunc((open * retBps) / 10_000));
    const high = Math.max(open, close) + Math.trunc((open * (rnd() % 100)) / 10_000);
    const low = Math.max(1, Math.min(open, close) - Math.trunc((open * (rnd() % 100)) / 10_000));
    const volume = 100_000 + (rnd() % 900_000);
    lines.push([
      symbol, market, currency, msToIso(s.openMs), msToIso(s.closeMs + delayMinutes * 60_000),
      open, high, low, close, volume, FIXTURE_SOURCE, FIXTURE_DATA_VERSION,
    ].join(','));
    prevClose = close;
  }
  return `${lines.join('\n')}\n`;
}

export const FIXTURE_SPECS = [
  { file: 'jp_bars.csv', calendarFile: 'calendar_jp_2024.json', symbol: 'FIXJP', market: 'JP_EQUITY', currency: 'JPY', startCloseMinor: 2000, seed: 20261129 },
  { file: 'us_bars.csv', calendarFile: 'calendar_us_2024.json', symbol: 'FIXUS', market: 'US_EQUITY', currency: 'USD', startCloseMinor: 15000, seed: 20261130 },
];

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, '..', 'fixtures');

export function generateAll() {
  const out = {};
  for (const spec of FIXTURE_SPECS) {
    const calendar = createCalendar(JSON.parse(readFileSync(join(fixturesDir, spec.calendarFile), 'utf8')));
    out[spec.file] = generateCsv({ ...spec, calendar });
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const [file, csv] of Object.entries(generateAll())) {
    writeFileSync(join(fixturesDir, file), csv);
    process.stdout.write(`wrote fixtures/${file} (${csv.split('\n').length - 2} bars)\n`);
  }
}
