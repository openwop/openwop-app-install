/**
 * ADR 1204 P2 — a connection that cannot refresh gets ONE notice a week before it
 * ends, addressed to the people who can reconnect it, and a reconnect starts a new
 * window. A refreshing provider never gets one (its `expiresAt` is always near).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { configureSecretResolver } from '../src/byok/secretResolver.js';
import { setNotificationBackend } from '../src/notifications/emitter.js';
import { registerProvider } from '../src/features/connections/providerRegistry.js';
import { upsertOAuthConnection } from '../src/features/connections/connectionsService.js';
import {
  EXPIRY_NOTICE_LEAD_MS,
  EXPIRY_NOTICE_TYPE,
  processExpiryNotices,
  reconnectByOf,
} from '../src/features/connections/expiryNotice.js';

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
