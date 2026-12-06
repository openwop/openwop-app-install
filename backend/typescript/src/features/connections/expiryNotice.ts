/**
 * ADR 1204 P2 — warn before a connection that cannot refresh runs out.
 *
 * A Meta sign-in stores a long-lived user token with no refresh token (ADR 1204
 * D3), so at `expiresAt` the connection simply stops working and the refresh
 * sweep leaves it needing reconnect. Scheduled posts would find that out by
 * failing. This sends ONE notice per expiry, `EXPIRY_NOTICE_LEAD_MS` ahead, to
 * the people who can reconnect it, and marks the row `reconnectBy` on the list
 * route so the Connections page offers Reconnect while it still works.
 *
 * - **Which connections:** active `oauth2` rows of a provider that cannot refresh
 *   (`META_LOGIN_PROVIDERS`), whose `expiresAt` is in the future and inside the
 *   lead window. A refreshing provider's `expiresAt` is always about an hour out,
 *   so it is excluded by provider, never by how near its expiry is.
 * - **Once per expiry:** a `claimOnce` on `(connectionId, expiresAt)`, the refresh
 *   daemon's fire-once lease. A reconnect writes a new `expiresAt`, so the next
 *   window gets its own notice. A claim is never released on failure (the storage
 *   contract), so a failed emit is logged and skipped rather than repeated.
 * - **Who hears:** a personal connection's owner (`recipientUserId`). An org or
 *   workspace connection goes to the workspace admins (`recipientRole: 'admin'`),
 *   who manage shared connections; never a tenant-wide broadcast.
 * - **What it says:** the connection's display name and the date only. No token,
 *   scope or provider error text.
 */
import type { Storage } from '../../storage/storage.js';
import { createLogger } from '../../observability/logger.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { listExpiringOAuthConnections, type Connection } from './connectionsService.js';
import { META_LOGIN_PROVIDERS } from './metaLogin.js';

const log = createLogger('connections.expiryNotice');

/** How far ahead of the end the notice goes out. */
export const EXPIRY_NOTICE_LEAD_MS = 7 * 24 * 60 * 60 * 1000;
export const EXPIRY_NOTICE_TYPE = 'openwop-app.connection.expiring';
export const EXPIRY_CLAIM_PREFIX = 'connections-expiry-notice:';
/** Claims outlive their window by a day, then are pruned. Past its `expiresAt` a
 *  row is no longer a candidate, so a pruned claim can never re-fire. */
export const EXPIRY_CLAIM_PRUNE_AGE_MS = EXPIRY_NOTICE_LEAD_MS + 24 * 60 * 60 * 1000;
/** Backstop per tick, as the refresh daemon has. */
const BATCH = 100;

/** The connection cannot refresh itself and ends inside the lead window. */
export function reconnectByOf(c: Pick<Connection, 'kind' | 'status' | 'provider' | 'expiresAt'>, now: number = Date.now()): string | undefined {
  if (c.kind !== 'oauth2' || c.status !== 'active' || !META_LOGIN_PROVIDERS.has(c.provider) || typeof c.expiresAt !== 'string') return undefined;
  const end = Date.parse(c.expiresAt);
  if (!Number.isFinite(end) || end <= now || end - now > EXPIRY_NOTICE_LEAD_MS) return undefined;
  return c.expiresAt;
}

/** Send each due notice once across the fleet. Returns how many THIS instance sent. */
export async function processExpiryNotices(storage: Storage, now: number = Date.now()): Promise<number> {
  const due = (await listExpiringOAuthConnections(EXPIRY_NOTICE_LEAD_MS, now))
    .filter((c) => reconnectByOf(c, now) !== undefined)
    .slice(0, BATCH);
  let sent = 0;
  for (const c of due) {
    const claim = await storage.claimOnce(`${EXPIRY_CLAIM_PREFIX}${c.connectionId}:${c.expiresAt}`, new Date(now).toISOString());
    if (!claim.claimed) continue;
    const day = c.expiresAt!.slice(0, 10);
    try {
      await getNotificationEmitter().emit({
        tenantId: c.tenantId,
        ...(c.userId ? { recipientUserId: c.userId } : { recipientRole: 'admin' }),
        type: EXPIRY_NOTICE_TYPE,
        priority: 'high',
        title: `Reconnect ${c.displayName.slice(0, 80)} before ${day}`,
        message: `Its sign-in ends on ${day} and cannot renew itself. Reconnect it before then so posts and workflows that use it keep working.`,
        actionUrl: '/connections',
        metadata: { connectionId: c.connectionId, provider: c.provider, expiresAt: c.expiresAt },
      });
      sent += 1;
    } catch (err) {
      log.warn('connection expiry notice failed', { connectionId: c.connectionId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return sent;
}
