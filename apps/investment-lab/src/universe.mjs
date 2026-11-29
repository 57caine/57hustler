// 銘柄ユニバースの検査（上場廃止・生存者バイアス）。
// 限界: 本ラボは「ユニバース定義が与えられたとき整合しているか」を検査するだけで、
// 定義そのものの網羅性（廃止銘柄が漏れていないか）は外部の一次情報なしには検証できない。
// 廃止時の強制売却シミュレーションは未実装。保有したまま廃止された場合は警告のみ。

export function checkUniverse({ universe, symbol, firstBarDate, lastBarDate, windowTo }) {
  if (!universe) {
    return {
      checked: false,
      status: 'NOT_VERIFIED',
      issues: [{ severity: 'warning', code: 'UNIVERSE_NOT_PROVIDED', detail: 'survivorship/delisting bias was not checked: no universe metadata supplied' }],
    };
  }
  const issues = [];
  const entry = universe.symbols?.find((s) => s.symbol === symbol);
  if (!entry) {
    issues.push({ severity: 'error', code: 'UNIVERSE_SYMBOL_UNKNOWN', detail: `${symbol} is not in the supplied universe` });
  } else {
    if (entry.listedAt && firstBarDate < entry.listedAt) {
      issues.push({ severity: 'error', code: 'BARS_BEFORE_LISTING', detail: `bar ${firstBarDate} precedes listing ${entry.listedAt}` });
    }
    if (entry.delistedAt && lastBarDate > entry.delistedAt) {
      issues.push({ severity: 'error', code: 'BARS_AFTER_DELISTING', detail: `bar ${lastBarDate} follows delisting ${entry.delistedAt}` });
    }
    if (!entry.delistedAt && windowTo && lastBarDate < windowTo) {
      issues.push({ severity: 'error', code: 'DATA_ENDS_EARLY_WITHOUT_DELISTING_RECORD', detail: `data ends ${lastBarDate} before window end ${windowTo} with no delistedAt` });
    }
  }
  if (!universe.symbols?.some((s) => s.delistedAt)) {
    issues.push({ severity: 'warning', code: 'SURVIVORSHIP_NOT_VERIFIABLE', detail: 'universe contains no delisted symbols; survivorship bias cannot be ruled out' });
  }
  return {
    checked: true,
    status: issues.some((i) => i.severity === 'error') ? 'FAILED' : 'CHECKED_WITH_LIMITS',
    issues,
    delistedAt: entry?.delistedAt ?? null,
  };
}
