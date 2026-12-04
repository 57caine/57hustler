import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeRunner, runBacktest } from '../src/backtest.mjs';
import { decideAdoption, validationFromReport } from '../src/improve.mjs';
import { smaCrossStrategy } from '../src/strategy.mjs';
import { chronologicalSplit, createHoldoutVault, selectParams, walkForward } from '../src/validation.mjs';
import { SIX_BARS, datasetFromOhlc, jpCalendar, loadFixtureDataset, testConfig } from './helpers.mjs';

const GRID = [{ fast: 3, slow: 10 }, { fast: 5, slow: 20 }, { fast: 10, slow: 40 }];
const makeStrategy = (p) => smaCrossStrategy(p);

function fixtureRunner() {
  const { calendar, config, dataset } = loadFixtureDataset('jp');
  return { calendar, config, dataset, bars: dataset.bars, runner: makeRunner({ dataset, calendar, config }) };
}

/** 呼び出し時に渡されたバー範囲を記録するラッパー。 */
function spyRunner(runner) {
  const calls = [];
  const spy = (args) => {
    calls.push({ firstT: args.bars[0].t, lastT: args.bars[args.bars.length - 1].t, evalFromMs: args.evalFromMs ?? null, n: args.bars.length });
    return runner(args);
  };
  return { spy, calls };
}

test('分割: 学習・検証・ホールドアウトは重ならず、合わせると元データと一致する', () => {
  const { bars } = fixtureRunner();
  const split = chronologicalSplit(bars, { trainEndMs: bars[119].t, validationEndMs: bars[179].t });
  assert.deepEqual([split.train.length, split.validation.length, split.holdout.length], [120, 60, bars.length - 180]);
  assert.deepEqual([...split.train, ...split.validation, ...split.holdout].map((b) => b.t), bars.map((b) => b.t));
  assert.ok(split.train.at(-1).t < split.validation[0].t && split.validation.at(-1).t < split.holdout[0].t);
});

test('分割: 順序が逆・空の区間は拒否', () => {
  const { bars } = fixtureRunner();
  assert.throws(() => chronologicalSplit(bars, { trainEndMs: bars[50].t, validationEndMs: bars[50].t }), (e) => e.code === 'SPLIT_INVALID');
  assert.throws(() => chronologicalSplit(bars, { trainEndMs: bars[50].t, validationEndMs: bars.at(-1).t }), (e) => e.code === 'SPLIT_EMPTY');
  assert.throws(() => chronologicalSplit(bars, { trainEndMs: bars[0].t - 1, validationEndMs: bars[50].t }), (e) => e.code === 'SPLIT_EMPTY');
});

test('ホールドアウト隔離: 選択に渡せるバーにホールドアウトは含まれず、評価は1回だけ', () => {
  const { bars, runner } = fixtureRunner();
  const vault = createHoldoutVault({ bars, holdoutStartMs: bars[180].t });
  assert.equal(vault.selectionBars.length, 180);
  assert.ok(vault.selectionBars.every((b) => b.t < bars[180].t));
  assert.ok(Object.isFrozen(vault.selectionBars));
  assert.equal(vault.isUsed(), false);

  const report = vault.evaluateOnce(({ warmupBars, holdoutBars }) => runner({
    bars: [...warmupBars, ...holdoutBars], evalFromMs: holdoutBars[0].t, strategy: smaCrossStrategy({ fast: 5, slow: 20 }),
  }));
  assert.equal(report.meta.evaluatedBars, bars.length - 180);
  assert.equal(vault.isUsed(), true);
  assert.throws(() => vault.evaluateOnce(() => 'again'), (e) => e.code === 'HOLDOUT_ALREADY_USED');
});

test('ホールドアウト隔離: パラメータ選択・ウォークフォワードにホールドアウトのバーを渡すと HOLDOUT_LEAK', () => {
  const { bars, runner } = fixtureRunner();
  const holdoutStartMs = bars[180].t;
  assert.throws(
    () => selectParams({ train: bars.slice(0, 120), validation: bars.slice(120, 200), grid: GRID, makeStrategy, runner, holdoutStartMs }),
    (e) => e.code === 'HOLDOUT_LEAK',
  );
  assert.throws(
    () => walkForward({ bars: bars.slice(0, 200), trainLen: 60, testLen: 30, grid: GRID, makeStrategy, runner, holdoutStartMs }),
    (e) => e.code === 'HOLDOUT_LEAK',
  );
});

test('パラメータ選択: 検証区間の成績で選び、ホールドアウト期間のバーは一度も実行器に渡らない', () => {
  const { bars, runner } = fixtureRunner();
  const vault = createHoldoutVault({ bars, holdoutStartMs: bars[180].t });
  const sel = vault.selectionBars;
  const { spy, calls } = spyRunner(runner);
  const out = selectParams({
    train: sel.slice(0, 120), validation: sel.slice(120), grid: GRID, makeStrategy, runner: spy, holdoutStartMs: vault.holdoutStartMs,
  });
  assert.equal(out.candidates.length, GRID.length);
  assert.ok(calls.length === GRID.length * 2);
  assert.ok(calls.every((c) => c.lastT < bars[180].t), 'no runner call may include holdout bars');
  const best = Math.max(...out.candidates.map((c) => c.validationPnlMinor));
  assert.equal(out.chosen.validationPnlMinor, best);
  assert.deepEqual(out.chosen, out.candidates.find((c) => c.validationPnlMinor === best)); // 同点は先頭優先で決定論的
  // 2回やっても同じ
  assert.deepEqual(selectParams({ train: sel.slice(0, 120), validation: sel.slice(120), grid: GRID, makeStrategy, runner }), out);
});

test('ウォークフォワード: 窓は前進して重ならず、学習窓の選択に検証窓(OOS)のバーは使われない', () => {
  const { bars, runner } = fixtureRunner();
  const { spy, calls } = spyRunner(runner);
  const wf = walkForward({ bars, trainLen: 80, testLen: 40, grid: GRID, makeStrategy, runner: spy });
  assert.equal(wf.windows.length, 4); // 開始位置 0,40,80,120（245本）
  for (let i = 0; i < wf.windows.length; i += 1) {
    const w = wf.windows[i];
    assert.ok(w.trainTo < w.testFrom, `window ${i}: test must start after train ends`);
    if (i > 0) assert.ok(wf.windows[i - 1].testTo < w.testFrom, 'test windows must not overlap');
  }
  // 学習窓での評価(evalFromMs=null)は、その窓の学習バーより後ろを見ていない
  const fitCalls = calls.filter((c) => c.evalFromMs === null);
  assert.equal(fitCalls.length, 4 * GRID.length);
  fitCalls.forEach((c) => assert.equal(c.n, 80));
  assert.equal(wf.oosPnlMinorTotal, wf.windows.reduce((s, w) => s + w.oosPnlMinor, 0));
  assert.ok(wf.windows.every((w) => GRID.some((g) => g.fast === w.chosenParams.fast && g.slow === w.chosenParams.slow)));
});

test('ウォークフォワード: データが短い・窓指定が不正なら拒否', () => {
  const { bars, runner } = fixtureRunner();
  assert.throws(() => walkForward({ bars: bars.slice(0, 100), trainLen: 80, testLen: 40, grid: GRID, makeStrategy, runner }), (e) => e.code === 'WALK_FORWARD_TOO_SHORT');
  assert.throws(() => walkForward({ bars, trainLen: 1, testLen: 40, grid: GRID, makeStrategy, runner }), (e) => e.code === 'WALK_FORWARD_INVALID');
  assert.throws(() => walkForward({ bars, trainLen: 80, testLen: 0, grid: GRID, makeStrategy, runner }), (e) => e.code === 'WALK_FORWARD_INVALID');
});

const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const val = (totalPnlMinor, maxDrawdownBps, trades, over = {}) => ({
  totalPnlMinor, maxDrawdownBps, trades, evalFromMs: 1_700_000_000_000, lastBar: '2024-06-28', dataHash: H1, configHash: H2, ...over,
});

test('改善ゲート: 合格基準が未設定・不完全なら旧戦略を維持（自動反映なし）', () => {
  const v = (pnl, dd, trades) => ({ validation: val(pnl, dd, trades) });
  const incumbent = { name: 'old', ...v(100, 500, 10) };
  const candidate = { name: 'new', ...v(10_000, 100, 20) };
  for (const criteria of [undefined, {}, { minPnlImprovementMinor: 1 }, { minPnlImprovementMinor: 1, maxDrawdownBps: 1000, minTrades: 1.5 }]) {
    const r = decideAdoption({ incumbent, candidate, criteria, holdoutTouchedDuringTuning: false });
    assert.deepEqual([r.decision, r.reason, r.autoApply], ['keep_incumbent', 'NO_CRITERIA', false]);
  }
});

test('改善ゲート: ホールドアウトの隔離が確認できなければ旧戦略を維持', () => {
  const criteria = { minPnlImprovementMinor: 1, maxDrawdownBps: 1000, minTrades: 1 };
  const good = { validation: val(999, 1, 5) };
  for (const touched of [true, undefined, 'maybe']) {
    const r = decideAdoption({ incumbent: { name: 'old', validation: val(0, 1, 5) }, candidate: { name: 'new', ...good }, criteria, holdoutTouchedDuringTuning: touched });
    assert.equal(r.decision, 'keep_incumbent');
    assert.equal(r.reason, 'HOLDOUT_NOT_CONFIRMED_ISOLATED');
  }
});

test('改善ゲート: 不合格は理由つきで旧戦略を維持。合格しても人手レビュー対象止まりで自動反映しない', () => {
  const criteria = { minPnlImprovementMinor: 500, maxDrawdownBps: 800, minTrades: 5 };
  const inc = { name: 'old', validation: val(1000, 700, 8) };
  const worse = decideAdoption({ incumbent: inc, candidate: { name: 'c1', validation: val(1200, 900, 3) }, criteria, holdoutTouchedDuringTuning: false });
  assert.equal(worse.decision, 'keep_incumbent');
  assert.equal(worse.reason, 'CRITERIA_NOT_MET');
  assert.equal(worse.failed.length, 3);
  const better = decideAdoption({ incumbent: inc, candidate: { name: 'c2', validation: val(1600, 600, 9) }, criteria, holdoutTouchedDuringTuning: false });
  assert.deepEqual([better.decision, better.autoApply], ['candidate_eligible_for_manual_review', false]);
  const missing = decideAdoption({ incumbent: inc, candidate: { name: 'c3' }, criteria, holdoutTouchedDuringTuning: false });
  assert.equal(missing.reason, 'MISSING_VALIDATION_RESULTS');
});

test('ユニバース: 廃止・上場日との不整合は拒否し、廃止銘柄を含まない定義は生存者バイアスを警告', () => {
  const cal = jpCalendar();
  const config = testConfig();
  const dataset = datasetFromOhlc({ startDate: '2024-04-01', ohlc: SIX_BARS, config });
  const args = { dataset, calendar: cal, config, strategy: smaCrossStrategy({ fast: 2, slow: 3 }) };

  const noDelisted = runBacktest({ ...args, universe: { symbols: [{ symbol: 'T1', listedAt: '2000-01-01', delistedAt: null }] }, windowTo: '2024-04-08' });
  assert.equal(noDelisted.survivorship.status, 'CHECKED_WITH_LIMITS');
  assert.ok(noDelisted.survivorship.issues.some((i) => i.code === 'SURVIVORSHIP_NOT_VERIFIABLE'));

  const withDelisted = runBacktest({
    ...args, windowTo: '2024-04-08',
    universe: { symbols: [{ symbol: 'T1', listedAt: '2000-01-01', delistedAt: null }, { symbol: 'DEAD', listedAt: '2000-01-01', delistedAt: '2023-06-30' }] },
  });
  assert.ok(!withDelisted.survivorship.issues.some((i) => i.code === 'SURVIVORSHIP_NOT_VERIFIABLE'));

  const none = runBacktest(args);
  assert.deepEqual([none.survivorship.checked, none.survivorship.status], [false, 'NOT_VERIFIED']);

  const refuse = (universe, windowTo = '2024-04-08') => assert.throws(() => runBacktest({ ...args, universe, windowTo }), (e) => e.code === 'UNIVERSE_CHECK_FAILED');
  refuse({ symbols: [{ symbol: 'T1', listedAt: '2000-01-01', delistedAt: '2024-04-03' }] }); // 廃止後のバーが存在
  refuse({ symbols: [{ symbol: 'T1', listedAt: '2024-04-02', delistedAt: null }] }); // 上場前のバーが存在
  refuse({ symbols: [{ symbol: 'OTHER', listedAt: '2000-01-01', delistedAt: null }] }); // 銘柄が定義に無い
  refuse({ symbols: [{ symbol: 'T1', listedAt: '2000-01-01', delistedAt: null }] }, '2024-06-30'); // 廃止記録なくデータが途中で終わる
});

test('ユニバース: 廃止予定銘柄を保有したまま終わる場合は、強制売却が未実装であることを警告', () => {
  const cal = jpCalendar();
  const config = testConfig();
  const dataset = datasetFromOhlc({ startDate: '2024-04-01', ohlc: SIX_BARS, config });
  const r = runBacktest({
    dataset, calendar: cal, config,
    strategy: { meta: { name: 'buy1', params: {} }, decide: ({ view }) => ({ action: view.length === 1 ? 'buy' : 'hold', symbol: 'T1', hypothesis: 'h', falsification: 'f', invalidation: 'i', sources: [{ name: 's', observedAtMs: view.at(-1).a }], calibrated: false }) },
    universe: { symbols: [{ symbol: 'T1', listedAt: '2000-01-01', delistedAt: '2024-04-08' }] }, windowTo: '2024-04-08',
  });
  assert.ok(r.survivorship.issues.some((i) => i.code === 'DELISTED_POSITION_NOT_LIQUIDATED'));
});

test('改善ゲート(P0回帰): validation={}・NaN/undefined/null/Infinity/負数/小数/範囲外はすべて旧戦略維持', () => {
  const criteria = { minPnlImprovementMinor: 1, maxDrawdownBps: 100, minTrades: 1 };
  const ok = { name: 'old', validation: val(0, 0, 1) };
  // 以前は {} と {} が CRITERIA_MET になっていた
  const empty = decideAdoption({ incumbent: { name: 'old', validation: {} }, candidate: { name: 'new', validation: {} }, criteria, holdoutTouchedDuringTuning: false });
  assert.deepEqual([empty.decision, empty.reason, empty.autoApply], ['keep_incumbent', 'INVALID_VALIDATION_RESULTS', false]);
  for (const bad of [NaN, undefined, null, Infinity, -Infinity, '5', 1.5]) {
    for (const key of ['totalPnlMinor', 'maxDrawdownBps', 'trades', 'evalFromMs']) {
      if (key === 'evalFromMs' && bad === null) continue; // null = 全期間評価（正当）
      const r = decideAdoption({ incumbent: ok, candidate: { name: 'new', validation: val(100, 50, 5, { [key]: bad }) }, criteria, holdoutTouchedDuringTuning: false });
      assert.equal(r.decision, 'keep_incumbent', `${key}=${String(bad)}`);
      assert.equal(r.reason, 'INVALID_VALIDATION_RESULTS', `${key}=${String(bad)}`);
    }
  }
  for (const over of [{ maxDrawdownBps: -1 }, { maxDrawdownBps: 10_001 }, { trades: -1 }, { dataHash: '' }, { configHash: 'xyz' }, { lastBar: '2024/06/28' }]) {
    const r = decideAdoption({ incumbent: ok, candidate: { name: 'new', validation: val(100, 50, 5, over) }, criteria, holdoutTouchedDuringTuning: false });
    assert.equal(r.reason, 'INVALID_VALIDATION_RESULTS', JSON.stringify(over));
  }
  for (const c of [{ minPnlImprovementMinor: NaN, maxDrawdownBps: 100, minTrades: 1 }, { minPnlImprovementMinor: -1, maxDrawdownBps: 100, minTrades: 1 },
    { minPnlImprovementMinor: 1, maxDrawdownBps: 10_001, minTrades: 1 }, { minPnlImprovementMinor: 1, maxDrawdownBps: 100, minTrades: 0 }, { minPnlImprovementMinor: Infinity, maxDrawdownBps: 100, minTrades: 1 }]) {
    const r = decideAdoption({ incumbent: ok, candidate: { name: 'new', validation: val(100, 50, 5) }, criteria: c, holdoutTouchedDuringTuning: false });
    assert.equal(r.reason, 'NO_CRITERIA', JSON.stringify(c));
  }
});

test('改善ゲート(P0回帰): 評価窓・データ・費用/設定ハッシュが異なる比較は採用しない', () => {
  const criteria = { minPnlImprovementMinor: 1, maxDrawdownBps: 1000, minTrades: 1 };
  const incumbent = { name: 'old', validation: val(0, 100, 5) };
  const good = decideAdoption({ incumbent, candidate: { name: 'new', validation: val(500, 100, 5) }, criteria, holdoutTouchedDuringTuning: false });
  assert.equal(good.decision, 'candidate_eligible_for_manual_review');
  for (const over of [{ evalFromMs: 1_700_000_000_001 }, { lastBar: '2024-06-27' }, { dataHash: 'c'.repeat(64) }, { configHash: 'c'.repeat(64) }]) {
    const r = decideAdoption({ incumbent, candidate: { name: 'new', validation: val(500, 100, 5, over) }, criteria, holdoutTouchedDuringTuning: false });
    assert.deepEqual([r.decision, r.reason, r.autoApply], ['keep_incumbent', 'VALIDATION_NOT_COMPARABLE', false], JSON.stringify(over));
  }
});

test('改善ゲート: validationFromReport は実行結果のハッシュと評価窓を引き継ぐ', () => {
  const dataset = datasetFromOhlc({ startDate: '2024-04-01', ohlc: SIX_BARS, config: testConfig() });
  const report = runBacktest({ dataset, calendar: jpCalendar(), config: testConfig(), strategy: smaCrossStrategy({ fast: 2, slow: 3 }), includeBenchmarks: false });
  const v = validationFromReport(report);
  assert.equal(v.dataHash, report.reproducibility.dataHash);
  assert.equal(v.configHash, report.reproducibility.configHash);
  assert.equal(v.lastBar, '2024-04-08');
  const r = decideAdoption({ incumbent: { name: 'a', validation: v }, candidate: { name: 'b', validation: { ...v, totalPnlMinor: v.totalPnlMinor + 10 } }, criteria: { minPnlImprovementMinor: 1, maxDrawdownBps: 10_000, minTrades: 0 + 1 }, holdoutTouchedDuringTuning: false });
  assert.equal(r.reason, v.trades >= 1 ? 'CRITERIA_MET' : 'CRITERIA_NOT_MET');
});
