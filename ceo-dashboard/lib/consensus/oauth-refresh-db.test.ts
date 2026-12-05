import { Pool } from 'pg';
import { pgRpc } from './test-support/pg-rpc';
import { createOAuthCodeStore, type OAuthCodeDatabase } from './oauth-code-store';
import { createConsentCodeWriter, type ConsentIssueDatabase } from './oauth-consent-store';
import { createRefreshStore, newRefreshToken, refreshTokenDigest, type RefreshDatabase } from './oauth-refresh';
import { issueAuthorizationCode } from './oauth-code-issuance';
import { handleRevokeRequest, handleTokenRequest, type TokenDeps } from './oauth-token-endpoint';
import { verifyOAuthBearer } from './oauth-bearer';
import { authorizationCodeDigest } from './oauth-code-exchange';
import { createSupabaseConsensusStore } from './mcp-store';
import { createSharedLimiter, keyDigest } from './shared-rate-limit';
import { createRateLimiter } from './rate-limit';

function check(value: unknown, label: string): asserts value { if (!value) throw new Error('FAILED: ' + label); }
const ISSUER = 'https://dash.example', SECRET = 's'.repeat(48);
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const clients = [
  { clientId: 'claude', redirectUris: [REDIRECT] },
  { clientId: 'chatgpt', redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'] },
];
const VERIFIER = 'v'.repeat(64);
async function challengeOf(v: string) {
  return Buffer.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)))).toString('base64url');
}

/** Runs ONLY against a real PostgreSQL (CONSENSUS_TEST_DATABASE_URL) with every migration applied. */
export async function testOAuthRefreshRealDb(): Promise<string> {
  const url = process.env.CONSENSUS_TEST_DATABASE_URL;
  if (!url) return 'SKIPPED: CONSENSUS_TEST_DATABASE_URL is not set (no real database)';
  const pool = new Pool({ connectionString: url, max: 10 }); // fixtures / inspection (superuser)
  // The application path runs as the REAL production role: grants and SECURITY DEFINER are exercised.
  const appPool = new Pool({ connectionString: url, max: 40, options: '-c role=service_role' });
  let n = 0;
  try {
    const rpc = pgRpc(appPool);
    const codes = createOAuthCodeStore(rpc as unknown as OAuthCodeDatabase);
    const refresh = createRefreshStore(rpc as unknown as RefreshDatabase);
    const writer = createConsentCodeWriter(rpc as unknown as ConsentIssueDatabase);
    const q = (sql: string, p: unknown[] = []) => pool.query(sql, p);
    const mkUser = async () => (await q('insert into auth.users default values returning id')).rows[0].id as string;
    const deps = (now: number): TokenDeps => ({ clients, issuer: ISSUER, signingSecret: SECRET, nowSeconds: now, codes, refresh });
    const form = (o: Record<string, string>) => new URLSearchParams(o);
    const dead = async (gid: string) => (await q('select public.ai_consensus_oauth_grant_is_dead($1) as d', [gid])).rows[0].d as boolean;

    /** Real consent path: issue a code through the real atomic SQL function. */
    async function mintCode(subject: string, clientId = 'claude', scopes: ('consensus.read' | 'consensus.write')[] = ['consensus.read', 'consensus.write']) {
      const now = Math.floor(Date.now() / 1000);
      const c = clients.find(x => x.clientId === clientId)!;
      const code = await issueAuthorizationCode({
        subject, clientId, redirectUri: c.redirectUris[0], scopes, challenge: await challengeOf(VERIFIER),
        approvedAtSeconds: now, expiresAtSeconds: now + 300,
      }, c.redirectUris, writer, now);
      check(code, 'authorization code issued through real SQL function');
      return code;
    }
    const exchange = async (code: string, clientId = 'claude') => {
      const c = clients.find(x => x.clientId === clientId)!;
      return handleTokenRequest(form({ grant_type: 'authorization_code', code, redirect_uri: c.redirectUris[0], client_id: clientId, code_verifier: VERIFIER }), deps(Math.floor(Date.now() / 1000)));
    };
    const doRefresh = (token: string, clientId = 'claude') =>
      handleTokenRequest(form({ grant_type: 'refresh_token', refresh_token: token, client_id: clientId }), deps(Math.floor(Date.now() / 1000)));
    const verify = (t: string) => verifyOAuthBearer(t, {
      issuer: ISSUER, audience: ISSUER + '/api/consensus/mcp', nowSeconds: Math.floor(Date.now() / 1000), secret: SECRET,
      isRevoked: async () => false, isGrantDead: refresh.grantIsDead, requireGrant: true,
    });
    const gidOf = (access: string) => JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString()).gid as string;

    // 1. code -> access + refresh, stored as digest only
    const owner = await mkUser(), stranger = await mkUser();
    const first = await exchange(await mintCode(owner)); n++;
    check(first.status === 200 && typeof first.body.refresh_token === 'string' && typeof first.body.access_token === 'string', 'code exchange issues access + refresh token ' + JSON.stringify(first.body));
    check(first.body.scope === 'consensus.read consensus.write' && first.body.expires_in === 600, 'scope and ttl returned');
    const access1 = first.body.access_token as string, refresh1 = first.body.refresh_token as string, gid = gidOf(access1);
    const claims = await verify(access1); n++;
    check(claims?.sub === owner && claims.gid === gid, 'access token bound to owner and grant');
    const stored = (await q('select token_digest from public.ai_consensus_oauth_refresh_tokens where grant_id=$1', [gid])).rows;
    check(stored.length === 1 && stored[0].token_digest === await refreshTokenDigest(refresh1) && !JSON.stringify(stored).includes(refresh1), 'only the digest is persisted'); n++;

    // 2. rotation: single-use, new pair issued, grant stays alive
    const second = await doRefresh(refresh1); n++;
    check(second.status === 200 && second.body.refresh_token !== refresh1 && second.body.access_token !== access1, 'rotation issues a new pair');
    const refresh2 = second.body.refresh_token as string;
    check(await verify(second.body.access_token as string), 'rotated access token valid'); n++;
    check((await q('select count(*)::int c from public.ai_consensus_oauth_refresh_tokens where grant_id=$1 and rotated_at is not null', [gid])).rows[0].c === 1, 'exactly one consumed token'); n++;

    // 3. reuse detection: replaying the consumed token kills the WHOLE grant, including the successor
    const replay = await doRefresh(refresh1); n++;
    check(replay.status === 400 && replay.body.error === 'invalid_grant', 'replayed refresh token rejected');
    check(await dead(gid), 'reuse revoked the grant');
    check((await q('select revoke_reason r from public.ai_consensus_oauth_grants where grant_id=$1', [gid])).rows[0].r === 'refresh_reuse', 'reason recorded as refresh_reuse'); n++;
    check((await doRefresh(refresh2)).status === 400, 'legitimate successor token dead after theft signal'); n++;
    check((await verify(second.body.access_token as string)) === null, 'outstanding access token dead after reuse'); n++;

    // 4. concurrency: 30 simultaneous refreshes of ONE token -> exactly one winner, grant revoked, no fork
    const c = await exchange(await mintCode(owner));
    const cGid = gidOf(c.body.access_token as string);
    const results = await Promise.all(Array.from({ length: 30 }, () => doRefresh(c.body.refresh_token as string)));
    const winners = results.filter(r => r.status === 200);
    check(winners.length === 1, 'exactly one concurrent refresh wins (got ' + winners.length + ')'); n++;
    check(results.every(r => r.status === 200 || r.status === 400), 'losers get invalid_grant, never a server error');
    check((await q('select count(*)::int c from public.ai_consensus_oauth_refresh_tokens where grant_id=$1', [cGid])).rows[0].c === 2, 'chain did not fork: old + one successor'); n++;
    check(await dead(cGid), 'concurrent double-spend revoked the grant'); n++;
    check((await doRefresh(winners[0].body.refresh_token as string)).status === 400, 'winner token is dead too after the signal'); n++;

    // 5. other client cannot rotate and causes no side effects
    const d = await exchange(await mintCode(owner));
    const dGid = gidOf(d.body.access_token as string);
    check((await doRefresh(d.body.refresh_token as string, 'chatgpt')).status === 400, 'foreign client cannot refresh'); n++;
    check(!(await dead(dGid)), 'foreign attempt does not revoke the legitimate grant'); n++;
    check((await doRefresh(d.body.refresh_token as string)).status === 200, 'legitimate client still refreshes'); n++;

    // 6. expiry: token expiry, grant expiry, and sliding window capped at grant expiry
    const e = await exchange(await mintCode(owner));
    const eGid = gidOf(e.body.access_token as string);
    await q("update public.ai_consensus_oauth_refresh_tokens set expires_at = now() - interval '1 second' where grant_id=$1", [eGid]);
    check((await doRefresh(e.body.refresh_token as string)).status === 400, 'expired refresh token rejected'); n++;
    const f = await exchange(await mintCode(owner));
    const fGid = gidOf(f.body.access_token as string);
    await q("update public.ai_consensus_oauth_grants set expires_at = now() + interval '1 hour' where grant_id=$1", [fGid]);
    const fNext = await doRefresh(f.body.refresh_token as string);
    check(fNext.status === 200, 'refresh within grant lifetime works');
    const capped = (await q('select t.expires_at = g.expires_at as ok from public.ai_consensus_oauth_refresh_tokens t join public.ai_consensus_oauth_grants g using (grant_id) where g.grant_id=$1 and t.rotated_at is null', [fGid])).rows[0].ok;
    check(capped === true, 'new refresh token expiry is capped at the grant expiry (30d window > 1h grant)'); n++;
    await q("update public.ai_consensus_oauth_grants set expires_at = now() + interval '1 second' where grant_id=$1", [fGid]);
    await new Promise(r => setTimeout(r, 1300));
    check((await doRefresh(fNext.body.refresh_token as string)).status === 400 && (await verify(fNext.body.access_token as string)) === null, 'expired grant: no refresh and access token dead'); n++;

    // 7. authorization-code replay revokes what the code produced (OAuth 2.1)
    const codeG = await mintCode(owner);
    const g1 = await exchange(codeG);
    check(g1.status === 200, 'first exchange ok');
    const gGid = gidOf(g1.body.access_token as string);
    check((await exchange(codeG)).status === 400, 'code replay rejected'); n++;
    check(await dead(gGid) && (await doRefresh(g1.body.refresh_token as string)).status === 400, 'replayed code revoked its grant'); n++;
    check((await q('select revoke_reason r from public.ai_consensus_oauth_grants where grant_id=$1', [gGid])).rows[0].r === 'code_reuse', 'reason code_reuse'); n++;

    // 8. RFC 7009 client revocation
    const h = await exchange(await mintCode(owner));
    const hGid = gidOf(h.body.access_token as string);
    const base = { clients, issuer: ISSUER, signingSecret: SECRET, nowSeconds: Math.floor(Date.now() / 1000), refresh };
    check((await handleRevokeRequest(form({ token: h.body.refresh_token as string, client_id: 'chatgpt' }), base)).status === 200 && !(await dead(hGid)), 'foreign client revoke is a silent no-op'); n++;
    check((await handleRevokeRequest(form({ token: 'x'.repeat(43), client_id: 'claude' }), base)).status === 200, 'unknown token answers 200 (no oracle)'); n++;
    check((await handleRevokeRequest(form({ token: h.body.refresh_token as string, client_id: 'claude', token_type_hint: 'refresh_token' }), base)).status === 200 && await dead(hGid), 'client revokes via refresh token'); n++;
    check((await verify(h.body.access_token as string)) === null && (await doRefresh(h.body.refresh_token as string)).status === 400, 'access and refresh dead after revoke'); n++;
    const i = await exchange(await mintCode(owner));
    const iGid = gidOf(i.body.access_token as string);
    check((await handleRevokeRequest(form({ token: i.body.access_token as string, client_id: 'claude', token_type_hint: 'access_token' }), base)).status === 200 && await dead(iGid), 'client revokes via access token'); n++;
    check((await handleRevokeRequest(form({ token: 'x', client_id: 'nobody' }), base)).status === 400, 'unregistered client rejected'); n++;

    // 9. owner revocation is scoped to the owner
    const j = await exchange(await mintCode(owner));
    const jGid = gidOf(j.body.access_token as string);
    check((await refresh.revokeGrant(jGid, 'owner', { subject: stranger })) === false && !(await dead(jGid)), 'another user cannot revoke my grant'); n++;
    check((await refresh.listGrants(stranger)).every(x => x.grantId !== jGid), 'listing never shows other owners'); n++;
    check((await refresh.revokeGrant(jGid, 'owner', { subject: owner })) === true && await dead(jGid), 'owner revokes own grant'); n++;
    check((await refresh.revokeGrant(jGid, 'client')) === false, 'revocation is idempotent');
    check((await q('select revoke_reason r from public.ai_consensus_oauth_grants where grant_id=$1', [jGid])).rows[0].r === 'owner', 'first revoke reason preserved'); n++;
    check((await refresh.listGrants(owner)).some(x => x.grantId === jGid && x.revokedAtSeconds !== null), 'owner sees the revoked grant'); n++;

    // 10. atomicity: a failure midway leaves NOTHING behind
    const k = await exchange(await mintCode(owner));
    const kGid = gidOf(k.body.access_token as string);
    let dupe: boolean | 'threw' = true;
    try { dupe = await refresh.createGrant({
      grantId: crypto.randomUUID(), tokenDigest: await refreshTokenDigest(k.body.refresh_token as string), subject: owner,
      clientId: 'claude', scopes: ['consensus.read'], originCodeDigest: 'a'.repeat(64),
      tokenExpiresAtSeconds: Math.floor(Date.now() / 1000) + 600, grantExpiresAtSeconds: Math.floor(Date.now() / 1000) + 3600,
    }); } catch { dupe = 'threw'; }
    check(dupe === 'threw', 'duplicate token digest is a storage error (thrown), not a "replay" answer'); n++;
    check((await q("select count(*)::int c from public.ai_consensus_oauth_grants where origin_code_digest=$1", ['a'.repeat(64)])).rows[0].c === 0, 'grant insert rolled back with the failed token insert'); n++;
    // rotation whose successor collides with an existing token must NOT consume the old token
    const m = await exchange(await mintCode(owner));
    const mDigest = await refreshTokenDigest(m.body.refresh_token as string);
    let threw = false;
    try { await refresh.rotate({ oldDigest: mDigest, newDigest: await refreshTokenDigest(k.body.refresh_token as string), clientId: 'claude', newExpiresAtSeconds: Math.floor(Date.now() / 1000) + 600 }); }
    catch { threw = true; }
    check(threw, 'storage failure surfaces as an error, not as "invalid"'); n++;
    check((await q('select rotated_at from public.ai_consensus_oauth_refresh_tokens where token_digest=$1', [mDigest])).rows[0].rotated_at === null, 'failed rotation did not consume the old token (atomic)'); n++;
    check((await doRefresh(m.body.refresh_token as string)).status === 200, 'old token still usable after the failed attempt'); n++;

    // 11. database privileges: end-user roles cannot touch any of it; service_role cannot write tables directly
    for (const role of ['anon', 'authenticated']) {
      const cx = await pool.connect();
      try {
        await cx.query('begin'); await cx.query(`set local role ${role}`);
        let denied = 0;
        for (const sql of [
          'select * from public.ai_consensus_oauth_refresh_tokens', 'select * from public.ai_consensus_oauth_grants',
          "select public.rotate_ai_consensus_refresh_token('" + 'a'.repeat(64) + "','" + 'b'.repeat(64) + "','claude', now())",
          "select public.revoke_ai_consensus_oauth_grant('" + crypto.randomUUID() + "','owner')",
          'select * from public.list_ai_consensus_oauth_grants(gen_random_uuid())',
        ]) {
          try { await cx.query('savepoint s'); await cx.query(sql); await cx.query('release savepoint s'); }
          catch { denied++; await cx.query('rollback to savepoint s'); }
        }
        check(denied === 5, role + ' denied on all refresh/grant objects');
      } finally { await cx.query('rollback').catch(() => undefined); cx.release(); }
    }
    n++;
    const sr = await pool.connect();
    try {
      await sr.query('begin'); await sr.query('set local role service_role');
      let blocked = false;
      try { await sr.query("update public.ai_consensus_oauth_grants set revoked_at = null, revoke_reason = null"); } catch { blocked = true; }
      check(blocked, 'service_role cannot un-revoke by direct table write');
    } finally { await sr.query('rollback').catch(() => undefined); sr.release(); }
    n++;

    // 11b. shared rate limiter: atomic across 40 concurrent callers, window resets, role-restricted
    {
      const lim = createSharedLimiter(pgRpc(appPool), createRateLimiter(1, 60_000), 10, 60);
      const key = 'rl-concurrency|' + crypto.randomUUID();
      const outcomes = await Promise.all(Array.from({ length: 40 }, () => lim.allow(key, Date.now())));
      check(outcomes.filter(Boolean).length === 10, 'exactly the limit is allowed under 40 concurrent calls');
      check(!(await lim.allow(key, Date.now())), 'still blocked after the limit');
      const dig = await keyDigest(key);
      await pool.query("update public.ai_consensus_rate_limits set window_start = now() - interval '2 minutes' where key_digest = $1", [dig]);
      check(await lim.allow(key, Date.now()), 'allowed again after the window passes');
      check((await pool.query('select hits from public.ai_consensus_rate_limits where key_digest = $1', [dig])).rows[0].hits === 1, 'window reset restarts the count');
      check((await pool.query("select count(*)::int c from public.ai_consensus_rate_limits where key_digest like '%.%' or key_digest like '%:%'")).rows[0].c === 0, 'no raw keys stored');
      for (const role of ['anon', 'authenticated']) {
        const cx = await pool.connect();
        try {
          await cx.query('begin'); await cx.query('set local role ' + role);
          let denied = 0;
          for (const sql of ['select * from public.ai_consensus_rate_limits', "select public.consume_ai_consensus_rate_limit('" + 'a'.repeat(64) + "', 5, 60)"]) {
            try { await cx.query('savepoint s'); await cx.query(sql); await cx.query('release savepoint s'); } catch { denied++; await cx.query('rollback to savepoint s'); }
          }
          check(denied === 2, role + ' denied on rate limit objects');
        } finally { await cx.query('rollback').catch(() => undefined); cx.release(); }
      }
      let bad = 0;
      for (const [l, w] of [[0, 60], [10, 0], [10, 99999], [999999, 60]]) {
        try { await appPool.query('select public.consume_ai_consensus_rate_limit($1,$2,$3)', ['b'.repeat(64), l, w]); } catch { bad++; }
      }
      check(bad === 4, 'invalid limiter parameters rejected');
      n++;
    }


    // ======================= Issue #252 hardening (migration 20261129090000) =======================
    // 13. privileges: what service_role may still do directly, per table, against the REAL grants
    {
      const priv = async (t: string, p: string) => (await q('select has_table_privilege($1, $2, $3) as ok', ['service_role', 'public.' + t, p])).rows[0].ok as boolean;
      const intended: Record<string, string[]> = {
        ai_consensus_oauth_codes: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
        ai_consensus_oauth_consents: ['SELECT', 'INSERT'],
        ai_consensus_oauth_revocations: ['SELECT', 'INSERT', 'DELETE'],
        ai_consensus_oauth_grants: ['SELECT'],
        ai_consensus_oauth_refresh_tokens: ['SELECT'],
        ai_consensus_rate_limits: [],
        ai_consensus_requests: ['SELECT', 'INSERT'],
        ai_consensus_contributions: [],
      };
      for (const [table, allowed] of Object.entries(intended)) {
        for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
          check((await priv(table, p)) === allowed.includes(p), `service_role ${p} on ${table} must be ${allowed.includes(p) ? 'granted' : 'denied'}`);
        }
      }
      n++;
      // ...and the denial is real when the application connection (role service_role) tries.
      const denyDirect = async (sql: string, label: string) => {
        let denied = false; try { await appPool.query(sql); } catch (e) { denied = /permission denied/i.test(String((e as Error).message)); }
        check(denied, label);
      };
      await denyDirect('truncate public.ai_consensus_oauth_grants', 'TRUNCATE grants denied');
      await denyDirect("update public.ai_consensus_oauth_refresh_tokens set rotated_at = null", 'direct UPDATE refresh tokens denied');
      await denyDirect("delete from public.ai_consensus_oauth_refresh_tokens", 'direct DELETE refresh tokens denied');
      await denyDirect("insert into public.ai_consensus_oauth_grants (grant_id, subject, client_id, scopes, expires_at) values (gen_random_uuid(), gen_random_uuid(), 'c', array['consensus.read'], now() + interval '1 day')", 'direct INSERT grants denied');
      await denyDirect('select * from public.ai_consensus_rate_limits', 'rate-limit table not readable directly');
      await denyDirect('truncate public.ai_consensus_rate_limits', 'rate-limit table not truncatable');
      await denyDirect('select * from public.ai_consensus_contributions', 'contributions not readable directly');
      await denyDirect("insert into public.ai_consensus_contributions (request_id, agent, content) values (gen_random_uuid(), 'gpt', 'x')", 'contributions not writable directly');
      await denyDirect('update public.ai_consensus_requests set owner_id = owner_id', 'requests not updatable directly (ownership cannot be rewritten)');
      await denyDirect('delete from public.ai_consensus_requests', 'requests not deletable directly');
      await denyDirect('truncate public.ai_consensus_requests', 'requests not truncatable');
      await denyDirect('update public.ai_consensus_oauth_consents set client_id = client_id', 'consent audit rows cannot be rewritten');
      await denyDirect('truncate public.ai_consensus_oauth_codes', 'codes not truncatable');
      n++;
      // every RPC transition still works under the reduced privileges (full flow already ran above as service_role)
      check((await exchange(await mintCode(owner))).status === 200, 'code exchange still works with reduced privileges');
      check(typeof (await refresh.grantIsDead(crypto.randomUUID())) === 'boolean', 'grant check still works'); n++;
    }

    // 14. authorization-code replay vs grant creation, on the real SQL
    {
      const digestOf = async (code: string) => authorizationCodeDigest(code);
      const liveGrantsFor = async (digest: string) => (await q('select count(*)::int c from public.ai_consensus_oauth_grants where origin_code_digest=$1 and revoked_at is null', [digest])).rows[0].c as number;
      // (a) replay lands BEFORE the grant exists: the later createGrant must refuse and create nothing
      const codeA = await mintCode(owner), dA = await digestOf(codeA);
      check((await codes.consumeOnce(dA)) !== null, 'first exchange consumed the code');
      check((await codes.consumeOnce(dA)) === null, 'second consume sees it spent');
      check((await refresh.revokeByCode(dA)) === true, 'replay is recorded even though no grant exists yet');
      check((await q('select replay_detected_at from public.ai_consensus_oauth_codes where code_digest=$1', [dA])).rows[0].replay_detected_at !== null, 'replay marker persisted on the code row');
      const lateGrant = await refresh.createGrant({
        grantId: crypto.randomUUID(), tokenDigest: await refreshTokenDigest(newRefreshToken()), subject: owner, clientId: 'claude',
        scopes: ['consensus.read'], originCodeDigest: dA, tokenExpiresAtSeconds: Math.floor(Date.now() / 1000) + 600, grantExpiresAtSeconds: Math.floor(Date.now() / 1000) + 3600,
      });
      check(lateGrant === false, 'grant creation after a recorded replay is refused');
      check((await q('select count(*)::int c from public.ai_consensus_oauth_grants where origin_code_digest=$1', [dA])).rows[0].c === 0, 'no grant row and no refresh token were created');
      // (b) replay lands AFTER the grant exists: the grant is revoked
      const codeB = await mintCode(owner), dB = await digestOf(codeB);
      const gB = await exchange(codeB);
      check(gB.status === 200 && !(await dead(gidOf(gB.body.access_token as string))), 'normal exchange creates a live grant');
      check((await exchange(codeB)).status === 400 && await dead(gidOf(gB.body.access_token as string)), 'replayed code revokes the grant it produced');
      check((await q('select revoke_reason r from public.ai_consensus_oauth_grants where origin_code_digest=$1', [dB])).rows[0].r === 'code_reuse', 'reason recorded as code_reuse');
      // (c) real race: the same code presented twice at once, 25 times. Invariant: never a live grant afterwards.
      let bothWon = 0;
      for (let i = 0; i < 25; i++) {
        const code = await mintCode(owner), d = await digestOf(code);
        const [r1, r2] = await Promise.all([exchange(code), exchange(code)]);
        if (r1.status === 200 && r2.status === 200) bothWon++;
        check([r1, r2].every(r => r.status === 200 || r.status === 400 || r.status === 503), 'race outcomes are only success / invalid_grant / 503');
        check(await liveGrantsFor(d) === 0, `race ${i}: a replayed code never leaves a live grant`);
        for (const r of [r1, r2]) if (r.status === 200) check(await dead(gidOf(r.body.access_token as string)), `race ${i}: any access token handed out is already dead`);
      }
      check(bothWon === 0, 'a code can never succeed twice');
      n++;
      // (d) failure AFTER the one-time code was consumed: 503, no credentials, the code is spent, nothing is live
      const codeC = await mintCode(owner), dC = await digestOf(codeC);
      const failingStore = { ...refresh, async createGrant() { throw new Error('simulated storage failure'); } };
      const afterFail = await handleTokenRequest(form({ grant_type: 'authorization_code', code: codeC, redirect_uri: REDIRECT, client_id: 'claude', code_verifier: VERIFIER }), { ...deps(Math.floor(Date.now() / 1000)), refresh: failingStore });
      check(afterFail.status === 503 && afterFail.body.access_token === undefined, 'failure after consume answers 503 without credentials');
      check((await exchange(codeC)).status === 400 && await liveGrantsFor(dC) === 0, 'the burnt code cannot be used again and no grant exists (client must restart authorization)');
      // (e) the replay marker cannot be stored: 503, not a silent invalid_grant
      const brokenMark = await handleTokenRequest(form({ grant_type: 'authorization_code', code: codeC, redirect_uri: REDIRECT, client_id: 'claude', code_verifier: VERIFIER }), { ...deps(Math.floor(Date.now() / 1000)), refresh: { ...refresh, async revokeByCode() { throw new Error('simulated storage failure'); } } });
      check(brokenMark.status === 503 && brokenMark.body.error === 'temporarily_unavailable', 'replay-revocation failure is surfaced');
      n++;
    }

    // 15. a broken signing key must not burn credentials
    {
      const goodNow = Math.floor(Date.now() / 1000);
      const weak = { ...deps(goodNow), signingSecret: 'short' };
      const codeD = await mintCode(owner);
      const burned = await handleTokenRequest(form({ grant_type: 'authorization_code', code: codeD, redirect_uri: REDIRECT, client_id: 'claude', code_verifier: VERIFIER }), weak);
      check(burned.status === 503, 'unusable signing key: code exchange answers 503');
      check((await exchange(codeD)).status === 200, 'the one-time code was NOT consumed by the failed attempt');
      const live = await exchange(await mintCode(owner));
      const rtok = live.body.refresh_token as string;
      const noRotate = await handleTokenRequest(form({ grant_type: 'refresh_token', refresh_token: rtok, client_id: 'claude' }), weak);
      check(noRotate.status === 503, 'unusable signing key: refresh answers 503');
      check((await q('select rotated_at from public.ai_consensus_oauth_refresh_tokens where token_digest=$1', [await refreshTokenDigest(rtok)])).rows[0].rotated_at === null, 'refresh token was NOT rotated by the failed attempt');
      const recovered = await doRefresh(rtok);
      check(recovered.status === 200 && !(await dead(gidOf(recovered.body.access_token as string))), 'after the key is fixed the same refresh token still works (no re-authorization needed)');
      n++;
    }

    // 16. revoke: an EXPIRED access token still revokes its grant; others are silent no-ops
    {
      const now0 = Math.floor(Date.now() / 1000);
      const g = await exchange(await mintCode(owner));
      const gid2 = gidOf(g.body.access_token as string);
      const later = { ...deps(now0 + 10_000) };
      const foreignRevoke = await handleRevokeRequest(form({ token: g.body.access_token as string, client_id: 'chatgpt' }), later);
      check(foreignRevoke.status === 200 && !(await dead(gid2)), 'another client cannot revoke it (indistinguishable 200)');
      const expiredRevoke = await handleRevokeRequest(form({ token: g.body.access_token as string, client_id: 'claude' }), later);
      check(expiredRevoke.status === 200 && await dead(gid2), 'expired access token still revokes its grant');
      check((await q('select revoke_reason r from public.ai_consensus_oauth_grants where grant_id=$1', [gid2])).rows[0].r === 'client', 'reason recorded as client');
      n++;
    }

    // 17. contributions: owner isolation, atomicity and de-duplication on the real SQL
    {
      const mkRequest = async (ownerId: string) => (await q("insert into public.ai_consensus_requests (owner_id, origin, question, idempotency_key) values ($1,'claude','q', $2) returning id", [ownerId, crypto.randomUUID().replace(/-/g, '')])).rows[0].id as string;
      const store = createSupabaseConsensusStore(rpc as never);
      const reqA = await mkRequest(owner);
      const add = (who: string, req: string, content: string, agent = 'gpt') => store.addContribution(who, req, { agent, content });
      const first = await add(owner, reqA, 'answer one');
      check(typeof first === 'object' && first !== null && first.deduplicated === false && first.provenance === 'user_supplied', 'owner can add a contribution');
      check(await add(stranger, reqA, 'intruder') === null, 'another user cannot add to my request (no row, not an error)');
      check(await add(owner, crypto.randomUUID(), 'nowhere') === null, 'unknown request id answers not-found');
      check(await add(owner, reqA, 'answer one', 'claude') !== null && (await q('select count(*)::int c from public.ai_consensus_contributions where request_id=$1', [reqA])).rows[0].c === 2, 'same text from a different agent is a different contribution');
      const retry = await add(owner, reqA, 'answer one');
      check(typeof retry === 'object' && retry !== null && typeof first === 'object' && first !== null && retry.id === first.id && retry.deduplicated === true, 'identical retry returns the original (idempotent)');
      check((await q('select count(*)::int c from public.ai_consensus_contributions where request_id=$1', [reqA])).rows[0].c === 2, 'retry stored nothing new');
      const mine = await store.listContributions(owner, reqA), theirs = await store.listContributions(stranger, reqA);
      check(Array.isArray(mine) && mine.length === 2 && Array.isArray(theirs) && theirs.length === 0 && !JSON.stringify(theirs).includes('answer one'), 'listing never shows another owner\'s contributions');
      // 25 concurrent identical retries -> exactly one stored row, one non-duplicate answer
      const burst = await Promise.all(Array.from({ length: 25 }, () => add(owner, reqA, 'burst answer')));
      check(burst.every(r => typeof r === 'object' && r !== null) && burst.filter(r => typeof r === 'object' && r !== null && !r.deduplicated).length === 1, 'concurrent identical retries produce exactly one new row');
      check((await q("select count(*)::int c from public.ai_consensus_contributions where request_id=$1 and content='burst answer'", [reqA])).rows[0].c === 1, 'database holds exactly one copy');
      // concurrent ownership change: no write may land for a non-owner once the change is visible
      const reqB = await mkRequest(owner);
      const writers = Array.from({ length: 40 }, (_, i) => add(owner, reqB, 'race ' + i));
      const flip = pool.query('update public.ai_consensus_requests set owner_id=$1 where id=$2', [stranger, reqB]);
      const outcomes = await Promise.all([...writers, flip.then(() => 'flipped' as const)]);
      const stored = (await q('select count(*)::int c from public.ai_consensus_contributions where request_id=$1', [reqB])).rows[0].c as number;
      const acknowledged = outcomes.filter(o => typeof o === 'object' && o !== null && !('rowCount' in (o as object))).length;
      check(stored === acknowledged, `every stored contribution was acknowledged and every acknowledgement is stored (${stored} vs ${acknowledged})`);
      check(outcomes.every(o => o === 'flipped' || o === null || (typeof o === 'object' && o !== null)), 'no write produced an error during the ownership change');
      check(await add(owner, reqB, 'after the change') === null && theirsOnly(await add(stranger, reqB, 'new owner works')), 'after the change the old owner is refused and the new owner is accepted');
      n++;
      function theirsOnly(r: unknown) { return typeof r === 'object' && r !== null; }
    }

    // 12. housekeeping never resurrects anything
    check(typeof (await q('select public.purge_ai_consensus_oauth_expired() as p')).rows[0].p === 'number', 'purge runs');
    check((await q('select count(*)::int c from public.ai_consensus_oauth_grants where revoked_at is not null')).rows[0].c >= 5, 'revoked grants survive housekeeping'); n++;
    void newRefreshToken;
    return `OAuth refresh real-PostgreSQL ${n} check groups passed`;
  } finally { await appPool.end(); await pool.end(); }
}
