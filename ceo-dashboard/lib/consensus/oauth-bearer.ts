import { parseRequestedScopes, type McpScope } from './oauth-contract';

/** Signed, short-lived OAuth bearer primitive. A production token endpoint must first
 * validate one-time authorization-code consumption and explicit owner consent.
 * Key material must come from a server-only secret manager; never NEXT_PUBLIC_*.
 * Revocation and key rotation are mandatory before production use.
 */
export type OAuthBearerClaims = {
  iss: string; aud: string; sub: string; client_id: string;
  iat: number; exp: number; jti: string; scope: string;
  /** Grant (refresh-token family) this access token belongs to. Revoking the grant kills it. */
  gid?: string;
};
const encoder = new TextEncoder();

/**
 * Thrown by verifyOAuthBearer ONLY when a revocation / grant lookup could not be answered
 * (storage outage). It is deliberately different from "token invalid" (which returns null):
 * the caller must answer 503 (retry later), not 401 (re-authenticate). Access is denied in both
 * cases; the distinction only decides what the client is told, so a transient outage does not
 * push a legitimate client into a needless re-authorization.
 */
export class OAuthBackendUnavailableError extends Error {
  constructor() { super('Authorization backend unavailable'); this.name = 'OAuthBackendUnavailableError'; }
}
function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}
function decodeJson(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}
function validClaims(c: OAuthBearerClaims, now: number, ignoreExpiry = false): boolean {
  return typeof c.iss === 'string' && c.iss.startsWith('https://') &&
    typeof c.aud === 'string' && c.aud.length > 0 &&
    typeof c.sub === 'string' && c.sub.length > 0 &&
    typeof c.client_id === 'string' && c.client_id.length > 0 &&
    typeof c.jti === 'string' && /^[0-9a-f]{32}$/.test(c.jti) &&
    Number.isSafeInteger(c.iat) && c.iat <= now &&
    Number.isSafeInteger(c.exp) && (ignoreExpiry || c.exp > now) && c.exp - c.iat <= 900 &&
    parseRequestedScopes(c.scope) !== null &&
    (c.gid === undefined || (typeof c.gid === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(c.gid)));
}
async function keyFor(secret: string): Promise<CryptoKey> {
  if (typeof secret !== 'string' || encoder.encode(secret).length < 32) throw new Error('Signing secret too short');
  return crypto.subtle.importKey('raw', encoder.encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['sign','verify']);
}
/**
 * True when `secret` can sign access tokens. Token endpoints call this BEFORE consuming a one-time
 * authorization code or rotating a refresh token, so a signing misconfiguration answers 503 while the
 * client still holds a usable credential, instead of burning it.
 */
export async function signingKeyUsable(secret: unknown): Promise<boolean> {
  try {
    const key = await keyFor(secret as string);
    await crypto.subtle.sign('HMAC', key, encoder.encode('probe'));
    return true;
  } catch { return false; }
}
export async function issueOAuthBearer(input: {
  issuer: string; audience: string; subject: string; clientId: string;
  scopes: readonly McpScope[]; nowSeconds: number; secret: string; grantId?: string;
}): Promise<string | null> {
  try {
    if (!Array.isArray(input.scopes) || !input.scopes.length) return null;
    const jti = Array.from(crypto.getRandomValues(new Uint8Array(16)), b=>b.toString(16).padStart(2,'0')).join('');
    const claims: OAuthBearerClaims = {
      iss:input.issuer,aud:input.audience,sub:input.subject,client_id:input.clientId,
      iat:input.nowSeconds,exp:input.nowSeconds+600,jti,scope:input.scopes.join(' '),
      ...(input.grantId ? { gid: input.grantId } : {}),
    };
    if (!validClaims(claims,input.nowSeconds)) return null;
    const key=await keyFor(input.secret);
    const payload=b64url(encoder.encode(JSON.stringify({alg:'HS256',typ:'at+jwt'})))+'.'+
      b64url(encoder.encode(JSON.stringify(claims)));
    const sig=await crypto.subtle.sign('HMAC',key,encoder.encode(payload));
    return payload+'.'+b64url(new Uint8Array(sig));
  } catch { return null; }
}
export async function verifyOAuthBearer(token: unknown, expected: {
  issuer: string; audience: string; nowSeconds: number; secret: string;
  /**
   * Previous signing secrets, accepted for VERIFICATION ONLY (never used to issue). Access tokens live
   * 10 minutes, so a previous secret can be dropped from configuration 10+ minutes after rotation.
   */
  previousSecrets?: readonly string[];
  isRevoked: (jti: string) => Promise<boolean>;
  /** Grant-level revocation. Tokens carrying a gid are rejected when this is missing (fail closed). */
  isGrantDead?: (grantId: string) => Promise<boolean>;
  /** Production MCP calls require a grant-bound token so owner/client revocation takes effect at once. */
  requireGrant?: boolean;
  /**
   * REVOCATION ENDPOINT ONLY. Accept a correctly signed token whose lifetime has ended, so a client that logs
   * out with an expired access token still revokes its grant. Everything else is still verified.
   */
  ignoreExpiry?: boolean;
}): Promise<OAuthBearerClaims | null> {
  try {
    if (typeof token !== 'string' || token.length > 4096 ||
        !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return null;
    const parts=token.split('.');
    const header=decodeJson(parts[0]);
    if (!header || typeof header !== 'object' || Array.isArray(header) ||
        (header as Record<string,unknown>).alg !== 'HS256' ||
        (header as Record<string,unknown>).typ !== 'at+jwt' ||
        Object.keys(header).length !== 2) return null;
    const key=await keyFor(expected.secret);
    const signature=Buffer.from(parts[2],'base64url');
    // Node's base64url decoder accepts noncanonical trailing pad bits. Reject altered
    // encodings even when they decode to the very same signature bytes.
    if (signature.length!==32 || signature.toString('base64url')!==parts[2]) return null;
    const signedData=encoder.encode(parts[0]+'.'+parts[1]);
    let signatureOk=await crypto.subtle.verify('HMAC',key,signature,signedData);
    if (!signatureOk) {
      // Rotation window: try previous secrets. A malformed previous secret is skipped, never trusted.
      for (const previous of expected.previousSecrets ?? []) {
        let previousKey: CryptoKey;
        try { previousKey=await keyFor(previous); } catch { continue; }
        if (await crypto.subtle.verify('HMAC',previousKey,signature,signedData)) { signatureOk=true; break; }
      }
    }
    if (!signatureOk) return null;
    // Reject alternate base64url representations of the signed header/payload too.
    // A cryptographically valid signature must not authorize noncanonical encodings.
    if (Buffer.from(parts[0], 'base64url').toString('base64url') !== parts[0] ||
        Buffer.from(parts[1], 'base64url').toString('base64url') !== parts[1]) return null;
    const claims=decodeJson(parts[1]) as OAuthBearerClaims;
    if (!claims || typeof claims !== 'object' || Array.isArray(claims) ||
        !validClaims(claims,expected.nowSeconds,expected.ignoreExpiry===true) ||
        claims.iss!==expected.issuer || claims.aud!==expected.audience ||
        !Number.isSafeInteger(expected.nowSeconds)) return null;
    // Structural rejections come BEFORE any lookup, so only a token that is otherwise valid can reach storage.
    if (expected.requireGrant && !claims.gid) return null;
    if (claims.gid && !expected.isGrantDead) return null;
    // From here on a thrown lookup means "could not decide" (outage), not "invalid token".
    let revoked: boolean;
    try { revoked = await expected.isRevoked(claims.jti); } catch { throw new OAuthBackendUnavailableError(); }
    if (revoked) return null;
    if (claims.gid) {
      let dead: boolean;
      try { dead = await expected.isGrantDead!(claims.gid); } catch { throw new OAuthBackendUnavailableError(); }
      if (dead) return null;
    }
    return claims;
  } catch (e) {
    if (e instanceof OAuthBackendUnavailableError) throw e;
    return null;
  }
}
