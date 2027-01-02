import { loadRegisteredClients, oauthGatesOpen, type RegisteredClient } from './oauth-config';

/** Framework-free so it can be unit-tested without Next.js. */
export type OAuthRuntime = {
  clients: RegisteredClient[]; issuer: string; secret: string; dcr: boolean;
  /** Verification-only secrets for a rotation window (CONSENSUS_OAUTH_SIGNING_SECRET_PREVIOUS, comma separated). */
  previousSecrets: string[];
};
/**
 * Previous secrets are optional. Any malformed entry (too short, duplicate of the current secret, more
 * than 2) disables the whole runtime: a typo during rotation must fail closed, not silently drop keys.
 */
function parsePreviousSecrets(raw: string | undefined, current: string): string[] | null {
  if (raw === undefined || raw.trim() === '') return [];
  const list = raw.split(',').map(v => v.trim());
  if (list.length > 2 || list.some(v => v.length < 32 || v === current) || new Set(list).size !== list.length) return null;
  return list;
}
/** Returns null (=> 503) unless every gate and every required secret is present. */
export function loadRuntime(origin: string, env: Record<string, string | undefined> = process.env): OAuthRuntime | null {
  if (!oauthGatesOpen(env)) return null;
  // DCR is a fourth, separate gate (default off). With it on, static clients become optional.
  const dcr = env.CONSENSUS_OAUTH_DCR_ENABLED === 'true';
  const clients = env.CONSENSUS_OAUTH_CLIENTS ? loadRegisteredClients(env.CONSENSUS_OAUTH_CLIENTS) : (dcr ? [] : null);
  const issuer = env.CONSENSUS_OAUTH_ISSUER;
  const secret = env.CONSENSUS_OAUTH_SIGNING_SECRET;
  if (!clients || !issuer || issuer !== origin || !origin.startsWith('https://') ||
      !secret || secret.length < 32) return null;
  const previousSecrets = parsePreviousSecrets(env.CONSENSUS_OAUTH_SIGNING_SECRET_PREVIOUS, secret);
  if (!previousSecrets) return null;
  return { clients, issuer, secret, dcr, previousSecrets };
}
