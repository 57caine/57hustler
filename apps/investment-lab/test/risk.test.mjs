import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRiskEngine } from '../src/risk.mjs';
import { testConfig } from './helpers.mjs';

const limits = () => testConfig().risk;
const NOW = 1_000_000_000;

function ctx(over = {}) {
  return {
    stage: 'submit',
    nowMs: NOW,
    latestBar: { symbol: 'T1', a: NOW },
    marketOpen: true,
    priceMinor: 1000,
    estimatedFeeMinor: 100,
    account: {
      cashMinor: 1_000_000, positions: {}, equityMinor: 1_000_000,
      peakEquityMinor: 1_000_000, dayStartEquityMinor: 1_000_000,
    },
    seenOrderIds: new Set(),
    ...over,
  };
}
const buy = (qty = 10, extra = {}) => ({ id: 'o1', symbol: 'T1', side: 'buy', qty, kind: 'market', ...extra });
const sell = (qty = 10, extra = {}) => ({ id: 'o2', symbol: 'T1', side: 'sell', qty, kind: 'market', ...extra });
const codesOf = (r) => r.reasons.map((x) => x.code);
const withPos = (qty, over = {}) => ctx({ account: { ...ctx().account, positions: { T1: { qty } } }, ...over });

test('リスク: 基準を満たす買い注文は承認される', () => {
  const r = createRiskEngine(limits()).evaluate(buy(), ctx());
  assert.deepEqual([r.approved, r.reasons], [true, []]);
});

test('リスク: 停止スイッチ作動後は買いも売りも全て拒否。プログラムから解除する手段は存在しない', () => {
  const risk = createRiskEngine(limits());
  assert.equal(risk.killSwitch.isEngaged(), false);
  risk.killSwitch.engage('manual test');
  risk.killSwitch.engage('second reason is ignored');
  assert.equal(risk.killSwitch.reason(), 'manual test');
  assert.ok(codesOf(risk.evaluate(buy(), ctx())).includes('KILL_SWITCH'));
  assert.ok(codesOf(risk.evaluate(sell(), withPos(100))).includes('KILL_SWITCH'));
  assert.deepEqual(Object.keys(risk.killSwitch).sort(), ['engage', 'isEngaged', 'reason']);
  assert.equal(risk.killSwitch.disengage, undefined);
});

test('リスク: 不正な注文（数量0・小数・NaN・不明な売買区分・指値・ID欠落）は INVALID_ORDER', () => {
  const risk = createRiskEngine(limits());
  const bad = [buy(0), buy(1.5), buy(Number.NaN), buy(-3), buy(10, { side: 'short' }), buy(10, { kind: 'limit' }), buy(10, { id: '' }), buy(10, { symbol: '' }), null];
  for (const order of bad) {
    const r = risk.evaluate(order, ctx());
    assert.equal(r.approved, false, JSON.stringify(order));
    assert.ok(codesOf(r).includes('INVALID_ORDER'), JSON.stringify(order));
  }
});

test('リスク: 重複注文IDは発注時に拒否（約定時は再判定しない）', () => {
  const risk = createRiskEngine(limits());
  assert.ok(codesOf(risk.evaluate(buy(), ctx({ seenOrderIds: new Set(['o1']) }))).includes('DUPLICATE_ORDER'));
  assert.equal(risk.evaluate(buy(), ctx({ stage: 'fill', seenOrderIds: new Set(['o1']) })).approved, true);
});

test('リスク: 保有を超える売り（空売り）は拒否、保有以内の売りは承認', () => {
  const risk = createRiskEngine(limits());
  assert.ok(codesOf(risk.evaluate(sell(10), ctx())).includes('SHORT_NOT_ALLOWED'));
  assert.ok(codesOf(risk.evaluate(sell(101), withPos(100))).includes('SHORT_NOT_ALLOWED'));
  assert.equal(risk.evaluate(sell(100), withPos(100)).approved, true);
});

test('リスク: データが古い・未来・無い・銘柄違いは拒否（見送り）', () => {
  const risk = createRiskEngine(limits());
  const stale = limits().staleAfterMs;
  assert.ok(codesOf(risk.evaluate(buy(), ctx({ nowMs: NOW + stale + 1 }))).includes('STALE_DATA'));
  assert.equal(risk.evaluate(buy(), ctx({ nowMs: NOW + stale })).approved, true); // ちょうど上限は許容
  assert.ok(codesOf(risk.evaluate(buy(), ctx({ nowMs: NOW - 1 }))).includes('DATA_FROM_FUTURE'));
  assert.ok(codesOf(risk.evaluate(buy(), ctx({ latestBar: null }))).includes('NO_DATA'));
  assert.ok(codesOf(risk.evaluate(buy(), ctx({ latestBar: { symbol: 'OTHER', a: NOW } }))).includes('DATA_SYMBOL_MISMATCH'));
  assert.ok(codesOf(risk.evaluate(sell(5), withPos(5, { nowMs: NOW + stale + 1 }))).includes('STALE_DATA')); // 売りも見送り
});

test('リスク: 約定時に市場が閉まっていれば MARKET_CLOSED', () => {
  const risk = createRiskEngine(limits());
  assert.ok(codesOf(risk.evaluate(buy(), ctx({ stage: 'fill', marketOpen: false }))).includes('MARKET_CLOSED'));
  assert.equal(risk.evaluate(buy(), ctx({ stage: 'fill', marketOpen: true })).approved, true);
});

test('リスク: 1注文の上限・ポジション上限（既存保有を合算）・資金不足（手数料込み）', () => {
  const risk = createRiskEngine(limits()); // maxOrder=600,000 / maxPosition=600,000
  assert.ok(codesOf(risk.evaluate(buy(601), ctx())).includes('ORDER_VALUE_CAP')); // 601*1000
  assert.equal(risk.evaluate(buy(600), ctx()).approved, true); // 600*1000 ちょうど
  const withHeld = risk.evaluate(buy(400), withPos(300)); // (300+400)*1000 = 700,000 > 600,000
  assert.ok(codesOf(withHeld).includes('POSITION_CAP'));
  assert.ok(!codesOf(withHeld).includes('ORDER_VALUE_CAP'));
  const poor = ctx({ account: { ...ctx().account, cashMinor: 10_099 } }); // 必要額 10,000 + 手数料100 = 10,100
  assert.ok(codesOf(risk.evaluate(buy(10), poor)).includes('INSUFFICIENT_CASH'));
  const exact = ctx({ account: { ...ctx().account, cashMinor: 10_100 } });
  assert.equal(risk.evaluate(buy(10), exact).approved, true);
});

test('リスク: 日次損失上限に達すると新規買いは拒否、リスクを減らす売りは許可', () => {
  const risk = createRiskEngine(limits()); // maxDailyLoss=200,000
  const lossy = (loss) => ({ ...ctx().account, equityMinor: 1_000_000 - loss, dayStartEquityMinor: 1_000_000, positions: { T1: { qty: 100 } } });
  assert.equal(risk.evaluate(buy(1), ctx({ account: lossy(199_999) })).approved, true);
  assert.ok(codesOf(risk.evaluate(buy(1), ctx({ account: lossy(200_000) }))).includes('DAILY_LOSS_LIMIT'));
  assert.equal(risk.evaluate(sell(100), ctx({ account: lossy(300_000) })).approved, true);
});

test('リスク: ピークからのドローダウン上限に達すると新規買いは拒否（境界を含む）', () => {
  const risk = createRiskEngine({ ...limits(), maxDrawdownBps: 1000, maxDailyLossMinor: 10_000_000 }); // 10%
  const at = (eq) => ctx({ account: { ...ctx().account, equityMinor: eq, peakEquityMinor: 1_000_000 } });
  assert.equal(risk.evaluate(buy(1), at(900_001)).approved, true); // 9.9999%
  assert.ok(codesOf(risk.evaluate(buy(1), at(900_000))).includes('DRAWDOWN_LIMIT')); // ちょうど10%
  assert.ok(codesOf(risk.evaluate(buy(1), at(500_000))).includes('DRAWDOWN_LIMIT'));
  assert.equal(risk.evaluate(buy(1), at(1_000_000)).approved, true); // ピーク更新中は0%
});

test('リスク: 複数の違反は最初の1件で止めず全て返す', () => {
  const risk = createRiskEngine(limits());
  const r = risk.evaluate(buy(1000), ctx({ account: { ...ctx().account, cashMinor: 100 }, nowMs: NOW + limits().staleAfterMs + 1 }));
  assert.deepEqual(
    new Set(codesOf(r)),
    new Set(['STALE_DATA', 'ORDER_VALUE_CAP', 'POSITION_CAP', 'INSUFFICIENT_CASH']),
  );
});

test('リスク: 上限はモデルが変更できない（凍結）。判定は副作用を持たない', () => {
  const risk = createRiskEngine(limits());
  assert.ok(Object.isFrozen(risk) && Object.isFrozen(risk.limits));
  assert.throws(() => { risk.limits.maxOrderValueMinor = 10 ** 12; }, TypeError);
  assert.throws(() => { risk.limits.newLimit = 1; }, TypeError);
  assert.throws(() => { risk.evaluate = () => ({ approved: true }); }, TypeError);
  const c = ctx();
  const r1 = risk.evaluate(buy(601), c);
  const r2 = risk.evaluate(buy(601), c);
  assert.deepEqual(r1, r2);
  assert.ok(Object.isFrozen(r1) && Object.isFrozen(r1.reasons));
  assert.equal(c.account.cashMinor, 1_000_000);
});

test('リスク: 元の設定オブジェクトを後から書き換えても、生成済みエンジンの上限は変わらない', () => {
  const mutable = { ...limits() };
  const risk = createRiskEngine(mutable);
  mutable.maxOrderValueMinor = 10 ** 12;
  assert.ok(codesOf(risk.evaluate(buy(601), ctx())).includes('ORDER_VALUE_CAP'));
});
