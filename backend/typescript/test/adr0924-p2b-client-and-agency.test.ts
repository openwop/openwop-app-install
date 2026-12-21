/**
 * ADR 0924 P2b — `client_and_agency`, through the real routes (`createApp` +
 * listen + signed cookies), the real portal with verified links (ADR 1141), the
 * real vote entry and the real executor.
 *
 * Pins (architecture review § 8 row 4, "the 0942 required test", plus the P2b
 * items the review and the user's decisions add):
 *  - review opens with the client's policy frozen into the row: one agency and
 *    one client approve, any reject rejects, a 14-day expiry;
 *  - two agency votes stay pending; two client votes stay pending;
 *  - one agency vote plus one client vote approves, in either order, and the
 *    change is written under the AGENCY voter, never the link's sender;
 *  - a client approve alone is recorded for the client party and changes nothing
 *    (moved here from the P2a file, C1);
 *  - a reject from either party rejects; the client's reject is "request changes"
 *    and needs a comment (Q2);
 *  - the link sender cannot complete both parties: the link opens nothing without
 *    the approver's code, and with no code lane there is no copy link at all;
 *  - an API-key vote cannot cast the agency approve (H5);
 *  - a policy change closes open reviews (`policy_changed`) and kills their links;
 *  - an agency voter who loses the right after voting does not count;
 *  - a sole agency approver may approve their own change, but not one that came
 *    from an outside agent (Q4);
 *  - a change to who the client approvers are tells the client org's other
 *    admins (C3.3);
 *  - erasing a client approver erases their comment (M3);
 *  - the vote result names each party's progress (L2).
 *
 * Sabotage, each run and each red: see the ADR 0924 implementation record (P2b).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createCustomRole, createMember, createOrg, createWorkspace, listMembers, updateMember } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createPage, transitionPage } from '../src/features/cms/cmsService.js';
import { createClient, updateClient } from '../src/features/campaign-ops/clientService.js';
import { addAsset } from '../src/features/campaign-ops/assetService.js';
import { createRequest, recordInterpretation } from '../src/features/campaign-ops/requestService.js';
import { proposeChangeSet } from '../src/features/campaign-ops/changeSetService.js';
import { AGENCY_APPROVER_ROLES, CHANGE_SET_REVIEW_EXPIRY_MS } from '../src/features/campaign-ops/approval.js';
import { addApprover as addApproverRow } from '../src/features/campaign-ops/portal.js';
import { ERASED_SUBJECT_SENTINEL, getApproval } from '../src/host/approvalService.js';
import { listGateDecisions } from '../src/host/reviewDecisionLedger.js';
import { listChain } from '../src/host/auditChainService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import type { PendingApproval } from '../src/host/approvalService.js';
import { eraseExternalCollaboratorSubject } from '../src/host/externalCollaborators.js';
import { __hostExtStorage } from '../src/host/hostExtPersistence.js';
import { __setShareCodeMailForTest } from '../src/features/sharing/shareCodeMail.js';
import { __lastShareCodeDeliveryForTest } from '../src/features/sharing/recipientVerification.js';
import { __resetVerificationStoreForTest } from '../src/features/sharing/verificationStore.js';
import { setTransactionalEmailTransport, __resetTransactionalEmail } from '../src/host/transactionalEmail.js';
import type { Job } from '../src/features/campaign-ops/execution.js';
import type { ChangeSet, ClientApprover } from '../src/features/campaign-ops/types.js';
import { getSetCookies } from './headerCookies.js';

let BASE: string;
let server: http.Server;
let TENANT: string;
let orgA: string;
let editorId: string;
let adminId: string;
let admin2Id: string;
let editorCookie: string;
let adminCookie: string;
let admin2Cookie: string;
let n = 0;

const codes: Array<{ tenantId: string; orgId: string; to: string; code: string; from: string; fromName?: string }> = [];
const priorFrom = process.env.OPENWOP_NOTIFY_EMAIL_FROM;
const priorRpm = process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN;

function cookieFor(userId: string, home: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId, personalTenant: home, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
}
interface Res<T> { status: number; body: T; raw: string; cookies: string[] }
async function call<T = Record<string, unknown>>(auth: { cookie?: string; bearer?: string } | null, method: string, path: string, body?: unknown, ip = '10.1.0.1'): Promise<Res<T>> {
  const res = await fetch(`${BASE}/host/openwop-app${path}`, {
    method,
    headers: {
      'x-forwarded-for': ip,
      ...(auth?.cookie ? { cookie: auth.cookie } : {}),
      ...(auth?.bearer ? { authorization: `Bearer ${auth.bearer}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = res.status === 204 ? '' : await res.text();
  let parsed: unknown;
  try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
  return { status: res.status, body: parsed as T, raw, cookies: getSetCookies(res.headers) };
}
const ck = (cookie: string) => ({ cookie });
const ops = (p: string): string => `/campaign-ops/clients/${orgA}${p}`;
const tokenOf = (url: string): string => decodeURIComponent(url.split('/shared/')[1]!);
const toggle = async (id: string, status: 'on' | 'off') => { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status }, 'test'); };
type Decision = { status?: string; policy?: { parties?: Array<{ party: string; min: number; approvals: number }> }; details?: { reason?: string } };
const approve = (auth: { cookie?: string; bearer?: string }, approvalId: string, hash: string) =>
  call<Decision>(auth, 'POST', `/approvals/${approvalId}/claim`, { expectedChangeSetHash: hash });
const reject = (cookie: string, approvalId: string, note: string) =>
  call<Decision>(ck(cookie), 'POST', `/approvals/${approvalId}/reject`, { note });

/** One browser that keeps the `__session` cookie its verification sets. */
function browser(ip: string) {
  let cookie: string | null = null;
  const keep = <T>(r: Res<T>): Res<T> => { for (const c of r.cookies) { const m = /(__session=[^;]+)/.exec(c); if (m?.[1]) cookie = m[1]; } return r; };
  const auth = () => (cookie ? { cookie } : null);
  return {
    open: async (token: string) => keep(await call(auth(), 'GET', `/shared/${encodeURIComponent(token)}`, undefined, ip)),
    requestCode: async (token: string) => { const r = keep(await call(auth(), 'POST', `/shared/${encodeURIComponent(token)}/verification`, undefined, ip)); await __lastShareCodeDeliveryForTest(); return r; },
    verify: async (token: string, code: string) => keep(await call(auth(), 'POST', `/shared/${encodeURIComponent(token)}/verification/verify`, { code }, ip)),
    decide: async (token: string, body: unknown) => keep(await call<Decision>(auth(), 'POST', `/public-campaign-approval/${encodeURIComponent(token)}/decision`, body, ip)),
  };
}

/** The approver's own browser, verified with the code mailed to them. */
let ipN = 0;
async function approverBrowser(token: string, email: string) {
  const b = browser(`10.9.${++ipN}.1`);
  await b.requestCode(token);
  const code = codes.filter((c) => c.to === email).at(-1)?.code;
  if (!code) throw new Error(`no code mailed to ${email}`);
  expect((await b.verify(token, code)).status).toBe(204);
  return b;
}

interface Sent { approverId: string; url: string; email: string; verified: boolean }
async function sendLinks(changeSetId: string, cookie = admin2Cookie): Promise<Sent[]> {
  const r = await call<{ links: Sent[] }>(ck(cookie), 'POST', ops(`/change-sets/${changeSetId}/approval-links`));
  expect(r.status, r.raw).toBe(201);
  return r.body.links;
}
const linkFor = (links: Sent[], a: ClientApprover): string => tokenOf(links.find((l) => l.approverId === a.approverId)!.url);

async function addApprover(email: string, displayName: string, cookie = adminCookie): Promise<ClientApprover> {
  const a = await call<{ approver: ClientApprover }>(ck(cookie), 'POST', ops('/approvers'), { email, displayName });
  expect(a.status, a.raw).toBe(201);
  return a.body.approver;
}

let ann: ClientApprover;
/** A fresh client org: editor, admin and admin2 on it, Ann as the client
 *  approver, switched to `client_and_agency` through the real route. */
async function freshClient(opts: { members?: Array<[string, string]> } = {}): Promise<void> {
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client P2b (synthetic)' })).orgId;
  for (const [subject, role] of opts.members ?? [[editorId, 'editor'], [adminId, 'admin'], [admin2Id, 'admin']]) {
    await createMember({ tenantId: TENANT, orgId: orgA, subject, displayName: subject, roles: [role] });
  }
  await createClient({ tenantId: TENANT, orgId: orgA, name: 'Client P2b (synthetic)', createdBy: 'seed' });
  await updateClient(TENANT, orgA, { mode: 'live' });
  if (opts.members) {
    // No admin on this org to drive the routes: seed through the services.
    ann = await addApproverRow({ tenantId: TENANT, orgId: orgA, email: `ann+${++n}@client.test`, displayName: 'Ann', createdBy: 'seed' });
    await updateClient(TENANT, orgA, { approvalPolicy: 'client_and_agency' });
    return;
  }
  ann = await addApprover(`ann+${++n}@client.test`, 'Ann');
  const p = await call(ck(adminCookie), 'PATCH', ops(''), { approvalPolicy: 'client_and_agency' });
  expect(p.status, p.raw).toBe(200);
}

async function inReview(title: string, opts: { requestBy?: string; via?: { protocol: 'mcp' }; reviewCookie?: string } = {}): Promise<{ cs: ChangeSet; approvalId: string }> {
  const page = await createPage({ tenantId: TENANT, orgId: orgA, title, createdBy: 'seed', sections: [{ type: 'hero', data: { heading: `${title} — Tuesday, Nov 3` } }] });
  await transitionPage(TENANT, orgA, page.pageId, 'publish', 'seed');
  const field = `sections[${page.sections[0].sectionId}].data.heading`;
  const asset = await addAsset({ tenantId: TENANT, orgId: orgA, destination: 'openwop.cms.page', locator: { pageId: page.pageId }, label: title, editableFields: [field], createdBy: 'seed' });
  const req = await createRequest({ tenantId: TENANT, orgId: orgA, text: `Change ${++n}: move the webinar`, assetIds: [asset.assetId], createdBy: opts.requestBy ?? editorId, ...(opts.via ? { via: opts.via } : {}) });
  await recordInterpretation(TENANT, orgA, req.requestId, 1, { intents: [{ kind: 'replace_text', find: 'Tuesday, Nov 3', replace: 'Thursday, Nov 5', evidence: 'move the webinar' }], questions: [] });
  const out = await proposeChangeSet({
    tenantId: TENANT, orgId: orgA, requestId: req.requestId, version: 1, idempotencyKey: `p2b:${req.requestId}`, createdBy: opts.requestBy ?? editorId,
    proposal: { assets: [{ assetId: asset.assetId, edits: [{ field, find: 'Tuesday, Nov 3', replace: 'Thursday, Nov 5' }] }] },
  });
  if (out.kind !== 'created') throw new Error(`proposal not created: ${JSON.stringify(out)}`);
  const r = await call<{ approvalId: string }>(ck(opts.reviewCookie ?? editorCookie), 'POST', ops(`/change-sets/${out.changeSet.changeSetId}/request-approval`));
  expect(r.status, r.raw).toBe(201);
  return { cs: out.changeSet, approvalId: r.body.approvalId };
}

/** ADR 1258 D5 — the host approval rows, to build a row from before the author was recorded. */
const legacyApprovals = new DurableCollection<PendingApproval>('approval', (a) => a.approvalId);

async function changeSet(changeSetId: string): Promise<ChangeSet | undefined> {
  return (await call<{ changeSet: ChangeSet }>(ck(adminCookie), 'GET', ops(`/change-sets/${changeSetId}`))).body.changeSet;
}
async function settledJob(approvalId: string): Promise<Job> {
  return vi.waitFor(async () => {
    const r = await call<{ job: Job | null }>(ck(adminCookie), 'GET', ops(`/approvals/${approvalId}/job`));
    if (!r.body.job?.finishedAt) throw new Error(`job not settled: ${r.raw}`);
    return r.body.job;
  }, { timeout: 10_000, interval: 25 });
}
const parties = (d: Decision) => Object.fromEntries((d.policy?.parties ?? []).map((p) => [p.party, p.approvals]));

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  // This file makes well over 60 writes a minute from one IP; the write budget
  // is not what it tests (the adr1043 precedent).
  process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = '10000';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['cms', 'campaign-ops', 'campaign-ops-client-portal']) await toggle(id, 'on');
  TENANT = (await createWorkspace({ name: 'Northwind Agency', ownerSubject: 'oidc:p2b-owner' })).tenantId;
  editorId = (await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:p2b-editor', source: 'oidc' })).userId;
  adminId = (await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:p2b-admin', source: 'oidc' })).userId;
  admin2Id = (await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:p2b-admin2', source: 'oidc' })).userId;
  for (const subject of [editorId, adminId, admin2Id]) await createMember({ tenantId: TENANT, orgId: TENANT, subject, displayName: subject, roles: ['viewer'] });
  editorCookie = cookieFor(editorId, 'ws:home-p2b-ed');
  adminCookie = cookieFor(adminId, 'ws:home-p2b-ad');
  admin2Cookie = cookieFor(admin2Id, 'ws:home-p2b-ad2');
}, 120_000);
afterAll(async () => {
  if (priorRpm === undefined) delete process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN; else process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = priorRpm;
  await new Promise<void>((res) => server.close(() => res()));
});
afterAll(() => { if (priorFrom === undefined) delete process.env.OPENWOP_NOTIFY_EMAIL_FROM; else process.env.OPENWOP_NOTIFY_EMAIL_FROM = priorFrom; });
beforeEach(async () => {
  codes.length = 0;
  process.env.OPENWOP_NOTIFY_EMAIL_FROM = 'notify@agency-host.test';
  __setShareCodeMailForTest({ ready: true, sent: codes });
  setTransactionalEmailTransport(async () => true);
  await __resetVerificationStoreForTest();
});
afterEach(() => { __setShareCodeMailForTest(undefined); __resetTransactionalEmail(); });

describe('ADR 0924 P2b — the review row', () => {
  it('opens with the client policy frozen in: one approve from each party, any reject, 14 days', async () => {
    await freshClient();
    const { approvalId } = await inReview('Frozen');
    const row = await getApproval(approvalId);
    expect(row?.policy).toMatchObject({
      requiredApprovals: 2, rejectionPolicy: 'any', clientApprover: true, allowDelegation: false,
      perParty: [{ party: 'agency', min: 1 }, { party: 'client', min: 1 }],
      approverRoleRefs: [...AGENCY_APPROVER_ROLES],
      sla: { expireAfterMs: CHANGE_SET_REVIEW_EXPIRY_MS },
    });
  });
});

describe('ADR 0924 P2b — the 0942 required test (two parties)', () => {
  it('two agency votes stay pending', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Two agency');
    const first = await approve(ck(adminCookie), approvalId, cs.hash);
    expect(first.status, first.raw).toBe(200);
    expect(first.body.status).toBe('pending');
    expect(parties(first.body)).toEqual({ agency: 1, client: 0 });
    const second = await approve(ck(admin2Cookie), approvalId, cs.hash);
    expect(second.status, second.raw).toBe(200);
    expect(second.body.status).toBe('pending');
    expect((await getApproval(approvalId))?.status).toBe('pending');
    expect((await changeSet(cs.changeSetId))?.status).toBe('in_review');
  });

  it('two client votes stay pending', async () => {
    await freshClient();
    const bea = await addApprover(`bea+${n}@client.test`, 'Bea');
    const { cs, approvalId } = await inReview('Two client');
    const links = await sendLinks(cs.changeSetId);
    for (const a of [ann, bea]) {
      const b = await approverBrowser(linkFor(links, a), a.email);
      const d = await b.decide(linkFor(links, a), { action: 'approve', expectedChangeSetHash: cs.hash });
      expect(d.status, d.raw).toBe(200);
      expect(d.body.status).toBe('pending');
    }
    expect((await getApproval(approvalId))?.status).toBe('pending');
    expect((await changeSet(cs.changeSetId))?.status).toBe('in_review');
  });

  it('agency first, then the client: approved, and written under the agency voter', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Agency first');
    const links = await sendLinks(cs.changeSetId); // sent by admin2
    expect((await approve(ck(adminCookie), approvalId, cs.hash)).body.status).toBe('pending');
    const b = await approverBrowser(linkFor(links, ann), ann.email);
    const d = await b.decide(linkFor(links, ann), { action: 'approve', expectedChangeSetHash: cs.hash });
    expect(d.status, d.raw).toBe(200);
    expect(d.body.status).toBe('approved');
    const job = await settledJob(approvalId);
    expect(job.actingUserId, 'the agency voter, not the link sender').toBe(adminId);
    expect(job.status).toBe('finished');
  });

  it('the client first (recorded for the client party, nothing changes), then the agency: approved', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Client first');
    const links = await sendLinks(cs.changeSetId); // sent by admin2
    const b = await approverBrowser(linkFor(links, ann), ann.email);
    const d = await b.decide(linkFor(links, ann), { action: 'approve', expectedChangeSetHash: cs.hash });
    expect(d.body.status).toBe('pending');
    expect((await changeSet(cs.changeSetId))?.status).toBe('in_review');
    expect((await listGateDecisions(approvalId)).map((v) => ({ reviewerRef: v.reviewerRef, party: v.party, outcome: v.outcome })))
      .toEqual([{ reviewerRef: `client-approver:${ann.approverId}`, party: 'client', outcome: 'approved' }]);
    const a = await approve(ck(adminCookie), approvalId, cs.hash);
    expect(a.status, a.raw).toBe(200);
    expect(a.body.status).toBe('approved');
    expect((await settledJob(approvalId)).actingUserId).toBe(adminId);
  });

  it('an agency reject rejects', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Agency reject');
    const r = await reject(adminCookie, approvalId, 'Not this week.');
    expect(r.status, r.raw).toBe(200);
    expect((await getApproval(approvalId))?.status).toBe('rejected');
    expect((await changeSet(cs.changeSetId))?.status).toBe('rejected');
  });

  it('the client asks for changes, with a comment, and that rejects', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Client reject');
    expect((await approve(ck(adminCookie), approvalId, cs.hash)).body.status).toBe('pending');
    const links = await sendLinks(cs.changeSetId);
    const b = await approverBrowser(linkFor(links, ann), ann.email);
    const bare = await b.decide(linkFor(links, ann), { action: 'reject', expectedChangeSetHash: cs.hash });
    expect(bare.status, bare.raw).toBe(400);
    expect(bare.body.details?.reason).toBe('comment_required');
    const d = await b.decide(linkFor(links, ann), { action: 'reject', expectedChangeSetHash: cs.hash, comment: 'Use Friday instead' });
    expect(d.status, d.raw).toBe(200);
    expect(d.body.status).toBe('rejected');
    expect(await changeSet(cs.changeSetId)).toMatchObject({ status: 'rejected', rejectedAs: 'changes_requested' });
  });

  it('the link sender cannot cast the client vote, and there is never an unbound link', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Sender both');
    const links = await sendLinks(cs.changeSetId, adminCookie); // admin sends …
    expect((await approve(ck(adminCookie), approvalId, cs.hash)).body.status).toBe('pending'); // … and votes for the agency
    const token = linkFor(links, ann);
    const sender = browser('10.8.0.1');
    expect((await sender.open(token)).status).toBe(401);
    await sender.requestCode(token);
    expect(codes.map((c) => c.to)).toEqual([ann.email]);
    expect((await sender.decide(token, { action: 'approve', expectedChangeSetHash: cs.hash })).status).toBe(401);
    expect((await getApproval(approvalId))?.status).toBe('pending');
    // No code lane: no copy link to send, and no switching a client into this mode.
    __setShareCodeMailForTest({ ready: false, sent: codes });
    const resend = await call<Decision>(ck(adminCookie), 'POST', ops(`/change-sets/${cs.changeSetId}/approval-links`));
    expect(resend.status, resend.raw).toBe(409);
    expect(resend.body.details?.reason).toBe('verification_unavailable');
    await updateClient(TENANT, orgA, { approvalPolicy: 'agency' });
    const sw = await call<Decision>(ck(adminCookie), 'PATCH', ops(''), { approvalPolicy: 'client_and_agency' });
    expect(sw.status, sw.raw).toBe(409);
    expect(sw.body.details?.reason).toBe('verification_unavailable');
  });

  it('an API key cannot cast the agency approve', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Via key');
    const key = await call<{ token: string }>(ck(adminCookie), 'POST', '/developer-keys', { name: 'p2b', scopes: ['*'] });
    expect(key.status, key.raw).toBe(201);
    const r = await approve({ bearer: key.body.token }, approvalId, cs.hash);
    expect(r.status, r.raw).toBe(403);
    expect(r.body.details?.reason).toBe('not_a_person');
    expect(await listGateDecisions(approvalId)).toEqual([]);
  });

  it('a policy change closes the open review and its links', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Policy switch');
    const links = await sendLinks(cs.changeSetId);
    const b = await approverBrowser(linkFor(links, ann), ann.email);
    expect((await b.open(linkFor(links, ann))).status, 'positive control: the link serves the package').toBe(200);
    expect((await approve(ck(adminCookie), approvalId, cs.hash)).body.status).toBe('pending');
    const sw = await call(ck(adminCookie), 'PATCH', ops(''), { approvalPolicy: 'client' });
    expect(sw.status, sw.raw).toBe(200);
    expect(await getApproval(approvalId)).toMatchObject({ status: 'rejected', note: 'policy_changed' });
    expect(await changeSet(cs.changeSetId)).toMatchObject({ status: 'stale', staleReason: 'policy_changed' });
    expect(await listGateDecisions(approvalId)).toEqual([]);
    expect((await b.open(linkFor(links, ann))).status).toBe(404);
  });

  it('a review whose row no longer matches the client is closed at the next vote', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Drift');
    await updateClient(TENANT, orgA, { approvalPolicy: 'agency' }); // a path that does not close reviews
    const r = await approve(ck(adminCookie), approvalId, cs.hash);
    expect(r.status, r.raw).toBe(409);
    expect(r.body.details?.reason).toBe('policy_changed');
    expect(await getApproval(approvalId)).toMatchObject({ status: 'rejected', note: 'policy_changed' });
  });

  it('an agency voter who loses the right after voting does not count', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Demoted');
    const links = await sendLinks(cs.changeSetId);
    expect((await approve(ck(adminCookie), approvalId, cs.hash)).body.status).toBe('pending');
    const m = (await listMembers(TENANT, orgA)).find((x) => x.subject === adminId)!;
    await updateMember(m.memberId, { roles: ['viewer'] });
    const b = await approverBrowser(linkFor(links, ann), ann.email);
    const d = await b.decide(linkFor(links, ann), { action: 'approve', expectedChangeSetHash: cs.hash });
    expect(d.status, d.raw).toBe(200);
    expect(d.body.status).toBe('pending');
    expect((await listGateDecisions(approvalId)).map((v) => v.party)).toEqual(['client']);
    // Positive control: a current agency approver completes it.
    await updateMember(m.memberId, { roles: ['admin'] });
    expect((await approve(ck(admin2Cookie), approvalId, cs.hash)).body.status).toBe('approved');
    expect((await settledJob(approvalId)).actingUserId).toBe(admin2Id);
  });

  it('ADR 1258: an approver who cannot edit counts, and the change is then written as its author', async () => {
    await freshClient();
    // Can answer approvals on this client org, cannot edit its work.
    const reviewer = await createCustomRole({ tenantId: TENANT, orgId: orgA, name: 'Approver only', scopes: ['workspace:read', 'approvals:respond'] });
    // GOV-01 (#6972) — a custom role votes for the agency only when named on the client.
    await updateClient(TENANT, orgA, { agencyApproverRoles: [reviewer.roleId] });
    const members = await listMembers(TENANT, orgA);
    const a2 = members.find((x) => x.subject === admin2Id)!;
    await updateMember(a2.memberId, { roles: [reviewer.roleId] });
    // Sent for review by an admin: a live page needs admin-level rights to change
    // (`cmsPage.ts`), so an Editor author's change would fail at the write instead.
    const { cs, approvalId } = await inReview('Approve only', { reviewCookie: adminCookie });
    const r = await approve(ck(admin2Cookie), approvalId, cs.hash);
    expect(r.status, r.raw).toBe(200);
    expect(r.body.status).toBe('pending');
    expect((await listGateDecisions(approvalId)).map((v) => v.party)).toEqual(['agency']);
    // Sending a link still needs edit rights (the route's own floor, unchanged by ADR 1258).
    const links = await sendLinks(cs.changeSetId, editorCookie);
    const b = await approverBrowser(linkFor(links, ann), ann.email);
    const d = await b.decide(linkFor(links, ann), { action: 'approve', expectedChangeSetHash: cs.hash });
    expect(d.status, d.raw).toBe(200);
    expect(d.body.status).toBe('approved');
    const job = await settledJob(approvalId);
    expect(job.actingUserId, 'written as the author, not the approver').toBe(adminId);
    expect(job.status).toBe('finished');
    expect((await changeSet(cs.changeSetId))?.writtenAs).toBe('author');
    // The audit write is fire-and-forget (`auditOps`), so wait for it.
    const entry = await vi.waitFor(async () => {
      const e = (await listChain(TENANT)).reverse().find((x) => x.kind === 'campaign-ops.approval.approved' && (x.payload as { approvalId?: string }).approvalId === approvalId);
      if (!e) throw new Error('no approval.approved entry yet');
      return e;
    }, { timeout: 5_000, interval: 25 });
    expect(entry.payload).toMatchObject({ by: `client-approver:${ann.approverId}`, writesAs: adminId, writtenAs: 'author' });

    // The other order: the client first, the approve-only member last. The writer
    // then comes from the change set's `writtenAs`, not from a client decision row.
    const second = await inReview('Approve only, agency last', { reviewCookie: adminCookie });
    const links2 = await sendLinks(second.cs.changeSetId, editorCookie);
    const b2 = await approverBrowser(linkFor(links2, ann), ann.email);
    expect((await b2.decide(linkFor(links2, ann), { action: 'approve', expectedChangeSetHash: second.cs.hash })).body.status).toBe('pending');
    const last = await approve(ck(admin2Cookie), second.approvalId, second.cs.hash);
    expect(last.status, last.raw).toBe(200);
    expect(last.body.status).toBe('approved');
    const job2 = await settledJob(second.approvalId);
    expect([job2.actingUserId, job2.status]).toEqual([adminId, 'finished']);
    expect((await changeSet(second.cs.changeSetId))?.writtenAs).toBe('author');
    await updateMember(a2.memberId, { roles: ['admin'] });
  });

  it('ADR 1258: an approver who can edit still writes it; if neither can edit, nothing is written', async () => {
    await freshClient();
    const own = await inReview('Voter writes');
    expect((await approve(ck(adminCookie), own.approvalId, own.cs.hash)).body.status).toBe('pending');
    const l1 = await sendLinks(own.cs.changeSetId);
    const b1 = await approverBrowser(linkFor(l1, ann), ann.email);
    expect((await b1.decide(linkFor(l1, ann), { action: 'approve', expectedChangeSetHash: own.cs.hash })).body.status).toBe('approved');
    expect((await settledJob(own.approvalId)).actingUserId).toBe(adminId);
    expect((await changeSet(own.cs.changeSetId))?.writtenAs).toBe('voter');

    // Neither: an approve-only voter, and an author who has since lost edit rights.
    const reviewer = await createCustomRole({ tenantId: TENANT, orgId: orgA, name: 'Approver only 2', scopes: ['workspace:read', 'approvals:respond'] });
    // GOV-01 (#6972) — a custom role votes for the agency only when named on the client.
    await updateClient(TENANT, orgA, { agencyApproverRoles: [reviewer.roleId] });
    const members = await listMembers(TENANT, orgA);
    const a2 = members.find((x) => x.subject === admin2Id)!;
    const ed = members.find((x) => x.subject === editorId)!;
    await updateMember(a2.memberId, { roles: [reviewer.roleId] });
    const { cs, approvalId } = await inReview('Neither writes');
    expect((await approve(ck(admin2Cookie), approvalId, cs.hash)).body.status).toBe('pending');
    const links = await sendLinks(cs.changeSetId, adminCookie);
    await updateMember(ed.memberId, { roles: ['viewer'] });
    const b = await approverBrowser(linkFor(links, ann), ann.email);
    const d = await b.decide(linkFor(links, ann), { action: 'approve', expectedChangeSetHash: cs.hash });
    // The portal shows the client the same "changed, a new link is coming" as any
    // other agency-side refusal (`portal.ts`), never the internal reason.
    expect(d.status, d.raw).toBe(409);
    expect(d.body.details?.reason).toBe('package_stale');
    expect((await getApproval(approvalId))?.status).toBe('pending');
    expect((await changeSet(cs.changeSetId))?.status).toBe('in_review');
    await updateMember(ed.memberId, { roles: ['editor'] });
    await updateMember(a2.memberId, { roles: ['admin'] });
  });

  it('ADR 1258 D5: a row with no recorded author keeps the old rule, so an approver who cannot edit does not count', async () => {
    await freshClient();
    const reviewer = await createCustomRole({ tenantId: TENANT, orgId: orgA, name: 'Approver only 3', scopes: ['workspace:read', 'approvals:respond'] });
    const members = await listMembers(TENANT, orgA);
    const a2 = members.find((x) => x.subject === admin2Id)!;
    await updateMember(a2.memberId, { roles: [reviewer.roleId] });
    const { cs, approvalId } = await inReview('Legacy row');
    const row = (await legacyApprovals.get(approvalId))!;
    const { changeSetProposedBy: _dropped, ...legacy } = row;
    await legacyApprovals.put(legacy as typeof row);
    const r = await approve(ck(admin2Cookie), approvalId, cs.hash);
    expect(r.status, r.raw).toBe(403);
    expect(r.body.details?.reason).toBe('cannot_write');
    expect(await listGateDecisions(approvalId)).toEqual([]);
    await updateMember(a2.memberId, { roles: ['admin'] });
  });
});

describe('ADR 1258 — post-merge review of #7098', () => {
  it('an erased author is no author: an approver who cannot edit gets the up-front refusal, as on a row with no author', async () => {
    await freshClient();
    const reviewer = await createCustomRole({ tenantId: TENANT, orgId: orgA, name: 'Approver only (erased author)', scopes: ['workspace:read', 'approvals:respond'] });
    await updateClient(TENANT, orgA, { agencyApproverRoles: [reviewer.roleId] });
    const members = await listMembers(TENANT, orgA);
    const a2 = members.find((x) => x.subject === admin2Id)!;
    await updateMember(a2.memberId, { roles: [reviewer.roleId] });
    try {
      const { cs, approvalId } = await inReview('Erased author', { reviewCookie: adminCookie });
      // The author's erasure redacts the row's `changeSetProposedBy` to the sentinel.
      const row = (await legacyApprovals.get(approvalId))!;
      await legacyApprovals.put({ ...row, changeSetProposedBy: ERASED_SUBJECT_SENTINEL });
      const r = await approve(ck(admin2Cookie), approvalId, cs.hash);
      expect(r.status, r.raw).toBe(403);
      expect(r.body.details?.reason).toBe('cannot_write');
      expect(await listGateDecisions(approvalId)).toEqual([]);
    } finally { await updateMember(a2.memberId, { roles: ['admin'] }); }
  });

  it('agency-only policy: an approve-only voter\'s approval is written as the author, and refused when the author can no longer edit', async () => {
    await freshClient();
    expect((await call(ck(adminCookie), 'PATCH', ops(''), { approvalPolicy: 'agency' })).status).toBe(200);
    const reviewer = await createCustomRole({ tenantId: TENANT, orgId: orgA, name: 'Approver only (agency)', scopes: ['workspace:read', 'approvals:respond'] });
    await updateClient(TENANT, orgA, { agencyApproverRoles: [reviewer.roleId] });
    const members = await listMembers(TENANT, orgA);
    const a2 = members.find((x) => x.subject === admin2Id)!;
    const ad = members.find((x) => x.subject === adminId)!;
    await updateMember(a2.memberId, { roles: [reviewer.roleId] });
    try {
      // Sent for review by an admin (a live page needs admin-level rights to change).
      const { cs, approvalId } = await inReview('Agency only, approve only', { reviewCookie: adminCookie });
      const r = await approve(ck(admin2Cookie), approvalId, cs.hash);
      expect(r.status, r.raw).toBe(200);
      expect(r.body.status).toBe('approved');
      const job = await settledJob(approvalId);
      expect([job.actingUserId, job.status], 'written as the author, not the approver').toEqual([adminId, 'finished']);
      expect((await changeSet(cs.changeSetId))?.writtenAs).toBe('author');

      // The author loses edit rights before the vote: nothing is written, the row stays open.
      const second = await inReview('Agency only, author lost rights', { reviewCookie: adminCookie });
      await updateMember(ad.memberId, { roles: ['viewer'] });
      const refused = await approve(ck(admin2Cookie), second.approvalId, second.cs.hash);
      expect(refused.status, refused.raw).toBe(409);
      expect(refused.body.details?.reason).toBe('writer_unavailable');
      expect((await getApproval(second.approvalId))?.status).toBe('pending');
      expect((await changeSet(second.cs.changeSetId))?.status).toBe('in_review');
    } finally {
      await updateMember(ad.memberId, { roles: ['admin'] });
      await updateMember(a2.memberId, { roles: ['admin'] });
    }
  });
});

describe('ADR 1258 — an erased author on the agency-only policy (#7179 review)', () => {
  it('an approve-only voter is refused writer_unavailable and nothing is recorded: the row stays pending', async () => {
    await freshClient();
    expect((await call(ck(adminCookie), 'PATCH', ops(''), { approvalPolicy: 'agency' })).status).toBe(200);
    const reviewer = await createCustomRole({ tenantId: TENANT, orgId: orgA, name: 'Approver only (agency, erased author)', scopes: ['workspace:read', 'approvals:respond'] });
    await updateClient(TENANT, orgA, { agencyApproverRoles: [reviewer.roleId] });
    const a2 = (await listMembers(TENANT, orgA)).find((x) => x.subject === admin2Id)!;
    await updateMember(a2.memberId, { roles: [reviewer.roleId] });
    try {
      const { cs, approvalId } = await inReview('Agency only, erased author', { reviewCookie: adminCookie });
      const row = (await legacyApprovals.get(approvalId))!;
      await legacyApprovals.put({ ...row, changeSetProposedBy: ERASED_SUBJECT_SENTINEL });
      const r = await approve(ck(admin2Cookie), approvalId, cs.hash);
      expect(r.status, r.raw).toBe(409);
      expect(r.body.details?.reason).toBe('writer_unavailable');
      expect((await getApproval(approvalId))?.status).toBe('pending');
      expect((await changeSet(cs.changeSetId))?.status).toBe('in_review');
    } finally { await updateMember(a2.memberId, { roles: ['admin'] }); }
  });
});

// ADR 1258 decision (user, 2026-12-20): an agency-only review takes votes only
// from the roles the client names (the GOV-01 rule of two-party rows); with no
// names, from the built-in owner/admin/editor voters.
// Sabotage: drop the named-role check in `checkChangeSetVote` and the unnamed
// role's approve is 200 (the first case reds).
describe('ADR 1258 — agency-only reviews take votes from named roles only', () => {
  const approveOnlyMember = async (name: string): Promise<{ roleId: string; restore: () => Promise<void> }> => {
    const role = await createCustomRole({ tenantId: TENANT, orgId: orgA, name, scopes: ['workspace:read', 'approvals:respond'] });
    const a2 = (await listMembers(TENANT, orgA)).find((x) => x.subject === admin2Id)!;
    await updateMember(a2.memberId, { roles: [role.roleId] });
    return { roleId: role.roleId, restore: async () => { await updateMember(a2.memberId, { roles: ['admin'] }); } };
  };
  const agencyClient = async (): Promise<void> => {
    await freshClient();
    expect((await call(ck(adminCookie), 'PATCH', ops(''), { approvalPolicy: 'agency' })).status).toBe(200);
  };

  it('an unnamed custom approve-only role is refused, and nothing is recorded', async () => {
    await agencyClient();
    const m = await approveOnlyMember('Approver only (unnamed)');
    try {
      const { cs, approvalId } = await inReview('Agency, unnamed role', { reviewCookie: adminCookie });
      const r = await approve(ck(admin2Cookie), approvalId, cs.hash);
      expect(r.status, r.raw).toBe(403);
      expect(r.body.details?.reason).toBe('not_a_named_approver');
      expect((await getApproval(approvalId))?.status).toBe('pending');
      expect((await changeSet(cs.changeSetId))?.status).toBe('in_review');
    } finally { await m.restore(); }
  });

  it('the same role, once the client names it, may vote', async () => {
    await agencyClient();
    const m = await approveOnlyMember('Approver only (named)');
    try {
      await updateClient(TENANT, orgA, { agencyApproverRoles: [m.roleId] });
      const { cs, approvalId } = await inReview('Agency, named role', { reviewCookie: adminCookie });
      const r = await approve(ck(admin2Cookie), approvalId, cs.hash);
      expect(r.status, r.raw).toBe(200);
      expect(r.body.status).toBe('approved');
    } finally { await m.restore(); }
  });

  it('a client with no named roles falls back to the built-in voters', async () => {
    await agencyClient();
    // admin2 keeps the built-in `admin` role; the client names nothing.
    const { cs, approvalId } = await inReview('Agency, built-in voter', { reviewCookie: adminCookie });
    const r = await approve(ck(admin2Cookie), approvalId, cs.hash);
    expect(r.status, r.raw).toBe(200);
    expect(r.body.status).toBe('approved');
  });
});

describe('ADR 0924 P2b — a sole agency approver (Q4)', () => {
  it('may approve their own change for the agency, but not one an outside agent asked for', async () => {
    await freshClient({ members: [[editorId, 'editor']] });
    const own = await inReview('Sole own', { requestBy: editorId });
    const r = await approve(ck(editorCookie), own.approvalId, own.cs.hash);
    expect(r.status, r.raw).toBe(200);
    expect(r.body.status).toBe('pending');
    const viaMcp = await inReview('Sole mcp', { requestBy: editorId, via: { protocol: 'mcp' } });
    const m = await approve(ck(editorCookie), viaMcp.approvalId, viaMcp.cs.hash);
    expect(m.status, m.raw).toBe(403);
    expect(m.body.details?.reason).toBe('separation-of-duties');
  });
});

describe('ADR 0924 P2b — who approves is watched (C3.3) and erased (M3)', () => {
  const notices = async (to: string) => (await __hostExtStorage()!.listNotifications({ tenantId: TENANT, limit: 500 }))
    .filter((x) => x.recipientUserId === to && x.type === 'campaign-ops.approvers-changed' && (x.metadata as { orgId?: string } | undefined)?.orgId === orgA);

  it('adding or removing a client approver tells the other admins, not the one who did it', async () => {
    await freshClient();
    const before = (await notices(admin2Id)).length;
    const bea = await addApprover(`bea+${n}@client.test`, 'Bea', adminCookie);
    expect((await notices(admin2Id)).length).toBe(before + 1);
    expect(await notices(adminId)).toEqual([]);
    const del = await call(ck(adminCookie), 'DELETE', ops(`/approvers/${bea.approverId}`));
    expect(del.status, del.raw).toBeLessThan(300);
    expect((await notices(admin2Id)).length).toBe(before + 2);
    // Under the single-party `client` policy, no notice (P2b protects its own mode).
    await updateClient(TENANT, orgA, { approvalPolicy: 'client' });
    await addApprover(`cy+${n}@client.test`, 'Cy', adminCookie);
    expect((await notices(admin2Id)).length).toBe(before + 2);
  });

  it('erasing a client approver erases their comment on the decision and in the ledger', async () => {
    await freshClient();
    const { cs, approvalId } = await inReview('Erase comment');
    const links = await sendLinks(cs.changeSetId);
    const b = await approverBrowser(linkFor(links, ann), ann.email);
    expect((await b.decide(linkFor(links, ann), { action: 'reject', expectedChangeSetHash: cs.hash, comment: 'Use Friday instead' })).status).toBe(200);
    expect(await getApproval(approvalId)).toMatchObject({ note: 'Use Friday instead', decidedBy: `client-approver:${ann.approverId}` });
    await eraseExternalCollaboratorSubject(TENANT, ann.email);
    const row = await getApproval(approvalId);
    expect(row?.note).toBe(ERASED_SUBJECT_SENTINEL);
    expect(row?.decidedBy).toBe(ERASED_SUBJECT_SENTINEL);
    expect(row?.status, 'the decision itself stays').toBe('rejected');
    const votes = await listGateDecisions(approvalId);
    expect(JSON.stringify(votes)).not.toContain('Use Friday instead');
    expect(votes).toHaveLength(1);
    expect(votes[0]).toMatchObject({ reviewerRef: ERASED_SUBJECT_SENTINEL, reason: ERASED_SUBJECT_SENTINEL, outcome: 'rejected', party: 'client' });
    // ADR 0464: the ledger KEY stays distinct per voter so the tally never changes
    // (two erased voters must not collapse into one). Since the CAT-9/CAT-10 fix on
    // main the frozen `keyRef` is a per-gate digest, not the raw ref, so no field
    // keeps the approver's id.
    expect(votes[0].keyRef).toMatch(/^erased:/);
    expect(JSON.stringify(votes[0])).not.toContain(ann.approverId);
  });
});
