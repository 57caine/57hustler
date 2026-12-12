/**
 * 雑草おじさん ストック共通の型・ローカルファイル入出力
 *
 * 2026-12-12: DMM正式回答（2026-12-08）を受け、ストックJSON/CSVは公開リポジトリに置かない方針に変更。
 * マスターデータは非公開のGoogleスプレッドシート（隠しタブ StockData）に保存し、
 * JSON/CSVは実行中だけ ZASSOU_DATA_DIR（既定: data/zassou-private/、.gitignore済み）に書き出す。
 */

import fs from 'fs';
import path from 'path';

export type ZassouGenre = '熟女' | '人妻' | 'NTR' | '若妻' | 'フェラ' | 'サブスク';

export interface ZassouStockItem {
  zId: string;          // Z001, Z002... 連番ID
  id: string;           // DMMのcontent_id（サブスク誘導は sub-cta-N）
  genre: ZassouGenre;
  title: string;
  actressName: string;
  imageUrl: string;     // DMM提供URL（保存のみ。投稿には使わない）
  sampleUrl: string;    // DMM公式サンプル再生ページURL（リンクとしてのみ使用）
  affiliateUrl: string;
  comment: string;
  parentPost: string;
  replyPost: string;
  posted: boolean;
  addedAt: string;
  // ── 2026-12-12 追加 ──
  postedAt?: string;
  /** auto = このワークフローがX APIで投稿（投稿IDあり）/ sheet = スプレッドシートで手動チェック */
  postedVia?: 'auto' | 'sheet';
  tweetIds?: { parent: string; reply?: string };
  /** DMM APIで連続して見つからなかった回数（2回で対象外と確定し削除） */
  missCount?: number;
  lastCheckedAt?: string;
  /** 対象外確定済みだが投稿の削除に失敗している（次回再試行） */
  pendingRemoval?: boolean;
  /** X投稿の失敗回数（2回で自動投稿の対象から外す） */
  postFailCount?: number;
}

export interface ZassouStockFile {
  updatedAt: string;
  totalCount: number;
  items: ZassouStockItem[];
  note?: string;
}

export const ROOT = process.cwd();
export const DATA_DIR = path.resolve(ROOT, process.env.ZASSOU_DATA_DIR || 'data/zassou-private');
export const STOCK_PATH = path.join(DATA_DIR, 'zassou-stock.json');
export const CSV_PATH = path.join(DATA_DIR, 'zassou-stock.csv');

export const CSV_HEADER = 'ID,ジャンル,作品名,出演者,内部メモ,画像URL,サンプル動画URL,アフィリリンク,親投稿本文,リプライ本文,投稿済み';

export function isSubscriptionCta(item: ZassouStockItem): boolean {
  return item.genre === 'サブスク' || item.id.startsWith('sub-cta-');
}

export function toCsvRow(item: ZassouStockItem): string {
  const escape = (s: string) => `"${(s ?? '').replace(/"/g, '""')}"`;
  return [
    escape(item.zId),
    escape(item.genre),
    escape(item.title),
    escape(item.actressName),
    escape(item.comment),
    escape(item.imageUrl),
    escape(item.sampleUrl),
    escape(item.affiliateUrl),
    escape(item.parentPost),
    escape(item.replyPost),
    item.posted ? '済' : '',
  ].join(',');
}

export function readLocalStock(): ZassouStockFile {
  if (!fs.existsSync(STOCK_PATH)) return { updatedAt: '', totalCount: 0, items: [] };
  return JSON.parse(fs.readFileSync(STOCK_PATH, 'utf-8'));
}

export function writeLocalStock(stock: ZassouStockFile): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  stock.totalCount = stock.items.length;
  fs.writeFileSync(STOCK_PATH, JSON.stringify(stock, null, 2));
  fs.writeFileSync(CSV_PATH, [CSV_HEADER, ...stock.items.map(toCsvRow)].join('\n'), 'utf-8');
}
