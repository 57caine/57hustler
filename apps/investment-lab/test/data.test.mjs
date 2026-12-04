import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertUsable, createPointInTime, parseBarsCsv, validateCorporateActions } from '../src/data.mjs';
import { runBacktest } from '../src/backtest.mjs';
import { holdStrategy } from '../src/strategy.mjs';
import { validateConfig } from '../src/config.mjs';
import { FIXTURE_META, SIX_BARS, datasetFromOhlc, datasetFromRows, jpCalendar, rowsFromOhlc, testConfig, testConfigInput, usCalendar } from './helpers.mjs';

const START = '2024-04-01';
const codes = (ds, severity) => ds.issues.filter((i) => !severity || i.severity === severity).map((i) => i.code);
const freshRows = () => rowsFromOhlc({ calendar: jpCalendar(), startDate: START, ohlc: SIX_BARS });

test('データ: 正常な日足は検証を通り、バーは凍結され、出所・遅延・fixture区分を保持', () => {
  const ds = datasetFromRows(freshRows());
  assert.equal(ds.ok, true);
  assert.equal(ds.bars.length, 6);
  assert.ok(Object.isFrozen(ds.bars[0]));
  assert.equal(ds.provenance.isFixture, true);
  assert.equal(ds.provenance.delayMinutes, 15);
  assert.deepEqual(ds.provenance.sources, ['FIXTURE:test']);
});

test('データ: NaN・空・負数・小数・0価格は INVALID_NUMBER で拒否', () => {
  for (const [field, value] of [['close', 'NaN'], ['open', ''], ['high', '-5'], ['low', '12.5'], ['close', '0'], ['volume', '-1'], ['open', 'abc']]) {
    const rows = freshRows();
    rows[2][field] = value;
    const ds = datasetFromRows(rows);
    assert.equal(ds.ok, false, `${field}=${value}`);
    assert.ok(codes(ds, 'error').includes('INVALID_NUMBER'), `${field}=${value}`);
    assert.deepEqual(ds.bars, []);
  }
});

test('データ: OHLCの矛盾（高値が終値未満・安値が始値超）は INVALID_OHLC', () => {
  const a = freshRows();
  a[1].high = '10000'; // close=10500 より低い
  assert.ok(codes(datasetFromRows(a), 'error').includes('INVALID_OHLC'));
  const b = freshRows();
  b[1].low = '10200'; // open=10000 より高い
  assert.ok(codes(datasetFromRows(b), 'error').includes('INVALID_OHLC'));
});

test('データ: 完全一致の重複は警告つきで除去、内容が食い違う重複は拒否', () => {
  const rows = freshRows();
  rows.splice(3, 0, { ...rows[2], line: 99 });
  const dup = datasetFromRows(rows);
  assert.equal(dup.ok, true);
  assert.equal(dup.bars.length, 6);
  assert.ok(codes(dup, 'warning').includes('DUPLICATE_DROPPED'));

  const conflict = freshRows();
  conflict.splice(3, 0, { ...conflict[2], line: 99, close: '10799' });
  const bad = datasetFromRows(conflict);
  assert.equal(bad.ok, false);
  assert.ok(codes(bad, 'error').includes('DUPLICATE_CONFLICT'));
});

test('データ: 時系列が逆順なら拒否（黙って並べ替えない）', () => {
  const rows = freshRows();
  [rows[2], rows[3]] = [rows[3], rows[2]];
  const ds = datasetFromRows(rows);
  assert.equal(ds.ok, false);
  assert.ok(codes(ds, 'error').includes('OUT_OF_ORDER'));
});

test('データ: 休場日・土曜のバー、セッション開始と異なる時刻は拒否', () => {
  const sat = freshRows();
  sat[0].eventTime = '2024-04-06T00:00:00.000Z';
  assert.ok(codes(datasetFromRows(sat), 'error').includes('NON_TRADING_DAY'));
  const holiday = freshRows();
  holiday[0].eventTime = '2024-04-29T00:00:00.000Z'; // 昭和の日
  assert.ok(codes(datasetFromRows(holiday), 'error').includes('NON_TRADING_DAY'));
  const wrongTime = freshRows();
  wrongTime[0].eventTime = '2024-04-01T01:00:00.000Z';
  assert.ok(codes(datasetFromRows(wrongTime), 'error').includes('EVENT_TIME_NOT_SESSION_OPEN'));
});

test('データ: 引け前に「利用可能」とされたバー（未来情報）と、宣言遅延より早い利用可能時刻は拒否', () => {
  const early = freshRows();
  early[1].availableAt = '2024-04-02T05:59:00.000Z'; // 引け15:00JST=06:00Z より前
  assert.ok(codes(datasetFromRows(early), 'error').includes('AVAILABLE_BEFORE_CLOSE'));
  const noDelay = freshRows();
  noDelay[1].availableAt = '2024-04-02T06:05:00.000Z'; // 引け後だが遅延15分より前
  assert.ok(codes(datasetFromRows(noDelay), 'error').includes('AVAILABLE_BEFORE_DECLARED_DELAY'));
});

test('データ: タイムゾーン不明の時刻文字列は拒否', () => {
  const rows = freshRows();
  rows[0].eventTime = '2024-04-01 09:00:00';
  rows[1].availableAt = '2024-04-02T15:15:00+09:00';
  const ds = datasetFromRows(rows);
  assert.equal(ds.issues.filter((i) => i.code === 'INVALID_TIMESTAMP').length, 2);
});

test('データ: 登録のない急騰落は OUTLIER_JUMP。分割を登録した日だけ許容', () => {
  const halved = [...SIX_BARS.slice(0, 3), [5400, 5500, 5300, 5400], [5400, 5600, 5300, 5500]];
  const rows = rowsFromOhlc({ calendar: jpCalendar(), startDate: START, ohlc: halved });
  const ds = datasetFromRows(rows);
  assert.equal(ds.ok, false);
  assert.ok(codes(ds, 'error').includes('OUTLIER_JUMP'));

  const split = [{ type: 'split', symbol: 'T1', exDate: '2024-04-04', ratio: { num: 2, den: 1 } }];
  const ok = datasetFromRows(rows, { corporateActions: split });
  assert.equal(ok.ok, true);
});

test('データ: 欠損日は警告（既知の欠損か未宣言かを区別）で、バーは作らない', () => {
  const rows = rowsFromOhlc({ calendar: jpCalendar(), startDate: START, ohlc: SIX_BARS.slice(0, 5), skipIndexes: [2] });
  const ds = datasetFromRows(rows);
  assert.equal(ds.ok, true);
  assert.equal(ds.bars.length, 5);
  const gap = ds.issues.find((i) => i.code === 'MISSING_BAR');
  assert.equal(gap.severity, 'warning');
  assert.match(gap.detail, /2024-04-03.*undeclared/);
  const declared = datasetFromRows(rows, { meta: { ...FIXTURE_META, knownGaps: ['2024-04-03'] } });
  assert.match(declared.issues.find((i) => i.code === 'MISSING_BAR').detail, /declared in meta\.knownGaps/);
});

test('データ: 通貨・市場の不一致、複数銘柄は拒否（通貨換算は未実装）', () => {
  const usd = rowsFromOhlc({ calendar: jpCalendar(), startDate: START, ohlc: SIX_BARS, currency: 'USD' });
  assert.ok(codes(datasetFromRows(usd), 'error').includes('CURRENCY_MISMATCH'));
  const mkt = freshRows();
  mkt[0].market = 'US_EQUITY';
  assert.ok(codes(datasetFromRows(mkt), 'error').includes('MARKET_MISMATCH'));
  const multi = freshRows();
  multi[3].symbol = 'T2';
  assert.ok(codes(datasetFromRows(multi), 'error').includes('MULTI_SYMBOL_UNSUPPORTED'));
});

test('データ: 架空データは FIXTURE ラベルとメタが一致しなければ拒否（実データ偽装・架空データの実データ扱いを防ぐ）', () => {
  const unlabelled = rowsFromOhlc({ calendar: jpCalendar(), startDate: START, ohlc: SIX_BARS, source: 'vendor-x' });
  assert.ok(codes(datasetFromRows(unlabelled), 'error').includes('FIXTURE_LABEL_MISMATCH')); // meta.isFixture=true だが source が FIXTURE: でない
  const claimsReal = freshRows();
  assert.ok(codes(datasetFromRows(claimsReal, { meta: { ...FIXTURE_META, isFixture: false } }), 'error').includes('FIXTURE_LABEL_MISMATCH'));
  const real = datasetFromOhlc({ startDate: START, ohlc: SIX_BARS, source: 'LOCAL:vendor-x', meta: { ...FIXTURE_META, isFixture: false, source: 'LOCAL:vendor-x' } });
  assert.equal(real.ok, true);
  assert.equal(real.provenance.isFixture, false);
});

test('データ: メタ情報（取得元・ライセンス・遅延・取得日時・既知の欠損）が欠けていれば読み込み自体を拒否', () => {
  for (const k of ['source', 'license', 'delayMinutes', 'retrievedAt', 'isFixture', 'knownGaps']) {
    const meta = { ...FIXTURE_META };
    delete meta[k];
    assert.throws(() => datasetFromRows(freshRows(), { meta }), (e) => e.code === 'DATA_META_MISSING' && e.message.includes(k), k);
  }
  assert.throws(() => datasetFromRows(freshRows(), { meta: null }), (e) => e.code === 'DATA_META_MISSING');
});

test('データ: データ版の混在は警告', () => {
  const rows = freshRows();
  rows[3].dataVersion = 'v2';
  const ds = datasetFromRows(rows);
  assert.equal(ds.ok, true);
  assert.ok(codes(ds, 'warning').includes('MIXED_DATA_VERSIONS'));
});

test('CSV: 引用符・列不足・空は拒否、列数不一致の行は検出', () => {
  assert.throws(() => parseBarsCsv(''), (e) => e.code === 'DATA_EMPTY');
  assert.throws(() => parseBarsCsv('a,b\n1,2'), (e) => e.code === 'DATA_COLUMNS_MISSING');
  assert.throws(() => parseBarsCsv('symbol,"x"\n'), (e) => e.code === 'CSV_UNSUPPORTED');
  const header = 'symbol,market,currency,eventTime,availableAt,open,high,low,close,volume,source,dataVersion';
  const rows = parseBarsCsv(`${header}\nT1,JP_EQUITY,JPY,2024-04-01T00:00:00.000Z`);
  assert.equal(rows[0].badWidth, true);
  assert.ok(codes(datasetFromRows(rows), 'error').includes('ROW_WIDTH'));
});

test('データ: 検証に失敗したデータセットは取引・バックテストに使えない', () => {
  const rows = freshRows();
  rows[1].close = 'NaN';
  const bad = datasetFromRows(rows);
  assert.throws(() => assertUsable(bad), (e) => e.code === 'DATASET_NOT_USABLE');
  assert.throws(
    () => runBacktest({ dataset: bad, calendar: jpCalendar(), config: testConfig(), strategy: holdStrategy() }),
    (e) => e.code === 'DATASET_NOT_USABLE',
  );
  assert.throws(() => assertUsable({ ok: true, bars: [] }), (e) => e.code === 'DATASET_NOT_USABLE');
});

test('時点整合: asOf(t) は availableAt <= t のバーだけを返す（直前の1ミリ秒では見えない）', () => {
  const cal = jpCalendar();
  const ds = datasetFromRows(freshRows(), { calendar: cal });
  const pit = createPointInTime(ds.bars, [], cal);
  const k = 2;
  assert.equal(pit.asOf(ds.bars[k].a).length, k + 1);
  assert.equal(pit.asOf(ds.bars[k].a - 1).length, k);
  assert.equal(pit.asOf(ds.bars[0].a - 1).length, 0);
  assert.equal(pit.asOf(ds.bars[5].a + 10 ** 9).length, 6);
});

test('時点整合: 株式分割の遡及調整は ex-date を迎えるまでは見えない（将来の分割を知らない）', () => {
  const cal = jpCalendar();
  const ohlc = [[10000, 10100, 9900, 10000], [10000, 10100, 9900, 10000], [10000, 10100, 9900, 10000],
    [5000, 5100, 4900, 5000], [5000, 5100, 4900, 5000]];
  const split = [{ type: 'split', symbol: 'T1', exDate: '2024-04-04', ratio: { num: 2, den: 1 } }];
  const rows = rowsFromOhlc({ calendar: cal, startDate: START, ohlc });
  const ds = datasetFromRows(rows, { calendar: cal, corporateActions: split });
  assert.equal(ds.ok, true);
  const pit = createPointInTime(ds.bars, split, cal);

  const before = pit.asOf(ds.bars[2].a); // 4/3引け後: ex-date(4/4)前
  assert.equal(before[0].close, 10000);
  assert.equal(before[0].adjusted, undefined);

  const after = pit.asOf(ds.bars[3].a); // 4/4引け後: 分割後
  assert.equal(after[0].close, 5000);
  assert.equal(after[0].volume, 2000);
  assert.equal(after[0].adjusted, true);
  assert.equal(after[3].close, 5000);
  assert.equal(after[3].adjusted, undefined);
  assert.equal(ds.bars[0].close, 10000); // 生バーは変更されない
});

test('企業行動: 不正な定義は拒否', () => {
  assert.throws(() => validateCorporateActions([{ type: 'split', symbol: 'T1', exDate: '2024-04-04', ratio: { num: 0, den: 1 } }]), (e) => e.code === 'CORPORATE_ACTION_INVALID');
  assert.throws(() => validateCorporateActions([{ type: 'dividend', symbol: 'T1', exDate: '2024-04-04', amountPerShareMinor: -1 }]), (e) => e.code === 'CORPORATE_ACTION_INVALID');
  assert.throws(() => validateCorporateActions([{ type: 'merger', symbol: 'T1', exDate: '2024-04-04' }]), (e) => e.code === 'CORPORATE_ACTION_INVALID');
  assert.throws(() => validateCorporateActions([{ type: 'split', symbol: 'T1', exDate: 'x', ratio: { num: 2, den: 1 } }]), (e) => e.code === 'CORPORATE_ACTION_INVALID');
});

test('データ: 米国カレンダー(DST・半日取引)のバーは、通貨が一致する設定でのみ受け付ける', () => {
  const us = usCalendar();
  const ohlc = SIX_BARS.map((b) => b.map((x) => x + 1000));
  const jpyConfig = datasetFromOhlc({ calendar: us, startDate: '2024-03-08', ohlc, currency: 'USD', symbol: 'U1' });
  assert.equal(jpyConfig.ok, false); // 設定はJPY: 通貨不一致は拒否（通貨換算は未実装）
  assert.ok(codes(jpyConfig, 'error').includes('CURRENCY_MISMATCH'));

  const usdConfig = validateConfig({ ...testConfigInput(), market: 'US_EQUITY' });
  const ok = datasetFromOhlc({ calendar: us, startDate: '2024-03-08', ohlc, currency: 'USD', symbol: 'U1', config: usdConfig });
  assert.equal(ok.ok, true, JSON.stringify(ok.issues));
  assert.equal(new Date(ok.bars[0].t).toISOString(), '2024-03-08T14:30:00.000Z'); // EST
  assert.equal(new Date(ok.bars[1].t).toISOString(), '2024-03-11T13:30:00.000Z'); // EDT（夏時間開始後）
});

test('時点整合(P0回帰): availableAt が逆転したデータは拒否し、直接渡しても未来バーを返さない', () => {
  const rows = freshRows();
  // 4/1 のバーの availableAt を 4/3 のバーの availableAt に変更（4/2 の時点で4/1が見えてはならない順序逆転ではなく、4/1が4/2より遅く公表される）
  rows[0] = { ...rows[0], availableAt: rows[2].availableAt };
  const ds = datasetFromRows(rows);
  assert.equal(ds.ok, false);
  assert.ok(codes(ds, 'error').includes('AVAILABLE_AT_NOT_MONOTONIC'));
  assert.throws(() => assertUsable(ds), (e) => e.code === 'DATASET_NOT_USABLE');

  // 検証を経ない生配列でも、各バーの a <= asOf だけが返る（二分探索の単調性仮定に依存しない）
  const clean = datasetFromRows(freshRows());
  const bars = clean.bars.map((b, i) => (i === 0 ? { ...b, a: clean.bars[2].a } : b));
  const pit = createPointInTime(bars, [], jpCalendar());
  const atBar2 = pit.asOf(bars[1].a);
  assert.ok(atBar2.every((b) => b.a <= bars[1].a), 'no bar with availableAt after the query time');
  assert.equal(atBar2.length, 1);
  assert.equal(atBar2[0].t, bars[1].t);
  assert.equal(pit.asOf(bars[2].a).length, 3);
});

test('時点整合(P1): 別銘柄の株式分割で過去バーを調整しない', () => {
  const ds = datasetFromRows(freshRows());
  const cal = jpCalendar();
  const other = [{ type: 'split', symbol: 'OTHER', exDate: '2024-04-05', ratio: { num: 2, den: 1 } }];
  const view = createPointInTime(ds.bars, other, cal).asOf(ds.bars[5].a);
  assert.equal(view.length, 6);
  assert.ok(view.every((b) => b.adjusted !== true && b.close === ds.bars.find((x) => x.t === b.t).close));
  const own = [{ type: 'split', symbol: 'T1', exDate: '2024-04-05', ratio: { num: 2, den: 1 } }];
  assert.ok(createPointInTime(ds.bars, own, cal).asOf(ds.bars[5].a).some((b) => b.adjusted === true));
});
