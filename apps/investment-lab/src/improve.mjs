// 改善候補の採用ゲート。夜間改善は「候補生成まで」で、本番反映はしない。
//
// - 合格基準が未設定・不完全なら常に旧戦略を維持する。
// - ホールドアウトを調整に使った疑いがあれば旧戦略を維持する。
// - 基準を満たしても結果は「人手レビュー対象」にとどまり、autoApply は常に false（自動反映なし）。
// - 候補生成そのもの（失敗事例の記録から新戦略を作る処理）は未実装。ここは採用判定のみ。

const isInt = (x) => Number.isSafeInteger(x);
const isHash = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);

/** 合格基準。NaN/undefined/null/小数/範囲外が1つでもあれば不完全として扱う（fail closed）。 */
function criteriaProblems(c) {
  if (!c || typeof c !== 'object') return ['criteria missing'];
  const p = [];
  if (!isInt(c.minPnlImprovementMinor) || c.minPnlImprovementMinor < 0) p.push('minPnlImprovementMinor must be an integer >= 0');
  if (!isInt(c.maxDrawdownBps) || c.maxDrawdownBps < 0 || c.maxDrawdownBps > 10_000) p.push('maxDrawdownBps must be an integer 0..10000');
  if (!isInt(c.minTrades) || c.minTrades < 1) p.push('minTrades must be an integer >= 1');
  return p;
}

/** 検証成績。比較に必要な全項目（損益・DD・取引数・評価窓・データ/設定ハッシュ）が有効値であること。 */
function validationProblems(v, label) {
  if (!v || typeof v !== 'object') return [`${label}: validation missing`];
  const p = [];
  if (!isInt(v.totalPnlMinor)) p.push(`${label}: totalPnlMinor must be an integer`);
  if (!isInt(v.maxDrawdownBps) || v.maxDrawdownBps < 0 || v.maxDrawdownBps > 10_000) p.push(`${label}: maxDrawdownBps must be an integer 0..10000`);
  if (!isInt(v.trades) || v.trades < 0) p.push(`${label}: trades must be an integer >= 0`);
  if (v.evalFromMs !== null && !isInt(v.evalFromMs)) p.push(`${label}: evalFromMs must be an integer or null (full-period)`);
  if (typeof v.lastBar !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.lastBar)) p.push(`${label}: lastBar must be YYYY-MM-DD`);
  if (!isHash(v.dataHash)) p.push(`${label}: dataHash must be a sha256 hex`);
  if (!isHash(v.configHash)) p.push(`${label}: configHash must be a sha256 hex (costs and limits are part of the config)`);
  return p;
}

/** runBacktest の結果から検証成績を作る（手書きの数値ではなく、実行結果とハッシュを引き継ぐ）。 */
export function validationFromReport(report) {
  return {
    totalPnlMinor: report.performance.totalPnlMinor,
    maxDrawdownBps: report.performance.maxDrawdownBps,
    trades: report.performance.trades,
    evalFromMs: report.meta.window.evalFromMs,
    lastBar: report.meta.window.lastBar,
    dataHash: report.reproducibility.dataHash,
    configHash: report.reproducibility.configHash,
  };
}

/**
 * @param incumbent {name, validation} 独立した検証期間の成績（validationFromReport 形式）
 * @param candidate 同上（同じ検証期間・同じデータ・同じ費用/設定）
 */
export function decideAdoption({ incumbent, candidate, criteria, holdoutTouchedDuringTuning }) {
  const keep = (reason, failed = []) => ({
    decision: 'keep_incumbent', keep: incumbent?.name ?? null, reason, failed, autoApply: false,
  });
  const cp = criteriaProblems(criteria);
  if (cp.length) return keep('NO_CRITERIA', cp);
  if (holdoutTouchedDuringTuning !== false) return keep('HOLDOUT_NOT_CONFIRMED_ISOLATED');
  if (!incumbent?.validation || !candidate?.validation) return keep('MISSING_VALIDATION_RESULTS');

  const vp = [...validationProblems(incumbent.validation, 'incumbent'), ...validationProblems(candidate.validation, 'candidate')];
  if (vp.length) return keep('INVALID_VALIDATION_RESULTS', vp);

  const a = incumbent.validation;
  const b = candidate.validation;
  const mismatch = ['evalFromMs', 'lastBar', 'dataHash', 'configHash'].filter((k) => a[k] !== b[k]);
  if (mismatch.length) return keep('VALIDATION_NOT_COMPARABLE', mismatch.map((k) => `${k} differs between incumbent and candidate`));

  const failed = [];
  const d = b.totalPnlMinor - a.totalPnlMinor;
  if (d < criteria.minPnlImprovementMinor) failed.push(`pnl improvement ${d} < ${criteria.minPnlImprovementMinor}`);
  if (b.maxDrawdownBps > criteria.maxDrawdownBps) failed.push(`maxDrawdownBps ${b.maxDrawdownBps} > ${criteria.maxDrawdownBps}`);
  if (b.trades < criteria.minTrades) failed.push(`trades ${b.trades} < ${criteria.minTrades}`);
  if (failed.length) return keep('CRITERIA_NOT_MET', failed);

  return {
    decision: 'candidate_eligible_for_manual_review',
    candidate: candidate.name, reason: 'CRITERIA_MET', failed: [], autoApply: false,
  };
}
