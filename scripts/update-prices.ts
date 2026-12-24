/**
 * 価格データ自動更新スクリプト（実スクレイパー版）
 *
 * product-url-map.json に登録された商品個別URLを直接スクレイピングして
 * 実際の価格を取得する。取得失敗時は既存価格を保持する。
 * Amazon / 楽天 は独自の仕組みのためスキップし、既存価格を維持。
 */

import { chromium, type BrowserContext, type Page } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';

interface PriceRecord {
  productId: string;
  storeId: string;
  price: number;
  pricePerBox: number;
  boxes: number;
  lensCount: number;
  url: string;
  inStock: boolean;
  lastUpdated: string;
  reviewedPriceSource?: string;
}

interface PricesData {
  updatedAt: string;
  prices: PriceRecord[];
}

// スキップするストア（スクレイピング非対応）
const SKIP_STORES = new Set(['rakuten']);

// 税込価格を文字列から抽出する（税込明示パターンを優先）
function extractPrice(text: string): number | null {
  if (!text) return null;

  // 優先パターン: 税込と明示されているもの
  const taxPatterns = [
    /(\d{1,2},\d{3})\s*円\s*[\(（]\s*税込[^\)）]*[\)）]/g,
    /(\d{3,5})\s*円\s*[\(（]\s*税込[^\)）]*[\)）]/g,
    /税込[^\d]*(\d{1,2},\d{3})/g,
    /税込[^\d]*(\d{3,5})/g,
    /[¥￥]\s*(\d{1,2},\d{3})\s*[\(（]\s*税込/g,
    /[¥￥]\s*(\d{3,5})\s*[\(（]\s*税込/g,
  ];
  for (const re of taxPatterns) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) {
      const val = parseInt((m[1] ?? '').replace(/,/g, ''), 10);
      if (val >= 500 && val <= 30000) return val;
    }
  }

  // フォールバック: ¥記号付きの価格（最初の一致）
  const yenPatterns = [
    /[¥￥]\s*(\d{1,2},\d{3})/,
    /[¥￥]\s*(\d{3,5})/,
    /(\d{1,2},\d{3})\s*円/,
  ];
  for (const re of yenPatterns) {
    const m = re.exec(text);
    if (m) {
      const val = parseInt((m[1] ?? '').replace(/,/g, ''), 10);
      if (val >= 500 && val <= 30000) return val;
    }
  }

  return null;
}

function getSelectorsForUrl(url: string): string[] {
  // PIDシステム (lensup/lenson/24lens/lensfine)
  if (
    url.includes('lensup.jp') || url.includes('lenson.jp') ||
    url.includes('24lens.jp') || url.includes('lensfine.jp')
  ) {
    return [
      '.item-price__tax', '.item-price', '.price__tax', '.tax-price',
      '[class*="tax-price"]', '[class*="item-price"]', '.price',
    ];
  }
  // GCシステム (lenszero/lensmode)
  if (url.includes('lenszero.com') || url.includes('lensmode.com')) {
    return ['.item_price', '.goods-price', '[class*="price"]', '.price'];
  }
  // 商品コードシステム (atlens/lensquick/atnetstyle)
  if (
    url.includes('atlens.jp') || url.includes('lensquick.jp') ||
    url.includes('atnetstyle.com')
  ) {
    return [
      '.item-price-block', '[class*="tax-price"]', '[class*="item-price"]',
      '[class*="tax"]', '[class*="price"]',
    ];
  }
  // lensmarche / lensbomber / tiara (shop_menu or lens-1day slug)
  if (
    url.includes('lensmarche.jp') || url.includes('lensbomber.biz') ||
    url.includes('tealla.jp')
  ) {
    return [
      '.price-box', '[class*="tax-price"]', '[class*="item-price"]',
      '[class*="price"]', '.price',
    ];
  }
  // lenschampion
  if (url.includes('lenschampion.jp')) {
    return ['[class*="price"]', '.price', '#price'];
  }
  // clearcontact (kurikon)
  if (url.includes('kurikon.co.jp')) {
    return [
      '.price_actual', '[class*="price_actual"]', '[class*="tax"]',
      '[class*="price"]', '.price',
    ];
  }
  // shopdetailシステム (famille/famiru, lensya/c-lensya)
  if (url.includes('famiru.com') || url.includes('c-lensya.com')) {
    return ['.price', '[class*="price"]', '#price'];
  }
  // aredz
  if (url.includes('aredz.com')) {
    return ['[class*="price"]', '.price', '#price'];
  }
  // eyelifecontact / e-scl (ilife / shonan)
  if (url.includes('eyelifecontact.com') || url.includes('e-scl.jp')) {
    return ['[class*="price"]', '[class*="tax"]', '.price'];
  }
  return ['[class*="tax-price"]', '[class*="item-price"]', '[class*="price"]', '.price', '#price'];
}

// For independently reviewed offers, never use the general page-wide price fallback.
const REVIEWED_NAMES: Record<string, string> = {
  'neo-sight-1day': 'ネオサイトワンデーアクアモイスト',
  'seed-1day-pure': 'ワンデーピュアうるおいプラス',
  'acuvue-oasys-2week': 'アキュビューオアシス',
  'biofinity-multifocal': 'バイオフィニティマルチフォーカル',
};
function normalizedName(s: unknown): string {
  return typeof s === 'string' ? s.normalize('NFKC').replace(/[\s®™]/g, '') : '';
}
function sameSellerPage(a: string, b: string): boolean {
  try {
    const x = new URL(a), y = new URL(b);
    return x.protocol === 'https:' && y.protocol === 'https:' && x.origin === y.origin &&
      decodeURIComponent(x.pathname).replace(/\/$/, '') === decodeURIComponent(y.pathname).replace(/\/$/, '');
  } catch { return false; }
}
function extractReviewedPrice(jsonTexts: string[], product: PriceRecord, currentUrl: string): number | null {
  if (!product.reviewedPriceSource || !sameSellerPage(product.reviewedPriceSource, currentUrl)) return null;
  const expected = REVIEWED_NAMES[product.productId];
  if (!expected) return null;
  const values: number[] = [];
  for (const raw of jsonTexts) {
    try {
      const data: unknown = JSON.parse(raw);
      const visit = (node: unknown): void => {
        if (Array.isArray(node)) { node.forEach(visit); return; }
        if (!node || typeof node !== 'object') return;
        const x = node as Record<string, unknown>;
        if (Array.isArray(x['@graph'])) x['@graph'].forEach(visit);
        const type = x['@type'];
        if (!(type === 'Product' || (Array.isArray(type) && type.includes('Product')))) return;
        const name = normalizedName(x.name);
        if (!name.includes(expected) || /乱視|定期便|ビューサポート/.test(name) ||
          (product.productId === 'acuvue-oasys-2week' && /ワンデー|1day/i.test(name))) return;
        const pack = name.match(/(\d+)箱/);
        if (product.boxes > 1 ? !pack || Number(pack[1]) !== product.boxes : pack && Number(pack[1]) !== 1) return;
        const count = name.match(/(\d+)枚/);
        if (count && Number(count[1]) !== product.lensCount) return;
        if (product.boxes > 1 && (!count || Number(count[1]) !== product.lensCount)) return;
        const offers = Array.isArray(x.offers) ? x.offers : [x.offers];
        if (offers.length !== 1 || !offers[0] || typeof offers[0] !== 'object') return;
        const offer = offers[0] as Record<string, unknown>;
        if (offer['@type'] !== 'Offer' || offer.priceCurrency !== 'JPY' ||
          !/\/InStock$/.test(String(offer.availability))) return;
        if (typeof offer.url === 'string' && !sameSellerPage(product.reviewedPriceSource!, offer.url)) return;
        const price = Number(offer.price);
        if (Number.isInteger(price) && price >= 500 && price <= 30000) values.push(price);
      };
      visit(data);
    } catch { /* malformed JSON-LD is not price evidence */ }
  }
  const distinct = [...new Set(values)];
  return distinct.length === 1 ? distinct[0] : null;
}

async function scrapePriceFromPage(page: Page, url: string, reviewed?: PriceRecord): Promise<number | null> {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(600);
    if (reviewed) {
      const jsonTexts = await page.locator('script[type="application/ld+json"]').allTextContents();
      return extractReviewedPrice(jsonTexts, reviewed, page.url());
    }

    for (const sel of getSelectorsForUrl(url)) {
      try {
        const count = await page.locator(sel).count();
        if (count > 0) {
          const text = await page.locator(sel).first().textContent();
          const price = extractPrice(text ?? '');
          if (price) return price;
        }
      } catch {}
    }

    // フォールバック: 税込を含む短い要素から優先的に抽出
    const snippets: string = await page.evaluate(() => {
      // 税込明示の要素を最優先
      const taxEls = Array.from(document.querySelectorAll('*'))
        .filter(el => {
          const t = el.textContent ?? '';
          return t.includes('税込') && t.length < 200 && el.children.length < 3;
        })
        .map(el => el.textContent ?? '');
      if (taxEls.length > 0) return taxEls.join('\n');

      // ¥記号のある短い要素
      return Array.from(document.querySelectorAll('*'))
        .filter(el => {
          const t = el.textContent ?? '';
          return (t.includes('¥') || t.includes('￥')) && t.length < 100 && el.children.length < 3;
        })
        .map(el => el.textContent ?? '')
        .join('\n');
    });
    return extractPrice(snippets);
  } catch (e) {
    console.warn(`  ⚠ ${url.slice(0, 60)}: ${(e as Error).message?.slice(0, 80)}`);
    return null;
  }
}

async function scrapeAllPrices(
  urlMap: Record<string, Record<string, string>>,
  currentPrices: PriceRecord[],
): Promise<Map<string, number>> {
  const reviewedRows = new Map(currentPrices.filter(p => p.reviewedPriceSource).map(p => [`${p.storeId}::${p.productId}`, p]));
  const older = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
    (fs.existsSync(older) ? older : undefined);

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--ignore-certificate-errors'],
    ...(executablePath ? { executablePath } : {}),
  });
  const context: BrowserContext = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    locale: 'ja-JP',
  });

  const priceResults = new Map<string, number>();
  const CONCURRENCY = 4;
  let totalOk = 0;
  let totalFail = 0;

  for (const [storeId, products] of Object.entries(urlMap)) {
    if (SKIP_STORES.has(storeId)) continue;

    const entries = Object.entries(products).filter(([id, url]) => !REVIEWED_NAMES[id] || (reviewedRows.has(`${storeId}::${id}`) && sameSellerPage(reviewedRows.get(`${storeId}::${id}`)!.reviewedPriceSource!, url)));
    if (entries.length === 0) continue;

    console.log(`\n[${storeId}] ${entries.length}商品...`);

    for (let i = 0; i < entries.length; i += CONCURRENCY) {
      const batch = entries.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        batch.map(async ([productId, url]) => {
          const page = await context.newPage();
          try {
            return { productId, price: await scrapePriceFromPage(page, url, reviewedRows.get(`${storeId}::${productId}`)) };
          } finally {
            await page.close();
          }
        }),
      );
      for (const { productId, price } of results) {
        if (price !== null) {
          priceResults.set(`${storeId}::${productId}`, price);
          console.log(`  ✓ ${productId}: ¥${price.toLocaleString()}`);
          totalOk++;
        } else {
          console.log(`  ✗ ${productId}: 取得失敗`);
          totalFail++;
        }
      }
    }
  }

  await browser.close();
  console.log(`\n取得: 成功 ${totalOk}件 / 失敗 ${totalFail}件`);
  return priceResults;
}

async function main(): Promise<void> {
  const dataDir = path.join(process.cwd(), 'data');
  const pricesPath = path.join(dataDir, 'prices.json');
  const urlMapPath = path.join(dataDir, 'product-url-map.json');

  const currentData: PricesData = JSON.parse(fs.readFileSync(pricesPath, 'utf-8'));
  const urlMap: Record<string, Record<string, string>> = JSON.parse(
    fs.readFileSync(urlMapPath, 'utf-8'),
  );

  console.log(`=== 価格スクレイピング開始: ${new Date().toISOString()} ===`);
  const scraped = await scrapeAllPrices(urlMap, currentData.prices);

  const now = new Date().toISOString();
  let updated = 0;
  let kept = 0;

  const updatedPrices: PriceRecord[] = currentData.prices.map((record) => {
    if (SKIP_STORES.has(record.storeId)) {
      return { ...record, lastUpdated: now };
    }

    const newPrice = scraped.get(`${record.storeId}::${record.productId}`);
    if (!newPrice) {
      kept++;
      return record.reviewedPriceSource ? record : { ...record, lastUpdated: now };
    }

    // 極端な異常値のみ除外（extractPrice で 500〜30000 は保証済み）
    // 10倍超かつ新価格が5000円超の場合のみ疑わしいと判断して保持
    const changeRatio = newPrice / record.price;
    if (record.price > 0 && changeRatio > 10 && newPrice > 5000) {
      console.warn(
        `  ⚠ 疑わしい値: ${record.storeId}/${record.productId} ¥${record.price}→¥${newPrice} (${changeRatio.toFixed(1)}x) → 保持`,
      );
      kept++;
      return record.reviewedPriceSource ? record : { ...record, lastUpdated: now };
    }

    updated++;
    const pricePerBox = record.boxes > 1 ? Math.round(newPrice / record.boxes) : newPrice;
    console.log(`  更新: ${record.storeId}/${record.productId} ¥${record.price}→¥${newPrice}`);
    return { ...record, price: newPrice, pricePerBox, inStock: true, lastUpdated: now };
  });

  fs.writeFileSync(
    pricesPath,
    JSON.stringify({ updatedAt: now, prices: updatedPrices }, null, 2),
    'utf-8',
  );
  console.log(`\n=== 更新完了: 更新 ${updated}件 / 保持 ${kept}件 ===`);
}

main().catch((e) => { console.error(e); process.exit(1); });
