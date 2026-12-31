/**
 * CMS editorial approval (ADR 0066 + chat-first-port C1) — ROUTE-level harness.
 *
 * After the C1 reconciliation there is ONE decision path: `submit` ALWAYS queues a
 * `content-publish` approval on the shared ApprovalsInbox (regardless of the
 * `cms-approval-gate` toggle); the `approve`/`reject` header buttons resolve THAT
 * row through the shared decision core — so page-decide ≡ inbox-decide. The toggle
 * now gates only the direct `publish` bypass (ON ⇒ publish must go through the
 * review; OFF ⇒ an admin may publish directly, which clears the pending row).
 *
 * Sabotage-witnessed (w16, `w16g2-gate-*`): not queueing on submit, dropping the
 * publish-bypass gate or its pending-row cleanup, routing reject to approve,
 * dropping the no-row 409, the handler's `host:members:manage` check (the
 * editor case asserts `requiredScope`, because separation of duties would also
 * 403 that editor), the delete cascade + resolved-row prune, the decide-arm
 * backstop and its system attribution, and the restore cascade each red a case.
 *
 * ADR 1356 (PAG-07): drafts beside the live page — one draft per page, the
 * live content untouched until publish, publish-into-live (admin, gated),
 * approve-into-live under the gate, and a draft never published at its own slug.
 *
 * Honest ceiling: "one open approval per page" is DOUBLE-guarded — the pending
 * lookup in `queueContentApproval` and the ADR 0859 D2 deterministic review id
 * (a storage CAS) each keep it to one row, so neither is failable alone.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createMember, createOrg, deleteOrg } from '../src/host/accessControlService.js';
import { createContentApproval, deleteResolvedContentApprovalsForPage, getApproval, listApprovals, rejectPendingApprovalForPage, type PendingApproval } from '../src/host/approvalService.js';
import { createComment, listWorkspaceComments } from '../src/features/comments/commentsService.js';
import { createPage, getPage, getPublishedBySlug, liveDraftIdFor, openLiveDraft, preparePagePromotion, transitionPage, updatePage, type Page } from '../src/features/cms/cmsService.js';
import { buildCmsSurface } from '../src/features/cms/surface.js';
import { addLookToRelease, addToRelease, createRelease, processReleases, publishRelease, submitRelease, undoRelease } from '../src/features/cms/releaseService.js';
import { frozenItems, frozenOf, getRelease, releases } from '../src/features/cms/releaseStore.js';
import { seedDraftPageDescription, writeDraftSeoFields } from '../src/features/publishing/publishingService.js';
import { publicAssetTokensForLink } from '../src/features/sharing/sharingService.js';
import { lookWithRelease } from '../src/features/cms/releasePreview.js';
import { createBrand, getBrand, listBrands, updateBrand } from '../src/features/brand/brandService.js';
import { publishSiteLook, readSiteLook, saveSiteLookDraft, rowOf, setSiteBrandId, siteBrandCssFor } from '../src/host/siteBrand.js';
import { DESIGNED_PAGES_TOGGLE, __resetSiteRuntimeForTests } from '../src/features/publishing/siteRuntime.js';
import { bumpSiteContent } from '../src/host/siteState.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { AUDIT_KIND_GOVERNANCE_DECISION, listChain } from '../src/host/auditChainService.js';
import { bindClientPresetIfAbsent, savePolicy } from '../src/host/autonomyPolicy/store.js';
import { clientPolicyGatesPublish } from '../src/features/cms/contentApproval.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  // The release crash case makes no request for many seconds; a closed idle connection reads as `fetch failed`.
  server.keepAliveTimeout = 300_000;
  const u = getToggleDefault('users');
  if (u) await saveConfig({ ...u, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const setGate = async (status: 'on' | 'off'): Promise<void> => {
  const d = getToggleDefault('cms-approval-gate');
  expect(d, 'cms-approval-gate toggle must be declared').toBeTruthy();
  if (d) await saveConfig({ ...d, status }, 'test');
};

interface Res<T> { status: number; body: T }
/** An error envelope's fields, merged into the page view every route here returns. */
interface ErrBody { error?: string; message?: string; details?: { gate?: string; reason?: string; requiredScope?: string } }
type PageBody = Page & ErrBody;
interface Client {
  get: <T = PageBody>(p: string) => Promise<Res<T>>;
  post: <T = PageBody>(p: string, b?: unknown) => Promise<Res<T>>;
  patch: <T = PageBody>(p: string, b?: unknown) => Promise<Res<T>>;
  put: <T = PageBody>(p: string, b?: unknown) => Promise<Res<T>>;
  del: (p: string) => Promise<Res<unknown>>;
}
function client(): Client {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const out: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);
    return { status: res.status, body: out as T };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b), put: (p, b) => call('PUT', p, b), del: (p) => call('DELETE', p) };
}

let n = 0;
async function signup(c: Client, tenantId: string): Promise<{ userId: string }> {
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `appr-${Date.now()}-${n++}@acme.test`, tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}
async function ownerWithMember(role: string): Promise<{ owner: Client; member: Client; orgId: string; tenantId: string }> {
  const tenantId = `org:appr-${Date.now()}-${n++}`;
  const owner = client();
  await signup(owner, tenantId);
  const member = client();
  const memberUser = await signup(member, tenantId);
  const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const orgId = org.body.orgId;
  const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'M', subject: memberUser.userId, roles: [role] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  return { owner, member, orgId, tenantId };
}
const u = (orgId: string, s = ''): string => `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}${s}`;

async function draft(owner: Client, orgId: string, title = 'Home'): Promise<string> {
  const r = await owner.post(u(orgId, '/pages'), { title, sections: [{ type: 'hero', data: { heading: 'Hi' } }] });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.pageId;
}
async function pendingFor(c: Client, pageId: string): Promise<PendingApproval | undefined> {
  const list = await c.get<{ items: PendingApproval[] }>('/host/openwop-app/approvals?status=pending');
  expect(list.status).toBe(200);
  return list.body.items.find((a) => a.kind === 'content-publish' && a.pageId === pageId);
}
/** ADR 0593 D2 — how many GOVERNANCE_DECISION entries this tenant's
 *  tamper-evident chain holds. The wedge's durable half was that EVERY decide
 *  attempt appended one and then compensated, so a card nobody could clear also
 *  grew the record of record without bound. */
const governanceEntryCount = async (tenantId: string): Promise<number> =>
  (await listChain(tenantId)).filter((e) => e.kind === AUDIT_KIND_GOVERNANCE_DECISION).length;

const status = async (owner: Client, orgId: string, pageId: string): Promise<string> =>
  (await owner.get(u(orgId, `/pages/${pageId}`))).body.status;

describe('cms editorial approval — ONE decision path (submit always queues)', () => {
  for (const gate of ['on', 'off'] as const) {
    it(`submit queues a content-publish approval regardless of toggle (gate ${gate})`, async () => {
      await setGate(gate);
      const { owner, orgId } = await ownerWithMember('viewer');
      const pageId = await draft(owner, orgId);
      const sub = await owner.post(u(orgId, `/pages/${pageId}/submit`));
      expect(sub.status, JSON.stringify(sub.body)).toBe(200);
      expect(sub.body.status).toBe('in_review');
      const appr = await pendingFor(owner, pageId);
      expect(appr, 'a content-publish approval should be queued').toBeTruthy();
      expect(appr?.orgId).toBe(orgId);
    });
  }

  it('the header approve button resolves the shared row and publishes (page-decide)', async () => {
    await setGate('off');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId);
    await owner.post(u(orgId, `/pages/${pageId}/submit`));
    const approve = await owner.post(u(orgId, `/pages/${pageId}/approve`));
    expect(approve.status, JSON.stringify(approve.body)).toBe(200);
    expect(approve.body.status).toBe('published');
    // The row is now resolved (no longer pending).
    expect(await pendingFor(owner, pageId)).toBeUndefined();
  });

  it('inbox-decide ≡ page-decide — claiming the row from the inbox also publishes', async () => {
    await setGate('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId);
    await owner.post(u(orgId, `/pages/${pageId}/submit`));
    const appr = await pendingFor(owner, pageId);
    const claim = await owner.post<{ status: string }>(`/host/openwop-app/approvals/${appr!.approvalId}/claim`);
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    expect(claim.body.status).toBe('approved');
    expect(await status(owner, orgId, pageId)).toBe('published');
  });

  it('the header reject button resolves the shared row and returns the page to draft', async () => {
    await setGate('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId);
    await owner.post(u(orgId, `/pages/${pageId}/submit`));
    const appr = await pendingFor(owner, pageId);
    expect(appr).toBeTruthy();
    const rej = await owner.post(u(orgId, `/pages/${pageId}/reject`));
    expect(rej.status, JSON.stringify(rej.body)).toBe(200);
    expect(rej.body.status).toBe('draft');
    expect(await pendingFor(owner, pageId)).toBeUndefined();
    // The SHARED row was resolved as a rejection (not approved, not deleted).
    expect((await getApproval(appr!.approvalId))?.status).toBe('rejected');
  });

  it('submit is idempotent — one open approval per page', async () => {
    await setGate('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId);
    expect((await owner.post(u(orgId, `/pages/${pageId}/submit`))).status).toBe(200);
    const first = await pendingFor(owner, pageId);
    expect(first).toBeTruthy();
    // A re-submit of an in_review page is LEGAL (`submit.from` includes
    // `in_review`) — it repins the open row rather than opening a second one.
    const again = await owner.post(u(orgId, `/pages/${pageId}/submit`));
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    const list = await owner.get<{ items: PendingApproval[] }>('/host/openwop-app/approvals?status=pending');
    const mine = list.body.items.filter((a) => a.kind === 'content-publish' && a.pageId === pageId);
    expect(mine.map((a) => a.approvalId)).toEqual([first!.approvalId]);
  });

  it('an editor (workspace:write, no host:content:publish) can submit but not decide', async () => {
    await setGate('on');
    const { owner, member, orgId } = await ownerWithMember('editor');
    const pageId = await draft(owner, orgId);
    const sub = await member.post(u(orgId, `/pages/${pageId}/submit`));
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    // The row is org-filtered OUT of the editor's inbox but visible to the owner.
    expect(await pendingFor(member, pageId)).toBeUndefined();
    const appr = await pendingFor(owner, pageId);
    expect(appr).toBeTruthy();
    // The header approve button 403s for the editor (route bar), page unchanged.
    const denied = await member.post(u(orgId, `/pages/${pageId}/approve`));
    expect(denied.status).toBe(403);
    // …and even with the id, the editor cannot decide it via the inbox.
    const claim = await member.post<ErrBody>(`/host/openwop-app/approvals/${appr!.approvalId}/claim`);
    expect(claim.status).toBe(403);
    // The ORG-ROLE refusal, not separation of duties (this editor submitted the
    // page, so a self-approval refusal would also be a 403).
    // ADR 0942 D13: deciding a page review needs the publish right (it was host:members:manage).
    expect(claim.body.details?.requiredScope).toBe('host:content:publish');
    expect(await status(owner, orgId, pageId)).toBe('in_review');
  });

  it('ADR 0942 D13: a custom Publisher sees the review in the inbox and decides it, without managing members', async () => {
    await setGate('on');
    const tenantId = `org:appr-${Date.now()}-${n++}`;
    const owner = client();
    await signup(owner, tenantId);
    const member = client();
    const memberUser = await signup(member, tenantId);
    const orgId = (await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' })).body.orgId;
    const role = await owner.post<{ roleId: string }>(`/host/openwop-app/orgs/${encodeURIComponent(orgId)}/roles`, { name: 'Publisher', scopes: ['workspace:read', 'workspace:write', 'approvals:respond', 'host:content:publish'] });
    expect(role.status, JSON.stringify(role.body)).toBe(201);
    expect((await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'P', subject: memberUser.userId, roles: [role.body.roleId] })).status).toBe(201);
    const pageId = await draft(owner, orgId);
    expect((await owner.post(u(orgId, `/pages/${pageId}/submit`))).status).toBe(200);
    const appr = await pendingFor(member, pageId); // the audience: whoever may decide it
    expect(appr).toMatchObject({ kind: 'content-publish', pageId, approvalId: expect.any(String) });
    const claim = await member.post(`/host/openwop-app/approvals/${appr!.approvalId}/claim`);
    expect(claim.status, JSON.stringify(claim.body)).toBe(200);
    expect(await status(owner, orgId, pageId)).toBe('published');
    // The same person still cannot add a member.
    const add = await member.post<ErrBody>(`/host/openwop-app/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'X', roles: ['viewer'] });
    expect(add.status).toBe(403);
  });

  it('CAS: a page with no pending review cannot be decided (409)', async () => {
    await setGate('off');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId); // never submitted → no row
    const approve = await owner.post(u(orgId, `/pages/${pageId}/approve`));
    expect(approve.status).toBe(409);
    expect(approve.body.error).toBe('conflict');
    expect(approve.body.message).toMatch(/no pending review/);
    expect(await status(owner, orgId, pageId)).toBe('draft');
  });

  it('direct publish is a bypass and 409s when the gate is ON', async () => {
    await setGate('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId);
    const pub = await owner.post(u(orgId, `/pages/${pageId}/publish`));
    expect(pub.status).toBe(409);
    expect(pub.body.details?.gate).toBe('cms-approval-gate');
    expect(await status(owner, orgId, pageId)).toBe('draft'); // nothing published
  });

  it('direct publish is allowed when the gate is OFF and clears any pending review', async () => {
    await setGate('off');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId);
    await owner.post(u(orgId, `/pages/${pageId}/submit`));
    expect(await pendingFor(owner, pageId)).toBeTruthy();
    const pub = await owner.post(u(orgId, `/pages/${pageId}/publish`));
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect(pub.body.status).toBe('published');
    expect(await pendingFor(owner, pageId)).toBeUndefined(); // no orphan
  });

  // ADR 0593 D2 (CMSA-2a) — this test PINNED THE DEFECT. It asserted that a
  // decide against a deleted page 404s and leaves the row "still pending
  // (re-opened)", which read as refuse-not-fall-through and was correct
  // PER DECIDE — but the per-decide framing hid the class: the row was pending
  // FOREVER, both verbs threw forever, and every attempt appended a
  // GOVERNANCE_DECISION entry to the tamper-evident chain before compensating.
  // An UNCLEARABLE card. Delete now cascades the review, and the decide arm
  // closes any that a best-effort cascade missed.
  it('deleting the page CLOSES its pending review — no unclearable card (CMSA-2a)', async () => {
    await setGate('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId);
    await owner.post(u(orgId, `/pages/${pageId}/submit`));
    const appr = await pendingFor(owner, pageId);
    expect(appr).toBeTruthy();

    expect((await owner.del(u(orgId, `/pages/${pageId}`))).status).toBe(204);
    // The producer cascade cleared it — the card is GONE from the inbox, not
    // sitting there rejecting every click.
    expect(await pendingFor(owner, pageId)).toBeUndefined();

    // …and a decide attempt is a clean, terminal refusal, never a reopen.
    //
    // ADR 0859 D6 — CORRECTED: this was the already-resolved 409. The delete now also
    // removes the page's resolved review rows (pruning keeps the newest one per page so
    // the author can read it, and a deleted page has no author left to read it — the
    // closure itself is on the governance chain). So the row is GONE: the claim is a
    // 404 and nothing comes back to life.
    const claim = await owner.post(`/host/openwop-app/approvals/${appr!.approvalId}/claim`);
    expect(claim.status, JSON.stringify(claim.body)).toBe(404);
    expect(await getApproval(appr!.approvalId)).toBeNull();
    expect(await pendingFor(owner, pageId)).toBeUndefined();
  });

  it('the decide arm itself closes a row whose page vanished — the backstop (CMSA-2)', async () => {
    // Every producer cascade is best-effort, and a FUTURE producer has no
    // cascade at all. The guarantee lives in the decide arm: a guard that cannot
    // identify its subject refuses AND leaves no unclearable card.
    await setGate('on');
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId);
    await owner.post(u(orgId, `/pages/${pageId}/submit`));
    expect(await pendingFor(owner, pageId)).toBeTruthy();

    // Simulate a producer whose cascade failed: drop the page WITHOUT the
    // cascade (the raw service delete the route wraps is what carries it, so we
    // re-create the stranded shape by re-opening the row after the delete).
    //
    // ADR 0859 D6 — CORRECTED: the delete now removes the page's resolved rows, so
    // there is nothing left to reopen. The stranded shape is re-created as the row a
    // failed cascade leaves behind: a PENDING review for a page that no longer exists.
    expect((await owner.del(u(orgId, `/pages/${pageId}`))).status).toBe(204);
    const stranded = await createContentApproval({ tenantId, orgId, pageId, pageTitle: 'Stranded', pageVersion: 1, proposal: 'Publish' });
    const appr = { approvalId: stranded.approvalId };
    expect((await getApproval(appr.approvalId))?.status).toBe('pending');

    const before = await governanceEntryCount(tenantId);
    const first = await owner.post<ErrBody>(`/host/openwop-app/approvals/${appr.approvalId}/claim`);
    expect(first.status, JSON.stringify(first.body)).toBe(409);
    expect(first.body.details?.reason).toBe('review_closed');
    const closed = await getApproval(appr.approvalId);
    expect(closed?.status).toBe('rejected');
    expect(closed?.note).toContain('deleted');
    // ATTRIBUTION — the system closed it, so no human's name is on the decision.
    expect(closed?.decidedBy).toBeUndefined();

    // Repeat attempts append NOTHING to the tamper-evident chain — the durable
    // pollution was the half of this defect that survived a page refresh.
    const afterFirst = await governanceEntryCount(tenantId);
    expect(afterFirst).toBe(before + 1);
    for (let i = 0; i < 3; i += 1) {
      expect((await owner.post(`/host/openwop-app/approvals/${appr.approvalId}/claim`)).status).toBe(409);
      expect((await owner.post(`/host/openwop-app/approvals/${appr.approvalId}/reject`)).status).toBe(409);
    }
    expect(await governanceEntryCount(tenantId)).toBe(afterFirst);
  });

  it('restoring a version closes the pending review instead of wedging it (CMSA-2b)', async () => {
    // `restoreVersion` always lands the page in `draft`, so approve 409'd stale
    // (correct) but reject 409'd-and-reopened FOREVER — `transitionPage('reject')`
    // demands `in_review`. Recoverable only by knowing to resubmit.
    await setGate('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId);
    await owner.post(u(orgId, `/pages/${pageId}/submit`)); // submit snapshots a version
    const versions = await owner.get<{ versions: Array<{ versionId: string }> }>(u(orgId, `/pages/${pageId}/versions`));
    expect(versions.status, JSON.stringify(versions.body)).toBe(200);
    const versionId = versions.body.versions[0]?.versionId;
    expect(versionId, 'submit must have snapshotted a version to restore').toBeTruthy();
    expect(await pendingFor(owner, pageId)).toBeTruthy();

    const restored = await owner.post(u(orgId, `/pages/${pageId}/restore/${versionId}`));
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.status).toBe('draft');
    expect(await pendingFor(owner, pageId)).toBeUndefined(); // closed, not wedged
  });
  // ADR 1280 D2 (PAG-07) — a stay-live rollback puts content in front of readers
  // without a review, so the gate refuses it exactly like a direct publish.
  it('a gated org cannot roll a live page back; restore into the draft is its path', async () => {
    await setGate('off');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await draft(owner, orgId);
    expect((await owner.post(u(orgId, `/pages/${pageId}/publish`))).status).toBe(200);
    const v = (await owner.get<{ versions: Array<{ versionId: string }> }>(u(orgId, `/pages/${pageId}/versions`))).body.versions[0]!;
    const live = (await owner.get(u(orgId, `/pages/${pageId}`))).body as { version: number; status: string };
    await setGate('on');
    const refused = await owner.post<ErrBody>(u(orgId, `/pages/${pageId}/rollback/${v.versionId}`));
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.details?.gate).toBe('cms-approval-gate');
    const after = (await owner.get(u(orgId, `/pages/${pageId}`))).body as { version: number; status: string };
    expect([after.version, after.status]).toEqual([live.version, 'published']);
  });
});

// ADR 1356 (Campaign Studio PAG-07) — draft changes beside the live page: a draft
// page linked to the live one, edited while visitors keep the live content, and
// published INTO the live page (one write, it stays live), directly when the gate
// is off and through the review when it is on.
describe('ADR 1356 — draft changes beside the live page', () => {
  const sections = (heading: string): unknown => [{ type: 'hero', data: { heading } }];
  async function livePage(owner: Client, orgId: string): Promise<string> {
    const pageId = await draft(owner, orgId, 'Offer');
    expect((await owner.post(u(orgId, `/pages/${pageId}/publish`))).status).toBe(200);
    return pageId;
  }

  it('gate off: one draft per live page, visitors keep the live content, publishing writes the changes in and removes the draft', async () => {
    await setGate('off');
    const { owner, member, orgId } = await ownerWithMember('editor');
    const pageId = await livePage(owner, orgId);
    const before = (await owner.get(u(orgId, `/pages/${pageId}`))).body;
    // An editor may open the draft; a second open returns the same one.
    const opened = await member.post(u(orgId, `/pages/${pageId}/draft`));
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    expect([opened.body.status, opened.body.draftOf]).toEqual(['draft', pageId]);
    const again = await owner.post(u(orgId, `/pages/${pageId}/draft`));
    expect([again.status, again.body.pageId]).toEqual([200, opened.body.pageId]);
    const draftId = opened.body.pageId;
    const edit = await member.patch(u(orgId, `/pages/${encodeURIComponent(draftId)}`), { title: 'Offer, improved', sections: sections('New') });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    // The live page is untouched by the draft's edits.
    const mid = (await owner.get(u(orgId, `/pages/${pageId}`))).body;
    expect([mid.title, mid.version, mid.status]).toEqual(['Offer', before.version, 'published']);
    // Publishing is admin-tier; an editor is refused.
    const denied = await member.post<ErrBody>(u(orgId, `/pages/${encodeURIComponent(draftId)}/publish-draft`));
    expect(denied.status).toBe(403);
    // A stale pin is refused and changes nothing.
    const stale = await owner.post<ErrBody>(u(orgId, `/pages/${encodeURIComponent(draftId)}/publish-draft`), { expectedVersion: 1 });
    expect([stale.status, stale.body.details?.reason]).toEqual([409, 'stale_review']);
    const pub = await owner.post(u(orgId, `/pages/${encodeURIComponent(draftId)}/publish-draft`), { expectedVersion: edit.body.version });
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect([pub.body.pageId, pub.body.title, pub.body.status, pub.body.version]).toEqual([pageId, 'Offer, improved', 'published', before.version + 1]);
    expect(JSON.stringify(pub.body.sections)).toContain('New');
    expect(pub.body.publishedVersion).toBe(pub.body.version);
    expect((await owner.get(u(orgId, `/pages/${encodeURIComponent(draftId)}`))).status).toBe(404);
    // The published content is a kept version (rollback can return to the old one).
    const versions = (await owner.get<{ versions: Array<{ version: number }> }>(u(orgId, `/pages/${pageId}/versions`))).body.versions.map((v) => v.version);
    expect(versions).toContain(pub.body.version);
  });

  it('a draft never goes live at its own address, cannot be scheduled, and dies with its live page', async () => {
    await setGate('off');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await livePage(owner, orgId);
    const draftId = (await owner.post(u(orgId, `/pages/${pageId}/draft`))).body.pageId;
    const direct = await owner.post<ErrBody>(u(orgId, `/pages/${encodeURIComponent(draftId)}/publish`));
    expect([direct.status, direct.body.details?.reason]).toEqual([409, 'draft_of_live']);
    const at = new Date(Date.now() + 86_400_000).toISOString();
    const sched = await owner.post<ErrBody>(u(orgId, `/pages/${encodeURIComponent(draftId)}/schedule`), { at });
    expect([sched.status, sched.body.details?.reason]).toEqual([409, 'draft_of_live']);
    // Only a live page has a separate draft, and a draft has no draft of its own.
    const other = await draft(owner, orgId, 'Plain');
    expect((await owner.post<ErrBody>(u(orgId, `/pages/${other}/draft`))).body.details?.reason).toBe('not_live');
    expect((await owner.post<ErrBody>(u(orgId, `/pages/${encodeURIComponent(draftId)}/draft`))).body.details?.reason).toBe('is_draft');
    // A live page that left the site: its draft cannot be published into it.
    expect((await owner.post(u(orgId, `/pages/${pageId}/unpublish`))).status).toBe(200);
    const gone = await owner.post<ErrBody>(u(orgId, `/pages/${encodeURIComponent(draftId)}/publish-draft`));
    expect([gone.status, gone.body.details?.reason]).toEqual([409, 'live_page_gone']);
    expect((await owner.del(u(orgId, `/pages/${pageId}`))).status).toBeLessThan(300);
    expect((await owner.get(u(orgId, `/pages/${encodeURIComponent(draftId)}`))).status).toBe(404);
  });

  it('gate on: direct publish of a draft is refused; approving the submitted draft writes it into the live page', async () => {
    await setGate('off');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pageId = await livePage(owner, orgId);
    const draftId = (await owner.post(u(orgId, `/pages/${pageId}/draft`))).body.pageId;
    await owner.patch(u(orgId, `/pages/${encodeURIComponent(draftId)}`), { title: 'Offer v2' });
    await setGate('on');
    const refused = await owner.post<ErrBody>(u(orgId, `/pages/${encodeURIComponent(draftId)}/publish-draft`));
    expect([refused.status, refused.body.details?.gate]).toEqual([409, 'cms-approval-gate']);
    expect((await owner.post(u(orgId, `/pages/${encodeURIComponent(draftId)}/submit`))).status).toBe(200);
    const approve = await owner.post(u(orgId, `/pages/${encodeURIComponent(draftId)}/approve`));
    expect(approve.status, JSON.stringify(approve.body)).toBe(200);
    expect([approve.body.pageId, approve.body.title, approve.body.status]).toEqual([pageId, 'Offer v2', 'published']);
    expect((await owner.get(u(orgId, `/pages/${encodeURIComponent(draftId)}`))).status).toBe(404);
    // An edit after submit is not what the reviewer read: approve is refused.
    const draft2 = (await owner.post(u(orgId, `/pages/${pageId}/draft`))).body.pageId;
    await owner.post(u(orgId, `/pages/${encodeURIComponent(draft2)}/submit`));
    await owner.patch(u(orgId, `/pages/${encodeURIComponent(draft2)}`), { title: 'Sneaky' });
    const stale = await owner.post<ErrBody>(u(orgId, `/pages/${encodeURIComponent(draft2)}/approve`));
    expect(stale.status).toBe(409);
    expect((await owner.get(u(orgId, `/pages/${pageId}`))).body.title).toBe('Offer v2');
  });

  // ADR 1377. Sabotage: file the missing review without `askersOfWaiting`.
  it('a promotion whose review was never filed is not approved by the person who asked for it', async () => {
    await setGate('off');
    const { owner, member, orgId, tenantId } = await ownerWithMember('admin');
    const pageId = await livePage(owner, orgId);
    await setGate('on');
    const live = (await getPage(tenantId, orgId, pageId))!;
    // The server stops between the two writes: the draft is in review, and no review names anybody.
    await preparePagePromotion(tenantId, orgId, pageId, 'by-hand:t:1', 'pver:w', live.createdBy, 'finalize', [live.createdBy, 'u-behind-it']);
    const { draft: asked } = await openLiveDraft(tenantId, orgId, pageId, live.createdBy, { title: 'Winner', sections: live.sections, promotes: 'by-hand:t:1' });
    await transitionPage(tenantId, orgId, asked.pageId, 'submit', live.createdBy);
    expect(await pendingFor(owner, asked.pageId)).toBeUndefined();
    const approve = (c: Client): Promise<Res<PageBody>> => c.post(u(orgId, `/pages/${encodeURIComponent(asked.pageId)}/approve`));
    const own = await approve(owner);
    expect([own.status, own.body.details?.reason]).toEqual([403, 'separation-of-duties']);
    const other = await approve(member);
    expect([other.status, other.body.title], JSON.stringify(other.body)).toEqual([200, 'Winner']);
  });

  // ADR 1377. Every answer has to hold the page's own words, so an empty one proves nothing.
  // Sabotage: put `promotionReceipts` in the answer of `/content/pages`, or let a kept version or a copy take the whole page.
  it('who asked for a promotion is kept in the row of the page and leaves the workspace nowhere', async () => {
    await setGate('off');
    const { owner, orgId, tenantId } = await ownerWithMember('admin');
    const ask = (org: string, id: string): Promise<unknown> => preparePagePromotion(tenantId, org, id, 'by-hand:t:1', 'pver:w', 'u-owner', 'finalize', ['u-asked']);
    const pageId = await livePage(owner, orgId);
    const fresh = await draft(owner, orgId, 'Offer, not live'); // a release takes a page that is not live yet as it is
    const ofTenant = await createPage({ tenantId, orgId: tenantId, title: 'Offer of the workspace', createdBy: 'u-owner' }); // `/content/pages` reads this one
    for (const [org, id] of [[orgId, pageId], [orgId, fresh], [tenantId, ofTenant.pageId]] as const) await ask(org, id);
    expect((await owner.patch(u(orgId, `/pages/${pageId}`), { title: 'Offer 2' })).status).toBe(200); // keeps a version of a page that names somebody
    const live = (await getPage(tenantId, orgId, pageId))!;
    await createOrg({ tenantId, orgId: tenantId, name: 'Root', createdBy: 'test' });
    await createMember({ tenantId, orgId: tenantId, subject: live.createdBy, displayName: 'O', roles: ['editor'] });
    const kv = hostExtStorage()!;
    const rowsNaming = async (): Promise<number> => (await kv.kvList('hostext:')).filter((r) => r.value.includes('u-asked')).length;
    expect(await rowsNaming(), 'the three pages').toBe(3);

    const releases = getToggleDefault('cms-site-releases')!;
    await saveConfig({ ...releases, status: 'on' }, 'test');
    process.env.OPENWOP_PAGES_HOST = 'pages.example.test'; // the preview draws a page only for a site with an address
    const locales = process.env.OPENWOP_I18N_LOCALES;
    process.env.OPENWOP_I18N_LOCALES = 'en,es'; // `/content/pages` answers only on a host with languages
    process.env.OPENWOP_PAGES_HOST_REPORT = 'https://example.test/report';
    const told: Record<string, { status: number; body: unknown }> = {};
    try {
      const release = await createRelease(tenantId, orgId, { name: 'Offer in spring' }, live.createdBy);
      await addToRelease(tenantId, orgId, release.releaseId, { pageId: fresh }, live.createdBy);
      const nodes = buildCmsSurface({ tenantId, actingUserId: live.createdBy });
      told.node = { status: 200, body: await nodes.getPage!({ orgId, slug: live.slug }) };
      told.nodes = { status: 200, body: await nodes.listPages!({ orgId }) };
      const [kept] = (await owner.get<{ versions: Array<{ versionId: string }> }>(u(orgId, `/pages/${pageId}/versions`))).body.versions;
      for (const path of [u(orgId, `/pages/${pageId}/versions/${kept!.versionId}`), u(orgId, `/releases/${release.releaseId}`), u(orgId, `/releases/${release.releaseId}/items/${encodeURIComponent(fresh)}/content`), '/content/pages']) told[path] = await owner.get<unknown>(path);
      const pub = `/host/openwop-app/public/${encodeURIComponent(orgId)}`;
      for (const path of [`${pub}/pages`, `${pub}/pages/${live.slug}`, `${pub}/prerender/${live.slug}`]) {
        const r = await fetch(`${BASE}${path}`);
        told[path] = { status: r.status, body: await r.text() };
      }
      told.preview = await owner.post<unknown>(`/host/openwop-app/publishing/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(pageId)}/render`, { title: live.title, sections: live.sections });
      told.copy = await owner.post<unknown>(u(orgId, '/pages'), { ...live, slug: 'copied', title: 'Offer, copied' });
    } finally {
      delete process.env.OPENWOP_PAGES_HOST;
      delete process.env.OPENWOP_PAGES_HOST_REPORT;
      if (locales === undefined) delete process.env.OPENWOP_I18N_LOCALES; else process.env.OPENWOP_I18N_LOCALES = locales;
      await saveConfig(releases, 'test');
    }
    expect(Object.entries(told).map(([where, r]) => [where, r.status < 300, JSON.stringify(r.body).includes('Offer'), /u-asked|askedBy/.test(JSON.stringify(r.body))]), JSON.stringify(told['/content/pages']))
      .toEqual(Object.keys(told).map((where) => [where, true, true, false]));
    expect(Object.keys(told)).toHaveLength(11);
    expect(await rowsNaming(), 'no copy, version or release took them along').toBe(3);
  });

  // ADR 1377. Sabotage: submit without `askersOfWaiting`, in the route or in the node.
  it.each([['in the editor', 'live'], ['by a node', 'live'], ['in the editor', 'not live']])('a promotion that stopped at its draft and is submitted %s names who asked for it too (page %s)', async (how, was) => {
    await setGate('off');
    const { owner, member, orgId, tenantId } = await ownerWithMember('admin');
    const pageId = was === 'live' ? await livePage(owner, orgId) : await draft(owner, orgId, 'Offer');
    await setGate('on');
    const live = (await getPage(tenantId, orgId, pageId))!;
    await preparePagePromotion(tenantId, orgId, pageId, 'by-hand:t:1', 'pver:w', live.createdBy, 'finalize', [live.createdBy]);
    // A page nobody sees yet is its own draft.
    const { draft: left } = was !== 'live' ? { draft: live } : await openLiveDraft(tenantId, orgId, pageId, live.createdBy, { title: 'Winner', sections: live.sections, promotes: 'by-hand:t:1' });
    if (how === 'by a node') await buildCmsSurface({ tenantId, actingUserId: 'u-second' }).submitPage!({ orgId, pageId: left.pageId });
    else expect((await member.post(u(orgId, `/pages/${encodeURIComponent(left.pageId)}/submit`))).status).toBe(200);
    const [row] = (await listApprovals(tenantId, 'pending')).filter((a) => a.pageId === left.pageId);
    expect(row).toMatchObject({ submitters: [expect.not.stringMatching(live.createdBy)], submitterCauses: [live.createdBy] });
  });

  // ADR 1377. Sabotage: count a receipt of an earlier version.
  it('a promotion that was given up names nobody when other words are submitted later', async () => {
    await setGate('off');
    const { owner, orgId, tenantId } = await ownerWithMember('admin');
    const pageId = await livePage(owner, orgId);
    const live = (await getPage(tenantId, orgId, pageId))!;
    await preparePagePromotion(tenantId, orgId, pageId, 'by-hand:t:1', 'pver:w', 'u-earlier', 'finalize', ['u-earlier']);
    await transitionPage(tenantId, orgId, pageId, 'unpublish', live.createdBy);
    await updatePage(tenantId, orgId, pageId, { title: 'Other words' }, live.createdBy);
    expect(JSON.stringify((await getPage(tenantId, orgId, pageId))!.promotionReceipts), 'the old receipt is still there').toContain('u-earlier');
    expect((await owner.post(u(orgId, `/pages/${encodeURIComponent(pageId)}/submit`))).status).toBe(200);
    const [row] = (await listApprovals(tenantId, 'pending')).filter((a) => a.pageId === pageId);
    expect(row!.submitters).toEqual([live.createdBy]);
    expect(row!.submitterCauses ?? []).toEqual([]);
  });
});

// ADR 1356 correction (2026-12-23) — a draft remembers the live content it started
// from, so it cannot silently replace a change made to the live page since.
describe('ADR 1356 — a draft over a live page that moved', () => {
  const hero = (heading: string): unknown => [{ type: 'hero', data: { heading } }];
  async function draftedPage(owner: Client, orgId: string): Promise<{ pageId: string; draftPath: string }> {
    const pageId = await draft(owner, orgId, 'Offer');
    expect((await owner.post(u(orgId, `/pages/${pageId}/publish`))).status).toBe(200);
    const opened = await owner.post(u(orgId, `/pages/${pageId}/draft`));
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const draftPath = `/pages/${encodeURIComponent(opened.body.pageId)}`;
    expect((await owner.patch(u(orgId, draftPath), { sections: hero('From the draft') })).status).toBe(200);
    return { pageId, draftPath };
  }
  type Moved = { details?: { reason?: string; liveVersion?: number } };

  it('refuses to publish over a live edit, keeps the draft only over the version that was shown, then publishes', async () => {
    await setGate('off');
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId, draftPath } = await draftedPage(owner, orgId);
    const hot = await owner.patch(u(orgId, `/pages/${pageId}`), { sections: hero('Price fixed live') });
    expect(hot.status, JSON.stringify(hot.body)).toBe(200);
    const refused = await owner.post<Moved>(u(orgId, `${draftPath}/publish-draft`));
    expect([refused.status, refused.body.details?.reason, refused.body.details?.liveVersion]).toEqual([409, 'live_moved', hot.body.version]);
    expect(JSON.stringify((await owner.get(u(orgId, `/pages/${pageId}`))).body.sections)).toContain('Price fixed live');
    // The live page moves AGAIN before the author answers: their yes was for the older one.
    const again = await owner.patch(u(orgId, `/pages/${pageId}`), { sections: hero('Fixed twice') });
    const late = await owner.post<Moved>(u(orgId, `${draftPath}/keep-draft`), { liveVersion: hot.body.version });
    expect([late.status, late.body.details?.liveVersion]).toEqual([409, again.body.version]);
    expect((await owner.post(u(orgId, `${draftPath}/keep-draft`), {})).status).toBe(400);
    expect((await owner.post(u(orgId, `${draftPath}/keep-draft`), { liveVersion: again.body.version })).status).toBe(200);
    const pub = await owner.post(u(orgId, `${draftPath}/publish-draft`));
    expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    expect(JSON.stringify(pub.body.sections)).toContain('From the draft');
  });

  it('a live change the draft does not carry (its address) is not a conflict', async () => {
    await setGate('off');
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId, draftPath } = await draftedPage(owner, orgId);
    const moved = await owner.patch(u(orgId, `/pages/${pageId}`), { slug: 'offer-renamed' });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const pub = await owner.post(u(orgId, `${draftPath}/publish-draft`));
    expect([pub.status, pub.body.slug]).toEqual([200, 'offer-renamed']);
  });

  it('gate on: refused at submit and at approve, the review stays open, and an in-review draft cannot be kept', async () => {
    await setGate('off');
    const { owner, orgId } = await ownerWithMember('viewer');
    const { pageId, draftPath } = await draftedPage(owner, orgId);
    const first = await owner.patch(u(orgId, `/pages/${pageId}`), { sections: hero('Live one') });
    const submit = await owner.post<Moved>(u(orgId, `${draftPath}/submit`));
    expect([submit.status, submit.body.details?.reason]).toEqual([409, 'live_moved']);
    expect((await owner.post(u(orgId, `${draftPath}/keep-draft`), { liveVersion: first.body.version })).status).toBe(200);
    expect((await owner.post(u(orgId, `${draftPath}/submit`))).status).toBe(200);
    const second = await owner.patch(u(orgId, `/pages/${pageId}`), { sections: hero('Live two') });
    await setGate('on');
    const approve = await owner.post<Moved>(u(orgId, `${draftPath}/approve`));
    expect([approve.status, approve.body.details?.reason]).toEqual([409, 'live_moved']);
    expect(JSON.stringify((await owner.get(u(orgId, `/pages/${pageId}`))).body.sections)).toContain('Live two');
    expect((await owner.get<{ review: { status: string } }>(u(orgId, `${draftPath}/review`))).body.review.status).toBe('pending');
    const held = await owner.post<Moved>(u(orgId, `${draftPath}/keep-draft`), { liveVersion: second.body.version });
    expect([held.status, held.body.details?.reason]).toEqual([409, 'draft_in_review']);
    expect((await owner.post(u(orgId, `${draftPath}/reject`))).status).toBe(200);
    await setGate('off');
  });
});

// Campaign Studio GOV-02 (user decision 2026-12-19) — the gate is also in force for
// one CLIENT whose own autonomy policy says publishing needs approval. Everyone else
// keeps today's behaviour: no policy of their own, or the autonomy feature off.
describe("GOV-02 — a client's autonomy policy gates publishing that client's pages", () => {
  const setAutonomy = async (status: 'on' | 'off'): Promise<void> => {
    for (const id of ['campaign-orchestration', 'campaign-orchestration.autonomy']) {
      const d = getToggleDefault(id);
      expect(d, `${id} toggle must be declared`).toBeTruthy();
      if (d) await saveConfig({ ...d, status }, 'test');
    }
  };
  const secondOrg = async (owner: Client): Promise<string> => {
    const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Own site' });
    expect(org.status, JSON.stringify(org.body)).toBe(201);
    return org.body.orgId;
  };

  it('review-everything on the client: direct and scheduled publish 409 there, and only there', async () => {
    await setGate('off');
    await setAutonomy('on');
    try {
      const { owner, orgId, tenantId } = await ownerWithMember('viewer');
      const ownOrg = await secondOrg(owner);
      expect(await bindClientPresetIfAbsent(tenantId, orgId, 'review-everything@1', 'test')).toBe(true);
      const pageId = await draft(owner, orgId);
      const pub = await owner.post(u(orgId, `/pages/${pageId}/publish`));
      expect(pub.status, JSON.stringify(pub.body)).toBe(409);
      expect(pub.body.details?.gate).toBe('cms-approval-gate');
      const sched = await owner.post(u(orgId, `/pages/${pageId}/schedule`), { at: new Date(Date.now() + 3_600_000).toISOString() });
      expect(sched.status, JSON.stringify(sched.body)).toBe(409);
      expect(await status(owner, orgId, pageId)).toBe('draft');
      // The review path stays open: submit, then approve, publishes the exact version.
      expect((await owner.post(u(orgId, `/pages/${pageId}/submit`))).status).toBe(200);
      expect(await pendingFor(owner, pageId)).toBeTruthy();
      // The same person's org with no policy of its own publishes directly, as today.
      const ownPage = await draft(owner, ownOrg);
      const ownPub = await owner.post(u(ownOrg, `/pages/${ownPage}/publish`));
      expect(ownPub.status, JSON.stringify(ownPub.body)).toBe(200);
      expect(ownPub.body.status).toBe('published');
    } finally {
      await setAutonomy('off');
    }
  });

  it("only the client's own rule counts: guarded and autopilot (notify-after) do not gate; a blocked rule does; autonomy off does not", async () => {
    await setGate('off');
    await setAutonomy('on');
    try {
      const { owner, orgId, tenantId } = await ownerWithMember('viewer');
      expect(await bindClientPresetIfAbsent(tenantId, orgId, 'guarded@1', 'test')).toBe(true);
      expect(await clientPolicyGatesPublish(tenantId, orgId), 'guarded: content.publish is notify-after').toBe(false);
      const pageId = await draft(owner, orgId);
      expect((await owner.post(u(orgId, `/pages/${pageId}/publish`))).status).toBe(200);

      const other = await secondOrg(owner);
      expect(await clientPolicyGatesPublish(tenantId, other), 'no policy of its own: the fallback preset does not gate').toBe(false);
      await savePolicy({
        tenantId, orgId: other, actor: 'test', expected: null,
        input: { kind: 'custom', name: 'No agent publishing', basePreset: 'autopilot@1', rules: [{ actionClass: 'content.publish', default: { outcome: 'blocked', reason: 'people publish' } }] },
      });
      expect(await clientPolicyGatesPublish(tenantId, other), 'blocked for agents: a person goes through review').toBe(true);

      await setAutonomy('off');
      expect(await clientPolicyGatesPublish(tenantId, other), 'the policy applies only while autonomy is on').toBe(false);
      const p2 = await draft(owner, other);
      expect((await owner.post(u(other, `/pages/${p2}/publish`))).status).toBe(200);
    } finally {
      await setAutonomy('off');
    }
  });
});


/**
 * ADR 1366 — site releases: several pages prepared, reviewed, launched, timed and undone as
 * one. The first case is the safety argument. It stops the server after every single write of
 * a launch, and reads the site at that moment and again after the sweep.
 *
 * Sabotage: name the release on the site row before the pages are locked, skip the frozen
 * read in `pagesForVisitors`, settle without `readSwitchedRelease`, drop the hash compare or
 * `editedSinceFrozen` in `decideRelease`, drop `assertNotInRelease` in `transitionPage`.
 */
describe('ADR 1366 — a site release', () => {
  interface Rel extends ErrBody { releaseId: string; state: string; items: Array<{ pageId: string; kind: string }>; problems: Array<{ pageId: string; reason: string }>; editedSince: Array<{ pageId: string }>; canUndo: boolean; undoOf?: string; note?: string }
  const setReleases = async (): Promise<void> => {
    const d = getToggleDefault('cms-site-releases');
    expect(d, 'cms-site-releases toggle must be declared').toBeTruthy();
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  };
  /** Two live pages with changes waiting, one page that is not live yet, one that comes down. */
  async function site(owner: Client, orgId: string): Promise<{ ids: string[]; slugs: string[]; rel: Rel }> {
    const live = [await draft(owner, orgId, 'One'), await draft(owner, orgId, 'Two'), await draft(owner, orgId, 'Leaving')];
    for (const id of live) expect((await owner.post(u(orgId, `/pages/${id}/publish`))).status).toBe(200);
    for (const id of live.slice(0, 2)) {
      const d = await owner.post(u(orgId, `/pages/${id}/draft`));
      const e = await owner.patch(u(orgId, `/pages/${d.body.pageId}`), { sections: [{ type: 'hero', data: { heading: 'New words' } }] });
      expect(e.status, JSON.stringify(e.body)).toBe(200);
    }
    const fresh = await owner.post(u(orgId, '/pages'), { title: 'Fresh', sections: [{ type: 'hero', data: { heading: 'New words' } }] });
    const ids = [...live, fresh.body.pageId];
    const made = await owner.post<Rel>(u(orgId, '/releases'), { name: 'Spring' });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    let rel = made.body;
    for (const [i, pageId] of ids.entries()) {
      const r = await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/items`), { pageId, ...(i === 2 ? { kind: 'unpublish' } : {}) });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      rel = r.body;
    }
    expect(rel.items.map((i) => i.kind)).toEqual(['page', 'page', 'unpublish', 'new-page']);
    expect(rel.problems).toEqual([]);
    return { ids, slugs: ['one', 'two', 'leaving', 'fresh'], rel };
  }
  /** What a visitor finds at each address: `old`, `new`, or `none`. */
  async function seen(tenantId: string, orgId: string, slugs: string[]): Promise<string> {
    const out: string[] = [];
    for (const s of slugs) {
      const hit = await getPublishedBySlug(tenantId, orgId, s);
      out.push(!hit ? 'none' : hit.page.sections[0]?.data.heading === 'New words' ? 'new' : 'old');
    }
    return out.join(' ');
  }
  const OLD = 'old old old none';
  const NEW = 'new new none new';

  it('is all old or all new to a visitor wherever the server stops, and the sweep finishes it', async () => {
    await setGate('off'); await setReleases();
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const { slugs, rel, ids } = await site(owner, orgId);
    expect(await seen(tenantId, orgId, slugs)).toBe(OLD);
    const storage = hostExtStorage() as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const names = Object.getOwnPropertyNames(Object.getPrototypeOf(storage)).concat(Object.keys(storage)).filter((k) => /^kv(Set|Compare|Delete)/.test(k));
    expect(names.length).toBeGreaterThan(1);
    const outcomes = new Set<string>();
    let later = Date.now();
    let current = rel;
    for (let stopAt = 1; stopAt < 400; stopAt += 1) {
      let writes = 0;
      const spies = names.map((k) => {
        const real = storage[k]!.bind(storage);
        return vi.spyOn(storage, k).mockImplementation(async (...a: unknown[]) => { writes += 1; if (writes >= stopAt) throw new Error('stopped'); return real(...a); });
      });
      await publishRelease(tenantId, orgId, current.releaseId, 'user:x').catch(() => undefined);
      const finished = writes < stopAt;
      for (const s of spies) s.mockRestore();
      const during = await seen(tenantId, orgId, slugs);
      expect([OLD, NEW], `stopped at write ${stopAt}`).toContain(during);
      later += 10 * 60_000;
      await processReleases(later);
      const after = await seen(tenantId, orgId, slugs);
      expect(after, `write ${stopAt}: the sweep changed what visitors had`).toBe(during);
      const row = await getRelease(tenantId, orgId, current.releaseId);
      expect(row?.state, `write ${stopAt}`).toBe(after === NEW ? 'live' : 'draft');
      for (const id of ids) expect((await getPage(tenantId, orgId, id))?.release?.locked, `write ${stopAt}: a lock was left on ${id}`).toBeUndefined();
      outcomes.add(during);
      if (finished) break;
      if (after === NEW) {
        // Put the site back, with the changes prepared again, and stop one write later.
        const undo = await undoRelease(tenantId, orgId, current.releaseId, 'user:x');
        expect(undo.state).toBe('live');
        expect(await seen(tenantId, orgId, slugs)).toBe(OLD);
        for (const id of ids.slice(0, 2)) {
          const d = await openLiveDraft(tenantId, orgId, id, 'user:x');
          await updatePage(tenantId, orgId, d.draft.pageId, { sections: [{ type: 'hero', data: { heading: 'New words' } }] }, 'user:x');
        }
        const again = await createRelease(tenantId, orgId, { name: 'Again' }, 'user:x');
        for (const [i, pageId] of ids.entries()) await addToRelease(tenantId, orgId, again.releaseId, { pageId, ...(i === 2 ? { kind: 'unpublish' as const } : {}) }, 'user:x');
        current = { ...current, releaseId: again.releaseId };
      }
    }
    expect([...outcomes].sort(), 'both sides of the switch were reached').toEqual([NEW, OLD].sort());
  }, 120_000);

  it('holds its pages: one release each, not published alone, and never by an editor', async () => {
    await setGate('off'); await setReleases();
    const { owner, member, orgId } = await ownerWithMember('editor');
    const { ids, rel } = await site(owner, orgId);
    const other = await owner.post<Rel>(u(orgId, '/releases'), { name: 'Other' });
    const twice = await owner.post<Rel>(u(orgId, `/releases/${other.body.releaseId}/items`), { pageId: ids[0] });
    expect([twice.status, twice.body.details?.reason]).toEqual([409, 'in_release']);
    const alone = await owner.post(u(orgId, `/pages/${ids[3]}/publish`));
    expect([alone.status, alone.body.details?.reason]).toEqual([409, 'in_release']);
    const changes = await owner.post(u(orgId, `/pages/${ids[0]}~draft/publish-draft`));
    expect([changes.status, changes.body.details?.reason]).toEqual([409, 'in_release']);
    expect((await member.post(u(orgId, `/releases/${rel.releaseId}/publish`))).status, 'an editor may build one, not launch it').toBe(403);
    // Out of the release, the page is its own again.
    expect((await owner.del(u(orgId, `/releases/${rel.releaseId}/items/${ids[3]}`))).status).toBe(200);
    expect((await owner.post(u(orgId, `/pages/${ids[3]}/publish`))).status).toBe(200);
  });

  it('changes nothing when one page cannot go live, and says which', async () => {
    await setGate('off'); await setReleases();
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const { ids, slugs, rel } = await site(owner, orgId);
    await updatePage(tenantId, orgId, ids[1]!, { title: 'Edited live' }, 'user:x');
    const r = await owner.post<Rel & { details?: { problems?: Array<{ title: string; reason: string }> } }>(u(orgId, `/releases/${rel.releaseId}/publish`));
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect(r.body.details?.problems?.map((p) => [p.title, p.reason])).toEqual([['Two', 'live_moved']]);
    expect(await seen(tenantId, orgId, slugs)).toBe(OLD);
  });

  it('goes live on one approval, of exactly the content that was sent', async () => {
    await setGate('on'); await setReleases();
    try {
      const { owner, member, orgId, tenantId } = await ownerWithMember('admin');
      await setGate('off'); const { ids, slugs, rel } = await site(owner, orgId); await setGate('on');
      expect((await owner.post(`/host/openwop-app/sharing/orgs/${encodeURIComponent(orgId)}/links`, { resourceType: 'cms_release', resourceId: rel.releaseId })).status).toBe(201);
      const direct = await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/publish`));
      expect([direct.status, direct.body.details?.reason]).toEqual([409, 'approval_needed']);
      const releaseReview = async (): Promise<PendingApproval> => {
        const list = await member.get<{ items: PendingApproval[] }>('/host/openwop-app/approvals?status=pending');
        const found = list.body.items.find((a) => a.releaseId === rel.releaseId);
        expect(found, 'the release is in the inbox').toBeTruthy();
        return found!;
      };
      expect((await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/submit`))).body.state).toBe('in_review');
      const own = await owner.post(`/host/openwop-app/approvals/${encodeURIComponent((await releaseReview()).approvalId)}/claim`);
      expect(own.status, 'the person who sent it does not approve it').toBe(403);
      // An edit after it was sent: the reviewer is not asked to sign older words.
      await updatePage(tenantId, orgId, `${ids[0]}~draft`, { title: 'Later' }, 'user:x');
      const stale = await member.post(`/host/openwop-app/approvals/${encodeURIComponent((await releaseReview()).approvalId)}/claim`);
      expect([stale.status, stale.body.details?.reason], JSON.stringify(stale.body)).toEqual([409, 'stale_review']);
      expect(await seen(tenantId, orgId, slugs)).toBe(OLD);
      // Sent back with a reason: a draft again, nothing live.
      const no = await member.post(`/host/openwop-app/approvals/${encodeURIComponent((await releaseReview()).approvalId)}/reject`, { note: 'Shorter, please' });
      expect(no.status, JSON.stringify(no.body)).toBe(200);
      const back = await owner.get<Rel>(u(orgId, `/releases/${rel.releaseId}`));
      expect([back.body.state, back.body.note]).toEqual(['draft', 'Shorter, please']);
      expect((await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/submit`))).status).toBe(200);
      const yes = await member.post(`/host/openwop-app/approvals/${encodeURIComponent((await releaseReview()).approvalId)}/claim`);
      expect(yes.status, JSON.stringify(yes.body)).toBe(200);
      expect((await owner.get<Rel>(u(orgId, `/releases/${rel.releaseId}`))).body.state).toBe('live');
      expect(await seen(tenantId, orgId, slugs)).toBe(NEW);
      // An undo waits for approval too. Deleting it closes that question and frees the release for another.
      const undo = await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/undo`));
      expect(undo.body.state, JSON.stringify(undo.body)).toBe('in_review');
      expect((await owner.del(u(orgId, `/releases/${undo.body.releaseId}`))).status).toBe(204);
      const open = await member.get<{ items: PendingApproval[] }>('/host/openwop-app/approvals?status=pending');
      expect(open.body.items.filter((a) => a.releaseId === undo.body.releaseId)).toEqual([]);
      expect((await owner.get<Rel>(u(orgId, `/releases/${rel.releaseId}`))).body).toMatchObject({ state: 'live', canUndo: true });
      expect(await seen(tenantId, orgId, slugs)).toBe(NEW);
      // Its reviews, one still open, and its preview links go with the organisation; any other review
      // or link keeps it, also when the status index names a decided review twice.
      // Sabotage: count `sharedRows` from `listApprovals` and subtract it; drop either `sharedRows` entry,
      // the type test in one, or a delete from the hook.
      const kv = hostExtStorage()!;
      const rowsOf = async (ns: string): Promise<Array<{ key: string; value: string }>> => (await kv.kvList(`hostext:${ns}:`)).filter((r) => r.value.includes(orgId));
      const link = JSON.parse((await rowsOf('sharing:link'))[0]!.value) as object;
      const decided = (await listApprovals(tenantId, 'approved')).find((a) => a.releaseId === rel.releaseId)!.approvalId;
      const twice = `${tenantId}:pending:${decided}`;
      await kv.kvSet(`hostext:approval:by-tenant-status:${twice}`, JSON.stringify({ ixId: twice, approvalId: decided }));
      const last = await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/undo`));
      expect(last.body.state).toBe('in_review');
      const pages = await owner.get<{ pages: Page[] }>(u(orgId, '/pages'));
      for (const p of pages.body.pages) expect((await owner.del(u(orgId, `/pages/${p.pageId}`))).status).toBe(204);
      const other = await createContentApproval({ tenantId, orgId, pageId: 'gone', pageTitle: 'P', proposal: 'P' });
      await kv.kvSet('hostext:sharing:link:doc', JSON.stringify({ ...link, tokenHash: 'doc', resourceType: 'document' }));
      expect(await deleteOrg(orgId)).toMatchObject({ org: false, blocked: { rows: 2 } });
      await kv.kvDelete('hostext:sharing:link:doc');
      expect(await deleteOrg(orgId)).toMatchObject({ org: false, blocked: { rows: 1 } });
      await rejectPendingApprovalForPage(tenantId, 'gone', 'x');
      expect(await deleteResolvedContentApprovalsForPage(tenantId, 'gone')).toBe(1);
      const open2 = (await listApprovals(tenantId, 'pending')).filter((a) => a.orgId === orgId);
      expect(open2.map((a) => a.releaseId)).toEqual([last.body.releaseId]);
      expect(await deleteOrg(orgId)).toMatchObject({ org: true });
      expect([...(await rowsOf('approval')), ...(await rowsOf('sharing:link'))].map((r) => r.key)).toEqual([]);
      expect(await kv.kvGet(`hostext:approval:by-tenant-status:${twice}`)).toBeNull();
      expect(await getApproval(other.approvalId)).toBeNull();
    } finally { await setGate('off'); }
  });

  // Found in the review of #7556: a page in a release keeps the status `draft`, so the rules for
  // a page in review let its shared words and search settings change after someone approved them.
  // Sabotage: drop `pagesHeldByRelease` from `blockingLiveEditPages`, the frozen scan from
  // `listPagesUsingSharedSection`, or `heldBy` from `isLiveTierPage`.
  const seoOf = (orgId: string, pageId: string): string => `/host/openwop-app/publishing/orgs/${encodeURIComponent(orgId)}/pages/${encodeURIComponent(pageId)}/seo`;
  /** A new page and a live page's draft, each drawing its own shared section, in one release. */
  async function sharedSite(owner: Client, orgId: string): Promise<{ page: string; live: string; ownWords: string; draftWords: string; releaseId: string }> {
    const share = async (name: string): Promise<string> => {
      const r = await owner.post<ErrBody & { sharedSectionId: string }>(u(orgId, '/shared-sections'), { name, type: 'hero', data: { heading: 'Agreed' } });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.sharedSectionId;
    };
    const [ownWords, draftWords] = [await share('Own'), await share('Draft')];
    const ref = (id: string): object[] => [{ type: 'hero', data: { heading: 'x' }, ref: { sharedSectionId: id } }];
    const page = (await owner.post(u(orgId, '/pages'), { title: 'New', sections: ref(ownWords) })).body.pageId;
    const live = await draft(owner, orgId, 'Live');
    expect((await owner.post(u(orgId, `/pages/${live}/publish`))).status).toBe(200);
    await owner.post(u(orgId, `/pages/${live}/draft`));
    expect((await owner.patch(u(orgId, `/pages/${liveDraftIdFor(live)}`), { sections: ref(draftWords) })).status).toBe(200);
    const { releaseId } = (await owner.post<Rel>(u(orgId, '/releases'), { name: 'Agreed' })).body;
    for (const pageId of [page, live]) expect((await owner.post<Rel>(u(orgId, `/releases/${releaseId}/items`), { pageId })).status).toBe(200);
    return { page, live, ownWords, draftWords, releaseId };
  }
  const changeWords = (c: Client, orgId: string, id: string): Promise<Res<ErrBody>> => c.patch<ErrBody>(u(orgId, `/shared-sections/${encodeURIComponent(id)}`), { data: { heading: 'Never agreed' } });

  it('keeps shared words and search settings as they were approved until it is live', async () => {
    await setGate('off'); await setReleases();
    try {
      const { owner, member, orgId, tenantId } = await ownerWithMember('admin');
      const x = await sharedSite(owner, orgId);
      await setGate('on');
      const refused = async (when: string): Promise<void> => {
        for (const id of [x.ownWords, x.draftWords]) {
          const r = await changeWords(owner, orgId, id);
          expect([r.status, r.body.details?.gate], `${when}: shared words`).toEqual([409, 'cms-approval-gate']);
        }
        const seo = await owner.put<ErrBody>(seoOf(orgId, x.page), { metaTitle: 'Never agreed', noindex: true });
        expect([seo.status, seo.body.details?.gate, seo.body.message], `${when}: SEO`).toEqual([409, 'cms-approval-gate', expect.stringContaining('release "Agreed"')]);
        await expect(writeDraftSeoFields({ tenantId, orgId, pageId: x.page, actor: 'run:x', title: 'Never agreed', replace: true }), `${when}: a run`).rejects.toMatchObject({ code: 'conflict' });
        expect(await seedDraftPageDescription(tenantId, orgId, x.page, 'run:x', 'Never agreed')).toBe('kept');
      };
      // Building it is free. From being sent until it is live, it is not.
      expect((await owner.put(seoOf(orgId, x.page), { metaTitle: 'Agreed' })).status).toBe(200);
      const at = new Date(Date.now() + 3_600_000).toISOString();
      expect((await owner.post<Rel>(u(orgId, `/releases/${x.releaseId}/submit`), { at })).body.state).toBe('in_review');
      await refused('in review');
      const list = await member.get<{ items: PendingApproval[] }>('/host/openwop-app/approvals?status=pending');
      const review = list.body.items.find((a) => a.releaseId === x.releaseId)!;
      const own = await owner.post<ErrBody>(`/host/openwop-app/approvals/${encodeURIComponent(review.approvalId)}/claim`);
      expect([own.status, own.body.message]).toEqual([403, expect.stringContaining('You submitted this release')]);
      expect((await member.post(`/host/openwop-app/approvals/${encodeURIComponent(review.approvalId)}/claim`)).status).toBe(200);
      expect((await getRelease(tenantId, orgId, x.releaseId))?.state).toBe('scheduled');
      await refused('approved');
      // The draft no longer names the shared section. What was approved still does.
      await updatePage(tenantId, orgId, liveDraftIdFor(x.live), { sections: [{ type: 'hero', data: { heading: 'Later' } }] }, 'user:x');
      await refused('after the draft moved on');
      await processReleases(Date.now() + 2 * 3_600_000);
      for (const slug of ['new', 'live']) expect((await getPublishedBySlug(tenantId, orgId, slug))?.page.sections[0]?.data.heading, slug).toBe('Agreed');
    } finally { await setGate('off'); }
  });

  // Sabotage: drop `assertMayStop` from `reopenRelease` or `deleteRelease`.
  it('with no approval gate, only someone who may launch it changes or stops a timed launch', async () => {
    await setGate('off'); await setReleases();
    const { owner, member, orgId } = await ownerWithMember('editor');
    const x = await sharedSite(owner, orgId);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    expect((await owner.post<Rel>(u(orgId, `/releases/${x.releaseId}/schedule`), { at })).body.state).toBe('scheduled');
    const seo = (c: Client, metaTitle: string): Promise<Res<ErrBody>> => c.put<ErrBody>(seoOf(orgId, x.page), { metaTitle });
    const reopen = (c: Client): Promise<Res<Rel>> => c.post<Rel>(u(orgId, `/releases/${x.releaseId}/reopen`));
    expect([(await changeWords(member, orgId, x.ownWords)).status, (await seo(member, 'Mine')).status, (await reopen(member)).status]).toEqual([403, 403, 403]);
    expect((await seo(owner, 'Fixed')).status).toBe(200);
    expect((await reopen(owner)).body.state).toBe('draft');
    expect((await changeWords(member, orgId, x.ownWords)).status, 'a draft again').toBe(200);
    // What nobody has decided on yet, its author may take back.
    expect((await member.post<Rel>(u(orgId, `/releases/${x.releaseId}/submit`))).body.state).toBe('in_review');
    expect((await reopen(member)).body.state).toBe('draft');
  });

  // Taking a page down moves no version. Sabotage: drop the state check from `lockItem`.
  it('does not put back a page that was taken down while the launch was starting', async () => {
    await setGate('off'); await setReleases();
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const { ids, slugs, rel } = await site(owner, orgId);
    const real = releases.compareAndSwap.bind(releases);
    const swap = vi.spyOn(releases, 'compareAndSwap').mockImplementation(async (cur, next) => {
      if (next.state !== 'switching') return real(cur, next);
      swap.mockRestore(); // every page was checked, and none is locked yet
      await transitionPage(tenantId, orgId, ids[0]!, 'unpublish', 'user:x');
      return real(cur, next);
    });
    await expect(publishRelease(tenantId, orgId, rel.releaseId, 'user:x')).rejects.toMatchObject({ code: 'conflict' });
    expect(await seen(tenantId, orgId, slugs)).toBe('none old old none');
  });

  // Found merging ADR-1317's page comments (2026-12-24): removing the drafts deleted them.
  // Sabotage: `deletePage` in place of `removePublishedDraft` in the release's clean-up.
  it('keeps what reviewers wrote on a draft: it is on the live page after the launch', async () => {
    await setGate('off'); await setReleases();
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const { ids, rel } = await site(owner, orgId);
    const on = { tenantId, orgId, resourceType: 'cms_page' } as const;
    const { comment } = await createComment({ ...on, resourceId: liveDraftIdFor(ids[0]!), body: 'Shorter, please', authorId: 'r', caller: { subject: 'r' } });
    expect((await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/publish`))).body.state).toBe('live');
    expect(await getPage(tenantId, orgId, liveDraftIdFor(ids[0]!))).toBeNull();
    expect((await listWorkspaceComments(tenantId)).filter((c) => c.resourceId === ids[0]).map((c) => c.commentId)).toEqual([comment.commentId]);
  });

  it('launches at its time; when it cannot, the site is unchanged and the release says so', async () => {
    await setGate('off'); await setReleases();
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const a = await site(owner, orgId);
    expect((await owner.post<Rel>(u(orgId, `/releases/${a.rel.releaseId}/schedule`), { at })).body.state).toBe('scheduled');
    await processReleases(Date.now());
    expect(await seen(tenantId, orgId, a.slugs), 'not before its time').toBe(OLD);
    await updatePage(tenantId, orgId, a.ids[1]!, { title: 'Edited live' }, 'user:x');
    await processReleases(Date.now() + 2 * 3_600_000);
    const failed = await owner.get<Rel>(u(orgId, `/releases/${a.rel.releaseId}`));
    expect(failed.body.state).toBe('failed');
    expect(failed.body.note).toContain('Two');
    expect(await seen(tenantId, orgId, a.slugs)).toBe(OLD);

    const two = await ownerWithMember('viewer');
    const b = await site(two.owner, two.orgId);
    await two.owner.post(u(two.orgId, `/releases/${b.rel.releaseId}/schedule`), { at });
    await processReleases(Date.now() + 2 * 3_600_000);
    expect(await seen(two.tenantId, two.orgId, b.slugs)).toBe(NEW);
  });

  // Found in the review of #7597. Sabotage: one claim for the whole life of the timer.
  it('still launches when the server stopped right after it took the timer', async () => {
    await setGate('off'); await setReleases();
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const { rel, slugs } = await site(owner, orgId);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    await owner.post(u(orgId, `/releases/${rel.releaseId}/schedule`), { at });
    const due = Date.parse(at) + 1_000;
    const storage = hostExtStorage();
    const real = storage.claimOnce.bind(storage);
    const claim = vi.spyOn(storage, 'claimOnce').mockImplementation(async (key, value) => {
      const out = await real(key, value);
      if (key.includes(rel.releaseId)) throw new Error('stopped');
      return out;
    });
    await processReleases(due);
    claim.mockRestore();
    await processReleases(due + 60_000);
    expect(await seen(tenantId, orgId, slugs), 'the claim still stands').toBe(OLD);
    await processReleases(due + 10 * 60_000);
    expect(await seen(tenantId, orgId, slugs)).toBe(NEW);
  });

  // Sabotage: drop the hash check from `launchRelease`.
  it('does not launch frozen words that are not the ones prepared for it', async () => {
    await setGate('off'); await setReleases();
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const { rel, slugs } = await site(owner, orgId);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    await owner.post(u(orgId, `/releases/${rel.releaseId}/schedule`), { at });
    const [first] = await frozenOf((await getRelease(tenantId, orgId, rel.releaseId))!);
    await frozenItems.put({ ...first!, content: { ...first!.content, title: 'Never agreed' } });
    await expect(publishRelease(tenantId, orgId, rel.releaseId, 'user:x')).rejects.toMatchObject({ code: 'conflict', details: { reason: 'content_changed' } });
    expect(await seen(tenantId, orgId, slugs)).toBe(OLD);
  });

  it('is undone as one, and asks first about a page that was changed since', async () => {
    await setGate('off'); await setReleases();
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const { ids, slugs, rel } = await site(owner, orgId);
    expect((await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/publish`))).body).toMatchObject({ state: 'live', canUndo: true, editedSince: [] });
    await updatePage(tenantId, orgId, ids[1]!, { title: 'Touched' }, 'user:x');
    const ask = await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/undo`));
    expect([ask.status, ask.body.details?.reason]).toEqual([409, 'edited_since']);
    const undo = await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/undo`), { edited: 'leave' });
    expect(undo.status, JSON.stringify(undo.body)).toBe(200);
    expect(undo.body).toMatchObject({ state: 'live', undoOf: rel.releaseId });
    expect(await seen(tenantId, orgId, slugs)).toBe('old new old none');
    expect((await owner.get<Rel>(u(orgId, `/releases/${rel.releaseId}`))).body.state).toBe('undone');
  });

  it('is seen before launch by anyone with its link: every page with the changes in, and the menu that goes with them (D4)', async () => {
    await setGate('off'); await setReleases();
    const { owner, orgId, tenantId } = await ownerWithMember('viewer');
    const { ids, slugs, rel } = await site(owner, orgId);
    for (const id of ids) expect((await owner.patch(u(orgId, `/pages/${id}`), { siteNav: { group: 'product' } })).status).toBe(200);
    const links = `/host/openwop-app/sharing/orgs/${encodeURIComponent(orgId)}/links`;
    const mint = async (releaseId: string): Promise<{ token: string; tokenHash: string }> => {
      const made = await owner.post<ErrBody & { token: string; tokenHash: string }>(links, { resourceType: 'cms_release', resourceId: releaseId, expiresInDays: 7 });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body;
    };
    interface Seen { pages: Array<{ pageId: string; title: string; path: string; change?: string; comparable?: boolean }>; page: { pageId: string; show: string; html: string | null } | null; state: string }
    // No cookie, no key: the link is all this reader has.
    const open = async (token: string, q = ''): Promise<{ status: number; headers: Headers; body: Seen }> => {
      const res = await fetch(`${BASE}/host/openwop-app/shared/${token}/site${q}`);
      return { status: res.status, headers: res.headers, body: await res.json() as Seen };
    };
    const { token, tokenHash } = await mint(rel.releaseId);
    const one = await open(token, `?page=${encodeURIComponent(ids[0]!)}`);
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect([one.headers.get('cache-control'), one.headers.get('x-robots-tag')]).toEqual(['private, no-store', 'noindex, nofollow']);
    expect(one.body.pages.map((p) => [p.path, p.change, p.comparable])).toEqual([
      ['/p/fresh', 'new-page', false], ['/p/leaving', 'unpublish', false], ['/p/one', 'page', true], ['/p/two', 'page', true],
    ]);
    expect(one.body.page!.html).toContain('New words');
    const menu = (html: string | null): string[] => [...new Set([...(html ?? '').matchAll(/href="(\/p\/[a-z]+)"/g)].map((m) => m[1]!))].sort();
    expect(menu(one.body.page!.html)).toEqual(['/p/fresh', '/p/one', '/p/two']);
    const now = await open(token, `?page=${encodeURIComponent(ids[0]!)}&show=now`);
    expect(now.body.page!.html).not.toContain('New words');
    expect(menu(now.body.page!.html)).toEqual(['/p/leaving', '/p/one', '/p/two']);
    expect((await open(token, `?page=${encodeURIComponent(ids[2]!)}`)).body.page).toMatchObject({ show: 'now', html: expect.stringContaining('Leaving') });
    // A page of the site only: not a stored draft, not another workspace's page.
    const other = await ownerWithMember('viewer');
    const theirs = await draft(other.owner, other.orgId, 'Theirs');
    for (const id of [`${ids[0]}~draft`, theirs, 'nope']) expect((await open(token, `?page=${encodeURIComponent(id)}`)).status, id).toBe(404);
    expect((await other.owner.post(`/host/openwop-app/sharing/orgs/${encodeURIComponent(other.orgId)}/links`, { resourceType: 'cms_release', resourceId: rel.releaseId })).status).toBe(404);
    expect(await seen(tenantId, orgId, slugs), 'looking changes nothing').toBe(OLD);
    // A picture on a page that is not live opens with the link, and closes with it.
    const picture = 'p'.repeat(43);
    await updatePage(tenantId, orgId, ids[3]!, { sections: [{ type: 'hero', data: { heading: 'New words', imageToken: picture } }] }, 'user:x');
    expect(await publicAssetTokensForLink(tenantId, tokenHash)).toEqual([picture]);
    // Nobody has described it yet, so the release does not go live with it (ADR 1377 item 27).
    expect(await owner.post(u(orgId, `/releases/${rel.releaseId}/publish`))).toMatchObject({ status: 409, body: { details: { reason: 'release_blocked', problems: [{ reason: 'publish_blocked' }] } } });
    await updatePage(tenantId, orgId, ids[3]!, { sections: [{ type: 'hero', data: { heading: 'New words', imageToken: picture, alt: 'A red door' } }] }, 'user:x');
    // A link to one page is not a link to the release.
    const page = await owner.post<{ token: string }>(links, { resourceType: 'cms_page', resourceId: ids[0] });
    expect((await open(page.body.token)).status).toBe(404);
    expect((await owner.del(`${links}/${tokenHash}`)).status).toBeLessThan(300);
    expect((await open(token)).status).toBe(404);
    expect(await publicAssetTokensForLink(tenantId, tokenHash)).toEqual([]);
    // Once it is live the site shows it, so the link stops showing pages; deleted, it is gone.
    const second = await mint(rel.releaseId);
    expect((await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/publish`))).body.state).toBe('live');
    expect((await open(second.token)).body).toMatchObject({ state: 'live', pages: [], page: null });
    const empty = await owner.post<Rel>(u(orgId, '/releases'), { name: 'Later' });
    const third = await mint(empty.body.releaseId);
    expect((await owner.del(u(orgId, `/releases/${empty.body.releaseId}`))).status).toBe(204);
    expect((await open(third.token)).status).toBe(404);
    const left = await owner.get<{ links: Array<{ resourceId: string }> }>(links);
    expect(left.body.links.some((l) => l.resourceId === empty.body.releaseId), 'its links leave the list too').toBe(false);
  });

  // P5. Sabotage: serve the look without the switch; settle before it; skip its lock, its hold,
  // its hash, the brand's lock, the draft check; key the look's cache by time alone.
  describe('with the site styles in it', () => {
    const RED = { accentSeed: '#8a1f1f' }; const BLUE = { accentSeed: '#1f3a8a' };
    const PILL = '--site-button-radius';
    /** A site with a brand of its own, a live page with changes, and a restyle that is not live. */
    async function restyled(lock: 'none' | 'full' = 'none'): Promise<{ owner: Client; member: Client; orgId: string; tenantId: string; pageId: string; brandId: string; rel: Rel; css: () => Promise<string> }> {
      const { owner, member, orgId, tenantId } = await ownerWithMember('editor');
      const pageId = await draft(owner, orgId, 'One');
      await owner.post(u(orgId, `/pages/${pageId}/publish`));
      const brand = await createBrand(tenantId, orgId, 'user:x', { name: 'House', identity: { theme: RED }, governance: { lockLevel: lock } });
      await setSiteBrandId(tenantId, orgId, brand.id, 'user:x');
      await openLiveDraft(tenantId, orgId, pageId, 'user:x');
      await updatePage(tenantId, orgId, `${pageId}~draft`, { sections: [{ type: 'hero', data: { heading: 'New words' } }] }, 'user:x');
      await saveSiteLookDraft(tenantId, orgId, { brandId: brand.id, theme: BLUE, style: { button: 'pill' } }, 'user:x');
      const rel = (await owner.post<Rel>(u(orgId, '/releases'), { name: 'Restyle' })).body;
      expect((await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/items`), { pageId })).status).toBe(200);
      return { owner, member, orgId, tenantId, pageId, brandId: brand.id, rel, css: async () => (await siteBrandCssFor(tenantId, orgId)).css };
    }
    const withStyles = (c: Client, orgId: string, rel: Rel): Promise<{ status: number; body: Rel & { siteStyles?: true; canAddStyles?: boolean } }> => c.post(u(orgId, `/releases/${rel.releaseId}/items`), { kind: 'site-style' });

    it('switches the look with the pages: never one without the other, wherever the server stops', async () => {
      await setGate('off'); await setReleases();
      const { orgId, tenantId, pageId, rel, owner, css } = await restyled();
      expect((await withStyles(owner, orgId, rel)).body).toMatchObject({ siteStyles: true, problems: [] });
      const [was, words] = [await css(), async () => (await seen(tenantId, orgId, ['one']))];
      expect([was.includes(PILL), await words()]).toEqual([false, 'old']);
      const storage = hostExtStorage() as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const names = Object.getOwnPropertyNames(Object.getPrototypeOf(storage)).concat(Object.keys(storage)).filter((k) => /^kv(Set|Compare|Delete)/.test(k));
      const outcomes = new Set<string>();
      let [later, current] = [Date.now(), rel.releaseId];
      for (let stopAt = 1; stopAt < 400; stopAt += 1) {
        let writes = 0;
        const spies = names.map((k) => {
          const real = storage[k]!.bind(storage);
          return vi.spyOn(storage, k).mockImplementation(async (...a: unknown[]) => { writes += 1; if (writes >= stopAt) throw new Error('stopped'); return real(...a); });
        });
        await publishRelease(tenantId, orgId, current, 'user:x').catch(() => undefined);
        for (const s of spies) s.mockRestore();
        const during = [await words(), (await css()).includes(PILL)];
        expect([['old', false], ['new', true]], `stopped at write ${stopAt}`).toContainEqual(during);
        await processReleases(later += 10 * 60_000);
        const after = await css();
        expect([await words(), after.includes(PILL)], `write ${stopAt}: the sweep changed what visitors had`).toEqual(during);
        expect((await rowOf(tenantId, orgId))?.release?.going, `write ${stopAt}: a lock was left on the look`).toBeUndefined();
        outcomes.add(String(during));
        if (after.includes(PILL)) {
          expect((await getBrand(tenantId, (await readSiteLook(tenantId, orgId)).live.brandId!))?.identity?.theme).toMatchObject(BLUE);
          if (writes < stopAt) break;
          // Undone as one, prepared again, stopped one write later.
          expect((await undoRelease(tenantId, orgId, current, 'user:x')).state).toBe('live');
          expect([await words(), await css()]).toEqual(['old', was]);
          await openLiveDraft(tenantId, orgId, pageId, 'user:x');
          await updatePage(tenantId, orgId, `${pageId}~draft`, { sections: [{ type: 'hero', data: { heading: 'New words' } }] }, 'user:x');
          await saveSiteLookDraft(tenantId, orgId, { brandId: (await readSiteLook(tenantId, orgId)).live.brandId, theme: BLUE, style: { button: 'pill' } }, 'user:x');
          current = (await createRelease(tenantId, orgId, { name: 'Again' }, 'user:x')).releaseId;
          await addToRelease(tenantId, orgId, current, { pageId }, 'user:x');
          await addLookToRelease(tenantId, orgId, current, 'user:x', async () => undefined);
        }
      }
      expect([...outcomes].sort()).toEqual(['new,true', 'old,false']);
    }, 120_000);

    it('makes one brand for a look that has none, however often it is stopped', async () => {
      await setGate('off'); await setReleases();
      for (let stopAt = 1; stopAt < 200; stopAt += 1) {
        const { owner, orgId, tenantId, rel, css } = await restyled();
        await saveSiteLookDraft(tenantId, orgId, { brandId: null, theme: BLUE, style: { button: 'pill' } }, 'user:x');
        await withStyles(owner, orgId, rel);
        const before = (await listBrands(tenantId, orgId)).length;
        const storage = hostExtStorage() as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
        const names = Object.getOwnPropertyNames(Object.getPrototypeOf(storage)).concat(Object.keys(storage)).filter((k) => /^kv(Set|Compare|Delete)/.test(k));
        let writes = 0;
        const spies = names.map((k) => {
          const real = storage[k]!.bind(storage);
          return vi.spyOn(storage, k).mockImplementation(async (...a: unknown[]) => { writes += 1; if (writes >= stopAt) throw new Error('stopped'); return real(...a); });
        });
        await publishRelease(tenantId, orgId, rel.releaseId, 'user:x').catch(() => undefined);
        for (const spy of spies) spy.mockRestore();
        await processReleases(Date.now() + 10 * 60_000);
        const live = (await css()).includes(PILL);
        expect((await listBrands(tenantId, orgId)).length - before, `stopped at write ${stopAt}`).toBe(live ? 1 : 0);
        if (writes < stopAt) { expect(live).toBe(true); break; }
      }
    }, 240_000);

    it('holds the look: not published alone, in one release, and free again when it is taken out', async () => {
      await setGate('off'); await setReleases();
      const { owner, orgId, tenantId, rel, css } = await restyled();
      const alone = (): Promise<void> => publishSiteLook(tenantId, orgId, { baseVersion: 1, by: 'user:x', siteName: 'S', mayEditBrand: async () => undefined });
      await withStyles(owner, orgId, rel);
      await expect(alone()).rejects.toMatchObject({ details: { reason: 'in_release', releaseName: 'Restyle' } });
      expect(await readSiteLook(tenantId, orgId)).toMatchObject({ release: { releaseId: rel.releaseId } });
      const other = await owner.post<Rel>(u(orgId, '/releases'), { name: 'Other' });
      const twice = await withStyles(owner, orgId, other.body);
      expect([twice.status, twice.body.details?.reason]).toEqual([409, 'other_release']);
      expect((await owner.del(u(orgId, `/releases/${rel.releaseId}/items/site-style`))).status).toBe(200);
      expect((await owner.get<Rel>(u(orgId, `/releases/${rel.releaseId}`))).body).toMatchObject({ canAddStyles: true });
      await alone();
      expect(await css()).toContain(PILL);
      // Another server published: this one's copy goes with the site's number, not after a minute.
      for (const row of await hostExtStorage().kvList('hostext:site:brand:')) if (row.value.includes(orgId)) await hostExtStorage().kvSet(row.key, row.value.replace('"button":"pill"', '"button":"square"'));
      expect(await css()).toContain(`${PILL}:var`);
      await bumpSiteContent(tenantId, orgId, 'elsewhere');
      expect(await css()).toContain(`${PILL}:0`);
      const none = await withStyles(owner, orgId, other.body);
      expect([none.status, none.body.details?.reason]).toEqual([409, 'style_no_changes']);
    });

    it('is approved as it was sent, and stops when the look or its brand changed since', async () => {
      await setGate('off'); await setReleases();
      const { owner, orgId, tenantId, brandId, rel, css } = await restyled();
      const { member: boss } = { member: client() };
      const bossUser = await signup(boss, tenantId);
      await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'B', subject: bossUser.userId, roles: ['admin'] });
      await withStyles(owner, orgId, rel);
      await setGate('on');
      try {
        const send = async (): Promise<string> => {
          expect((await owner.post<Rel>(u(orgId, `/releases/${rel.releaseId}/submit`))).body.state).toBe('in_review');
          return (await boss.get<{ items: PendingApproval[] }>('/host/openwop-app/approvals?status=pending')).body.items.find((a) => a.releaseId === rel.releaseId)!.approvalId;
        };
        const claim = (id: string): Promise<{ status: number; body: ErrBody }> => boss.post(`/host/openwop-app/approvals/${encodeURIComponent(id)}/claim`);
        const first = await send();
        const firstHash = (await getRelease(tenantId, orgId, rel.releaseId))?.contentHash;
        await saveSiteLookDraft(tenantId, orgId, { brandId, theme: BLUE, style: { button: 'square' } }, 'user:x');
        const stale = await claim(first);
        expect([stale.status, stale.body.details?.reason]).toEqual([409, 'stale_review']);
        expect((await owner.post(u(orgId, `/releases/${rel.releaseId}/reopen`))).status).toBe(200);
        const sentFirst = (await getRelease(tenantId, orgId, rel.releaseId))?.contentHash;
        const second = await send();
        expect([sentFirst, (await getRelease(tenantId, orgId, rel.releaseId))?.contentHash === firstHash], 'the approval names the look').toEqual([undefined, false]);
        await updateBrand(tenantId, brandId, { governance: { lockLevel: 'full' } }, 'user:x');
        expect((await owner.get<Rel>(u(orgId, `/releases/${rel.releaseId}`))).body.problems).toEqual([expect.objectContaining({ pageId: 'site-style', reason: 'style_brand_changed' })]);
        expect((await claim(second)).status).toBe(409);
        await updateBrand(tenantId, brandId, { governance: { lockLevel: 'none' } }, 'user:x');
        expect((await claim(second)).status).toBe(200);
        expect(await css()).toContain(`${PILL}:0`);
      } finally { await setGate('off'); }
    });

    it('obeys the lock on the brand it recolours', async () => {
      await setGate('off'); await setReleases();
      const { member, orgId, tenantId, rel } = await restyled('full');
      const no = await withStyles(member, orgId, rel);
      expect([no.status, no.body.details?.reason], JSON.stringify(no.body)).toEqual([409, 'style_brand_locked']);
      // Added by someone who may; a workflow that then sends it may not.
      await addLookToRelease(tenantId, orgId, rel.releaseId, 'user:x', async () => undefined);
      await expect(submitRelease(tenantId, orgId, rel.releaseId, 'run:1', { byRun: {} })).rejects.toMatchObject({ details: { reason: 'release_blocked' } });
    });

    it('shows the new look behind its link, and today\'s look beside it', async () => {
      await setGate('off'); await setReleases();
      const { owner, orgId, tenantId, rel } = await restyled();
      await withStyles(owner, orgId, rel);
      const r = await getRelease(tenantId, orgId, rel.releaseId);
      expect(await lookWithRelease(r!)).toMatchObject({ style: { button: 'pill' }, theme: BLUE });
      const link = await owner.post<{ token: string }>(`/host/openwop-app/sharing/orgs/${encodeURIComponent(orgId)}/links`, { resourceType: 'cms_release', resourceId: rel.releaseId, expiresInDays: 7 });
      const still = await draft(owner, orgId, 'Still');
      await owner.post(u(orgId, `/pages/${still}/publish`));
      const seenAt = async (show: string): Promise<{ siteStyles?: true; pages: Array<{ pageId: string; comparable?: boolean }>; page: { html: string } }> =>
        (await fetch(`${BASE}/host/openwop-app/shared/${link.body.token}/site?page=${encodeURIComponent(still)}${show}`)).json() as never;
      // Only a workspace with designed pages has a look to show.
      const dir = mkdtempSync(join(tmpdir(), 'owp-release-look-'));
      const prevDir = process.env.OPENWOP_SITE_RUNTIME_DIR;
      writeFileSync(join(dir, 'main-a.js'), '');
      writeFileSync(join(dir, 'site-a.css'), 'body{}');
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ entry: 'main-a.js', style: 'site-a.css', files: ['main-a.js', 'site-a.css'] }));
      process.env.OPENWOP_SITE_RUNTIME_DIR = dir;
      __resetSiteRuntimeForTests();
      await saveConfig({ ...getToggleDefault(DESIGNED_PAGES_TOGGLE)!, tenantOverrides: { [tenantId]: { status: 'on' } } }, 'test');
      const [after, now] = await Promise.all([seenAt(''), seenAt('&show=now')]).finally(() => {
        if (prevDir === undefined) delete process.env.OPENWOP_SITE_RUNTIME_DIR; else process.env.OPENWOP_SITE_RUNTIME_DIR = prevDir;
        __resetSiteRuntimeForTests();
        rmSync(dir, { recursive: true, force: true });
      });
      expect([after.siteStyles, after.pages.find((x) => x.pageId === still)?.comparable], 'a page with no change of its own still looks different').toEqual([true, true]);
      expect([after.page.html.includes(PILL), now.page.html.includes(PILL)]).toEqual([true, false]);
      await submitRelease(tenantId, orgId, rel.releaseId, 'user:x', { mayEditBrand: async () => undefined });
      await saveSiteLookDraft(tenantId, orgId, { brandId: null, style: { button: 'square' } }, 'user:x');
      expect((await lookWithRelease((await getRelease(tenantId, orgId, rel.releaseId))!))?.style, 'what was sent').toEqual({ button: 'pill' });
    });
  });
});
