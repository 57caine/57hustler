/**
 * 雑草おじさん スプレッドシート入出力
 *
 * タブ構成（すべて ZASSOU_SHEET_ID の同一スプレッドシート内）:
 *   - Stock       : 人が見る一覧（従来どおり8列、H列=投稿済みチェックボックス）
 *   - StockData   : マスターデータ（隠しタブ。A=zId, B=項目JSON）。公開リポジトリの代わりの保管先
 *   - RemovedLog  : アフィリエイト対象外で削除した記録（作品名・本文は残さない）
 */

import { google, sheets_v4 } from 'googleapis';
import type { ZassouStockItem } from './zassou-types';

export const STOCK_TAB = 'Stock';
export const DATA_TAB = 'StockData';
export const LOG_TAB = 'RemovedLog';

const STOCK_HEADER = ['ID', 'ジャンル', '作品名', '出演者', 'アフィリリンク', '親投稿本文', 'リプライ本文', '投稿済み'];
const LOG_HEADER = ['削除日時', 'ID', 'content_id', '理由', 'X投稿の扱い', '手動削除の手がかり（親投稿1行目）'];

export interface SheetCtx {
  sheets: sheets_v4.Sheets;
  spreadsheetId: string;
}

export function createSheetCtx(): SheetCtx {
  const keyJson = process.env.GA4_SERVICE_ACCOUNT_KEY;
  const spreadsheetId = process.env.ZASSOU_SHEET_ID;
  if (!keyJson) throw new Error('GA4_SERVICE_ACCOUNT_KEY が設定されていません');
  if (!spreadsheetId) throw new Error('ZASSOU_SHEET_ID が設定されていません');
  const auth = new google.auth.GoogleAuth({
    credentials: JSON.parse(keyJson),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return { sheets: google.sheets({ version: 'v4', auth }), spreadsheetId };
}

async function getTabs(ctx: SheetCtx) {
  const meta = await ctx.sheets.spreadsheets.get({ spreadsheetId: ctx.spreadsheetId });
  return meta.data.sheets ?? [];
}

async function ensureTab(ctx: SheetCtx, title: string, hidden = false): Promise<sheets_v4.Schema$SheetProperties> {
  const found = (await getTabs(ctx)).find(s => s.properties?.title === title)?.properties;
  if (found) return found;
  const resp = await ctx.sheets.spreadsheets.batchUpdate({
    spreadsheetId: ctx.spreadsheetId,
    requestBody: { requests: [{ addSheet: { properties: { title, hidden } } }] },
  });
  const props = resp.data.replies?.[0]?.addSheet?.properties;
  if (!props) throw new Error(`タブ ${title} の作成に失敗しました`);
  return props;
}

// ─── マスターデータ（StockData） ───────────────────────────────

/** StockData タブが無ければ null（初回移行が必要）。タブがあるのに空なら誤消去防止のため停止 */
export async function loadMaster(ctx: SheetCtx): Promise<ZassouStockItem[] | null> {
  const tabs = await getTabs(ctx);
  if (!tabs.some(s => s.properties?.title === DATA_TAB)) return null;
  const resp = await ctx.sheets.spreadsheets.values.get({
    spreadsheetId: ctx.spreadsheetId,
    range: `${DATA_TAB}!A2:B`,
  });
  const rows = resp.data.values ?? [];
  if (rows.length === 0) throw new Error('StockDataタブが空です。誤消去の可能性があるため処理を中止します');
  return rows.filter(r => r[1]).map(r => JSON.parse(String(r[1])) as ZassouStockItem);
}

export async function saveMaster(ctx: SheetCtx, items: ZassouStockItem[]): Promise<void> {
  await ensureTab(ctx, DATA_TAB, true);
  const values = [['zId', 'json'], ...items.map(i => [i.zId, JSON.stringify(i)])];
  await ctx.sheets.spreadsheets.values.clear({ spreadsheetId: ctx.spreadsheetId, range: `${DATA_TAB}!A:B` });
  await ctx.sheets.spreadsheets.values.update({
    spreadsheetId: ctx.spreadsheetId,
    range: `${DATA_TAB}!A1:B${values.length}`,
    valueInputOption: 'RAW',
    requestBody: { values },
  });
}

// ─── 逆方向同期（Stockタブの投稿済みチェック → JSON） ─────────

export async function readPostedChecks(ctx: SheetCtx): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  const tabs = await getTabs(ctx);
  if (!tabs.some(s => s.properties?.title === STOCK_TAB)) return result;
  const resp = await ctx.sheets.spreadsheets.values.get({
    spreadsheetId: ctx.spreadsheetId,
    range: `${STOCK_TAB}!A2:H`,
    valueRenderOption: 'UNFORMATTED_VALUE',
  });
  for (const row of resp.data.values ?? []) {
    const zId = String(row[0] ?? '').trim();
    if (!zId) continue;
    const v = row[7];
    result.set(zId, v === true || String(v).toUpperCase() === 'TRUE');
  }
  return result;
}

/**
 * シートのチェック状態をJSONへ反映する。
 * - シートでチェックON → 投稿済みにする（postedVia=sheet）
 * - シートでチェックOFF → 手動で付けた投稿済みは外す。自動投稿（X投稿IDあり）は実際に投稿済みなので維持
 */
export function applyPostedChecks(items: ZassouStockItem[], checks: Map<string, boolean>): { on: number; off: number } {
  let on = 0;
  let off = 0;
  for (const item of items) {
    if (!checks.has(item.zId)) continue;
    const checked = checks.get(item.zId)!;
    if (checked && !item.posted) {
      item.posted = true;
      item.postedVia = 'sheet';
      item.postedAt = new Date().toISOString();
      on++;
    } else if (!checked && item.posted && !item.tweetIds) {
      item.posted = false;
      delete item.postedVia;
      delete item.postedAt;
      off++;
    }
  }
  return { on, off };
}

// ─── 一覧（Stockタブ）書き込み ─────────────────────────────────

function normalizeParentPost(parentPost: string, sampleUrl: string): string {
  const text = parentPost.split('\n').filter(l => !l.trim().match(/^https?:\/\//)).join('\n').trim();
  return sampleUrl ? `${text}\n${sampleUrl}` : text;
}

export async function writeStockView(ctx: SheetCtx, items: ZassouStockItem[]): Promise<void> {
  const props = await ensureTab(ctx, STOCK_TAB);
  const gid = props.sheetId ?? 0;
  const rowCount = props.gridProperties?.rowCount ?? 1000;

  const rows = [
    STOCK_HEADER,
    ...items.map(i => [
      i.zId, i.genre, i.title, i.actressName, i.affiliateUrl,
      normalizeParentPost(i.parentPost, i.sampleUrl), i.replyPost, i.posted,
    ]),
  ];
  const lastRow = rows.length;

  await ctx.sheets.spreadsheets.values.clear({ spreadsheetId: ctx.spreadsheetId, range: `${STOCK_TAB}!A:H` });
  await ctx.sheets.spreadsheets.values.update({
    spreadsheetId: ctx.spreadsheetId,
    range: `${STOCK_TAB}!A1:H${lastRow}`,
    valueInputOption: 'RAW',
    requestBody: { values: rows },
  });

  const requests: sheets_v4.Schema$Request[] = [
    {
      repeatCell: {
        range: { sheetId: gid, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 8 },
        cell: { userEnteredFormat: { backgroundColor: { red: 0.85, green: 0.85, blue: 0.85 }, textFormat: { bold: true }, wrapStrategy: 'CLIP' } },
        fields: 'userEnteredFormat(backgroundColor,textFormat,wrapStrategy)',
      },
    },
    {
      repeatCell: {
        range: { sheetId: gid, startRowIndex: 1, endRowIndex: lastRow, startColumnIndex: 0, endColumnIndex: 7 },
        cell: { userEnteredFormat: { wrapStrategy: 'WRAP' } },
        fields: 'userEnteredFormat(wrapStrategy)',
      },
    },
    {
      setDataValidation: {
        range: { sheetId: gid, startRowIndex: 1, endRowIndex: lastRow, startColumnIndex: 7, endColumnIndex: 8 },
        rule: { condition: { type: 'BOOLEAN' }, showCustomUi: true },
      },
    },
    ...[70, 80, 260, 120, 80, 300, 300, 80].map((width, col) => ({
      updateDimensionProperties: {
        range: { sheetId: gid, dimension: 'COLUMNS', startIndex: col, endIndex: col + 1 },
        properties: { pixelSize: width },
        fields: 'pixelSize',
      },
    })),
    {
      updateSheetProperties: {
        properties: { sheetId: gid, gridProperties: { frozenRowCount: 1 } },
        fields: 'gridProperties.frozenRowCount',
      },
    },
  ];
  // 削除で行数が減ったとき、余った行に残るチェックボックスを外す
  if (rowCount > lastRow) {
    requests.push({
      setDataValidation: {
        range: { sheetId: gid, startRowIndex: lastRow, endRowIndex: rowCount, startColumnIndex: 7, endColumnIndex: 8 },
      },
    });
  }
  await ctx.sheets.spreadsheets.batchUpdate({ spreadsheetId: ctx.spreadsheetId, requestBody: { requests } });
}

// ─── 削除ログ ───────────────────────────────────────────────

export interface RemovalLogRow {
  zId: string;
  contentId: string;
  reason: string;
  xStatus: string;
  manualHint: string;
}

export async function appendRemovalLog(ctx: SheetCtx, rows: RemovalLogRow[]): Promise<void> {
  if (rows.length === 0) return;
  await ensureTab(ctx, LOG_TAB);
  const head = await ctx.sheets.spreadsheets.values.get({ spreadsheetId: ctx.spreadsheetId, range: `${LOG_TAB}!A1:F1` });
  const values: string[][] = [];
  if (!head.data.values?.length) values.push(LOG_HEADER);
  const now = new Date().toISOString();
  for (const r of rows) values.push([now, r.zId, r.contentId, r.reason, r.xStatus, r.manualHint]);
  await ctx.sheets.spreadsheets.values.append({
    spreadsheetId: ctx.spreadsheetId,
    range: `${LOG_TAB}!A:F`,
    valueInputOption: 'RAW',
    requestBody: { values },
  });
}
