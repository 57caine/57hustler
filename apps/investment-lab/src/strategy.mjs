// research/decision 層。最初は決定論的な単純ベースライン（hold・買い持ち・移動平均）のみ。
// AI判断アダプタは未実装（モック用の型だけ assertDecision で規定）。
//
// 重要:
// - 戦略は decide({view, position, nowMs}) しか受け取らない。口座・リスクエンジン・設定は渡さないため、上限を変更できない。
// - 判断には 仮説・反証条件・無効化条件・出典（観測時点つき）を必須化する。欠けた判断は拒否され、見送り(hold)扱い。
// - confidence は校正済みと宣言されない限り「確率」として扱わない（Brier算出の対象外）。
import { InvestmentLabError } from './errors.mjs';

const ACTIONS = new Set(['buy', 'sell', 'hold']);

export function assertDecision(decision, nowMs) {
  const fail = (why) => { throw new InvestmentLabError('DECISION_INVALID', why); };
  if (!decision || typeof decision !== 'object') fail('decision must be an object');
  if (!ACTIONS.has(decision.action)) fail(`action must be buy/sell/hold (got ${String(decision.action)})`);
  for (const k of ['hypothesis', 'falsification', 'invalidation']) {
    if (typeof decision[k] !== 'string' || decision[k].trim() === '') fail(`${k} is required`);
  }
  if (!Array.isArray(decision.sources) || decision.sources.length === 0) fail('sources (name + observedAt) are required');
  for (const s of decision.sources) {
    if (typeof s?.name !== 'string' || !Number.isFinite(s?.observedAtMs)) fail('each source needs name and observedAtMs');
    if (s.observedAtMs > nowMs) fail(`source "${s.name}" observed after decision time (look-ahead)`);
  }
  if (decision.setupQuality !== undefined && ![0, 1, 2, 3].includes(decision.setupQuality)) fail('setupQuality must be 0..3');
  if (decision.calibrated === true && !(decision.probability >= 0 && decision.probability <= 1)) {
    fail('calibrated decisions must carry probability in [0,1]');
  }
  if (decision.calibrated !== true && decision.probability !== undefined) {
    fail('probability may only be set on calibrated decisions; confidence is a score, not a probability');
  }
  return decision;
}

function baseDecision(action, view, extra) {
  const last = view[view.length - 1];
  return {
    action,
    symbol: last.symbol,
    hypothesis: extra.hypothesis,
    falsification: extra.falsification,
    invalidation: extra.invalidation,
    sources: [{ name: `${last.source}@${last.dataVersion}`, observedAtMs: last.a }],
    regime: extra.regime ?? 'unknown',
    confidence: null,
    calibrated: false,
    setupQuality: extra.setupQuality ?? 0,
    riskState: 'normal',
    toxicFlow: false,
  };
}

export function holdStrategy() {
  return Object.freeze({
    meta: { name: 'hold', params: {} },
    decide({ view }) {
      return baseDecision('hold', view, {
        hypothesis: 'ベースライン: 何もしない（現金保有）',
        falsification: '現金保有が買い持ちを継続的に下回る',
        invalidation: '常時有効（比較対象のため）',
      });
    },
  });
}

/**
 * ベンチマーク用: 評価開始後の最初に取引可能な判断で買い、以後は保有し続ける。
 * 「最初のバー」ではなく「未保有ならいつでも」を条件にするため、ウォームアップ区間（履歴のみのバー）があっても
 * 評価開始時に買う。リスク拒否・欠損で約定しなかった場合は、約定するまで以降の判断ごとに再試行する（再試行方針）。
 * 同一注文が二重に出ることはない: 買い注文は次バー始値で約定または拒否され、次の判断前に結果が確定するため。
 * これは同じ費用・同じリスク上限の買い持ちであり、実際の市場指数ではない。
 */
export function buyAndHoldStrategy() {
  return Object.freeze({
    meta: { name: 'buy_and_hold', params: {} },
    decide({ view, position }) {
      return baseDecision(position === 0 ? 'buy' : 'hold', view, {
        hypothesis: 'ベンチマーク: 評価開始後の最初の取引可能な判断で買い、以後保有する（拒否時は約定まで再試行）',
        falsification: '現金保有を下回る',
        invalidation: '常時有効（比較対象のため）',
      });
    },
  });
}

function sma(values, n) {
  let sum = 0;
  for (let i = values.length - n; i < values.length; i += 1) sum += values[i];
  return sum / n;
}

/** 単純移動平均クロス。fast > slow かつ未保有で買い、fast < slow かつ保有中で売り。 */
export function smaCrossStrategy({ fast, slow }) {
  if (!Number.isSafeInteger(fast) || !Number.isSafeInteger(slow) || fast < 1 || slow <= fast) {
    throw new InvestmentLabError('STRATEGY_PARAMS_INVALID', `need integer 1 <= fast < slow (got ${fast}, ${slow})`);
  }
  return Object.freeze({
    meta: { name: 'sma_cross', params: { fast, slow } },
    decide({ view, position }) {
      const text = {
        hypothesis: `直近${fast}本の平均が直近${slow}本の平均を上回る間は上昇基調が続く`,
        falsification: `買い後に${fast}本平均が${slow}本平均を下回る、または費用控除後の損益が買い持ちを継続的に下回る`,
        invalidation: `履歴が${slow + 1}本未満、またはデータ欠損・陳腐化`,
      };
      if (view.length < slow + 1) return baseDecision('hold', view, { ...text, regime: 'insufficient_history' });
      const closes = view.map((b) => b.close);
      const f = sma(closes, fast);
      const s = sma(closes, slow);
      if (f > s && position === 0) return baseDecision('buy', view, { ...text, regime: 'uptrend', setupQuality: 1 });
      if (f < s && position > 0) return baseDecision('sell', view, { ...text, regime: 'downtrend', setupQuality: 1 });
      return baseDecision('hold', view, { ...text, regime: f > s ? 'uptrend' : 'downtrend' });
    },
  });
}

export function createStrategy(name, params = {}) {
  if (name === 'hold') return holdStrategy();
  if (name === 'buy_and_hold') return buyAndHoldStrategy();
  if (name === 'sma_cross') return smaCrossStrategy(params);
  throw new InvestmentLabError('STRATEGY_UNKNOWN', `unknown strategy "${String(name)}" (AI adapters are not implemented)`);
}
