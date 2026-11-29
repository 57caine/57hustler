// 仮想売買（ペーパートレード）台帳。実注文用のインターフェースは存在しない。
//
// 約定ルール:
// - 注文は「判断時刻 decidedAtMs 以降で最初に取引可能なバーの始値」でのみ約定する（同一足の先読み約定は不可能）。
// - 約定バーが欠損している日は注文を取り消す（翌々日以降へ持ち越さない）。
// - 買いは始値より不利側へ、売りも不利側へ約定価格をずらす: 不利幅 = ceil(始値 × (spread + 2×slippage) / 20000)。
//   （spreadBps は売買気配の総幅、その半分を片側で負担。slippageBps は片側。）
// - 手数料 = max(minFee, ceil(約定代金 × feeBps / 10000))。コストは常に切り上げ（保守側）。
// - 台帳は市場別・単一通貨。通貨が異なるバーは拒否（通貨換算は未実装）。
// - 配当は税引前で現金計上。株式分割は数量を変換し、端数は始値で現金精算（簿価は不変）。
import { InvestmentLabError } from './errors.mjs';
import { mulDivCeil, mulDivFloor } from './money.mjs';

/** 買い数量の決定: 現金 × fractionBps を、不利側にずらした想定価格で割って切り捨て。 */
export function sizeBuyQty({ cashMinor, closeMinor, config }) {
  const { costs } = config;
  const px = closeMinor + mulDivCeil(closeMinor, costs.spreadBps + 2 * costs.slippageBps, 20_000);
  const budget = mulDivFloor(cashMinor, config.sizing.fractionBps, 10_000);
  return Math.floor(budget / px);
}

export function createPaperAccount({ config, calendar, risk, audit, corporateActions = [] }) {
  const { costs } = config;
  let cash = config.account.initialCashMinor;
  const positions = new Map(); // symbol -> {qty, costBasisMinor, entryAtMs, realizedMinor}
  const lastClose = new Map();
  let pending = [];
  const seen = new Set();
  const closedTrades = [];
  const rejections = [];
  const fills = [];
  const totals = { feesMinor: 0, spreadMinor: 0, slippageMinor: 0, dividendsMinor: 0, cashInLieuMinor: 0 };
  const equityCurve = [];
  let peak = cash;
  let dayStart = cash;
  let curDate = null;

  const feeFor = (notional) => Math.max(costs.minFeeMinor, mulDivCeil(notional, costs.feeBps, 10_000));
  const adverseFor = (ref) => mulDivCeil(ref, costs.spreadBps + 2 * costs.slippageBps, 20_000);

  function equity() {
    let e = cash;
    for (const [symbol, p] of positions) e += p.qty * (lastClose.get(symbol) ?? Math.floor(p.costBasisMinor / p.qty));
    return e;
  }

  function snapshot() {
    const pos = {};
    for (const [s, p] of positions) pos[s] = { qty: p.qty };
    return { cashMinor: cash, positions: pos, equityMinor: equity(), peakEquityMinor: peak, dayStartEquityMinor: dayStart };
  }

  function reject(order, stage, reasons, atMs) {
    rejections.push({ id: order?.id ?? null, stage, reasons, atMs });
    audit.append('ORDER_REJECTED', atMs, { id: order?.id ?? null, stage, reasons });
  }

  function submit(order, { nowMs, latestBar }) {
    const closeRef = latestBar ? latestBar.close : 1;
    const px = order?.side === 'buy' ? closeRef + adverseFor(closeRef) : closeRef;
    const qty = Number.isSafeInteger(order?.qty) ? order.qty : 0;
    const result = risk.evaluate(order, {
      stage: 'submit', nowMs, latestBar, marketOpen: true,
      priceMinor: px, estimatedFeeMinor: feeFor(qty * px),
      account: snapshot(), seenOrderIds: seen,
    });
    if (order && typeof order.id === 'string') seen.add(order.id);
    if (!result.approved) {
      reject(order, 'submit', result.reasons, nowMs);
      return { accepted: false, reasons: result.reasons };
    }
    pending.push({ ...order, decidedAtMs: nowMs, decisionBar: latestBar });
    audit.append('ORDER_ACCEPTED', nowMs, { id: order.id, side: order.side, qty: order.qty, symbol: order.symbol });
    return { accepted: true, reasons: [] };
  }

  function applyCorporateActions(bar) {
    for (const a of corporateActions) {
      if (a.symbol !== bar.symbol || a.exDate !== bar.date) continue;
      const pos = positions.get(bar.symbol);
      if (!pos) continue;
      if (a.type === 'split') {
        const whole = mulDivFloor(pos.qty, a.ratio.num, a.ratio.den);
        const remNum = pos.qty * a.ratio.num - whole * a.ratio.den;
        const inLieu = mulDivFloor(remNum, bar.open, a.ratio.den);
        cash += inLieu;
        totals.cashInLieuMinor += inLieu;
        audit.append('SPLIT_APPLIED', bar.t, { symbol: bar.symbol, ratio: a.ratio, qtyBefore: pos.qty, qtyAfter: whole, cashInLieuMinor: inLieu });
        if (whole === 0) positions.delete(bar.symbol);
        else { pos.qty = whole; }
      } else if (a.type === 'dividend') {
        const amount = pos.qty * a.amountPerShareMinor;
        cash += amount;
        totals.dividendsMinor += amount;
        audit.append('DIVIDEND_CREDITED', bar.t, { symbol: bar.symbol, amountMinor: amount, taxTreatment: 'pre-tax' });
      }
    }
  }

  function attemptFill(order, bar) {
    const ref = bar.open;
    const adverse = adverseFor(ref);
    const price = order.side === 'buy' ? ref + adverse : Math.max(1, ref - adverse);
    const notional = order.qty * price;
    const fee = feeFor(notional);
    if (!Number.isSafeInteger(price) || !Number.isSafeInteger(notional) || !Number.isSafeInteger(fee)) {
      reject(order, 'fill', ['AMOUNT_NOT_SAFE_INTEGER'], bar.t);
      return;
    }
    if (order.side === 'sell' && cash + notional - fee < 0) {
      // 手数料が売却代金＋現金を上回る場合は負の残高になるため約定しない
      reject(order, 'fill', ['SELL_FEE_EXCEEDS_PROCEEDS_AND_CASH'], bar.t);
      return;
    }
    const verdict = risk.evaluate(order, {
      stage: 'fill', nowMs: bar.t, latestBar: bar, marketOpen: calendar.isWithinSession(bar.t),
      priceMinor: price, estimatedFeeMinor: fee, account: snapshot(), seenOrderIds: seen,
    });
    if (!verdict.approved) { reject(order, 'fill', verdict.reasons, bar.t); return; }

    const spreadPart = mulDivFloor(ref, costs.spreadBps, 20_000);
    const slipPart = adverse - spreadPart;
    totals.feesMinor += fee;
    totals.spreadMinor += order.qty * spreadPart;
    totals.slippageMinor += order.qty * slipPart;

    const pos = positions.get(order.symbol);
    if (order.side === 'buy') {
      cash -= notional + fee;
      if (pos) { pos.qty += order.qty; pos.costBasisMinor += notional + fee; }
      else positions.set(order.symbol, { qty: order.qty, costBasisMinor: notional + fee, entryAtMs: bar.t, realizedMinor: 0 });
    } else {
      const proceeds = notional - fee;
      const basisPortion = pos.qty === order.qty ? pos.costBasisMinor : mulDivFloor(pos.costBasisMinor, order.qty, pos.qty);
      cash += proceeds;
      pos.realizedMinor += proceeds - basisPortion;
      pos.qty -= order.qty;
      pos.costBasisMinor -= basisPortion;
      if (pos.qty === 0) {
        closedTrades.push({ symbol: order.symbol, entryAtMs: pos.entryAtMs, exitAtMs: bar.t, pnlMinor: pos.realizedMinor });
        positions.delete(order.symbol);
      }
    }
    lastClose.set(order.symbol, price);
    fills.push({ id: order.id, side: order.side, qty: order.qty, priceMinor: price, feeMinor: fee, atMs: bar.t, date: bar.date, decidedAtMs: order.decidedAtMs });
    audit.append('ORDER_FILLED', bar.t, { id: order.id, side: order.side, qty: order.qty, priceMinor: price, feeMinor: fee, refOpenMinor: ref });
  }

  function onBarOpen(bar) {
    if (bar.currency !== config.currency) {
      throw new InvestmentLabError('CURRENCY_MISMATCH', `bar currency ${bar.currency} != account currency ${config.currency}`);
    }
    if (curDate !== bar.date) { dayStart = equity(); curDate = bar.date; }
    applyCorporateActions(bar);
    // 約定前に保有を当日始値で評価し直す（窓開けの損失を約定時のリスク判定・日次損失・DDに反映。分割後は新数量×始値で整合）。
    if (positions.has(bar.symbol)) lastClose.set(bar.symbol, bar.open);
    const due = pending.filter((o) => o.decidedAtMs <= bar.t);
    pending = pending.filter((o) => o.decidedAtMs > bar.t);
    for (const order of due) attemptFill(order, bar);
  }

  function onBarClose(bar) {
    lastClose.set(bar.symbol, bar.close);
    const e = equity();
    if (e > peak) peak = e;
    equityCurve.push({ t: bar.t, date: bar.date, equityMinor: e });
  }

  function cancelPending(reason, atMs) {
    for (const o of pending) audit.append('ORDER_CANCELLED', atMs, { id: o.id, reason });
    pending = [];
  }

  return Object.freeze({
    submit, onBarOpen, onBarClose, cancelPending, snapshot,
    positionQty: (symbol) => positions.get(symbol)?.qty ?? 0,
    hasPending: () => pending.length > 0,
    results: () => ({
      initialCashMinor: config.account.initialCashMinor,
      equityCurve: equityCurve.slice(),
      closedTrades: closedTrades.slice(),
      rejections: rejections.slice(),
      fills: fills.slice(),
      totals: { ...totals },
      finalCashMinor: cash,
      openPositions: Object.fromEntries([...positions].map(([s, p]) => [s, { qty: p.qty, costBasisMinor: p.costBasisMinor }])),
    }),
  });
}
