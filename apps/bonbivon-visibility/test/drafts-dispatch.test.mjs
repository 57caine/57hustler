import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approve, clearFailure, dispatch, manualFileAdapter } from '../src/dispatch.mjs';
import { fileLedger, newLedger } from '../src/ledger.mjs';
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
  // 営業時間が承認済みで、本文の時刻が承認値と一致すれば許可
  const m = validateMaster(masterWithName([verified('hours', '11:00-22:00')]));
  assert.deepEqual(detectUnbackedClaims('営業時間は11:00-22:00です', m), []);
});

test('P0-2 承認済みの項目でも、本文の値が承認値と違えば拒否（誤った価格・時刻・予約URL・電話・臨時休業）', () => {
  const m = validateMaster(masterWithName([verified('priceRange', 'コース 5,000円'), verified('hours', '11:00-22:00'), verified('reservationUrl', 'https://example.test/r'), verified('temporaryClosure', '12月31日は休業'), verified('phone', '0422-00-0000', { observedAt: '2026-11-21' })]));
  const bad = {
    priceRange: 'コースは9,000円です',
    hours: '営業は23:30までです',
    reservationUrl: 'ご予約は https://evil.example.test/r から',
    temporaryClosure: '1月1日は臨時休業です',
    phone: 'お電話は 03-1111-2222 まで',
  };
  for (const [field, text] of Object.entries(bad)) assert.ok(detectUnbackedClaims(text, m).some((c) => c.field === field), `${field}: ${text}`);
  // 承認値と一致する表現は通る（クエリ・www・表記ゆれは吸収）
  for (const ok of ['コースは5,000円です', '11:00から22:00まで営業', '予約は https://www.example.test/r?utm_source=gbp から', '電話 0422-00-0000', '12月31日は休業']) assert.deepEqual(detectUnbackedClaims(ok, m), [], ok);
  // 承認済みでないURL・電話は、gated項目でなくても本文に出せない
  assert.ok(detectUnbackedClaims('詳細は https://other.example.test/ へ', m).some((c) => c.field === 'reservationUrl'));
  const withSite = validateMaster(masterWithName([verified('officialUrl', 'https://shop.example.test/')]));
  assert.deepEqual(detectUnbackedClaims('公式サイト https://shop.example.test/ をご覧ください', withSite), []); // 承認済みの公式サイトは可
  assert.ok(detectUnbackedClaims('予約は https://shop.example.test/book', withSite).length === 1); // 未承認のパスは不可
  const noPhone = validateMaster(masterWithName());
  assert.ok(detectUnbackedClaims('電話 0422-00-0000', noPhone).some((c) => c.field === 'phone'));
  // 素材の自由文経由でも拒否される
  assert.throws(() => generateDraft({ master: m, asset: asset({ description: 'コースは9,000円です。' }), channel: 'gbp', now: NOW }), { code: 'UNBACKED_CLAIM' });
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


// ---- 引渡し（承認の内容結合・承認者許可リスト・永続台帳・排他） ----
const NOW_ISO = '2026-11-30T09:00:00Z';
const live = { dryRun: false, permissions: ['read-local', 'write-local-files'] };
const OWNER = 'owner-test';
const mkApproved = (d = gen(), over = {}) => approve(d, { approvedBy: OWNER, approvedAt: '2026-11-30T08:00:00Z', expiresAt: '2026-12-07', ...over });
const baseCtx = (dir, ledger = newLedger(), over = {}) => ({ options: live, ledger, adapter: manualFileAdapter(dir), master, assets: [asset()], allowedApprovers: [OWNER], now: NOW_ISO, ...over });

test('未承認の下書きは引き渡せない。承認後も既定はdry-runでファイルを書かない', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bonbi-'));
  const d = gen();
  await assert.rejects(dispatch(d, baseCtx(dir)), { code: 'UNAPPROVED' });
  const dry = await dispatch(mkApproved(d), baseCtx(dir, newLedger(), { options: {} }));
  assert.equal(dry.status, 'dry-run');
  assert.deepEqual(await readdir(dir), []);
});

test('承認済みなら手動原稿ファイルを1回だけ出力し、二重引渡しは拒否', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bonbi-'));
  const d = mkApproved();
  const ctx = baseCtx(dir);
  assert.equal((await dispatch(d, ctx)).status, 'delivered');
  assert.equal(await readFile(join(dir, `${d.id}.md`), 'utf8'), `${d.body}\n`);
  await assert.rejects(dispatch(d, ctx), { code: 'ALREADY_DISPATCHED' });
});

test('P0-1 承認は下書きの内容・承認者許可リスト・有効期限に結合される', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bonbi-'));
  const d = mkApproved();
  // 承認後に本文を1文字変えると失効（hash不一致）
  await assert.rejects(dispatch({ ...d, body: `${d.body}。` }, baseCtx(dir)), { code: 'APPROVAL_MISMATCH' });
  await assert.rejects(dispatch({ ...d, facts: [...d.facts, { field: 'genre', value: 'x' }] }, baseCtx(dir)), { code: 'APPROVAL_MISMATCH' });
  // 承認者が許可リストにない / 許可リスト自体がない
  await assert.rejects(dispatch(d, baseCtx(dir, newLedger(), { allowedApprovers: ['someone-else'] })), { code: 'APPROVER_NOT_ALLOWED' });
  await assert.rejects(dispatch(d, baseCtx(dir, newLedger(), { allowedApprovers: [] })), { code: 'NO_APPROVER_ALLOWLIST' });
  // 承認日時が未来 / 承認が失効
  await assert.rejects(dispatch(mkApproved(gen(), { approvedAt: '2026-12-01T00:00:00Z', expiresAt: '2026-12-07' }), baseCtx(dir)), { code: 'INVALID_APPROVAL' });
  await assert.rejects(dispatch(mkApproved(gen(), { expiresAt: '2026-11-30' }), baseCtx(dir, newLedger(), { now: '2026-12-01T00:00:00Z' })), { code: 'APPROVAL_EXPIRED' });
  // 他の下書きの承認を流用できない
  const other = gen({ asset: asset({ id: 'a9', description: '別の話題です。デザートの紹介。' }) });
  await assert.rejects(dispatch({ ...other, approval: d.approval }, baseCtx(dir, newLedger(), { assets: [asset({ id: 'a9', description: '別の話題です。デザートの紹介。' })] })), { code: 'APPROVAL_MISMATCH' });
  assert.deepEqual(await readdir(dir), []);
});

test('P0-1 素材は引渡し時に再検証される（承認取消し・内容変更・欠落）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bonbi-'));
  const d = mkApproved();
  await assert.rejects(dispatch(d, baseCtx(dir, newLedger(), { assets: [asset({ approvedBy: '' })] })), { code: 'UNAPPROVED_ASSET' });
  await assert.rejects(dispatch(d, baseCtx(dir, newLedger(), { assets: [asset({ description: '承認後に書き換えた説明です。' })] })), { code: 'ASSET_REVERIFY_FAILED' });
  await assert.rejects(dispatch(d, baseCtx(dir, newLedger(), { assets: [] })), { code: 'ASSET_REVERIFY_FAILED' });
});

test('P0-1 任意のアダプター（外部投稿など）は注入できない。手動ファイル出力のみ', async () => {
  const d = mkApproved();
  let called = 0;
  const evil = { name: 'manual-file', async send() { called++; return {}; } }; // 名前を偽装しても通らない
  await assert.rejects(dispatch(d, baseCtx('/nonexistent', newLedger(), { adapter: evil })), { code: 'ADAPTER_NOT_ALLOWED' });
  // 正規のアダプターを複製して send だけ差し替えても通らない
  await assert.rejects(dispatch(d, baseCtx('/nonexistent', newLedger(), { adapter: { ...manualFileAdapter('/x'), send: evil.send } })), { code: 'ADAPTER_NOT_ALLOWED' });
  await assert.rejects(dispatch(d, baseCtx('/nonexistent', newLedger(), { adapter: Object.create(manualFileAdapter('/x')) })), { code: 'ADAPTER_NOT_ALLOWED' });
  assert.equal(called, 0);
});

test('P0-1 台帳は永続し、プロセス（台帳インスタンス）が変わっても二重引渡し・失敗解除待ちが残る', async () => {
  const out = await mkdtemp(join(tmpdir(), 'bonbi-out-'));
  const out2 = await mkdtemp(join(tmpdir(), 'bonbi-out2-'));
  const ledgerDir = await mkdtemp(join(tmpdir(), 'bonbi-led-'));
  const d = mkApproved();
  assert.equal((await dispatch(d, baseCtx(out, fileLedger(ledgerDir)))).status, 'delivered');
  // 別プロセス相当（新しい台帳インスタンス）＋出力先を変えても二重引渡しできない
  await assert.rejects(dispatch(d, baseCtx(out2, fileLedger(ledgerDir))), { code: 'ALREADY_DISPATCHED' });
  assert.deepEqual(await readdir(out2), []);
  // 失敗の記録も永続し、再実行をブロック
  const ledgerDir2 = await mkdtemp(join(tmpdir(), 'bonbi-led-'));
  const blockerFile = join(await mkdtemp(join(tmpdir(), 'bonbi-f-')), 'file');
  await writeFile(blockerFile, 'x'); // ディレクトリではなくファイル → mkdir が失敗する（実際の書込み失敗）
  const failing = mkApproved(gen({ asset: asset({ id: 'f1', description: '失敗確認用の別内容です。' }) }));
  const fa = [asset({ id: 'f1', description: '失敗確認用の別内容です。' })];
  const r = await dispatch(failing, baseCtx(blockerFile, fileLedger(ledgerDir2), { assets: fa }));
  assert.deepEqual([r.status, r.retry], ['failed', false]);
  await assert.rejects(dispatch(failing, baseCtx(out, fileLedger(ledgerDir2), { assets: fa })), { code: 'RETRY_BLOCKED' });
  assert.equal((await fileLedger(ledgerDir2).get(`d-${failing.id}`)).state, 'failed');
  // 解除は解除者・理由・日時が必須で、監査ログに残り、その後は再実行できる
  await assert.rejects(clearFailure(fileLedger(ledgerDir2), failing.id, { by: '', reason: '', at: NOW_ISO }), { code: 'INVALID_INPUT' });
  await clearFailure(fileLedger(ledgerDir2), failing.id, { by: OWNER, reason: '原因確認済み', at: NOW_ISO });
  assert.match(await readFile(join(ledgerDir2, 'audit.jsonl'), 'utf8'), /failure-cleared/);
  assert.equal((await dispatch(failing, baseCtx(out, fileLedger(ledgerDir2), { assets: fa }))).status, 'delivered');
  await assert.rejects(clearFailure(fileLedger(ledgerDir2), 'deadbeefdeadbeef', { by: OWNER, reason: 'x', at: NOW_ISO }), { code: 'NOT_FAILED' });
});

test('P0-1 同時実行: 同じ下書きを同時に引き渡しても成功は1件だけ', async () => {
  const out = await mkdtemp(join(tmpdir(), 'bonbi-out-'));
  const ledgerDir = await mkdtemp(join(tmpdir(), 'bonbi-led-'));
  const d = mkApproved();
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => dispatch(d, baseCtx(out, fileLedger(ledgerDir)))));
  assert.equal(results.filter((x) => x.status === 'fulfilled' && x.value.status === 'delivered').length, 1);
  assert.equal(results.filter((x) => x.status === 'rejected' && x.reason.code === 'ALREADY_DISPATCHED').length, 7);
  assert.equal((await readdir(out)).length, 1);
});

test('P1-6 週3本の上限は台帳の引渡し履歴で保証される（同時実行・別インスタンスでも超えない）', async () => {
  const out = await mkdtemp(join(tmpdir(), 'bonbi-out-'));
  const ledgerDir = await mkdtemp(join(tmpdir(), 'bonbi-led-'));
  const items = Array.from({ length: 6 }, (_, n) => {
    const a = asset({ id: `c${n}`, description: `週上限の確認${n}。${'ある'.repeat(n + 1)}話題${n * 7}です。` });
    return { d: mkApproved(gen({ asset: a })), a };
  });
  const all = items.map((x) => x.a);
  const results = await Promise.allSettled(items.map((x) => dispatch(x.d, baseCtx(out, fileLedger(ledgerDir), { assets: all }))));
  assert.equal(results.filter((x) => x.status === 'fulfilled' && x.value.status === 'delivered').length, 3);
  assert.equal(results.filter((x) => x.status === 'rejected' && x.reason.code === 'WEEKLY_CAP_REACHED').length, 3);
  assert.equal((await readdir(out)).length, 3);
  // 上限で弾かれた下書きは台帳に残らず、翌週に再度引渡せる
  const next = items.find((x, i) => results[i].status === 'rejected');
  const nextWeek = '2026-12-07T09:00:00Z';
  const again = mkApproved(next.d, { approvedAt: '2026-12-07T08:00:00Z', expiresAt: '2026-12-14' });
  assert.equal((await dispatch({ ...again }, baseCtx(out, fileLedger(ledgerDir), { assets: all, now: nextWeek }))).status, 'delivered');
});

test('期限切れ・マスター変更後の誤情報・publish=true は引渡し時に拒否', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bonbi-'));
  const d = mkApproved();
  const base = baseCtx(dir);
  await assert.rejects(dispatch(d, { ...base, now: '2027-01-01T00:00:00Z' }), { code: 'APPROVAL_EXPIRED' });
  const longApproved = mkApproved(gen(), { expiresAt: '2027-12-31' });
  await assert.rejects(dispatch(longApproved, { ...base, now: '2027-01-01T00:00:00Z' }), { code: 'EXPIRED' });
  const changed = validateMaster({ ...masterWithName(), records: [verified('name', '改名後の店', { observedAt: '2026-11-25' }), verified('address', '東京都武蔵野市吉祥寺本町2-14-5')] });
  await assert.rejects(dispatch(d, { ...base, master: changed }), { code: 'REVALIDATION_FAILED' });
  await assert.rejects(dispatch({ ...d, publish: true }, base), { code: 'PUBLISH_FORBIDDEN' });
  assert.deepEqual(await readdir(dir), []);
});

test('write権限なしで dry-run 解除は拒否', async () => {
  await assert.rejects(dispatch(mkApproved(), baseCtx('/nonexistent-denied', newLedger(), { options: { dryRun: false } })), { code: 'PERMISSION_DENIED' });
});
