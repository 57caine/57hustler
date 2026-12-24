import productsData from '@/data/products.json';
import pricesData from '@/data/prices.json';
import productUrlMap from '@/data/product-url-map.json';

export type Product = {
  id: string;
  name: string;
  brand: string;
  brandName: string;
  manufacturer: string;
  category: string;
  subcategory: string;
  description: string;
  features: string[];
  bc: string;
  bcOptions?: string[];
  dia: string;
  waterContent: string;
  image: string;
  slug: string;
  popularity: number;
  isNew?: boolean;
};

export type Brand = {
  slug: string;
  name: string;
  nameEn: string;
  manufacturer: string;
  country: string;
};

export type Category = {
  slug: string;
  name: string;
  nameEn: string;
  description: string;
};

export type Store = {
  id: string;
  name: string;
  url: string;
  affiliateParam: string;
  shipping: number;
  freeShippingMin: number;
  prescriptionFree: boolean;
};

export type Price = {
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
  directOnly?: boolean;
  officialAffiliateImpressionUrl?: string;
};

export type ProductWithPrices = Product & {
  prices: (Price & { store: Store })[];
  lowestPrice: number | null;
  highestPrice: number | null;
};

export function getAllProducts(): Product[] {
  return productsData.products as Product[];
}

export function getProductBySlug(slug: string): Product | undefined {
  return productsData.products.find((p) => p.slug === slug) as Product | undefined;
}

export function getProductsByCategory(category: string): Product[] {
  return productsData.products.filter((p) => p.category === category) as Product[];
}

export function getProductsByBrand(brand: string): Product[] {
  return productsData.products.filter((p) => p.brand === brand) as Product[];
}

export function getAllBrands(): Brand[] {
  return productsData.brands as Brand[];
}

export function getBrandBySlug(slug: string): Brand | undefined {
  return productsData.brands.find((b) => b.slug === slug) as Brand | undefined;
}

export function getAllCategories(): Category[] {
  return productsData.categories as Category[];
}

export function getCategoryBySlug(slug: string): Category | undefined {
  return productsData.categories.find((c) => c.slug === slug) as Category | undefined;
}

export function getAllStores(): Store[] {
  return productsData.stores as Store[];
}

export function getStoreById(id: string): Store | undefined {
  return productsData.stores.find((s) => s.id === id) as Store | undefined;
}

// Only known product-detail URLs qualify for direct-purchase CTAs.
// Tracking-only affiliate URLs and marketplace search URLs are not product destinations.
export function hasProductDetailDestination(productId: string, storeId: string): boolean {
  const url = (productUrlMap as Record<string, Record<string, string>>)[storeId]?.[productId];
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    if (storeId === 'rakuten' || parsed.hostname === 'px.a8.net') return false;
    if (parsed.hostname === 'rakuten.co.jp' || parsed.hostname === 'www.rakuten.co.jp') return false;
    return parsed.pathname.includes('/item/') ||
      parsed.pathname.includes('/goods/index/gc/') ||
      parsed.pathname.includes('/products/os/pid/');
  } catch { return false; }
}

export function getPricesForProduct(productId: string): (Price & { store: Store })[] {
  const prices = pricesData.prices.filter((p) => p.productId === productId) as Price[];
  return prices
    .map((price) => {
      const store = getStoreById(price.storeId);
      if (!store) return null;
      const storeMap = (productUrlMap as Record<string, Record<string, string>>)[price.storeId];
      const productUrl = storeMap?.[price.productId];

      let finalUrl: string;
      if (price.officialAffiliateImpressionUrl && price.productId === 'acuvue-oasys-2week' && price.storeId === 'lensquick' &&
          price.url === 'https://px.a8.net/svt/ejp?a8mat=4B4176+6GSJUQ+20YY+15NWWY&a8ejpredirect=https%3A%2F%2Fwww.lensquick.jp%2Fitem%2FC_2WOA.html' &&
          price.officialAffiliateImpressionUrl === 'https://www17.a8.net/0.gif?a8mat=4B4176+6GSJUQ+20YY+15NWWY' &&
          productUrl === 'https://www.lensquick.jp/item/C_2WOA.html') {
        // Preserve the exact owner-issued A8 product material, not a reconstructed URL.
        finalUrl = price.url;
      } else if (price.directOnly && productUrl && price.reviewedPriceSource === productUrl) {
        // Verified normal seller destination; do not invent a product-specific affiliate link.
        finalUrl = productUrl;
      } else if (productUrl && store.url.includes('px.a8.net')) {
        // A8.net: アフィリエイト追跡 + 商品個別ページへ遷移
        finalUrl = `${store.url}&a8ejpredirect=${encodeURIComponent(productUrl)}`;
      } else {
        finalUrl = productUrl ?? price.url;
      }

      return { ...price, url: finalUrl, store };
    })
    .filter(Boolean)
    .sort((a, b) => a!.price - b!.price) as (Price & { store: Store })[];
}

export function getProductWithPrices(slug: string): ProductWithPrices | undefined {
  const product = getProductBySlug(slug);
  if (!product) return undefined;

  const prices = getPricesForProduct(product.id);
  const lowestPrice = prices.length > 0 ? Math.min(...prices.map((p) => p.price)) : null;
  const highestPrice = prices.length > 0 ? Math.max(...prices.map((p) => p.price)) : null;

  return { ...product, prices, lowestPrice, highestPrice };
}

export function getAllProductsWithPrices(): ProductWithPrices[] {
  return getAllProducts().map((product) => {
    const prices = getPricesForProduct(product.id);
    const lowestPrice = prices.length > 0 ? Math.min(...prices.map((p) => p.price)) : null;
    const highestPrice = prices.length > 0 ? Math.max(...prices.map((p) => p.price)) : null;
    return { ...product, prices, lowestPrice, highestPrice };
  });
}

export function getPricesUpdatedAt(): string {
  return pricesData.updatedAt;
}

export function calcTotalPrice(price: number, store: Store): number {
  return price >= store.freeShippingMin ? price : price + store.shipping;
}

export function getAllBCValues(): string[] {
  const values = getAllProducts().flatMap((p) => p.bcOptions ?? [p.bc]).filter(Boolean);
  return [...new Set(values)].sort((a, b) => parseFloat(a) - parseFloat(b));
}

export function getProductsByBC(bc: string): Product[] {
  return getAllProducts().filter((p) => (p.bcOptions ?? [p.bc]).includes(bc));
}
