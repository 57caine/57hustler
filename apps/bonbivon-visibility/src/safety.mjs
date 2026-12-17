// 実行オプションの安全ゲート。既定は dry-run / publish=false / budget=0。未知の権限・未知のオプションは拒否（fail-closed）。
import { fail } from './errors.mjs';
import { deepFreeze } from './util.mjs';

/** このPRで許可する権限は、ローカル読取と、手動原稿ファイルのローカル書込のみ。 */
export const ALLOWED_PERMISSIONS = Object.freeze(['read-local', 'write-local-files']);
const KNOWN_KEYS = new Set(['dryRun', 'publish', 'budgetYen', 'permissions']);

export function resolveOptions(input = {}) {
  for (const key of Object.keys(input)) {
    if (!KNOWN_KEYS.has(key)) fail('UNKNOWN_OPTION', `未知のオプション: ${key}`);
  }
  const dryRun = input.dryRun ?? true;
  const publish = input.publish ?? false;
  const budgetYen = input.budgetYen ?? 0;
  const permissions = input.permissions ?? ['read-local'];
  if (typeof dryRun !== 'boolean') fail('INVALID_OPTION', 'dryRun は真偽値のみ');
  if (publish !== false) fail('PUBLISH_FORBIDDEN', 'このバージョンでは公開（publish）は常に禁止');
  if (budgetYen !== 0) fail('BUDGET_FORBIDDEN', '追加課金は禁止（budgetYen は 0 のみ）');
  if (!Array.isArray(permissions)) fail('INVALID_OPTION', 'permissions は配列');
  for (const p of permissions) {
    if (!ALLOWED_PERMISSIONS.includes(p)) fail('PERMISSION_DENIED', `未知または未許可の権限: ${String(p)}`, { allowed: ALLOWED_PERMISSIONS });
  }
  if (!dryRun && !permissions.includes('write-local-files')) {
    fail('PERMISSION_DENIED', 'dry-run 解除にはローカル書込権限（write-local-files）の明示が必要');
  }
  return deepFreeze({ dryRun, publish, budgetYen, permissions: [...permissions] });
}
