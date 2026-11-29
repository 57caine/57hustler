// 下書きの引渡し。このバージョンで使えるのは「手動原稿ファイルの出力」のみ（外部API・自動投稿アダプターは存在しない）。
// 未承認は拒否、失敗は自動再送しない（人が原因確認後に clearFailure するまで再実行をブロック）。
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fail } from './errors.mjs';
import { checkSources, detectUnbackedClaims } from './drafts.mjs';
import { resolveOptions } from './safety.mjs';

export function newLedger() {
  return { entries: {} };
}

export function manualFileAdapter(dir) {
  return {
    name: 'manual-file',
    async send(draft) {
      await mkdir(dir, { recursive: true });
      const path = join(dir, `${draft.id}.md`);
      await writeFile(path, `${draft.body}\n`, { flag: 'wx' }); // 既存ファイルは上書きしない
      return { path };
    },
  };
}

export function approve(draft, { approvedBy, approvedAt }) {
  if (typeof approvedBy !== 'string' || !approvedBy.trim()) fail('UNAPPROVED', '承認者が必要');
  return { ...draft, approval: { approvedBy, approvedAt } };
}

export async function dispatch(draft, { options, ledger, adapter, master, now }) {
  const opts = resolveOptions(options);
  if (draft.publish !== false) fail('PUBLISH_FORBIDDEN', 'publish=false 以外の下書きは扱わない');
  if (!draft.approval?.approvedBy) fail('UNAPPROVED', '未承認の下書きは引き渡せない', { id: draft.id });
  if (draft.validUntil < now.slice(0, 10)) fail('EXPIRED', '期限切れの下書きは引き渡せない', { id: draft.id });
  // 直前に再検証（マスターが変わって承認が外れた場合・誤情報の混入を防ぐ）。
  const problems = [...checkSources(draft, master), ...detectUnbackedClaims(draft.body, master)];
  if (problems.length) fail('REVALIDATION_FAILED', '引渡し前の再検証に失敗', { problems });
  const prev = ledger.entries[draft.id];
  if (prev) {
    if (prev.state === 'failed') fail('RETRY_BLOCKED', '前回失敗。原因確認と clearFailure までは再実行しない', { id: draft.id });
    fail('ALREADY_DISPATCHED', '同じ下書きは二重に引き渡さない', { id: draft.id, state: prev.state });
  }
  if (opts.dryRun) return { status: 'dry-run', id: draft.id, adapter: adapter.name };
  ledger.entries[draft.id] = { state: 'sending', at: now };
  try {
    const result = await adapter.send(draft);
    ledger.entries[draft.id] = { state: 'delivered', at: now, adapter: adapter.name };
    return { status: 'delivered', id: draft.id, adapter: adapter.name, result };
  } catch (error) {
    ledger.entries[draft.id] = { state: 'failed', at: now, adapter: adapter.name, error: String(error?.code ?? error?.message ?? 'unknown') };
    return { status: 'failed', id: draft.id, retry: false, error: ledger.entries[draft.id].error };
  }
}

export function clearFailure(ledger, id, { by, reason }) {
  if (ledger.entries[id]?.state !== 'failed') fail('NOT_FAILED', '失敗状態の記録がない', { id });
  if (!by || !reason) fail('INVALID_INPUT', '解除者と理由が必要');
  delete ledger.entries[id];
}
