import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCalendar } from '../src/calendar.mjs';
import { validateConfig } from '../src/config.mjs';
import { createRiskEngine } from '../src/risk.mjs';
import { msToIso } from '../src/util.mjs';
import { jpCalendar, readFixtureJson, testConfigInput, usCalendar } from './helpers.mjs';

const REQUIRED_PATHS = [
  'account.initialCashMinor', 'costs.feeBps', 'costs.minFeeMinor', 'costs.spreadBps', 'costs.slippageBps',
  'risk.maxOrderValueMinor', 'risk.maxPositionValueMinor', 'risk.maxDailyLossMinor', 'risk.maxDrawdownBps',
  'risk.staleAfterMs', 'sizing.fractionBps', 'data.maxJumpBps', 'report.regimeWindowBars', 'report.regimeThresholdBps',
];

function without(path) {
  const cfg = testConfigInput();
  const keys = path.split('.');
  let node = cfg;
  for (const k of keys.slice(0, -1)) node = node[k];
  delete node[keys[keys.length - 1]];
  return cfg;
}

test('設定: 正常な設定は凍結され、同じ入力なら同じハッシュ、値が違えばハッシュも変わる', () => {
  const a = validateConfig(testConfigInput());
  const b = validateConfig(testConfigInput());
  assert.equal(a.configHash, b.configHash);
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.risk));
  assert.throws(() => { a.risk.maxOrderValueMinor = 1; }, TypeError);
  const changed = validateConfig(testConfigInput({ costs: { feeBps: 11 } }));
  assert.notEqual(a.configHash, changed.configHash);
});

test('設定: 必須項目が1つでも未定義なら CONFIG_MISSING（取引拒否）', () => {
  for (const path of REQUIRED_PATHS) {
    assert.throws(() => validateConfig(without(path)), (e) => e.code === 'CONFIG_MISSING' && e.message.includes(path), path);
  }
  assert.throws(() => validateConfig({}), (e) => e.code === 'CONFIG_MISSING');
  assert.throws(() => validateConfig(null), (e) => e.code === 'CONFIG_MISSING');
});

test('設定: 小数・負数・範囲外は CONFIG_INVALID（金額は整数のみ）', () => {
  const bad = [
    ['account.initialCashMinor', 1.5], ['account.initialCashMinor', 0], ['costs.feeBps', -1],
    ['risk.maxDrawdownBps', 0], ['risk.maxDrawdownBps', 10_001], ['sizing.fractionBps', 0],
    ['risk.maxOrderValueMinor', Number.NaN], ['risk.staleAfterMs', '100'],
  ];
  for (const [path, value] of bad) {
    const cfg = testConfigInput();
    const [section, key] = path.split('.');
    cfg[section][key] = value;
    assert.throws(() => validateConfig(cfg), (e) => e.code === 'CONFIG_INVALID', `${path}=${String(value)}`);
  }
});

test('設定: 証券会社・APIキー・口座・エンドポイント等のキーは拒否（実注文経路なし）', () => {
  for (const key of ['broker', 'apiKey', 'secret', 'accountId', 'endpoint', 'credentials', 'webhook']) {
    const top = { ...testConfigInput(), [key]: 'x' };
    assert.throws(() => validateConfig(top), (e) => e.code === 'FORBIDDEN_CONFIG_KEY', key);
    const nested = testConfigInput();
    nested.risk[key] = 'x';
    assert.throws(() => validateConfig(nested), (e) => e.code === 'FORBIDDEN_CONFIG_KEY', `risk.${key}`);
  }
});

test('設定: レバレッジ・信用・空売りの有効化は拒否', () => {
  const lev = testConfigInput();
  lev.risk.leverage = 2;
  assert.throws(() => validateConfig(lev), (e) => e.code === 'LEVERAGE_NOT_ALLOWED');
  const short = testConfigInput();
  short.risk.allowShort = true;
  assert.throws(() => validateConfig(short), (e) => e.code === 'SHORT_OR_MARGIN_NOT_ALLOWED');
  const margin = testConfigInput();
  margin.account.margin = true;
  assert.throws(() => validateConfig(margin), (e) => e.code === 'SHORT_OR_MARGIN_NOT_ALLOWED');
});

test('設定: FX・暗号資産は仮想売買の対象外。未知のキーも拒否', () => {
  for (const market of ['FX', 'CRYPTO', 'jp_equity', undefined]) {
    const cfg = { ...testConfigInput(), market };
    assert.throws(() => validateConfig(cfg), (e) => ['MARKET_NOT_ENABLED', 'CONFIG_MISSING'].includes(e.code), String(market));
  }
  assert.throws(() => validateConfig({ ...testConfigInput(), extra: 1 }), (e) => e.code === 'CONFIG_UNKNOWN_KEY');
  const nested = testConfigInput();
  nested.costs.surprise = 1;
  assert.throws(() => validateConfig(nested), (e) => e.code === 'CONFIG_UNKNOWN_KEY');
});

test('リスクエンジン: 上限が1つでも未定義・不正なら生成できない（取引拒否）', () => {
  const limits = validateConfig(testConfigInput()).risk;
  assert.ok(createRiskEngine(limits));
  for (const k of Object.keys(limits)) {
    assert.throws(() => createRiskEngine({ ...limits, [k]: undefined }), (e) => e.code === 'CONFIG_MISSING', k);
    assert.throws(() => createRiskEngine({ ...limits, [k]: 0 }), (e) => e.code === 'CONFIG_MISSING', k);
  }
  assert.throws(() => createRiskEngine(undefined), (e) => e.code === 'CONFIG_MISSING');
});

test('カレンダー: 日本の休場（年始・振替休日・祝日・大納会翌日の12/31）と週末', () => {
  const jp = jpCalendar();
  for (const d of ['2024-01-01', '2024-01-02', '2024-01-03', '2024-02-12', '2024-11-04', '2024-12-31', '2024-01-06', '2024-01-07']) {
    assert.equal(jp.isTradingDay(d), false, d);
  }
  for (const d of ['2024-01-04', '2024-02-13', '2024-11-05', '2024-12-30']) assert.equal(jp.isTradingDay(d), true, d);
  assert.equal(jp.tradingDays('2024-01-01', '2024-01-10').join(), '2024-01-04,2024-01-05,2024-01-09,2024-01-10');
});

test('カレンダー: 日本の引け時刻は 2024-11-05 から 15:00 → 15:30', () => {
  const jp = jpCalendar();
  assert.equal(msToIso(jp.session('2024-11-01').openMs), '2024-11-01T00:00:00.000Z');
  assert.equal(msToIso(jp.session('2024-11-01').closeMs), '2024-11-01T06:00:00.000Z');
  assert.equal(msToIso(jp.session('2024-11-05').closeMs), '2024-11-05T06:30:00.000Z');
});

test('カレンダー: 米国の夏時間（3/10開始・11/3終了）でUTC換算が正しく切り替わる', () => {
  const us = usCalendar();
  assert.equal(msToIso(us.session('2024-03-08').openMs), '2024-03-08T14:30:00.000Z');
  assert.equal(msToIso(us.session('2024-03-11').openMs), '2024-03-11T13:30:00.000Z');
  assert.equal(msToIso(us.session('2024-03-08').closeMs), '2024-03-08T21:00:00.000Z');
  assert.equal(msToIso(us.session('2024-03-11').closeMs), '2024-03-11T20:00:00.000Z');
  assert.equal(msToIso(us.session('2024-11-01').openMs), '2024-11-01T13:30:00.000Z');
  assert.equal(msToIso(us.session('2024-11-04').openMs), '2024-11-04T14:30:00.000Z');
});

test('カレンダー: 米国の休場と半日取引', () => {
  const us = usCalendar();
  for (const d of ['2024-11-28', '2024-12-25', '2024-07-04', '2024-03-29']) assert.equal(us.isTradingDay(d), false, d);
  assert.equal(msToIso(us.session('2024-11-29').closeMs), '2024-11-29T18:00:00.000Z'); // 13:00 EST
  assert.equal(msToIso(us.session('2024-07-03').closeMs), '2024-07-03T17:00:00.000Z'); // 13:00 EDT
  assert.equal(msToIso(us.session('2024-12-24').closeMs), '2024-12-24T18:00:00.000Z');
});

test('カレンダー: 現地日付の判定とセッション境界（始値含む・引け含まず）', () => {
  const us = usCalendar();
  const open = us.session('2024-03-11').openMs;
  assert.equal(us.localDate(open), '2024-03-11');
  assert.equal(us.isWithinSession(open), true);
  assert.equal(us.isWithinSession(open - 1), false);
  assert.equal(us.isWithinSession(us.session('2024-03-11').closeMs), false);
  assert.equal(us.isWithinSession(us.session('2024-03-11').closeMs - 1), true);
  assert.equal(us.isWithinSession(Date.UTC(2024, 2, 9, 15, 0)), false); // 土曜
});

test('カレンダー: カバー範囲外の日付は営業日扱いせず例外（黙って通さない）', () => {
  const jp = jpCalendar();
  assert.throws(() => jp.isTradingDay('2025-01-06'), (e) => e.code === 'CALENDAR_OUT_OF_RANGE');
  assert.throws(() => jp.session('2023-12-29'), (e) => e.code === 'CALENDAR_OUT_OF_RANGE');
  assert.throws(() => jp.tradingDays('2024-12-20', '2025-01-10'), (e) => e.code === 'CALENDAR_OUT_OF_RANGE');
});

test('カレンダー: 定義の不備（カバー範囲・出所・fixture区分の欠落）は拒否', () => {
  const def = readFixtureJson('calendar_jp_2024.json');
  for (const k of ['coverage', 'source', 'license', 'isFixture', 'holidays', 'tz']) {
    const broken = { ...def };
    delete broken[k];
    assert.throws(() => createCalendar(broken), (e) => e.code === 'CALENDAR_INVALID', k);
  }
  assert.throws(() => createCalendar({ ...def, holidays: ['2024/01/01'] }), (e) => e.code === 'CALENDAR_INVALID');
  assert.equal(jpCalendar().isFixture, true);
});
