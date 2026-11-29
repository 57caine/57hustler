// 成績指標。金額は整数、比率はbps整数または小数4桁。計算不能な値は 0 ではなく null を返す。
import { roundDiv } from './money.mjs';

const r4 = (x) => Math.round(x * 10_000) / 10_000;

/** 最大ドローダウン(bps)。ピーク比。BigIntの交差乗算で比較し、丸めは最後の1回のみ。 */
export function maxDrawdownBps(equityCurve) {
  let peak = null;
  let bestNum = 0n;
  let bestDen = 1n;
  for (const { equityMinor } of equityCurve) {
    if (peak === null || equityMinor > peak) peak = equityMinor;
    if (peak > 0 && equityMinor < peak) {
      const num = BigInt(peak - equityMinor);
      const den = BigInt(peak);
      if (num * bestDen > bestNum * den) { bestNum = num; bestDen = den; }
    }
  }
  return Number((bestNum * 10_000n * 2n + bestDen) / (2n * bestDen));
}

export function summarizeRun({ initialCashMinor, equityCurve, closedTrades, totals }) {
  const finalEquityMinor = equityCurve.length ? equityCurve[equityCurve.length - 1].equityMinor : initialCashMinor;
  const totalPnlMinor = finalEquityMinor - initialCashMinor;
  const wins = closedTrades.filter((t) => t.pnlMinor > 0);
  const losses = closedTrades.filter((t) => t.pnlMinor < 0);
  const grossProfitMinor = wins.reduce((s, t) => s + t.pnlMinor, 0);
  const grossLossMinor = -losses.reduce((s, t) => s + t.pnlMinor, 0);
  const n = closedTrades.length;
  const avgWin = wins.length ? grossProfitMinor / wins.length : null;
  const avgLoss = losses.length ? grossLossMinor / losses.length : null;
  return {
    initialCashMinor,
    finalEquityMinor,
    totalPnlMinor,
    returnBps: roundDiv(totalPnlMinor * 10_000, initialCashMinor),
    // 初期元本を最初のピークとして含める（初回から含み損の場合もDDが0にならない）
    maxDrawdownBps: maxDrawdownBps([{ equityMinor: initialCashMinor }, ...equityCurve]),
    trades: n,
    winRateBps: n ? roundDiv(wins.length * 10_000, n) : null,
    profitFactor: grossLossMinor > 0 ? r4(grossProfitMinor / grossLossMinor) : null,
    payoffRatio: avgWin !== null && avgLoss !== null ? r4(avgWin / avgLoss) : null,
    grossProfitMinor,
    grossLossMinor,
    costs: {
      feesMinor: totals.feesMinor,
      spreadMinor: totals.spreadMinor,
      slippageMinor: totals.slippageMinor,
      totalMinor: totals.feesMinor + totals.spreadMinor + totals.slippageMinor,
      dividendsReceivedMinor: totals.dividendsMinor,
    },
  };
}

/**
 * 局面別損益。局面は「そのバーの直前までの」終値だけで判定する（先読みなし）。
 * 直近 window 本の騰落が +threshold 超なら up、-threshold 未満なら down、それ以外 range。
 */
export function regimeBreakdown({ bars, equityCurve, initialCashMinor, windowBars, thresholdBps }) {
  const indexByT = new Map(bars.map((b, i) => [b.t, i]));
  const out = {};
  let prev = initialCashMinor;
  for (const point of equityCurve) {
    const i = indexByT.get(point.t);
    let label = 'insufficient_history';
    if (i !== undefined && i - 1 - windowBars >= 0) {
      const end = bars[i - 1].close;
      const start = bars[i - 1 - windowBars].close;
      const retBps = Math.floor(((end - start) * 10_000) / start);
      label = retBps > thresholdBps ? 'up' : retBps < -thresholdBps ? 'down' : 'range';
    }
    out[label] ??= { bars: 0, pnlMinor: 0 };
    out[label].bars += 1;
    out[label].pnlMinor += point.equityMinor - prev;
    prev = point.equityMinor;
  }
  return out;
}

/**
 * Brier score。確率が校正済みと宣言された場合のみ算出し、それ以外は null。
 * @param forecasts [{p: 0..1, outcome: 0|1}]
 * @param calibration {status:'calibrated'} 以外は null を返す
 */
export function brierScore(forecasts, calibration) {
  if (calibration?.status !== 'calibrated') return null;
  if (!Array.isArray(forecasts) || forecasts.length === 0) return null;
  let sum = 0;
  for (const f of forecasts) {
    if (!(f.p >= 0 && f.p <= 1) || (f.outcome !== 0 && f.outcome !== 1)) return null;
    sum += (f.p - f.outcome) ** 2;
  }
  return Math.round((sum / forecasts.length) * 1_000_000) / 1_000_000;
}
