// 検証設計: 時系列分割・ウォークフォワード・ホールドアウト隔離。
//
// 隔離の仕組み:
// - パラメータ選択関数（selectParams / walkForward）は ホールドアウト期間のバーを受け取れない（渡されたら HOLDOUT_LEAK）。
// - ホールドアウトは createHoldoutVault 経由で「1回だけ」評価できる。2回目は HOLDOUT_ALREADY_USED。
//   最終評価後の再調整はコード上できないので、やり直す場合は新しい期間（新しいvault）が必要になる。
import { InvestmentLabError } from './errors.mjs';

export function chronologicalSplit(bars, { trainEndMs, validationEndMs }) {
  if (!(Number.isFinite(trainEndMs) && Number.isFinite(validationEndMs) && trainEndMs < validationEndMs)) {
    throw new InvestmentLabError('SPLIT_INVALID', 'need trainEndMs < validationEndMs');
  }
  const train = bars.filter((b) => b.t <= trainEndMs);
  const validation = bars.filter((b) => b.t > trainEndMs && b.t <= validationEndMs);
  const holdout = bars.filter((b) => b.t > validationEndMs);
  if (!train.length || !validation.length || !holdout.length) {
    throw new InvestmentLabError('SPLIT_EMPTY', `each segment needs bars (train ${train.length}, validation ${validation.length}, holdout ${holdout.length})`);
  }
  return Object.freeze({ train, validation, holdout });
}

export function createHoldoutVault({ bars, holdoutStartMs }) {
  const selectionBars = Object.freeze(bars.filter((b) => b.t < holdoutStartMs));
  const holdoutBars = Object.freeze(bars.filter((b) => b.t >= holdoutStartMs));
  if (!selectionBars.length || !holdoutBars.length) {
    throw new InvestmentLabError('SPLIT_EMPTY', 'holdout vault needs bars on both sides of holdoutStartMs');
  }
  let used = false;
  return Object.freeze({
    holdoutStartMs,
    selectionBars,
    holdoutBarCount: holdoutBars.length,
    isUsed: () => used,
    evaluateOnce(fn) {
      if (used) throw new InvestmentLabError('HOLDOUT_ALREADY_USED', 'the holdout may be evaluated only once; do not re-tune on it');
      used = true;
      return fn({ warmupBars: selectionBars, holdoutBars });
    },
  });
}

function assertNoHoldout(bars, holdoutStartMs) {
  if (holdoutStartMs !== undefined && bars.some((b) => b.t >= holdoutStartMs)) {
    throw new InvestmentLabError('HOLDOUT_LEAK', 'parameter selection received bars from the holdout period');
  }
}

/** 学習区間で評価 → 検証区間の成績で選ぶ。同点は grid の先頭側を優先（決定論的）。 */
export function selectParams({ train, validation, grid, makeStrategy, runner, holdoutStartMs }) {
  assertNoHoldout(train, holdoutStartMs);
  assertNoHoldout(validation, holdoutStartMs);
  const candidates = grid.map((params) => {
    const strategy = makeStrategy(params);
    const trainReport = runner({ bars: train, evalFromMs: null, strategy });
    const valReport = runner({ bars: [...train, ...validation], evalFromMs: validation[0].t, strategy });
    return {
      params,
      trainPnlMinor: trainReport.performance.totalPnlMinor,
      validationPnlMinor: valReport.performance.totalPnlMinor,
      validationTrades: valReport.performance.trades,
    };
  });
  let chosen = candidates[0];
  for (const c of candidates) if (c.validationPnlMinor > chosen.validationPnlMinor) chosen = c;
  return { chosen, candidates };
}

/** ウォークフォワード: 学習窓で最良を選び、直後の検証窓(OOS)だけを評価。窓は重ならず前進する。 */
export function walkForward({ bars, trainLen, testLen, grid, makeStrategy, runner, holdoutStartMs }) {
  assertNoHoldout(bars, holdoutStartMs);
  if (!Number.isSafeInteger(trainLen) || !Number.isSafeInteger(testLen) || trainLen < 2 || testLen < 1) {
    throw new InvestmentLabError('WALK_FORWARD_INVALID', 'trainLen>=2 and testLen>=1 integers required');
  }
  const windows = [];
  for (let s = 0; s + trainLen + testLen <= bars.length; s += testLen) {
    const train = bars.slice(s, s + trainLen);
    const test = bars.slice(s + trainLen, s + trainLen + testLen);
    const fitted = grid.map((params) => ({
      params,
      trainPnlMinor: runner({ bars: train, evalFromMs: null, strategy: makeStrategy(params) }).performance.totalPnlMinor,
    }));
    let chosen = fitted[0];
    for (const c of fitted) if (c.trainPnlMinor > chosen.trainPnlMinor) chosen = c;
    const oos = runner({ bars: [...train, ...test], evalFromMs: test[0].t, strategy: makeStrategy(chosen.params) });
    windows.push({
      trainFrom: train[0].date, trainTo: train[train.length - 1].date,
      testFrom: test[0].date, testTo: test[test.length - 1].date,
      chosenParams: chosen.params, trainPnlMinor: chosen.trainPnlMinor,
      oosPnlMinor: oos.performance.totalPnlMinor, oosTrades: oos.performance.trades,
      oosMaxDrawdownBps: oos.performance.maxDrawdownBps,
    });
  }
  if (windows.length === 0) {
    throw new InvestmentLabError('WALK_FORWARD_TOO_SHORT', `need at least ${trainLen + testLen} bars (got ${bars.length})`);
  }
  return {
    windows,
    oosPnlMinorTotal: windows.reduce((s, w) => s + w.oosPnlMinor, 0),
    oosTradesTotal: windows.reduce((s, w) => s + w.oosTrades, 0),
  };
}
