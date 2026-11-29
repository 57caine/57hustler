import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approve, clearFailure, dispatch, manualFileAdapter, newLedger } from '../src/dispatch.mjs';
import { checkSources, detectUnbackedClaims, findExpired, generateDraft } from '../src/drafts.mjs';
import { validateMaster } from '../src/master.mjs';
import { asset, masterWithName, rec, verified } from './helpers.mjs';

const master = validateMaster(masterWithName());
const NOW = '2026-11-30'; // 月曜 → 2026-W49
const gen = (over = {}) => generateDraft({ master, asset: asset(), channel: 'instagram', now: NOW, ...over });

test('下書きは店名・地域名を自然に含み、承認済み事実のみ。publish=false・未承認', () => {
  const d = gen();
  assert.match(d.body, /吉祥寺・テスト亭より/);
  assert.equal(d.publish, false);
  assert.equal(d.approval, null);
  assert.equal(d.status, 'draft');
  assert.deepEqual(d.facts.map((f) => f.field), ['name', 'address']);
  assert.deepEqual(checkSources(d, master), []);
  assert.equal(d.validUntil, '2026-12-14');
});

test('店名が未承認（候補）なら下書きを作らない', () => {
  const cand = validateMaster({ ...masterWithName(), records: [rec('name', 'テスト亭')] });
  assert.throws(() => generateDraft({ master: cand, asset: asset(), channel: 'gbp', now: NOW }), { code: 'NO_VERIFIED_FACTS' });
});

test('未承認素材（承認者・承認日なし）を拒否', () => {
  assert.throws(() => gen({ asset: asset({ approvedBy: '' }) }), { code: 'UNAPPROVED_ASSET' });
  assert.throws(() => gen({ asset: asset({ approvedAt: null }) }), { code: 'UNAPPROVED_ASSET' });
  assert.throws(() => gen({ asset: asset({ type: 'video' }) }), { code: 'INVALID_ASSET' });
});

test('誤情報の拒否: 未承認の営業時間・価格・予約URL・臨時休業・断定表現を本文に含めない', () => {
  for (const text of ['ランチは11:00から営業しています。', 'コースは5,000円です。', '予約はこちら https://example.test/r', '12月31日は臨時休業です。', '吉祥寺で最高のお店です。', '必ず満足いただけます。']) {
    assert.throws(() => gen({ asset: asset({ description: text }) }), { code: 'UNBACKED_CLAIM' }, text);
  }
  // 営業時間が承認済みなら、その項目は検出対象外
  const m = validateMaster(masterWithName([verified('hours', '11:00-22:00')]));
  assert.deepEqual(detectUnbackedClaims('営業時間は11:00-22:00です', m), []);
});

test('出典チェック: 事実が承認値と食い違えば失敗', () => {
  const d = gen();
  const tampered = { ...d, facts: [{ field: 'name', value: '別の店' }], body: d.body };
  assert.equal(checkSources(tampered, master).length, 1);
});

test('重複防止: ほぼ同じ内容は拒否、別内容は許可', () => {
  const first = gen();
  assert.throws(() => gen({ existingDrafts: [first], now: '2026-12-08' }), { code: 'DUPLICATE_DRAFT' });
  assert.doesNotThrow(() => gen({ existingDrafts: [first], now: '2026-12-08', asset: asset({ id: 'a2', description: '週末限定のデザートプレートをご用意しました。ぜひご覧ください。' }) }));
});

test('週3本の仮上限。翌週は再び作れる', () => {
  const mk = (n, at) => ({ ...gen({ asset: asset({ id: `x${n}`, description: `話題${n}番：${'あいうえお'.repeat(n)}と季節の盛り合わせ${n}` }), now: at }) });
  const week = [mk(1, '2026-11-30'), mk(2, '2026-12-01'), mk(3, '2026-12-02')];
  assert.throws(() => gen({ existingDrafts: week, now: '2026-12-03', asset: asset({ id: 'z', description: '全く別の紹介文を書きます。うどん蕎麦' }) }), { code: 'WEEKLY_CAP_REACHED' });
  assert.doesNotThrow(() => gen({ existingDrafts: week, now: '2026-12-07', asset: asset({ id: 'z', description: '全く別の紹介文を書きます。うどん蕎麦' }) }));
});

test('店名の詰め込みを拒否', () => {
  assert.throws(() => gen({ asset: asset({ description: 'テスト亭、テスト亭、テスト亭の料理です' }) }), { code: 'KEYWORD_STUFFING' });
});

test('期限切れ検出', () => {
  const d = gen();
  assert.deepEqual(findExpired([d], '2026-12-14'), []);
  assert.deepEqual(findExpired([d], '2026-12-15'), [{ id: d.id, validUntil: '2026-12-14' }]);
});

const live = { dryRun: false, permissions: ['read-local', 'write-local-files'] };

test('未承認の下書きは引き渡せない。承認後も既定はdry-runでファイルを書かない', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bonbi-'));
  const d = gen();
  const ctx = { options: live, ledger: newLedger(), adapter: manualFileAdapter(dir), master, now: NOW };
  await assert.rejects(dispatch(d, ctx), { code: 'UNAPPROVED' });
  const approved = approve(d, { approvedBy: 'owner-test', approvedAt: NOW });
  const dry = await dispatch(approved, { ...ctx, options: {} });
  assert.equal(dry.status, 'dry-run');
  assert.deepEqual(await readdir(dir), []);
});

test('承認済みなら手動原稿ファイルを1回だけ出力し、二重引渡しは拒否', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bonbi-'));
  const d = approve(gen(), { approvedBy: 'owner-test', approvedAt: NOW });
  const ctx = { options: live, ledger: newLedger(), adapter: manualFileAdapter(dir), master, now: NOW };
  assert.equal((await dispatch(d, ctx)).status, 'delivered');
  assert.equal(await readFile(join(dir, `${d.id}.md`), 'utf8'), `${d.body}\n`);
  await assert.rejects(dispatch(d, ctx), { code: 'ALREADY_DISPATCHED' });
});

test('失敗時は自動再送しない。人が解除するまで再実行をブロック', async () => {
  const d = approve(gen(), { approvedBy: 'owner-test', approvedAt: NOW });
  const ledger = newLedger();
  let calls = 0;
  const flaky = { name: 'flaky', async send() { calls++; throw new Error('timeout'); } };
  const ctx = { options: live, ledger, adapter: flaky, master, now: NOW };
  const r = await dispatch(d, ctx);
  assert.deepEqual([r.status, r.retry], ['failed', false]);
  await assert.rejects(dispatch(d, ctx), { code: 'RETRY_BLOCKED' });
  assert.equal(calls, 1);
  assert.throws(() => clearFailure(ledger, d.id, { by: '', reason: '' }), { code: 'INVALID_INPUT' });
  clearFailure(ledger, d.id, { by: 'owner-test', reason: '原因確認済み' });
  await dispatch(d, ctx);
  assert.equal(calls, 2);
});

test('期限切れ・マスター変更後の誤情報・publish=true は引渡し時に拒否', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bonbi-'));
  const d = approve(gen(), { approvedBy: 'owner-test', approvedAt: NOW });
  const base = { options: live, ledger: newLedger(), adapter: manualFileAdapter(dir), master, now: NOW };
  await assert.rejects(dispatch(d, { ...base, now: '2027-01-01' }), { code: 'EXPIRED' });
  const changed = validateMaster({ ...masterWithName(), records: [verified('name', '改名後の店', { observedAt: '2026-11-25' }), verified('address', '東京都武蔵野市吉祥寺本町2-14-5')] });
  await assert.rejects(dispatch(d, { ...base, master: changed }), { code: 'REVALIDATION_FAILED' });
  await assert.rejects(dispatch({ ...d, publish: true }, base), { code: 'PUBLISH_FORBIDDEN' });
  assert.deepEqual(await readdir(dir), []);
});

test('write権限なしで dry-run 解除は拒否', async () => {
  const d = approve(gen(), { approvedBy: 'owner-test', approvedAt: NOW });
  await assert.rejects(dispatch(d, { options: { dryRun: false }, ledger: newLedger(), adapter: manualFileAdapter('/nonexistent-denied'), master, now: NOW }), { code: 'PERMISSION_DENIED' });
});
