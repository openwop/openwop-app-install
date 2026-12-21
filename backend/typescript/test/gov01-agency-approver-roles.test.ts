/**
 * unique-kill: backend/typescript/src/features/campaign-ops/approval.ts — a custom role casting the agency vote without being named on that client, or named without the write permission
 *
 * Campaign Studio GOV-01 (user decision 2026-12-18) — a custom role may cast the
 * agency's vote on a two-party client change ONLY when an admin has named it on
 * that client, and only if it can answer approvals and edit the client's work.
 *
 * Through the real routes (`createApp` + listen + signed cookies), the real vote
 * entry and the real approver resolution. Email is stubbed at the transport.
 *
 * Pins:
 *  1. without a named role, a member holding only a custom approver role cannot
 *     cast the agency vote (the rule before this change, still the default);
 *  2. once the role is named on the client, that member's vote counts for the
 *     agency, and the row names the built-in roles plus the named one;
 *  3. the name is per client: the same kind of role on another client is not
 *     named there and does not vote;
 *  4. naming refuses a built-in role, a role of another client org, an unknown
 *     id, a role that cannot edit, a role that cannot answer approvals, a
 *     non-list, and more than the limit; a refused list changes nothing;
 *  5. changing the named roles closes an open review (`policy_changed`);
 *  6. a role narrowed after it was named is left out of the next review;
 *  7. only a member who may manage members can name roles.
 *
 * Sabotage, each run and each red: named roles ignored when a review opens (2);
 * every custom role of the org voting without being named (1, 3, 6); the org not
 * checked on a named role (3); scopes not checked (4, 6); only `approvals:respond`
 * required (4, 6); built-in roles accepted (4); a role change not closing reviews
 * (5); every save closing reviews (5); roles not re-checked as a review opens (6);
 * the limit dropped (4); an empty list not clearing (4, 5).
 * Not covered here: the client's own vote and the executor (the P2b file).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createCustomRole, createMember, createOrg, createWorkspace, updateCustomRole } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createPage, transitionPage } from '../src/features/cms/cmsService.js';
import { createClient, getClient, updateClient } from '../src/features/campaign-ops/clientService.js';
import { addAsset } from '../src/features/campaign-ops/assetService.js';
import { createRequest, recordInterpretation } from '../src/features/campaign-ops/requestService.js';
import { proposeChangeSet } from '../src/features/campaign-ops/changeSetService.js';
import { AGENCY_APPROVER_ROLES, MAX_AGENCY_APPROVER_ROLES } from '../src/features/campaign-ops/approval.js';
import { addApprover as addApproverRow } from '../src/features/campaign-ops/portal.js';
import { getApproval } from '../src/host/approvalService.js';
import { listGateDecisions } from '../src/host/reviewDecisionLedger.js';
import type { ChangeSet } from '../src/features/campaign-ops/types.js';

let BASE: string;
let server: http.Server;
let TENANT: string;
let editorId: string; let adminId: string; let reviewerId: string;
let editorCookie: string; let adminCookie: string; let reviewerCookie: string;
let n = 0;
const priorRpm = process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN;

function cookieFor(userId: string, home: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId, personalTenant: home, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
}
interface Res<T> { status: number; body: T; raw: string }
type Decision = { status?: string; policy?: { parties?: Array<{ party: string; approvals: number }> }; details?: { reason?: string; roleId?: string }; client?: { agencyApproverRoles?: string[] } };
async function call<T = Decision>(cookie: string, method: string, path: string, body?: unknown): Promise<Res<T>> {
  const res = await fetch(`${BASE}/host/openwop-app${path}`, { method, headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const raw = res.status === 204 ? '' : await res.text();
  let parsed: unknown; try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
  return { status: res.status, body: parsed as T, raw };
}
const ops = (orgId: string, p = ''): string => `/campaign-ops/clients/${orgId}${p}`;
const approve = (cookie: string, approvalId: string, hash: string) => call(cookie, 'POST', `/approvals/${approvalId}/claim`, { expectedChangeSetHash: hash });
const parties = (d: Decision) => Object.fromEntries((d.policy?.parties ?? []).map((p) => [p.party, p.approvals]));

/** A client org in two-party mode: editor + admin as built-ins, and the reviewer
 *  holding ONLY a custom role that can answer approvals and edit. */
async function freshClient(scopes: string[] = ['workspace:read', 'workspace:write', 'approvals:respond']): Promise<{ orgId: string; roleId: string }> {
  const orgId = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: `Client GOV-01 ${++n} (synthetic)` })).orgId;
  await createMember({ tenantId: TENANT, orgId, subject: editorId, displayName: 'editor', roles: ['editor'] });
  await createMember({ tenantId: TENANT, orgId, subject: adminId, displayName: 'admin', roles: ['admin'] });
  const role = await createCustomRole({ tenantId: TENANT, orgId, name: 'Approver', scopes: scopes as never });
  await createMember({ tenantId: TENANT, orgId, subject: reviewerId, displayName: 'reviewer', roles: [role.roleId] });
  await createClient({ tenantId: TENANT, orgId, name: `Client GOV-01 ${n} (synthetic)`, createdBy: 'seed' });
  await updateClient(TENANT, orgId, { mode: 'live' });
  await addApproverRow({ tenantId: TENANT, orgId, email: `ann+${n}@client.test`, displayName: 'Ann', createdBy: 'seed' });
  await updateClient(TENANT, orgId, { approvalPolicy: 'client_and_agency' });
  return { orgId, roleId: role.roleId };
}
async function inReview(orgId: string, title: string): Promise<{ cs: ChangeSet; approvalId: string }> {
  const page = await createPage({ tenantId: TENANT, orgId, title, createdBy: 'seed', sections: [{ type: 'hero', data: { heading: `${title} — Tuesday, Nov 3` } }] });
  await transitionPage(TENANT, orgId, page.pageId, 'publish', 'seed');
  const field = `sections[${page.sections[0].sectionId}].data.heading`;
  const asset = await addAsset({ tenantId: TENANT, orgId, destination: 'openwop.cms.page', locator: { pageId: page.pageId }, label: title, editableFields: [field], createdBy: 'seed' });
  const req = await createRequest({ tenantId: TENANT, orgId, text: `Change ${++n}: move the webinar`, assetIds: [asset.assetId], createdBy: editorId });
  await recordInterpretation(TENANT, orgId, req.requestId, 1, { intents: [{ kind: 'replace_text', find: 'Tuesday, Nov 3', replace: 'Thursday, Nov 5', evidence: 'move the webinar' }], questions: [] });
  const out = await proposeChangeSet({ tenantId: TENANT, orgId, requestId: req.requestId, version: 1, idempotencyKey: `gov01:${req.requestId}`, createdBy: editorId,
    proposal: { assets: [{ assetId: asset.assetId, edits: [{ field, find: 'Tuesday, Nov 3', replace: 'Thursday, Nov 5' }] }] } });
  if (out.kind !== 'created') throw new Error(`proposal not created: ${JSON.stringify(out)}`);
  const r = await call<{ approvalId: string }>(editorCookie, 'POST', ops(orgId, `/change-sets/${out.changeSet.changeSetId}/request-approval`));
  expect(r.status, r.raw).toBe(201);
  return { cs: out.changeSet, approvalId: r.body.approvalId };
}
const name = (orgId: string, roles: unknown, cookie = adminCookie) => call(cookie, 'PATCH', ops(orgId), { agencyApproverRoles: roles });

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = '10000';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['cms', 'campaign-ops', 'campaign-ops-client-portal']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
  TENANT = (await createWorkspace({ name: 'Northwind Agency', ownerSubject: 'oidc:gov01-owner' })).tenantId;
  editorId = (await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gov01-editor', source: 'oidc' })).userId;
  adminId = (await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gov01-admin', source: 'oidc' })).userId;
  reviewerId = (await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gov01-reviewer', source: 'oidc' })).userId;
  for (const subject of [editorId, adminId, reviewerId]) await createMember({ tenantId: TENANT, orgId: TENANT, subject, displayName: subject, roles: ['viewer'] });
  editorCookie = cookieFor(editorId, 'ws:home-gov01-ed');
  adminCookie = cookieFor(adminId, 'ws:home-gov01-ad');
  reviewerCookie = cookieFor(reviewerId, 'ws:home-gov01-rv');
}, 120_000);
afterAll(async () => {
  if (priorRpm === undefined) delete process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN; else process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = priorRpm;
  await new Promise<void>((res) => server.close(() => res()));
});

describe('GOV-01 — a custom role votes for the agency only when named on the client', () => {
  it('1. not named: a custom approver role does not cast the agency vote', async () => {
    const { orgId } = await freshClient();
    const { cs, approvalId } = await inReview(orgId, 'Not named');
    expect((await getApproval(approvalId))?.policy?.approverRoleRefs).toEqual([...AGENCY_APPROVER_ROLES]);
    const r = await approve(reviewerCookie, approvalId, cs.hash);
    expect(r.status, r.raw).toBe(403);
    expect(await listGateDecisions(approvalId)).toEqual([]);
  });

  it('2. named: the role is frozen into the row and its member casts the agency vote', async () => {
    const { orgId, roleId } = await freshClient();
    const saved = await name(orgId, [roleId]);
    expect(saved.status, saved.raw).toBe(200);
    expect(saved.body.client?.agencyApproverRoles).toEqual([roleId]);
    const { cs, approvalId } = await inReview(orgId, 'Named');
    expect((await getApproval(approvalId))?.policy?.approverRoleRefs).toEqual([...AGENCY_APPROVER_ROLES, roleId]);
    const r = await approve(reviewerCookie, approvalId, cs.hash);
    expect(r.status, r.raw).toBe(200);
    expect(r.body.status).toBe('pending');
    expect(parties(r.body)).toEqual({ agency: 1, client: 0 });
    const votes = await listGateDecisions(approvalId);
    expect(votes.map((v) => [v.party, v.outcome, v.reviewerRef])).toEqual([['agency', 'approved', reviewerId]]);
  });

  it('3. per client: naming a role on one client gives nothing on another', async () => {
    const a = await freshClient();
    const b = await freshClient();
    expect((await name(a.orgId, [a.roleId])).status).toBe(200);
    const { cs, approvalId } = await inReview(b.orgId, 'Other client');
    expect((await getApproval(approvalId))?.policy?.approverRoleRefs).toEqual([...AGENCY_APPROVER_ROLES]);
    expect((await approve(reviewerCookie, approvalId, cs.hash)).status).toBe(403);
    // And client A's role cannot be named on client B.
    const cross = await name(b.orgId, [a.roleId]);
    expect(cross.status, cross.raw).toBe(400);
    expect(cross.body.details?.reason).toBe('role_not_found');
  });

  it('4. naming refuses what must not vote, and a refused list changes nothing', async () => {
    const { orgId, roleId } = await freshClient();
    // ADR 1258: a role that can answer but not edit IS nameable (it is no longer a refusal case).
    const noWrite = await createCustomRole({ tenantId: TENANT, orgId, name: 'Read and answer', scopes: ['workspace:read', 'approvals:respond'] });
    const noAnswer = await createCustomRole({ tenantId: TENANT, orgId, name: 'Write only', scopes: ['workspace:read', 'workspace:write'] });
    const cases: Array<[unknown, string | undefined]> = [
      [['editor'], 'role_built_in'], [['viewer'], 'role_built_in'], [['no-such-role'], 'role_not_found'],
      [[noAnswer.roleId], 'role_missing_scope'],
      [[roleId, noAnswer.roleId], 'role_missing_scope'],
      ['not-a-list', undefined], [[7], undefined], [[''], undefined],
      [Array.from({ length: MAX_AGENCY_APPROVER_ROLES + 1 }, (_, i) => `r${i}`), 'too_many'],
    ];
    for (const [roles, reason] of cases) {
      const r = await name(orgId, roles);
      expect(r.status, `${JSON.stringify(roles)} → ${r.raw}`).toBe(400);
      if (reason) expect(r.body.details?.reason).toBe(reason);
    }
    expect((await getClient(TENANT, orgId))?.agencyApproverRoles).toBeUndefined();
    // A good list saves; an empty list clears it.
    expect((await name(orgId, [roleId, roleId])).body.client?.agencyApproverRoles).toEqual([roleId]);
    expect((await name(orgId, [noWrite.roleId])).body.client?.agencyApproverRoles, 'ADR 1258: answering without editing is enough').toEqual([noWrite.roleId]);
    expect((await name(orgId, [])).status).toBe(200);
    expect((await getClient(TENANT, orgId))?.agencyApproverRoles).toBeUndefined();
  });

  it('5. changing the named roles closes an open review, so a removed role cannot keep voting', async () => {
    const { orgId, roleId } = await freshClient();
    expect((await name(orgId, [roleId])).status).toBe(200);
    const { cs, approvalId } = await inReview(orgId, 'Open while removed');
    expect((await name(orgId, [])).status).toBe(200);
    const row = await getApproval(approvalId);
    expect(row?.status).toBe('rejected');
    expect(row?.note).toBe('policy_changed');
    const r = await approve(reviewerCookie, approvalId, cs.hash);
    expect(r.status).not.toBe(200);
    expect((await listGateDecisions(approvalId)).filter((v) => v.outcome === 'approved')).toEqual([]);
    // Saving the same list again is not a change and closes nothing.
    expect((await name(orgId, [roleId])).status).toBe(200);
    const second = await inReview(orgId, 'Same list again');
    expect((await name(orgId, [roleId])).status).toBe(200);
    expect((await getApproval(second.approvalId))?.status).toBe('pending');
  });

  it('6. a role narrowed after it was named is left out of the next review', async () => {
    const { orgId, roleId } = await freshClient();
    expect((await name(orgId, [roleId])).status).toBe(200);
    // ADR 1258: what a named role needs is the right to answer approvals.
    await updateCustomRole(roleId, { scopes: ['workspace:read', 'workspace:write'] as never });
    const { cs, approvalId } = await inReview(orgId, 'Narrowed');
    expect((await getApproval(approvalId))?.policy?.approverRoleRefs).toEqual([...AGENCY_APPROVER_ROLES]);
    expect((await approve(reviewerCookie, approvalId, cs.hash)).status).toBe(403);
  });

  it('7. only a member who may manage members can name roles', async () => {
    const { orgId, roleId } = await freshClient();
    for (const cookie of [editorCookie, reviewerCookie]) {
      const r = await name(orgId, [roleId], cookie);
      expect(r.status, r.raw).toBe(403);
    }
    expect((await getClient(TENANT, orgId))?.agencyApproverRoles).toBeUndefined();
  });
});
