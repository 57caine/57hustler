import { issueOAuthBearer, OAuthBackendUnavailableError, verifyOAuthBearer } from './oauth-bearer';
import { handleRevokeRequest, handleTokenRequest, type TokenDeps } from './oauth-token-endpoint';
import { newRefreshToken, refreshTokenDigest, validRefreshTokenFormat, type RefreshStore, type RotateResult } from './oauth-refresh';
import { parseAuthorizationRequest } from './oauth-authorization-request';
import { decideConsent, prepareConsent } from './oauth-authorize-flow';
import type { AtomicCodeStore, StoredAuthorizationCode } from './oauth-code-exchange';

function check(v: unknown, label: string): asserts v { if (!v) throw new Error('FAILED: ' + label); }
const ISSUER = 'https://dash.example', AUD = ISSUER + '/api/consensus/mcp', SECRET = 'z'.repeat(48);
const GID = '0b1c7a52-3f1d-4a0e-9a53-2f6c0d5b7e11';
const base = { issuer: ISSUER, audience: AUD, secret: SECRET };

/** Pure-logic checks (no database). The SQL semantics are verified against real PostgreSQL elsewhere. */
export async function testOAuthGrantBearerAndEndpoint(): Promise<string> {
  let n = 0;
  const now = 5_000_000;
  const tok = await issueOAuthBearer({ ...base, subject: 'owner', clientId: 'claude', scopes: ['consensus.read'], nowSeconds: now, grantId: GID });
  check(tok, 'grant-bound token issued'); n++;
  const live = { ...base, nowSeconds: now + 1, isRevoked: async () => false, isGrantDead: async () => false };
  check((await verifyOAuthBearer(tok, live))?.gid === GID, 'gid claim round-trips'); n++;
  check((await verifyOAuthBearer(tok, { ...live, isGrantDead: async () => true })) === null, 'dead grant rejects an otherwise valid token'); n++;
  check((await verifyOAuthBearer(tok, { ...live, isGrantDead: undefined })) === null, 'grant-bound token without a grant checker fails closed'); n++;
  let grantOutage: unknown = null;
  try { await verifyOAuthBearer(tok, { ...live, isGrantDead: async () => { throw new Error('db down'); } }); } catch (e) { grantOutage = e; }
  check(grantOutage instanceof OAuthBackendUnavailableError, 'grant store outage denies access AND is reported as a backend failure (503), not as an invalid token'); n++;
  const legacy = await issueOAuthBearer({ ...base, subject: 'owner', clientId: 'claude', scopes: ['consensus.read'], nowSeconds: now });
  check(legacy && (await verifyOAuthBearer(legacy, { ...live, requireGrant: true })) === null, 'requireGrant rejects tokens that cannot be revoked per grant'); n++;
  check(await issueOAuthBearer({ ...base, subject: 'owner', clientId: 'claude', scopes: ['consensus.read'], nowSeconds: now, grantId: 'not-a-uuid' }) === null, 'malformed gid refused at issue'); n++;

  check(validRefreshTokenFormat(newRefreshToken()) && !validRefreshTokenFormat('short') && !validRefreshTokenFormat(tok), 'refresh token format (an access JWT is never a refresh token)'); n++;
  check(newRefreshToken() !== newRefreshToken(), 'refresh tokens are random'); n++;
  const a = await refreshTokenDigest('x'.repeat(43)), b = await refreshTokenDigest('x'.repeat(43));
  check(a === b && /^[0-9a-f]{64}$/.test(a), 'digest deterministic hex'); n++;

  // Endpoint input policy (store is a recording stub that must NOT be reached on bad input).
  const calls: string[] = [];
  const store: RefreshStore = {
    async createGrant() { calls.push('create'); return true; },
    async rotate(): Promise<RotateResult> { calls.push('rotate'); return { status: 'invalid' }; },
    async revokeRefreshToken() { calls.push('revokeRefresh'); return null; },
    async revokeGrant() { calls.push('revokeGrant'); return true; },
    async revokeByCode() { calls.push('revokeByCode'); return true; },
    async grantIsDead() { return false; },
    async listGrants() { return []; },
  };
  const codes: AtomicCodeStore = { async consumeOnce(): Promise<StoredAuthorizationCode | null> { calls.push('consume'); return null; } };
  const deps: TokenDeps = { clients: [{ clientId: 'claude', redirectUris: ['https://claude.ai/api/mcp/auth_callback'] }], issuer: ISSUER, signingSecret: SECRET, nowSeconds: now, codes, refresh: store };
  const f = (o: string) => new URLSearchParams(o);
  const rt = newRefreshToken();
  check((await handleTokenRequest(f('grant_type=password&client_id=claude'), deps)).body.error === 'unsupported_grant_type', 'password grant refused'); n++;
  check((await handleTokenRequest(f(`grant_type=refresh_token&refresh_token=${rt}&client_id=claude&scope=consensus.write`), deps)).body.error === 'invalid_request', 'scope escalation parameter refused'); n++;
  check((await handleTokenRequest(f(`grant_type=refresh_token&refresh_token=${rt}&refresh_token=${rt}&client_id=claude`), deps)).body.error === 'invalid_request', 'duplicate parameters refused'); n++;
  check((await handleTokenRequest(f(`grant_type=refresh_token&refresh_token=${rt}&client_id=other`), deps)).body.error === 'invalid_client', 'unregistered client refused'); n++;
  check((await handleTokenRequest(f('grant_type=refresh_token&refresh_token=notvalid&client_id=claude'), deps)).body.error === 'invalid_grant', 'malformed refresh token refused'); n++;
  check(calls.length === 0, 'no storage access for malformed requests'); n++;
  check((await handleTokenRequest(f(`grant_type=refresh_token&refresh_token=${rt}&client_id=claude`), deps)).body.error === 'invalid_grant' && calls.join() === 'rotate', 'unknown token -> invalid_grant after one rotate attempt'); n++;
  const down: RefreshStore = { ...store, async rotate() { throw new Error('db down'); } };
  const outage = await handleTokenRequest(f(`grant_type=refresh_token&refresh_token=${rt}&client_id=claude`), { ...deps, refresh: down });
  check(outage.status === 503 && outage.body.error === 'temporarily_unavailable', 'storage outage is 503, never invalid_grant (client keeps its token)'); n++;
  const rev = await handleRevokeRequest(f(`token=${rt}&client_id=claude&token_type_hint=id_token`), deps);
  check(rev.status === 400 && rev.body.error === 'unsupported_token_type', 'unsupported token type hint'); n++;
  const revDown = await handleRevokeRequest(f(`token=${rt}&client_id=claude`), { ...deps, refresh: { ...store, async revokeRefreshToken() { throw new Error('db down'); } } });
  check(revDown.status === 503, 'revocation outage is reported, not silently 200'); n++;
  // RFC 8707 resource indicator + RFC 9207 iss, as sent/expected by the official ChatGPT and Claude clients.
  const RES = ISSUER + '/api/consensus/mcp';
  check((await handleTokenRequest(f(`grant_type=refresh_token&refresh_token=${rt}&client_id=claude&resource=${encodeURIComponent('https://evil.example/mcp')}`), deps)).body.error === 'invalid_target', 'token request for a foreign resource refused'); n++;
  check((await handleTokenRequest(f(`grant_type=refresh_token&refresh_token=${rt}&client_id=claude&resource=${encodeURIComponent(RES)}`), deps)).body.error === 'invalid_grant', 'token request with OUR resource proceeds'); n++;
  const REDIR = 'https://claude.ai/api/mcp/auth_callback';
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  const authQ = (extra: Record<string, string> = {}) => new URLSearchParams({ response_type: 'code', client_id: 'claude', redirect_uri: REDIR, state: 'abcdefghijklmnop1234', code_challenge: challenge, code_challenge_method: 'S256', scope: 'consensus.read', ...extra });
  const regs = [{ clientId: 'claude', name: 'Claude', redirectUris: [REDIR] }];
  check(parseAuthorizationRequest(authQ(), regs, RES) !== null, 'authorization request without resource still accepted'); n++;
  check(parseAuthorizationRequest(authQ({ resource: RES }), regs, RES) !== null, 'authorization request with the MCP resource accepted'); n++;
  check(parseAuthorizationRequest(authQ({ resource: 'https://evil.example/mcp' }), regs, RES) === null, 'authorization request for another resource refused'); n++;
  check(parseAuthorizationRequest(authQ({ resource: RES }), regs) === null, 'resource refused when the server did not declare one (legacy callers)'); n++;
  const dup = authQ({ resource: RES }); dup.append('resource', RES);
  check(parseAuthorizationRequest(dup, regs, RES) === null, 'duplicate resource refused'); n++;
  const q = authQ({ resource: RES });
  const view = await prepareConsent({ query: q, clients: regs, subject: 'owner', secret: SECRET, nowSeconds: now, expectedResource: RES });
  check(view, 'consent prepared for a request carrying resource'); n++;
  const written: string[] = [];
  const decided = await decideConsent({ query: q, clients: regs, subject: 'owner', secret: SECRET, csrfToken: view.csrf, approve: true, nowSeconds: now, expectedResource: RES, issuer: ISSUER, writer: { async create(d) { written.push(d); return true; } } });
  check(decided.kind === 'redirect' && new URL(decided.location).searchParams.get('iss') === ISSUER && new URL(decided.location).searchParams.get('code'), 'approved redirect carries code + iss (RFC 9207)'); n++;
  const denied = await decideConsent({ query: q, clients: regs, subject: 'owner', secret: SECRET, csrfToken: view.csrf, approve: false, nowSeconds: now, expectedResource: RES, issuer: ISSUER, writer: { async create() { return true; } } });
  check(denied.kind === 'redirect' && new URL(denied.location).searchParams.get('error') === 'access_denied' && new URL(denied.location).searchParams.get('iss') === ISSUER, 'denial redirect carries iss too'); n++;
  // ---- #252: authorization-code replay, post-consume failures, signing preflight, revoke semantics ----
  const VERIFIER = 'v'.repeat(64);
  const challenge2 = Buffer.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(VERIFIER)))).toString('base64url');
  const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
  const record = (): StoredAuthorizationCode => ({ clientId: 'claude', redirectUri: REDIRECT, subject: 'owner', challenge: challenge2, scopes: ['consensus.read'], consentedAtSeconds: now - 5, expiresAtSeconds: now + 300 });
  const codeForm = f(`grant_type=authorization_code&code=${'c'.repeat(43)}&redirect_uri=${encodeURIComponent(REDIRECT)}&client_id=claude&code_verifier=${VERIFIER}`);
  const log: string[] = [];
  const okCodes: AtomicCodeStore = { async consumeOnce() { log.push('consume'); return record(); } };
  const spent: AtomicCodeStore = { async consumeOnce() { log.push('consume'); return null; } };
  const mk = (over: Partial<RefreshStore>): RefreshStore => ({ ...store, ...over });

  // (a) happy path creates exactly one grant
  log.length = 0;
  const happy = await handleTokenRequest(codeForm, { ...deps, codes: okCodes, refresh: mk({ async createGrant() { log.push('create'); return true; } }) });
  check(happy.status === 200 && typeof happy.body.access_token === 'string' && log.join() === 'consume,create', 'code exchange creates one grant'); n++;
  // (b) the grant was refused because the code was replayed meanwhile: invalid_grant, NO token, nothing live
  const raced = await handleTokenRequest(codeForm, { ...deps, codes: okCodes, refresh: mk({ async createGrant() { return false; } }) });
  check(raced.status === 400 && raced.body.error === 'invalid_grant' && raced.body.access_token === undefined && raced.body.refresh_token === undefined, 'replay recorded before grant creation yields invalid_grant and no credentials'); n++;
  // (c) storage failure AFTER the one-time code was consumed: 503 (distinguishable), no credentials; the code is spent
  const afterConsume = await handleTokenRequest(codeForm, { ...deps, codes: okCodes, refresh: mk({ async createGrant() { throw new Error('db down'); } }) });
  check(afterConsume.status === 503 && afterConsume.body.error === 'temporarily_unavailable' && afterConsume.body.access_token === undefined, 'failure after consume is 503 with no credentials'); n++;
  log.length = 0;
  const again = await handleTokenRequest(codeForm, { ...deps, codes: spent, refresh: mk({ async revokeByCode() { log.push('revokeByCode'); return false; } }) });
  check(again.status === 400 && again.body.error === 'invalid_grant' && log.join() === 'consume,revokeByCode', 'retrying a spent code is invalid_grant and records the replay'); n++;
  // (d) the replay marker could not be written: NOT swallowed -> 503, distinguishable from a plain invalid_grant
  const markFail = await handleTokenRequest(codeForm, { ...deps, codes: spent, refresh: mk({ async revokeByCode() { throw new Error('db down'); } }) });
  check(markFail.status === 503 && markFail.body.error === 'temporarily_unavailable', 'replay-revocation storage failure is surfaced (503), not swallowed into invalid_grant'); n++;
  // (e) a grant created for a request whose access token cannot be signed is revoked (never left live)
  // -> the signing preflight makes this unreachable; with a broken secret nothing is consumed at all:
  log.length = 0;
  const weak = { ...deps, signingSecret: 'short', codes: { async consumeOnce() { log.push('consume'); return record(); } }, refresh: mk({ async createGrant() { log.push('create'); return true; } }) };
  const weakCode = await handleTokenRequest(codeForm, weak);
  check(weakCode.status === 503 && log.length === 0, 'unusable signing key: 503 BEFORE the one-time code is consumed'); n++;
  const weakRefresh = await handleTokenRequest(f(`grant_type=refresh_token&refresh_token=${rt}&client_id=claude`), { ...weak, refresh: mk({ async rotate(): Promise<RotateResult> { log.push('rotate'); return { status: 'invalid' }; } }) });
  check(weakRefresh.status === 503 && log.length === 0, 'unusable signing key: 503 BEFORE the refresh token is rotated (client keeps its token)'); n++;

  // (f) revoke: expired access token still revokes its own grant; foreign / unknown / garbage are indistinguishable no-ops
  const revoked: string[] = [];
  const revStore = mk({ async revokeGrant(g, reason, guard) { revoked.push(`${g}:${reason}:${guard?.clientId}`); return true; }, async revokeRefreshToken() { revoked.push('refresh'); return null; } });
  const revDeps = { ...deps, nowSeconds: now + 100_000, refresh: revStore };
  const expiredOwn = await handleRevokeRequest(f(`token=${tok}&client_id=claude`), revDeps);
  check(expiredOwn.status === 200 && revoked.join() === `${GID}:client:claude`, 'an EXPIRED access token of this client still revokes its grant'); n++;
  revoked.length = 0;
  const other = { ...revDeps, clients: [...deps.clients, { clientId: 'chatgpt', redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'] }] };
  const foreign = await handleRevokeRequest(f(`token=${tok}&client_id=chatgpt`), other);
  const garbage = await handleRevokeRequest(f('token=garbage.token.value&client_id=claude'), revDeps);
  const tokText = String(tok); // (earlier type-guard narrowing left `tok` as never)
  const forged = await handleRevokeRequest(f(`token=${tokText.slice(0, -3)}AAA&client_id=claude`), revDeps);
  const unknownRefresh = await handleRevokeRequest(f(`token=${newRefreshToken()}&client_id=claude`), revDeps);
  check(revoked.join() === 'refresh', 'a foreign client, garbage and forged tokens never revoke anything');
  check([foreign, garbage, forged, unknownRefresh, expiredOwn].every(r => r.status === 200 && JSON.stringify(r.body) === '{}'), 'every revoke outcome answers identically (no validity oracle)'); n++;
  // (g) signing-key rotation: a token signed with the PREVIOUS key can still be revoked during the window
  const oldKey = 'p'.repeat(48);
  const oldTok = await issueOAuthBearer({ ...base, secret: oldKey, subject: 'owner', clientId: 'claude', scopes: ['consensus.read'], nowSeconds: now, grantId: GID });
  revoked.length = 0;
  await handleRevokeRequest(f(`token=${oldTok}&client_id=claude`), { ...revDeps, previousSecrets: [oldKey] });
  check(revoked.join() === `${GID}:client:claude`, 'revocation recognises tokens signed with a previous key'); n++;
  revoked.length = 0;
  await handleRevokeRequest(f(`token=${oldTok}&client_id=claude`), revDeps);
  check(revoked.length === 0, 'without the previous key the old token is simply unknown'); n++;
  return `OAuth grant-bound bearer and token endpoint policy ${n} checks passed`;
}
