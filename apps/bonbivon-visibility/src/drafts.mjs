// SNS投稿・SEO記事の下書き生成（テンプレート方式。外部モデルAPIは使わない＝追加課金0）。
// 使う事実は「承認済み（verified）の店舗情報」と「承認済み素材」のみ。投稿は一切行わない。
import { fail } from './errors.mjs';
import { GATED_FIELDS, resolveField } from './master.mjs';
import { addDays, canonicalJson, isDateOrIso, isoWeekKey, normalizePhone, normalizeUrl, sha256Hex, similarity } from './util.mjs';

export const WEEKLY_CAP = 3; // 仮上限（Issue #257）
export const DUPLICATE_THRESHOLD = 0.6;
export const DEFAULT_VALID_DAYS = 14;
export const CHANNELS = Object.freeze(['instagram', 'gbp', 'seo-article']);
const NAME_MAX_OCCURRENCES = 2; // 店名の詰め込み防止
const SUPERLATIVE = /(No\.?\s?1|ナンバーワン|日本一|最高|絶対|必ず|100%|唯一)/;

const GATED_PATTERNS = {
  priceRange: /(\d[\d,]*\s*円|[¥￥]\s*\d)/,
  hours: /(\d{1,2}\s*[:：]\s*\d{2}|(?<!\d)\d{1,2}\s*時(?!間)|営業時間|定休|ランチ営業|ディナー営業)/,
  temporaryClosure: /(臨時休業|臨時休み)/,
  reservationUrl: /https?:\/\//,
};

// 本文から取り出す「重要情報」の語。承認済みでも、本文の値が承認値と一致しなければ拒否する。
const URL_RE = /https?:\/\/[^\s)）」』>"'、。]+/g;
const PRICE_RE = /[¥￥]\s*\d[\d,]*|\d[\d,]*\s*円/g;
const TIME_RE = /(\d{1,2})\s*[:：]\s*(\d{2})|(?<!\d)(\d{1,2})\s*時(?!間)(?:\s*(\d{1,2})\s*分)?/g;
const PHONE_RE = /0\d{1,4}[-‐ー]?\d{1,4}[-‐ー]?\d{3,4}/g;

const digitsOf = (t) => t.normalize('NFKC').replace(/[^\d]/g, '').replace(/^0+(?=\d)/, '');
const priceTokens = (text) => new Set((text.normalize('NFKC').match(PRICE_RE) ?? []).map(digitsOf));
const timeTokens = (text) => {
  const out = new Set();
  for (const m of text.normalize('NFKC').matchAll(TIME_RE)) {
    const h = m[1] ?? m[3];
    const mi = m[2] ?? m[4] ?? '00';
    out.add(`${Number(h)}:${mi.padStart(2, '0')}`);
  }
  return out;
};
const urlTokens = (text) => new Set((text.match(URL_RE) ?? []).map((u) => normalizeUrl(u) ?? u));
const phoneTokens = (text) => new Set((text.normalize('NFKC').match(PHONE_RE) ?? []).map(normalizePhone));
const notSubset = (found, allowed) => [...found].filter((x) => !allowed.has(x));
const squash = (t) => t.normalize('NFKC').replace(/\s+/g, '');

export function validateAsset(a) {
  if (!a || typeof a.id !== 'string' || !a.id) fail('INVALID_ASSET', '素材に id が必要');
  if (!['photo', 'fact'].includes(a.type)) fail('INVALID_ASSET', 'type は photo / fact');
  if (typeof a.description !== 'string' || !a.description.trim()) fail('INVALID_ASSET', '素材の説明文が必要', { id: a.id });
  if (typeof a.approvedBy !== 'string' || !a.approvedBy.trim() || !isDateOrIso(a.approvedAt)) {
    fail('UNAPPROVED_ASSET', '承認者と承認日のない素材は使えない', { id: a.id });
  }
  return a;
}

/**
 * 本文中の未承認の主張・承認値と食い違う重要情報・景表法上の断定表現を検出する。
 * - 営業時間・臨時休業・価格・予約URL: 承認前なら本文に含められない。承認済みでも、本文の値（金額・時刻・URL）は承認値と一致が必要。
 * - 電話番号・URL: 本文に出す場合は承認済みの値のみ許可（予約URL・公式サイト・電話）。
 */
export function detectUnbackedClaims(body, master) {
  const found = [];
  const text = body.normalize('NFKC');
  for (const field of GATED_FIELDS) {
    if (field === 'reservationUrl') continue; // URLは下で一括判定（予約URL・公式サイトURLのみ許可）
    if (!GATED_PATTERNS[field].test(text)) continue;
    const r = resolveField(master, field);
    if (r.status !== 'verified') {
      found.push({ field, reason: '承認前の情報を本文に含んでいる' });
      continue;
    }
    const approved = r.value;
    if (field === 'priceRange') {
      const extra = notSubset(priceTokens(text), priceTokens(approved));
      if (extra.length) found.push({ field, reason: '承認済みの価格と異なる金額を含んでいる', values: extra });
    } else if (field === 'hours') {
      const extra = notSubset(timeTokens(text), timeTokens(approved));
      if (extra.length) found.push({ field, reason: '承認済みの営業時間と異なる時刻を含んでいる', values: extra });
      else if (timeTokens(text).size === 0 && !squash(text).includes(squash(approved))) found.push({ field, reason: '営業時間に触れる自由文は、承認済みの値をそのまま含める場合のみ許可' });
    } else if (field === 'temporaryClosure') {
      if (!squash(text).includes(squash(approved))) found.push({ field, reason: '臨時休業の記載が承認済みの文言と一致しない' });
    }
  }
  // URLは、承認済みの予約URL・公式サイトURLのみ許可。それ以外（未承認・別URL）は拒否。
  const allowedUrls = new Set();
  for (const f of ['reservationUrl', 'officialUrl']) {
    const r = resolveField(master, f);
    if (r.status === 'verified') allowedUrls.add(normalizeUrl(r.value));
  }
  const strayUrls = notSubset(urlTokens(text), allowedUrls);
  if (strayUrls.length) found.push({ field: 'reservationUrl', reason: allowedUrls.size ? '承認済みの予約URL・公式サイトURLと異なるURLを含んでいる' : '承認前のURLを本文に含んでいる', values: strayUrls });
  const phone = resolveField(master, 'phone');
  const phones = phoneTokens(text);
  if (phones.size) {
    const allowed = new Set(phone.status === 'verified' ? [normalizePhone(phone.value)] : []);
    const extra = notSubset(phones, allowed);
    if (extra.length) found.push({ field: 'phone', reason: phone.status === 'verified' ? '承認済みの電話番号と異なる番号を含んでいる' : '承認前の電話番号を含んでいる' });
  }
  if (SUPERLATIVE.test(text)) found.push({ field: 'claim', reason: '根拠のない断定・最上級表現' });
  return found;
}

/** 承認と結合する下書きの内容ハッシュ（本文・事実・素材・期限・チャネル）。承認後に1文字でも変われば一致しない。 */
export function draftContentHash(draft) {
  return sha256Hex(canonicalJson({ channel: draft.channel, body: draft.body, facts: draft.facts, assetIds: draft.assetIds, assetDigests: draft.assetDigests ?? null, createdAt: draft.createdAt, validUntil: draft.validUntil, publish: draft.publish }));
}

/** 下書きに添えた事実が承認済みマスターと一致し、本文にも含まれているか。 */
export function checkSources(draft, master) {
  const problems = [];
  for (const f of draft.facts) {
    const r = resolveField(master, f.field);
    if (r.status !== 'verified' || r.value !== f.value) problems.push({ field: f.field, reason: '承認済みマスターと一致しない' });
    else if (!draft.body.includes(f.value)) problems.push({ field: f.field, reason: '本文に出典の事実が含まれない' });
  }
  return problems;
}

function render(channel, { area, name, asset, address }) {
  const addr = address ? `\n所在地: ${address}` : '';
  if (channel === 'seo-article') {
    return [`# ${area}の${name}｜${asset.description.slice(0, 24)}`, '', `${area}で食事の場所を探している方へ。${name}に関する、確認済みの情報をまとめます。`, '', '## 今回のご紹介', asset.description, addr ? `\n## 店舗情報${addr}` : ''].join('\n');
  }
  return `${area}・${name}より。\n${asset.description}${addr}`;
}

export function generateDraft({ master, asset, channel, now, existingDrafts = [], validDays = DEFAULT_VALID_DAYS }) {
  if (!CHANNELS.includes(channel)) fail('INVALID_CHANNEL', `未対応のチャネル: ${String(channel)}`);
  if (!isDateOrIso(now)) fail('INVALID_INPUT', 'now は日付または ISO8601');
  validateAsset(asset);
  const name = resolveField(master, 'name');
  if (name.status !== 'verified') fail('NO_VERIFIED_FACTS', '店名が承認済みでないため下書きを作れない（候補扱いのまま）');
  const week = isoWeekKey(now);
  const used = existingDrafts.filter((d) => isoWeekKey(d.createdAt) === week).length;
  if (used >= WEEKLY_CAP) fail('WEEKLY_CAP_REACHED', `週の上限 ${WEEKLY_CAP} 本に到達`, { week, used });
  const addr = resolveField(master, 'address');
  const area = master.area ?? '吉祥寺';
  const facts = [{ field: 'name', value: name.value }];
  if (addr.status === 'verified') facts.push({ field: 'address', value: addr.value });
  const body = render(channel, { area, name: name.value, asset, address: addr.status === 'verified' ? addr.value : null });
  if (body.split(name.value).length - 1 > NAME_MAX_OCCURRENCES) fail('KEYWORD_STUFFING', '店名の出現回数が多すぎる');
  const claims = detectUnbackedClaims(body, master);
  if (claims.length) fail('UNBACKED_CLAIM', '未承認情報または断定表現を含む', { claims });
  const dup = existingDrafts.find((d) => similarity(d.body, body) >= DUPLICATE_THRESHOLD);
  if (dup) fail('DUPLICATE_DRAFT', '既存の下書きと内容がほぼ同じ', { duplicateOf: dup.id });
  const createdAt = now;
  const draft = {
    id: sha256Hex(`${channel}\n${body}`).slice(0, 16),
    channel,
    body,
    facts,
    assetIds: [asset.id],
    assetDigests: { [asset.id]: sha256Hex(asset.description) },
    status: 'draft',
    publish: false,
    createdAt,
    validUntil: addDays(createdAt, validDays),
    approval: null,
  };
  const problems = checkSources(draft, master);
  if (problems.length) fail('SOURCE_CHECK_FAILED', '出典チェックに失敗', { problems });
  return { ...draft, contentHash: draftContentHash(draft) };
}

export function findExpired(drafts, now) {
  return drafts.filter((d) => d.validUntil < now.slice(0, 10)).map((d) => ({ id: d.id, validUntil: d.validUntil }));
}
