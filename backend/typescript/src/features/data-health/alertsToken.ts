/**
 * ADR 1242 D8 — the alerts token: the one credential for the two alerts
 * routes (`GET …/data-health/alerts`, `POST …/data-health/alerts/evaluate`).
 *
 * `OPENWOP_ALERTS_TOKEN` is read with `readSecretEnv` (so it may come from
 * Secret Manager, like `OPENWOP_ADMIN_TOKEN`) and hashed with the sanctioned
 * `hashToken` (ADR 0448) when the routes register. Each request hashes the
 * presented bearer and compares the two digests with `timingSafeEqual`. No
 * session is ever consulted: these paths are declared public (ADR 0915), so
 * the auth middleware lets them through with no principal, and this check is
 * the only gate.
 *
 * It is a separate secret from the admin token because it can do much less:
 * read the stored alert state, and ask for one install pass.
 */
import { timingSafeEqual } from 'node:crypto';
import type { Response } from 'express';
import { hashToken } from '../../host/capabilityToken.js';
import { readSecretEnv } from '../../host/secretEnv.js';

export const ALERTS_TOKEN_ENV = 'OPENWOP_ALERTS_TOKEN';
/** A token shorter than this is refused at boot: it would be guessable. */
export const ALERTS_TOKEN_MIN_LENGTH = 32;

let tokenHash: Buffer | null = null;

/**
 * Read and hash the token. Called when the routes register (boot). Unset or
 * empty means the routes answer 404 to everyone. A set but short token stops
 * the boot, the way an unknown recovery tier does.
 */
export function loadAlertsToken(): void {
  const raw = readSecretEnv(ALERTS_TOKEN_ENV);
  if (raw === undefined || raw === '') {
    tokenHash = null;
    return;
  }
  if (raw.length < ALERTS_TOKEN_MIN_LENGTH) {
    throw new Error(`${ALERTS_TOKEN_ENV} must be at least ${ALERTS_TOKEN_MIN_LENGTH} characters (ADR 1242 D8); generate one with: openssl rand -hex 32`);
  }
  tokenHash = Buffer.from(hashToken(raw), 'hex');
}

/** True only for `Authorization: Bearer <the token>`. Constant time in the token. */
export function alertsTokenMatches(authorization: string | undefined): boolean {
  if (tokenHash === null || typeof authorization !== 'string') return false;
  const m = /^Bearer (\S+)$/.exec(authorization);
  if (!m) return false;
  const presented = Buffer.from(hashToken(m[1]!), 'hex');
  return presented.length === tokenHash.length && timingSafeEqual(presented, tokenHash);
}

/**
 * The refusal: byte-for-byte the app's own "no route" answer
 * (`index.ts`'s catch-all), so a missing token, a wrong token and an unset
 * variable all look like a path that does not exist. No audit row.
 */
export function sendAlertsNotFound(res: Response): void {
  res.status(404).json({ error: 'not_found', message: 'No route matches this request.' });
}
