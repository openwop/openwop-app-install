/**
 * ADR 0953 P1a — the social adapter's Facebook Page strategy, through the REAL
 * broker, connections store and egress ledger, against a local fake Graph API.
 *
 * Exit criteria (phase row P1): a double fire posts once. Also pinned here: the
 * Page token is derived inside the broker and never leaves it; another client
 * org's connection can never serve a post; an unverified or unbuilt platform is
 * honestly `unsupported`; a post whose outcome is unknown is never re-sent.
 *
 * ADR 0945 D5 (end of file) — an image goes through the one creative publish gate.
 * Sabotage (socialAdapter.ts): drop the gate call (the refusals post); run it before the
 * ledger lookup (the already-posted case fails); drop `aiLabel` (the label case reddens);
 * drop the `gate.assetId` check (the vanished-asset case posts).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { createOrg } from '../src/host/accessControlService.js';
import { makeSocialAdapter, registerSocialImageResolver, type PublishPostArgs } from '../src/host/socialAdapter.js';
import { brokeredDerivedPost } from '../src/host/brokeredEgress.js';
import { __resetConnectionsStore, createSecretConnection } from '../src/features/connections/connectionsService.js';
import { registerProvider } from '../src/features/connections/providerRegistry.js';
import { createAsset, getAsset, updateAsset } from '../src/features/media/mediaService.js';
import { assetSignatureRemaining } from '../src/host/assetSigning.js';

const T = 'adr0953-p1';
const PAGE = '1234567890';
let srv: http.Server;
let storage: Storage;
let base: string;
let orgA: string;
let orgB: string;
let connA: string;
let connB: string;
let imgA: string;
let imgB: string;
let svgA: string;
let bigA: string;
let n = 0;

type Hit = { method: string; path: string; auth: string; body: string };
let hits: Hit[] = [];
let mode: 'ok' | 'rate_limited' | 'no_token' | 'drop_post' = 'ok';

const posts = () => hits.filter((h) => h.method === 'POST');

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
  process.env.OPENWOP_SOCIAL_VERIFIED_PLATFORMS = 'facebook-page';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await __resetConnectionsStore();
  srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits.push({ method: req.method ?? '', path: req.url ?? '', auth: String(req.headers.authorization ?? ''), body });
      const json = (status: number, v: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      if (req.method === 'GET') {
        if (mode === 'no_token') return json(400, { error: { code: 100, message: 'Unsupported get request' } });
        return json(200, { access_token: 'PAGE-TOK-secret', id: PAGE });
      }
      if (mode === 'rate_limited') return json(400, { error: { code: 32, message: 'Page request limit reached' } });
      if (mode === 'drop_post') { req.socket.destroy(); return; }
      if (req.url?.endsWith('/photos')) return json(200, { id: '555', post_id: `${PAGE}_99${posts().length}` });
      return json(200, { id: `${PAGE}_99${posts().length}` });
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/graph`;
  process.env.OPENWOP_META_API_BASE = base;
  registerProvider({ id: 'meta-ads', label: 'Meta Ads', kind: 'oauth2', authFlow: 'manual', reach: 'openapi', scopes: { read: [] }, refreshable: true, defaultScopes: [], consumerNodes: [], apiHosts: ['127.0.0.1'] });
  orgA = (await createOrg({ tenantId: T, createdBy: 'u-owner', name: 'Client A', ownerSubject: 'u-owner' })).orgId;
  orgB = (await createOrg({ tenantId: T, createdBy: 'u-owner', name: 'Client B', ownerSubject: 'u-owner' })).orgId;
  connA = (await createSecretConnection({ tenantId: T, provider: 'meta-ads', kind: 'bearer', secret: 'USER-TOK-a', scope: 'org', orgId: orgA })).connectionId;
  connB = (await createSecretConnection({ tenantId: T, provider: 'meta-ads', kind: 'bearer', secret: 'USER-TOK-b', scope: 'org', orgId: orgB })).connectionId;
  const asset = (orgId: string, tok: string, contentType = 'image/png', sizeBytes = 2048) =>
    createAsset({ tenantId: T, orgId, name: `${tok}.png`, contentType, sizeBytes, storageRef: `mem://${tok}`, serveToken: tok, uploadedBy: 'u-owner', bytes: Buffer.alloc(8) }).then((a) => a.assetId);
  imgA = await asset(orgA, 'tok-img-a');
  imgB = await asset(orgB, 'tok-img-b');
  svgA = await asset(orgA, 'tok-svg-a', 'image/svg+xml');
  bigA = await asset(orgA, 'tok-big-a', 'image/jpeg', 4 * 1024 * 1024 + 1);
});

afterAll(async () => {
  delete process.env.OPENWOP_META_API_BASE;
  delete process.env.OPENWOP_SOCIAL_VERIFIED_PLATFORMS;
  delete process.env.OPENWOP_PUBLIC_BASE_URL;
  await new Promise<void>((r) => srv.close(() => r()));
});

beforeEach(() => {
  hits = []; mode = 'ok';
  process.env.OPENWOP_META_API_BASE = base;
  process.env.OPENWOP_SOCIAL_VERIFIED_PLATFORMS = 'facebook-page';
  process.env.OPENWOP_PUBLIC_BASE_URL = 'https://app.example.test';
});

const social = (orgId = orgA) => makeSocialAdapter({ storage, tenantId: T, runId: `hostext:${T}`, actingUserId: 'u-owner', orgId });
const args = (over: Partial<PublishPostArgs> = {}): PublishPostArgs => ({
  platform: 'facebook-page', accountRef: PAGE, connectionId: connA, text: 'Spring is here.', link: 'https://example.com/spring',
  aiDisclosure: { aiGenerated: false }, idempotencyKey: `post-${++n}:hash`, ...over,
});

describe('ADR 0953 P1a — Facebook Page posting', () => {
  it('posts with a Page token the broker derives and never returns', async () => {
    const out = await social().publishPost(args());
    expect(out).toMatchObject({ outcome: 'published', platformPostId: `${PAGE}_991`, url: `https://www.facebook.com/${PAGE}_991`, disclosure: 'none' });
    expect(hits.map((h) => `${h.method} ${h.path}`)).toEqual([`GET /graph/${PAGE}?fields=access_token`, `POST /graph/${PAGE}/feed`]);
    expect(hits[0].auth).toBe('Bearer USER-TOK-a');
    expect(hits[1].auth).toBe('Bearer PAGE-TOK-secret');
    expect(JSON.parse(hits[1].body)).toEqual({ message: 'Spring is here.', link: 'https://example.com/spring' });
    expect(hits[1].path).not.toContain('PAGE-TOK');
    expect(JSON.stringify(out)).not.toContain('PAGE-TOK');
  });

  it('posts without the [src_N] source markers the reviewer saw (ADR 0355, 2026-12-15)', async () => {
    await social().publishPost(args({ text: 'Spring is here [src_1, src_2]. [Read more]' }));
    expect(JSON.parse(posts()[0].body).message).toBe('Spring is here. [Read more]');
  });

  it('a double fire posts once, sequentially and concurrently', async () => {
    const a = args();
    const first = await social().publishPost(a);
    const second = await social().publishPost(a);
    expect(second).toMatchObject({ outcome: 'published', platformPostId: (first as { platformPostId: string }).platformPostId, deduped: true });
    expect(posts()).toHaveLength(1);
    hits = [];
    const b = args();
    const both = await Promise.all([social().publishPost(b), social().publishPost(b)]);
    expect(posts()).toHaveLength(1);
    expect(both.filter((r) => r.outcome === 'published' && !('deduped' in r && r.deduped))).toHaveLength(1);
  });

  it('never uses another client org’s connection', async () => {
    expect(await social(orgA).publishPost(args({ connectionId: connB }))).toEqual({ outcome: 'no_connection' });
    expect(await social(orgB).publishPost(args({ connectionId: connA }))).toEqual({ outcome: 'no_connection' });
    expect(hits).toHaveLength(0);
  });

  it('is honestly unsupported until built and sandbox-verified', async () => {
    delete process.env.OPENWOP_SOCIAL_VERIFIED_PLATFORMS;
    expect(await social().publishPost(args())).toEqual({ outcome: 'unsupported', platform: 'facebook-page', reason: 'not_sandbox_verified' });
    process.env.OPENWOP_SOCIAL_VERIFIED_PLATFORMS = 'facebook-page,instagram';
    expect(await social().publishPost(args({ platform: 'instagram' }))).toEqual({ outcome: 'unsupported', platform: 'instagram' });
    expect(await social().publishPost(args({ link: undefined, media: [{ mediaAssetId: imgA, kind: 'video' }] }))).toEqual({ outcome: 'unsupported', platform: 'facebook-page', reason: 'media_not_supported' });
    expect(hits).toHaveLength(0);
  });

  it('refuses a bad Page id or a host outside the provider’s hosts before any request', async () => {
    expect(await social().publishPost(args({ accountRef: '../me' }))).toEqual({ outcome: 'failed', error: 'invalid_account_ref' });
    process.env.OPENWOP_META_API_BASE = base.replace('127.0.0.1', 'localhost');
    expect(await social().publishPost(args())).toEqual({ outcome: 'failed', error: 'host_not_allowed' });
    expect(hits).toHaveLength(0);
  });

  it('the broker itself returns nothing that carries the derived Page token', async () => {
    const r = await brokeredDerivedPost(
      { tenantId: T, orgId: orgA, actingUserId: 'u-owner' },
      { provider: 'meta-ads', exchangeUrl: `${base}/${PAGE}?fields=access_token`, tokenField: 'access_token', url: `${base}/${PAGE}/feed`, body: '{"message":"x"}', connectionId: connA, orgOnly: true },
    );
    expect(r.outcome).toBe('sent');
    expect(JSON.stringify({ ...r, res: undefined })).not.toContain('PAGE-TOK');
    expect(hits[1].auth).toBe('Bearer PAGE-TOK-secret');
  });

  it('ignores a caller-supplied url or exchangeUrl: both legs go to the strategy’s Graph URLs', async () => {
    const hostile = { ...args(), url: 'http://127.0.0.1:1/evil', exchangeUrl: 'http://127.0.0.1:1/evil?fields=access_token' };
    expect(await social().publishPost(hostile)).toMatchObject({ outcome: 'published' });
    expect(hits.map((h) => `${h.method} ${h.path}`)).toEqual([`GET /graph/${PAGE}?fields=access_token`, `POST /graph/${PAGE}/feed`]);
  });

  it('a rate limit is typed and releases the reservation, so a retry posts', async () => {
    const a = args();
    mode = 'rate_limited';
    expect(await social().publishPost(a)).toEqual({ outcome: 'rate_limited' });
    mode = 'ok';
    expect(await social().publishPost(a)).toMatchObject({ outcome: 'published' });
    expect(posts()).toHaveLength(2);
  });

  it('a Page the person cannot act for fails before any post', async () => {
    mode = 'no_token';
    expect(await social().publishPost(args())).toEqual({ outcome: 'failed', error: 'page_not_accessible' });
    expect(posts()).toHaveLength(0);
  });

  it('an unknown post outcome is never re-sent', async () => {
    const a = args();
    mode = 'drop_post';
    expect(await social().publishPost(a)).toEqual({ outcome: 'failed', error: 'outcome_unknown' });
    mode = 'ok';
    expect(await social().publishPost(a)).toEqual({ outcome: 'failed', error: 'publish_in_progress' });
    expect(posts()).toHaveLength(1);
  });

  it('labels AI-generated content in the caption and says so', async () => {
    const out = await social().publishPost(args({ aiDisclosure: { aiGenerated: true } }));
    expect(out).toMatchObject({ outcome: 'published', disclosure: 'caption_label' });
    expect(JSON.parse(posts()[0].body).message).toBe('Spring is here.\n\nMade with AI');
  });

  // ── P1b: one image by a signed URL ──────────────────────────────────────────
  const photo = (over: Partial<PublishPostArgs> = {}) => args({ link: undefined, media: [{ mediaAssetId: imgA, kind: 'image' }], ...over });

  it('posts one library image by a short-lived signed URL to that asset alone', async () => {
    const out = await social().publishPost(photo());
    expect(out).toMatchObject({ outcome: 'published', platformPostId: `${PAGE}_991`, url: `https://www.facebook.com/${PAGE}_991` });
    expect(hits.map((h) => `${h.method} ${h.path}`)).toEqual([`GET /graph/${PAGE}?fields=access_token`, `POST /graph/${PAGE}/photos`]);
    expect(hits[1].auth).toBe('Bearer PAGE-TOK-secret');
    const body = JSON.parse(hits[1].body) as { url: string; caption: string };
    expect(body.caption).toBe('Spring is here.');
    const u = new URL(body.url);
    expect(u.origin).toBe('https://app.example.test');
    expect(u.pathname).toBe('/host/openwop-app/assets/tok-img-a');
    const left = assetSignatureRemaining('tok-img-a', u.searchParams.get('asig'));
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(600);
    expect(assetSignatureRemaining('tok-img-b', u.searchParams.get('asig'))).toBeNull();
    expect(JSON.stringify(out)).not.toContain('asig');
  });

  it('never posts another client org’s image', async () => {
    expect(await social(orgA).publishPost(photo({ media: [{ mediaAssetId: imgB, kind: 'image' }] }))).toEqual({ outcome: 'failed', error: 'media_not_found' });
    expect(await social(orgB).publishPost(photo({ connectionId: connB }))).toEqual({ outcome: 'failed', error: 'media_not_found' });
    expect(hits).toHaveLength(0);
  });

  it('refuses what a single-photo post cannot carry, before any request', async () => {
    const unsupported = (reason: string) => ({ outcome: 'unsupported', platform: 'facebook-page', reason });
    expect(await social().publishPost(photo({ media: [{ mediaAssetId: imgA, kind: 'image' }, { mediaAssetId: imgA, kind: 'image' }] }))).toEqual(unsupported('media_not_supported'));
    expect(await social().publishPost(photo({ link: 'https://example.com/spring' }))).toEqual(unsupported('media_with_link'));
    expect(await social().publishPost(photo({ media: [{ mediaAssetId: svgA, kind: 'image' }] }))).toEqual({ outcome: 'failed', error: 'media_type_not_supported' });
    expect(await social().publishPost(photo({ media: [{ mediaAssetId: bigA, kind: 'image' }] }))).toEqual({ outcome: 'failed', error: 'media_too_large' });
    process.env.OPENWOP_PUBLIC_BASE_URL = 'http://app.example.test';
    expect(await social().publishPost(photo())).toEqual({ outcome: 'failed', error: 'no_public_base_url' });
    delete process.env.OPENWOP_PUBLIC_BASE_URL;
    expect(await social().publishPost(photo())).toEqual({ outcome: 'failed', error: 'no_public_base_url' });
    expect(hits).toHaveLength(0);
  });

  it('a double-fired image post posts once', async () => {
    const a = photo();
    const both = await Promise.all([social().publishPost(a), social().publishPost(a)]);
    expect(posts()).toHaveLength(1);
    expect(both.filter((r) => r.outcome === 'published' && !('deduped' in r && r.deduped))).toHaveLength(1);
  });

  // ── ADR 0945 D5: the one creative publish gate ──────────────────────────────
  const aiAsset = (tok: string, extra: { marketing?: unknown; grounding?: unknown } = {}): Promise<string> =>
    createAsset({ tenantId: T, orgId: orgA, name: `${tok}.png`, contentType: 'image/png', sizeBytes: 2048, storageRef: `mem://${tok}`, serveToken: tok, uploadedBy: 'u-owner', bytes: Buffer.alloc(8), lineage: { generatedBy: 'ai' }, ...extra }).then((a) => a.assetId);
  const withImage = (mediaAssetId: string, over: Partial<PublishPostArgs> = {}) => photo({ media: [{ mediaAssetId, kind: 'image' }], ...over });

  it('refuses the AI product picture ads refuse, with the gate’s code, before any request', async () => {
    const ungrounded = await aiAsset('tok-ai-ungrounded', { marketing: { productId: 'prod:mug' } });
    expect(await social().publishPost(withImage(ungrounded))).toEqual({ outcome: 'failed', error: 'product_depiction_ungrounded' });
    const unchecked = await aiAsset('tok-ai-unchecked', { grounding: { mode: 'composite', productId: 'prod:mug', sources: [{ assetId: 'masset:src', sha256: 'a'.repeat(64) }], provider: 'openwop', model: 'renderer@x', op: 'render' } });
    expect(await social().publishPost(withImage(unchecked))).toEqual({ outcome: 'failed', error: 'fidelity_unverified' });
    expect(hits).toHaveLength(0);
  });

  it('a refused picture reserves nothing: the same post goes out once the picture is allowed', async () => {
    const id = await aiAsset('tok-ai-later', { marketing: { productId: 'prod:mug' } });
    const a = withImage(id);
    expect(await social().publishPost(a)).toEqual({ outcome: 'failed', error: 'product_depiction_ungrounded' });
    await updateAsset(T, orgA, id, { marketing: {} });
    expect(await social().publishPost(a)).toMatchObject({ outcome: 'published' });
    expect(posts()).toHaveLength(1);
  });

  it('labels an AI-made picture though the author did not say so', async () => {
    const id = await aiAsset('tok-ai-plain');
    const a = withImage(id, { aiDisclosure: { aiGenerated: false } });
    expect(await social().publishPost(a)).toMatchObject({ outcome: 'published', disclosure: 'caption_label' });
    expect((JSON.parse(posts()[0].body) as { caption: string }).caption).toBe('Spring is here.\n\nMade with AI');
    // A replay says how the post went out, not what the author ticked.
    expect(await social().publishPost(a)).toMatchObject({ outcome: 'published', disclosure: 'caption_label', deduped: true });
    expect(posts()).toHaveLength(1);
  });

  it('a post that is already out stays published when a later verdict would refuse its picture', async () => {
    const id = await aiAsset('tok-ai-out');
    const a = withImage(id);
    const first = await social().publishPost(a);
    expect(first).toMatchObject({ outcome: 'published' });
    await updateAsset(T, orgA, id, { marketing: { productId: 'prod:mug' } });
    expect(await social().publishPost(a)).toMatchObject({ outcome: 'published', platformPostId: (first as { platformPostId: string }).platformPostId, deduped: true });
    expect(await social().publishPost(withImage(id)), 'the verdict did not change, so this proves nothing').toEqual({ outcome: 'failed', error: 'product_depiction_ungrounded' });
    expect(posts()).toHaveLength(1);
  });

  it('a picture the gate cannot find is not posted', async () => {
    registerSocialImageResolver(async () => ({ serveToken: 'tok-gone', contentType: 'image/png', sizeBytes: 2048 }));
    try {
      expect(await social().publishPost(withImage('masset:gone'))).toEqual({ outcome: 'failed', error: 'media_not_found' });
      expect(hits).toHaveLength(0);
    } finally {
      registerSocialImageResolver(async (tenantId, orgId, assetId) => {
        const a = await getAsset(tenantId, orgId, assetId);
        return a ? { serveToken: a.serveToken, contentType: a.contentType, sizeBytes: a.sizeBytes } : null;
      });
    }
  });
});
