// バックテストエンジン。決定論的（実時計・乱数・ネットワークなし）。同一データ・設定・戦略なら同一結果・同一ハッシュ。
//
// 1バーの処理順序（先読み防止の要）:
//   1. 始値: 前バー引け後に出した注文を、このバーの始値で約定（企業行動もここで適用）
//   2. 引け: 評価損益を記録
//   3. 判断: availableAt 以前のバーだけ（時点整合ビュー）を戦略へ渡し、出た注文は「次のバー」以降で約定
// 未対応（レポートの notes にも明記する）: 分足、通貨換算、税、廃止銘柄の強制売却、複数銘柄同時運用。
import { assertUsable, createPointInTime, validateCorporateActions } from './data.mjs';
import { createAuditLog } from './audit.mjs';
import { InvestmentLabError } from './errors.mjs';
import { brierScore, regimeBreakdown, summarizeRun } from './metrics.mjs';
import { createPaperAccount, sizeBuyQty } from './paper.mjs';
import { createRiskEngine } from './risk.mjs';
import { assertDecision, buyAndHoldStrategy } from './strategy.mjs';
import { checkUniverse } from './universe.mjs';
import { canonicalJson, sha256Hex } from './util.mjs';

function runCore({ dataset, calendar, config, strategy, corporateActions, evalFromMs }) {
  assertUsable(dataset);
  validateCorporateActions(corporateActions);
  const { bars } = dataset;
  const symbol = bars[0].symbol;
  const audit = createAuditLog();
  const risk = createRiskEngine(config.risk);
  const account = createPaperAccount({ config, calendar, risk, audit, corporateActions });
  const pit = createPointInTime(bars, corporateActions, calendar);
  const byDate = new Map(bars.map((b) => [b.date, b]));
  const days = calendar.tradingDays(bars[0].date, bars[bars.length - 1].date);
  const skippedDays = [];
  const decisions = [];

  for (const date of days) {
    const bar = byDate.get(date);
    if (!bar) {
      const s = calendar.session(date);
      if (evalFromMs === null || s.openMs >= evalFromMs) {
        skippedDays.push(date);
        audit.append('MISSING_BAR_SKIP', s.openMs, { date });
        account.cancelPending('DATA_GAP', s.openMs);
      }
      continue;
    }
    if (evalFromMs !== null && bar.t < evalFromMs) continue; // ウォームアップ区間: 取引も判断もしない（履歴としてのみ使う）

    account.onBarOpen(bar);
    account.onBarClose(bar);

    let decision;
    try {
      decision = strategy.decide({ view: pit.asOf(bar.a), position: account.positionQty(symbol), nowMs: bar.a });
      assertDecision(decision, bar.a);
    } catch (e) {
      if (!(e instanceof InvestmentLabError)) throw e;
      audit.append('DECISION_INVALID', bar.a, { code: e.code, message: e.message });
      decisions.push({ date, action: 'invalid' });
      continue;
    }
    decisions.push({ date, action: decision.action });
    audit.append('DECISION', bar.a, {
      date, action: decision.action, regime: decision.regime, setupQuality: decision.setupQuality,
      confidence: decision.confidence, calibrated: decision.calibrated,
      hypothesis: decision.hypothesis, falsification: decision.falsification, invalidation: decision.invalidation,
      sources: decision.sources,
    });
    if (decision.action === 'hold') continue;

    const held = account.positionQty(symbol);
    const qty = decision.action === 'buy'
      ? sizeBuyQty({ cashMinor: account.snapshot().cashMinor, closeMinor: bar.close, config })
      : held;
    if (qty < 1) {
      audit.append('ORDER_SKIPPED_SIZE_ZERO', bar.a, { date, side: decision.action });
      continue;
    }
    account.submit(
      { id: `${strategy.meta.name}:${symbol}:${date}:${decision.action}`, symbol, side: decision.action, qty, kind: 'market' },
      { nowMs: bar.a, latestBar: bar },
    );
  }

  return { audit, results: account.results(), skippedDays, decisions };
}

function countActions(decisions) {
  const by = { buy: 0, sell: 0, hold: 0, invalid: 0 };
  for (const d of decisions) by[d.action] += 1;
  return { total: decisions.length, ...by };
}

/**
 * @param args.dataset buildDataset の結果（ok=true 必須）
 * @param args.evalFromMs これより前のバーはウォームアップ（履歴のみ）。null なら全期間を評価
 * @param args.universe 銘柄ユニバース定義（上場/廃止日）。与えた場合、不整合なら UNIVERSE_CHECK_FAILED で拒否
 * @param args.windowTo 意図した評価窓の終了日。データがこれより前に終わり廃止記録も無ければ不整合として拒否
 * @param args.includeBenchmarks 買い持ち・現金との比較と局面別を含める（既定 true）
 */
export function runBacktest({
  dataset, calendar, config, strategy, corporateActions = [], evalFromMs = null,
  universe = null, windowTo = null, includeBenchmarks = true,
}) {
  const core = runCore({ dataset, calendar, config, strategy, corporateActions, evalFromMs });
  const { bars } = dataset;
  const symbol = bars[0].symbol;
  const performance = summarizeRun(core.results);
  const evalBars = evalFromMs === null ? bars : bars.filter((b) => b.t >= evalFromMs);

  let benchmarks = null;
  let regimes = null;
  if (includeBenchmarks) {
    const bh = runCore({ dataset, calendar, config, strategy: buyAndHoldStrategy(), corporateActions, evalFromMs });
    const bhSummary = summarizeRun(bh.results);
    const cashCurve = core.results.equityCurve.map((p) => ({ ...p, equityMinor: config.account.initialCashMinor }));
    benchmarks = {
      note: 'buyAndHold は同じ費用・同じリスク上限・同じ約定ルールで実行。cash は現金保有（損益0）。',
      buyAndHold: bhSummary,
      cash: summarizeRun({ initialCashMinor: config.account.initialCashMinor, equityCurve: cashCurve, closedTrades: [], totals: { feesMinor: 0, spreadMinor: 0, slippageMinor: 0, dividendsMinor: 0 } }),
    };
    const rp = { bars, initialCashMinor: config.account.initialCashMinor, windowBars: config.report.regimeWindowBars, thresholdBps: config.report.regimeThresholdBps };
    regimes = {
      definition: `直近${rp.windowBars}本の騰落が±${rp.thresholdBps}bpsを超えるかで up/down/range（直前バーまでの終値のみ使用）`,
      strategy: regimeBreakdown({ ...rp, equityCurve: core.results.equityCurve }),
      buyAndHold: regimeBreakdown({ ...rp, equityCurve: bh.results.equityCurve }),
    };
  }

  const survivorship = checkUniverse({
    universe, symbol, firstBarDate: bars[0].date, lastBarDate: bars[bars.length - 1].date,
    windowTo,
  });
  if (survivorship.status === 'FAILED') {
    throw new InvestmentLabError('UNIVERSE_CHECK_FAILED', 'universe/delisting check failed; results would be biased', { issues: survivorship.issues });
  }
  if (survivorship.delistedAt && Object.keys(core.results.openPositions).length > 0) {
    survivorship.issues.push({ severity: 'warning', code: 'DELISTED_POSITION_NOT_LIQUIDATED', detail: 'forced liquidation at delisting is not simulated; position is marked at the last close' });
  }

  const provenance = dataset.provenance;
  const dataHash = sha256Hex(canonicalJson(bars.map((b) => [b.symbol, b.t, b.a, b.open, b.high, b.low, b.close, b.volume, b.dataVersion])));
  const notes = [
    '日足のみ。判断は引け後、約定は次の取引可能バーの始値（同一足約定なし）。',
    '台帳は市場別・単一通貨。通貨換算は未実装（通貨不一致データは拒否）。',
    '売買益の税は未考慮（税前）。配当は税引前で現金計上。',
    '廃止銘柄の強制売却・複数銘柄同時運用・分足は未実装。',
    'Brier score は確率が校正済みと宣言された判断がある場合のみ算出（ベースライン戦略は null）。',
  ];
  if (provenance.isFixture) notes.unshift('架空データ(FIXTURE)による動作確認。戦略の有効性・収益性・将来の成績を示すものではない。');
  if (provenance.calendarIsFixture) notes.push('カレンダーが手書きfixture。実データ利用前に取引所公式カレンダーで検証が必要。');

  return {
    meta: {
      market: config.market,
      symbol,
      currency: config.currency,
      strategy: strategy.meta,
      evidenceLevel: provenance.isFixture ? 'fixture_only' : 'local_data_unverified',
      provenance,
      window: { firstBar: bars[0].date, lastBar: bars[bars.length - 1].date, evalFromMs },
      barCount: bars.length,
      evaluatedBars: evalBars.length,
      skippedDays: core.skippedDays,
      notes,
    },
    performance,
    benchmarks,
    regimes,
    brier: brierScore([], null),
    decisions: countActions(core.decisions),
    rejections: core.results.rejections,
    fills: core.results.fills,
    survivorship,
    reproducibility: {
      configHash: config.configHash,
      dataHash,
      actionsHash: sha256Hex(canonicalJson(corporateActions)),
      auditHeadHash: core.audit.headHash(),
      auditEventCount: core.audit.count(),
    },
    auditEvents: core.audit.events(),
  };
}

/** バー部分集合ごとに同一コンテキストで実行する関数を作る（検証・ウォークフォワード用）。 */
export function makeRunner({ dataset, calendar, config, corporateActions = [] }) {
  return ({ bars, evalFromMs = null, strategy }) => runBacktest({
    dataset: { ok: true, bars, issues: [], provenance: dataset.provenance },
    calendar, config, strategy, corporateActions, evalFromMs, includeBenchmarks: false,
  });
}
