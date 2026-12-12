// 熟ドロ: DMMアフィリエイト対象外になった作品を作品データから削除する（2026-12-12、DMM正式回答 2026-12-08 を反映）
//
// - 新しい作品は追加しない（2026-11-22 オーナー判断「作品を固定して数値検証」を維持）。外すだけ
// - 判定は雑草おじさん用に作った checkDmmAvailability（PR #261 の scripts/lib/zassou-dmm.ts）をそのまま使う。
//   このブランチには同じファイルを置かず、Actionsで内容のハッシュを確かめてから読み込む（DMM_AVAILABILITY_MODULE）
// - 誤削除防止: 見つからなかった作品は30秒おいてもう一度確認し、2回とも「見つからない」ときだけ削除。
//   判定不能が1割超、または1回で25%超が見つからない場合はAPI異常とみなして何も削除しない
// - 公開リポジトリのActionsログは誰でも読めるため、作品名は出さない（件数のみ）
//
// 実行: npx tsx jukudoro/scripts/prune-fanza.mjs   （環境変数: DMM_API_ID, DMM_AFFILIATE_ID, DMM_AVAILABILITY_MODULE）
import { pathToFileURL } from 'node:url';
import { readData, writeData } from './data-store.mjs';

const MAX_UNKNOWN_RATIO = 0.10;
const MAX_MISS_RATIO = 0.25;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const modPath = process.env.DMM_AVAILABILITY_MODULE;
if (!modPath) throw new Error('DMM_AVAILABILITY_MODULE（PR #261 の判定モジュール）が未指定です');
const { checkDmmAvailability } = await import(pathToFileURL(modPath).href);

const data = await readData();
if (!data || !Array.isArray(data.works)) throw new Error('作品データがありません');
const works = data.works;

const first = new Map();
for (const w of works) {
  first.set(w.id, await checkDmmAvailability(w.id));
  await sleep(150);
}
const count = (m, v) => [...m.values()].filter((x) => x === v).length;
const unknown = count(first, 'unknown');
const missed = works.filter((w) => first.get(w.id) === 'unavailable');
console.log(`1回目: 確認 ${works.length}件（対象 ${count(first, 'available')} / 見つからない ${missed.length} / 判定不能 ${unknown}）`);

let removed = [];
if (unknown / works.length > MAX_UNKNOWN_RATIO) {
  console.log(`::warning::判定不能が多いため（${unknown}件）今回は削除しません`);
} else if (missed.length / works.length > MAX_MISS_RATIO) {
  console.log(`::warning::見つからない作品が多すぎるため（${missed.length}件）API異常の可能性。今回は削除しません`);
} else if (missed.length) {
  await sleep(30_000);
  for (const w of missed) {
    if ((await checkDmmAvailability(w.id)) === 'unavailable') removed.push(w.id);
    await sleep(150);
  }
  console.log(`2回目: 見つからない ${removed.length}件 → 削除`);
}

const now = new Date().toISOString();
const gone = new Set(removed);
data.works = works.filter((w) => !gone.has(w.id));
data.prunedAt = now;
data.removed = [...(data.removed || []), ...removed.map((id) => ({ id, removedAt: now, reason: 'DMMアフィリエイト対象外' }))];
await writeData(data);
console.log(`保存: 掲載 ${data.works.length}件（今回削除 ${removed.length}件 / 累計削除 ${data.removed.length}件）`);
