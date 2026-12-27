/**
 * Core-shrink S2 (ADR 1241 Wave 0) — the share-resolver SEAM.
 *
 * The closed `RESOLVERS` map in `sharingService.ts` became
 * `registerShareResolver(type, resolver)`, called by each OWNING feature from its
 * `feature.ts`. Two properties are pinned here:
 *
 *  1. FAIL CLOSED. A link whose type has no registered resolver (the owning
 *     feature is not in this build) answers exactly what a link of a toggled-off
 *     feature answers: the uniform, reason-less 404 on resolve and card (never a
 *     500, never another type's projection), a 404 at mint, no public assets,
 *     and an owner-list row marked `featureDisabled` (not a lost publisher).
 *  2. NO BEHAVIOUR CHANGE on the default build. After `createApp`, every
 *     `RESOURCE_TYPES` entry is registered with today's toggle id (the table
 *     below is the one the closed map held), only `campaign_approval` answers an
 *     expired link with 404, and the per-type auth outcomes are the ones the
 *     existing per-type suites already pin (owner / other tenant / anonymous /
 *     revoked). Here: a live link stops and restarts serving as its resolver is
 *     withdrawn and restored, and a cross-tenant id gets today's refusal.
 *
 * Sabotage witness: make `shareResolverFor` fall back to the first registered
 * resolver for an unknown type ⇒ "an unregistered type resolves to the uniform
 * 404" goes red (the row then reaches the conversation resolver and answers the
 * `resource-gone` 404 instead of the uniform one).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { hashToken } from '../src/host/capabilityToken.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { createOrg } from '../src/host/accessControlService.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { createDocument, updateDocument, addVersion } from '../src/features/documents/documentsService.js';
import {
  createLink,
  listLinks,
  publicAssetTokensForLink,
  resolveShared,
  resolveSharedCard,
  RESOURCE_TYPES,
  __resolverToggleIds,
  __resetPublisherVerdictsForTests,
} from '../src/features/sharing/sharingService.js';
import {
  registeredShareResourceTypes,
  shareResolverFor,
  __unregisterShareResolverForTests,
} from '../src/features/sharing/shareResolverRegistry.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';

/** The table the closed `RESOLVERS` map held on main before S2 (`toggleId` per type). */
const DEFAULT_TOGGLE_IDS: Record<string, string | null> = {
  cms_page: null,
  cms_release: 'cms-site-releases', // ADR 1366 D4
  kb_collection: null,
  document: 'documents',
  conversation: null,
  prompt: 'prompts', // core-shrink W2 (ADR 1241) — the toggle is back
  commerce_quote: 'commerce',
  commerce_order: 'commerce',
  app_builder_canvas: 'app-builder',
  slides_canvas: 'slides',
  creative_brief: 'creative-briefs',
  booking_manage: 'crm',
  sign_request: 'crm',
  campaign_approval: 'campaign-ops-client-portal',
  client_report: 'campaign-ops-client-portal',
  collab_invite: null,
};

const UNIFORM_404 = { code: 'not_found', httpStatus: 404, message: 'Shared link not found.' };

/** Seed a link row directly (what a build that later DROPPED the feature would find). */
async function seedLinkRow(tenantId: string, orgId: string, raw: string, resourceType: string, createdBy: string): Promise<void> {
  const store = new DurableCollection<Record<string, unknown>>('sharing:link', (l) => String(l.tokenHash), undefined, (l) => String(l.tenantId));
  await store.put({
    tokenHash: hashToken(raw), tenantId, orgId, resourceType, resourceId: 'res-1',
    createdBy, createdAt: new Date().toISOString(), viewCount: 0, revoked: false,
  });
}

describe('S2 — before any feature registers (a build with only core sharing)', () => {
  const T = 'shr-reg-bare';
  let ORG = '';
  beforeAll(async () => {
    initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-shrreg-')) });
    initHostExtPersistence(await openStorage('memory://'));
    ORG = (await createOrg({ tenantId: T, createdBy: 'u1', name: 'Org', ownerSubject: 'u1' })).orgId;
  });

  it('only sharing\'s own two resolvers exist — importing a feature module registers nothing', () => {
    expect(registeredShareResourceTypes()).toEqual(['conversation', 'collab_invite']);
    expect(shareResolverFor('document')).toBeUndefined();
  });

  it('an unregistered type resolves to the uniform 404 (never a 500, never another resolver), card too', async () => {
    __resetPublisherVerdictsForTests();
    await seedLinkRow(T, ORG, 'shr_unregisteredDocLink01', 'document', 'u1');
    const err = await resolveShared('shr_unregisteredDocLink01').catch((e: unknown) => e);
    expect(err).toMatchObject(UNIFORM_404);
    expect((err as { details?: Record<string, unknown> }).details).toEqual({});
    await expect(resolveSharedCard('shr_unregisteredDocLink01', 'https://example.test')).rejects.toMatchObject(UNIFORM_404);
  });

  it('an unregistered type exposes no public asset and cannot be minted (404)', async () => {
    await seedLinkRow(T, ORG, 'shr_unregisteredDocLink02', 'document', 'u1');
    expect(await publicAssetTokensForLink(T, hashToken('shr_unregisteredDocLink02'))).toEqual([]);
    await expect(createLink(T, ORG, 'u1', { resourceType: 'document', resourceId: 'doc-x' }))
      .rejects.toMatchObject({ code: 'not_found', httpStatus: 404 });
    // An unknown STRING is still the 400 vocabulary error, unchanged.
    await expect(createLink(T, ORG, 'u1', { resourceType: 'nope', resourceId: 'doc-x' }))
      .rejects.toMatchObject({ code: 'validation_error', httpStatus: 400 });
  });

  it('the owner list shows an unregistered-type row as featureDisabled, unnamed, and does not throw', async () => {
    await seedLinkRow(T, ORG, 'shr_unregisteredDocLink03', 'document', 'u1');
    const row = (await listLinks(T, ORG, 'u1')).find((l) => l.tokenHash === hashToken('shr_unregisteredDocLink03'));
    expect(row).toBeDefined();
    expect(row!.featureDisabled).toBe(true);
    expect(row!.cardTitle).toBeUndefined();
    expect(row!.resourceMissing).toBeUndefined();
    expect(row!.publisherInactive).toBeUndefined();
    expect(row!.canAdopt).toBeUndefined();
  });
});

describe('S2 — the default build (createApp registers every owning feature)', () => {
  const T = 'shr-reg-app';
  const T2 = 'shr-reg-app-other';
  let ORG = '';
  let ORG2 = '';
  let docId = '';
  beforeAll(async () => {
    await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    const d = getToggleDefault('documents');
    if (!d) throw new Error('documents toggle default not registered — the harness is wrong');
    await saveConfig({ ...d, status: 'on' }, 'test');
    ORG = (await createOrg({ tenantId: T, createdBy: 'u1', name: 'Org', ownerSubject: 'u1' })).orgId;
    ORG2 = (await createOrg({ tenantId: T2, createdBy: 'u2', name: 'Other', ownerSubject: 'u2' })).orgId;
    const doc = await createDocument({
      tenantId: T, orgId: ORG, title: 'Statement of work', kind: 'sow',
      provenance: { producedBy: { kind: 'user', id: 'u1' } }, createdBy: 'u1',
    });
    await addVersion(T, ORG, doc.documentId, { content: 'THE SOW BODY', producedBy: { kind: 'user', id: 'u1' } });
    await updateDocument(T, ORG, doc.documentId, 'u1', { status: 'approved' });
    docId = doc.documentId;
  }, 120_000);
  afterAll(() => { __resetPublisherVerdictsForTests(); });

  it('every RESOURCE_TYPE is registered, with the toggle id the closed map held', () => {
    expect(registeredShareResourceTypes()).toEqual([...RESOURCE_TYPES]);
    expect(__resolverToggleIds()).toEqual(DEFAULT_TOGGLE_IDS);
    const expiredAs404 = RESOURCE_TYPES.filter((t) => shareResolverFor(t)?.expiredAsNotFound);
    expect(expiredAs404).toEqual(['campaign_approval']);
  });

  it('a live link stops serving (uniform 404) when its resolver is withdrawn, and serves again when restored', async () => {
    const link = await createLink(T, ORG, 'u1', { resourceType: 'document', resourceId: docId });
    expect(String((await resolveShared(link.token)).resource.content)).toContain('THE SOW BODY');
    const restore = __unregisterShareResolverForTests('document');
    try {
      await expect(resolveShared(link.token)).rejects.toMatchObject(UNIFORM_404);
      await expect(resolveSharedCard(link.token, 'https://example.test')).rejects.toMatchObject(UNIFORM_404);
      expect(await publicAssetTokensForLink(T, link.tokenHash)).toEqual([]);
      await expect(createLink(T, ORG, 'u1', { resourceType: 'document', resourceId: docId }))
        .rejects.toMatchObject({ code: 'not_found', httpStatus: 404 });
    } finally {
      restore();
    }
    expect((await resolveShared(link.token)).resourceType).toBe('document');
  });

  it('a cross-tenant id is refused with today\'s 404 (the resolver still runs in the minting tenant)', async () => {
    await expect(createLink(T2, ORG2, 'u2', { resourceType: 'document', resourceId: docId }))
      .rejects.toMatchObject({ code: 'not_found', httpStatus: 404, message: 'Resource not found in this organization.' });
  });
});
