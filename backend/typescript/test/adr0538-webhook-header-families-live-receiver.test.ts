/**
 * unique-kill: backend/typescript/src/host/webhookDeliveryWorker.ts — a delivery whose wire bytes are not the bytes it signed (e.g. the body sent as `Buffer.from(rec.payload, 'latin1')`): no receiver can verify either header family, yet every other delivery test stays green because each one mocks fetch or sends an ASCII-only payload
 *
 * ADR 0538 follow-up (decided 2026-12-19): a sample receiver verifies BOTH
 * webhook header families on a REAL delivery.
 *
 * What the existing tests do NOT cover, and this one does:
 *   - `webhook-delivery-queue.test.ts` checks both families, but through a
 *     MOCKED undici fetch: no bytes ever cross a socket, so a header the HTTP
 *     stack drops, merges or re-cases, or a body re-encoded on the wire, would
 *     pass it.
 *   - `rfc0201-standard-webhooks.test.ts` uses a real receiver, but checks only
 *     `openwop-signature`, and checks it with the host's own `signWebhookV1`.
 *     A verifier that shares the signer's code agrees with it by construction.
 *
 * Here the actual worker (`processDueWebhookDeliveries` → `sendDelivery`)
 * POSTs over real HTTP to a node `http` server on an ephemeral loopback port.
 * The receiver verifies with its OWN code, written from
 * `spec/v2/core/webhooks.md` §"Headers" / §"Verification" (openwop
 * origin/main), not from `host/webhookSignature.ts`:
 *   1. reject an unrecognised `…-Signature-Algorithm` (only `v1`);
 *   2. reject a timestamp more than ±5 minutes from its clock;
 *   3. HMAC-SHA256 over `{timestamp}.{rawBody}` (rawBody = the exact bytes
 *      received), hex, compared in constant time with the `sha256=` value.
 * It runs that recipe ONCE PER FAMILY, reading only that family's headers
 * (`X-openwop-*` alone, then `OpenWOP-*` alone). §"Dual emission" requires the
 * two families to carry identical values, and a v2 receiver to accept a
 * delivery carrying only `X-openwop-*`.
 *
 * The receiver answers 200 only when both families verify, so the worker marking
 * the row `delivered` is itself evidence the round trip verified.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { WebhookDeliveryRecord } from '../src/types.js';
import { processDueWebhookDeliveries, WEBHOOK_MAX_ATTEMPTS } from '../src/host/webhookDeliveryWorker.js';
import { verifyWebhookV1 } from '../src/host/webhookSignature.js';

type Family = 'x-openwop-' | 'openwop-';
const FAMILIES: readonly Family[] = ['x-openwop-', 'openwop-'];
const FIELDS = ['webhook-id', 'event-type', 'timestamp', 'signature', 'signature-algorithm'] as const;
const SECRET = 'adr0538-subscriber-secret';
const FRESHNESS_S = 5 * 60;

interface Received {
  /** Lower-cased header names → value, as the receiver's HTTP stack parsed them. */
  headers: Record<string, string>;
  /** Header names exactly as they arrived on the wire (rawHeaders). */
  rawNames: string[];
  /** The exact body bytes received. */
  body: Buffer;
}

/**
 * The sample receiver's verifier, from the spec text alone. Reads ONLY the
 * headers of `family`; the other family is invisible to it.
 */
function receiverVerifies(
  family: Family,
  headers: Readonly<Record<string, string>>,
  body: Buffer,
  secret: string,
  nowS: number = Math.floor(Date.now() / 1000),
): { ok: boolean; reason?: string } {
  const get = (f: string): string | undefined => headers[`${family}${f}`];
  const alg = get('signature-algorithm');
  if (alg !== 'v1') return { ok: false, reason: `unrecognised algorithm ${String(alg)}` };
  const ts = get('timestamp');
  if (ts === undefined || !/^\d+$/.test(ts)) return { ok: false, reason: 'missing/invalid timestamp' };
  if (Math.abs(nowS - Number(ts)) > FRESHNESS_S) return { ok: false, reason: 'stale timestamp' };
  const sig = get('signature');
  if (sig === undefined || !sig.startsWith('sha256=')) return { ok: false, reason: 'missing/invalid signature' };
  const presented = Buffer.from(sig.slice('sha256='.length), 'utf8');
  const expected = Buffer.from(createHmac('sha256', secret).update(`${ts}.`).update(body).digest('hex'), 'utf8');
  if (presented.length !== expected.length) return { ok: false, reason: 'signature mismatch' };
  return timingSafeEqual(presented, expected) ? { ok: true } : { ok: false, reason: 'signature mismatch' };
}

/** Keep only one family's headers (plus non-OpenWOP ones), as a receiver that knows only that family would see. */
function onlyFamily(headers: Readonly<Record<string, string>>, family: Family): Record<string, string> {
  const other: Family = family === 'x-openwop-' ? 'openwop-' : 'x-openwop-';
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !k.startsWith(other)));
}

let server: http.Server;
let url = '';
let received: Received[] = [];
let savedAllowPrivate: string | undefined;

beforeAll(async () => {
  // The loopback http:// receiver IS the point; this flag reopens plaintext +
  // private addresses for the delivery egress guard (ADR 0606 / RFC 0093).
  savedAllowPrivate = process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE;
  process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
      const rawNames = req.rawHeaders.filter((_, i) => i % 2 === 0);
      received.push({ headers, rawNames, body });
      const bothVerify = FAMILIES.every((f) => receiverVerifies(f, onlyFamily(headers, f), body, SECRET).ok);
      res.writeHead(bothVerify ? 200 : 401);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  if (savedAllowPrivate === undefined) delete process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE;
  else process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = savedAllowPrivate;
});

describe('ADR 0538 — a sample receiver verifies both header families on a real delivery', () => {
  let storage: Storage;
  const payload = JSON.stringify({ runId: 'r-0538', event: { type: 'run.completed', note: 'naïve – ünïcode ✓' } });

  beforeEach(async () => {
    received = [];
    storage = await openStorage('memory://');
    const now = Date.now();
    await storage.insertWebhook({ subscriptionId: 'sub-0538', tenantId: 'default', url, events: ['*'], secret: SECRET, createdAt: new Date(now).toISOString() });
    const row: WebhookDeliveryRecord = {
      deliveryId: 'd-0538', subscriptionId: 'sub-0538', url, secret: SECRET, eventType: 'run.completed', payload,
      status: 'pending', attempts: 0, maxAttempts: WEBHOOK_MAX_ATTEMPTS, nextAttemptAt: now,
      claimedBy: null, claimExpiresAt: null, lastError: null, createdAt: now, updatedAt: now,
    };
    await storage.enqueueWebhookDelivery(row);
    // Real clock: the worker stamps the signature timestamp with Date.now(), and
    // the receiver checks it against its own clock (±5 min).
    expect(await processDueWebhookDeliveries(storage, 'w-0538', Date.now())).toBe(1);
    expect(received, 'exactly one real POST reached the receiver').toHaveLength(1);
  });

  it('both families arrive on the wire, with all five headers each and identical values', () => {
    const { headers, rawNames } = received[0]!;
    const lowerRaw = rawNames.map((n) => n.toLowerCase());
    for (const family of FAMILIES) {
      for (const f of FIELDS) {
        expect(lowerRaw, `${family}${f} must be on the wire`).toContain(`${family}${f}`);
        expect(lowerRaw.filter((n) => n === `${family}${f}`), `${family}${f} is single-valued`).toHaveLength(1);
      }
    }
    for (const f of FIELDS) {
      expect(headers[`openwop-${f}`], `OpenWOP-${f} MUST equal X-openwop-${f}`).toBe(headers[`x-openwop-${f}`]);
    }
    expect(headers['x-openwop-signature-algorithm']).toBe('v1');
    expect(headers['x-openwop-event-type']).toBe('run.completed');
    expect(headers['x-openwop-webhook-id']).toBe('sub-0538');
    expect(headers['x-openwop-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
  });

  it('each family verifies ON ITS OWN under the spec recipe, and the worker records the 2xx it earned', async () => {
    const { headers, body } = received[0]!;
    expect(body.toString('utf8'), 'the receiver got the exact payload bytes').toBe(payload);
    for (const family of FAMILIES) {
      const only = onlyFamily(headers, family);
      const other: Family = family === 'x-openwop-' ? 'openwop-' : 'x-openwop-';
      expect(Object.keys(only).some((k) => k.startsWith(other)), `the ${other} family is stripped`).toBe(false);
      expect(receiverVerifies(family, only, body, SECRET), `${family}* alone verifies`).toEqual({ ok: true });
    }
    // The receiver answered 200 only because both verified; the worker saw it.
    const delivered = await storage.listWebhookDeliveries({ subscriptionIds: ['sub-0538'], status: 'delivered' });
    expect(delivered.map((d) => d.deliveryId)).toEqual(['d-0538']);
  });

  it('a tampered body fails BOTH families (and so do a wrong secret, a flipped signature, a stale clock and a foreign algorithm)', () => {
    const { headers, body } = received[0]!;
    const tampered = Buffer.from(body);
    tampered[tampered.length - 2] ^= 0x01; // one bit, inside the JSON
    const ts = Number(headers['x-openwop-timestamp']);
    for (const family of FAMILIES) {
      const only = onlyFamily(headers, family);
      expect(receiverVerifies(family, only, tampered, SECRET), `${family}* tampered body`).toEqual({ ok: false, reason: 'signature mismatch' });
      expect(receiverVerifies(family, only, body, 'not-the-secret').ok, `${family}* wrong secret`).toBe(false);
      const sig = only[`${family}signature`]!;
      const flipped = { ...only, [`${family}signature`]: sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0') };
      expect(receiverVerifies(family, flipped, body, SECRET).ok, `${family}* flipped signature`).toBe(false);
      expect(receiverVerifies(family, only, body, SECRET, ts + FRESHNESS_S + 1), `${family}* stale clock`).toEqual({ ok: false, reason: 'stale timestamp' });
      const foreign = { ...only, [`${family}signature-algorithm`]: 'v2' };
      expect(receiverVerifies(family, foreign, body, SECRET).ok, `${family}* foreign algorithm`).toBe(false);
    }
  });

  it("the host's own receiver seam (RFC 0176 §D.2) agrees with the sample receiver, per family", () => {
    const { headers, body } = received[0]!;
    const raw = body.toString('utf8');
    const tampered = raw.replace('r-0538', 'r-0539');
    for (const family of FAMILIES) {
      const only = onlyFamily(headers, family);
      expect(verifyWebhookV1(SECRET, only, raw), `${family}* via verifyWebhookV1`).toEqual({ accepted: true });
      expect(verifyWebhookV1(SECRET, only, tampered).accepted, `${family}* tampered via verifyWebhookV1`).toBe(false);
    }
  });
});
