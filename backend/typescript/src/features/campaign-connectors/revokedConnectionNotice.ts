/**
 * Campaign Studio PLT-14 — say so when an ad platform connection is removed.
 *
 * Ad results reach this app through a connection (`host/adsAdapter` `PLATFORM_PROVIDER`).
 * When that connection is revoked the sync stops, and until now the only sign was a
 * "last attempt failed" line on the Campaign Performance page for whoever opened it.
 * This sends one notice to the workspace admins, who manage shared connections (the
 * `connections/expiryNotice.ts` rule), naming the platform and how many client
 * workspaces have pulled its results.
 *
 * What it does NOT claim: that every sync has stopped. A sync runs through its run
 * owner's connection and this app does not record which one served it, so another
 * connection of the same platform may still work. The notice says results MAY stop and
 * points at Connections.
 *
 * - **Which revokes:** a connection of an ads provider, in a tenant where at least one
 *   org has synced that platform or saved sync settings for it. Any other revoke is silent.
 * - **Once per connection:** a `claimOnce` on the connection id, so a handler that runs
 *   twice for one revoke sends one notice.
 * - **Best-effort:** the seam swallows a handler's failure; this logs it first.
 */
import type { Storage } from '../../storage/storage.js';
import { createLogger } from '../../observability/logger.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { PLATFORM_PROVIDER } from '../../host/adsAdapter.js';
import type { ConnectionRevokedEvent } from '../../host/connectionLifecycle.js';
import { orgsUsingSyncPlatform } from './syncService.js';

const log = createLogger('campaign-connectors.revokedConnectionNotice');

export const REVOKED_AD_CONNECTION_NOTICE_TYPE = 'openwop-app.campaign-connectors.ad-connection-revoked';
export const REVOKED_AD_CONNECTION_CLAIM_PREFIX = 'campaign-connectors-revoked-notice:';

const PLATFORM_NAME: Readonly<Record<string, string>> = { meta: 'Meta', google: 'Google', tiktok: 'TikTok', linkedin: 'LinkedIn' };

/** The ad platform a connection provider serves, or `undefined` for any other provider. */
export function adPlatformOfProvider(provider: string | undefined): string | undefined {
  if (!provider) return undefined;
  return Object.entries(PLATFORM_PROVIDER).find(([, p]) => p === provider)?.[0];
}

/** Returns `true` when a notice was sent. */
export async function noticeRevokedAdConnection(storage: Storage, e: ConnectionRevokedEvent, now: number = Date.now()): Promise<boolean> {
  const platform = adPlatformOfProvider(e.provider);
  if (!platform) return false;
  const orgs = await orgsUsingSyncPlatform(e.tenantId, platform);
  if (orgs.length === 0) return false;
  const claim = await storage.claimOnce(`${REVOKED_AD_CONNECTION_CLAIM_PREFIX}${e.tenantId}:${e.connectionId}`, new Date(now).toISOString());
  if (!claim.claimed) return false;
  const name = PLATFORM_NAME[platform] ?? platform;
  try {
    await getNotificationEmitter().emit({
      tenantId: e.tenantId,
      recipientRole: 'admin',
      type: REVOKED_AD_CONNECTION_NOTICE_TYPE,
      priority: 'high',
      title: `A ${name} ads connection was removed`,
      message: orgs.length === 1
        ? `Ad results from ${name} for 1 client workspace may stop updating. Check Connections and connect a ${name} ads account if none is left.`
        : `Ad results from ${name} for ${orgs.length} client workspaces may stop updating. Check Connections and connect a ${name} ads account if none is left.`,
      actionUrl: '/connections',
      metadata: { connectionId: e.connectionId, provider: e.provider, platform, orgCount: orgs.length },
    });
    return true;
  } catch (err) {
    log.warn('revoked ad connection notice failed', { connectionId: e.connectionId, error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}
