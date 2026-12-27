/**
 * CAPI delivery transport (ADR 0297 D1 follow-on) — the last recorded code
 * follow-on of the Funnel Program:
 *  - adapter.sendConversion posts a Meta CAPI event through the Connections
 *    broker with the OAuth token, the platform-side dedup event_id, and the
 *    HASHED identifier only (never a raw address on the wire);
 *  - unsupported platforms (google) and missing connections report honestly
 *    (unsupported / no_connection), never throw;
 *  - dispatchQueuedConversions + the transport: queued rows flip `sent` on a
 *    successful platform post; the platform filter keeps google-pixel orgs
 *    from wedging the queue; a transport failure leaves the row queued; the relayed
 *    raw address is hashed before it reaches the wire (asserted on the posted body).
 *
 * Tracker TST-CBT-2 (PII: only hashed identifiers leave the host). Red when: the Meta
 * events path or the dedup event_id changes; the relay stores/sends the raw address
 * instead of its sha256; linkedin is treated as wired; tiktok/google send while not
 * sandbox-verified; a missing connection reads as `failed`; the platform filter is
 * dropped (google pixels wedge the queue); a transport failure is recorded as sent
 * (w67g1-capi-* probes, wave 67).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { makeAdsAdapter } from '../src/host/adsAdapter.js';
import { __resetConnectionsStore, createSecretConnection } from '../src/features/connections/connectionsService.js';
import { registerProvider } from '../src/features/connections/providerRegistry.js';
import {
  relayConversion, listConversions, dispatchQueuedConversions, upsertPixel, hashEmail, __resetPixels,
  type ConversionEvent, type PixelPlatform,
} from '../src/features/campaign-connectors/pixelService.js';

interface Hit { path: string; auth?: string; body: Record<string, unknown> }

const TENANT = 'capi-t';
const ORG = 'capi-org';

describe('CAPI delivery transport (ADR 0297 D1 follow-on)', () => {
  let meta: http.Server;
  let storage: Storage;
  let hits: Hit[] = [];
  let respondStatus = 200;

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
    const app = await createApp({ port: 18971, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    storage = app.locals.storage;
    await __resetConnectionsStore();

    meta = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        hits.push({ path: req.url ?? '', auth: req.headers.authorization, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
        res.writeHead(respondStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify(respondStatus === 200 ? { events_received: 1 } : { error: { message: 'bad pixel' } }));
      });
    });
    await new Promise<void>((r) => meta.listen(0, '127.0.0.1', r));
    process.env.OPENWOP_META_API_BASE = `http://127.0.0.1:${(meta.address() as AddressInfo).port}`;

    await createSecretConnection({ tenantId: TENANT, provider: 'meta-ads', kind: 'bearer', secret: 'META_TOKEN', scope: 'user', userId: 'u1' });
    registerProvider({
      id: 'meta-ads', label: 'Meta Ads', kind: 'oauth2', authFlow: 'manual', reach: 'openapi',
      scopes: { read: [] }, refreshable: true, defaultScopes: [], consumerNodes: [], apiHosts: ['127.0.0.1'],
    });
    await storage.insertRun({ runId: 'capi-run', workflowId: 'w', tenantId: TENANT, status: 'pending', inputs: null, metadata: {}, configurable: {}, createdAt: '2026-07-06T12:00:00.000Z', updatedAt: '2026-07-06T12:00:00.000Z' });
  });

  afterAll(async () => {
    delete process.env.OPENWOP_META_API_BASE;
    await new Promise<void>((r) => meta.close(() => r()));
  });

  beforeEach(async () => { hits = []; respondStatus = 200; await __resetPixels(); });

  const adapter = () => makeAdsAdapter({ storage, tenantId: TENANT, runId: 'capi-run', actingUserId: 'u1', orgId: ORG });

  const send = (overrides: Record<string, unknown> = {}) => adapter().sendConversion({
    platform: 'meta', pixelId: 'px-9', eventId: 'evt-1', eventName: 'purchase',
    eventTimeIso: '2026-07-06T12:00:00.000Z', emailHash: hashEmail('buyer@x.test'), value: 120, currency: 'USD',
    ...overrides,
  });

  it('posts the Meta CAPI event with the token, dedup event_id, and hashed identifier only', async () => {
    const out = await send();
    expect(out).toEqual({ outcome: 'sent' });
    expect(hits).toHaveLength(1);
    expect(hits[0].path).toBe('/px-9/events');
    expect(hits[0].auth).toBe('Bearer META_TOKEN');
    const evt = (hits[0].body.data as Array<Record<string, unknown>>)[0];
    expect(evt.event_id).toBe('evt-1');
    expect(evt.event_name).toBe('purchase');
    expect((evt.user_data as { em: string[] }).em).toEqual([hashEmail('buyer@x.test')]);
    expect(JSON.stringify(hits[0].body)).not.toContain('buyer@x.test'); // the adapter forwards the given hash unchanged
    expect((evt.custom_data as { value: number; currency: string }).value).toBe(120);
  });

  it('reports unverified senders (google, tiktok — ADR 0907 D2), unwired ones (linkedin) and a missing connection honestly', async () => {
    expect(await send({ platform: 'google' })).toEqual({ outcome: 'unsupported', platform: 'google', reason: 'not_sandbox_verified' });
    expect(await send({ platform: 'tiktok' })).toEqual({ outcome: 'unsupported', platform: 'tiktok', reason: 'not_sandbox_verified' });
    expect(await send({ platform: 'linkedin' })).toEqual({ outcome: 'unsupported', platform: 'linkedin' });
    process.env.OPENWOP_ADS_VERIFIED_SENDERS = 'tiktok';
    try { expect(await send({ platform: 'tiktok' })).toEqual({ outcome: 'no_connection' }); }
    finally { delete process.env.OPENWOP_ADS_VERIFIED_SENDERS; }
    expect(hits).toHaveLength(0);
  });

  it('dispatch flips queued rows to sent; the platform filter skips google pixels; failures stay queued', async () => {
    await upsertPixel(TENANT, ORG, { platform: 'meta', pixelId: 'px-9' });
    await upsertPixel(TENANT, ORG, { platform: 'google', pixelId: 'AW-1001' }); // client-side-only — must not wedge
    await relayConversion(TENANT, ORG, { eventId: 'evt-q1', eventName: 'purchase', email: 'q@x.test', value: 50, currency: 'usd' });

    const transport = async (platform: string, event: ConversionEvent): Promise<void> => {
      const out = await adapter().sendConversion({
        platform, pixelId: 'px-9', eventId: event.eventId, eventName: event.eventName, eventTimeIso: event.at,
        ...(event.emailHash ? { emailHash: event.emailHash } : {}),
      });
      if (out.outcome !== 'sent') throw new Error(out.outcome);
    };

    const platforms: PixelPlatform[] = ['meta', 'tiktok'];
    // a platform failure keeps the row queued
    respondStatus = 500;
    expect(await dispatchQueuedConversions(TENANT, ORG, transport, { platforms })).toBe(0);
    expect((await listConversions(TENANT, ORG))[0].status).toBe('queued');

    // success delivers exactly once and flips sent
    respondStatus = 200;
    hits = [];
    expect(await dispatchQueuedConversions(TENANT, ORG, transport, { platforms })).toBe(1);
    expect((await listConversions(TENANT, ORG))[0].status).toBe('sent');
    const posted = hits.filter((h) => h.path === '/px-9/events');
    expect(posted).toHaveLength(1);
    // The relay was given the RAW address; only its sha256 (literal: sha256("q@x.test")) is on the wire.
    const evt = (posted[0].body.data as Array<{ event_id: string; user_data: { em?: string[] } }>)[0];
    expect(evt.event_id).toBe('evt-q1');
    expect(evt.user_data.em).toEqual(['7b7b81aab1ac0dd8844877bfebd755fee725eb3d13fd925bcaeb60bb323bbc56']);
    expect(JSON.stringify(posted[0].body)).not.toContain('q@x.test');
  });
});
