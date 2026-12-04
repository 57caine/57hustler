// 市場データ層。ローカルCSV/JSONの読み取りと検証のみ。ネットワーク取得はしない。
//
// 方針:
// - 価格は通貨最小単位の整数（JPY=円、USD=セント）。NaN・負値・小数・OHLC矛盾はエラー。
// - eventTime = そのバーの開始（セッション開始）、availableAt = 市場参加者が値を知り得る時刻。
//   availableAt が引け時刻より前なら未来情報の混入として拒否する。
// - 取得元・ライセンス・遅延・取得日時・既知の欠損は sidecar メタ(JSON)に必須。
// - 架空データは source が "FIXTURE:" で始まり、メタの isFixture=true と一致しなければ拒否。
// - 入力が時系列順でなければ拒否（黙ってソートしない）。
// - エラーが1件でもあれば dataset.ok=false。バックテストは ok でないデータを受け付けない。
import { InvestmentLabError } from './errors.mjs';
import { addDays, deepFreeze, isoToMs, msToIso } from './util.mjs';

export const REQUIRED_COLUMNS = Object.freeze([
  'symbol', 'market', 'currency', 'eventTime', 'availableAt',
  'open', 'high', 'low', 'close', 'volume', 'source', 'dataVersion',
]);

const INT_RE = /^\d+$/;

export function parseBarsCsv(text) {
  if (typeof text !== 'string') throw new InvestmentLabError('DATA_EMPTY', 'CSV text must be a string');
  const lines = text.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0) throw new InvestmentLabError('DATA_EMPTY', 'CSV is empty');
  if (lines.some((l) => l.includes('"'))) {
    throw new InvestmentLabError('CSV_UNSUPPORTED', 'quoted CSV fields are not supported');
  }
  const header = lines[0].split(',').map((s) => s.trim());
  const missingCols = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  if (missingCols.length) {
    throw new InvestmentLabError('DATA_COLUMNS_MISSING', `missing columns: ${missingCols.join(', ')}`);
  }
  return lines.slice(1).map((line, i) => {
    const cells = line.split(',').map((s) => s.trim());
    const row = { line: i + 2, badWidth: cells.length !== header.length };
    header.forEach((h, j) => {
      row[h] = cells[j] ?? '';
    });
    return row;
  });
}

export function validateMeta(meta) {
  const missing = [];
  if (!meta || typeof meta !== 'object') {
    throw new InvestmentLabError('DATA_META_MISSING', 'data metadata is required (source, license, delay, retrievedAt, isFixture)');
  }
  for (const k of ['source', 'license', 'retrievedAt']) {
    if (typeof meta[k] !== 'string' || meta[k] === '') missing.push(k);
  }
  if (!Number.isSafeInteger(meta.delayMinutes) || meta.delayMinutes < 0) missing.push('delayMinutes');
  if (typeof meta.isFixture !== 'boolean') missing.push('isFixture');
  if (!Array.isArray(meta.knownGaps)) missing.push('knownGaps');
  if (missing.length) {
    throw new InvestmentLabError('DATA_META_MISSING', `metadata fields missing/invalid: ${missing.join(', ')}`, { missing });
  }
  return meta;
}

/**
 * 行 → 検証済みバー列。エラーがあれば ok=false（barsは空）。
 * @returns {{ok:boolean, bars:object[], issues:object[], provenance:object}}
 */
export function buildDataset({ rows, meta, calendar, config, corporateActions = [] }) {
  validateMeta(meta);
  const issues = [];
  const err = (code, line, detail) => issues.push({ severity: 'error', code, line, detail });
  const warn = (code, line, detail) => issues.push({ severity: 'warning', code, line, detail });

  const splitDates = new Set(corporateActions.filter((a) => a.type === 'split' && rows.some((r) => r.symbol === a.symbol)).map((a) => a.exDate));
  const parsed = [];

  for (const row of rows) {
    const before = issues.length;
    if (row.badWidth) err('ROW_WIDTH', row.line, 'column count differs from header');
    if (row.symbol === '') err('INVALID_SYMBOL', row.line, 'symbol is empty');
    if (row.market !== calendar.market) err('MARKET_MISMATCH', row.line, `${row.market} != ${calendar.market}`);
    if (row.currency !== config.currency) {
      err('CURRENCY_MISMATCH', row.line, `${row.currency} != ${config.currency} (cross-currency conversion is not implemented)`);
    }
    const t = isoToMs(row.eventTime);
    const a = isoToMs(row.availableAt);
    if (Number.isNaN(t)) err('INVALID_TIMESTAMP', row.line, `eventTime "${row.eventTime}" (UTC ISO with Z required)`);
    if (Number.isNaN(a)) err('INVALID_TIMESTAMP', row.line, `availableAt "${row.availableAt}" (UTC ISO with Z required)`);

    const nums = {};
    for (const f of ['open', 'high', 'low', 'close', 'volume']) {
      const raw = row[f];
      const n = INT_RE.test(raw) ? Number(raw) : NaN;
      const positive = f !== 'volume';
      if (!Number.isSafeInteger(n) || (positive && n <= 0)) {
        err('INVALID_NUMBER', row.line, `${f}="${raw}" must be a ${positive ? 'positive' : 'non-negative'} integer in minor units`);
      }
      nums[f] = n;
    }
    if ([nums.open, nums.high, nums.low, nums.close].every(Number.isSafeInteger)) {
      if (nums.high < Math.max(nums.open, nums.close, nums.low) || nums.low > Math.min(nums.open, nums.close, nums.high)) {
        err('INVALID_OHLC', row.line, `inconsistent OHLC ${nums.open}/${nums.high}/${nums.low}/${nums.close}`);
      }
    }

    const fixtureSource = row.source.startsWith('FIXTURE:');
    if (fixtureSource !== meta.isFixture) {
      err('FIXTURE_LABEL_MISMATCH', row.line, `source "${row.source}" vs meta.isFixture=${meta.isFixture}: synthetic data must be labelled FIXTURE`);
    }

    let date = null;
    if (!Number.isNaN(t) && !Number.isNaN(a)) {
      date = calendar.localDate(t);
      const s = calendar.session(date);
      if (s === null) {
        err('NON_TRADING_DAY', row.line, `${date} is not a trading day for ${calendar.market}`);
      } else {
        if (t !== s.openMs) err('EVENT_TIME_NOT_SESSION_OPEN', row.line, `eventTime ${row.eventTime} != session open ${msToIso(s.openMs)}`);
        if (a < s.closeMs) {
          err('AVAILABLE_BEFORE_CLOSE', row.line, `availableAt ${row.availableAt} is before session close ${msToIso(s.closeMs)} (future information)`);
        } else if (a < s.closeMs + meta.delayMinutes * 60_000) {
          err('AVAILABLE_BEFORE_DECLARED_DELAY', row.line, `availableAt is earlier than close + declared delay ${meta.delayMinutes}min`);
        }
      }
    }

    if (issues.length === before) {
      parsed.push({
        symbol: row.symbol, market: row.market, currency: row.currency,
        t, a, date,
        open: nums.open, high: nums.high, low: nums.low, close: nums.close, volume: nums.volume,
        source: row.source, dataVersion: row.dataVersion, line: row.line,
      });
    }
  }

  // 系列検証（エラー行を除いた行だけを見る）
  const symbols = new Set(parsed.map((b) => b.symbol));
  if (symbols.size > 1) err('MULTI_SYMBOL_UNSUPPORTED', null, `one symbol per dataset (got ${[...symbols].join(', ')})`);

  const deduped = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const b = parsed[i];
    const prev = deduped[deduped.length - 1];
    if (prev && b.t === prev.t) {
      const same = ['open', 'high', 'low', 'close', 'volume', 'a'].every((k) => b[k] === prev[k]);
      if (same) warn('DUPLICATE_DROPPED', b.line, `identical duplicate of line ${prev.line}`);
      else err('DUPLICATE_CONFLICT', b.line, `conflicts with line ${prev.line} at the same eventTime`);
      continue;
    }
    if (prev && b.t < prev.t) {
      err('OUT_OF_ORDER', b.line, `eventTime goes backwards (line ${prev.line} -> ${b.line}); data is never silently re-sorted`);
      continue;
    }
    deduped.push(b);
  }

  // availableAt は eventTime と同順で単調非減少でなければならない（時点整合ビューの前提）。
  // 違反は黙って並べ替えず拒否する（過去バーの a が後のバーの a より遅い＝公表順が逆転している）。
  for (let i = 1; i < deduped.length; i += 1) {
    if (deduped[i].a < deduped[i - 1].a) {
      err('AVAILABLE_AT_NOT_MONOTONIC', deduped[i].line, `availableAt ${msToIso(deduped[i].a)} is earlier than the previous bar's ${msToIso(deduped[i - 1].a)}; publication order must follow eventTime order`);
    }
  }

  for (let i = 1; i < deduped.length; i += 1) {
    const prev = deduped[i - 1];
    const b = deduped[i];
    const jumpBps = Math.floor((Math.abs(b.open - prev.close) * 10_000) / prev.close);
    if (jumpBps > config.data.maxJumpBps && !splitDates.has(b.date)) {
      err('OUTLIER_JUMP', b.line, `open ${b.open} vs previous close ${prev.close}: ${jumpBps}bps > ${config.data.maxJumpBps}bps without a registered split`);
    }
  }

  if (deduped.length > 0) {
    const have = new Set(deduped.map((b) => b.date));
    const known = new Set(meta.knownGaps);
    const days = calendar.tradingDays(deduped[0].date, deduped[deduped.length - 1].date);
    for (const d of days) {
      if (!have.has(d)) warn('MISSING_BAR', null, `${d}${known.has(d) ? ' (declared in meta.knownGaps)' : ' (undeclared gap)'}`);
    }
  }

  const sources = [...new Set(deduped.map((b) => b.source))];
  const dataVersions = [...new Set(deduped.map((b) => b.dataVersion))];
  if (dataVersions.length > 1) warn('MIXED_DATA_VERSIONS', null, dataVersions.join(', '));

  const ok = !issues.some((i) => i.severity === 'error');
  const bars = ok
    ? deepFreeze(deduped.map((b) => ({
      symbol: b.symbol, market: b.market, currency: b.currency, date: b.date,
      t: b.t, a: b.a, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
      source: b.source, dataVersion: b.dataVersion,
    })))
    : [];

  return Object.freeze({
    ok,
    bars,
    issues: Object.freeze(issues),
    provenance: Object.freeze({
      sources, dataVersions,
      isFixture: meta.isFixture,
      license: meta.license,
      delayMinutes: meta.delayMinutes,
      retrievedAt: meta.retrievedAt,
      knownGaps: [...meta.knownGaps],
      calendarSource: calendar.source,
      calendarIsFixture: calendar.isFixture,
    }),
  });
}

/** 検証に通っていないデータセットは使わせない。 */
export function assertUsable(dataset) {
  if (!dataset || dataset.ok !== true || dataset.bars.length === 0) {
    throw new InvestmentLabError('DATASET_NOT_USABLE', 'dataset failed validation or is empty; trading is refused', {
      errors: (dataset?.issues ?? []).filter((i) => i.severity === 'error'),
    });
  }
  return dataset;
}

/**
 * 時点整合ビュー。asOf(t) は availableAt <= t のバーだけを返す。
 * 株式分割は ex-date が t の現地日付以前に到来しているものだけ、過去バーへ遡及調整する（シグナル用）。
 * 約定価格は常に未調整の生バーから決まる。
 */
export function createPointInTime(bars, corporateActions, calendar) {
  const symbols = new Set(bars.map((b) => b.symbol));
  // 銘柄が異なる企業行動は混ぜない（別銘柄の分割で価格を調整してしまうのを防ぐ）
  const splits = corporateActions.filter((a) => a.type === 'split' && symbols.has(a.symbol));
  return Object.freeze({
    asOf(tMs) {
      // 二分探索は a が単調な場合しか正しくないため使わない。各バーの a <= tMs を直接確認する（O(n)）。
      const slice = bars.filter((b) => b.a <= tMs);
      const today = calendar.localDate(tMs);
      const known = splits.filter((s) => s.exDate <= today);
      if (known.length === 0) return Object.freeze(slice);
      return Object.freeze(slice.map((b) => {
        let priceFactor = 1;
        for (const s of known) if (b.date < s.exDate) priceFactor *= s.ratio.den / s.ratio.num;
        if (priceFactor === 1) return b;
        return Object.freeze({
          ...b,
          open: b.open * priceFactor, high: b.high * priceFactor,
          low: b.low * priceFactor, close: b.close * priceFactor,
          volume: b.volume / priceFactor, adjusted: true,
        });
      }));
    },
  });
}

/** 企業行動の入力検証。 */
export function validateCorporateActions(actions) {
  for (const a of actions) {
    const okDate = /^\d{4}-\d{2}-\d{2}$/.test(a?.exDate ?? '');
    if (!okDate || typeof a.symbol !== 'string') throw new InvestmentLabError('CORPORATE_ACTION_INVALID', 'symbol/exDate required');
    if (a.type === 'split') {
      if (!Number.isSafeInteger(a.ratio?.num) || !Number.isSafeInteger(a.ratio?.den) || a.ratio.num < 1 || a.ratio.den < 1) {
        throw new InvestmentLabError('CORPORATE_ACTION_INVALID', 'split.ratio.num/den must be positive integers');
      }
    } else if (a.type === 'dividend') {
      if (!Number.isSafeInteger(a.amountPerShareMinor) || a.amountPerShareMinor < 0) {
        throw new InvestmentLabError('CORPORATE_ACTION_INVALID', 'dividend.amountPerShareMinor must be a non-negative integer (pre-tax)');
      }
    } else {
      throw new InvestmentLabError('CORPORATE_ACTION_INVALID', `unknown action type "${String(a.type)}"`);
    }
  }
  return actions;
}

export { addDays };
