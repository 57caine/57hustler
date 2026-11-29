// RISK層: モデル（戦略）が変更できない決定論的な上限。
//
// - 上限は生成時に凍結され、戦略関数には risk オブジェクトを渡さない（decide() は view と position のみ受け取る）。
// - すべての注文は発注前(submit)と約定時(fill)の2回判定する。理由は全て集めて返す（最初の1件で止めない）。
// - 買いのみ口座残高・上限・日次損失・DDを見る。売りは「保有数量以内」であれば常に許可（リスク縮小のため）。
//   ただし停止スイッチ・データ陳腐化・市場休場の場合は売りも拒否する。
// - 空売り・借入・レバレッジは仕様として存在しない（SHORT_NOT_ALLOWED）。
// - 実注文用のインターフェースは存在しない。evaluate は判定を返すだけで、副作用を持たない。
import { InvestmentLabError } from './errors.mjs';
import { deepFreeze } from './util.mjs';

const LIMIT_KEYS = [
  'maxOrderValueMinor', 'maxPositionValueMinor', 'maxDailyLossMinor', 'maxDrawdownBps', 'staleAfterMs',
];

export function createRiskEngine(limitsInput) {
  const missing = LIMIT_KEYS.filter((k) => !Number.isSafeInteger(limitsInput?.[k]) || limitsInput[k] <= 0);
  if (missing.length) {
    throw new InvestmentLabError('CONFIG_MISSING', `risk limits not defined or invalid: ${missing.join(', ')}; trading is refused`);
  }
  const L = deepFreeze(Object.fromEntries(LIMIT_KEYS.map((k) => [k, limitsInput[k]])));
  let killReason = null;

  // 停止スイッチは「入れる」ことだけできる。プログラムから解除する関数は存在しない（解除は新しいエンジン生成=人手）。
  const killSwitch = Object.freeze({
    engage(reason) {
      if (killReason === null) killReason = String(reason ?? 'manual');
    },
    isEngaged: () => killReason !== null,
    reason: () => killReason,
  });

  /**
   * @param order {id, symbol, side:'buy'|'sell', qty, kind:'market'}
   * @param ctx {stage:'submit'|'fill', nowMs, latestBar, marketOpen, priceMinor, estimatedFeeMinor, account, seenOrderIds}
   */
  function evaluate(order, ctx) {
    const reasons = [];
    const add = (code, detail) => reasons.push({ code, detail });

    if (killReason !== null) add('KILL_SWITCH', killReason);

    const shapeOk = order && typeof order.id === 'string' && order.id !== ''
      && (order.side === 'buy' || order.side === 'sell')
      && Number.isSafeInteger(order.qty) && order.qty > 0
      && order.kind === 'market' && typeof order.symbol === 'string' && order.symbol !== '';
    if (!shapeOk) {
      add('INVALID_ORDER', 'id/symbol/side/qty/kind must be valid (market orders only, positive integer qty)');
      return Object.freeze({ approved: false, reasons: Object.freeze(reasons) });
    }

    if (ctx.stage === 'submit' && ctx.seenOrderIds.has(order.id)) add('DUPLICATE_ORDER', order.id);

    const held = ctx.account.positions[order.symbol]?.qty ?? 0;
    if (order.side === 'sell' && order.qty > held) {
      add('SHORT_NOT_ALLOWED', `sell qty ${order.qty} exceeds held ${held}; short selling/borrowing is not supported`);
    }

    const bar = ctx.latestBar;
    if (!bar) {
      add('NO_DATA', 'no market data available');
    } else {
      if (bar.symbol !== order.symbol) add('DATA_SYMBOL_MISMATCH', `${bar.symbol} != ${order.symbol}`);
      if (ctx.stage === 'submit') {
        if (ctx.nowMs < bar.a) add('DATA_FROM_FUTURE', 'latest bar is not yet available at decision time');
        else if (ctx.nowMs - bar.a > L.staleAfterMs) add('STALE_DATA', `data age ${ctx.nowMs - bar.a}ms > ${L.staleAfterMs}ms`);
      }
    }
    if (ctx.stage === 'fill' && ctx.marketOpen !== true) add('MARKET_CLOSED', 'fill bar is outside a trading session');

    if (order.side === 'buy') {
      const notional = order.qty * ctx.priceMinor;
      if (notional > L.maxOrderValueMinor) add('ORDER_VALUE_CAP', `${notional} > ${L.maxOrderValueMinor}`);
      if ((held + order.qty) * ctx.priceMinor > L.maxPositionValueMinor) {
        add('POSITION_CAP', `${(held + order.qty) * ctx.priceMinor} > ${L.maxPositionValueMinor}`);
      }
      if (notional + ctx.estimatedFeeMinor > ctx.account.cashMinor) {
        add('INSUFFICIENT_CASH', `need ${notional + ctx.estimatedFeeMinor}, have ${ctx.account.cashMinor}`);
      }
      const dayLoss = ctx.account.dayStartEquityMinor - ctx.account.equityMinor;
      if (dayLoss >= L.maxDailyLossMinor) add('DAILY_LOSS_LIMIT', `${dayLoss} >= ${L.maxDailyLossMinor}`);
      const { peakEquityMinor: peak, equityMinor: eq } = ctx.account;
      if ((peak - eq) * 10_000 >= L.maxDrawdownBps * peak && peak > eq) {
        add('DRAWDOWN_LIMIT', `drawdown from peak ${peak} to ${eq} reached ${L.maxDrawdownBps}bps`);
      }
    }

    return Object.freeze({ approved: reasons.length === 0, reasons: Object.freeze(reasons) });
  }

  return Object.freeze({ evaluate, killSwitch, limits: L });
}
