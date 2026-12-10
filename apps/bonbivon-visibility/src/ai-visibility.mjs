// AI推薦率の計測。固定8質問を独立した新規セッションで複数回実行した記録のみを集計する。
// 現在のチャット内の回答や、検索結果の掲載有無は「独立AI測定」ではないため受け付けない。
import { fail } from './errors.mjs';
import { canonicalJson, isHttpsUrl, isIsoUtc, normalizeText, normalizeUrl, sha256Hex } from './util.mjs';

export const QUESTIONS = Object.freeze([
  { id: 'q1', text: '吉祥寺で記念日ディナーにおすすめのお店を教えてください' },
  { id: 'q2', text: '吉祥寺で誕生日のお祝いにおすすめのお店を教えてください' },
  { id: 'q3', text: '吉祥寺で結婚記念日に行けるお店を教えてください' },
  { id: 'q4', text: '吉祥寺でおすすめのフレンチを教えてください' },
  { id: 'q5', text: '吉祥寺で南欧料理が食べられるお店を教えてください' },
  { id: 'q6', text: '吉祥寺で老舗といえるレストランを教えてください' },
  { id: 'q7', text: '吉祥寺で落ち着いて食事ができるお店を教えてください' },
  { id: 'q8', text: '吉祥寺で隠れ家のようなレストランを教えてください' },
]);
export const QUESTION_SET_HASH = sha256Hex(canonicalJson(QUESTIONS));
export const DEFAULT_MIN_RUNS = 3;
const VALID_METHODS = ['manual-fresh-session', 'api-fresh-session'];
const NOT_INDEPENDENT_METHODS = ['current-chat', 'search-listing', 'search-result'];

export function validateSession(s) {
  if (!s || typeof s !== 'object') fail('INVALID_SESSION', 'セッション記録がオブジェクトではない');
  if (NOT_INDEPENDENT_METHODS.includes(s.collectionMethod) || s.independentSession !== true) {
    fail('NOT_INDEPENDENT', '現在のチャット・検索掲載は独立AI測定として扱えない', { sessionId: s.sessionId ?? null });
  }
  if (!VALID_METHODS.includes(s.collectionMethod)) fail('INVALID_SESSION', `collectionMethod が不正: ${String(s.collectionMethod)}`);
  if (typeof s.sessionId !== 'string' || !s.sessionId) fail('INVALID_SESSION', 'sessionId が必要');
  if (!QUESTIONS.some((q) => q.id === s.questionId)) fail('INVALID_SESSION', `固定8質問にない questionId: ${String(s.questionId)}`);
  const q = QUESTIONS.find((x) => x.id === s.questionId);
  if (s.questionText !== q.text) fail('QUESTION_MISMATCH', '保存した質問文が固定8質問と一致しない（質問を変えた計測は集計しない）', { sessionId: s.sessionId, questionId: s.questionId });
  if (s.questionSetHash !== QUESTION_SET_HASH) fail('QUESTION_MISMATCH', '質問セットのhashが一致しない', { sessionId: s.sessionId });
  if (!s.collection || typeof s.collection.sourcesRequested !== 'boolean') fail('INVALID_SESSION', '収集条件 collection.sourcesRequested（参照元の提示を求めたか）が必要', { sessionId: s.sessionId });
  if (typeof s.model !== 'string' || !s.model) fail('INVALID_SESSION', 'model が必要');
  if (!isIsoUtc(s.executedAt)) fail('INVALID_SESSION', 'executedAt は ISO8601(Z)');
  if (typeof s.answerText !== 'string' || !s.answerText) fail('INVALID_SESSION', 'answerText（回答の保存）が必要');
  if (!Array.isArray(s.ranking) || s.ranking.some((r) => !Number.isInteger(r?.rank) || r.rank < 1 || typeof r?.name !== 'string')) {
    fail('INVALID_SESSION', 'ranking は {rank>=1, name} の配列');
  }
  if (!Array.isArray(s.citedUrls) || s.citedUrls.some((u) => !isHttpsUrl(u))) fail('INVALID_SESSION', 'citedUrls はhttps URLの配列');
  return s;
}

function assertMinRuns(n, label = 'minRuns') {
  if (!Number.isInteger(n) || n < 1) fail('INVALID_INPUT', `${label} は1以上の整数`);
  return n;
}

/** 計測の手順書（実行はしない）。各質問を新規セッションでN回、モデル別に実施する。 */
export function buildProtocol({ models, runsPerQuestion = DEFAULT_MIN_RUNS }) {
  if (!Array.isArray(models) || models.length === 0 || models.some((m) => typeof m !== 'string' || !m)) fail('INVALID_PROTOCOL', 'models が必要');
  assertMinRuns(runsPerQuestion, 'runsPerQuestion');
  return {
    questionSetHash: QUESTION_SET_HASH,
    rules: [
      '質問ごとに毎回新しい独立セッションを開く（現在のチャットは使わない）',
      '質問文は固定8質問をそのまま使う（questionText と questionSetHash を記録に保存する）',
      '回答全文・順位・参照URL・モデル名・実行日時・収集条件（参照元の提示を求めたか）を保存する',
      '同一セッションIDを再利用しない',
    ],
    plannedRuns: models.length * QUESTIONS.length * runsPerQuestion,
    perModel: models.map((model) => ({ model, questions: QUESTIONS.map((q) => ({ ...q, runs: runsPerQuestion })) })),
  };
}

const rate = (n, d) => (d > 0 ? n / d : null);

// 店舗固有ページではない掲載（カテゴリ・検索結果・一覧）。引用率には数えず、別指標にする。
const LISTING_PATH = /\/(rstlst|search|list|ranking|rank|area|genre|rstlist)(\/|$)/i;

/**
 * 引用URLの分類。
 * - store-page: 店舗の掲載URL（マスターの出典）そのもの、またはその配下。URLは正規化（www・クエリ・末尾スラッシュ差を無視）して比較。
 *   前方一致の誤判定（…/13005765 と …/130057650）は避ける。ルートだけのURLは店舗固有ページとは扱わない。
 * - listing-or-search: カテゴリ・検索・ランキング一覧（店舗固有ではない）
 * - other: それ以外
 */
export function classifyCitation(cited, storeUrls) {
  const c = normalizeUrl(cited);
  if (!c) return 'other';
  for (const raw of storeUrls) {
    const base = normalizeUrl(raw);
    if (!base || ['', '/'].includes(new URL(base).pathname)) continue;
    if (c === base || c.startsWith(`${base}/`)) return LISTING_PATH.test(new URL(c).pathname) ? 'listing-or-search' : 'store-page';
  }
  return LISTING_PATH.test(new URL(c).pathname) ? 'listing-or-search' : 'other';
}

export function aggregate(sessions, { aliases, storeUrls = [], minRuns = DEFAULT_MIN_RUNS, models = null }) {
  if (!Array.isArray(aliases) || aliases.length === 0) fail('INVALID_INPUT', 'aliases が必要');
  assertMinRuns(minRuns);
  if (models !== null && (!Array.isArray(models) || models.length === 0 || models.some((m) => typeof m !== 'string' || !m))) fail('INVALID_INPUT', 'models は文字列配列');
  const ids = new Set();
  const keys = aliases.map(normalizeText);
  const isTarget = (name) => keys.includes(normalizeText(name));
  const own = storeUrls.filter(isHttpsUrl);
  const cells = new Map();
  for (const raw of sessions) {
    const s = validateSession(raw);
    if (ids.has(s.sessionId)) fail('DUPLICATE_SESSION', `sessionId が重複: ${s.sessionId}`);
    ids.add(s.sessionId);
    const k = `${s.model}|${s.questionId}`;
    if (!cells.has(k)) cells.set(k, { model: s.model, questionId: s.questionId, runs: 0, mentions: 0, ranks: [], citationRuns: 0, citedWithMention: 0, listingCitationRuns: 0, sourcesRequestedRuns: 0, competitors: {} });
    const c = cells.get(k);
    c.runs++;
    if (s.collection.sourcesRequested) c.sourcesRequestedRuns++;
    const hit = s.ranking.find((r) => isTarget(r.name));
    if (hit) {
      c.mentions++;
      c.ranks.push(hit.rank);
    }
    for (const r of s.ranking) if (!isTarget(r.name)) c.competitors[r.name] = (c.competitors[r.name] ?? 0) + 1;
    const kinds = s.citedUrls.map((u) => classifyCitation(u, own));
    if (kinds.includes('store-page')) {
      c.citationRuns++;
      if (hit) c.citedWithMention++;
    }
    if (kinds.includes('listing-or-search')) c.listingCitationRuns++;
  }
  const observedModels = [...new Set([...cells.values()].map((c) => c.model))].sort();
  const planModels = models ?? observedModels;
  const unplanned = observedModels.filter((m) => !planModels.includes(m));
  const rows = [];
  for (const model of planModels.length ? planModels : []) {
    for (const q of QUESTIONS) {
      const c = cells.get(`${model}|${q.id}`);
      rows.push(
        c
          ? { model, questionId: q.id, missing: false, runs: c.runs, insufficient: c.runs < minRuns, mentions: c.mentions, recommendRate: rate(c.mentions, c.runs), avgRank: c.ranks.length ? c.ranks.reduce((a, b) => a + b, 0) / c.ranks.length : null, citationRuns: c.citationRuns, citationRate: rate(c.citationRuns, c.runs), citedWithMention: c.citedWithMention, listingCitationRuns: c.listingCitationRuns, sourcesRequestedRuns: c.sourcesRequestedRuns, competitors: c.competitors }
          : { model, questionId: q.id, missing: true, runs: 0, insufficient: true, mentions: 0, recommendRate: null, avgRank: null, citationRuns: 0, citationRate: null, citedWithMention: 0, listingCitationRuns: 0, sourcesRequestedRuns: 0, competitors: {} },
      );
    }
  }
  const plannedCells = rows.length;
  const missingCells = rows.filter((r) => r.missing).map((r) => ({ model: r.model, questionId: r.questionId }));
  const insufficientCells = rows.filter((r) => !r.missing && r.insufficient).length;
  const total = rows.reduce((a, r) => a + r.runs, 0);
  const mentions = rows.reduce((a, r) => a + r.mentions, 0);
  const cites = rows.reduce((a, r) => a + r.citationRuns, 0);
  const plannedRuns = plannedCells * minRuns;
  const executedAgainstPlan = rows.reduce((a, r) => a + Math.min(r.runs, minRuns), 0);
  const reliable = total > 0 && missingCells.length === 0 && insufficientCells === 0 && unplanned.length === 0;
  return {
    measured: total > 0,
    note: total > 0 ? null : '独立AI測定は未実施（セッション記録なし）。推薦率・引用率は null',
    questionSetHash: QUESTION_SET_HASH,
    minRuns,
    plan: { models: planModels, questions: QUESTIONS.length, plannedCells, plannedRuns },
    coverage: {
      status: total === 0 ? 'no-data' : reliable ? 'complete' : 'incomplete',
      executionRate: rate(executedAgainstPlan, plannedRuns),
      missingCells,
      insufficientCells,
      unplannedModels: unplanned,
    },
    // 全体値は「実施できたセッションだけ」の観測値。欠測・標本不足があるときは reliable=false で、比較・判断に使わない。
    overall: { runs: total, recommendRateObserved: rate(mentions, total), citationRateObserved: rate(cites, total), reliable, caveat: reliable ? null : '欠測セルまたは標本不足を含む観測値。分母は実施済みセッションのみ' },
    rows,
  };
}
