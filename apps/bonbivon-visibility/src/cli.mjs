#!/usr/bin/env node
// 使い方は README.md を参照。すべてローカルのJSON/HTMLを読むだけで、ネットワーク接続・外部投稿・課金は行わない。
import { readFile } from 'node:fs/promises';
import { aggregate, buildProtocol } from './ai-visibility.mjs';
import { BonbivonError } from './errors.mjs';
import { approve, clearFailure, dispatch, manualFileAdapter } from './dispatch.mjs';
import { fileLedger } from './ledger.mjs';
import { diffAgainstMaster, detectDuplicates } from './diff.mjs';
import { findExpired, generateDraft } from './drafts.mjs';
import { buildJarvisTaskSpec, checkExistingAuth, freePermissionChecklist } from './integrations.mjs';
import { exportForAudit, exportForDelivery, validateMaster } from './master.mjs';
import { compute } from './metrics.mjs';
import { resolveOptions } from './safety.mjs';
import { auditSite } from './site-audit.mjs';
import { CHANNEL_CAPABILITIES } from './channels.mjs';

// コマンドごとに許可するフラグを固定し、未知・重複・値なし・値の過不足を拒否する（fail-closed）。
const V = 'value';
const B = 'bool';
const SAFETY = { 'no-dry-run': B, publish: B, budget: V, permissions: V };
const SPECS = {
  'master-check': { master: V },
  diff: { master: V, observations: V, listings: V },
  'visibility-protocol': { models: V, runs: V },
  visibility: { master: V, sessions: V, models: V, 'min-runs': V },
  'site-audit': { url: V, html: V, robots: V, sitemap: V, headers: V },
  drafts: { master: V, asset: V, channel: V, now: V, existing: V, out: V, approval: V, approvers: V, ledger: V, ...SAFETY },
  approve: { draft: V, 'approved-by': V, 'approved-at': V, 'expires-at': V },
  'ledger-list': { ledger: V },
  'ledger-clear': { ledger: V, id: V, by: V, reason: V, at: V },
  metrics: { events: V, collected: V, 'as-of': V, 'closed-weekdays': V, 'closed-dates': V },
  channels: {},
  'auth-check': {},
  'jarvis-spec': { 'checked-at': V },
};

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const spec = SPECS[command];
  if (!spec) throw new BonbivonError('INVALID_ARGS', `コマンド: ${Object.keys(SPECS).join(' | ')}`);
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) throw new BonbivonError('INVALID_ARGS', `不明な引数: ${a}`);
    const key = a.slice(2);
    if (!(key in spec)) throw new BonbivonError('INVALID_ARGS', `${command} で使えないフラグ: --${key}`);
    if (key in flags) throw new BonbivonError('INVALID_ARGS', `フラグが重複: --${key}`);
    if (spec[key] === B) flags[key] = true;
    else {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('--') || next === '') throw new BonbivonError('INVALID_ARGS', `--${key} には値が必要`);
      flags[key] = next;
      i++;
    }
  }
  return { command, flags };
}

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const need = (flags, name) => {
  if (typeof flags[name] !== 'string') throw new BonbivonError('INVALID_ARGS', `--${name} が必要`);
  return flags[name];
};
const intFlag = (flags, name, { min = 0 } = {}) => {
  if (flags[name] === undefined) return undefined;
  if (!/^\d+$/.test(flags[name]) || Number(flags[name]) < min) throw new BonbivonError('INVALID_ARGS', `--${name} は${min}以上の整数`);
  return Number(flags[name]);
};
const intList = (text, name, lo, hi) => {
  const items = text.split(',');
  if (items.some((x) => !/^\d+$/.test(x) || Number(x) < lo || Number(x) > hi)) throw new BonbivonError('INVALID_ARGS', `--${name} は${lo}〜${hi}の整数のカンマ区切り`);
  return items.map(Number);
};

function optionsFrom(flags) {
  if (flags.budget !== undefined && !/^-?\d+$/.test(flags.budget)) throw new BonbivonError('INVALID_ARGS', '--budget は整数（0以外は安全ゲートが拒否）');
  return resolveOptions({
    dryRun: flags['no-dry-run'] ? false : true,
    // --publish / --budget は受け取って安全ゲートに渡し、許可されないので必ず拒否される
    publish: flags.publish ? true : false,
    budgetYen: flags.budget === undefined ? 0 : Number(flags.budget),
    permissions: typeof flags.permissions === 'string' ? flags.permissions.split(',') : ['read-local'],
  });
}

async function run({ command, flags }) {
  const options = 'publish' in SPECS[command] ? optionsFrom(flags) : null;
  switch (command) {
    case 'master-check': {
      const master = validateMaster(await readJson(need(flags, 'master')));
      return { storeId: master.storeId, records: master.records.length, delivery: exportForDelivery(master), audit: exportForAudit(master) };
    }
    case 'diff': {
      const master = validateMaster(await readJson(need(flags, 'master')));
      const observations = await readJson(need(flags, 'observations'));
      const result = diffAgainstMaster(master, observations);
      if (typeof flags.listings === 'string') result.duplicates = detectDuplicates(master, await readJson(flags.listings));
      return result;
    }
    case 'visibility-protocol':
      return buildProtocol({ models: need(flags, 'models').split(','), runsPerQuestion: intFlag(flags, 'runs', { min: 1 }) });
    case 'visibility': {
      const master = validateMaster(await readJson(need(flags, 'master')));
      const sessions = typeof flags.sessions === 'string' ? await readJson(flags.sessions) : [];
      const storeUrls = [...new Set(master.records.map((r) => r.source).filter((x) => x.startsWith('https://')))];
      return aggregate(sessions, { aliases: master.aliases, storeUrls, minRuns: intFlag(flags, 'min-runs', { min: 1 }), models: typeof flags.models === 'string' ? flags.models.split(',') : null });
    }
    case 'site-audit': {
      const get = async (name) => (typeof flags[name] === 'string' ? readFile(flags[name], 'utf8') : null);
      return auditSite({ url: typeof flags.url === 'string' ? flags.url : null, html: await get('html'), robotsTxt: await get('robots'), sitemapXml: await get('sitemap'), headers: await get('headers') });
    }
    case 'drafts': {
      const master = validateMaster(await readJson(need(flags, 'master')));
      const asset = await readJson(need(flags, 'asset'));
      const existing = typeof flags.existing === 'string' ? await readJson(flags.existing) : [];
      const now = need(flags, 'now');
      const draft = generateDraft({ master, asset, channel: need(flags, 'channel'), now, existingDrafts: existing });
      const expired = findExpired(existing, now);
      let delivery = { status: 'not-requested' };
      if (typeof flags.out === 'string') {
        // 引渡しには、台帳（永続）・承認記録ファイル・承認者の許可リストがすべて必要。--approved-by のような自己申告は受け付けない。
        const ledger = fileLedger(need(flags, 'ledger'));
        const approval = await readJson(need(flags, 'approval'));
        const approvers = need(flags, 'approvers').split(',').filter(Boolean);
        delivery = await dispatch({ ...draft, approval }, { options, ledger, adapter: manualFileAdapter(flags.out), master, assets: [asset], allowedApprovers: approvers, now });
      }
      return { draft, expired, delivery, weeklyCapNote: '週上限は台帳（--ledger）の引渡し履歴と、--existing の下書き一覧の両方で確認。どちらも渡さない場合は保証されない' };
    }
    case 'approve': {
      const draft = await readJson(need(flags, 'draft'));
      return approve(draft, { approvedBy: need(flags, 'approved-by'), approvedAt: need(flags, 'approved-at'), expiresAt: need(flags, 'expires-at') }).approval;
    }
    case 'ledger-list': {
      const ledger = fileLedger(need(flags, 'ledger'));
      return { entries: await ledger.list() };
    }
    case 'ledger-clear': {
      const ledger = fileLedger(need(flags, 'ledger'));
      await clearFailure(ledger, need(flags, 'id'), { by: need(flags, 'by'), reason: need(flags, 'reason'), at: need(flags, 'at') });
      return { cleared: need(flags, 'id') };
    }
    case 'metrics': {
      // 引数の検証を先に行い、不正な指定でファイルを読まない
      const closedWeekdays = typeof flags['closed-weekdays'] === 'string' ? intList(flags['closed-weekdays'], 'closed-weekdays', 0, 6) : [];
      const closedDates = typeof flags['closed-dates'] === 'string' ? flags['closed-dates'].split(',') : [];
      const asOf = need(flags, 'as-of');
      const events = await readJson(need(flags, 'events'));
      const collected = await readJson(need(flags, 'collected'));
      return compute(events, { asOf, collected, closedWeekdays, closedDates });
    }
    case 'channels':
      return CHANNEL_CAPABILITIES;
    case 'auth-check':
      return { ...checkExistingAuth(process.env), freePermissions: freePermissionChecklist() };
    case 'jarvis-spec':
      return buildJarvisTaskSpec({ checkedAt: need(flags, 'checked-at') });
    default:
      throw new BonbivonError('INVALID_ARGS', 'unreachable');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
 try {
  const result = await run(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(JSON.stringify({ error: { code: error.code ?? 'ERROR', message: error.message } }));
  process.exitCode = error instanceof BonbivonError ? 2 : 1;
 }
}
