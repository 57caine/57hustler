// 下書きの引渡し。このバージョンで使えるのは「手動原稿ファイルの出力」のみ（外部API・自動投稿アダプターは存在しない）。
// - 承認は下書きの内容ハッシュ・承認者の許可リスト・有効期限に結合する（承認後に本文・素材が変われば失効）。
//   ※オフラインでは承認者の本人性そのものは証明できない。許可リスト＋内容結合＋監査記録までが本実装の範囲（README参照）。
// - 二重引渡し・失敗状態・週上限は台帳（ledger.mjs）で保持し、プロセスをまたいで排他する。
// - アダプターはこのモジュールが作った手動ファイル出力のみ受け付ける（任意アダプターの注入は拒否）。
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fail } from './errors.mjs';
import { WEEKLY_CAP, checkSources, detectUnbackedClaims, draftContentHash, validateAsset } from './drafts.mjs';
import { newLedger } from './ledger.mjs';
import { resolveOptions } from './safety.mjs';
import { isDateOrIso, isIsoUtc, isoWeekKey, sha256Hex } from './util.mjs';

export { newLedger };
// このモジュールが発行したアダプターのみ許可（複製・spreadして send を差し替えたものは WeakSet に無いので拒否）。
const ISSUED_ADAPTERS = new WeakSet();
export const DEFAULT_APPROVAL_VALID_DAYS = 7;

export function manualFileAdapter(dir) {
  const adapter = Object.freeze({
    name: 'manual-file',
    async send(draft) {
      await mkdir(dir, { recursive: true });
      const path = join(dir, `${draft.id}.md`);
      await writeFile(path, `${draft.body}\n`, { flag: 'wx' }); // 既存ファイルは上書きしない
      return { path };
    },
  });
  ISSUED_ADAPTERS.add(adapter);
  return adapter;
}

/** 承認記録を作る。下書きの内容ハッシュ・承認日時・失効日時に結合する。 */
export function approve(draft, { approvedBy, approvedAt, expiresAt }) {
  if (typeof approvedBy !== 'string' || !approvedBy.trim()) fail('UNAPPROVED', '承認者が必要');
  if (!isIsoUtc(approvedAt)) fail('INVALID_APPROVAL', 'approvedAt は ISO8601(Z)');
  if (!isDateOrIso(expiresAt) || expiresAt.slice(0, 10) < approvedAt.slice(0, 10)) fail('INVALID_APPROVAL', 'expiresAt が必要（承認日以降）');
  return { ...draft, approval: { approvedBy: approvedBy.trim(), approvedAt, expiresAt, draftHash: draftContentHash(draft) } };
}

function verifyApproval(draft, { allowedApprovers, now }) {
  const a = draft.approval;
  if (!a?.approvedBy) fail('UNAPPROVED', '未承認の下書きは引き渡せない', { id: draft.id });
  if (!Array.isArray(allowedApprovers) || allowedApprovers.length === 0) fail('NO_APPROVER_ALLOWLIST', '承認者の許可リストが必要（allowedApprovers）');
  if (!allowedApprovers.includes(a.approvedBy)) fail('APPROVER_NOT_ALLOWED', '許可リストにない承認者', { approvedBy: a.approvedBy });
  if (a.draftHash !== draftContentHash(draft)) fail('APPROVAL_MISMATCH', '承認後に下書きの内容が変更された（承認は内容に結合されている）', { id: draft.id });
  if (!isIsoUtc(a.approvedAt) || a.approvedAt > now) fail('INVALID_APPROVAL', '承認日時が不正または未来', { id: draft.id });
  if (!isDateOrIso(a.expiresAt) || a.expiresAt.slice(0, 10) < now.slice(0, 10)) fail('APPROVAL_EXPIRED', '承認が失効している', { id: draft.id, expiresAt: a.expiresAt ?? null });
}

function verifyAssets(draft, assets) {
  if (!Array.isArray(assets)) fail('ASSET_REVERIFY_FAILED', '素材の再検証には assets が必要');
  for (const id of draft.assetIds) {
    const a = assets.find((x) => x?.id === id);
    if (!a) fail('ASSET_REVERIFY_FAILED', '下書きの素材が見つからない', { assetId: id });
    validateAsset(a);
    if (draft.assetDigests?.[id] !== sha256Hex(a.description)) fail('ASSET_REVERIFY_FAILED', '承認後に素材の内容が変更された', { assetId: id });
  }
}

const draftKey = (id) => `d-${id}`;
const slotKey = (week, n) => `w-${week.toLowerCase()}-${n}`;

export async function dispatch(draft, { options, ledger, adapter, master, assets, allowedApprovers, now }) {
  const opts = resolveOptions(options);
  if (!isIsoUtc(now)) fail('INVALID_INPUT', 'now は ISO8601(Z)');
  if (!ISSUED_ADAPTERS.has(adapter)) fail('ADAPTER_NOT_ALLOWED', '外部・任意のアダプターは使えない（手動ファイル出力のみ）');
  if (!/^[a-f0-9]{16}$/.test(draft?.id ?? '')) fail('INVALID_DRAFT', '下書きIDが不正');
  if (draft.publish !== false) fail('PUBLISH_FORBIDDEN', 'publish=false 以外の下書きは扱わない');
  verifyApproval(draft, { allowedApprovers, now });
  if (draft.validUntil < now.slice(0, 10)) fail('EXPIRED', '期限切れの下書きは引き渡せない', { id: draft.id });
  verifyAssets(draft, assets);
  // 直前に再検証（マスターが変わって承認が外れた場合・誤情報の混入を防ぐ）。
  const problems = [...checkSources(draft, master), ...detectUnbackedClaims(draft.body, master)];
  if (problems.length) fail('REVALIDATION_FAILED', '引渡し前の再検証に失敗', { problems });
  const existing = await ledger.get(draftKey(draft.id));
  if (existing) blocked(existing, draft.id);
  if (opts.dryRun) return { status: 'dry-run', id: draft.id, adapter: adapter.name };

  const claimed = await ledger.claim(draftKey(draft.id), { state: 'sending', at: now, by: draft.approval.approvedBy });
  if (!claimed) blocked(await ledger.get(draftKey(draft.id)), draft.id); // 別プロセスが先に取得
  // 週上限は永続スロットで保証（同時実行でも上限を超えない）。
  const week = isoWeekKey(now);
  let slot = null;
  for (let n = 1; n <= WEEKLY_CAP && !slot; n++) if (await ledger.claim(slotKey(week, n), { draftId: draft.id, at: now })) slot = slotKey(week, n);
  if (!slot) {
    await ledger.remove(draftKey(draft.id));
    fail('WEEKLY_CAP_REACHED', `週の上限 ${WEEKLY_CAP} 本に到達（引渡し履歴は台帳で保持）`, { week });
  }
  await ledger.set(draftKey(draft.id), { state: 'sending', at: now, by: draft.approval.approvedBy, slot });
  try {
    const result = await adapter.send(draft);
    await ledger.set(draftKey(draft.id), { state: 'delivered', at: now, by: draft.approval.approvedBy, slot, adapter: adapter.name });
    await ledger.audit({ at: now, event: 'delivered', id: draft.id, by: draft.approval.approvedBy, hash: draft.approval.draftHash });
    return { status: 'delivered', id: draft.id, adapter: adapter.name, result };
  } catch (error) {
    const code = String(error?.code ?? 'SEND_ERROR');
    await ledger.set(draftKey(draft.id), { state: 'failed', at: now, by: draft.approval.approvedBy, slot, adapter: adapter.name, error: code });
    await ledger.audit({ at: now, event: 'failed', id: draft.id, error: code });
    return { status: 'failed', id: draft.id, retry: false, error: code };
  }
}

function blocked(entry, id) {
  if (entry?.state === 'failed') fail('RETRY_BLOCKED', '前回失敗。原因確認と clearFailure までは再実行しない', { id });
  fail('ALREADY_DISPATCHED', '同じ下書きは二重に引き渡さない', { id, state: entry?.state ?? 'unknown' });
}

/** 失敗（または中断した sending）を人が確認して解除する。解除者・理由を監査ログに残し、週スロットも解放する。 */
export async function clearFailure(ledger, id, { by, reason, at }) {
  if (!by || !reason || !isIsoUtc(at)) fail('INVALID_INPUT', '解除者・理由・日時(ISO8601 Z)が必要');
  const entry = await ledger.get(draftKey(id));
  if (!entry || !['failed', 'sending'].includes(entry.state)) fail('NOT_FAILED', '失敗または中断状態の記録がない', { id });
  await ledger.audit({ at, event: 'failure-cleared', id, by, reason, previous: entry });
  if (entry.slot) await ledger.remove(entry.slot);
  await ledger.remove(draftKey(id));
}
