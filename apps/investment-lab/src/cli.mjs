#!/usr/bin/env node
// ローカルCLI（手動試験用）。ローカルファイルの読み取りと、指定された --out への書き込みのみ。
// ネットワーク通信・環境変数・子プロセスは使わない。
//
//   node src/cli.mjs validate-data --bars B.csv --meta M.json --calendar C.json --config G.json
//   node src/cli.mjs backtest      --bars B.csv --meta M.json --calendar C.json --config G.json
//        [--strategy sma_cross --fast 5 --slow 20] [--actions A.json] [--universe U.json --window-to YYYY-MM-DD] [--out report.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createCalendar } from './calendar.mjs';
import { validateConfig } from './config.mjs';
import { buildDataset, parseBarsCsv, validateCorporateActions } from './data.mjs';
import { runBacktest } from './backtest.mjs';
import { createStrategy } from './strategy.mjs';

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

export function loadInputs(values) {
  for (const k of ['bars', 'meta', 'calendar', 'config']) {
    if (!values[k]) throw new Error(`--${k} is required`);
  }
  const calendar = createCalendar(readJson(values.calendar));
  const config = validateConfig(readJson(values.config));
  const corporateActions = values.actions ? validateCorporateActions(readJson(values.actions)) : [];
  const dataset = buildDataset({
    rows: parseBarsCsv(readFileSync(values.bars, 'utf8')),
    meta: readJson(values.meta), calendar, config, corporateActions,
  });
  const universe = values.universe ? readJson(values.universe) : null;
  return { calendar, config, corporateActions, dataset, universe };
}

export function main(argv) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      bars: { type: 'string' }, meta: { type: 'string' }, calendar: { type: 'string' }, config: { type: 'string' },
      actions: { type: 'string' }, universe: { type: 'string' }, 'window-to': { type: 'string' }, out: { type: 'string' },
      strategy: { type: 'string', default: 'sma_cross' },
      fast: { type: 'string', default: '5' }, slow: { type: 'string', default: '20' },
    },
  });
  const [command] = positionals;
  const inputs = loadInputs(values);
  let output;

  if (command === 'validate-data') {
    output = { ok: inputs.dataset.ok, issues: inputs.dataset.issues, provenance: inputs.dataset.provenance, barCount: inputs.dataset.bars.length };
    process.exitCode = inputs.dataset.ok ? 0 : 1;
  } else if (command === 'backtest') {
    const params = values.strategy === 'sma_cross' ? { fast: Number(values.fast), slow: Number(values.slow) } : {};
    const report = runBacktest({
      dataset: inputs.dataset, calendar: inputs.calendar, config: inputs.config,
      strategy: createStrategy(values.strategy, params),
      corporateActions: inputs.corporateActions, universe: inputs.universe, windowTo: values['window-to'] ?? null,
    });
    const compact = { ...report };
    delete compact.auditEvents; // 標準出力には要約のみ。監査イベント全件は --out 指定時のみ書き出す
    output = values.out ? report : compact;
  } else {
    throw new Error('usage: cli.mjs <validate-data|backtest> --bars ... --meta ... --calendar ... --config ...');
  }

  const json = JSON.stringify(output, null, 2);
  if (values.out) writeFileSync(values.out, `${json}\n`);
  process.stdout.write(`${values.out ? JSON.stringify({ wrote: values.out, headline: output.performance ?? output.ok }) : json}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 2;
  }
}
