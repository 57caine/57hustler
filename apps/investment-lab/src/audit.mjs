// 監査ログ。追記専用・ハッシュ連鎖。実時計は使わず、データ上の時刻(atMs)だけを記録するので再現可能。
import { canonicalJson, sha256Hex } from './util.mjs';

const GENESIS = 'GENESIS';

export function createAuditLog() {
  const events = [];
  let head = GENESIS;

  return Object.freeze({
    append(type, atMs, payload = {}) {
      const seq = events.length;
      const body = canonicalJson({ seq, type, atMs, payload });
      const hash = sha256Hex(head + body);
      events.push(Object.freeze({ seq, type, atMs, payload, prevHash: head, hash }));
      head = hash;
      return hash;
    },
    events: () => events.slice(),
    headHash: () => head,
    count: () => events.length,
    toJsonl: () => events.map((e) => canonicalJson(e)).join('\n'),
  });
}

/**
 * イベント列からハッシュ連鎖を再計算して改変を検出する。
 * 連鎖だけでは「末尾の削除」は検出できない（残った部分は自己整合のまま）ため、
 * 外部に保存した期待値（expectedHeadHash / expectedCount。レポートの reproducibility.auditHeadHash / auditEventCount）を
 * 渡した場合は照合する。渡さない場合の ok は「内部整合のみ」で、anchored=false を返す。
 */
export function verifyAuditChain(events, { expectedHeadHash, expectedCount } = {}) {
  let head = GENESIS;
  for (const e of events) {
    if (e.prevHash !== head) return { ok: false, brokenAt: e.seq };
    const hash = sha256Hex(head + canonicalJson({ seq: e.seq, type: e.type, atMs: e.atMs, payload: e.payload }));
    if (hash !== e.hash) return { ok: false, brokenAt: e.seq };
    head = hash;
  }
  const anchored = expectedHeadHash !== undefined || expectedCount !== undefined;
  if (expectedCount !== undefined && events.length !== expectedCount) return { ok: false, reason: 'COUNT_MISMATCH', expected: expectedCount, actual: events.length, anchored };
  if (expectedHeadHash !== undefined && head !== expectedHeadHash) return { ok: false, reason: 'HEAD_MISMATCH', anchored };
  return { ok: true, headHash: head, anchored };
}
