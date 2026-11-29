// 隔離E2E: 実際に別プロセスを起動して、台帳の排他・失敗の持ち越し・承認結合を確認する（ネットワーク・外部API・課金なし。一時ディレクトリのみ使用）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asset, masterWithName } from './helpers.mjs';

const CLI = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const run = (...args) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stdout, stderr, json: () => JSON.parse(stdout || stderr) }));
  });

const NOW = '2026-11-30T09:00:00Z';

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'bonbi-e2e-'));
  const f = (n) => join(dir, n);
  await writeFile(f('master.json'), JSON.stringify(masterWithName()));
  await writeFile(f('asset.json'), JSON.stringify(asset()));
  const base = ['--master', f('master.json'), '--asset', f('asset.json'), '--channel', 'instagram', '--now', NOW];
  const gen = await run('drafts', ...base);
  assert.equal(gen.status, 0, gen.stderr);
  await writeFile(f('draft.json'), JSON.stringify(gen.json().draft));
  const ap = await run('approve', '--draft', f('draft.json'), '--approved-by', 'owner-test', '--approved-at', '2026-11-30T08:00:00Z', '--expires-at', '2026-12-07');
  assert.equal(ap.status, 0, ap.stderr);
  await writeFile(f('approval.json'), JSON.stringify(ap.json()));
  const live = (out, ledger = f('ledger'), approvers = 'owner-test') => [...base, '--out', out, '--no-dry-run', '--permissions', 'read-local,write-local-files', '--ledger', ledger, '--approval', f('approval.json'), '--approvers', approvers];
  return { dir, f, base, live, draft: gen.json().draft };
}

test('E2E: 6プロセスが同時に同じ下書きを引き渡しても成功は1つ。出力先を変えても二重化しない', async () => {
  const { f, live } = await setup();
  const outs = Array.from({ length: 6 }, (_, i) => f(`out${i}`));
  const results = await Promise.all(outs.map((o) => run('drafts', ...live(o))));
  const ok = results.filter((r) => r.status === 0 && r.json().delivery.status === 'delivered');
  assert.equal(ok.length, 1, results.map((r) => r.stdout || r.stderr).join('\n'));
  assert.equal(results.filter((r) => r.status === 2 && r.json().error.code === 'ALREADY_DISPATCHED').length, 5);
  let files = 0;
  for (const o of outs) files += await readdir(o).then((x) => x.length, () => 0);
  assert.equal(files, 1);
  // 後から別出力先で再実行しても拒否される（プロセスが終わっても台帳が残る）
  const again = await run('drafts', ...live(f('late')));
  assert.equal(again.status, 2);
  assert.equal(again.json().error.code, 'ALREADY_DISPATCHED');
  const list = (await run('ledger-list', '--ledger', f('ledger'))).json();
  assert.equal(list.entries.filter((e) => e.key.startsWith('d-') && e.value.state === 'delivered').length, 1);
  assert.equal(list.entries.filter((e) => e.key.startsWith('w-')).length, 1); // 週スロットも1つだけ消費
});

test('E2E: 失敗は別プロセスでも再実行をブロックし、解除は監査ログに残る。承認者・承認の結合も別プロセスで拒否される', async () => {
  const { f, live, draft } = await setup();
  const blocker = f('blocker');
  await writeFile(blocker, 'x'); // 出力先がファイル → 書込み失敗
  const failed = await run('drafts', ...live(blocker));
  assert.equal(failed.status, 0);
  assert.equal(failed.json().delivery.status, 'failed');
  assert.equal(failed.json().delivery.retry, false);
  const blockedRun = await run('drafts', ...live(f('good')));
  assert.equal(blockedRun.status, 2);
  assert.equal(blockedRun.json().error.code, 'RETRY_BLOCKED');
  // 解除には解除者・理由・日時が必要
  assert.equal((await run('ledger-clear', '--ledger', f('ledger'), '--id', draft.id, '--by', 'owner-test', '--reason', '原因確認', '--at', 'invalid')).status, 2);
  const cleared = await run('ledger-clear', '--ledger', f('ledger'), '--id', draft.id, '--by', 'owner-test', '--reason', '出力先を修正', '--at', NOW);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.match(await readFile(f('ledger/audit.jsonl'), 'utf8'), /failure-cleared/);
  // 承認者が許可リストにいない場合は別の台帳でも拒否
  const wrong = await run('drafts', ...live(f('good2'), f('ledger2'), 'someone-else'));
  assert.equal(wrong.json().error.code, 'APPROVER_NOT_ALLOWED');
  // 承認後に素材（=本文）が変わると、承認は結合しているので失効する
  await writeFile(f('asset.json'), JSON.stringify(asset({ description: '承認後に差し替えた別の文面です。' })));
  const changed = await run('drafts', ...live(f('good3'), f('ledger3')));
  assert.equal(changed.status, 2);
  assert.equal(changed.json().error.code, 'APPROVAL_MISMATCH');
  assert.deepEqual(await readdir(f('good3')).catch(() => []), []);
  // 解除後の再実行は成功する（元の素材に戻して）
  await writeFile(f('asset.json'), JSON.stringify(asset()));
  const retried = await run('drafts', ...live(f('good')));
  assert.equal(retried.json().delivery.status, 'delivered');
});

test('E2E: 既定はdry-runで台帳にも出力先にも何も書かない。自己申告の承認フラグは存在しない', async () => {
  const { f, base } = await setup();
  const dry = await run('drafts', ...base, '--out', f('dry-out'), '--ledger', f('dry-ledger'), '--approval', f('approval.json'), '--approvers', 'owner-test');
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.json().delivery.status, 'dry-run');
  assert.deepEqual(await readdir(f('dry-out')).catch(() => []), []);
  assert.deepEqual(await readdir(f('dry-ledger')).catch(() => []), []);
  const selfApprove = await run('drafts', ...base, '--out', f('o'), '--approved-by', 'me');
  assert.equal(selfApprove.status, 2);
  assert.match(selfApprove.stderr, /使えないフラグ/);
  assert.equal((await run('drafts', ...base, '--out', f('o'))).status, 2); // --ledger / --approval なし
});
