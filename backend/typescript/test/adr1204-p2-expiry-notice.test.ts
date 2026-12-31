/**
 * ADR 1204 P2 — a connection that cannot refresh gets ONE notice a week before it
 * ends, addressed to the people who can reconnect it, and a reconnect starts a new
 * window. A refreshing provider never gets one (its `expiresAt` is always near).
 * PLT-14: the same for any provider whose grant had an expiry and no refresh token.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { configureSecretResolver, setSecret } from '../src/byok/secretResolver.js';
import { setNotificationBackend } from '../src/notifications/emitter.js';
import { registerProvider } from '../src/features/connections/providerRegistry.js';
import { getConnection, upsertOAuthConnection } from '../src/features/connections/connectionsService.js';
import {
  EXPIRY_NOTICE_LEAD_MS,
  EXPIRY_NOTICE_TYPE,
  processExpiryNotices,
  reconnectByOf,
} from '../src/features/connections/expiryNotice.js';
import { processExpiringConnections } from '../src/features/connections/refreshDaemon.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const at = (ms: number) => new Date(ms).toISOString();
let storage: Storage;
let n = 0;
const tenant = () => `t-p2-${++n}`;

const provider = (id: string) => registerProvider({
  id, label: id, kind: 'oauth2', authFlow: 'pkce', reach: 'openapi', refreshable: true, consumerNodes: [], apiHosts: ['example.com'],
  scopes: { read: [{ key: 'r', label: 'r', scopes: ['r'] }] }, defaultScopes: ['r'],
  endpoints: { authorize: 'https://example.com/authorize', token: 'https://example.com/token' },
});

const connect = (tenantId: string, p: string, expiresAt: string, owner: { userId?: string; orgId?: string } = { userId: 'u-1' }) =>
  upsertOAuthConnection({ tenantId, provider: p, ...owner, displayName: `${p} account`, tokens: { accessToken: 'SECRET-TOKEN-VALUE', tokenType: 'Bearer', scopes: ['r'], expiresAt } });

const notices = async (tenantId: string) =>
  (await storage.listNotifications({ tenantId, limit: 100, includeArchived: true })).filter((r) => r.type === EXPIRY_NOTICE_TYPE);

beforeAll(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  configureSecretResolver({ storage, dataDir: mkdtempSync(join(tmpdir(), 'openwop-adr1204-p2-')) });
  setNotificationBackend(storage);
  provider('meta-ads');
  provider('google-ads');
  provider('crm-vendor');
});

describe('ADR 1204 P2 — connection expiry notice', () => {
  it('sends one notice to the owner, with the date and a link, and nothing secret', async () => {
    const t = tenant();
    const c = await connect(t, 'meta-ads', at(NOW + 3 * DAY));
    expect(await processExpiryNotices(storage, NOW)).toBe(1);
    expect(await processExpiryNotices(storage, NOW + 60_000)).toBe(0);
    const rows = await notices(t);
    expect(rows).toHaveLength(1);
    const [r] = rows;
    expect(r!.recipientUserId).toBe('u-1');
    expect(r!.recipientRole).toBeUndefined();
    expect(r!.actionUrl).toBe('/connections');
    expect(r!.title).toContain('2026-12-04');
    expect(r!.metadata).toMatchObject({ connectionId: c.connectionId, provider: 'meta-ads', expiresAt: c.expiresAt });
    expect(JSON.stringify(r)).not.toContain('SECRET-TOKEN-VALUE');
  });

  it('two instances on the same tick still send one notice', async () => {
    const t = tenant();
    await connect(t, 'meta-ads', at(NOW + 2 * DAY));
    const sent = await Promise.all([processExpiryNotices(storage, NOW), processExpiryNotices(storage, NOW)]);
    expect(sent.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await notices(t)).toHaveLength(1);
  });

  it('an org connection goes to the workspace admins, never a broadcast', async () => {
    const t = tenant();
    await connect(t, 'meta-ads', at(NOW + DAY), { orgId: 'org-client' });
    await processExpiryNotices(storage, NOW);
    const [r] = await notices(t);
    expect(r!.recipientUserId).toBeUndefined();
    expect(r!.recipientRole).toBe('admin');
  });

  it('says nothing outside the window, after the end, or for a provider that refreshes', async () => {
    const early = tenant();
    await connect(early, 'meta-ads', at(NOW + EXPIRY_NOTICE_LEAD_MS + DAY));
    const refreshing = tenant();
    await connect(refreshing, 'google-ads', at(NOW + 60 * 60 * 1000));
    const ended = tenant();
    await connect(ended, 'meta-ads', at(NOW - 60_000));
    await processExpiryNotices(storage, NOW);
    expect(await notices(early)).toHaveLength(0);
    expect(await notices(refreshing)).toHaveLength(0);
    expect(await notices(ended)).toHaveLength(0);
  });

  it('a reconnect with a new expiry gets its own notice', async () => {
    const t = tenant();
    await connect(t, 'meta-ads', at(NOW + 3 * DAY));
    await processExpiryNotices(storage, NOW);
    await connect(t, 'meta-ads', at(NOW + 5 * DAY)); // same identity: the row is reused, the expiry moves
    await processExpiryNotices(storage, NOW);
    expect(await notices(t)).toHaveLength(2);
  });

  it('reconnectByOf marks only an active, non-refreshing oauth2 row ending within the window', () => {
    const base = { kind: 'oauth2' as const, status: 'active' as const, provider: 'meta-ads', expiresAt: at(NOW + 3 * DAY) };
    expect(reconnectByOf(base, NOW)).toBe(base.expiresAt);
    expect(reconnectByOf({ ...base, status: 'needs-reconsent' }, NOW)).toBeUndefined();
    expect(reconnectByOf({ ...base, provider: 'google-ads' }, NOW)).toBeUndefined();
    expect(reconnectByOf({ ...base, kind: 'bearer' }, NOW)).toBeUndefined();
    expect(reconnectByOf({ ...base, expiresAt: undefined }, NOW)).toBeUndefined();
    expect(reconnectByOf({ ...base, expiresAt: at(NOW + EXPIRY_NOTICE_LEAD_MS + 1) }, NOW)).toBeUndefined();
    expect(reconnectByOf({ ...base, expiresAt: at(NOW) }, NOW)).toBeUndefined();
  });
});

describe('PLT-14 — a sign-in that cannot renew itself, whatever the provider', () => {
  const HOUR = 60 * 60 * 1000;
  // The row records whether the grant renews when it is WRITTEN, so the connect clock matters here.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }); });
  afterEach(() => { vi.useRealTimers(); });

  const grant = (tenantId: string, expiresAt: string | undefined, refreshToken?: string) =>
    upsertOAuthConnection({
      tenantId, provider: 'crm-vendor', userId: 'u-1', displayName: 'CRM account',
      tokens: { accessToken: 'SECRET-TOKEN-VALUE', tokenType: 'Bearer', scopes: ['r'], ...(expiresAt ? { expiresAt } : {}), ...(refreshToken ? { refreshToken } : {}) },
    });

  it('warns once, a week ahead, and not again on a repeat tick', async () => {
    const t = tenant();
    const c = await grant(t, at(NOW + 30 * DAY));
    expect(c.renews).toBe(false);
    await processExpiryNotices(storage, NOW);
    expect(await notices(t), 'a month out').toHaveLength(0);
    const near = NOW + 25 * DAY;
    await processExpiryNotices(storage, near);
    await processExpiryNotices(storage, near + 60_000);
    const rows = await notices(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.recipientUserId).toBe('u-1');
    expect(rows[0]!.title).toContain('2026-12-31');
    expect(reconnectByOf(c, near), 'the page offers Reconnect too').toBe(c.expiresAt);
  });

  it('never warns for one that renews, however near its expiry', async () => {
    const t = tenant();
    const c = await grant(t, at(NOW + 3 * DAY), 'REFRESH-VALUE');
    expect(c.renews).toBeUndefined();
    await processExpiryNotices(storage, NOW);
    expect(await notices(t)).toHaveLength(0);
    expect(reconnectByOf(c, NOW)).toBeUndefined();
  });

  it('never warns for a sign-in shorter than 24 hours', async () => {
    const t = tenant();
    for (const hours of [1, 23]) {
      const c = await grant(t, at(NOW + hours * HOUR));
      expect(c.renews, `${hours} h`).toBeUndefined();
      await processExpiryNotices(storage, NOW);
    }
    expect(await notices(t)).toHaveLength(0);
  });

  it('counts an exact 24-hour token although the row is written a moment after the exchange', async () => {
    const expiresAt = at(NOW + 24 * HOUR);
    vi.setSystemTime(NOW + 2_000);
    expect((await grant(tenant(), expiresAt)).renews).toBe(false);
  });

  it('a reconnect that brings a refresh token, or no expiry at all, ends the warning', async () => {
    const t = tenant();
    expect((await grant(t, at(NOW + 3 * DAY))).renews).toBe(false);
    expect((await grant(t, at(NOW + 3 * DAY), 'REFRESH-VALUE')).renews).toBeUndefined();
    expect((await grant(t, at(NOW + 3 * DAY))).renews).toBe(false);
    expect((await grant(t, undefined)).renews).toBeUndefined();
    await processExpiryNotices(storage, NOW);
    expect(await notices(t)).toHaveLength(0);
  });

  // A re-consent writes its secret, then its row. These crash between the two.
  const crashedConsent = (t: string, connectionId: string, tokens: { expiresAt?: string; refreshToken?: string }, grantedAt = NOW + 1_000) =>
    setSecret(`connection:${connectionId}`, JSON.stringify({
      accessToken: 'NEW-TOKEN', tokenType: 'Bearer', scopes: ['r'], ...tokens, generation: `${grantedAt.toString(36).padStart(10, '0')}.crashed`,
    }), { tenantId: t });

  it('a crashed reconnect that now renews sends no notice for the old end date', async () => {
    const t = tenant();
    const c = await grant(t, at(NOW + 3 * DAY));
    await crashedConsent(t, c.connectionId, { expiresAt: at(NOW + HOUR), refreshToken: 'REFRESH-VALUE' });
    await processExpiryNotices(storage, NOW);
    expect(await notices(t)).toHaveLength(0);
    const row = await getConnection(t, c.connectionId);
    expect(row?.expiresAt).toBe(at(NOW + HOUR));
    expect(row?.renews, 'a stale false would warn after every hourly refresh').toBeUndefined();
  });

  it('a reconnect that crashes after its notice still corrects the date on the page', async () => {
    const t = tenant();
    const c = await grant(t, at(NOW + 3 * DAY));
    await processExpiryNotices(storage, NOW);
    expect(await notices(t)).toHaveLength(1);
    await crashedConsent(t, c.connectionId, { expiresAt: at(NOW + 30 * DAY) });
    await processExpiryNotices(storage, NOW + 6 * 60_000);
    const row = await getConnection(t, c.connectionId);
    expect(row?.expiresAt).toBe(at(NOW + 30 * DAY));
    expect(reconnectByOf(row!, NOW + 6 * 60_000)).toBeUndefined();
    expect(await notices(t)).toHaveLength(1);
  });

  it('a check that loses its swap is retried after a few minutes, and its notice is still sent', async () => {
    const t = tenant();
    const c = await grant(t, at(NOW + 3 * DAY));
    await crashedConsent(t, c.connectionId, { expiresAt: at(NOW + 3 * DAY) });
    const swap = vi.spyOn(DurableCollection.prototype, 'compareAndSwap').mockResolvedValueOnce(false);
    try {
      await processExpiryNotices(storage, NOW);
      expect(swap).toHaveBeenCalledTimes(1);
      await processExpiryNotices(storage, NOW + 60_000);
      expect(swap, 'not checked again every minute').toHaveBeenCalledTimes(1);
      expect(await notices(t)).toHaveLength(0);
      await processExpiryNotices(storage, NOW + 6 * 60_000);
      expect(await notices(t)).toHaveLength(1);
    } finally {
      swap.mockRestore();
    }
  });

  it('a crashed reconnect that no longer renews is still warned about', async () => {
    const t = tenant();
    const c = await grant(t, at(NOW + 60_000), 'REFRESH-VALUE');
    await crashedConsent(t, c.connectionId, { expiresAt: at(NOW + 10 * DAY) });
    await processExpiringConnections(storage, NOW);
    expect(await getConnection(t, c.connectionId)).toMatchObject({ status: 'active', renews: false, expiresAt: at(NOW + 10 * DAY) });
    await processExpiryNotices(storage, NOW + 4 * DAY);
    expect(await notices(t)).toHaveLength(1);
  });

  it('a crashed reconnect is measured from when it was granted, and one with no expiry clears the old date', async () => {
    const t = tenant();
    const c = await grant(t, at(NOW + 2 * HOUR), 'REFRESH-VALUE');
    await crashedConsent(t, c.connectionId, { expiresAt: at(NOW + 25 * HOUR) });
    const endless = tenant();
    const e = await grant(endless, at(NOW + 2 * HOUR), 'REFRESH-VALUE');
    await crashedConsent(endless, e.connectionId, {});
    vi.setSystemTime(NOW + 2 * HOUR);
    await processExpiringConnections(storage, NOW + 2 * HOUR);
    expect((await getConnection(t, c.connectionId))?.renews).toBe(false);
    expect((await getConnection(endless, e.connectionId))?.expiresAt).toBeUndefined();
  });

  it('a row saved before the field existed says nothing until it reconnects', () => {
    const row = { kind: 'oauth2' as const, status: 'active' as const, provider: 'crm-vendor', expiresAt: at(NOW + 3 * DAY) };
    expect(reconnectByOf(row, NOW)).toBeUndefined();
    expect(reconnectByOf({ ...row, renews: false }, NOW)).toBe(row.expiresAt);
  });
});
