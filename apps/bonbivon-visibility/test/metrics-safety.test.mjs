import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTask } from '../../../scripts/ceo-agent/graph.mjs';
import { CHANNEL_CAPABILITIES } from '../src/channels.mjs';
import { buildJarvisTaskSpec, checkExistingAuth } from '../src/integrations.mjs';
import { buildUtm, compute, validateEvent } from '../src/metrics.mjs';
import { resolveOptions } from '../src/safety.mjs';

const ev = (date, type, extra = {}) => ({ date, type, ...extra });
const ALL = { reservation_click: true, tel_click: true, reservation_confirmed: true, visit: true, spend_yen: true, gross_profit_yen: true };

test('個人情報・未知の項目を含むイベントは拒否', () => {
  for (const bad of [{ name: '山田' }, { email: 'a@b.test' }, { phone: '0300000000' }, { ip: '1.2.3.4' }, { medium: 'a@b.test' }, { campaign: '山田太郎' }]) {
    assert.throws(() => validateEvent(ev('2026-11-01', 'tel_click', bad)), { code: 'PII_OR_UNKNOWN_FIELD' }, JSON.stringify(bad));
  }
  assert.throws(() => validateEvent(ev('2026-11-01', 'page_view')), { code: 'INVALID_EVENT' });
  assert.throws(() => validateEvent(ev('2026-11-01', 'spend_yen')), { code: 'INVALID_EVENT' });
});

test('クリック・電話・予約成立・来店を別指標として集計し、収集していない指標は null', () => {
  const asOf = '2026-11-29';
  const events = [ev('2026-11-20', 'reservation_click'), ev('2026-11-21', 'reservation_click'), ev('2026-11-21', 'tel_click'), ev('2026-11-22', 'reservation_confirmed'), ev('2026-11-22', 'visit'), ev('2026-11-22', 'spend_yen', { value: 12000 }), ev('2026-11-22', 'gross_profit_yen', { value: 7000 })];
  const r = compute(events, { asOf, collected: ALL });
  assert.deepEqual(r.current.counts, { reservation_click: 2, tel_click: 1, reservation_confirmed: 1, visit: 1 });
  assert.equal(r.current.avgSpendYen, 12000);
  assert.equal(r.current.grossProfitYen, 7000);
  assert.equal(r.current.clickToConfirmedRate, 0.5);
  const partial = compute(events, { asOf, collected: { reservation_click: true } });
  assert.equal(partial.current.counts.tel_click, null);
  assert.equal(partial.current.counts.visit, null);
  assert.equal(partial.current.avgSpendYen, null);
  assert.equal(partial.current.grossProfitYen, null);
  const zero = compute([], { asOf, collected: ALL });
  assert.equal(zero.current.counts.visit, 0); // 収集済みで0件は 0
  assert.equal(zero.current.avgSpendYen, null); // 来店0なら客単価は算出不能
  assert.equal(zero.current.clickToConfirmedRate, null);
});

test('28日基準: 直近28日と直前28日を比較。休業曜日は稼働日数で割る', () => {
  const asOf = '2026-11-29'; // 日曜。直近=11/02〜11/29、直前=10/05〜11/01
  const cur = Array.from({ length: 8 }, (_, i) => ev(`2026-11-${String(3 + i).padStart(2, '0')}`, 'visit'));
  const prev = Array.from({ length: 4 }, (_, i) => ev(`2026-10-${String(7 + i).padStart(2, '0')}`, 'visit'));
  const r = compute([...cur, ...prev, ev('2026-10-04', 'visit')], { asOf, collected: ALL, closedWeekdays: [1] }); // 10/04 は窓外
  assert.deepEqual([r.current.from, r.current.to, r.previous.from, r.previous.to], ['2026-11-02', '2026-11-29', '2026-10-05', '2026-11-01']);
  assert.equal(r.current.openDays, 24); // 月曜4日を除く
  assert.equal(r.current.counts.visit, 8);
  assert.equal(r.previous.counts.visit, 4);
  assert.ok(Math.abs(r.deltaPerOpenDay.visit - (8 / 24 - 4 / 24)) < 1e-9);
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
  for (const extra of [['--publish'], ['--budget', '1'], ['--permissions', 'gbp.write']]) {
    const r = cli('master-check', '--master', seed('store-master.seed.json'), ...extra);
    assert.equal(r.status, 2, extra.join(' '));
    assert.equal(r.stdout, '');
  }
});

test('CLI: 実データの種で承認前の項目は配信されず、未測定はnull', () => {
  const m = JSON.parse(cli('master-check', '--master', seed('store-master.seed.json')).stdout);
  assert.equal(m.delivery.fields.hours.value, null);
  assert.equal(m.delivery.fields.hours.status, 'conflict');
  assert.equal(m.delivery.fields.name.provisional, true);
  const v = JSON.parse(cli('visibility', '--master', seed('store-master.seed.json')).stdout);
  assert.equal(v.measured, false);
  assert.equal(v.overall.recommendRate, null);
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
