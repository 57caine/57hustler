import type { RateLimiter } from './rate-limit';

export type RateLimitRpc = {
  rpc(fn: 'consume_ai_consensus_rate_limit', args: { p_key_digest: string; p_limit: number; p_window_seconds: number }):
    PromiseLike<{ data: unknown; error: unknown }>;
};

export async function keyDigest(key: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('consensus-rl:' + key));
  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * What to do when the shared (database) limiter cannot answer:
 *  - 'deny'     fail CLOSED. The per-instance counters of N serverless instances add up to N times the
 *               intended limit, so they are not an acceptable stand-in for a sensitive endpoint.
 *  - 'fallback' use the per-instance limiter. Only for endpoints that do no storage work and expose
 *               nothing sensitive (stateless client registration).
 */
export type BackendFailurePolicy = 'deny' | 'fallback';
export type SharedLimiterOptions = {
  /** true when a shared limiter is REQUIRED (production / explicitly enabled). Then a missing db is an outage. */
  required: boolean;
  onBackendFailure: BackendFailurePolicy;
};
export type LimitDecision = 'allow' | 'deny' | 'unavailable';

/**
 * Database-backed limiter shared by every server instance. It never fails open to "unlimited".
 * Not required (local/dev, single instance): per-instance limiter only.
 * Required but the database is missing or errors: 'unavailable' (=> denied) unless the caller explicitly
 * opted into the per-instance fallback.
 */
export function createSharedLimiter(
  db: RateLimitRpc | null, fallback: RateLimiter, limit: number, windowSeconds: number,
  options: SharedLimiterOptions = { required: false, onBackendFailure: 'fallback' },
) {
  const backendFailure = (key: string, nowMs: number): LimitDecision =>
    options.onBackendFailure === 'fallback' ? (fallback.allow(key, nowMs) ? 'allow' : 'deny') : 'unavailable';
  async function decide(key: string, nowMs: number): Promise<LimitDecision> {
    if (!db) return options.required ? backendFailure(key, nowMs) : (fallback.allow(key, nowMs) ? 'allow' : 'deny');
    try {
      const { data, error } = await db.rpc('consume_ai_consensus_rate_limit', {
        p_key_digest: await keyDigest(key), p_limit: limit, p_window_seconds: windowSeconds,
      });
      if (error || typeof data !== 'boolean') return backendFailure(key, nowMs);
      return data ? 'allow' : 'deny';
    } catch { return backendFailure(key, nowMs); }
  }
  return {
    decide,
    async allow(key: string, nowMs: number): Promise<boolean> { return (await decide(key, nowMs)) === 'allow'; },
  };
}

/**
 * A shared (database) limiter is REQUIRED when explicitly enabled or on Vercel production, where many
 * serverless instances run at once. Required + database unavailable => denied (fail closed) unless the
 * endpoint opted into the per-instance fallback.
 */
export function sharedLimitRequired(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONSENSUS_SHARED_RATE_LIMIT === 'true' || env.VERCEL_ENV === 'production';
}
