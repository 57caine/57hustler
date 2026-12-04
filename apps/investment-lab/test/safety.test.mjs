import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadInputs, main } from '../src/cli.mjs';
import { generateAll } from '../tools/generate-fixtures.mjs';
import { runBacktest } from '../src/backtest.mjs';
import { smaCrossStrategy } from '../src/strategy.mjs';
import { loadFixtureDataset, readFixtureText } from './helpers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const listJs = (dir) => readdirSync(join(root, dir)).filter((f) => f.endsWith('.mjs')).map((f) => join(root, dir, f));
const SRC = listJs('src');
const ALL_CODE = [...SRC, ...listJs('tools')];

test('実注文ゼロ: 通信・子プロセス・環境変数・動的実行・実時計・乱数の使用がソースに存在しない', () => {
  const forbidden = [
    [/from\s+'node:(http|https|http2|net|tls|dgram|dns|child_process|worker_threads|cluster|vm|inspector)'/, 'network/process module'],
    [/\bfetch\s*\(/, 'fetch'], [/XMLHttpRequest|WebSocket|EventSource/, 'browser network API'],
    [/process\.env/, 'environment variables'], [/\beval\s*\(|new\s+Function\s*\(/, 'dynamic code'],
    [/\brequire\s*\(/, 'require'], [/import\s*\(/, 'dynamic import'],
    [/Date\.now\s*\(|new\s+Date\s*\(\s*\)/, 'wall clock'], [/Math\.random\s*\(/, 'randomness'],
  ];
  for (const file of ALL_CODE) {
    const text = readFileSync(file, 'utf8').replace(/\/\/.*$/gm, ''); // コメント中の説明語は対象外
    for (const [re, label] of forbidden) assert.doesNotMatch(text, re, `${file}: ${label}`);
  }
});

test('実注文ゼロ: 依存ライブラリなし。コア(src)が使うNode標準モジュールは crypto のみ（CLIはfs/util/path/urlのみ）', () => {
  const importsOf = (file) => [...readFileSync(file, 'utf8').matchAll(/^import .*? from '([^']+)';/gm)].map((m) => m[1]);
  for (const file of SRC) {
    const bare = importsOf(file).filter((m) => !m.startsWith('.'));
    const allowed = file.endsWith('cli.mjs') ? ['node:fs', 'node:util'] : ['node:crypto'];
    for (const m of bare) assert.ok(allowed.includes(m), `${file} imports ${m}`);
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});

test('実注文ゼロ: 公開APIに、ブローカー接続・実注文・送信を示す名前の関数が存在しない', async () => {
  const names = [];
  for (const file of SRC) {
    const mod = await import(pathToFileURL(file).href);
    names.push(...Object.keys(mod));
  }
  assert.ok(names.length > 20);
  const bad = names.filter((n) => /broker|live|real(order|trade|money)|connect|placeOrder|sendOrder|transmit|execute(Order|Trade)|account(Login|Id)/i.test(n));
  assert.deepEqual(bad, []);
});

test('ネットワーク遮断下でも全工程が動く（fetchを差し替えて呼ばれたら失敗させる）', () => {
  const original = globalThis.fetch;
  let called = 0;
  globalThis.fetch = () => { called += 1; throw new Error('network must not be used'); };
  try {
    const { calendar, config, dataset } = loadFixtureDataset('us');
    const r = runBacktest({ dataset, calendar, config, strategy: smaCrossStrategy({ fast: 5, slow: 20 }) });
    assert.equal(r.meta.market, 'US_EQUITY');
    assert.equal(called, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('fixture: コミット済みCSVは生成ツールの出力と完全一致し、全行が FIXTURE ラベル付き', () => {
  for (const [file, csv] of Object.entries(generateAll())) {
    assert.equal(readFixtureText(file), csv, `${file} must be reproducible from tools/generate-fixtures.mjs`);
    const rows = csv.trim().split('\n').slice(1);
    assert.ok(rows.length > 200);
    assert.ok(rows.every((r) => r.split(',')[10].startsWith('FIXTURE:')));
  }
});

test('fixture: JP/US 両市場の一通りの検証・バックテストが通り、レポートが fixture_only と明記する', () => {
  for (const kind of ['jp', 'us']) {
    const { calendar, config, dataset } = loadFixtureDataset(kind);
    assert.equal(dataset.ok, true, kind);
    assert.deepEqual(dataset.issues.filter((i) => i.severity === 'error'), []);
    const r = runBacktest({ dataset, calendar, config, strategy: smaCrossStrategy({ fast: 5, slow: 20 }) });
    assert.equal(r.meta.evidenceLevel, 'fixture_only');
    assert.equal(r.performance.initialCashMinor, 10_000_000);
    assert.ok(r.performance.trades > 0, kind);
    assert.ok(r.performance.costs.totalMinor > 0);
    assert.equal(r.rejections.filter((x) => x.stage === 'submit' && x.reasons.some((y) => y.code === 'STALE_DATA')).length, 0);
  }
});

test('fixture: 2024年のDST/大型連休をまたいでも、判断・約定が営業日のみで行われる', () => {
  const { calendar, config, dataset } = loadFixtureDataset('us');
  const r = runBacktest({ dataset, calendar, config, strategy: smaCrossStrategy({ fast: 3, slow: 10 }) });
  assert.ok(r.fills.length > 0);
  for (const f of r.fills) assert.equal(calendar.isTradingDay(f.date), true, f.date);
  assert.equal(r.fills.some((f) => ['2024-11-28', '2024-12-25', '2024-07-04'].includes(f.date)), false);
});

test('CLI: ローカルファイルだけで動き、--out へ詳細レポートを書き出す。不正データは検出される', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lab-'));
  const out = join(dir, 'report.json');
  const fx = (f) => join(root, 'fixtures', f);
  main(['backtest', '--bars', fx('jp_bars.csv'), '--meta', fx('jp_bars.meta.json'), '--calendar', fx('calendar_jp_2024.json'), '--config', fx('config_jp.json'), '--strategy', 'sma_cross', '--fast', '5', '--slow', '20', '--out', out]);
  const report = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(report.meta.evidenceLevel, 'fixture_only');
  assert.ok(report.auditEvents.length > 100);

  const broken = join(dir, 'broken.csv');
  writeFileSync(broken, readFixtureText('jp_bars.csv').replace(/^(FIXJP,[^\n]*?,)\d+(,\d+,\d+,\d+,\d+,FIXTURE)/m, '$1NaN$2'));
  const inputs = loadInputs({ bars: broken, meta: fx('jp_bars.meta.json'), calendar: fx('calendar_jp_2024.json'), config: fx('config_jp.json') });
  assert.equal(inputs.dataset.ok, false);
  assert.throws(() => main(['backtest', '--bars', fx('jp_bars.csv')]), /--meta is required/);
  assert.throws(() => main(['frobnicate', '--bars', fx('jp_bars.csv'), '--meta', fx('jp_bars.meta.json'), '--calendar', fx('calendar_jp_2024.json'), '--config', fx('config_jp.json')]), /usage/);
});
