// AI推薦率の計測。固定8質問を独立した新規セッションで複数回実行した記録のみを集計する。
// 現在のチャット内の回答や、検索結果の掲載有無は「独立AI測定」ではないため受け付けない。
import { fail } from './errors.mjs';
import { canonicalJson, hostOf, isHttpsUrl, isIsoUtc, normalizeText, sha256Hex } from './util.mjs';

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
  if (typeof s.model !== 'string' || !s.model) fail('INVALID_SESSION', 'model が必要');
  if (!isIsoUtc(s.executedAt)) fail('INVALID_SESSION', 'executedAt は ISO8601(Z)');
  if (typeof s.answerText !== 'string' || !s.answerText) fail('INVALID_SESSION', 'answerText（回答の保存）が必要');
  if (!Array.isArray(s.ranking) || s.ranking.some((r) => !Number.isInteger(r?.rank) || r.rank < 1 || typeof r?.name !== 'string')) {
    fail('INVALID_SESSION', 'ranking は {rank>=1, name} の配列');
  }
  if (!Array.isArray(s.citedUrls) || s.citedUrls.some((u) => !isHttpsUrl(u))) fail('INVALID_SESSION', 'citedUrls はhttps URLの配列');
  return s;
}

/** 計測の手順書（実行はしない）。各質問を新規セッションでN回、モデル別に実施する。 */
export function buildProtocol({ models, runsPerQuestion = DEFAULT_MIN_RUNS }) {
  if (!Array.isArray(models) || models.length === 0) fail('INVALID_PROTOCOL', 'models が必要');
  return {
    questionSetHash: QUESTION_SET_HASH,
    rules: ['質問ごとに毎回新しい独立セッションを開く（現在のチャットは使わない）', '回答全文・順位・参照URL・モデル名・実行日時を保存する', '同一セッションIDを再利用しない'],
    plannedRuns: models.length * QUESTIONS.length * runsPerQuestion,
    perModel: models.map((model) => ({ model, questions: QUESTIONS.map((q) => ({ ...q, runs: runsPerQuestion })) })),
  };
}

const rate = (n, d) => (d > 0 ? n / d : null);

/** 引用URLが店舗の掲載URL配下か。末尾スラッシュ差や ?utm 付きは同一視し、前方一致の誤判定（…/13005765 と …/130057650）は避ける。 */
function isCitationOf(cited, listing) {
  if (hostOf(cited) !== hostOf(listing)) return false;
  const base = listing.replace(/\/+$/, '');
  const c = cited.replace(/[?#].*$/, '').replace(/\/+$/, '');
  return c === base || c.startsWith(`${base}/`);
}

export function aggregate(sessions, { aliases, storeUrls = [], minRuns = DEFAULT_MIN_RUNS }) {
  if (!Array.isArray(aliases) || aliases.length === 0) fail('INVALID_INPUT', 'aliases が必要');
  const ids = new Set();
  const keys = aliases.map(normalizeText);
  const isTarget = (name) => keys.includes(normalizeText(name));
  const ownPrefixes = storeUrls.filter(isHttpsUrl);
  const cells = new Map();
  for (const raw of sessions) {
    const s = validateSession(raw);
    if (ids.has(s.sessionId)) fail('DUPLICATE_SESSION', `sessionId が重複: ${s.sessionId}`);
    ids.add(s.sessionId);
    const k = `${s.model}|${s.questionId}`;
    if (!cells.has(k)) cells.set(k, { model: s.model, questionId: s.questionId, runs: 0, mentions: 0, ranks: [], citationRuns: 0, competitors: {} });
    const c = cells.get(k);
    c.runs++;
    const hit = s.ranking.find((r) => isTarget(r.name));
    if (hit) {
      c.mentions++;
      c.ranks.push(hit.rank);
    }
    for (const r of s.ranking) if (!isTarget(r.name)) c.competitors[r.name] = (c.competitors[r.name] ?? 0) + 1;
    if (s.citedUrls.some((u) => ownPrefixes.some((p) => isCitationOf(u, p)))) c.citationRuns++;
  }
  const rows = [...cells.values()]
    .map((c) => ({
      model: c.model,
      questionId: c.questionId,
      runs: c.runs,
      insufficient: c.runs < minRuns,
      mentions: c.mentions,
      recommendRate: rate(c.mentions, c.runs),
      avgRank: c.ranks.length ? c.ranks.reduce((a, b) => a + b, 0) / c.ranks.length : null,
      citationRuns: c.citationRuns,
      citationRate: rate(c.citationRuns, c.runs),
      competitors: c.competitors,
    }))
    .sort((a, b) => `${a.model}|${a.questionId}`.localeCompare(`${b.model}|${b.questionId}`));
  const total = rows.reduce((a, r) => a + r.runs, 0);
  const mentions = rows.reduce((a, r) => a + r.mentions, 0);
  const cites = rows.reduce((a, r) => a + r.citationRuns, 0);
  return {
    measured: total > 0,
    note: total > 0 ? null : '独立AI測定は未実施（セッション記録なし）。推薦率・引用率は null',
    questionSetHash: QUESTION_SET_HASH,
    minRuns,
    overall: { runs: total, recommendRate: rate(mentions, total), citationRate: rate(cites, total), insufficientCells: rows.filter((r) => r.insufficient).length },
    rows,
  };
}
