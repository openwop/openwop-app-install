/**
 * Campaign Studio PLT-14 — removing an ad platform connection tells the workspace admins.
 *  - Only an ads provider's connection, and only where an org uses that platform's sync
 *    (it has synced it, or saved settings for it).
 *  - One notice per connection, to the admins, never a tenant-wide broadcast.
 *  - It names the platform and the number of client workspaces, links to Connections,
 *    and says results MAY stop. It carries no secret.
 *  - Another tenant's orgs never count and never hear.
 *  - The feature registers it on the connection-revoked seam.
 *
 * Sabotage run, one at a time, each red here: no org check; no `claimOnce` gate; no
 * `recipientRole` (a broadcast); no platform filter in `orgsUsingSyncPlatform`; the
 * handler not registered in `feature.ts`. Removing the provider filter was not run.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { setNotificationBackend } from '../src/notifications/emitter.js';
import { fireConnectionRevoked } from '../src/host/connectionLifecycle.js';
import { claimSync, orgsUsingSyncPlatform, saveConnectorSettings } from '../src/features/campaign-connectors/syncService.js';
import { campaignConnectorsFeature } from '../src/features/campaign-connectors/feature.js';
import {
  REVOKED_AD_CONNECTION_NOTICE_TYPE, adPlatformOfProvider, noticeRevokedAdConnection,
} from '../src/features/campaign-connectors/revokedConnectionNotice.js';

let storage: Storage;
let n = 0;
const tenant = (): string => `t-plt14-${++n}`;
const notices = async (tenantId: string) =>
  (await storage.listNotifications({ tenantId, limit: 100, includeArchived: true })).filter((r) => r.type === REVOKED_AD_CONNECTION_NOTICE_TYPE);

beforeAll(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  setNotificationBackend(storage);
});

describe('PLT-14 — which provider is an ad platform', () => {
  it('maps the four ads providers and nothing else', () => {
    expect(['meta-ads', 'google-ads', 'tiktok-ads', 'linkedin-ads'].map(adPlatformOfProvider)).toEqual(['meta', 'google', 'tiktok', 'linkedin']);
    expect([undefined, '', 'gmail', 'meta', 'google-drive'].map(adPlatformOfProvider)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});

describe('PLT-14 — orgs that use a platform\'s sync', () => {
  it('counts an org that synced or saved settings, once, for that platform and tenant only', async () => {
    const t = tenant();
    const other = tenant();
    await claimSync(t, 'org-a', 'meta');
    await saveConnectorSettings(t, 'org-a', 'meta', { syncScope: 'dispatched' }, 'u-1');
    await saveConnectorSettings(t, 'org-b', 'meta', { syncScope: 'dispatched' }, 'u-1');
    await claimSync(t, 'org-c', 'google');
    await claimSync(other, 'org-z', 'meta');
    expect(await orgsUsingSyncPlatform(t, 'meta')).toEqual(['org-a', 'org-b']);
    expect(await orgsUsingSyncPlatform(t, 'google')).toEqual(['org-c']);
    expect(await orgsUsingSyncPlatform(t, 'tiktok')).toEqual([]);
  });
});

describe('PLT-14 — the notice', () => {
  it('goes once to the admins, names the platform and the count, links to Connections', async () => {
    const t = tenant();
    await claimSync(t, 'org-a', 'meta');
    await claimSync(t, 'org-b', 'meta');
    const e = { tenantId: t, connectionId: 'conn:1', provider: 'meta-ads' };
    expect(await noticeRevokedAdConnection(storage, e)).toBe(true);
    expect(await noticeRevokedAdConnection(storage, e)).toBe(false);
    const rows = await notices(t);
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    expect([r.recipientRole, r.recipientUserId, r.priority, r.actionUrl]).toEqual(['admin', undefined, 'high', '/connections']);
    expect(r.title).toBe('A Meta ads connection was removed');
    expect(r.message).toBe('Ad results from Meta for 2 client workspaces may stop updating. Check Connections and connect a Meta ads account if none is left.');
    expect(r.metadata).toMatchObject({ connectionId: 'conn:1', provider: 'meta-ads', platform: 'meta', orgCount: 2 });
  });

  it('one workspace reads as one', async () => {
    const t = tenant();
    await claimSync(t, 'org-a', 'linkedin');
    await noticeRevokedAdConnection(storage, { tenantId: t, connectionId: 'conn:li', provider: 'linkedin-ads' });
    expect((await notices(t))[0]!.message).toBe('Ad results from LinkedIn for 1 client workspace may stop updating. Check Connections and connect a LinkedIn ads account if none is left.');
  });

  it('a second connection of the same platform gets its own notice', async () => {
    const t = tenant();
    await claimSync(t, 'org-a', 'google');
    await noticeRevokedAdConnection(storage, { tenantId: t, connectionId: 'conn:g1', provider: 'google-ads' });
    await noticeRevokedAdConnection(storage, { tenantId: t, connectionId: 'conn:g2', provider: 'google-ads' });
    expect(await notices(t)).toHaveLength(2);
  });

  it('is silent for a provider that is not an ad platform, for a platform no org syncs, and for another tenant\'s orgs', async () => {
    const t = tenant();
    const other = tenant();
    await claimSync(t, 'org-a', 'meta');
    await claimSync(other, 'org-z', 'google');
    expect(await noticeRevokedAdConnection(storage, { tenantId: t, connectionId: 'c1', provider: 'gmail' })).toBe(false);
    expect(await noticeRevokedAdConnection(storage, { tenantId: t, connectionId: 'c2' })).toBe(false);
    expect(await noticeRevokedAdConnection(storage, { tenantId: t, connectionId: 'c3', provider: 'google-ads' })).toBe(false);
    expect(await notices(t)).toHaveLength(0);
    expect(await notices(other)).toHaveLength(0);
  });

  it('the feature registers it on the connection-revoked seam', async () => {
    const t = tenant();
    await claimSync(t, 'org-a', 'tiktok');
    // Only the storage is read by the pieces this case reaches before the handler is registered;
    // route registration needs an app, so the boot is given a recording stand-in.
    const app = new Proxy({}, { get: () => () => undefined });
    campaignConnectorsFeature.registerRoutes!({ app, storage } as unknown as Parameters<NonNullable<typeof campaignConnectorsFeature.registerRoutes>>[0]);
    await fireConnectionRevoked({ tenantId: t, connectionId: 'conn:tt', provider: 'tiktok-ads' });
    const rows = await notices(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).toBe('A TikTok ads connection was removed');
  });
});
