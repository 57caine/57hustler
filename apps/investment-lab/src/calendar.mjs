// 市場カレンダー（日足専用）。ローカルJSONのみを読む。ネットワーク取得はしない。
//
// 設計上の注意:
// - 休場日リストは「カバー範囲(coverage)」を必須とし、範囲外の日付は黙って営業日扱いせず例外にする。
// - 夏時間(DST)は Intl の IANA タイムゾーンで解決する。手書きのオフセット表は持たない。
// - 日本株の前場/後場の昼休みは扱わない（日足では不要。分足対応時に追加が必要）。
// - FX（週末・ロールオーバー）と暗号資産（24時間連続）は本モジュール未対応。仮想売買の対象外。
import { InvestmentLabError } from './errors.mjs';
import { addDays } from './util.mjs';

const formatters = new Map();

function formatterFor(tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

function partsAt(utcMs, tz) {
  const out = {};
  for (const p of formatterFor(tz).formatToParts(new Date(utcMs))) {
    if (p.type !== 'literal') out[p.type] = p.value;
  }
  return out;
}

function tzOffsetMs(utcMs, tz) {
  const p = partsAt(utcMs, tz);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** 現地の日付+時刻 → UTCミリ秒。夏時間の切替日も2回目の補正で解決する。 */
export function zonedTimeToUtcMs(dateStr, timeStr, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const off1 = tzOffsetMs(guess, tz);
  let utc = guess - off1;
  const off2 = tzOffsetMs(utc, tz);
  if (off2 !== off1) utc = guess - off2;
  return utc;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;

export function createCalendar(def) {
  const required = ['market', 'tz', 'open', 'close', 'holidays', 'source', 'license', 'isFixture', 'coverage'];
  const missing = required.filter((k) => def?.[k] === undefined);
  if (missing.length) {
    throw new InvestmentLabError('CALENDAR_INVALID', `missing fields: ${missing.join(', ')}`);
  }
  if (!TIME_RE.test(def.open) || !TIME_RE.test(def.close)) {
    throw new InvestmentLabError('CALENDAR_INVALID', 'open/close must be HH:MM');
  }
  if (!DATE_RE.test(def.coverage.from) || !DATE_RE.test(def.coverage.to)) {
    throw new InvestmentLabError('CALENDAR_INVALID', 'coverage.from/to must be YYYY-MM-DD');
  }
  for (const h of def.holidays) {
    if (!DATE_RE.test(h)) throw new InvestmentLabError('CALENDAR_INVALID', `bad holiday date: ${h}`);
  }
  const holidays = new Set(def.holidays);
  const earlyCloses = def.earlyCloses ?? {};
  const schedule = [...(def.closeSchedule ?? [])].sort((a, b) => (a.from < b.from ? -1 : 1));

  function assertCovered(date) {
    if (!DATE_RE.test(date)) throw new InvestmentLabError('CALENDAR_INVALID', `bad date: ${date}`);
    if (date < def.coverage.from || date > def.coverage.to) {
      throw new InvestmentLabError(
        'CALENDAR_OUT_OF_RANGE',
        `${date} is outside calendar coverage ${def.coverage.from}..${def.coverage.to}`,
      );
    }
  }

  function closeTimeFor(date) {
    if (earlyCloses[date]) return earlyCloses[date];
    let close = def.close;
    for (const s of schedule) if (s.from <= date) close = s.close;
    return close;
  }

  function isTradingDay(date) {
    assertCovered(date);
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    return dow !== 0 && dow !== 6 && !holidays.has(date);
  }

  function session(date) {
    if (!isTradingDay(date)) return null;
    return {
      date,
      openMs: zonedTimeToUtcMs(date, def.open, def.tz),
      closeMs: zonedTimeToUtcMs(date, closeTimeFor(date), def.tz),
    };
  }

  function localDate(utcMs) {
    const p = partsAt(utcMs, def.tz);
    return `${p.year}-${p.month}-${p.day}`;
  }

  function tradingDays(from, to) {
    const days = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      if (isTradingDay(d)) days.push(d);
    }
    return days;
  }

  function isWithinSession(utcMs) {
    const s = session(localDate(utcMs));
    return s !== null && utcMs >= s.openMs && utcMs < s.closeMs;
  }

  return Object.freeze({
    market: def.market,
    tz: def.tz,
    isFixture: def.isFixture === true,
    source: def.source,
    license: def.license,
    coverage: Object.freeze({ ...def.coverage }),
    isTradingDay,
    session,
    localDate,
    tradingDays,
    isWithinSession,
  });
}
