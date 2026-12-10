import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUESTIONS, QUESTION_SET_HASH, aggregate, buildProtocol, classifyCitation, validateSession } from '../src/ai-visibility.mjs';
import { auditSite } from '../src/site-audit.mjs';

const LISTING = 'https://tabelog.com/tokyo/A1320/A132001/13005765/';
const session = (over = {}) => {
  const questionId = over.questionId ?? 'q1';
  return {
    sessionId: 's1', questionId, questionText: QUESTIONS.find((q) => q.id === questionId)?.text, questionSetHash: QUESTION_SET_HASH, collection: { sourcesRequested: true },
    model: 'model-a', executedAt: '2026-11-29T01:00:00Z', independentSession: true, collectionMethod: 'manual-fresh-session',
    answerText: '回答', ranking: [{ rank: 1, name: 'Salon de Patina' }, { rank: 2, name: 'テスト亭' }], citedUrls: [], ...over,
  };
};
const opts = { aliases: ['テスト亭'], storeUrls: [LISTING] };

test('固定質問は8件で、セットのハッシュが固定されている', () => {
  assert.equal(QUESTIONS.length, 8);
  assert.equal(buildProtocol({ models: ['a', 'b'], runsPerQuestion: 3 }).plannedRuns, 48);
});

test('現在のチャット・検索掲載・独立でない記録は独立AI測定として拒否', () => {
  assert.throws(() => validateSession(session({ collectionMethod: 'current-chat' })), { code: 'NOT_INDEPENDENT' });
  assert.throws(() => validateSession(session({ collectionMethod: 'search-listing' })), { code: 'NOT_INDEPENDENT' });
  assert.throws(() => validateSession(session({ independentSession: false })), { code: 'NOT_INDEPENDENT' });
  assert.throws(() => validateSession(session({ questionId: 'q9' })), { code: 'INVALID_SESSION' });
  assert.throws(() => validateSession(session({ answerText: '' })), { code: 'INVALID_SESSION' });
});

test('記録がなければ推薦率・引用率は null（0%ではない）', () => {
  const r = aggregate([], opts);
  assert.equal(r.measured, false);
  assert.equal(r.overall.recommendRateObserved, null);
  assert.equal(r.overall.citationRateObserved, null);
  assert.equal(r.coverage.status, 'no-data');
  assert.equal(r.overall.reliable, false);
});

test('推薦率・引用率・平均順位を集計し、回数不足を明示する', () => {
  const s = [
    session({ sessionId: 'a', citedUrls: [`${LISTING}?utm=1`] }),
    session({ sessionId: 'b', ranking: [{ rank: 1, name: 'Bistro1048' }] }),
    session({ sessionId: 'c', ranking: [{ rank: 3, name: 'テスト亭' }], citedUrls: ['https://tabelog.com/tokyo/A1320/A132001/130057650/'] }),
  ];
  const r = aggregate(s, opts);
  const cell = r.rows.find((x) => x.questionId === 'q1');
  assert.equal(cell.runs, 3);
  assert.equal(cell.mentions, 2);
  assert.ok(Math.abs(cell.recommendRate - 2 / 3) < 1e-9);
  assert.equal(cell.avgRank, 2.5);
  assert.equal(cell.citationRuns, 1); // 末尾が似ているだけの別店URLは引用に数えない
  assert.equal(cell.insufficient, false);
  assert.equal(aggregate(s.slice(0, 2), opts).rows.find((x) => x.questionId === 'q1').insufficient, true);
  assert.equal(cell.competitors['Salon de Patina'], 1);
});

test('P1-3 欠測セルは分母に隠れない: モデル×8質問の計画に対する実施率・欠測・標本不足を出し、全体値は reliable=false', () => {
  // model-a は q1 だけ3回実施。q2〜q8 と model-b の全質問は未実施
  const s = ['a', 'b', 'c'].map((id) => session({ sessionId: id, ranking: [{ rank: 1, name: 'テスト亭' }] }));
  const r = aggregate(s, { ...opts, models: ['model-a', 'model-b'] });
  assert.equal(r.plan.plannedCells, 16);
  assert.equal(r.plan.plannedRuns, 48);
  assert.equal(r.rows.length, 16);
  assert.equal(r.coverage.status, 'incomplete');
  assert.equal(r.coverage.missingCells.length, 15);
  assert.ok(Math.abs(r.coverage.executionRate - 3 / 48) < 1e-9);
  assert.equal(r.overall.recommendRateObserved, 1); // 観測できた分だけなら100%だが…
  assert.equal(r.overall.reliable, false); // …信頼できる全体値ではない
  assert.match(r.overall.caveat, /欠測/);
  const missing = r.rows.find((x) => x.model === 'model-b' && x.questionId === 'q5');
  assert.deepEqual([missing.missing, missing.runs, missing.recommendRate], [true, 0, null]); // 欠測は0%ではなくnull
  // 全セル×必要回数が揃えば reliable
  const full = [];
  for (const model of ['model-a']) for (const q of QUESTIONS) for (let i = 0; i < 3; i++) full.push(session({ sessionId: `${model}-${q.id}-${i}`, questionId: q.id, model, ranking: i === 0 ? [{ rank: 2, name: 'テスト亭' }] : [] }));
  const ok = aggregate(full, { ...opts, models: ['model-a'] });
  assert.equal(ok.coverage.status, 'complete');
  assert.equal(ok.overall.reliable, true);
  assert.ok(Math.abs(ok.overall.recommendRateObserved - 8 / 24) < 1e-9);
  // 計画外のモデルの記録が混ざったら reliable ではない
  assert.equal(aggregate([...full, session({ sessionId: 'x', model: 'model-z' })], { ...opts, models: ['model-a'] }).coverage.unplannedModels[0], 'model-z');
});

test('P1-3 セッションには実際の質問文・質問セットhash・収集条件が必要。改変した質問は集計しない', () => {
  assert.throws(() => validateSession(session({ questionText: '吉祥寺で一番おいしいお店は？' })), { code: 'QUESTION_MISMATCH' });
  assert.throws(() => validateSession(session({ questionText: undefined })), { code: 'QUESTION_MISMATCH' });
  assert.throws(() => validateSession(session({ questionSetHash: 'deadbeef' })), { code: 'QUESTION_MISMATCH' });
  assert.throws(() => validateSession(session({ collection: undefined })), { code: 'INVALID_SESSION' });
  assert.throws(() => validateSession(session({ collection: { sourcesRequested: 'yes' } })), { code: 'INVALID_SESSION' });
  assert.equal(validateSession(session()).collection.sourcesRequested, true);
});

test('P1-3 minRuns・runs は1以上の整数のみ', () => {
  for (const bad of [0, -1, 1.5, NaN, '3', null]) {
    assert.throws(() => aggregate([], { ...opts, minRuns: bad }), { code: 'INVALID_INPUT' }, String(bad));
  }
  assert.throws(() => buildProtocol({ models: ['a'], runsPerQuestion: 0 }), { code: 'INVALID_INPUT' });
  assert.throws(() => buildProtocol({ models: ['a'], runsPerQuestion: 2.5 }), { code: 'INVALID_INPUT' });
  assert.throws(() => aggregate([], { ...opts, models: [] }), { code: 'INVALID_INPUT' });
});

test('P1-3 引用は店舗固有ページのみ。カテゴリ・検索一覧は別指標、URLは正規化、メンション有無との関係を分ける', () => {
  const own = [LISTING];
  assert.equal(classifyCitation(LISTING, own), 'store-page');
  assert.equal(classifyCitation('https://www.tabelog.com/tokyo/A1320/A132001/13005765', own), 'store-page'); // www・末尾スラッシュ差
  assert.equal(classifyCitation('HTTPS://TABELOG.COM/tokyo/A1320/A132001/13005765/?utm_source=x#top', own), 'store-page');
  assert.equal(classifyCitation(`${LISTING}dtlmenu/`, own), 'store-page'); // 店舗配下のページ
  assert.equal(classifyCitation('https://tabelog.com/tokyo/A1320/A132001/130057650/', own), 'other'); // 前方一致の誤判定をしない
  assert.equal(classifyCitation('https://tabelog.com/tokyo/A1320/A132001/rstLst/', own), 'listing-or-search'); // カテゴリ一覧
  assert.equal(classifyCitation('https://tabelog.com/tokyo/A1320/', own), 'other');
  assert.equal(classifyCitation('https://tabelog.com/', ['https://tabelog.com/']), 'other'); // ルートだけの掲載URLは店舗固有とみなさない
  const s = [
    session({ sessionId: 'a', ranking: [{ rank: 1, name: 'テスト亭' }], citedUrls: [LISTING] }), // 言及あり＋引用
    session({ sessionId: 'b', ranking: [{ rank: 1, name: 'Bistro1048' }], citedUrls: [`${LISTING}?x=1`] }), // 言及なし＋引用
    session({ sessionId: 'c', ranking: [{ rank: 1, name: 'テスト亭' }], citedUrls: ['https://tabelog.com/tokyo/A1320/A132001/rstLst/'] }), // 一覧のみ
  ];
  const cell = aggregate(s, opts).rows.find((x) => x.questionId === 'q1');
  assert.equal(cell.citationRuns, 2);
  assert.equal(cell.citedWithMention, 1);
  assert.equal(cell.listingCitationRuns, 1);
  assert.equal(cell.sourcesRequestedRuns, 3);
});

test('同じsessionIdの二重登録を拒否', () => {
  assert.throws(() => aggregate([session(), session()], opts), { code: 'DUPLICATE_SESSION' });
});

test('公式サイト未特定なら監査せず unidentified（新サイトは作らない）', () => {
  assert.equal(auditSite({}).status, 'unidentified');
  assert.equal(auditSite({ url: 'http://insecure.test' }).status, 'unidentified');
});

const HTML = `<html><head><link rel="canonical" href="https://shop.example.test/"><meta name="generator" content="WordPress 6">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Restaurant","name":"テスト亭","address":"x","telephone":"0422","servesCuisine":"French"}]}</script></head>
<body><a href="/menu/">メニュー</a><a href="https://autoreserve.com/ja/restaurants/x">ご予約</a><a href="tel:0422000000">電話</a></body></html>`;

test('公式サイト監査: canonical・Restaurant構造化データ・メニュー・予約・電話を判定', () => {
  const r = auditSite({ url: 'https://shop.example.test/', html: HTML, robotsTxt: 'User-agent: *\nDisallow:\nSitemap: https://shop.example.test/sitemap.xml', sitemapXml: '<urlset><url><loc>https://shop.example.test/</loc></url></urlset>' });
  const c = Object.fromEntries(r.checks.map((x) => [x.name, x.result]));
  assert.equal(c.canonical, 'pass');
  assert.equal(c.json_ld_restaurant, 'pass');
  assert.equal(c.json_ld_openingHoursSpecification, 'warn');
  assert.equal(c.menu_link, 'pass');
  assert.equal(c.reservation_link, 'pass');
  assert.equal(c.tel_link, 'pass');
  assert.equal(c.robots_allows_search, 'pass');
  assert.equal(c.sitemap, 'pass');
});

test('robots: 全面禁止・AIクローラー禁止・未取得を区別', () => {
  const html = '<html></html>';
  const blocked = auditSite({ url: 'https://shop.example.test/', html, robotsTxt: 'User-agent: *\nDisallow: /' });
  assert.equal(blocked.checks.find((x) => x.name === 'robots_allows_search').result, 'fail');
  const aiBlocked = auditSite({ url: 'https://shop.example.test/', html, robotsTxt: 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow:' });
  assert.equal(aiBlocked.checks.find((x) => x.name === 'robots_allows_search').result, 'pass');
  assert.match(aiBlocked.checks.find((x) => x.name === 'robots_ai_crawlers').detail, /GPTBot/);
  assert.equal(auditSite({ url: 'https://shop.example.test/' }).checks.find((x) => x.name === 'robots').result, 'not_run');
});

test('P1-6 noindex（meta robots / X-Robots-Tag）を検出し、検索可否の保証ではないことを明示する', () => {
  const url = 'https://shop.example.test/';
  const c = (r) => Object.fromEntries(r.checks.map((x) => [x.name, x.result]));
  const meta = auditSite({ url, html: '<html><head><meta name="robots" content="noindex, follow"></head></html>' });
  assert.equal(c(meta).meta_robots_noindex, 'fail');
  assert.equal(c(auditSite({ url, html: '<meta name="ROBOTS" content="none">' })).meta_robots_noindex, 'fail');
  assert.equal(c(auditSite({ url, html: '<meta name="robots" content="index,follow">' })).meta_robots_noindex, 'pass');
  assert.equal(c(auditSite({ url, html: '<html></html>', headers: 'HTTP/2 200\r\nX-Robots-Tag: noindex\r\ncontent-type: text/html' })).x_robots_tag, 'fail');
  assert.equal(c(auditSite({ url, headers: { 'x-robots-tag': 'noarchive' } })).x_robots_tag, 'pass');
  assert.equal(c(auditSite({ url, html: '<html></html>' })).x_robots_tag, 'not_run'); // ヘッダー未取得は未確認と明示
  const r = auditSite({ url, html: '<html></html>' });
  assert.ok(r.limitations.some((t) => /保証ではない/.test(t)));
  assert.ok(auditSite({}).limitations.length > 0);
});

test('P1-6 sitemap index を扱い、robots は最長一致・Allow優先・ワイルドカードで判定する', () => {
  const url = 'https://shop.example.test/';
  const c = (r) => r.checks.find((x) => x.name === 'sitemap');
  const idx = auditSite({ url, sitemapXml: '<sitemapindex><sitemap><loc>https://shop.example.test/a.xml</loc></sitemap></sitemapindex>' });
  assert.equal(c(idx).result, 'info');
  assert.match(c(idx).detail, /子sitemapは未検証/);
  assert.equal(c(auditSite({ url, sitemapXml: '<html>not xml sitemap</html>' })).result, 'fail');
  const allows = (robots) => auditSite({ url, robotsTxt: robots }).checks.find((x) => x.name === 'robots_allows_search').result;
  assert.equal(allows('User-agent: *\nDisallow: /\nAllow: /$'), 'pass'); // トップだけ許可（最長一致）
  assert.equal(allows('User-agent: *\nDisallow: /'), 'fail');
  assert.equal(allows('User-agent: *\nDisallow: /private/'), 'pass');
  assert.equal(allows('User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow:'), 'fail'); // 専用グループ優先
  assert.equal(allows('User-agent: *\nDisallow: /*'), 'fail');
});
