// 公式サイトの監査（オフライン）。HTML・robots.txt・sitemap.xml は呼び出し側が取得済みの文字列を渡す。
// 公式サイトが特定できていない場合は 'unidentified' を返し、新規サイトの作成・推測URLの取得はしない。
import { isHttpsUrl } from './util.mjs';

const AI_BOTS = ['GPTBot', 'ClaudeBot', 'PerplexityBot', 'Google-Extended', 'OAI-SearchBot', 'CCBot'];
const RESERVE_HINT = /(reserve|yoyaku|booking|autoreserve|tabelog\.com\/.*\/rst|ikyu|hotpepper|retty)/i;

function parseRobots(text) {
  const groups = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const k = m[1].toLowerCase();
    if (k === 'user-agent') {
      if (!cur || cur.rules.length) groups.push((cur = { agents: [], rules: [] }));
      cur.agents.push(m[2].toLowerCase());
    } else if (cur && (k === 'disallow' || k === 'allow')) cur.rules.push({ k, v: m[2] });
  }
  return groups;
}

function patternToRegex(pattern) {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

/** robots.txt の判定（RFC 9309 の要点: 最長一致、同長なら Allow 優先、* と $ に対応、該当グループがなければ * グループ）。 */
function robotsAllows(groups, agent, path = '/') {
  const own = groups.filter((x) => x.agents.includes(agent.toLowerCase()));
  const use = own.length ? own : groups.filter((x) => x.agents.includes('*'));
  let best = null;
  for (const g of use) {
    for (const r of g.rules) {
      if (r.v === '') continue; // Disallow: （空）は全許可を意味し、ルールとして扱わない
      if (!patternToRegex(r.v).test(path)) continue;
      const len = r.v.length;
      if (!best || len > best.len || (len === best.len && r.k === 'allow')) best = { len, k: r.k };
    }
  }
  return !best || best.k === 'allow';
}

const blocksRoot = (groups, agent) => !robotsAllows(groups, agent, '/');

function headerValue(headers, name) {
  if (headers === null || headers === undefined) return null;
  if (typeof headers === 'string') {
    const m = headers.split(/\r?\n/).filter((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`)).map((l) => l.slice(name.length + 1).trim());
    return m.length ? m.join(', ') : '';
  }
  const k = Object.keys(headers).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? String(headers[k]) : '';
}

const NOINDEX = /\b(noindex|none)\b/i;

function jsonLdNodes(html) {
  const out = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    try {
      const data = JSON.parse(m[1]);
      const stack = Array.isArray(data) ? [...data] : [data];
      while (stack.length) {
        const n = stack.pop();
        if (n && typeof n === 'object') {
          out.push(n);
          if (Array.isArray(n['@graph'])) stack.push(...n['@graph']);
        }
      }
    } catch {
      out.push({ __invalid: true });
    }
  }
  return out;
}

const hasType = (n, t) => [].concat(n['@type'] ?? []).includes(t);

export const AUDIT_LIMITATIONS = Object.freeze([
  'この監査は取得済みの文字列を静的に調べるだけで、検索エンジンに実際にインデックスされる・AIに引用されることの保証ではない',
  'robots.txt は Googlebot とAIクローラー名の全体ブロックのみを判定（個別パスの許可範囲は /（トップ）のみ確認）',
  'noindex は meta robots と X-Robots-Tag（headers を渡した場合のみ）を確認。JavaScript実行後のDOMは見ていない',
  'sitemap は形式（urlset または sitemapindex）のみ確認。子sitemapとURLの到達性・件数は未検証',
]);

export function auditSite({ url = null, html = null, robotsTxt = null, sitemapXml = null, headers = null } = {}) {
  if (!isHttpsUrl(url)) {
    return { status: 'unidentified', note: '公式サイトURL未特定（管理権限・URLの確認が先）。新サイトは作成しない', checks: [], limitations: AUDIT_LIMITATIONS };
  }
  const checks = [];
  const add = (name, result, detail = null) => checks.push({ name, result, detail });
  const xrt = headerValue(headers, 'x-robots-tag');
  if (headers === null) add('x_robots_tag', 'not_run', 'レスポンスヘッダー未取得（X-Robots-Tag の noindex は未確認）');
  else add('x_robots_tag', xrt && NOINDEX.test(xrt) ? 'fail' : 'pass', xrt || null);
  if (html === null) add('html_fetched', 'not_run', 'HTML未取得');
  else {
    const metaRobots = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0]).filter((t) => /name=["']robots["']/i.test(t)).map((t) => t.match(/content=["']([^"']*)["']/i)?.[1] ?? '');
    add('meta_robots_noindex', metaRobots.some((c) => NOINDEX.test(c)) ? 'fail' : 'pass', metaRobots.join('; ') || null);
    const canonical = html.match(/<link[^>]+rel=["']canonical["'][^>]*>/i)?.[0].match(/href=["']([^"']+)["']/i)?.[1] ?? null;
    add('canonical', canonical ? (new URL(canonical, url).href === new URL(url).href ? 'pass' : 'warn') : 'fail', canonical);
    const generator = html.match(/<meta[^>]+name=["']generator["'][^>]+content=["']([^"']+)["']/i)?.[1] ?? (/wp-content/.test(html) ? 'WordPress(推定)' : null);
    add('cms', generator ? 'info' : 'unknown', generator);
    const nodes = jsonLdNodes(html);
    const rest = nodes.find((n) => hasType(n, 'Restaurant'));
    add('json_ld_restaurant', rest ? 'pass' : nodes.some((n) => n.__invalid) ? 'fail' : 'fail', rest ? null : 'Restaurant の構造化データなし/不正');
    if (rest) {
      for (const f of ['name', 'address', 'telephone', 'openingHoursSpecification', 'servesCuisine', 'menu', 'acceptsReservations']) {
        add(`json_ld_${f}`, rest[f] !== undefined && rest[f] !== null && rest[f] !== '' ? 'pass' : 'warn');
      }
    }
    const links = [...html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)].map((m) => ({ href: m[1], text: m[2].replace(/<[^>]+>/g, '').trim() }));
    add('menu_link', links.some((l) => /menu|メニュー/i.test(l.href + l.text)) ? 'pass' : 'fail');
    add('reservation_link', links.some((l) => RESERVE_HINT.test(l.href) || /予約/.test(l.text)) ? 'pass' : 'fail');
    add('tel_link', links.some((l) => l.href.startsWith('tel:')) ? 'pass' : 'fail');
  }
  if (robotsTxt === null) add('robots', 'not_run', 'robots.txt 未取得');
  else {
    const groups = parseRobots(robotsTxt);
    add('robots_allows_search', blocksRoot(groups, 'Googlebot') ? 'fail' : 'pass');
    const blocked = AI_BOTS.filter((b) => blocksRoot(groups, b));
    add('robots_ai_crawlers', blocked.length ? 'warn' : 'pass', blocked.length ? `全面禁止: ${blocked.join(', ')}` : null);
    add('robots_sitemap_declared', /^\s*sitemap\s*:/im.test(robotsTxt) ? 'pass' : 'warn');
  }
  if (sitemapXml === null) add('sitemap', 'not_run', 'sitemap.xml 未取得');
  else if (/<sitemapindex[\s>]/.test(sitemapXml) && /<loc>/.test(sitemapXml)) add('sitemap', 'info', 'sitemap index（子sitemapは未検証）');
  else add('sitemap', /<urlset[\s>]/.test(sitemapXml) && /<loc>/.test(sitemapXml) ? 'pass' : 'fail');
  return { status: 'audited', url, checks, limitations: AUDIT_LIMITATIONS, summary: { fail: checks.filter((c) => c.result === 'fail').length, warn: checks.filter((c) => c.result === 'warn').length, not_run: checks.filter((c) => c.result === 'not_run').length } };
}
