import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectDuplicates, diffAgainstMaster } from '../src/diff.mjs';
import { exportForAudit, exportForDelivery, resolveField, validateMaster, validateRecord } from '../src/master.mjs';
import { isDateOnly, isDateOrIso, isIsoUtc, normalizeAddress, normalizePhone } from '../src/util.mjs';
import { masterWithName, rec, verified } from './helpers.mjs';

test('verified には承認者が必須。承認者なしは拒否', () => {
  assert.throws(() => validateRecord(rec('name', 'x', { status: 'verified' })), { code: 'UNVERIFIED_APPROVAL' });
  assert.throws(() => validateRecord(rec('name', null, { status: 'verified', verifiedBy: 'o' })), { code: 'INVALID_RECORD' });
  assert.throws(() => validateRecord(rec('name', 'x', { verifiedBy: 'o' })), { code: 'INVALID_RECORD' });
});

test('未知の項目・不正なsource・不正な日時を拒否', () => {
  assert.throws(() => validateRecord(rec('seating', 'x')), { code: 'INVALID_RECORD' });
  assert.throws(() => validateRecord(rec('name', 'x', { source: 'http://insecure.test/' })), { code: 'INVALID_RECORD' });
  assert.throws(() => validateRecord(rec('name', 'x', { observedAt: '11/20' })), { code: 'INVALID_RECORD' });
});

test('同一レコードの重複登録を拒否', () => {
  const m = masterWithName([rec('genre', 'フレンチ'), rec('genre', 'フレンチ')]);
  assert.throws(() => validateMaster(m), { code: 'DUPLICATE_RECORD' });
});

test('営業時間・臨時休業・価格・予約URLは承認なしでは配信されない（候補値があっても null）', () => {
  const m = validateMaster(masterWithName([rec('hours', '11:00-22:00'), rec('priceRange', '5000円'), rec('reservationUrl', 'https://example.test/r'), rec('temporaryClosure', '12/31')]));
  const d = exportForDelivery(m).fields;
  for (const f of ['hours', 'priceRange', 'reservationUrl', 'temporaryClosure']) assert.deepEqual(d[f], { value: null, status: 'unverified' }, f);
  assert.equal(d.name.status, 'verified');
  // P1-5 候補値は配信用出力に一切含めない（非gated項目も null）。候補は監査用出力にだけ出る
  assert.deepEqual(d.phone, { value: null, status: 'unverified' });
  assert.ok(!JSON.stringify(exportForDelivery(m)).includes('0422-00-0000'));
  assert.equal(exportForDelivery(m).purpose, 'delivery');
  const audit = exportForAudit(m);
  assert.equal(audit.purpose, 'audit-only-not-for-delivery');
  assert.equal(audit.fields.phone.candidateValue, '0422-00-0000');
});

test('P1-5 承認済みの値と矛盾する新しい観測は、黙って通らず要再承認として配信を止める', () => {
  const m = validateMaster(masterWithName([verified('hours', '11:00-22:00', { observedAt: '2026-11-20' }), rec('hours', '12:00-21:00', { observedAt: '2026-11-25', source: 'https://example.test/new' }), rec('address', '東京都武蔵野市吉祥寺本町1-31-3', { observedAt: '2026-11-26', source: 'https://example.test/new2' })]));
  assert.equal(resolveField(m, 'hours').status, 'needs-reapproval');
  const d = exportForDelivery(m).fields;
  assert.deepEqual(d.hours, { value: null, status: 'needs-reapproval' }); // 重要情報の出力停止
  assert.deepEqual(d.address, { value: null, status: 'needs-reapproval' }); // 承認済み住所も止まる
  assert.equal(d.name.status, 'verified'); // 矛盾のない項目は影響を受けない
  const warnings = exportForAudit(m).warnings;
  assert.deepEqual(warnings.map((w) => w.field).sort(), ['address', 'hours']);
  assert.equal(warnings[0].code, 'NEEDS_REAPPROVAL');
  assert.equal(warnings.find((w) => w.field === 'hours').approvedValue, '11:00-22:00');
  // 承認より古い観測は影響しない。同じ値の再観測（表記ゆれ）も警告にしない
  const old = validateMaster(masterWithName([verified('hours', '11:00-22:00', { observedAt: '2026-11-20' }), rec('hours', '12:00-21:00', { observedAt: '2026-11-10', source: 'https://example.test/old' }), rec('address', '東京都武蔵野市吉祥寺本町２丁目１４番５号', { observedAt: '2026-11-26', source: 'https://example.test/same' })]));
  assert.equal(resolveField(old, 'hours').status, 'verified');
  assert.equal(resolveField(old, 'address').status, 'verified');
  // 再承認（新しい日付で verified）すれば解消
  const re = validateMaster(masterWithName([verified('hours', '11:00-22:00', { observedAt: '2026-11-20' }), rec('hours', '12:00-21:00', { observedAt: '2026-11-25', source: 'https://example.test/new' }), verified('hours', '12:00-21:00', { observedAt: '2026-11-27', source: 'https://example.test/new' })]));
  assert.equal(resolveField(re, 'hours').status, 'verified');
  assert.equal(resolveField(re, 'hours').value, '12:00-21:00');
  // 媒体差分でも「基準が矛盾中」として扱い、修正指示にしない
  const r = diffAgainstMaster(m, [{ medium: 'a', url: 'https://a.test/x', field: 'hours', value: '11:00-22:00', observedAt: '2026-11-29' }]);
  assert.equal(r.rows[0].status, 'master_conflict');
  assert.deepEqual(r.actionableFixes, []);
});

test('P1-5 暦日の検証を厳密に行う（存在しない日付・うるう年・時刻範囲）', () => {
  for (const bad of ['2026-02-30', '2026-13-01', '2026-00-10', '2025-02-29', '2026-04-31', '2026-1-1', '']) assert.equal(isDateOnly(bad), false, bad);
  for (const ok of ['2024-02-29', '2026-11-29', '2026-12-31']) assert.equal(isDateOnly(ok), true, ok);
  assert.equal(isIsoUtc('2026-11-29T24:00:00Z'), false);
  assert.equal(isIsoUtc('2026-11-29T23:59:60Z'), false);
  assert.equal(isIsoUtc('2026-02-30T01:00:00Z'), false);
  assert.equal(isIsoUtc('2026-11-29T23:59:59Z'), true);
  assert.equal(isDateOrIso('2026-02-30'), false);
  assert.throws(() => validateRecord(rec('name', 'x', { observedAt: '2026-02-30' })), { code: 'INVALID_RECORD' });
});

test('承認すれば配信できる。承認済み値が食い違う・最新判断がconflictなら fail-closed', () => {
  const ok = validateMaster(masterWithName([verified('hours', '11:00-22:00')]));
  assert.equal(exportForDelivery(ok).fields.hours.value, '11:00-22:00');
  const split = validateMaster(masterWithName([verified('hours', '11:00-22:00'), verified('hours', '12:00-21:00', { source: 'https://example.test/other' })]));
  assert.deepEqual(resolveField(split, 'hours').status, 'conflict');
  assert.equal(exportForDelivery(split).fields.hours.value, null);
  const later = validateMaster(masterWithName([verified('hours', '11:00-22:00'), rec('hours', null, { status: 'conflict', observedAt: '2026-11-25' })]));
  assert.equal(resolveField(later, 'hours').status, 'conflict');
});

test('表記ゆれの正規化（住所・電話）', () => {
  assert.equal(normalizeAddress('東京都武蔵野市吉祥寺本町２丁目１４番５号'), normalizeAddress('東京都武蔵野市吉祥寺本町2-14-5'));
  assert.equal(normalizeAddress('東京都武蔵野市吉祥寺本町2ー14ー5'), '東京都武蔵野市吉祥寺本町2-14-5');
  assert.equal(normalizePhone('+81 422-21-2936'), normalizePhone('0422（21）2936'));
});

test('媒体差分: 一致・不一致・欠落・基準なしを区別し、承認前の比較は修正指示にしない', () => {
  const m = validateMaster(masterWithName());
  const obs = (medium, field, value) => ({ medium, url: `https://${medium}.test/x`, field, value, observedAt: '2026-11-29' });
  const r = diffAgainstMaster(m, [obs('a', 'address', '東京都武蔵野市吉祥寺本町２丁目１４番５号'), obs('b', 'address', '東京都武蔵野市吉祥寺本町1-31-3'), obs('c', 'address', null), obs('d', 'hours', '11:00'), obs('e', 'phone', '0422-99-9999'), obs('f', 'name', 'Test Tei')]);
  const by = Object.fromEntries(r.rows.map((x) => [x.medium, x.status]));
  assert.deepEqual(by, { a: 'match', b: 'mismatch', c: 'missing', d: 'no_baseline', e: 'mismatch', f: 'match' });
  assert.deepEqual(r.actionableFixes.map((x) => x.medium), ['b']); // 住所は承認済み → 修正指示。電話は候補基準 → 指示にしない
});

test('重複検出: 同一媒体の複数掲載は重複、名称・電話が不明なものは判定不能として断定しない', () => {
  const m = validateMaster(masterWithName());
  const r = detectDuplicates(m, [
    { id: 't1', medium: 'tabelog', name: 'テスト亭' },
    { id: 't2', medium: 'tabelog', name: 'Test Tei' },
    { id: 'g1', medium: 'gmaps', name: 'テスト亭' },
    { id: 'o1', medium: 'tabelog', name: '別のお店', phone: '03-1111-2222' },
    { id: 'k1', medium: 'kaiten', name: null, phone: null },
    { id: 'k2', medium: 'kaiten', name: null, phone: null },
  ]);
  assert.deepEqual(r.duplicates, [{ medium: 'tabelog', ids: ['t1', 't2'], urls: [null, null] }]);
  assert.deepEqual(r.unverifiable.map((u) => u.id), ['k1', 'k2']);
});
