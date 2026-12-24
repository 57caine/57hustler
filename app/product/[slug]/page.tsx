import { Metadata } from 'next';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { TriangleAlert, BookOpen } from 'lucide-react';
import { getAllProducts, getProductWithPrices, getProductsByCategory } from '@/lib/products';
import PriceTable from '@/components/PriceTable';
import ProductAnnualCost from '@/components/ProductAnnualCost';
import rakutenOfficialLinks from '@/data/rakuten-official-links.json';

type Props = { params: Promise<{ slug: string }> };

const relatedColumnByCategory: Record<string, { slug: string; title: string }> = {
  '1day': { slug: 'shoshinsha-contact-guide', title: 'コンタクトレンズ初心者が失敗しない購入ガイド【眼科・種類・通販の選び方】' },
  '2week': { slug: '2week-contact-osusume', title: '2ウィークコンタクトおすすめ5選【2025年版・コスパ最強を徹底比較】' },
  monthly: { slug: 'monthly-contact-hikaku', title: 'マンスリーコンタクトレンズ比較【2025年版・1枚あたりの最安値ランキング】' },
  color: { slug: 'karakon-shoshinsha-guide', title: 'カラコン初心者完全ガイド2026【度数・着色直径・DIA・ケア方法をわかりやすく解説】' },
};

export async function generateStaticParams() {
  return getAllProducts().map((p) => ({ slug: p.slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const product = getProductWithPrices(slug);
  if (!product) return {};
  return {
    title: `${product.name}の価格比較・1箱の購入先`,
    alternates: { canonical: `/product/${slug}` },
    openGraph: { url: `https://www.lens-navi.jp/product/${slug}`, title: `${product.name}の価格比較・購入先` },
    description: `${product.name}の最安値は¥${product.lowestPrice?.toLocaleString() ?? '調査中'}。${product.description}`,
  };
}

export default async function ProductPage({ params }: Props) {
  const { slug } = await params;
  const product = getProductWithPrices(slug);
  if (!product) notFound();

  const categoryLabel: Record<string, string> = {
    '1day': 'ワンデー',
    '2week': 'ツーウィーク',
    'monthly': 'マンスリー',
    'color': 'カラコン',
  };
  const label = categoryLabel[product.category] ?? product.category;
  const officialRakutenLinks = rakutenOfficialLinks.links as Record<string, { url: string }>;
  const officialRakutenUrl = officialRakutenLinks[product.slug]?.url;
  const BASE = 'https://www.lens-navi.jp';

  // Related products (same category, excluding current, top 3 by popularity)
  const relatedProducts = getProductsByCategory(product.category)
    .filter((p) => p.slug !== product.slug)
    .sort((a, b) => b.popularity - a.popularity)
    .slice(0, 3);
  const relatedColumn = relatedColumnByCategory[product.category];

  const productFaqs = [
    {
      q: `${product.name}の最安値はいくらですか？`,
      a: product.lowestPrice != null
        ? `当サイト調べでは${product.prices.length}店舗の掲載セット価格の最安値（送料・割引条件別）は¥${product.lowestPrice.toLocaleString()}（税込）です。価格は日々変動するため、最新の価格はページ上の比較表でご確認ください。`
        : `${product.name}の最安値は現在調査中です。複数のオンラインショップで販売されており、ページ上の価格比較表をご確認ください。`,
    },
    {
      q: `${product.name}は処方箋なしで購入できますか？`,
      a: 'コンタクトレンズは医療機器のため、初めてご使用の方は眼科を受診して処方箋を取得してください。同じ商品を継続使用している方については、処方箋不要で購入できるショップが多くあります。詳しくは価格表の「処方箋」欄をご確認ください。',
    },
    {
      q: `${product.name}のBC・含水率などのスペックは？`,
      a: `${product.name}のBC（ベースカーブ）は${(product.bcOptions ?? [product.bc]).join(' / ')}、DIA（直径）は${product.dia}、含水率は${product.waterContent}です。素材・酸素透過率など詳細スペックはメーカー公式サイトでご確認ください。`,
    },
  ];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'ホーム', item: BASE },
          { '@type': 'ListItem', position: 2, name: label, item: `${BASE}/category/${product.category}` },
          { '@type': 'ListItem', position: 3, name: product.name, item: `${BASE}/product/${product.slug}` },
        ],
      },
      {
        '@type': 'FAQPage',
        mainEntity: productFaqs.map(({ q, a }) => ({
          '@type': 'Question',
          name: q,
          acceptedAnswer: { '@type': 'Answer', text: a },
        })),
      },
    ],
  };

  return (
    <div className="max-w-4xl mx-auto px-4 py-8">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      {/* Breadcrumb */}
      <nav className="text-sm text-gray-500 mb-6">
        <Link href="/" className="hover:text-slate-700">ホーム</Link>
        <span className="mx-2">/</span>
        <Link href={`/category/${product.category}`} className="hover:text-slate-700">{label}</Link>
        <span className="mx-2">/</span>
        <span className="text-gray-800">{product.name}</span>
      </nav>

      {/* Product Header */}
      <div className="bg-white rounded-xl border border-gray-200 p-6 mb-6">
        <div className="flex items-start gap-4 flex-wrap">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-2">
              <span className="bg-slate-100 text-slate-700 text-xs px-2 py-0.5 rounded">{label}</span>
              <span className="text-gray-500 text-sm">{product.brandName} / {product.manufacturer}</span>
            </div>
            <h1 className="text-2xl font-bold text-gray-900 mb-3">{product.name}</h1>
            <p className="text-gray-600 mb-4">{product.description}</p>

            <div className="flex flex-wrap gap-2 mb-4">
              {product.features.map((f) => (
                <span key={f} className="bg-gray-100 text-gray-700 text-xs px-3 py-1 rounded-full">{f}</span>
              ))}
            </div>

            <div className="grid grid-cols-3 gap-4 text-sm max-w-xs">
              <div className="text-center bg-gray-50 rounded-lg p-3">
                <p className="text-gray-500 text-xs">BC</p>
                <p className="font-bold text-gray-800">{(product.bcOptions ?? [product.bc]).join(' / ')}</p>
              </div>
              <div className="text-center bg-gray-50 rounded-lg p-3">
                <p className="text-gray-500 text-xs">DIA</p>
                <p className="font-bold text-gray-800">{product.dia}</p>
              </div>
              <div className="text-center bg-gray-50 rounded-lg p-3">
                <p className="text-gray-500 text-xs">含水率</p>
                <p className="font-bold text-gray-800">{product.waterContent}</p>
              </div>
            </div>
          </div>

          {product.lowestPrice != null && (
            <div className="text-right flex-shrink-0">
              <p className="text-xs text-gray-500 mb-1">最安値</p>
              <p className="text-3xl font-bold text-slate-800">¥{product.lowestPrice.toLocaleString()}</p>
              <p className="text-xs text-gray-400">（税込・送料条件別）</p>
            </div>
          )}
        </div>
      </div>

      {/* Guide for first-time online buyers */}
      <div className="bg-slate-50 rounded-xl border border-slate-200 p-6 mb-6">
        <h2 className="text-base font-bold text-slate-800 mb-4">初めてネット購入の方へ</h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-4">
          <div className="flex items-start gap-3">
            <div className="bg-sky-600 text-white rounded w-7 h-7 flex items-center justify-center text-sm font-bold flex-shrink-0">1</div>
            <div>
              <p className="font-semibold text-gray-800 text-sm">処方箋を手元に用意</p>
              <p className="text-xs text-gray-600 mt-0.5">BC・度数（PWR）・DIAを確認</p>
            </div>
          </div>
          <div className="flex items-start gap-3">
            <div className="bg-sky-600 text-white rounded w-7 h-7 flex items-center justify-center text-sm font-bold flex-shrink-0">2</div>
            <div>
              <p className="font-semibold text-gray-800 text-sm">ショップで購入</p>
              <p className="text-xs text-gray-600 mt-0.5">下の表で掲載セット価格を比較（送料別途確認）</p>
            </div>
          </div>
          <div className="flex items-start gap-3">
            <div className="bg-sky-600 text-white rounded w-7 h-7 flex items-center justify-center text-sm font-bold flex-shrink-0">3</div>
            <div>
              <p className="font-semibold text-gray-800 text-sm">商品到着</p>
              <p className="text-xs text-gray-600 mt-0.5">最短翌日〜2日で自宅に届く</p>
            </div>
          </div>
        </div>
        <div className="bg-white rounded-lg p-3 text-xs text-gray-700 space-y-1">
          <p className="text-amber-700 font-medium flex items-center gap-1.5">
            <TriangleAlert className="w-4 h-4 flex-shrink-0" />
            処方箋について
          </p>
          <p>処方箋がない場合は眼科で発行してもらう必要があります。ただし、<strong>既に同じ商品を使用中の方は処方箋不要で購入できるショップが多く</strong>、下表で「処方箋不要」と表示されているショップがその対象です。</p>
        </div>
      </div>

      {/* Price Table */}
      <div id="price-comparison" className="scroll-mt-6 bg-white rounded-xl border border-gray-200 overflow-hidden mb-8">
        <div className="px-6 py-4 border-b border-gray-100">
          <h2 className="text-lg font-bold text-gray-800">ショップ別価格比較（送料・割引条件別）</h2>
        </div>
        <PriceTable prices={product.prices} productName={product.name} />
        {['1day', '2week'].includes(product.category) && <div className="px-6 pb-5"><a href="#annual-cost" className="block text-center bg-sky-100 hover:bg-sky-200 text-sky-900 font-semibold rounded-lg py-3">年間コストを見てみる！ →</a></div>}
      </div>
      <ProductAnnualCost prices={product.prices} category={product.category} productName={product.name} />

      {officialRakutenUrl && (
        <div className="bg-white rounded-xl border border-gray-200 p-5 mb-8">
          <h2 className="font-bold text-gray-900 mb-2">楽天市場でも探す</h2>
          <p className="text-sm text-gray-600 mb-3">楽天市場の商品検索結果を開きます。表示価格・在庫は楽天市場でご確認ください。</p>
          <a href={officialRakutenUrl} target="_blank" rel="noopener noreferrer nofollow sponsored" className="inline-block bg-slate-800 hover:bg-slate-700 text-white text-sm font-bold px-5 py-3 rounded-lg">楽天市場で商品を探す →</a>
        </div>
      )}

      {/* Related Column */}
      {relatedColumn && (
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 mb-8">
          <Link href={`/column/${relatedColumn.slug}`} className="text-sm text-sky-700 font-medium hover:underline inline-flex items-center gap-1.5">
            <BookOpen className="w-4 h-4 flex-shrink-0" />
            {relatedColumn.title} →
          </Link>
        </div>
      )}

      {/* Related Products */}
      {relatedProducts.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-6 mb-8">
          <h2 className="text-lg font-bold text-gray-800 mb-4">同カテゴリの人気商品</h2>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {relatedProducts.map((related) => (
              <Link
                key={related.slug}
                href={`/product/${related.slug}`}
                className="block border border-gray-200 rounded-xl p-4 hover:shadow-sm hover:border-gray-300 transition-all"
              >
                <div className="flex items-center gap-2 mb-2">
                  <span className="bg-slate-100 text-slate-700 text-xs px-2 py-0.5 rounded">{label}</span>
                  <span className="text-xs text-gray-500">{related.brandName}</span>
                </div>
                <h3 className="font-bold text-gray-800 text-sm mb-1 line-clamp-2">{related.name}</h3>
                <p className="text-xs text-slate-600 font-medium mt-2">最安値を見る →</p>
              </Link>
            ))}
          </div>
        </div>
      )}

      {/* Affiliate disclosure */}
      <p className="text-xs text-gray-400 bg-gray-50 rounded-lg p-3">
        ※ 当サイトはアフィリエイト広告を掲載しています。「購入する」ボタンから商品を購入された場合、当サイトに手数料が発生することがあります。価格は税込表示ですが、変動する可能性があります。ご購入前に各ショップの最新価格をご確認ください。
      </p>
    </div>
  );
}
