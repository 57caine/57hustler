/**
 * 雑草おじさん 自動運用サイクル（2026-12-12 DMM正式回答 2026-12-08 を反映）
 *
 * 1回の実行で以下を順に行う:
 *   1. スプレッドシート（非公開）からマスターデータを読む
 *   2. 逆方向同期: Stockタブの「投稿済み」チェックをJSONへ反映
 *   3. DMM APIでアフィリエイト対象か確認し、対象外になった作品を
 *      ストック（JSON・CSV・Stockタブ）から削除。投稿済みならX投稿も削除
 *   4. X投稿（既定1件/回。1日3回実行で1日3投稿）
 *   5. マスター・Stockタブ・削除ログを保存
 *
 * 保存期間による自動削除は行わない（DMM回答: 保存期間の定めなし）。
 * 公開リポジトリのActionsログは誰でも読めるため、作品名・本文はログに出さない（IDと件数のみ）。
 *
 * 実行例:
 *   npx tsx scripts/zassou-cycle.ts                     # 通常運用
 *   npx tsx scripts/zassou-cycle.ts --dry-run           # 読み取りのみ（シート書き込み・X投稿なし）
 *   npx tsx scripts/zassou-cycle.ts --pull-only         # シート→ローカルJSON/CSVのみ（ストック生成の前処理）
 *   npx tsx scripts/zassou-cycle.ts --from-local        # ローカルJSON（生成後）を起点に処理
 *   オプション: --skip-post / --posts=N / --bootstrap-file=PATH
 *
 * 環境変数: GA4_SERVICE_ACCOUNT_KEY, ZASSOU_SHEET_ID, DMM_API_ID, DMM_AFFILIATE_ID,
 *           ZASSOU_X_API_KEY, ZASSOU_X_API_SECRET, ZASSOU_X_ACCESS_TOKEN, ZASSOU_X_ACCESS_TOKEN_SECRET
 */

import fs from 'fs';
import { checkDmmAvailability, type Availability } from './lib/zassou-dmm';
import {
  appendRemovalLog, applyPostedChecks, createSheetCtx, loadMaster, readPostedChecks,
  saveMaster, writeStockView, type RemovalLogRow, type SheetCtx,
} from './lib/zassou-sheet';
import {
  isSubscriptionCta, readLocalStock, writeLocalStock, STOCK_PATH,
  type ZassouStockFile, type ZassouStockItem,
} from './lib/zassou-types';
import { deleteTweet, postTweet, readZassouXCredentials, type XCredentials } from './lib/zassou-x';

const MISS_THRESHOLD = 2;          // 連続2回「見つからない」で対象外と確定
const MAX_UNKNOWN_RATIO = 0.10;    // API不調（判定不能）が1割超なら今回の判定は使わない
const MAX_NEW_MISS_RATIO = 0.25;   // 1回で25%超が対象外になったらAPI異常とみなす
const CTA_MIN_INTERVAL_MS = 72 * 3600 * 1000; // サブスク誘導は同じ文面の連投を避けるため72時間に1回まで
const MAX_POST_FAILS = 2;

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => args.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');

const DRY_RUN = flag('dry-run');
const PULL_ONLY = flag('pull-only');
const FROM_LOCAL = flag('from-local');
const SKIP_POST = flag('skip-post');
const POSTS_PER_RUN = Number(opt('posts') ?? process.env.ZASSOU_POSTS_PER_RUN ?? 1);
const BOOTSTRAP_FILE = opt('bootstrap-file');

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const zNum = (i: ZassouStockItem) => parseInt(i.zId.replace(/\D/g, ''), 10) || 0;
let exitCode = 0;

function warn(msg: string) {
  console.log(`::warning::${msg}`);
}

// ─── X の文字数（日本語=2、URL=23）────────────────────────────
function weightedLength(text: string): number {
  let len = 0;
  for (const part of text.split(/(https?:\/\/\S+)/)) {
    if (/^https?:\/\//.test(part)) { len += 23; continue; }
    for (const ch of part) len += /[\u0000-ჿ -‍‐-‟′-‷]/.test(ch) ? 1 : 2;
  }
  return len;
}

// ─── 1. 読み込み ──────────────────────────────────────────────
async function loadItems(ctx: SheetCtx): Promise<ZassouStockItem[]> {
  if (FROM_LOCAL) {
    if (!fs.existsSync(STOCK_PATH)) throw new Error(`${STOCK_PATH} がありません（--pull-only を先に実行）`);
    return readLocalStock().items;
  }
  const master = await loadMaster(ctx);
  if (master) return master;
  // StockDataタブが存在しない＝初回のみ、旧データ（公開リポジトリから外す前のJSON）から移行する
  if (!BOOTSTRAP_FILE || !fs.existsSync(BOOTSTRAP_FILE)) {
    throw new Error('StockDataタブがなく、移行元ファイルもありません。処理を中止します（Stockタブは変更していません）');
  }
  const legacy = JSON.parse(fs.readFileSync(BOOTSTRAP_FILE, 'utf-8')) as ZassouStockFile;
  console.log(`初回移行: 旧ストック ${legacy.items.length}件 を読み込み`);
  return legacy.items;
}

// ─── 3. 対象外判定と削除 ──────────────────────────────────────
interface DelistResult {
  checked: number;
  available: number;
  unavailableNow: number;
  unknown: number;
  judgementUsed: boolean;
  removedUnposted: number;
  removedPostedAuto: number;
  removedPostedManual: number;
  pendingTweetDelete: number;
  logRows: RemovalLogRow[];
}

async function delistCheck(items: ZassouStockItem[], cred: XCredentials | null): Promise<{ kept: ZassouStockItem[]; r: DelistResult }> {
  const r: DelistResult = {
    checked: 0, available: 0, unavailableNow: 0, unknown: 0, judgementUsed: false,
    removedUnposted: 0, removedPostedAuto: 0, removedPostedManual: 0, pendingTweetDelete: 0, logRows: [],
  };
  const targets = items.filter(i => !isSubscriptionCta(i) && !i.pendingRemoval);
  const results = new Map<string, Availability>();
  for (const item of targets) {
    const a = await checkDmmAvailability(item.id);
    results.set(item.zId, a);
    r.checked++;
    if (a === 'available') r.available++;
    else if (a === 'unavailable') r.unavailableNow++;
    else r.unknown++;
    await sleep(150);
  }

  const unknownRatio = r.checked ? r.unknown / r.checked : 0;
  const missRatio = r.checked ? r.unavailableNow / r.checked : 0;
  if (unknownRatio > MAX_UNKNOWN_RATIO) {
    warn(`DMM APIの判定不能が ${r.unknown}/${r.checked} 件。今回の対象外判定は使いません`);
  } else if (missRatio > MAX_NEW_MISS_RATIO) {
    warn(`対象外が ${r.unavailableNow}/${r.checked} 件と多すぎるためAPI異常の可能性。今回の対象外判定は使いません`);
  } else {
    r.judgementUsed = true;
    const now = new Date().toISOString();
    for (const item of targets) {
      const a = results.get(item.zId);
      if (a === 'available') item.missCount = 0;
      else if (a === 'unavailable') item.missCount = (item.missCount ?? 0) + 1;
      if (a !== 'unknown') item.lastCheckedAt = now;
    }
  }

  const kept: ZassouStockItem[] = [];
  for (const item of items) {
    const confirmed = item.pendingRemoval || (item.missCount ?? 0) >= MISS_THRESHOLD;
    if (!confirmed) { kept.push(item); continue; }

    const base = { zId: item.zId, contentId: item.id, reason: 'DMMアフィリエイト対象外（販売終了等）' };
    if (!item.posted) {
      r.removedUnposted++;
      r.logRows.push({ ...base, xStatus: '未投稿', manualHint: '' });
      continue;
    }
    if (!item.tweetIds) {
      // スプレッドシートで手動チェックされた投稿は投稿IDがなく、自動削除できない
      r.removedPostedManual++;
      r.logRows.push({ ...base, xStatus: '要手動削除（投稿IDなし）', manualHint: item.parentPost.split('\n')[0] });
      warn(`${item.zId}: 対象外になった投稿済み作品（手動投稿のため投稿IDなし）。RemovedLogタブを見てXから手動削除してください`);
      continue;
    }
    if (DRY_RUN || !cred) {
      item.pendingRemoval = true;
      r.pendingTweetDelete++;
      if (!DRY_RUN) warn(`${item.zId}: X投稿の削除が必要ですが ZASSOU_X_* が未設定のため保留`);
      kept.push(item);
      continue;
    }
    const replyOk = item.tweetIds.reply ? await deleteTweet(cred, item.tweetIds.reply) : true;
    const parentOk = await deleteTweet(cred, item.tweetIds.parent);
    if (replyOk && parentOk) {
      r.removedPostedAuto++;
      r.logRows.push({ ...base, xStatus: '自動削除済み', manualHint: '' });
    } else {
      item.pendingRemoval = true;
      r.pendingTweetDelete++;
      warn(`${item.zId}: X投稿の削除に失敗。次回再試行します`);
      exitCode = 1;
      kept.push(item);
    }
  }
  return { kept, r };
}

// ─── 4. X投稿 ────────────────────────────────────────────────
async function postNext(ctx: SheetCtx, items: ZassouStockItem[], cred: XCredentials): Promise<number> {
  let posted = 0;
  const lastCtaAt = Math.max(0, ...items
    .filter(i => isSubscriptionCta(i) && i.postedVia === 'auto' && i.postedAt)
    .map(i => Date.parse(i.postedAt!)));
  let ctaAllowed = Date.now() - lastCtaAt >= CTA_MIN_INTERVAL_MS;

  const candidates = items
    .filter(i => !i.posted && !i.pendingRemoval && (i.missCount ?? 0) === 0 && (i.postFailCount ?? 0) < MAX_POST_FAILS)
    .sort((a, b) => zNum(b) - zNum(a)); // 新しいストックから

  for (const item of candidates) {
    if (posted >= POSTS_PER_RUN) break;
    const cta = isSubscriptionCta(item);
    if (cta && !ctaAllowed) continue;
    if (!cta) {
      // 投稿直前にもう一度、アフィリエイト対象かを確認する
      const a = await checkDmmAvailability(item.id);
      if (a !== 'available') {
        if (a === 'unavailable') item.missCount = (item.missCount ?? 0) + 1;
        console.log(`  ${item.zId}: 投稿直前チェックで ${a} のためスキップ`);
        continue;
      }
    }
    if (weightedLength(item.parentPost) > 280 || weightedLength(item.replyPost) > 280) {
      console.log(`  ${item.zId}: 文字数超過のためスキップ`);
      continue;
    }

    try {
      const parentId = await postTweet(cred, item.parentPost);
      item.posted = true;
      item.postedVia = 'auto';
      item.postedAt = new Date().toISOString();
      item.tweetIds = { parent: parentId };
      await saveMaster(ctx, items); // 二重投稿防止のため即保存
      const replyId = await postTweet(cred, item.replyPost, parentId);
      item.tweetIds.reply = replyId;
      await saveMaster(ctx, items);
      console.log(`  ✓ ${item.zId} を投稿（親+リプライ）`);
      posted++;
      if (cta) ctaAllowed = false;
    } catch (e) {
      item.postFailCount = (item.postFailCount ?? 0) + 1;
      console.error(`  ✗ ${item.zId} の投稿でエラー: ${(e as Error).message}`);
      exitCode = 1;
      await saveMaster(ctx, items);
      break;
    }
  }
  return posted;
}

// ─── メイン ──────────────────────────────────────────────────
async function main() {
  console.log(`=== 雑草おじさん 自動運用${DRY_RUN ? ' [DRY RUN]' : ''}${PULL_ONLY ? ' [PULL ONLY]' : ''}${FROM_LOCAL ? ' [FROM LOCAL]' : ''} ===`);
  const ctx = createSheetCtx();
  let items = await loadItems(ctx);
  console.log(`読み込み: ${items.length}件`);

  // 2. 逆方向同期
  const sync1 = applyPostedChecks(items, await readPostedChecks(ctx));
  console.log(`逆方向同期: 投稿済みON ${sync1.on}件 / OFF ${sync1.off}件`);

  if (PULL_ONLY) {
    writeLocalStock({ updatedAt: new Date().toISOString(), totalCount: items.length, items });
    console.log(`ローカルに書き出し: ${STOCK_PATH}`);
    return;
  }

  const cred = readZassouXCredentials();

  // 3. 対象外判定・削除
  const { kept, r } = await delistCheck(items, cred);
  items = kept;
  const postedAmongUnavailable = r.removedPostedAuto + r.removedPostedManual + r.pendingTweetDelete;
  console.log('対象外チェック:');
  console.log(`  確認 ${r.checked}件（対象 ${r.available} / 見つからない ${r.unavailableNow} / 判定不能 ${r.unknown}）判定採用=${r.judgementUsed}`);
  console.log(`  削除: 未投稿 ${r.removedUnposted}件 / 投稿済み(自動削除) ${r.removedPostedAuto}件 / 投稿済み(要手動削除) ${r.removedPostedManual}件 / X削除待ち ${r.pendingTweetDelete}件`);
  console.log(`  参考: 削除確定のうち投稿済み ${postedAmongUnavailable}件`);

  // 4. X投稿
  let postedNow = 0;
  if (DRY_RUN || SKIP_POST) {
    console.log('X投稿: スキップ（dry-run または skip-post）');
  } else if (!cred) {
    warn('ZASSOU_X_* が未設定のためX投稿はスキップしました（雑草おじさん専用アカウントの鍵を登録すると自動で始まります）');
  } else {
    postedNow = await postNext(ctx, items, cred);
    console.log(`X投稿: ${postedNow}件`);
  }

  const unposted = items.filter(i => !i.posted).length;
  console.log(`残りストック: ${items.length}件（未投稿 ${unposted}件）`);

  if (DRY_RUN) {
    console.log('--- DRY RUN: シート・ファイルへの書き込みなし ---');
    return;
  }

  // 5. 保存（書き込み直前にもう一度シートのチェックを取り込み、作業中の手動チェックを失わない）
  const sync2 = applyPostedChecks(items, await readPostedChecks(ctx));
  if (sync2.on || sync2.off) console.log(`逆方向同期(保存直前): ON ${sync2.on} / OFF ${sync2.off}`);
  await saveMaster(ctx, items);
  await writeStockView(ctx, items);
  await appendRemovalLog(ctx, r.logRows);
  writeLocalStock({ updatedAt: new Date().toISOString(), totalCount: items.length, items });
  console.log(`✓ 保存完了（StockData / Stock / RemovedLog +${r.logRows.length}行）`);
}

main()
  .then(() => { process.exitCode = exitCode; })
  .catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
