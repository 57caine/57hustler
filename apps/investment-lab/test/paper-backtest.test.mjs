import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuditLog, verifyAuditChain } from '../src/audit.mjs';
import { runBacktest } from '../src/backtest.mjs';
import { brierScore, maxDrawdownBps, summarizeRun } from '../src/metrics.mjs';
import { createPaperAccount } from '../src/paper.mjs';
import { createRiskEngine } from '../src/risk.mjs';
import { assertDecision, buyAndHoldStrategy, holdStrategy, smaCrossStrategy } from '../src/strategy.mjs';
import { SIX_BARS, datasetFromOhlc, jpCalendar, scriptedStrategy, testConfig } from './helpers.mjs';

const START = '2024-04-01';
const cal = jpCalendar();

// 4/1 引けで買い判断 → 4/2 始値で約定、4/4 引けで売り判断 → 4/5 始値で約定
const buyAt1SellAt4 = () => scriptedStrategy('buy1_sell4', ({ view, position }) => {
  if (view.length === 1) return 'buy';
  if (view.length === 4 && position > 0) return 'sell';
  return 'hold';
});
const run = ({ ohlc = SIX_BARS, config = testConfig(), strategy = buyAt1SellAt4(), corporateActions = [], ...rest } = {}) => {
  const dataset = datasetFromOhlc({ startDate: START, ohlc, config, corporateActions });
  assert.equal(dataset.ok, true, JSON.stringify(dataset.issues));
  return runBacktest({ dataset, calendar: cal, config, strategy, corporateActions, ...rest });
};
const codes = (r) => r.reasons.map((x) => x.code);

test('約定: 手計算と一致（約定は次足始値・不利側にスリッページ・手数料切り上げ・コスト内訳）', () => {
  const r = run();
  // 数量: 現金1,000,000 × 50% = 500,000 / (10,000 + ceil(10,000×20/20,000)=10 → 10,010) = 49株
  // 買い約定 4/2 始値10,000: 不利幅10 → 10,010。代金490,490、手数料 max(100, ceil(490.49)=491)=491
  // 売り約定 4/5 始値11,000: 不利幅11 → 10,989。代金538,461、手数料 ceil(538.461)=539
  assert.deepEqual(
    r.fills.map(({ side, qty, priceMinor, feeMinor, date }) => ({ side, qty, priceMinor, feeMinor, date })),
    [
      { side: 'buy', qty: 49, priceMinor: 10010, feeMinor: 491, date: '2024-04-02' },
      { side: 'sell', qty: 49, priceMinor: 10989, feeMinor: 539, date: '2024-04-05' },
    ],
  );
  const p = r.performance;
  assert.equal(p.finalEquityMinor, 1_046_941); // 509,019 + 537,922
  assert.equal(p.totalPnlMinor, 46_941);
  assert.equal(p.returnBps, 469);
  assert.equal(p.maxDrawdownBps, 10); // ピーク1,048,019(4/4) → 1,046,941(4/5)
  assert.deepEqual(p.costs, { feesMinor: 1030, spreadMinor: 490, slippageMinor: 539, totalMinor: 2059, dividendsReceivedMinor: 0 });
  assert.equal(p.trades, 1);
  assert.equal(p.winRateBps, 10000);
  assert.equal(p.profitFactor, null); // 損失が無いので定義できない（0や無限大にしない）
  assert.equal(p.payoffRatio, null);
});

test('約定: 同一足では絶対に約定しない（判断時刻より後のバーの始値でのみ約定）', () => {
  const r = run();
  for (const f of r.fills) {
    assert.ok(f.atMs > f.decidedAtMs, `fill ${f.date} must come after its decision`);
  }
  const first = r.fills[0];
  assert.equal(first.date, '2024-04-02'); // 判断は4/1引け後。4/1のバー内では約定しない
  assert.equal(first.priceMinor, 10010); // 4/2始値10,000 + 不利幅10。4/1の終値・高安ベースではない
});

test('ベンチマーク: 買い持ち・現金と同じ費用で比較できる', () => {
  const r = run();
  // 買い持ち: 同じ49株を4/2に10,010で購入し4/8終値11,250で評価 = 509,019 + 551,250 = 1,060,269
  assert.equal(r.benchmarks.buyAndHold.finalEquityMinor, 1_060_269);
  assert.equal(r.benchmarks.buyAndHold.totalPnlMinor, 60_269);
  assert.equal(r.benchmarks.cash.totalPnlMinor, 0);
  assert.equal(r.benchmarks.cash.maxDrawdownBps, 0);
  assert.ok(r.performance.totalPnlMinor < r.benchmarks.buyAndHold.totalPnlMinor);
});

test('局面別: 全局面の損益・本数を合算すると全体と一致し、定義が先読みしない', () => {
  const r = run();
  const sum = (m) => Object.values(m).reduce((a, v) => ({ bars: a.bars + v.bars, pnl: a.pnl + v.pnlMinor }), { bars: 0, pnl: 0 });
  const s = sum(r.regimes.strategy);
  assert.equal(s.bars, 6);
  assert.equal(s.pnl, r.performance.totalPnlMinor);
  assert.equal(sum(r.regimes.buyAndHold).pnl, r.benchmarks.buyAndHold.totalPnlMinor);
});

test('再現性: 同一データ・設定・戦略は同一結果・同一ハッシュ。データか設定が変われば変わる', () => {
  const a = run();
  const b = run();
  assert.deepEqual(a, b);
  assert.equal(a.reproducibility.auditHeadHash, b.reproducibility.auditHeadHash);
  // 最終バーの価格だけ変えても約定には影響しない → 監査ログは同じだが、入力データのハッシュは変わる
  const lastBarChanged = run({ ohlc: SIX_BARS.map((bar, i) => (i === 5 ? [11200, 11300, 11100, 11260] : bar)) });
  assert.notEqual(a.reproducibility.dataHash, lastBarChanged.reproducibility.dataHash);
  assert.equal(a.reproducibility.auditHeadHash, lastBarChanged.reproducibility.auditHeadHash);
  // 約定価格に効くバー(4/2始値)を変えると、監査ログのハッシュも変わる
  const fillChanged = run({ ohlc: SIX_BARS.map((bar, i) => (i === 1 ? [10040, 10600, 9950, 10500] : bar)) });
  assert.notEqual(a.reproducibility.auditHeadHash, fillChanged.reproducibility.auditHeadHash);
  const changedCfg = run({ config: testConfig({ costs: { feeBps: 11 } }) });
  assert.notEqual(a.reproducibility.configHash, changedCfg.reproducibility.configHash);
});

test('監査ログ: ハッシュ連鎖が検証でき、1件の改変・削除・並べ替えを検出できる', () => {
  const r = run();
  const types = r.auditEvents.map((e) => e.type);
  for (const t of ['DECISION', 'ORDER_ACCEPTED', 'ORDER_FILLED']) assert.ok(types.includes(t), t);
  assert.deepEqual(verifyAuditChain(r.auditEvents), { ok: true, headHash: r.reproducibility.auditHeadHash, anchored: false });
  assert.equal(verifyAuditChain(r.auditEvents, { expectedHeadHash: r.reproducibility.auditHeadHash, expectedCount: r.reproducibility.auditEventCount }).anchored, true);
  assert.equal(verifyAuditChain(r.auditEvents.slice(0, -1), { expectedCount: r.reproducibility.auditEventCount }).ok, false);
  const tampered = r.auditEvents.map((e) => ({ ...e }));
  const fill = tampered.find((e) => e.type === 'ORDER_FILLED');
  fill.payload = { ...fill.payload, priceMinor: 1 };
  assert.equal(verifyAuditChain(tampered).ok, false);
  assert.equal(verifyAuditChain(r.auditEvents.filter((_, i) => i !== 3)).ok, false);
  assert.equal(verifyAuditChain([r.auditEvents[1], r.auditEvents[0], ...r.auditEvents.slice(2)]).ok, false);
  const log = createAuditLog();
  log.append('X', 1, { a: 1 });
  assert.equal(log.count(), 1);
  assert.equal(log.toJsonl().split('\n').length, 1);
});

test('未来情報: 判断より後のデータを書き換えても、それ以前の判断・評価は1つも変わらない', () => {
  const calm = Array.from({ length: 50 }, (_, i) => {
    const c = 10000 + (i % 7) * 40 + i * 5;
    return [c - 20, c + 60, c - 60, c];
  });
  const future = calm.map((bar, i) => {
    if (i <= 39) return bar;
    const c = 10000 - (i - 39) * 30; // 40本目以降だけ急落
    return [i === 40 ? bar[0] : c + 10, Math.max(bar[1], c + 60), Math.min(bar[2], c - 60), c];
  });
  const strat = () => smaCrossStrategy({ fast: 3, slow: 8 });
  const config = testConfig({ risk: { maxOrderValueMinor: 900_000, maxPositionValueMinor: 900_000 }, data: { maxJumpBps: 9000 } });
  const a = run({ ohlc: calm, strategy: strat(), config });
  const b = run({ ohlc: future, strategy: strat(), config });
  const dates = a.auditEvents.filter((e) => e.type === 'DECISION').map((e) => e.payload.date);
  const cutoff = dates[39]; // 40本目（書き換えの直前）までの判断
  const upTo = (r) => r.auditEvents.filter((e) => e.type === 'DECISION' && e.payload.date <= cutoff).map((e) => [e.payload.date, e.payload.action]);
  assert.equal(upTo(a).length, 40);
  assert.deepEqual(upTo(a), upTo(b));
  assert.notDeepEqual(a.performance, b.performance); // 後半のデータ差は、後半の結果にだけ反映される
});

test('戦略への入力: 戦略は view・position・nowMs しか受け取れない（口座・リスク・設定に触れない）', () => {
  let seen;
  run({ strategy: scriptedStrategy('spy', (c) => { seen ??= c; return 'hold'; }) });
  assert.deepEqual(Object.keys(seen).sort(), ['nowMs', 'position', 'view']);
  assert.ok(Object.isFrozen(seen.view));
  assert.ok(seen.view.every((b) => b.a <= seen.nowMs));
});

test('判断の必須項目: 仮説・反証・無効化・出典が欠けた判断は拒否され、見送り扱いで注文は出ない', () => {
  const noReason = { meta: { name: 'bad', params: {} }, decide: ({ view }) => ({ action: 'buy', symbol: 'T1', sources: [{ name: 'x', observedAtMs: view[0].a }] }) };
  const r = run({ strategy: noReason });
  assert.equal(r.fills.length, 0);
  assert.equal(r.decisions.invalid, 6);
  assert.equal(r.auditEvents.filter((e) => e.type === 'DECISION_INVALID').length, 6);
});

test('判断の検証: 未来の出典・未校正の確率・setupQuality範囲外を拒否', () => {
  const ok = () => ({
    action: 'hold', hypothesis: 'h', falsification: 'f', invalidation: 'i',
    sources: [{ name: 's', observedAtMs: 100 }], calibrated: false,
  });
  assert.doesNotThrow(() => assertDecision(ok(), 100));
  assert.throws(() => assertDecision({ ...ok(), sources: [{ name: 's', observedAtMs: 101 }] }, 100), (e) => e.code === 'DECISION_INVALID' && /look-ahead/.test(e.message));
  assert.throws(() => assertDecision({ ...ok(), sources: [] }, 100), (e) => e.code === 'DECISION_INVALID');
  assert.throws(() => assertDecision({ ...ok(), probability: 0.8 }, 100), (e) => e.code === 'DECISION_INVALID'); // 校正前の確信度は確率ではない
  assert.throws(() => assertDecision({ ...ok(), calibrated: true }, 100), (e) => e.code === 'DECISION_INVALID');
  assert.doesNotThrow(() => assertDecision({ ...ok(), calibrated: true, probability: 0.8 }, 100));
  assert.throws(() => assertDecision({ ...ok(), setupQuality: 4 }, 100), (e) => e.code === 'DECISION_INVALID');
  assert.throws(() => assertDecision({ ...ok(), action: 'short' }, 100), (e) => e.code === 'DECISION_INVALID');
});

test('資金不足: 判断時は足りても、窓開けで約定時に足りなければ拒否される（数量を勝手に縮小しない）', () => {
  const ohlc = [[10000, 10100, 9900, 10000], [11000, 11100, 10900, 11000], [11000, 11100, 10900, 11000]];
  const config = testConfig({ sizing: { fractionBps: 10000 }, risk: { maxOrderValueMinor: 5_000_000, maxPositionValueMinor: 5_000_000 } });
  const r = run({ ohlc, config, strategy: scriptedStrategy('all_in', ({ view }) => (view.length === 1 ? 'buy' : 'hold')) });
  // 99株 × 10,010 = 990,990 で発注。翌日始値11,000 → 約定価格11,011 × 99 = 1,090,089 > 現金
  assert.equal(r.fills.length, 0);
  assert.equal(r.rejections.length, 1);
  assert.equal(r.rejections[0].stage, 'fill');
  assert.ok(codes(r.rejections[0]).includes('INSUFFICIENT_CASH'));
  assert.equal(r.performance.totalPnlMinor, 0);
});

test('日次損失上限: 同日に大きく下げた後の新規買いは拒否されるが、売りは通る', () => {
  const ohlc = [[10000, 10100, 9900, 10000], [10000, 10100, 6900, 7000], [7000, 7100, 6900, 7000], [7000, 7100, 6900, 7000]];
  const config = testConfig({ costs: { feeBps: 10 }, risk: { maxDailyLossMinor: 100_000, maxDrawdownBps: 9000 }, data: { maxJumpBps: 3000 } });
  const buyTwice = scriptedStrategy('buy_twice', ({ view }) => (view.length <= 2 ? 'buy' : 'hold'));
  const r = run({ ohlc, config, strategy: buyTwice });
  // 4/2: 約定後 49株 × (10,000→7,000) の含み損で日次損失 > 100,000。4/2引け後の追加買いは発注時に拒否
  const rej = r.rejections.find((x) => x.stage === 'submit');
  assert.ok(rej, 'a submit-stage rejection must exist');
  assert.deepEqual(codes(rej), ['DAILY_LOSS_LIMIT']);

  const sellAfterCrash = scriptedStrategy('buy_then_sell', ({ view, position }) => (view.length === 1 ? 'buy' : view.length === 2 && position > 0 ? 'sell' : 'hold'));
  const s = run({ ohlc, config, strategy: sellAfterCrash });
  assert.equal(s.rejections.length, 0);
  assert.deepEqual(s.fills.map((f) => f.side), ['buy', 'sell']);
});

test('ドローダウン上限: ピークから基準以上下がると新規買いを拒否する', () => {
  const ohlc = [[10000, 10100, 9900, 10000], [10000, 10100, 6900, 7000], [7000, 7100, 6900, 7000], [7000, 7100, 6900, 7000]];
  const config = testConfig({ risk: { maxDailyLossMinor: 900_000, maxDrawdownBps: 1000 } });
  const buyTwice = scriptedStrategy('buy_twice', ({ view }) => (view.length <= 2 ? 'buy' : 'hold'));
  const r = run({ ohlc, config, strategy: buyTwice });
  const rej = r.rejections.find((x) => x.stage === 'submit');
  assert.deepEqual(codes(rej), ['DRAWDOWN_LIMIT']);
});

test('欠損バー: 約定予定日のデータが無ければ注文は取り消され、翌々日へ持ち越さない', () => {
  const ohlc = [[10000, 10100, 9900, 10000], [10000, 10100, 9900, 10000], [10000, 10100, 9900, 10000], [10000, 10100, 9900, 10000]];
  const dataset = datasetFromOhlc({ startDate: START, ohlc, config: testConfig(), skipIndexes: [1] }); // 4/2 が欠損
  assert.equal(dataset.ok, true);
  const r = runBacktest({
    dataset, calendar: cal, config: testConfig(),
    strategy: scriptedStrategy('buy1', ({ view }) => (view.length === 1 ? 'buy' : 'hold')),
  });
  assert.deepEqual(r.meta.skippedDays, ['2024-04-02']);
  assert.equal(r.fills.length, 0);
  assert.ok(r.auditEvents.some((e) => e.type === 'ORDER_CANCELLED' && e.payload.reason === 'DATA_GAP'));
  assert.ok(r.auditEvents.some((e) => e.type === 'MISSING_BAR_SKIP'));
});

test('企業行動: 株式分割で数量を変換し端数は始値で現金精算、簿価は変わらない（3:2分割）', () => {
  const ohlc = [
    [10000, 10100, 9900, 10000], [10000, 10100, 9900, 10000], [10000, 10100, 9900, 10000],
    [6700, 6800, 6600, 6700], [6700, 6800, 6600, 6700],
  ];
  const split = [{ type: 'split', symbol: 'T1', exDate: '2024-04-04', ratio: { num: 3, den: 2 } }];
  const r = run({ ohlc, corporateActions: split, strategy: scriptedStrategy('buy1', ({ view }) => (view.length === 1 ? 'buy' : 'hold')) });
  const ev = r.auditEvents.find((e) => e.type === 'SPLIT_APPLIED');
  // 49株 × 3/2 = 73.5 → 73株、端数0.5株 × 始値6,700 = 3,350円を現金精算
  assert.deepEqual(ev.payload, { symbol: 'T1', ratio: { num: 3, den: 2 }, qtyBefore: 49, qtyAfter: 73, cashInLieuMinor: 3350 });
  // 評価額: 現金 509,019 + 3,350 + 73 × 6,700 (終値) = 1,001,469 （分割前 1,000,000 近辺で連続）
  assert.equal(r.performance.finalEquityMinor, 509_019 + 3_350 + 73 * 6_700);
});

test('企業行動: 配当は税引前で現金計上（ex-dateの保有数量 × 1株配当）', () => {
  const div = [{ type: 'dividend', symbol: 'T1', exDate: '2024-04-05', amountPerShareMinor: 50 }];
  const r = run({ corporateActions: div, strategy: scriptedStrategy('buy1', ({ view }) => (view.length === 1 ? 'buy' : 'hold')) });
  assert.equal(r.performance.costs.dividendsReceivedMinor, 49 * 50);
  const ev = r.auditEvents.find((e) => e.type === 'DIVIDEND_CREDITED');
  assert.equal(ev.payload.amountMinor, 2450);
  assert.equal(ev.payload.taxTreatment, 'pre-tax');
});

test('評価区間: ウォームアップ区間では取引せず、履歴としてだけ使う', () => {
  const dataset = datasetFromOhlc({ startDate: START, ohlc: SIX_BARS, config: testConfig() });
  const r = runBacktest({
    dataset, calendar: cal, config: testConfig(), evalFromMs: dataset.bars[3].t,
    strategy: scriptedStrategy('buy_when_history', ({ view }) => (view.length >= 4 ? 'buy' : 'hold')),
  });
  assert.equal(r.meta.evaluatedBars, 3);
  assert.ok(r.fills.every((f) => f.date >= '2024-04-05'));
  assert.equal(r.decisions.total, 3);
});

test('台帳: 通貨が異なるバーは拒否。日付が変わると日次の起点が更新される', () => {
  const config = testConfig();
  const audit = createAuditLog();
  const acct = createPaperAccount({ config, calendar: cal, risk: createRiskEngine(config.risk), audit });
  const bar = (date, i) => {
    const s = cal.session(date);
    return { symbol: 'T1', currency: 'JPY', date, t: s.openMs, a: s.closeMs, open: 10000 + i, high: 10100, low: 9900, close: 10000 + i, volume: 1 };
  };
  assert.throws(() => acct.onBarOpen({ ...bar('2024-04-01', 0), currency: 'USD' }), (e) => e.code === 'CURRENCY_MISMATCH');
  acct.onBarOpen(bar('2024-04-01', 0));
  acct.onBarClose(bar('2024-04-01', 0));
  acct.onBarOpen(bar('2024-04-02', 0));
  assert.equal(acct.snapshot().dayStartEquityMinor, 1_000_000);
  assert.equal(acct.results().equityCurve.length, 1);
});

test('指標: 最大ドローダウンの計算（ピーク基準・境界・丸め）', () => {
  const curve = (...v) => v.map((equityMinor) => ({ equityMinor }));
  assert.equal(maxDrawdownBps(curve(100, 120, 90, 110, 60, 130)), 5000); // ピーク120 → 60 = 50%
  assert.equal(maxDrawdownBps(curve(3, 2)), 3333); // 33.33% → 3333bps
  assert.equal(maxDrawdownBps(curve(100, 110, 120)), 0);
  assert.equal(maxDrawdownBps([]), 0);
  assert.equal(maxDrawdownBps(curve(100, 99)), 100);
});

test('指標: 勝率・損益比・プロフィットファクター（損失なしは null）', () => {
  const trade = (pnlMinor) => ({ pnlMinor });
  const totals = { feesMinor: 0, spreadMinor: 0, slippageMinor: 0, dividendsMinor: 0 };
  const s = summarizeRun({
    initialCashMinor: 1000, equityCurve: [{ equityMinor: 1050 }], totals,
    closedTrades: [trade(100), trade(50), trade(-50), trade(-50)],
  });
  assert.equal(s.trades, 4);
  assert.equal(s.winRateBps, 5000);
  assert.equal(s.profitFactor, 1.5); // 150 / 100
  assert.equal(s.payoffRatio, 1.5); // 平均利益75 / 平均損失50
  const none = summarizeRun({ initialCashMinor: 1000, equityCurve: [], closedTrades: [], totals });
  assert.deepEqual([none.winRateBps, none.profitFactor, none.payoffRatio, none.totalPnlMinor], [null, null, null, 0]);
});

test('Brier score: 校正済みと宣言された確率がある場合のみ算出、それ以外は null', () => {
  const f = [{ p: 0.8, outcome: 1 }, { p: 0.2, outcome: 0 }];
  assert.equal(brierScore(f, { status: 'calibrated' }), 0.04);
  assert.equal(brierScore(f, undefined), null);
  assert.equal(brierScore(f, { status: 'uncalibrated' }), null);
  assert.equal(brierScore([], { status: 'calibrated' }), null);
  assert.equal(brierScore([{ p: 1.2, outcome: 1 }], { status: 'calibrated' }), null);
  assert.equal(run().brier, null);
});

test('ベースライン戦略: hold は取引せず、SMAクロスは履歴不足の間は見送る。引数不正は拒否', () => {
  const h = run({ strategy: holdStrategy() });
  assert.equal(h.fills.length, 0);
  assert.equal(h.performance.totalPnlMinor, 0);
  const sma = run({ strategy: smaCrossStrategy({ fast: 2, slow: 5 }) }); // 6本では判断できる本数がほぼ無い
  assert.equal(sma.decisions.total, 6);
  assert.ok(sma.auditEvents.filter((e) => e.type === 'DECISION').slice(0, 5).every((e) => e.payload.action === 'hold'));
  assert.throws(() => smaCrossStrategy({ fast: 5, slow: 5 }), (e) => e.code === 'STRATEGY_PARAMS_INVALID');
  assert.throws(() => smaCrossStrategy({ fast: 0, slow: 5 }), (e) => e.code === 'STRATEGY_PARAMS_INVALID');
  assert.equal(buyAndHoldStrategy().meta.name, 'buy_and_hold');
});

test('レポート: 架空データは fixture_only と明記され、実データは別区分になる（成績の取り違え防止）', () => {
  const r = run();
  assert.equal(r.meta.evidenceLevel, 'fixture_only');
  assert.match(r.meta.notes[0], /FIXTURE/);
  assert.ok(r.meta.notes.some((n) => /税/.test(n)));
  assert.ok(r.meta.notes.some((n) => /通貨換算は未実装/.test(n)));
  assert.ok(r.meta.notes.some((n) => /手書きfixture/.test(n))); // カレンダーも検証前と明記
  const meta = { source: 'LOCAL:vendor', license: 'test', delayMinutes: 15, retrievedAt: '2026-11-29T00:00:00Z', isFixture: false, knownGaps: [] };
  const dataset = datasetFromOhlc({ startDate: START, ohlc: SIX_BARS, source: 'LOCAL:vendor', meta });
  const real = runBacktest({ dataset, calendar: cal, config: testConfig(), strategy: holdStrategy() });
  assert.equal(real.meta.evidenceLevel, 'local_data_unverified');
  assert.ok(!real.meta.notes.some((n) => n.startsWith('架空データ')));
});

test('最大DD(P0回帰): 初期元本をピークに含める（初回から含み損でも0にならない）', () => {
  const r = summarizeRun({ initialCashMinor: 10_000, equityCurve: [{ t: 1, equityMinor: 9_000 }], closedTrades: [], totals: { feesMinor: 0, spreadMinor: 0, slippageMinor: 0, dividendsMinor: 0 } });
  assert.equal(r.maxDrawdownBps, 1000);
  assert.equal(r.totalPnlMinor, -1000);
  // 端数境界: 10,000→9,999 = 1bps、10,000→9,994 = 6bps（切り上げ境界なし: 0.06% = 6bps ちょうど）
  const dd = (e) => summarizeRun({ initialCashMinor: 10_000, equityCurve: [{ t: 1, equityMinor: e }], closedTrades: [], totals: { feesMinor: 0, spreadMinor: 0, slippageMinor: 0, dividendsMinor: 0 } }).maxDrawdownBps;
  assert.deepEqual([dd(9_999), dd(9_994), dd(10_000), dd(11_000)], [1, 6, 0, 0]);
  // 損益ゼロ取引・空の曲線
  assert.equal(summarizeRun({ initialCashMinor: 10_000, equityCurve: [], closedTrades: [], totals: { feesMinor: 0, spreadMinor: 0, slippageMinor: 0, dividendsMinor: 0 } }).maxDrawdownBps, 0);
});

test('買い持ち(P0回帰): ウォームアップ区間があっても評価開始時に買い、全期間と同等に比較できる', () => {
  const dataset = datasetFromOhlc({ startDate: START, ohlc: SIX_BARS, config: testConfig() });
  const base = { dataset, calendar: cal, config: testConfig() };
  const warm = runBacktest({ ...base, strategy: holdStrategy(), evalFromMs: dataset.bars[2].t });
  assert.ok(warm.benchmarks.buyAndHold.trades === 0 && warm.fills.length === 0); // hold戦略自体は取引なし
  assert.equal(warm.benchmarks.buyAndHold.finalEquityMinor !== warm.benchmarks.buyAndHold.initialCashMinor, true, 'buy&hold must have traded (non-zero PnL)');
  assert.ok(warm.benchmarks.buyAndHold.costs.totalMinor > 0, 'benchmark paid costs');
  // 評価開始バー(3本目 4/3)の引け判断で買い、4/4始値で約定 → 全期間の買い(4/2始値約定)とは異なる価格
  const full = runBacktest({ ...base, strategy: holdStrategy() });
  assert.notEqual(warm.benchmarks.buyAndHold.finalEquityMinor, full.benchmarks.buyAndHold.finalEquityMinor);
  assert.ok(full.benchmarks.buyAndHold.totalPnlMinor > 0);
});

test('買い持ち(P0回帰): リスク拒否時は約定まで再試行する方針で、拒否は記録され二重発注しない', () => {
  const tight = testConfig({ risk: { maxOrderValueMinor: 1_000, maxPositionValueMinor: 1_000 } });
  const dataset = datasetFromOhlc({ startDate: START, ohlc: SIX_BARS, config: tight });
  const r = runBacktest({ dataset, calendar: cal, config: tight, strategy: holdStrategy() });
  assert.equal(r.benchmarks.buyAndHold.trades, 0);
  assert.equal(r.benchmarks.buyAndHold.totalPnlMinor, 0);
  // 買い持ち側の拒否は benchmark の内部実行で発生。戦略(hold)側には拒否が出ない
  assert.equal(r.rejections.length, 0);
  const bh = runBacktest({ dataset, calendar: cal, config: tight, strategy: buyAndHoldStrategy(), includeBenchmarks: false });
  assert.ok(bh.rejections.length >= 1, 'rejections are recorded, not silently dropped');
  const ids = bh.rejections.map((x) => x.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate order ids');
});

test('買い持ち: 欠損バーの日をはさんでも、約定するまで再試行して最終的に保有する', () => {
  const dataset = datasetFromOhlc({ startDate: START, ohlc: SIX_BARS.slice(0, 5), config: testConfig(), skipIndexes: [1] });
  const r = runBacktest({ dataset, calendar: cal, config: testConfig(), strategy: buyAndHoldStrategy(), includeBenchmarks: false });
  assert.equal(r.fills.length, 1);
  assert.equal(r.fills[0].side, 'buy');
});

test('窓開け(P1回帰): 約定前に保有を始値で評価し、窓開け損失で日次損失上限に達していれば買いを拒否', () => {
  const config = testConfig({ risk: { maxPositionValueMinor: 1_000_000, maxDailyLossMinor: 50_000 } });
  // 1本目で買い→2本目始値で約定、2本目引け後にもう一度買い→3本目始値(窓開け下落)で約定判定
  const ohlc = [[10000, 10000, 10000, 10000], [10000, 10000, 10000, 10000], [8000, 8000, 8000, 8000], [8000, 8000, 8000, 8000]];
  const strategy = scriptedStrategy('double_buy', ({ view }) => (view.length === 1 || view.length === 2 ? 'buy' : 'hold'));
  const r = runBacktest({ dataset: datasetFromOhlc({ startDate: START, ohlc, config }), calendar: cal, config, strategy, includeBenchmarks: false });
  assert.equal(r.fills.length, 1, 'only the first buy fills');
  const rej = r.rejections.find((x) => x.stage === 'fill');
  assert.ok(rej, 'second buy rejected at fill time');
  assert.ok(rej.reasons.some((x) => x.code === 'DAILY_LOSS_LIMIT'), JSON.stringify(rej.reasons));
});

test('売り(P1回帰): 手数料が売却代金と現金を上回る場合は負残高にせず約定を拒否する', () => {
  // 最低手数料50,000円。買いで現金を使い切り、価格が1円まで暴落した後の売りは 現金0 + 代金 - 手数料 < 0 になる
  const config = testConfig({
    account: { initialCashMinor: 100_000 },
    costs: { feeBps: 0, minFeeMinor: 50_000, spreadBps: 0, slippageBps: 0 },
    risk: { maxOrderValueMinor: 100_000, maxPositionValueMinor: 100_000 },
    data: { maxJumpBps: 1_000_000 },
  });
  const ohlc = [[1000, 1000, 1000, 1000], [1000, 1000, 1000, 1000], [1, 1, 1, 1], [1, 1, 1, 1]];
  const strategy = scriptedStrategy('buy_then_sell', ({ view, position }) => (view.length === 1 ? 'buy' : view.length === 3 && position > 0 ? 'sell' : 'hold'));
  const r = runBacktest({ dataset: datasetFromOhlc({ startDate: START, ohlc, config }), calendar: cal, config, strategy, includeBenchmarks: false });
  assert.equal(r.fills.length, 1, 'only the buy fills');
  const rej = r.rejections.find((x) => x.stage === 'fill');
  assert.ok(rej && JSON.stringify(rej.reasons).includes('SELL_FEE_EXCEEDS_PROCEEDS_AND_CASH'), JSON.stringify(r.rejections));
});

test('監査ログ(P1回帰): 末尾削除は期待値(head/件数)を渡したときだけ検出でき、渡さなければ anchored=false を明示', () => {
  const audit = createAuditLog();
  for (let i = 0; i < 5; i += 1) audit.append('E', i, { i });
  const events = audit.events();
  const anchor = { expectedHeadHash: audit.headHash(), expectedCount: audit.count() };
  assert.deepEqual(verifyAuditChain(events, anchor), { ok: true, headHash: audit.headHash(), anchored: true });
  const truncated = events.slice(0, 3);
  assert.equal(verifyAuditChain(truncated).ok, true, 'chain alone cannot see tail truncation');
  assert.equal(verifyAuditChain(truncated).anchored, false);
  assert.equal(verifyAuditChain(truncated, anchor).ok, false);
  assert.equal(verifyAuditChain(truncated, anchor).reason, 'COUNT_MISMATCH');
  assert.equal(verifyAuditChain([], anchor).ok, false);
  assert.equal(verifyAuditChain([], {}).ok, true);
  assert.equal(verifyAuditChain(events, { expectedHeadHash: 'x'.repeat(64) }).reason, 'HEAD_MISMATCH');
});
