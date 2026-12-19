/**
 * unique-kill: backend/typescript/src/features/campaign-ops/approval.ts — a due time sent with "send for review" being dropped, so the review gets no reminder or escalation, or being accepted when it is under an hour away or past the 14-day expiry.
 *
 * Campaign Studio GOV-05 — a due time on one client change review, through the
 * real routes (`createApp` + listen + signed cookies), the real approval sweep
 * (`sweepApprovalSla`) and the real notification store.
 *
 * Pins:
 *  - a due time is stored on the change set and becomes that review's ladder:
 *    remind a day before (halfway when under two days), escalate at the due time
 *    to the client's owners and admins;
 *  - each rung fires once under concurrent sweeps; nothing fires early;
 *  - a due time decides nothing: the row stays pending past it, and one approval
 *    still approves a single-decision review (the one-approval policy the row now
 *    carries must not turn it into a quorum);
 *  - a two-party review keeps its parties and its 14-day expiry beside the ladder;
 *  - a bad due time is a typed 400 and the change does NOT enter review;
 *  - a repeat of the call keeps the first due time; no due time changes nothing.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createPage, transitionPage } from '../src/features/cms/cmsService.js';
import { createClient, updateClient } from '../src/features/campaign-ops/clientService.js';
import { addAsset } from '../src/features/campaign-ops/assetService.js';
import { createRequest, recordInterpretation } from '../src/features/campaign-ops/requestService.js';
import { proposeChangeSet } from '../src/features/campaign-ops/changeSetService.js';
import {
  CHANGE_SET_REVIEW_EXPIRY_MS, REVIEW_DUE_ESCALATE_ROLES, REVIEW_DUE_MAX_MS, REVIEW_DUE_MIN_MS,
  changeSetApprovalIdOf, reviewDueLadder,
} from '../src/features/campaign-ops/approval.js';
import { addApprover } from '../src/features/campaign-ops/portal.js';
import { getApproval } from '../src/host/approvalService.js';
import { sweepApprovalSla } from '../src/host/approvalSla.js';
import { __hostExtStorage } from '../src/host/hostExtPersistence.js';
import type { ChangeSet } from '../src/features/campaign-ops/types.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let BASE: string;
let server: http.Server;
let TENANT: string;
let orgA: string;
let editorId: string;
let adminId: string;
let admin2Id: string;
let editorCookie: string;
let adminCookie: string;
let n = 0;
const priorRpm = process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN;

function cookieFor(userId: string, home: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId, personalTenant: home, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
}
interface Res<T> { status: number; body: T; raw: string }
async function call<T = Record<string, unknown>>(cookie: string, method: string, path: string, body?: unknown): Promise<Res<T>> {
  const res = await fetch(`${BASE}/host/openwop-app${path}`, {
    method,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await res.text();
  let parsed: unknown;
  try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
  return { status: res.status, body: parsed as T, raw };
}
const ops = (p: string): string => `/campaign-ops/clients/${orgA}${p}`;
const toggle = async (id: string) => { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); };

/** A fresh client org with an editor and two admins on it. */
async function freshClient(policy: 'agency' | 'client_and_agency' = 'agency'): Promise<void> {
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: `Client GOV-05 ${++n} (synthetic)` })).orgId;
  for (const [subject, role] of [[editorId, 'editor'], [adminId, 'admin'], [admin2Id, 'admin']] as const) {
    await createMember({ tenantId: TENANT, orgId: orgA, subject, displayName: subject, roles: [role] });
  }
  await createClient({ tenantId: TENANT, orgId: orgA, name: 'Client GOV-05 (synthetic)', createdBy: 'seed' });
  await updateClient(TENANT, orgA, { mode: 'live' });
  if (policy === 'client_and_agency') {
    await addApprover({ tenantId: TENANT, orgId: orgA, email: `ann+${n}@client.test`, displayName: 'Ann', createdBy: 'seed' });
    await updateClient(TENANT, orgA, { approvalPolicy: 'client_and_agency' });
  }
}

/** A proposed change set on the current client, asked for by the editor. */
async function proposed(title: string): Promise<ChangeSet> {
  const page = await createPage({ tenantId: TENANT, orgId: orgA, title, createdBy: 'seed', sections: [{ type: 'hero', data: { heading: `${title} — Tuesday, Nov 3` } }] });
  await transitionPage(TENANT, orgA, page.pageId, 'publish', 'seed');
  const field = `sections[${page.sections[0].sectionId}].data.heading`;
  const asset = await addAsset({ tenantId: TENANT, orgId: orgA, destination: 'openwop.cms.page', locator: { pageId: page.pageId }, label: title, editableFields: [field], createdBy: 'seed' });
  const req = await createRequest({ tenantId: TENANT, orgId: orgA, text: `Change ${++n}: move the webinar`, assetIds: [asset.assetId], createdBy: editorId });
  await recordInterpretation(TENANT, orgA, req.requestId, 1, { intents: [{ kind: 'replace_text', find: 'Tuesday, Nov 3', replace: 'Thursday, Nov 5', evidence: 'move the webinar' }], questions: [] });
  const out = await proposeChangeSet({
    tenantId: TENANT, orgId: orgA, requestId: req.requestId, version: 1, idempotencyKey: `gov05:${req.requestId}`, createdBy: editorId,
    proposal: { assets: [{ assetId: asset.assetId, edits: [{ field, find: 'Tuesday, Nov 3', replace: 'Thursday, Nov 5' }] }] },
  });
  if (out.kind !== 'created') throw new Error(`proposal not created: ${JSON.stringify(out)}`);
  return out.changeSet;
}
const sendForReview = (cs: ChangeSet, body?: unknown) =>
  call<{ approvalId: string; changeSet: ChangeSet; details?: { reason?: string; field?: string } }>(editorCookie, 'POST', ops(`/change-sets/${cs.changeSetId}/request-approval`), body);
const stored = async (cs: ChangeSet): Promise<ChangeSet> =>
  (await call<{ changeSet: ChangeSet }>(adminCookie, 'GET', ops(`/change-sets/${cs.changeSetId}`))).body.changeSet;

/** Notifications of one type about one approval, as sorted recipient ids. */
async function told(type: string, approvalId: string): Promise<string[]> {
  const rows = await __hostExtStorage()!.listNotifications({ tenantId: TENANT, includeArchived: true, limit: 1000 });
  return rows.filter((r) => r.type === type && (r.metadata as { approvalId?: string } | undefined)?.approvalId === approvalId).map((r) => r.recipientUserId ?? `(role:${r.recipientRole ?? 'none'})`).sort();
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = '10000';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['cms', 'campaign-ops', 'campaign-ops-client-portal']) await toggle(id);
  TENANT = (await createWorkspace({ name: 'Northwind Agency', ownerSubject: 'oidc:gov05-owner' })).tenantId;
  editorId = (await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gov05-editor', source: 'oidc' })).userId;
  adminId = (await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gov05-admin', source: 'oidc' })).userId;
  admin2Id = (await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gov05-admin2', source: 'oidc' })).userId;
  for (const subject of [editorId, adminId, admin2Id]) await createMember({ tenantId: TENANT, orgId: TENANT, subject, displayName: subject, roles: ['viewer'] });
  editorCookie = cookieFor(editorId, 'ws:home-gov05-ed');
  adminCookie = cookieFor(adminId, 'ws:home-gov05-ad');
}, 120_000);
afterAll(async () => {
  if (priorRpm === undefined) delete process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN; else process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = priorRpm;
  await new Promise<void>((res) => server.close(() => res()));
});

describe('GOV-05 — the ladder a due time buys', () => {
  it('reminds a day before, halfway when under two days are left, and escalates at the due time', () => {
    const now = Date.parse('2026-12-18T12:00:00.000Z');
    const at = (ms: number) => new Date(now + ms).toISOString();
    expect(reviewDueLadder(at(3 * DAY), now)).toEqual({ dueAt: at(3 * DAY), remindAfterMs: 2 * DAY, escalateAfterMs: 3 * DAY });
    expect(reviewDueLadder(at(2 * DAY), now)).toEqual({ dueAt: at(2 * DAY), remindAfterMs: DAY, escalateAfterMs: 2 * DAY });
    expect(reviewDueLadder(at(6 * HOUR), now)).toEqual({ dueAt: at(6 * HOUR), remindAfterMs: 3 * HOUR, escalateAfterMs: 6 * HOUR });
    // The bounds are inclusive at both ends.
    expect(reviewDueLadder(at(REVIEW_DUE_MIN_MS), now).escalateAfterMs).toBe(REVIEW_DUE_MIN_MS);
    expect(reviewDueLadder(at(REVIEW_DUE_MAX_MS), now).escalateAfterMs).toBe(REVIEW_DUE_MAX_MS);
    // Every rung of every accepted ladder falls before the 14-day expiry.
    expect(REVIEW_DUE_MAX_MS).toBeLessThan(CHANGE_SET_REVIEW_EXPIRY_MS);
    // A date with an offset is read as the instant it names.
    expect(reviewDueLadder('2026-12-20T07:00:00-05:00', now).dueAt).toBe('2026-12-20T12:00:00.000Z');
  });

  it('refuses what is not a date, under an hour away, or past the 13th day, each with its reason', () => {
    const now = Date.parse('2026-12-18T12:00:00.000Z');
    const reasonOf = (v: unknown): unknown => { try { reviewDueLadder(v, now); return 'accepted'; } catch (e) { return (e as { details?: { reason?: string } }).details?.reason; } };
    expect(reasonOf('next Tuesday')).toBe('due_at_invalid');
    expect(reasonOf(now + 3 * DAY)).toBe('due_at_invalid'); // a number is not a date string
    expect(reasonOf({})).toBe('due_at_invalid');
    expect(reasonOf(new Date(now + REVIEW_DUE_MIN_MS - 1).toISOString())).toBe('due_at_too_soon');
    expect(reasonOf(new Date(now - DAY).toISOString())).toBe('due_at_too_soon');
    expect(reasonOf(new Date(now + REVIEW_DUE_MAX_MS + 1).toISOString())).toBe('due_at_too_late');
  });
});

describe('GOV-05 — a single-decision review with a due time', () => {
  it('stores the time, reminds and escalates once each, decides nothing by itself, and one approval still approves', async () => {
    await freshClient('agency');
    const cs = await proposed('Due in three days');
    const dueAt = new Date(Date.now() + 3 * DAY).toISOString();
    const sent = await sendForReview(cs, { dueAt });
    expect(sent.status, sent.raw).toBe(201);
    expect(sent.body.changeSet.reviewDueAt).toBe(dueAt);
    expect((await stored(cs)).reviewDueAt).toBe(dueAt);

    const approvalId = sent.body.approvalId;
    const row = await getApproval(approvalId);
    const sla = row?.policy?.sla;
    expect(row?.policy).toEqual({ requiredApprovals: 1, sla, escalateTo: { roleRefs: [...REVIEW_DUE_ESCALATE_ROLES] } });
    // The ladder is measured from the request, a moment before the row was made.
    const created = Date.parse(row?.createdAt ?? '');
    expect(created + (sla?.escalateAfterMs ?? 0)).toBeGreaterThan(Date.parse(dueAt) - 5_000);
    expect(created + (sla?.escalateAfterMs ?? 0)).toBeLessThanOrEqual(Date.parse(dueAt) + 5_000);
    expect((sla?.escalateAfterMs ?? 0) - (sla?.remindAfterMs ?? 0)).toBe(DAY);
    expect(sla).not.toHaveProperty('expireAfterMs');

    const at = (ms: number) => new Date(created + ms);
    // Nothing early.
    await sweepApprovalSla(at((sla?.remindAfterMs ?? 0) - 60_000));
    expect(await told('approval.sla-reminder', approvalId)).toEqual([]);
    // The reminder, once, to the client's approvers (editor and both admins).
    await Promise.all([sweepApprovalSla(at((sla?.remindAfterMs ?? 0) + 1_000)), sweepApprovalSla(at((sla?.remindAfterMs ?? 0) + 1_000))]);
    expect(await told('approval.sla-reminder', approvalId)).toEqual([adminId, admin2Id, editorId].sort());
    expect(await told('approval.sla-escalated', approvalId)).toEqual([]);
    // The escalation at the due time, once, to the client's admins (it has no owner).
    await Promise.all([sweepApprovalSla(at((sla?.escalateAfterMs ?? 0) + 1_000)), sweepApprovalSla(at((sla?.escalateAfterMs ?? 0) + 1_000))]);
    expect(await told('approval.sla-escalated', approvalId)).toEqual([adminId, admin2Id].sort());
    expect(await told('approval.sla-reminder', approvalId)).toHaveLength(3);

    // Past due and far beyond: still waiting. A due time never rejects.
    await sweepApprovalSla(at(13 * DAY));
    expect((await getApproval(approvalId))?.status).toBe('pending');
    expect((await stored(cs)).status).toBe('in_review');
    expect(await told('approval.sla-expired', approvalId)).toEqual([]);

    // One approval decides it, as on a row with no policy.
    const ok = await call<{ status?: string }>(adminCookie, 'POST', `/approvals/${approvalId}/claim`, { expectedChangeSetHash: cs.hash });
    expect(ok.status, ok.raw).toBe(200);
    expect((await getApproval(approvalId))?.status).toBe('approved');
  });

  it('a bad due time is a typed 400 and the change does not enter review', async () => {
    await freshClient('agency');
    const cs = await proposed('Bad due time');
    for (const [dueAt, reason] of [
      ['soon-ish', 'due_at_invalid'],
      [new Date(Date.now() + 20 * 60_000).toISOString(), 'due_at_too_soon'],
      [new Date(Date.now() + 14 * DAY).toISOString(), 'due_at_too_late'],
      [12345, 'due_at_invalid'],
    ] as const) {
      const r = await sendForReview(cs, { dueAt });
      expect(r.status, r.raw).toBe(400);
      expect(r.body.details).toMatchObject({ field: 'dueAt', reason });
    }
    expect((await stored(cs)).status).toBe('proposed');
    expect(await getApproval(changeSetApprovalIdOf(TENANT, cs.changeSetId))).toBeNull();
  });

  it('a repeat keeps the first due time; with no due time the review opens exactly as before', async () => {
    await freshClient('agency');
    const cs = await proposed('Sent twice');
    const first = new Date(Date.now() + 2 * DAY).toISOString();
    const a = await sendForReview(cs, { dueAt: first });
    expect(a.status, a.raw).toBe(201);
    const ladder = (await getApproval(a.body.approvalId))?.policy?.sla;
    const b = await sendForReview(cs, { dueAt: new Date(Date.now() + 9 * DAY).toISOString() });
    expect(b.status, b.raw).toBe(201);
    expect(b.body.approvalId).toBe(a.body.approvalId);
    expect((await stored(cs)).reviewDueAt).toBe(first);
    expect((await getApproval(a.body.approvalId))?.policy?.sla).toEqual(ladder);

    const plain = await proposed('No due time');
    for (const body of [undefined, {}, { dueAt: '' }, { dueAt: null }]) {
      const r = await sendForReview(plain, body);
      expect(r.status, r.raw).toBe(201);
    }
    expect(await stored(plain)).not.toHaveProperty('reviewDueAt');
    const row = await getApproval(changeSetApprovalIdOf(TENANT, plain.changeSetId));
    expect(row?.status).toBe('pending');
    expect(row).not.toHaveProperty('policy');
  });
});

describe('GOV-05 — a two-party review with a due time', () => {
  it('keeps its parties and its 14-day expiry beside the reminder and the escalation', async () => {
    await freshClient('client_and_agency');
    const cs = await proposed('Two party, due in six hours');
    const sent = await sendForReview(cs, { dueAt: new Date(Date.now() + 6 * HOUR).toISOString() });
    expect(sent.status, sent.raw).toBe(201);
    const policy = (await getApproval(sent.body.approvalId))?.policy;
    expect(policy).toMatchObject({
      requiredApprovals: 2, rejectionPolicy: 'any', clientApprover: true, allowDelegation: false,
      perParty: [{ party: 'agency', min: 1 }, { party: 'client', min: 1 }],
      escalateTo: { roleRefs: [...REVIEW_DUE_ESCALATE_ROLES] },
    });
    expect(policy?.sla?.expireAfterMs).toBe(CHANGE_SET_REVIEW_EXPIRY_MS);
    // Under two days: the reminder falls halfway.
    expect((policy?.sla?.remindAfterMs ?? 0) * 2).toBeGreaterThan((policy?.sla?.escalateAfterMs ?? 0) - 2);
    expect((policy?.sla?.remindAfterMs ?? 0) * 2).toBeLessThanOrEqual(policy?.sla?.escalateAfterMs ?? 0);
    expect(policy?.sla?.escalateAfterMs).toBeGreaterThan(6 * HOUR - 5_000);
    expect(policy?.sla?.escalateAfterMs).toBeLessThanOrEqual(6 * HOUR);
  });
});
