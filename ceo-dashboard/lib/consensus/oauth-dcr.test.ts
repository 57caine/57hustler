import { allowedDcrRedirect, clientsFor, registerClient, verifyDynamicClient } from './oauth-dcr';
import { clientIp } from './oauth-http-ip';
import { createSharedLimiter, keyDigest, sharedLimitRequired } from './shared-rate-limit';
import { loadRuntime } from './oauth-runtime';
import { createRateLimiter } from './rate-limit';
import { parseAuthorizationRequest } from './oauth-authorization-request';

function check(v: unknown, label: string): asserts v { if (!v) throw new Error('FAILED: ' + label); }
const SECRET = 'k'.repeat(48);
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';

/** Pure-logic checks for DCR, client IP selection and the shared-limiter fallback. */
export async function testOAuthDcrAndLimits(): Promise<string> {
  let n = 0;
  const ok = await registerClient({ redirect_uris: [CLAUDE], client_name: 'Claude', token_endpoint_auth_method: 'none' }, SECRET);
  check(ok.ok, 'valid registration'); n++;
  const id = (ok as { ok: true; body: Record<string, unknown> }).body.client_id as string;
  check(id.length <= 256 && id.startsWith('dcr1.'), 'client_id compact'); n++;
  const c = await verifyDynamicClient(id, SECRET);
  check(c && c.redirectUris[0] === CLAUDE && c.name === 'Claude', 'client_id verifies and carries redirect'); n++;
  check(!(await verifyDynamicClient(id, 'x'.repeat(48))), 'other secret rejects'); n++;
  const tampered = id.replace(/\.[^.]+$/, '.' + 'A'.repeat(43));
  check(!(await verifyDynamicClient(tampered, SECRET)), 'bad signature rejects'); n++;
  const parts = id.split('.'); parts[1] = Buffer.from(JSON.stringify({ r: ['https://evil.example/cb'], n: 'x' })).toString('base64url');
  check(!(await verifyDynamicClient(parts.join('.'), SECRET)), 'forged payload rejects'); n++;
  for (const bad of ['https://evil.example/cb', 'http://claude.ai/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback/', 'https://claude.ai.evil.example/api/mcp/auth_callback', 'https://chatgpt.com/connector/oauth/a/b', 'https://chatgpt.com/connector/oauth/', 'javascript:alert(1)', 'http://127.0.0.1:1/cb']) {
    check(!allowedDcrRedirect(bad), 'redirect denied: ' + bad);
    check(!(await registerClient({ redirect_uris: [bad] }, SECRET)).ok, 'register denies: ' + bad);
  }
  n++;
  for (const good of [CLAUDE, 'https://claude.com/api/mcp/auth_callback', 'https://chatgpt.com/connector_platform_oauth_redirect', 'https://chatgpt.com/connector/oauth/abc_DEF-123']) check(allowedDcrRedirect(good), 'redirect allowed: ' + good);
  n++;
  check(!(await registerClient({ redirect_uris: [CLAUDE], token_endpoint_auth_method: 'client_secret_basic' }, SECRET)).ok, 'secret auth refused'); n++;
  check(!(await registerClient({ redirect_uris: [CLAUDE], grant_types: ['password'] }, SECRET)).ok, 'password grant refused'); n++;
  check(!(await registerClient({ redirect_uris: [CLAUDE, CLAUDE] }, SECRET)).ok, 'duplicate redirect refused'); n++;
  check(!(await registerClient([], SECRET)).ok && !(await registerClient(null, SECRET)).ok, 'non-object refused'); n++;
  const named = await registerClient({ redirect_uris: [CLAUDE], client_name: '<script>alert(1)</script>' + 'x'.repeat(100) }, SECRET);
  check(named.ok && !/[<>]/.test(String(named.body.client_name)) && String(named.body.client_name).length <= 40, 'name sanitized'); n++;

  // wiring: DCR off -> never resolves; on -> resolves; static clients preserved
  const stat = [{ clientId: 'st', redirectUris: [CLAUDE], name: 'st' }];
  check((await clientsFor(stat, id, SECRET, false)).length === 1, 'dcr off ignores dynamic id');
  check((await clientsFor(stat, id, SECRET, true)).length === 2, 'dcr on resolves dynamic id');
  check((await clientsFor(stat, tampered, SECRET, true)).length === 1, 'dcr on ignores forged id'); n++;
  const q = new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: CLAUDE, state: 's'.repeat(16), code_challenge: 'c'.repeat(43), code_challenge_method: 'S256', scope: 'consensus.read' });
  check(parseAuthorizationRequest(q, await clientsFor(stat, id, SECRET, true)), 'authorization accepts dynamic client');
  q.set('redirect_uri', 'https://claude.com/api/mcp/auth_callback');
  check(!parseAuthorizationRequest(q, await clientsFor(stat, id, SECRET, true)), 'redirect must match the registered one exactly'); n++;

  // client IP: spoofed leftmost x-forwarded-for must not win
  const h = (o: Record<string, string>) => new Headers(o);
  const ON = { VERCEL: '1' }, OFF = {};
  check(clientIp(h({ 'x-forwarded-for': '1.2.3.4, 9.9.9.9' }), ON) === '9.9.9.9', 'uses nearest-proxy (last) entry');
  check(clientIp(h({ 'x-vercel-forwarded-for': '8.8.8.8', 'x-forwarded-for': '1.2.3.4' }), ON) === '8.8.8.8', 'platform header wins ON the platform');
  check(clientIp(h({ 'x-real-ip': '7.7.7.7' }), ON) === '7.7.7.7', 'x-real-ip accepted ON the platform');
  // Off the platform nobody overwrites these headers, so a caller can pick its own bucket: they are ignored.
  check(clientIp(h({ 'x-vercel-forwarded-for': '8.8.8.8', 'x-forwarded-for': '1.2.3.4, 9.9.9.9' }), OFF) === '9.9.9.9', 'spoofed x-vercel-forwarded-for ignored off the platform');
  check(clientIp(h({ 'x-real-ip': '7.7.7.7' }), OFF) === 'unknown', 'spoofed x-real-ip ignored off the platform');
  check(clientIp(h({ 'x-forwarded-for': '<script>' }), ON) === 'unknown', 'garbage -> unknown');
  check(clientIp(h({ 'x-forwarded-for': 'a'.repeat(200) }), ON) === 'unknown', 'oversize -> unknown');
  check(clientIp(h({}), ON) === 'unknown', 'no header -> unknown'); n++;

  // shared limiter: DB error and absent DB both fall back to the in-memory brake (never unlimited)
  const mem = createRateLimiter(2, 60_000);
  const broken = createSharedLimiter({ rpc: async () => ({ data: null, error: { message: 'down' } }) }, mem, 2, 60);
  const results = [await broken.allow('k', 1), await broken.allow('k', 2), await broken.allow('k', 3)];
  check(results[0] && results[1] && !results[2], 'fallback still limits'); n++;
  // ---- #252 P1: multi-instance behaviour and fail-closed policy ----
  const LIMIT = 3;
  /** One database shared by every instance (atomic counter), optionally broken. */
  const sharedDb = (mode: 'ok' | 'error' | 'throw' | 'malformed') => {
    const hits = new Map<string, number>();
    return { rpc: async (_fn: 'consume_ai_consensus_rate_limit', a: { p_key_digest: string; p_limit: number }) => {
      if (mode === 'throw') throw new Error('network');
      if (mode === 'error') return { data: null, error: { message: 'down' } };
      if (mode === 'malformed') return { data: 'yes', error: null };
      const c = (hits.get(a.p_key_digest) ?? 0) + 1; hits.set(a.p_key_digest, c);
      return { data: c <= a.p_limit, error: null };
    } };
  };
  const instance = (db: ReturnType<typeof sharedDb> | null, o: { required: boolean; onBackendFailure: 'deny' | 'fallback' }) =>
    createSharedLimiter(db, createRateLimiter(LIMIT, 60_000), LIMIT, 60, o);
  const runAll = async (instances: ReturnType<typeof instance>[], calls: number) => {
    let allowed = 0;
    for (let i = 0; i < calls; i++) if (await instances[i % instances.length].allow('ip:1.2.3.4', 1000 + i)) allowed++;
    return allowed;
  };
  const healthyDb = sharedDb('ok');
  check(await runAll([instance(healthyDb, { required: true, onBackendFailure: 'deny' }), instance(healthyDb, { required: true, onBackendFailure: 'deny' })], 12) === LIMIT, 'healthy shared limiter: two instances together allow exactly the limit');
  const brokenFallback = [instance(sharedDb('error'), { required: true, onBackendFailure: 'fallback' }), instance(sharedDb('error'), { required: true, onBackendFailure: 'fallback' })];
  check(await runAll(brokenFallback, 12) === 2 * LIMIT, 'per-instance fallback multiplies the limit by the instance count (why it is not acceptable for sensitive endpoints)');
  for (const mode of ['error', 'throw', 'malformed'] as const) {
    const sensitive = [instance(sharedDb(mode), { required: true, onBackendFailure: 'deny' }), instance(sharedDb(mode), { required: true, onBackendFailure: 'deny' })];
    check(await runAll(sensitive, 12) === 0, `shared limiter ${mode}: sensitive endpoints fail CLOSED on every instance`);
    const d = await createSharedLimiter(sharedDb(mode), createRateLimiter(LIMIT, 60_000), LIMIT, 60, { required: true, onBackendFailure: 'deny' }).decide('k', 1);
    check(d === 'unavailable', `shared limiter ${mode}: reported as unavailable, not as a plain rate-limit denial`);
  }
  check(await runAll([instance(null, { required: true, onBackendFailure: 'deny' })], 5) === 0, 'limiter required but no database configured: fail closed');
  check(await runAll([instance(null, { required: true, onBackendFailure: 'fallback' })], 5) === LIMIT, 'stateless endpoint may use the per-instance brake when the database is missing');
  check(await runAll([instance(null, { required: false, onBackendFailure: 'deny' })], 5) === LIMIT, 'local/dev (shared limiter not required): per-instance limiter');
  check(sharedLimitRequired({ VERCEL_ENV: 'production' }) && sharedLimitRequired({ CONSENSUS_SHARED_RATE_LIMIT: 'true' }) && !sharedLimitRequired({ VERCEL_ENV: 'preview' }) && !sharedLimitRequired({}), 'shared limiter is mandatory on production and when enabled'); n++;

  // ---- #252 P1: signing-secret rotation configuration ----
  const env = (extra: Record<string, string> = {}) => ({
    MCP_BRIDGE_ENABLED: 'true', CONSENSUS_OAUTH_TOKEN_EXCHANGE_ENABLED: 'true', CONSENSUS_OAUTH_AUTHORIZATION_ENABLED: 'true',
    CONSENSUS_OAUTH_CLIENTS: JSON.stringify([{ clientId: 'c', redirectUris: [CLAUDE] }]),
    CONSENSUS_OAUTH_ISSUER: 'https://dash.example', CONSENSUS_OAUTH_SIGNING_SECRET: 'a'.repeat(40), ...extra,
  });
  const origin = 'https://dash.example';
  check(loadRuntime(origin, env())?.previousSecrets.length === 0, 'no previous secret by default');
  check(loadRuntime(origin, env({ CONSENSUS_OAUTH_SIGNING_SECRET_PREVIOUS: 'b'.repeat(40) }))?.previousSecrets[0] === 'b'.repeat(40), 'one previous secret accepted');
  check(loadRuntime(origin, env({ CONSENSUS_OAUTH_SIGNING_SECRET_PREVIOUS: 'b'.repeat(40) + ', ' + 'c'.repeat(40) }))?.previousSecrets.length === 2, 'two previous secrets accepted');
  for (const bad of ['short', 'a'.repeat(40), 'b'.repeat(40) + ',' + 'b'.repeat(40), ['b', 'c', 'd'].map(x => x.repeat(40)).join(','), 'b'.repeat(40) + ',']) {
    check(loadRuntime(origin, env({ CONSENSUS_OAUTH_SIGNING_SECRET_PREVIOUS: bad })) === null, 'malformed previous secrets disable the connector (fail closed): ' + bad.slice(0, 12));
  }
  n++;
  const dig = await keyDigest('1.2.3.4');
  check(/^[0-9a-f]{64}$/.test(dig) && !dig.includes('1.2.3.4'), 'key digest hides the address'); n++;
  return `OAuth DCR / client-ip / limiter ${n} check groups passed`;
}
