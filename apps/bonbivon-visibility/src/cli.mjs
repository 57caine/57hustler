#!/usr/bin/env node
// 使い方は README.md を参照。すべてローカルのJSON/HTMLを読むだけで、ネットワーク接続・外部投稿・課金は行わない。
import { readFile } from 'node:fs/promises';
import { aggregate, buildProtocol } from './ai-visibility.mjs';
import { BonbivonError } from './errors.mjs';
import { dispatch, manualFileAdapter, newLedger } from './dispatch.mjs';
import { diffAgainstMaster, detectDuplicates } from './diff.mjs';
import { findExpired, generateDraft } from './drafts.mjs';
import { buildJarvisTaskSpec, checkExistingAuth } from './integrations.mjs';
import { exportForDelivery, validateMaster } from './master.mjs';
import { compute } from './metrics.mjs';
import { resolveOptions } from './safety.mjs';
import { auditSite } from './site-audit.mjs';
import { CHANNEL_CAPABILITIES } from './channels.mjs';

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) throw new BonbivonError('INVALID_ARGS', `不明な引数: ${a}`);
    const key = a.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) flags[key] = true;
    else {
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

function optionsFrom(flags) {
  return resolveOptions({
    dryRun: flags['no-dry-run'] ? false : true,
    // --publish / --budget は受け取って安全ゲートに渡し、許可されないので必ず拒否される
    publish: flags.publish ? true : false,
    budgetYen: flags.budget === undefined ? 0 : Number(flags.budget),
    permissions: typeof flags.permissions === 'string' ? flags.permissions.split(',') : ['read-local'],
  });
}

async function run({ command, flags }) {
  const options = optionsFrom(flags);
  switch (command) {
    case 'master-check': {
      const master = validateMaster(await readJson(need(flags, 'master')));
      return { storeId: master.storeId, records: master.records.length, delivery: exportForDelivery(master) };
    }
    case 'diff': {
      const master = validateMaster(await readJson(need(flags, 'master')));
      const observations = await readJson(need(flags, 'observations'));
      const result = diffAgainstMaster(master, observations);
      if (typeof flags.listings === 'string') result.duplicates = detectDuplicates(master, await readJson(flags.listings));
      return result;
    }
    case 'visibility-protocol':
      return buildProtocol({ models: need(flags, 'models').split(','), runsPerQuestion: flags.runs ? Number(flags.runs) : undefined });
    case 'visibility': {
      const master = validateMaster(await readJson(need(flags, 'master')));
      const sessions = typeof flags.sessions === 'string' ? await readJson(flags.sessions) : [];
      const storeUrls = [...new Set(master.records.map((r) => r.source).filter((s) => s.startsWith('https://')))];
      return aggregate(sessions, { aliases: master.aliases, storeUrls });
    }
    case 'site-audit': {
      const get = async (name) => (typeof flags[name] === 'string' ? readFile(flags[name], 'utf8') : null);
      return auditSite({ url: typeof flags.url === 'string' ? flags.url : null, html: await get('html'), robotsTxt: await get('robots'), sitemapXml: await get('sitemap') });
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
        const approved = { ...draft, approval: flags['approved-by'] ? { approvedBy: String(flags['approved-by']), approvedAt: now } : null };
        delivery = await dispatch(approved, { options, ledger: newLedger(), adapter: manualFileAdapter(flags.out), master, now });
      }
      return { draft, expired, delivery };
    }
    case 'metrics': {
      const events = await readJson(need(flags, 'events'));
      const collected = await readJson(need(flags, 'collected'));
      const closed = typeof flags['closed-weekdays'] === 'string' ? flags['closed-weekdays'].split(',').map(Number) : [];
      return compute(events, { asOf: need(flags, 'as-of'), collected, closedWeekdays: closed });
    }
    case 'channels':
      return CHANNEL_CAPABILITIES;
    case 'auth-check':
      return checkExistingAuth(process.env);
    case 'jarvis-spec':
      return buildJarvisTaskSpec({ checkedAt: need(flags, 'checked-at') });
    default:
      throw new BonbivonError('INVALID_ARGS', 'コマンド: master-check | diff | visibility-protocol | visibility | site-audit | drafts | metrics | channels | auth-check | jarvis-spec');
  }
}

try {
  const result = await run(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(JSON.stringify({ error: { code: error.code ?? 'ERROR', message: error.message } }));
  process.exitCode = error instanceof BonbivonError ? 2 : 1;
}
