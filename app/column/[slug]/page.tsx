import { Metadata } from 'next';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import Image from 'next/image';
import { columns, getColumnBySlug, columnContent } from '@/lib/columns';
import { eyeColumns, eyeColumnContent, type EyeColumnMeta } from '@/lib/eye-columns';
import { karakonColumnContent } from '@/lib/karakon-columns';
import { allColumns, getAnyColumnBySlug } from '@/lib/all-columns';
import ArticleTOC from '@/components/ArticleTOC';
import { getHeroImage, stableIndex } from '@/lib/unsplash';

// 記事セクション別のUnsplash検索クエリ（英語）。カテゴリーページのヒーロー画像と統一トーン。
const SECTION_HERO_QUERY: Record<string, string> = {
  megane: 'eyeglasses frame fashion',
  vr: 'vr headset virtual reality',
  lasik: 'eye surgery clinic medical',
  'eye-care': 'eye care contact lens drops',
  'eye-goods': 'eye mask relaxation care',
  karakon: 'colored contact lens eye makeup',
};
const DEFAULT_HERO_QUERY = 'contact lens eye close up macro';

// sectionを持たないコンタクトレンズ全般カテゴリ（47記事）は1クエリに集中しすぎて
// 画像が量産感を持って重複するため、記事タイトルのキーワードでさらに細分化する。
// 上から順に判定し、最初に一致したルールを採用する。
const CONTACT_SUB_QUERY: { test: RegExp; query: string }[] = [
  { test: /度数|処方箋|PWR|BC|DIA|CYL|AXIS|装用指示書/, query: 'contact lens prescription eye exam' },
  { test: /乱視|遠近両用|老眼|老視/, query: 'contact lens presbyopia reading glasses' },
  { test: /カラコン/, query: 'colored contact lens beauty makeup eye' },
  { test: /ドライアイ|乾き|乾燥/, query: 'dry eye relief eye drops' },
  { test: /ケア方法|ケア用品|洗浄|お手入れ/, query: 'contact lens case solution cleaning' },
  { test: /アキュビュー|デイリーズ|メニコン|シリコーンハイドロゲル|vs |違い|徹底比較/, query: 'contact lens brand comparison box' },
  { test: /通販|ネット購入|ショップ|レンズゼロ|レンズネット|購入ガイド|入門|初心者|節約|年間コスト|お得/, query: 'online shopping delivery package' },
];

function getHeroQuery(column: { category?: string; section?: string; title: string }): string {
  if (column.section) return SECTION_HERO_QUERY[column.section] ?? DEFAULT_HERO_QUERY;
  if (column.category === 'カラコン') return SECTION_HERO_QUERY.karakon;
  const sub = CONTACT_SUB_QUERY.find(rule => rule.test.test(column.title));
  return sub?.query ?? DEFAULT_HERO_QUERY;
}

const PINTEREST_PILOT = new Set(['1day-vs-2week-dotchiga-otoku', 'acuvue-zenkindai-hikaku', 'contact-nenkan-cost']);
const PURCHASE_GUIDES = new Set(['kanso-shinikui-contact', 'acuvue-zenkindai-hikaku', '1day-vs-2week-dotchiga-otoku', 'contact-net-kounyu-guide', 'contact-nenkan-cost']);
const shareUrl = (slug: string, source: string) => `https://www.lens-navi.jp/column/${slug}?utm_source=${source}&utm_medium=social&utm_campaign=reader_share`;

const RAKUTEN = (kw: string) => `https://hb.afl.rakuten.co.jp/ichiba/5567171b.a80702dc.5567171c.a1d1b6fc/?pc=${encodeURIComponent('https://search.rakuten.co.jp/search/mall/' + kw + '/')}`;

// Use the article topic for shopping links instead of always searching for 1day lenses.
function contactLensSearchTerm(title: string): string {
  if (/2week|2ウィーク|2週間|ツーウィーク/i.test(title)) return 'コンタクトレンズ 2week';
  if (/カラコン|カラーコンタクト/.test(title)) return 'カラコン ワンデー';
  if (/乱視/.test(title)) return '乱視用 コンタクトレンズ';
  if (/遠近両用/.test(title)) return '遠近両用 コンタクトレンズ';
  return 'コンタクトレンズ ワンデー';
}

const SECTION_CTA: Record<string, { label: string; rakuten: string }> = {
  megane:      { label: '眼鏡・サングラスを楽天で探す', rakuten: '眼鏡フレーム おすすめ' },
  vr:          { label: 'VR・スマートグラスを楽天で探す', rakuten: 'VRゴーグル Meta Quest' },
  lasik:       { label: 'アイケアグッズを楽天で探す', rakuten: '目薬 コンタクト' },
  'eye-care':  { label: 'アイケアグッズを楽天で探す', rakuten: 'ドライアイ 目薬 コンタクト' },
  'eye-goods': { label: '目のグッズを楽天で探す', rakuten: 'ホットアイマスク おすすめ' },
  karakon:     { label: 'カラコンを楽天で探す', rakuten: 'カラコン おすすめ 日本製' },
};

type Props = { params: Promise<{ slug: string }> };

export async function generateStaticParams() {
  return allColumns.map((c) => ({ slug: c.slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const column = getAnyColumnBySlug(slug);
  if (!column) return {};
  return {
    title: column.title,
    description: column.description,
    alternates: { canonical: `/column/${slug}` },
    openGraph: { type: 'article', url: `https://www.lens-navi.jp/column/${slug}`, title: column.title, description: column.description, siteName: 'レンズナビ', locale: 'ja_JP' },
    twitter: { card: 'summary', title: column.title, description: column.description },
  };
}

// カテゴリバッジは全カテゴリ共通のブルー単色に統一（2026-09-26リブランディング Phase 3）。
const CATEGORY_BADGE_CLASS = 'bg-sky-100 text-sky-700';

export default async function ColumnPage({ params }: Props) {
  const { slug } = await params;
  const column = getAnyColumnBySlug(slug);
  if (!column) notFound();

  const content = columnContent[slug] ?? eyeColumnContent[slug] ?? karakonColumnContent[slug];
  if (!content) notFound();
  // For purchase-intent articles, send readers to a verified product comparison first,
  // rather than a generic marketplace search with potentially mismatched lens specs.
  const purchaseIntentGuide = PURCHASE_GUIDES.has(slug) ||
    ['contact-tsuuhan-shohosen-nashi-kanzen-guide', 'contact-dosu-shohosen-mikata-kanzen-2026'].includes(slug);
  const purchaseIs2Week = /2week|2ウィーク|2週間|ツーウィーク/i.test(column.title);

  const otherColumns = allColumns.filter((c) => c.slug !== slug).map((c) => ({ column: c, score: (c.category === column.category ? 10 : 0) + ('section' in c && 'section' in column && c.section === column.section ? 5 : 0) })).sort((a, b) => b.score - a.score || a.column.slug.localeCompare(b.column.slug)).slice(0, 4).map(({ column: related }) => related);
  const BASE = 'https://www.lens-navi.jp';

  const heroImage = await getHeroImage(getHeroQuery(column), stableIndex(slug, 30));

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Article',
        headline: column.title,
        description: column.description,
        datePublished: column.publishedAt,
        dateModified: column.updatedAt,
        publisher: { '@type': 'Organization', name: 'レンズナビ', url: BASE },
        mainEntityOfPage: { '@type': 'WebPage', '@id': `${BASE}/column/${column.slug}` },
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'ホーム', item: BASE },
          { '@type': 'ListItem', position: 2, name: 'コラム', item: `${BASE}/column` },
          { '@type': 'ListItem', position: 3, name: column.title, item: `${BASE}/column/${column.slug}` },
        ],
      },
    ],
  };

  return (
    <div className="max-w-3xl mx-auto px-4 py-8">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <nav className="text-sm text-gray-500 mb-6">
        <Link href="/" className="hover:text-slate-700">ホーム</Link>
        <span className="mx-2">/</span>
        <Link href="/column" className="hover:text-slate-700">コラム</Link>
        <span className="mx-2">/</span>
        <span className="text-gray-800 line-clamp-1">{column.title}</span>
      </nav>

      <article>
        {/* ヘッダー */}
        <div className="mb-6">
          <div className="flex items-center gap-2 mb-3">
            <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${CATEGORY_BADGE_CLASS}`}>
              {column.category}
            </span>
            <span className="text-xs text-gray-400">{column.readingTime}分で読める</span>
          </div>
          <h1 className="text-2xl md:text-3xl font-bold text-gray-900 leading-tight mb-4">
            {column.title}
          </h1>
          {heroImage && (
            <div className="relative w-full aspect-video rounded-2xl overflow-hidden mb-4 bg-gray-100">
              <Image
                src={heroImage}
                alt={column.title}
                fill
                priority
                sizes="(max-width: 768px) 100vw, 768px"
                className="object-cover"
              />
            </div>
          )}
          <div className="flex items-center gap-4 text-xs text-gray-400 pb-4 border-b border-gray-100">
            <span>公開: {column.publishedAt}</span>
            <span>更新: {column.updatedAt ?? column.publishedAt}</span>
          </div>
        </div>

        {/* TOC（クライアント側でH2にID付与＋スムーズスクロール） */}
        <ArticleTOC bodyId="article-body" />

        {/* 記事前CTA */}
        {(() => {
          const isEye = 'section' in column;
          const eyeSection = isEye ? (column as EyeColumnMeta).section : null;
          const cta = eyeSection ? SECTION_CTA[eyeSection] : null;
          if (cta) {
            return (
              <div className="bg-sky-50 border border-sky-200 rounded-xl p-4 mb-8">
                <p className="text-sm font-bold text-gray-800 mb-3">{cta.label}</p>
                <a href={RAKUTEN(cta.rakuten)} target="_blank" rel="noopener noreferrer nofollow sponsored"
                  className="block w-full text-center text-sm font-bold bg-navy-900 hover:bg-navy-800 text-white px-6 py-3 rounded-lg transition-colors">
                  楽天市場で見る →
                </a>
              </div>
            );
          }
          // Route readers to the matching wearing-period comparison, not a generic ranking.
          const is2Week = /2week|2ウィーク|2週間|ツーウィーク/i.test(column.title);
          const is1Day = /1day|1デイ|ワンデー|1日使い捨て/i.test(column.title);
          const isComparisonArticle = slug === '1day-vs-2week-dotchiga-otoku';
          const comparisonHref = is2Week && !isComparisonArticle ? '/category/2week' : '/category/1day';
          const comparisonLabel = is2Week && !isComparisonArticle ? '2ウィークの価格を比較する →' : 'ワンデーの価格を比較する →';
          return (
            <div className="bg-sky-50 border border-sky-200 rounded-xl p-4 mb-8 flex flex-wrap items-center gap-3">
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold text-gray-800">自分に合うコンタクトレンズを比較する</p>
                <p className="text-xs text-gray-500 mt-0.5">装用タイプ・価格の目安を比較し、販売ページで条件を確認</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Link href={comparisonHref} className="shrink-0 bg-sky-600 text-white text-sm font-bold px-4 py-2 rounded-lg hover:bg-sky-500 transition-colors whitespace-nowrap">
                  {comparisonLabel}
                </Link>
                {(isComparisonArticle || (!is2Week && !is1Day)) && (
                  <Link href="/category/2week" className="shrink-0 border border-sky-600 text-sky-700 text-sm font-bold px-4 py-2 rounded-lg hover:bg-sky-100 transition-colors whitespace-nowrap">
                    2ウィークの価格も比較する →
                  </Link>
                )}
              </div>
            </div>
          );
        })()}

        {(['contact-tsuuhan-shohosen-nashi-kanzen-guide', 'contact-dosu-shohosen-mikata-kanzen-2026'].includes(slug) || PURCHASE_GUIDES.has(slug)) && (
          <aside aria-label="いつものコンタクトの購入先" className="mb-8 rounded-xl border border-sky-200 bg-sky-50 p-4">
            <p className="font-bold text-slate-800">いつも使うレンズの購入先を確認</p>
            <p className="mt-1 text-sm text-slate-600">眼科で確認した製品名・度数・BC・DIAと同じ条件でお探しください。ワンデーは1箱の価格と購入先を確認できます。</p>
            <div className="mt-3 flex flex-wrap gap-3">
              <Link href="/category/1day" data-growth-event="comparison_navigation" data-growth-source="column_purchase_guide" className="rounded-lg bg-sky-700 px-4 py-2 text-sm font-bold text-white hover:bg-sky-800">ワンデーの1箱価格・購入先を比較 →</Link>
              <Link href="/category/2week" data-growth-event="comparison_navigation" data-growth-source="column_purchase_guide" className="rounded-lg border border-sky-700 px-4 py-2 text-sm font-bold text-sky-800 hover:bg-sky-100">2ウィークを比較 →</Link>
            </div>
          </aside>
        )}

        {/* 限定テスト: 既存の比較・購入CTAを残したまま補足ガイドへ送客。
            内部の比較クリックとJARVISへの遷移は別イベントとして測る。 */}
        {['contact-tsuuhan-shohosen-nashi-kanzen-guide', 'contact-net-kounyu-guide'].includes(slug) && (
          <aside aria-label="24レンズの送料・購入条件ガイド" className="mb-8 rounded-xl border border-slate-200 bg-white p-4">
            <p className="font-bold text-slate-800">24レンズで注文する前の確認事項</p>
            <p className="mt-1 text-sm text-slate-600">
              送料・送料無料条件・処方箋の取扱いを公式情報で確認できます。
              いつも使うレンズの製品名や規格は、眼科の処方内容と照合してください。
            </p>
            <a
              href={`https://jarvis-affiliate.vercel.app/lp/24lens-order-check/?utm_source=lens_navi&utm_medium=referral&utm_campaign=24lens_pilot&utm_content=${slug}`}
              target="_blank"
              rel="noopener noreferrer"
              data-growth-event="comparison_navigation"
              data-growth-source="24lens_contextual_guide"
              className="mt-3 inline-flex rounded-lg border border-sky-600 px-4 py-2 text-sm font-bold text-sky-700 hover:bg-sky-50"
            >
              24レンズの送料・購入条件を確認 →
            </a>
            <p className="mt-2 text-xs text-slate-500">
              別サイトの購入前ガイドが開きます。上のレンズ比較・購入先リンクもそのままご利用いただけます。
            </p>
          </aside>
        )}

        {/* 本文 */}
        <div id="article-body" className="text-gray-800 leading-relaxed">
          {content}
        </div>

        {['contact-net-kounyu-guide', 'acuvue-medallist-days-hikaku-2026', 'contact-dosu-shohosen-mikata-kanzen-2026', 'dosu-mikata'].includes(slug) && (
          <aside className="mt-8 rounded-xl border border-sky-200 bg-sky-50 p-4">
            <h2 className="font-bold text-slate-800 mb-2">処方されたBCに合う製品を確認する</h2>
            <p className="text-sm text-slate-600 mb-2">BCだけで装用可否を判断せず、眼科で確認した製品名・度数・DIA・装用期間と照合してください。</p>
            <Link href="/bc/8.4" className="text-sm font-medium text-sky-700 hover:underline">BC8.4対応コンタクト一覧を見る →</Link>
          </aside>
        )}
        {/* 読者による任意の共有。自動投稿はしない。 */}
        <aside aria-label="記事を共有" className="mt-10 rounded-xl border border-sky-100 bg-sky-50 p-5">
          <p className="text-sm font-bold text-gray-800 mb-3">役立ったら、この記事をシェア</p>
          <div className="flex flex-wrap gap-3">
            <a href={`https://twitter.com/intent/tweet?text=${encodeURIComponent(column.title)}&url=${encodeURIComponent(shareUrl(slug, 'share_x'))}`} data-growth-event="share_intent" data-growth-source="share_x" target="_blank" rel="noopener noreferrer" className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-bold text-white hover:bg-slate-700">Xで共有</a>
            <a href={`https://social-plugins.line.me/lineit/share?url=${encodeURIComponent(shareUrl(slug, 'share_line'))}`} data-growth-event="share_intent" data-growth-source="share_line" target="_blank" rel="noopener noreferrer" className="rounded-lg bg-green-600 px-4 py-2 text-sm font-bold text-white hover:bg-green-700">LINEで共有</a>
            {PINTEREST_PILOT.has(slug) && (
              <a href={`https://www.pinterest.com/pin/create/button/?url=${encodeURIComponent(shareUrl(slug, 'pinterest'))}&media=${encodeURIComponent(heroImage ?? `${BASE}/images/hero/hero-woman.webp`)}&description=${encodeURIComponent(column.title)}`}
                data-growth-event="share_intent" data-growth-source="pinterest"
                target="_blank" rel="noopener noreferrer"
                className="rounded-lg bg-red-700 px-4 py-2 text-sm font-bold text-white hover:bg-red-800">Pinterestに保存</a>
            )}
          </div>
        </aside>
        {/* FAQ（メタデータから） */}
        {('faqs' in column) && column.faqs && column.faqs.length > 0 && (
          <div className="mt-10">
            <h2 className="text-xl font-bold text-gray-900 mb-4">よくある質問</h2>
            <div className="space-y-3">
              {(column as EyeColumnMeta).faqs!.map(({ q, a }) => (
                <details key={q} className="border border-gray-200 rounded-xl overflow-hidden bg-white">
                  <summary className="flex items-center justify-between px-4 py-3 cursor-pointer hover:bg-slate-50 font-medium text-gray-800 text-sm list-none">
                    {q}<span className="text-gray-400 ml-2 text-xs shrink-0">▾</span>
                  </summary>
                  <div className="px-4 pb-4 pt-2 text-sm text-gray-700 border-t border-gray-100 leading-relaxed">{a}</div>
                </details>
              ))}
            </div>
          </div>
        )}

        {/* 記事後CTA */}
        {(() => {
          const isEye = 'section' in column;
          const eyeSection = isEye ? (column as EyeColumnMeta).section : null;
          const cta = eyeSection ? SECTION_CTA[eyeSection] : null;
          if (cta) {
            return (
              <div className="mt-10 p-5 bg-sky-50 border border-sky-200 rounded-xl">
                <p className="text-sm font-bold text-gray-800 mb-3">この記事に関連する商品を楽天で探す</p>
                <a href={RAKUTEN(cta.rakuten)} target="_blank" rel="noopener noreferrer nofollow sponsored"
                  className="block w-full text-center text-sm font-bold bg-navy-900 hover:bg-navy-800 text-white px-6 py-3 rounded-lg transition-colors">
                  楽天市場で見る →
                </a>
                <div className="mt-3 pt-3 border-t border-sky-100 flex items-center justify-between gap-3">
                  <p className="text-xs text-gray-500">コンタクトレンズの商品情報を比較</p>
                  <Link href="/ranking" className="shrink-0 text-xs font-bold text-sky-600 hover:underline whitespace-nowrap">
                    コンタクト比較を見る →
                  </Link>
                </div>
              </div>
            );
          }
          return (
            <div className="mt-10 p-5 bg-sky-50 border border-sky-200 rounded-xl">
              <p className="text-sm font-bold text-gray-800 mb-1">購入前にレンズの条件を確認</p>
              <p className="text-xs text-gray-500 mb-3">眼科で確認した製品名・度数・BC・DIAと送料込みの価格を確認</p>
              <div className="flex flex-wrap gap-2">
                {purchaseIntentGuide ? (
                  <Link href={purchaseIs2Week ? '/category/2week' : '/category/1day'} data-growth-event="comparison_navigation" data-growth-source="column_footer_purchase_intent"
                    className="bg-sky-700 hover:bg-sky-800 text-white text-sm font-bold px-4 py-2.5 rounded-lg transition-colors">
                    {purchaseIs2Week ? 'いつもの2ウィークの購入先を比較 →' : 'いつものワンデーの1箱価格・購入先を比較 →'}
                  </Link>
                ) : (
                  <a href={RAKUTEN(contactLensSearchTerm(column.title))} target="_blank" rel="noopener noreferrer nofollow sponsored"
                    className="bg-navy-900 hover:bg-navy-800 text-white text-sm font-bold px-4 py-2.5 rounded-lg transition-colors">
                    楽天で商品を探す →
                  </a>
                )}
                <Link href="/category/1day" className="bg-white border border-slate-200 text-slate-700 text-sm px-4 py-2.5 rounded-lg hover:border-slate-300 transition-colors">
                  ワンデー比較
                </Link>
                <Link href="/category/2week" className="bg-white border border-slate-200 text-slate-700 text-sm px-4 py-2.5 rounded-lg hover:border-slate-300 transition-colors">
                  2ウィーク比較
                </Link>
              </div>
            </div>
          );
        })()}

        <div className="mt-6 pt-6 border-t border-gray-100">
          <p className="text-xs text-gray-400 bg-gray-50 rounded-lg p-3">
            ※ 当サイトはアフィリエイト広告を掲載しています。商品リンクから購入された場合、当サイトに手数料が発生することがあります。価格情報は参考値であり、実際の価格は各ショップでご確認ください。
          </p>
        </div>
      </article>

      {/* 関連コラム */}
      {otherColumns.length > 0 && (
        <aside className="mt-12">
          <h2 className="text-lg font-bold text-gray-800 mb-4">関連コラム</h2>
          <div className="grid sm:grid-cols-2 gap-3">
            {otherColumns.map((c) => (
              <Link key={c.slug} href={`/column/${c.slug}`} className="block bg-white border border-gray-200 rounded-xl p-4 hover:shadow-md hover:border-slate-300 transition-all">
                <div className="flex items-center gap-2 mb-1.5">
                  <span className={`text-xs px-2 py-0.5 rounded-full ${CATEGORY_BADGE_CLASS}`}>
                    {c.category}
                  </span>
                  <span className="text-xs text-gray-400">{c.readingTime}分</span>
                </div>
                <p className="font-medium text-gray-800 text-sm leading-snug hover:text-slate-700">{c.title}</p>
              </Link>
            ))}
          </div>
        </aside>
      )}
    </div>
  );
}
