// 改善候補の採用ゲート。夜間改善は「候補生成まで」で、本番反映はしない。
//
// - 合格基準が未設定・不完全なら常に旧戦略を維持する。
// - ホールドアウトを調整に使った疑いがあれば旧戦略を維持する。
// - 基準を満たしても結果は「人手レビュー対象」にとどまり、autoApply は常に false（自動反映なし）。
// - 候補生成そのもの（失敗事例の記録から新戦略を作る処理）は未実装。ここは採用判定のみ。

const REQUIRED_CRITERIA = ['minPnlImprovementMinor', 'maxDrawdownBps', 'minTrades'];

/**
 * @param incumbent {name, validation:{totalPnlMinor, maxDrawdownBps, trades}} 独立した検証期間の成績
 * @param candidate 同上（同じ検証期間・同じ費用）
 */
export function decideAdoption({ incumbent, candidate, criteria, holdoutTouchedDuringTuning }) {
  const keep = (reason, failed = []) => ({
    decision: 'keep_incumbent', keep: incumbent?.name ?? null, reason, failed, autoApply: false,
  });
  if (!criteria || REQUIRED_CRITERIA.some((k) => !Number.isSafeInteger(criteria[k]))) {
    return keep('NO_CRITERIA');
  }
  if (holdoutTouchedDuringTuning !== false) return keep('HOLDOUT_NOT_CONFIRMED_ISOLATED');
  if (!incumbent?.validation || !candidate?.validation) return keep('MISSING_VALIDATION_RESULTS');

  const failed = [];
  const d = candidate.validation.totalPnlMinor - incumbent.validation.totalPnlMinor;
  if (d < criteria.minPnlImprovementMinor) failed.push(`pnl improvement ${d} < ${criteria.minPnlImprovementMinor}`);
  if (candidate.validation.maxDrawdownBps > criteria.maxDrawdownBps) {
    failed.push(`maxDrawdownBps ${candidate.validation.maxDrawdownBps} > ${criteria.maxDrawdownBps}`);
  }
  if (candidate.validation.trades < criteria.minTrades) failed.push(`trades ${candidate.validation.trades} < ${criteria.minTrades}`);
  if (failed.length) return keep('CRITERIA_NOT_MET', failed);

  return {
    decision: 'candidate_eligible_for_manual_review',
    candidate: candidate.name, reason: 'CRITERIA_MET', failed: [], autoApply: false,
  };
}
