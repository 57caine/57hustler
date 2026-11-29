import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUESTIONS, aggregate, buildProtocol, validateSession } from '../src/ai-visibility.mjs';
import { auditSite } from '../src/site-audit.mjs';

const LISTING = 'https://tabelog.com/tokyo/A1320/A132001/13005765/';
const session = (over = {}) => ({
  sessionId: 's1', questionId: 'q1', model: 'model-a', executedAt: '2026-11-29T01:00:00Z', independentSession: true, collectionMethod: 'manual-fresh-session',
  answerText: '回答', ranking: [{ rank: 1, name: 'Salon de Patina' }, { rank: 2, name: 'テスト亭' }], citedUrls: [], ...over,
});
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
  assert.equal(r.overall.recommendRate, null);
  assert.equal(r.overall.citationRate, null);
});

test('推薦率・引用率・平均順位を集計し、回数不足を明示する', () => {
  const s = [
    session({ sessionId: 'a', citedUrls: [`${LISTING}?utm=1`] }),
    session({ sessionId: 'b', ranking: [{ rank: 1, name: 'Bistro1048' }] }),
    session({ sessionId: 'c', ranking: [{ rank: 3, name: 'テスト亭' }], citedUrls: ['https://tabelog.com/tokyo/A1320/A132001/130057650/'] }),
  ];
  const r = aggregate(s, opts);
  const cell = r.rows[0];
  assert.equal(cell.runs, 3);
  assert.equal(cell.mentions, 2);
  assert.ok(Math.abs(cell.recommendRate - 2 / 3) < 1e-9);
  assert.equal(cell.avgRank, 2.5);
  assert.equal(cell.citationRuns, 1); // 末尾が似ているだけの別店URLは引用に数えない
  assert.equal(cell.insufficient, false);
  assert.equal(aggregate(s.slice(0, 2), opts).rows[0].insufficient, true);
  assert.equal(cell.competitors['Salon de Patina'], 1);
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
