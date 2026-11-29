import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTask } from '../../../scripts/ceo-agent/graph.mjs';
import { CHANNEL_CAPABILITIES } from '../src/channels.mjs';
import { buildJarvisTaskSpec, checkExistingAuth } from '../src/integrations.mjs';
import { buildUtm, compute, validateEvent } from '../src/metrics.mjs';
import { resolveOptions } from '../src/safety.mjs';

let seq = 0;
const ev = (date, type, extra = {}) => ({ id: `e${++seq}`, date, type, ...extra });
const range = (from = '2026-10-01', to = '2026-11-29', source = 'ga4') => ({ from, to, source });
const ALL = Object.fromEntries(['reservation_click', 'tel_click', 'reservation_confirmed', 'visit', 'spend_yen', 'gross_profit_yen'].map((t) => [t, range()]));

test('個人情報・未知の項目を含むイベントは拒否', () => {
  for (const bad of [{ name: '山田' }, { email: 'a@b.test' }, { phone: '0300000000' }, { ip: '1.2.3.4' }, { medium: 'a@b.test' }, { campaign: '山田太郎' }]) {
    assert.throws(() => validateEvent(ev('2026-11-01', 'tel_click', bad)), { code: 'PII_OR_UNKNOWN_FIELD' }, JSON.stringify(bad));
  }
  assert.throws(() => validateEvent(ev('2026-11-01', 'page_view')), { code: 'INVALID_EVENT' });
  assert.throws(() => validateEvent(ev('2026-11-01', 'spend_yen')), { code: 'INVALID_EVENT' });
  assert.throws(() => validateEvent({ id: 'yamada@example.test', date: '2026-11-01', type: 'tel_click' }), { code: 'INVALID_EVENT' }); // idにメールアドレスは入れられない
});

test('クリック・電話・予約成立・来店を別指標として集計し、収集していない指標は null', () => {
  const asOf = '2026-11-29';
  const events = [ev('2026-11-20', 'reservation_click'), ev('2026-11-21', 'reservation_click'), ev('2026-11-21', 'tel_click'), ev('2026-11-22', 'reservation_confirmed'), ev('2026-11-22', 'visit', { partySize: 2 }), ev('2026-11-22', 'spend_yen', { value: 12000 }), ev('2026-11-22', 'gross_profit_yen', { value: 7000 })];
  const r = compute(events, { asOf, collected: ALL });
  assert.deepEqual(r.current.counts, { reservation_click: 2, tel_click: 1, reservation_confirmed: 1, visit: 1 });
  assert.equal(r.current.avgSpendPerGroupYen, 12000);
  assert.equal(r.current.avgSpendPerGuestYen, 6000);
  assert.equal(r.current.visitGuests, 2);
  assert.equal(r.current.grossProfitYen, 7000);
  assert.equal(r.current.confirmedToClickRatio, 0.5);
  assert.ok(!('clickToConfirmedRate' in r.current)); // コンバージョン率とは呼ばない
  assert.match(r.caveat, /コンバージョン率ではない/);
  const partial = compute(events, { asOf, collected: { reservation_click: range() } });
  assert.equal(partial.current.counts.tel_click, null);
  assert.equal(partial.current.counts.visit, null);
  assert.equal(partial.current.avgSpendPerGroupYen, null);
  assert.equal(partial.current.grossProfitYen, null);
  const zero = compute([], { asOf, collected: ALL });
  assert.equal(zero.current.counts.visit, 0); // 取得範囲が窓を覆い、0件なら 0
  assert.equal(zero.current.avgSpendPerGroupYen, null); // 会計0件なら客単価は算出不能
  assert.equal(zero.current.confirmedToClickRatio, null);
});

test('P1-4 取得範囲が集計窓を覆わない指標は 0 ではなく null（部分取得を0と誤認しない）', () => {
  const asOf = '2026-11-29'; // 直近=11/02〜11/29、直前=10/05〜11/01
  const events = [ev('2026-10-10', 'reservation_click'), ev('2026-11-10', 'reservation_click')];
  const r = compute(events, { asOf, collected: { ...ALL, reservation_click: range('2026-11-05', '2026-11-29', 'ga4') } }); // 11/05から取得 → 直近窓(11/02〜)の先頭3日が欠測
  assert.equal(r.current.coverage.reservation_click, 'partial');
  assert.equal(r.current.counts.reservation_click, null);
  assert.equal(r.previous.coverage.reservation_click, 'none');
  assert.equal(r.previous.counts.reservation_click, null);
  assert.equal(r.deltaPerOpenDay.reservation_click, null);
  const full = compute(events, { asOf, collected: ALL });
  assert.equal(full.current.coverage.reservation_click, 'full');
  assert.equal(full.current.counts.reservation_click, 1);
  assert.equal(full.previous.counts.reservation_click, 1);
  // 取得範囲・取得元の宣言が不正なら拒否（真偽値など旧形式も受け付けない）
  assert.throws(() => compute([], { asOf, collected: { visit: true } }), { code: 'INVALID_INPUT' });
  assert.throws(() => compute([], { asOf, collected: { visit: { from: '2026-11-10', to: '2026-11-01', source: 'x' } } }), { code: 'INVALID_INPUT' });
  assert.throws(() => compute([], { asOf, collected: { visit: { from: '2026-02-30', to: '2026-11-01', source: 'x' } } }), { code: 'INVALID_INPUT' });
  assert.throws(() => compute([], { asOf, collected: { visit: { from: '2026-10-01', to: '2026-11-29' } } }), { code: 'INVALID_INPUT' }); // 取得元なし
  assert.throws(() => compute([], { asOf, collected: { page_view: range() } }), { code: 'INVALID_INPUT' });
});

test('P1-4 重複イベントID・不正日付・休業日の来店・不正な人数を検証する', () => {
  const asOf = '2026-11-29';
  const dup = [{ id: 'same', date: '2026-11-20', type: 'visit' }, { id: 'same', date: '2026-11-21', type: 'visit' }];
  assert.throws(() => compute(dup, { asOf, collected: ALL }), { code: 'DUPLICATE_EVENT_ID' });
  assert.throws(() => compute([ev('2026-02-30', 'visit')], { asOf, collected: ALL }), { code: 'INVALID_EVENT' });
  assert.throws(() => compute([], { asOf: '2026-13-01', collected: ALL }), { code: 'INVALID_INPUT' });
  assert.throws(() => compute([ev('2026-11-23', 'visit')], { asOf, collected: ALL, closedWeekdays: [1] }), { code: 'EVENT_ON_CLOSED_DAY' }); // 11/23は月曜
  assert.throws(() => compute([ev('2026-11-20', 'visit')], { asOf, collected: ALL, closedDates: ['2026-11-20'] }), { code: 'EVENT_ON_CLOSED_DAY' });
  assert.throws(() => compute([], { asOf, collected: ALL, closedDates: ['2026-02-30'] }), { code: 'INVALID_INPUT' });
  assert.throws(() => compute([ev('2026-11-20', 'visit', { partySize: 0 })], { asOf, collected: ALL }), { code: 'INVALID_EVENT' });
  assert.throws(() => compute([ev('2026-11-20', 'tel_click', { partySize: 2 })], { asOf, collected: ALL }), { code: 'INVALID_EVENT' });
  assert.throws(() => compute([ev('2026-11-20', 'spend_yen', { value: -1 })], { asOf, collected: ALL }), { code: 'INVALID_EVENT' });
  // 休業日（臨時休業の日付）は稼働日から除かれる
  const r = compute([], { asOf, collected: ALL, closedWeekdays: [1], closedDates: ['2026-11-04'] });
  assert.equal(r.current.openDays, 24 - 1); // 月曜4日＋火曜の11/04（月曜ではない）
});

test('P1-4 来店は組数、人数は partySize が全件ある場合のみ。1人当たり客単価は会計件数=来店件数のときだけ', () => {
  const asOf = '2026-11-29';
  const a = compute([ev('2026-11-10', 'visit', { partySize: 2 }), ev('2026-11-11', 'visit'), ev('2026-11-10', 'spend_yen', { value: 10000 }), ev('2026-11-11', 'spend_yen', { value: 4000 })], { asOf, collected: ALL });
  assert.equal(a.current.visitGroups, 2);
  assert.equal(a.current.visitGuests, null); // 人数が欠けた来店がある
  assert.equal(a.current.avgSpendPerGroupYen, 7000);
  assert.equal(a.current.avgSpendPerGuestYen, null);
  const b = compute([ev('2026-11-10', 'visit', { partySize: 2 }), ev('2026-11-11', 'visit', { partySize: 1 }), ev('2026-11-10', 'spend_yen', { value: 9000 })], { asOf, collected: ALL });
  assert.equal(b.current.visitGuests, 3);
  assert.equal(b.current.avgSpendPerGuestYen, null); // 会計1件・来店2件 → 1人当たりは算出しない
});

test('28日基準: 直近28日と直前28日を比較。休業曜日は稼働日数で割る', () => {
  const asOf = '2026-11-29'; // 日曜。直近=11/02〜11/29、直前=10/05〜11/01
  const cur = Array.from({ length: 8 }, (_, i) => ev(`2026-11-${String(3 + i).padStart(2, '0')}`, 'visit')).filter((e) => e.date !== '2026-11-09'); // 月曜(11/09)は休業
  const prev = Array.from({ length: 4 }, (_, i) => ev(`2026-10-${String(7 + i).padStart(2, '0')}`, 'visit'));
  const r = compute([...cur, ...prev, ev('2026-10-04', 'visit')], { asOf, collected: ALL, closedWeekdays: [1] }); // 10/04 は窓外
  assert.deepEqual([r.current.from, r.current.to, r.previous.from, r.previous.to], ['2026-11-02', '2026-11-29', '2026-10-05', '2026-11-01']);
  assert.equal(r.current.openDays, 24); // 月曜4日を除く
  assert.equal(r.current.counts.visit, 7);
  assert.equal(r.previous.counts.visit, 4);
  assert.ok(Math.abs(r.deltaPerOpenDay.visit - (7 / 24 - 4 / 24)) < 1e-9);
});

test('UTM: 英小文字のみ許可、未承認の予約URL(null)は null のまま', () => {
  assert.equal(buildUtm(null, { source: 'gbp', medium: 'post', campaign: 'w49' }), null);
  assert.equal(buildUtm('https://example.test/r', { source: 'gbp', medium: 'post', campaign: 'w49' }), 'https://example.test/r?utm_source=gbp&utm_medium=post&utm_campaign=w49');
  assert.throws(() => buildUtm('http://example.test/r', { source: 'gbp', medium: 'post', campaign: 'w49' }), { code: 'INVALID_URL' });
  assert.throws(() => buildUtm('https://example.test/r', { source: 'GBP', medium: 'post', campaign: 'w49' }), { code: 'INVALID_UTM' });
});

test('安全ゲート: 既定は dry-run / publish=false / budget=0。未知の権限・オプション・公開・課金は拒否', () => {
  assert.deepEqual(resolveOptions(), { dryRun: true, publish: false, budgetYen: 0, permissions: ['read-local'] });
  assert.throws(() => resolveOptions({ publish: true }), { code: 'PUBLISH_FORBIDDEN' });
  assert.throws(() => resolveOptions({ publish: 'false' }), { code: 'PUBLISH_FORBIDDEN' });
  assert.throws(() => resolveOptions({ budgetYen: 1 }), { code: 'BUDGET_FORBIDDEN' });
  for (const p of ['gbp.write', 'instagram.publish', 'network', 'ga4.read']) assert.throws(() => resolveOptions({ permissions: [p] }), { code: 'PERMISSION_DENIED' }, p);
  assert.throws(() => resolveOptions({ autoPost: true }), { code: 'UNKNOWN_OPTION' });
  assert.throws(() => resolveOptions({ dryRun: 'no' }), { code: 'INVALID_OPTION' });
  assert.throws(() => resolveOptions().permissions.push('x'));
});

const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), ...args], { encoding: 'utf8' });
const seed = (f) => fileURLToPath(new URL(`../data/${f}`, import.meta.url));

test('CLI: --publish・--budget・未知の権限は終了コード2で拒否', () => {
  const dummy = ['--master', seed('store-master.seed.json'), '--asset', seed('store-master.seed.json'), '--channel', 'instagram', '--now', '2026-11-30'];
  for (const extra of [['--publish'], ['--budget', '1'], ['--budget', '1.5'], ['--permissions', 'gbp.write']]) {
    const r = cli('drafts', ...dummy, ...extra);
    assert.equal(r.status, 2, extra.join(' '));
    assert.equal(r.stdout, '');
  }
});

test('P1-6 CLI: 未知フラグ・重複フラグ・値なし・NaN・範囲外・他コマンド用フラグを拒否（終了コード2）', () => {
  const m = ['--master', seed('store-master.seed.json')];
  const bad = [
    ['master-check', ...m, '--unknown', 'x'],
    ['master-check', ...m, '--master', seed('store-master.seed.json')], // 重複
    ['master-check', ...m, '--publish'], // master-check には安全フラグ自体が無い
    ['visibility', ...m, '--min-runs', 'abc'],
    ['visibility', ...m, '--min-runs', '0'],
    ['visibility', ...m, '--min-runs', '1.5'],
    ['visibility', ...m, '--min-runs', 'NaN'],
    ['visibility-protocol', '--models', 'a', '--runs', '-1'],
    ['visibility-protocol', '--models'], // 値なし
    ['drafts', ...m, '--permissions'], // permissions に値なし
    ['drafts', ...m, '--permissions', ''],
    ['drafts', ...m, '--no-dry-run', '--no-dry-run'],
    ['metrics', '--events', 'x', '--collected', 'y', '--as-of', '2026-11-29', '--closed-weekdays', '1,9'],
    ['metrics', '--events', 'x', '--collected', 'y', '--as-of', '2026-11-29', '--closed-weekdays', 'a'],
    ['no-such-command'],
    [],
  ];
  for (const args of bad) {
    const r = cli(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
    assert.match(r.stderr, /INVALID_ARGS|PUBLISH|PERMISSION|BUDGET/, args.join(' '));
  }
});

test('CLI: 実データの種で承認前の項目は配信されず、未測定はnull', () => {
  const m = JSON.parse(cli('master-check', '--master', seed('store-master.seed.json')).stdout);
  assert.equal(m.delivery.fields.hours.value, null);
  assert.equal(m.delivery.fields.hours.status, 'conflict');
  assert.deepEqual(m.delivery.fields.name, { value: null, status: 'unverified' }); // 候補は配信用に出ない
  assert.equal(m.audit.fields.name.candidateValue, 'ル・ボン・ヴィボン'); // 監査用には出る
  assert.ok(!JSON.stringify(m.delivery).includes('ヴィボン'));
  const v = JSON.parse(cli('visibility', '--master', seed('store-master.seed.json')).stdout);
  assert.equal(v.measured, false);
  assert.equal(v.overall.recommendRateObserved, null);
  assert.equal(v.coverage.status, 'no-data');
});

test('既存JARVIS(scripts/ceo-agent/graph.mjs)の契約として有効なタスク仕様を出力できる', () => {
  const state = createTask(buildJarvisTaskSpec({ checkedAt: '2026-11-29T00:00:00Z' }));
  assert.equal(state.status, 'queued');
  assert.equal(state.spec.approval, 'final');
});

test('既存の無料認証は有無のみ返し値を出さない。チャネルは未接続', () => {
  const r = checkExistingAuth({ GA4_SERVICE_ACCOUNT_KEY: 'secret-value' });
  assert.equal(r.ga4ServiceAccount, 'present');
  assert.ok(!JSON.stringify(r).includes('secret-value'));
  assert.equal(checkExistingAuth({}).ga4ServiceAccount, 'absent');
  assert.equal(CHANNEL_CAPABILITIES.connected, false);
});
