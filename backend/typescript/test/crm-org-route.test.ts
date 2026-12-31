/**
 * CRM org-scoped surface (ADR 0008, Phase 1) — ROUTE-level harness. Boots the
 * real app and drives Companies / Deals / Pipelines over HTTP: toggle gating,
 * the lazy default pipeline, company + deal CRUD with link validation, stage
 * moves, pipeline-delete-while-referenced refusal, and the workspace RBAC
 * (owner/editor write, viewer read-only, cross-org + cross-tenant fail-closed).
 *
 * The legacy tenant-scoped contacts surface is untouched here (its own test
 * still covers it); a deal links a tenant contact to prove the two layers
 * compose.
 *
 * Sabotage-witnessed (grade-tests w4): company create accepting read scope,
 * the pipeline-delete and stage-removal referential refusals, stage-name status
 * derivation, and an explicit status in the same patch winning over derivation
 * each turn a case red. The `assertUnderCap` unit case that used to close this
 * file was cut: `crm-gmail-sync-pin.test.ts` ('the REAL per-org cap error
 * classifies as `capped` …') calls the same primitive at the same threshold
 * and goes red under the same sabotage (`count >= max` → `>`).
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import type { Request } from 'express';
import { contactViewer, contactViewerForRequest } from '../src/features/crm/contactVisibility.js';
import { deleteContact, ensureContact, findContactByEmail, getContact, getContactKeyClaim, listContacts } from '../src/features/crm/contactsService.js';
import { createForm, getSubmission, recordSubmission, setFormStatus, validateValues } from '../src/features/forms/formsService.js';
import { addContactIdentifier, createContact, removeContactIdentifier } from '../src/features/crm/contactsService.js';
import { mergeContacts } from '../src/features/crm/crmMergeService.js';
import { exportCrmSubject } from '../src/features/crm/erasure.js';
import { createSegment } from '../src/features/crm/segmentsService.js';
import { createClient, deleteClient } from '../src/features/campaign-ops/clientService.js';
import { ownYesTo } from '../src/features/consent/clientChannelConsent.js';
import { campaignAudienceDetail, createCampaign, createTemplate, getCampaign, sendCampaign, setEmailSender, type EmailMessage } from '../src/features/email/emailService.js';
import { resolveSegment } from '../src/features/campaign-journeys/journeyService.js';
import { buildAudienceUpload } from '../src/features/campaign-connectors/audienceService.js';
import { __hostExtStorage } from '../src/host/hostExtPersistence.js';
import { __withoutCampaignClientDirectoryForTest } from '../src/host/campaignClients.js';
import { submitForReview } from '../src/features/email/sendApproval.js';
import { consultRecipientEgressGuard } from '../src/host/recipientEgressGuard.js';
import { mintToken } from '../src/features/email/engagementService.js';
import { getConsent, mergeConsentCategories, recordClientChannelConsent, recordConsent, recordOwnYes } from '../src/features/consent/consentService.js';
import { addSuppression, isSuppressed, listSuppressions, removeSuppression, suppressionCheck } from '../src/features/crm/suppressionService.js';
import { resolveContactIdByIdentifier, resolveContactIdsByIdentifier } from '../src/features/crm/contactIdentityService.js';
import { resolveIdentityWithAccess } from '../src/features/cdp/identityService.js';
import { buildHostSurfaceBundle } from '../src/host/inMemorySurfaces.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { applyBoardCommand } from '../src/host/kanbanService.js';
import { registerWorkflow } from '../src/host/workflowsRegistry.js';
import { dispatchSubWorkflow } from '../src/executor/subWorkflowDispatcher.js';
import type { RunRecord } from '../src/types.js';
import { LEAD_INTEL_TOGGLE } from '../src/features/crm/leadIntel/constants.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true'; // mint authenticated users (ADR 0026)
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => {
    server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
  });
  const u = getToggleDefault('users');
  if (u) await saveConfig({ ...u, status: 'on' }, 'test');
});
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

/** The response fields these cases read; `res.json()` is untyped and is
 *  narrowed to this ONE stated shape at the boundary in `call`. */
interface Stage { stageId: string; name: string; probability: number; outcome?: string }
interface Row { companyId: string; dealId: string; taskId: string; activityId: string; body: string; customFields: Record<string, unknown> }
interface Body {
  error: string; orgId: string; user: { userId: string };
  pipelines: Array<{ pipelineId: string; stages: Stage[] }>; pipelineId: string; stages: Stage[];
  companyId: string; contactId: string; dealId: string; taskId: string; activityId: string; stageId: string;
  status: string; owner: string; closeDate: string; tags: string[]; customFields: Record<string, unknown>;
  companies: Row[]; deals: Row[]; tasks: Row[]; activities: Row[];
  created: number; skipped: number; errors: unknown[];
}
interface Res<T = Body> { status: number; body: T }
interface Client {
  get: (p: string) => Promise<Res>;
  post: (p: string, b?: unknown) => Promise<Res>;
  patch: (p: string, b?: unknown) => Promise<Res>;
  del: (p: string) => Promise<Res>;
  snapshot: () => string;
}
function client(initialCookie = ''): Client {
  let cookie = initialCookie;
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const sc = getSetCookies(res.headers);
    for (const c of sc as string[]) {
      const m = /(__session=[^;]+)/.exec(c);
      if (m) cookie = m[1];
    }
    const out = res.status === 204 ? undefined : await res.json().catch(() => undefined);
    return { status: res.status, body: out as Body };
  };
  return {
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b),
    patch: (p, b) => call('PATCH', p, b),
    del: (p) => call('DELETE', p),
    snapshot: () => cookie,
  };
}

let n = 0;
const uniqEmail = (who: string): string => `${who}-${Date.now()}-${n++}@acme.test`;
// ADR 0026: real sign-in is Firebase OIDC; tests mint an authenticated user via
// the env-gated auth test seam. Pass a shared `tenantId` to make co-tenant users.
async function signup(c: Client, opts: { tenantId?: string } = {}): Promise<{ userId: string }> {
  const r = await c.post('/host/openwop-app/test/login', { email: uniqEmail('crm'), ...(opts.tenantId ? { tenantId: opts.tenantId } : {}) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}
const enableCrm = async (status: 'on' | 'off'): Promise<void> => {
  const def = getToggleDefault('crm');
  if (def) await saveConfig({ ...def, status }, 'test');
};

/** Owner + a same-tenant member with `role`, plus an org owned by the owner.
 *  Mint each into one shared explicit tenantId, each in its own client. */
async function ownerWithMember(role: string): Promise<{ owner: Client; member: Client; memberId: string; orgId: string }> {
  const tenantId = `org:test-${Date.now()}-${n++}`;
  const owner = client();
  await signup(owner, { tenantId });
  const member = client();
  const memberUser = await signup(member, { tenantId });
  const org = await owner.post('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const orgId = org.body.orgId;
  const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'M', subject: memberUser.userId, roles: [role] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  return { owner, member, memberId: memberUser.userId, orgId };
}
const c = (orgId: string, suffix = ''): string => `/host/openwop-app/crm/orgs/${encodeURIComponent(orgId)}${suffix}`;

describe('crm org surface — toggle gating', () => {
  it('404s when the crm toggle is off', async () => {
    await enableCrm('off');
    const { owner, orgId } = await ownerWithMember('viewer');
    expect((await owner.get(c(orgId, '/pipelines'))).status).toBe(404);
    await enableCrm('on');
  });
});

describe('crm org surface — companies, deals, pipelines (owner)', () => {
  it('lazy default pipeline, company + deal CRUD with links, stage move, delete refusal', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');

    // Lazy default pipeline (5 stages).
    const pipes = await owner.get(c(orgId, '/pipelines'));
    expect(pipes.status, JSON.stringify(pipes.body)).toBe(200);
    expect(pipes.body.pipelines).toHaveLength(1);
    const pipeline = pipes.body.pipelines[0];
    expect(pipeline.stages.length).toBe(5);

    // Company.
    const co = await owner.post(c(orgId, '/companies'), { name: 'Globex', domain: 'globex.test', tags: ['Key', 'key'] });
    expect(co.status, JSON.stringify(co.body)).toBe(201);
    expect(co.body.tags).toEqual(['key']); // deduped + lowercased
    const companyId = co.body.companyId;
    expect((await owner.get(c(orgId, '/companies?q=glob'))).body.companies).toHaveLength(1);

    // A tenant-scoped contact (legacy surface) to link.
    const contact = await owner.post('/host/openwop-app/crm/contacts', { name: 'Jane' });
    expect(contact.status).toBe(201);
    const contactId = contact.body.contactId;

    // Deal on the default pipeline's first stage, linking the company + contact.
    const deal = await owner.post(c(orgId, '/deals'), { title: 'Globex expansion', amount: 5000, currency: 'USD', companyId, contactId });
    expect(deal.status, JSON.stringify(deal.body)).toBe(201);
    expect(deal.body.pipelineId).toBe(pipeline.pipelineId);
    expect(deal.body.stageId).toBe(pipeline.stages[0].stageId);
    expect(deal.body.companyId).toBe(companyId);
    expect(deal.body.contactId).toBe(contactId);

    // Link validation: a foreign company / contact id is rejected.
    expect((await owner.post(c(orgId, '/deals'), { title: 'x', companyId: 'cmp:nope' })).status).toBe(404);
    expect((await owner.post(c(orgId, '/deals'), { title: 'x', contactId: 'crm:nope' })).status).toBe(404);

    // Move the deal to the 'Qualified' stage.
    const moved = await owner.patch(c(orgId, `/deals/${encodeURIComponent(deal.body.dealId)}`), { stageId: pipeline.stages[1].stageId });
    expect(moved.body.stageId).toBe(pipeline.stages[1].stageId);

    // Filtering by stage.
    expect((await owner.get(c(orgId, `/deals?stageId=${encodeURIComponent(pipeline.stages[1].stageId)}`))).body.deals).toHaveLength(1);

    // Pipeline delete refused while a deal references it; allowed after the deal is gone.
    expect((await owner.del(c(orgId, `/pipelines/${encodeURIComponent(pipeline.pipelineId)}`))).status).toBe(409);
    expect((await owner.del(c(orgId, `/deals/${encodeURIComponent(deal.body.dealId)}`))).status).toBe(204);
    expect((await owner.del(c(orgId, `/pipelines/${encodeURIComponent(pipeline.pipelineId)}`))).status).toBe(204);
  });
});

describe('crm org surface — deal owner/closeDate/status (ADR 0008 amendment)', () => {
  it('derives status from stage moves, honors explicit status, validates closeDate', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pipeline = (await owner.get(c(orgId, '/pipelines'))).body.pipelines[0];
    const wonStage = pipeline.stages.find((s) => s.name === 'Won')!;
    const lostStage = pipeline.stages.find((s) => s.name === 'Lost')!;

    // Create: defaults to open (first stage), accepts owner + closeDate.
    const deal = await owner.post(c(orgId, '/deals'), { title: 'Amendment deal', owner: 'user:alice', closeDate: '2026-09-30' });
    expect(deal.status, JSON.stringify(deal.body)).toBe(201);
    expect(deal.body.status).toBe('open');
    expect(deal.body.owner).toBe('user:alice');
    expect(deal.body.closeDate).toBe('2026-09-30');
    const id = encodeURIComponent(deal.body.dealId);

    // Garbage closeDate / status → 400.
    expect((await owner.post(c(orgId, '/deals'), { title: 'x', closeDate: 'soon' })).status).toBe(400);
    expect((await owner.post(c(orgId, '/deals'), { title: 'x', status: 'paused' })).status).toBe(400);
    expect((await owner.patch(c(orgId, `/deals/${id}`), { closeDate: '2026-13-45' })).status).toBe(400);

    // Stage move to Won derives status=won; to Lost derives lost; back to an
    // open-named stage derives open.
    expect((await owner.patch(c(orgId, `/deals/${id}`), { stageId: wonStage.stageId })).body.status).toBe('won');
    expect((await owner.patch(c(orgId, `/deals/${id}`), { stageId: lostStage.stageId })).body.status).toBe('lost');
    expect((await owner.patch(c(orgId, `/deals/${id}`), { stageId: pipeline.stages[0].stageId })).body.status).toBe('open');

    // Explicit status in the SAME patch as a stage move wins over derivation.
    // `lost` differs from BOTH the derived value (won) and the prior one (open),
    // so only the explicit-status write can produce it. (It used to send 'open'
    // from an open deal: with the explicit write removed, the skipped derivation
    // left the prior 'open' in place and the case still passed — probe
    // w4g2-or-explicit-status was vacuous.)
    const explicit = await owner.patch(c(orgId, `/deals/${id}`), { stageId: wonStage.stageId, status: 'lost' });
    expect(explicit.body.status).toBe('lost');

    // Owner + closeDate clear with null.
    const cleared = await owner.patch(c(orgId, `/deals/${id}`), { owner: null, closeDate: null });
    expect(cleared.body.owner).toBeUndefined();
    expect(cleared.body.closeDate).toBeUndefined();
  });
});

describe('crm org surface — RBAC', () => {
  it('editor writes; viewer is read-only (403); cross-org + cross-tenant fail closed', async () => {
    await enableCrm('on');
    // Editor can write.
    const ed = await ownerWithMember('editor');
    expect((await ed.member.post(c(ed.orgId, '/companies'), { name: 'EditorCo' })).status).toBe(201);

    // Viewer: read 200, write 403.
    const vw = await ownerWithMember('viewer');
    await vw.owner.post(c(vw.orgId, '/companies'), { name: 'Seed' });
    expect((await vw.member.get(c(vw.orgId, '/companies'))).status).toBe(200);
    const denied = await vw.member.post(c(vw.orgId, '/companies'), { name: 'Nope' });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('forbidden_scope');

    // Cross-tenant non-member → 404 (org not in their tenant).
    const stranger = client();
    await signup(stranger);
    expect((await stranger.get(c(vw.orgId, '/companies'))).status).toBe(404);

    // Cross-org SAME tenant: editor of org A is not a member of org B → 403.
    const tenantId = `org:test-${Date.now()}-${n++}`;
    const ownerC = client();
    await signup(ownerC, { tenantId });
    const bob = client();
    const bobUser = await signup(bob, { tenantId });
    const orgA = (await ownerC.post('/host/openwop-app/orgs', { name: 'A' })).body.orgId;
    const orgB = (await ownerC.post('/host/openwop-app/orgs', { name: 'B' })).body.orgId;
    await ownerC.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgA)}/members`, { displayName: 'Bob', subject: bobUser.userId, roles: ['editor'] });
    expect((await bob.post(c(orgA, '/companies'), { name: 'OK' })).status).toBe(201);
    const crossOrg = await bob.get(c(orgB, '/companies'));
    expect(crossOrg.status).toBe(403);
    expect(crossOrg.body.error).toBe('forbidden_scope');
  });
});

describe('crm org surface — tasks + activities (Phase 2)', () => {
  it('tasks CRUD + status; activities are append-only newest-first; links validated', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const deal = (await owner.post(c(orgId, '/deals'), { title: 'D' })).body;

    // Task linked to the deal.
    const task = await owner.post(c(orgId, '/tasks'), { title: 'Follow up', dealId: deal.dealId, dueDate: '2026-07-01' });
    expect(task.status, JSON.stringify(task.body)).toBe(201);
    expect(task.body.status).toBe('open');
    // Move through statuses.
    const done = await owner.patch(c(orgId, `/tasks/${encodeURIComponent(task.body.taskId)}`), { status: 'done' });
    expect(done.body.status).toBe('done');
    // Filter by deal + status.
    expect((await owner.get(c(orgId, `/tasks?dealId=${encodeURIComponent(deal.dealId)}`))).body.tasks).toHaveLength(1);
    expect((await owner.get(c(orgId, '/tasks?status=open'))).body.tasks).toHaveLength(0);
    // A foreign deal link is rejected.
    expect((await owner.post(c(orgId, '/tasks'), { title: 'x', dealId: 'deal:nope' })).status).toBe(404);
    expect((await owner.del(c(orgId, `/tasks/${encodeURIComponent(task.body.taskId)}`))).status).toBe(204);

    // Activities — append-only timeline, newest first.
    const a1 = await owner.post(c(orgId, '/activities'), { kind: 'note', body: 'first', dealId: deal.dealId });
    expect(a1.status, JSON.stringify(a1.body)).toBe(201);
    const a2 = await owner.post(c(orgId, '/activities'), { kind: 'call', body: 'second', dealId: deal.dealId });
    expect(a2.status).toBe(201);
    const list = await owner.get(c(orgId, `/activities?dealId=${encodeURIComponent(deal.dealId)}`));
    expect(list.body.activities).toHaveLength(2);
    expect(list.body.activities[0].body).toBe('second'); // newest first
    // Invalid kind → 400; there is NO update/delete route (append-only).
    expect((await owner.post(c(orgId, '/activities'), { kind: 'sms', body: 'x' })).status).toBe(400);
    expect((await owner.del(c(orgId, `/activities/${encodeURIComponent(a1.body.activityId)}`))).status).toBe(404);
  });
});

describe('crm org surface — custom fields + import (Phase 3)', () => {
  it('custom fields: required enforced, unknown rejected, type-checked', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    // Define a required string field + a number field for companies.
    expect((await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'tier', label: 'Tier', type: 'string', required: true })).status).toBe(201);
    expect((await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'employees', label: 'Employees', type: 'number' })).status).toBe(201);

    // Missing the required field → 400.
    expect((await owner.post(c(orgId, '/companies'), { name: 'NoTier' })).status).toBe(400);
    // Unknown custom field → 400.
    expect((await owner.post(c(orgId, '/companies'), { name: 'X', customFields: { tier: 'gold', bogus: 1 } })).status).toBe(400);
    // Wrong type (employees must be a number) → 400.
    expect((await owner.post(c(orgId, '/companies'), { name: 'X', customFields: { tier: 'gold', employees: 'lots' } })).status).toBe(400);
    // Valid → 201, custom fields persisted.
    const ok = await owner.post(c(orgId, '/companies'), { name: 'Acme', customFields: { tier: 'gold', employees: 250 } });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.customFields).toEqual({ tier: 'gold', employees: 250 });
  });

  it('ADR 0213 §1 — date/enum/reference field types: validation + tombstoned/cross-org refs rejected', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');

    // date
    expect((await owner.post(c(orgId, '/fields'), { entityType: 'deal', key: 'renewal', label: 'Renewal', type: 'date' })).status).toBe(201);
    expect((await owner.post(c(orgId, '/deals'), { title: 'D', customFields: { renewal: 'not-a-date' } })).status).toBe(400);
    const dealOk = await owner.post(c(orgId, '/deals'), { title: 'D', customFields: { renewal: '2026-12-31' } });
    expect(dealOk.status, JSON.stringify(dealOk.body)).toBe(201);
    expect(dealOk.body.customFields.renewal).toBe('2026-12-31');

    // enum
    expect((await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'plan', label: 'Plan', type: 'enum', options: ['starter', 'pro', 'enterprise'] })).status).toBe(201);
    expect((await owner.post(c(orgId, '/companies'), { name: 'X', customFields: { plan: 'ultra' } })).status).toBe(400);
    const companyOk = await owner.post(c(orgId, '/companies'), { name: 'X', customFields: { plan: 'pro' } });
    expect(companyOk.status, JSON.stringify(companyOk.body)).toBe(201);

    // reference (company → company): valid, dangling, cross-org, tombstoned.
    expect((await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'parent', label: 'Parent', type: 'reference', refEntityType: 'company' })).status).toBe(201);
    const parent = await owner.post(c(orgId, '/companies'), { name: 'Parent Co' });
    expect((await owner.post(c(orgId, '/companies'), { name: 'Y', customFields: { plan: 'pro', parent: 'cmp:nope' } })).status).toBe(400); // dangling
    const child = await owner.post(c(orgId, '/companies'), { name: 'Y', customFields: { plan: 'pro', parent: parent.body.companyId } });
    expect(child.status, JSON.stringify(child.body)).toBe(201);
    expect(child.body.customFields.parent).toBe(parent.body.companyId);

    // Tombstoned reference target rejected.
    const other = await owner.post(c(orgId, '/companies'), { name: 'Other' });
    const merged = await owner.post(c(orgId, `/companies/${encodeURIComponent(parent.body.companyId)}/merge`), { sourceCompanyId: other.body.companyId });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect((await owner.post(c(orgId, '/companies'), { name: 'Z', customFields: { plan: 'pro', parent: other.body.companyId } })).status).toBe(400);

    // Cross-org reference rejected (a company that exists, but in a DIFFERENT org).
    const another = await ownerWithMember('viewer');
    await another.owner.post(c(another.orgId, '/fields'), { entityType: 'company', key: 'parent', label: 'Parent', type: 'reference', refEntityType: 'company' });
    expect((await another.owner.post(c(another.orgId, '/companies'), { name: 'Foreign', customFields: { parent: parent.body.companyId } })).status).toBe(400);

    // Bad enum/reference field defs.
    expect((await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'badenum', label: 'Bad', type: 'enum', options: [] })).status).toBe(400);
    expect((await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'badref', label: 'Bad', type: 'reference', refEntityType: 'not-a-thing' })).status).toBe(400);
  });

  it('ADR 0257 seam adoption — a rollover date is now rejected; a real leap day is accepted', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    expect((await owner.post(c(orgId, '/fields'), { entityType: 'deal', key: 'renewal', label: 'Renewal', type: 'date' })).status).toBe(201);
    // Day-overflow "rollover" dates (that Date.parse silently rolls to the next month) are now
    // rejected at write time by the shared seam's strict round-trip check — the ONE deliberate
    // behavior delta of the seam adoption (write-time only; stored rows are never re-validated).
    expect((await owner.post(c(orgId, '/deals'), { title: 'D', customFields: { renewal: '2023-02-30' } })).status).toBe(400);
    expect((await owner.post(c(orgId, '/deals'), { title: 'D', customFields: { renewal: '2023-04-31' } })).status).toBe(400);
    // A real leap day still validates.
    const leap = await owner.post(c(orgId, '/deals'), { title: 'D', customFields: { renewal: '2024-02-29' } });
    expect(leap.status, JSON.stringify(leap.body)).toBe(201);
    expect(leap.body.customFields.renewal).toBe('2024-02-29');
  });

  it('ADR 0257 seam adoption — a string custom field is bounded by refusal, never cut, and refuses a secret', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    expect((await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'note', label: 'Note', type: 'string' })).status).toBe(201);
    // ADR 1367 D1 — 120 characters are stored whole; one more is refused, naming the field
    // and the limit, and nothing is stored: a value is never cut without a word. Short
    // words, not a 40+-char run, so no secret rule can be what answers.
    const whole = `${'word '.repeat(23)}ended`; // 120 characters
    const over = await owner.post(c(orgId, '/companies'), { name: 'Bounded', customFields: { note: `${whole}s` } });
    expect([over.status, over.body.error], JSON.stringify(over.body)).toEqual([400, 'validation_error']);
    expect((over.body as unknown as { details?: unknown }).details).toMatchObject({ reason: 'value_too_long', key: 'note', limit: 120, length: 121 });
    expect((await owner.get(c(orgId, '/companies'))).body.companies).toEqual([]);
    const full = await owner.post(c(orgId, '/companies'), { name: 'Bounded', customFields: { note: whole } });
    expect(full.status, JSON.stringify(full.body)).toBe(201);
    expect(full.body.customFields.note, 'kept whole at the limit').toBe(whole);
    // Content lane (custom field VALUES are served on the public storefront): a
    // pasted credential is a typed refusal and nothing is stored, never a silent
    // rewrite; a long opaque run (a hash) is kept byte for byte.
    const secret = await owner.post(c(orgId, '/companies'), { name: 'Scrubbed', customFields: { note: 'key sk-live1234567890abcd here' } });
    expect(secret.status, JSON.stringify(secret.body)).toBe(400);
    expect(JSON.stringify(secret.body)).toContain('secret_shaped');
    expect(JSON.stringify(secret.body)).not.toContain('sk-live1234567890abcd');
    const hash = 'sha 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
    const kept = await owner.post(c(orgId, '/companies'), { name: 'Hash', customFields: { note: hash } });
    expect(kept.status, JSON.stringify(kept.body)).toBe(201);
    expect(kept.body.customFields.note).toBe(hash);
  });

  it('import: dedup by key, column mapping, per-row errors', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    // Company import with name dedup.
    const imp = await owner.post(c(orgId, '/import'), {
      entityType: 'company',
      dedupeBy: 'name',
      rows: [{ name: 'Alpha' }, { name: 'Beta' }, { name: 'Alpha' }, { notname: 'x' }],
    });
    expect(imp.status, JSON.stringify(imp.body)).toBe(200);
    expect(imp.body.created).toBe(2); // Alpha, Beta
    expect(imp.body.skipped).toBe(1); // duplicate Alpha
    expect(imp.body.errors).toHaveLength(1); // the row with no name
    expect((await owner.get(c(orgId, '/companies'))).body.companies).toHaveLength(2);

    // Column mapping (source column → target field).
    const mapped = await owner.post(c(orgId, '/import'), { entityType: 'company', mapping: { Org: 'name' }, rows: [{ Org: 'Gamma' }] });
    expect(mapped.body.created).toBe(1);
    expect((await owner.get(c(orgId, '/companies?q=gamma'))).body.companies).toHaveLength(1);
  });
});

// Campaign Studio CRM-05 (part) — a stage's outcome is set, not guessed from its name.
// Sabotage (run, each red): the set outcome ignored in favour of the name; the name
// read even when an outcome is set to open; a rename dropping a set outcome; an unknown
// outcome accepted; the read not carrying the outcome in force; saving an outcome
// re-statusing deals already on the stage; create dropping the outcome.
describe('crm org surface — a stage says what it means (CRM-05)', () => {
  const pipePath = (orgId: string, id: string): string => c(orgId, `/pipelines/${encodeURIComponent(id)}`);
  const dealPath = (orgId: string, id: string): string => c(orgId, `/deals/${encodeURIComponent(id)}`);

  it('the read carries the outcome in force for every stage, guessed only where none is set', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pipeline = (await owner.get(c(orgId, '/pipelines'))).body.pipelines[0];
    expect(pipeline.stages.map((s) => [s.name, s.outcome])).toEqual([['New', 'open'], ['Qualified', 'open'], ['Proposal', 'open'], ['Won', 'won'], ['Lost', 'lost']]);
  });

  it('a renamed, non-English stage keeps the meaning a person set, and a set "open" beats a name that says won', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const made = await owner.post(c(orgId, '/pipelines'), { name: 'Ventes', stages: [
      { name: 'Nouveau', probability: 10 },
      { name: 'Gagné', probability: 100, outcome: 'won' },
      { name: 'Perdu', probability: 0, outcome: 'lost' },
      { name: 'Won back later', probability: 40, outcome: 'open' },
    ] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body.stages.map((s) => s.outcome)).toEqual(['open', 'won', 'lost', 'open']);
    const [nouveau, gagne, perdu, wonBack] = made.body.stages;
    const deal = await owner.post(c(orgId, '/deals'), { title: 'Affaire', pipelineId: made.body.pipelineId });
    expect(deal.body.status).toBe('open');
    const move = async (stageId: string): Promise<string> => (await owner.patch(dealPath(orgId, deal.body.dealId), { stageId })).body.status;
    expect(await move(gagne!.stageId)).toBe('won');
    expect(await move(perdu!.stageId)).toBe('lost');
    // The name contains "won"; a person said the stage is still open.
    expect(await move(wonBack!.stageId)).toBe('open');
    expect(await move(nouveau!.stageId)).toBe('open');
    // A deal created straight onto a won stage is won.
    expect((await owner.post(c(orgId, '/deals'), { title: 'Directe', pipelineId: made.body.pipelineId, stageId: gagne!.stageId })).body.status).toBe('won');
  });

  it('a patch that only renames keeps a set outcome; setting one does not re-status deals already there', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pipeline = (await owner.get(c(orgId, '/pipelines'))).body.pipelines[0];
    const deal = await owner.post(c(orgId, '/deals'), { title: 'Sitting' }); // on "New", open
    // Say "New" means won. The deal sitting on it is untouched.
    const set = await owner.patch(pipePath(orgId, pipeline.pipelineId), { stages: pipeline.stages.map((s, i) => ({ stageId: s.stageId, name: s.name, probability: s.probability, ...(i === 0 ? { outcome: 'won' } : {}) })) });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.stages[0]!.outcome).toBe('won');
    expect((await owner.get(dealPath(orgId, deal.body.dealId))).body.status).toBe('open');
    // A caller that knows nothing of outcomes renames the stage: the set outcome stays.
    const renamed = await owner.patch(pipePath(orgId, pipeline.pipelineId), { stages: pipeline.stages.map((s, i) => ({ stageId: s.stageId, name: i === 0 ? 'Intake' : s.name, probability: s.probability })) });
    expect(renamed.body.stages[0]).toMatchObject({ name: 'Intake', outcome: 'won' });
    // Renaming "Won" (never set) to a word that says nothing makes it open again: that
    // is the old behaviour, and why the screen now sends the outcome with every save.
    const drift = await owner.patch(pipePath(orgId, pipeline.pipelineId), { stages: renamed.body.stages.map((s) => ({ stageId: s.stageId, name: s.name === 'Won' ? 'Signé' : s.name, probability: s.probability })) });
    expect(drift.body.stages.find((s) => s.name === 'Signé')!.outcome).toBe('open');
    // A deal moved onto the stage a person set takes its meaning.
    const second = await owner.post(c(orgId, '/deals'), { title: 'Mover', stageId: pipeline.stages[1]!.stageId });
    expect((await owner.patch(dealPath(orgId, second.body.dealId), { stageId: pipeline.stages[0]!.stageId })).body.status).toBe('won');
    // A set outcome can be changed: the stage is set back to open, and the next deal moved there stays open.
    const reopened = await owner.patch(pipePath(orgId, pipeline.pipelineId), { stages: drift.body.stages.map((s, i) => ({ stageId: s.stageId, name: s.name, probability: s.probability, ...(i === 0 ? { outcome: 'open' } : {}) })) });
    expect(reopened.body.stages[0]!.outcome).toBe('open');
    const third = await owner.post(c(orgId, '/deals'), { title: 'Later', stageId: pipeline.stages[1]!.stageId });
    expect((await owner.patch(dealPath(orgId, third.body.dealId), { stageId: pipeline.stages[0]!.stageId })).body.status).toBe('open');
  });

  it('an outcome that is not one of the three is refused, on create and on update', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pipeline = (await owner.get(c(orgId, '/pipelines'))).body.pipelines[0];
    for (const bad of ['closed', 'WON', 7, true, '']) {
      expect((await owner.post(c(orgId, '/pipelines'), { name: 'P', stages: [{ name: 'S', outcome: bad }] })).status, String(bad)).toBe(400);
      expect((await owner.patch(pipePath(orgId, pipeline.pipelineId), { stages: pipeline.stages.map((s) => ({ stageId: s.stageId, name: s.name, probability: s.probability, outcome: bad })) })).status, String(bad)).toBe(400);
    }
    // Nothing was changed by the refused writes.
    expect((await owner.get(c(orgId, '/pipelines'))).body.pipelines).toHaveLength(1);
  });
});

describe('crm org surface — followup hardening', () => {
  it('refuses removing a pipeline stage that deals sit on (409), allows it once moved', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    const pipeline = (await owner.get(c(orgId, '/pipelines'))).body.pipelines[0];
    const deal = (await owner.post(c(orgId, '/deals'), { title: 'D' })).body; // on stage[0]
    expect(deal.stageId).toBe(pipeline.stages[0].stageId);

    // Drop stage[0] (which the deal sits on) → 409, no orphaning.
    const keepWithoutFirst = pipeline.stages.slice(1).map((s: { stageId: string; name: string; probability: number }) => ({ stageId: s.stageId, name: s.name, probability: s.probability }));
    const refused = await owner.patch(c(orgId, `/pipelines/${encodeURIComponent(pipeline.pipelineId)}`), { stages: keepWithoutFirst });
    expect(refused.status).toBe(409);

    // Move the deal off stage[0], then the drop is allowed.
    await owner.patch(c(orgId, `/deals/${encodeURIComponent(deal.dealId)}`), { stageId: pipeline.stages[1].stageId });
    const ok = await owner.patch(c(orgId, `/pipelines/${encodeURIComponent(pipeline.pipelineId)}`), { stages: keepWithoutFirst });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.stages).toHaveLength(4);
  });

  it('persists falsy custom-field values (number 0, boolean false)', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'count', label: 'Count', type: 'number' });
    await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'active', label: 'Active', type: 'boolean' });
    const co = await owner.post(c(orgId, '/companies'), { name: 'Zero', customFields: { count: 0, active: false } });
    expect(co.status, JSON.stringify(co.body)).toBe(201);
    expect(co.body.customFields).toEqual({ count: 0, active: false }); // not dropped as falsy
  });

  it('import honors a required custom field (rows without it become per-row errors)', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'tier', label: 'Tier', type: 'string', required: true });
    const imp = await owner.post(c(orgId, '/import'), { entityType: 'company', rows: [{ name: 'A' }, { name: 'B', customFields: { tier: 'gold' } }] });
    expect(imp.status).toBe(200);
    expect(imp.body.created).toBe(1); // only the row with tier
    expect(imp.body.errors).toHaveLength(1); // the row missing the required field
  });

  // CRMGAP-6: the field-def resolution + entity-cap count are now hoisted OUT
  // of the per-row loop (read once, not once per row) — this pins that a
  // larger batch still enforces per-row required-field validation, type
  // validation, and dedup EXACTLY like the single-row path, so the hoist is a
  // performance change only, never a correctness one.
  it('import: a 200-row batch still validates required/typed custom fields + dedup per row', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('viewer');
    await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'tier', label: 'Tier', type: 'string', required: true });
    await owner.post(c(orgId, '/fields'), { entityType: 'company', key: 'employees', label: 'Employees', type: 'number' });

    const rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 200; i++) {
      if (i % 20 === 0) {
        // Every 20th row is missing the required `tier` field → per-row error.
        rows.push({ name: `NoTier-${i}` });
      } else if (i % 20 === 1) {
        // Every 20th+1 row has a WRONG-typed custom field → per-row error.
        rows.push({ name: `BadType-${i}`, customFields: { tier: 'gold', employees: 'lots' } });
      } else if (i % 20 === 2) {
        // A duplicate name (dedup exercised across a large seen-set).
        rows.push({ name: `NoTier-0`, customFields: { tier: 'gold' } });
      } else {
        rows.push({ name: `Company-${i}`, customFields: { tier: 'gold', employees: i } });
      }
    }
    const imp = await owner.post(c(orgId, '/import'), { entityType: 'company', dedupeBy: 'name', rows });
    expect(imp.status, JSON.stringify(imp.body)).toBe(200);
    // 10 missing-tier + 10 bad-type = 20 errors; 10 duplicate `NoTier-0` names
    // (i%20==2) = 10 skipped (the dedup check runs BEFORE field validation, so
    // the i=0 row's name is already in the seen-set by the time its own
    // missing-tier error is raised — it counts as an error, not a skip).
    expect(imp.body.errors.length).toBe(20);
    expect(imp.body.skipped).toBe(10);
    expect(imp.body.created).toBe(200 - 20 - 10);
    const list = await owner.get(c(orgId, '/companies'));
    expect(list.body.companies).toHaveLength(imp.body.created);
    for (const co of list.body.companies) {
      expect(co.customFields.tier).toBe('gold');
    }
  });
});

// ── ADR 1256 P1 — contacts per client. A contact belongs to one client (or to none,
//    and then only a workspace admin sees it). Every workspace contact route reads
//    through `contactVisibility.ts`; these cases drive the routes as an admin, a
//    client editor and a client viewer. ─────────────────────────────────────────
interface ContactRow { contactId: string; orgId?: string; name: string; tenantId?: string }
interface ContactList { contacts: ContactRow[] }
interface ContactAccess { canAssign: boolean; canAddUnassigned: boolean; clients: Array<{ orgId: string; name: string }>; writableClients?: string[] }

describe('crm contacts per client (ADR 1256 P1)', () => {
  it('a client member sees only that client\'s contacts; an admin sees all, including not assigned', async () => {
    await enableCrm('on');
    const { owner, member, orgId } = await ownerWithMember('editor');
    const orgB = (await owner.post('/host/openwop-app/orgs', { name: 'Bravo' })).body.orgId;
    const inA = await owner.post('/host/openwop-app/crm/contacts', { name: 'Ann A', orgId });
    expect(inA.status, JSON.stringify(inA.body)).toBe(201);
    expect((inA.body as unknown as ContactRow).orgId).toBe(orgId);
    const inB = await owner.post('/host/openwop-app/crm/contacts', { name: 'Bob B', orgId: orgB });
    expect(inB.status).toBe(201);
    const none = await owner.post('/host/openwop-app/crm/contacts', { name: 'Nia None' });
    expect(none.status, JSON.stringify(none.body)).toBe(201);
    expect((none.body as unknown as ContactRow).orgId).toBeUndefined();

    const adminList = (await owner.get('/host/openwop-app/crm/contacts')).body as unknown as ContactList;
    const adminAccess = (await owner.get('/host/openwop-app/crm/contacts/access')).body as unknown as ContactAccess;
    expect(adminAccess.canAssign).toBe(true);
    expect(adminAccess.writableClients).toBeUndefined();
    expect(adminAccess.clients.map((c) => c.orgId).sort()).toEqual([orgId, orgB].sort());
    expect(adminList.contacts.map((c) => c.name).sort()).toEqual(['Ann A', 'Bob B', 'Nia None']);

    const memberList = (await member.get('/host/openwop-app/crm/contacts')).body as unknown as ContactList;
    // A member is told only about the clients they can read.
    expect((await member.get('/host/openwop-app/crm/contacts/access')).body as unknown as ContactAccess).toEqual({ canAssign: false, canAddUnassigned: false, clients: [{ orgId, name: 'Acme' }], writableClients: [orgId] });
    expect(memberList.contacts.map((c) => c.name)).toEqual(['Ann A']);

    // By id: another client's contact and a not-assigned one are "not found", read or write.
    for (const id of [inB.body.contactId, none.body.contactId]) {
      expect((await member.get(`/host/openwop-app/crm/contacts/${encodeURIComponent(id)}`)).status).toBe(404);
      expect((await member.patch(`/host/openwop-app/crm/contacts/${encodeURIComponent(id)}`, { name: 'x' })).status).toBe(404);
      expect((await member.del(`/host/openwop-app/crm/contacts/${encodeURIComponent(id)}`)).status).toBe(404);
      expect((await member.post(`/host/openwop-app/crm/contacts/${encodeURIComponent(id)}/identifiers`, { type: 'phone', value: '+15550100' })).status).toBe(404);
    }
    const own = await member.get(`/host/openwop-app/crm/contacts/${encodeURIComponent(inA.body.contactId)}`);
    expect(own.status).toBe(200);
    expect((await member.patch(`/host/openwop-app/crm/contacts/${encodeURIComponent(inA.body.contactId)}`, { company: 'Acme' })).status).toBe(200);

    // The CSV export carries the client and only what the caller can see.
    const csv = await fetch(`${BASE}/host/openwop-app/crm/export?entityType=contacts`, { headers: { cookie: member.snapshot() } });
    const text = await csv.text();
    expect(text.split('\n')[0]).toContain('orgId');
    expect(text).toContain('Ann A');
    expect(text).not.toContain('Bob B');
    expect(text).not.toContain('Nia None');
  });

  it('a member must name one of their clients on create; only an admin may add a contact with no client', async () => {
    await enableCrm('on');
    const { owner, member, orgId } = await ownerWithMember('editor');
    const orgB = (await owner.post('/host/openwop-app/orgs', { name: 'Bravo' })).body.orgId;
    const noClient = await member.post('/host/openwop-app/crm/contacts', { name: 'Loose' });
    expect(noClient.status).toBe(403);
    expect((noClient.body as unknown as { details?: { reason?: string } }).details?.reason).toBe('client_required');
    expect((await member.post('/host/openwop-app/crm/contacts', { name: 'Elsewhere', orgId: orgB })).status).toBe(404);
    const ok = await member.post('/host/openwop-app/crm/contacts', { name: 'Mine', orgId });
    expect(ok.status).toBe(201);
    expect((ok.body as unknown as ContactRow).orgId).toBe(orgId);
    // An admin naming something that is not a client of this workspace gets a 404, not a stray contact.
    expect((await owner.post('/host/openwop-app/crm/contacts', { name: 'Ghost', orgId: 'org:not-here' })).status).toBe(404);
    const names = ((await owner.get('/host/openwop-app/crm/contacts')).body as unknown as ContactList).contacts.map((c) => c.name);
    expect(names).not.toContain('Ghost');
    expect(names).not.toContain('Loose');
  });

  it('a client viewer reads that client\'s contacts and cannot change them', async () => {
    await enableCrm('on');
    const { owner, member, orgId } = await ownerWithMember('viewer');
    const c = await owner.post('/host/openwop-app/crm/contacts', { name: 'Vic', orgId });
    const id = encodeURIComponent(c.body.contactId);
    expect((await member.get(`/host/openwop-app/crm/contacts/${id}`)).status).toBe(200);
    expect(((await member.get('/host/openwop-app/crm/contacts')).body as unknown as ContactList).contacts.map((x) => x.name)).toEqual(['Vic']);
    expect((await member.patch(`/host/openwop-app/crm/contacts/${id}`, { company: 'x' })).status).toBe(403);
  });

  it('only an admin assigns; assigning moves a contact into view, and merging across clients is refused', async () => {
    await enableCrm('on');
    const { owner, member, orgId } = await ownerWithMember('editor');
    const orgB = (await owner.post('/host/openwop-app/orgs', { name: 'Bravo' })).body.orgId;
    const loose = await owner.post('/host/openwop-app/crm/contacts', { name: 'Lou', email: uniqEmail('lou') });
    const inB = await owner.post('/host/openwop-app/crm/contacts', { name: 'Bea', orgId: orgB });

    const refused = await member.post('/host/openwop-app/crm/contacts/assign', { contactIds: [loose.body.contactId], orgId });
    expect(refused.status).toBe(403);
    expect(((await member.get('/host/openwop-app/crm/contacts')).body as unknown as ContactList).contacts).toEqual([]);

    const assigned = await owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [loose.body.contactId, inB.body.contactId, 'crm:missing'], orgId });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(200);
    const results = (assigned.body as unknown as { results: Array<{ contactId: string; outcome: string; from?: string }> }).results;
    expect(results).toEqual([
      { contactId: loose.body.contactId, outcome: 'assigned' },
      { contactId: inB.body.contactId, outcome: 'moved', from: orgB },
      { contactId: 'crm:missing', outcome: 'not_found' },
    ]);
    const again = await owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [loose.body.contactId], orgId });
    expect((again.body as unknown as { results: Array<{ outcome: string }> }).results[0]!.outcome).toBe('unchanged');
    expect(((await member.get('/host/openwop-app/crm/contacts')).body as unknown as ContactList).contacts.map((x) => x.name).sort()).toEqual(['Bea', 'Lou']);
    expect((await owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [], orgId })).status).toBe(400);
    expect((await owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [loose.body.contactId], orgId: 'org:not-here' })).status).toBe(404);

    // Merge: two clients' contacts never merge, even for an admin.
    const other = await owner.post('/host/openwop-app/crm/contacts', { name: 'Ola', orgId: orgB });
    const merge = await owner.post(`/host/openwop-app/crm/contacts/${encodeURIComponent(loose.body.contactId)}/merge`, { sourceContactId: other.body.contactId });
    expect(merge.status).toBe(409);
    expect((merge.body as unknown as { details?: { reason?: string } }).details?.reason).toBe('contacts_in_different_clients');
    // …and a member cannot merge a contact they cannot see into one they can.
    const hidden = await owner.post('/host/openwop-app/crm/contacts', { name: 'Hid' });
    expect((await member.post(`/host/openwop-app/crm/contacts/${encodeURIComponent(loose.body.contactId)}/merge`, { sourceContactId: hidden.body.contactId })).status).toBe(404);
  });

  it('convert: a not-assigned contact joins the client it converts into; another client\'s contact is refused', async () => {
    await enableCrm('on');
    const { owner, orgId } = await ownerWithMember('editor');
    const orgB = (await owner.post('/host/openwop-app/orgs', { name: 'Bravo' })).body.orgId;
    const loose = await owner.post('/host/openwop-app/crm/contacts', { name: 'Cora', email: uniqEmail('cora') });
    const conv = await owner.post(`/host/openwop-app/crm/contacts/${encodeURIComponent(loose.body.contactId)}/convert`, { orgId, companyName: 'Cora Co' });
    expect(conv.status, JSON.stringify(conv.body)).toBe(200);
    const after = (await owner.get(`/host/openwop-app/crm/contacts/${encodeURIComponent(loose.body.contactId)}`)).body as unknown as ContactRow;
    expect(after.orgId).toBe(orgId);
    const inB = await owner.post('/host/openwop-app/crm/contacts', { name: 'Bo', orgId: orgB });
    const cross = await owner.post(`/host/openwop-app/crm/contacts/${encodeURIComponent(inB.body.contactId)}/convert`, { orgId, companyName: 'Bo Co' });
    expect(cross.status).toBe(409);
    expect((cross.body as unknown as { details?: { reason?: string } }).details?.reason).toBe('contact_in_other_client');
  });

  it('segment members and counts include only the contacts the caller can see', async () => {
    await enableCrm('on');
    const { owner, member, orgId } = await ownerWithMember('editor');
    await owner.post('/host/openwop-app/crm/contacts', { name: 'Sam', orgId, stage: 'qualified' });
    await owner.post('/host/openwop-app/crm/contacts', { name: 'Sid', stage: 'qualified' });
    const seg = await owner.post('/host/openwop-app/crm/segments', { name: 'Qualified', filters: [{ field: 'stage', op: 'eq', value: 'qualified' }] });
    expect(seg.status, JSON.stringify(seg.body)).toBe(201);
    const sid = encodeURIComponent((seg.body as unknown as { segmentId: string }).segmentId);
    const sizeOf = async (c: Client): Promise<number> => ((await c.get(`/host/openwop-app/crm/segments/${sid}/estimate`)).body as unknown as { size: number }).size;
    expect(await sizeOf(owner)).toBe(2);
    expect(await sizeOf(member)).toBe(1);
    const members = (await member.get(`/host/openwop-app/crm/segments/${sid}/members`)).body as unknown as { members: ContactRow[] };
    expect(members.members.map((m) => m.name)).toEqual(['Sam']);
    const insights = (await member.get(`/host/openwop-app/crm/segments/${sid}/insights`)).body as unknown as { size: number };
    expect(insights.size).toBe(1);
  });

  it('changing needs write on THAT client: editor on one client and viewer on another can change only the first', async () => {
    await enableCrm('on');
    const { owner, member, memberId, orgId } = await ownerWithMember('viewer');
    const orgB = (await owner.post('/host/openwop-app/orgs', { name: 'Bravo' })).body.orgId;
    const addB = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgB)}/members`, { displayName: 'M', subject: memberId, roles: ['editor'] });
    expect(addB.status, JSON.stringify(addB.body)).toBe(201);
    const readOnly = await owner.post('/host/openwop-app/crm/contacts', { name: 'Rae', orgId });
    const editable = await owner.post('/host/openwop-app/crm/contacts', { name: 'Eve', orgId: orgB });
    expect((await member.get(`/host/openwop-app/crm/contacts/${encodeURIComponent(readOnly.body.contactId)}`)).status).toBe(200);
    expect((await member.patch(`/host/openwop-app/crm/contacts/${encodeURIComponent(readOnly.body.contactId)}`, { company: 'x' })).status, 'viewer on this client').toBe(403);
    expect((await member.patch(`/host/openwop-app/crm/contacts/${encodeURIComponent(editable.body.contactId)}`, { company: 'x' })).status, 'editor on this client').toBe(200);
  });

  it('a developer key sees what its creator sees, and every spelling of a person counts', async () => {
    await enableCrm('on');
    const { owner, memberId, orgId } = await ownerWithMember('editor');
    const tenantId = ((await owner.post('/host/openwop-app/crm/contacts', { name: 'Tia', orgId })).body as unknown as ContactRow).tenantId!;
    expect(tenantId).toBeTruthy();
    const keyReq = { tenantId, principal: { tenants: [tenantId], auth: { kind: 'api-key', issuer: memberId } } } as unknown as Request;
    const viaKey = await contactViewerForRequest(keyReq);
    expect(viaKey.all, 'a key is not a pass to every contact').toBe(false);
    expect([...viaKey.readable]).toEqual([orgId]);
    // The membership is keyed on one spelling; another spelling of the same person is also passed.
    const both = await contactViewer(tenantId, [memberId, 'oidc:another-spelling']);
    expect([...both.readable]).toEqual([orgId]);
    expect([...(await contactViewer(tenantId, ['oidc:another-spelling'])).readable]).toEqual([]);
  });

  it('assigning never reaches another workspace\'s contact, and the workspace itself is not a client', async () => {
    await enableCrm('on');
    const a = await ownerWithMember('editor');
    const b = await ownerWithMember('editor');
    const theirs = await b.owner.post('/host/openwop-app/crm/contacts', { name: 'Theirs' });
    const tried = await a.owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [theirs.body.contactId], orgId: a.orgId });
    expect((tried.body as unknown as { results: Array<{ outcome: string }> }).results[0]!.outcome).toBe('not_found');
    expect(((await b.owner.get(`/host/openwop-app/crm/contacts/${encodeURIComponent(theirs.body.contactId)}`)).body as unknown as ContactRow).orgId).toBeUndefined();
    const mine = await a.owner.post('/host/openwop-app/crm/contacts', { name: 'Mine' });
    const root = (mine.body as unknown as ContactRow).tenantId!;
    expect((await a.owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [mine.body.contactId], orgId: root })).status).toBe(404);
  });
});

// ADR 1256 P3 — the email claim and the identifier index are per client: one person is one
// contact per client, the not-assigned contacts are a namespace of their own, and the
// lookups that belong to the person (erasure, the send guard, inbound STOP) read them all.
describe('crm contacts per client — one contact per address per client (ADR 1256 P3)', () => {
  const contacts = '/host/openwop-app/crm/contacts';
  const reasonOf = (b: unknown): string | undefined => (b as { details?: { reason?: string } }).details?.reason;
  async function setup(): Promise<{ owner: Client; member: Client; orgId: string; orgB: string; tenantId: string }> {
    await enableCrm('on');
    const { owner, member, orgId } = await ownerWithMember('editor');
    const orgB = (await owner.post('/host/openwop-app/orgs', { name: 'Bravo' })).body.orgId;
    const probe = await owner.post(contacts, { name: 'Probe' });
    return { owner, member, orgId, orgB, tenantId: (probe.body as unknown as ContactRow).tenantId! };
  }

  it('the same address is a contact in each client and once not assigned; a second in one client is a 409 naming the first', async () => {
    const { owner, member, orgId, orgB, tenantId } = await setup();
    const email = uniqEmail('same');
    const none = await owner.post(contacts, { name: 'Sam None', email });
    const inA = await owner.post(contacts, { name: 'Sam A', email, orgId });
    const inB = await owner.post(contacts, { name: 'Sam B', email: email.toUpperCase(), orgId: orgB });
    for (const r of [none, inA, inB]) expect(r.status, JSON.stringify(r.body)).toBe(201);
    const again = await member.post(contacts, { name: 'Sam A2', email, orgId });
    expect([again.status, (again.body as unknown as { details?: { field?: string } }).details?.field]).toEqual([409, 'email']);
    expect((await owner.post(contacts, { name: 'Sam None 2', email })).status, 'and once not assigned').toBe(409);
    // Each namespace holds its own claim and index entry.
    expect((await getContactKeyClaim(tenantId, email, orgId))?.contactId).toBe(inA.body.contactId);
    expect((await getContactKeyClaim(tenantId, email, orgB))?.contactId).toBe(inB.body.contactId);
    expect((await getContactKeyClaim(tenantId, email))?.contactId).toBe(none.body.contactId);
    expect(await resolveContactIdByIdentifier(tenantId, 'email', email, { orgId: orgB })).toBe(inB.body.contactId);
    // The person across the workspace: every client's, the not-assigned one first. A longer
    // address that starts with this one is not this person.
    await owner.post(contacts, { name: 'Longer', email: `${email}.uk`, orgId });
    const all = await resolveContactIdsByIdentifier(tenantId, 'email', email);
    expect(all[0]).toBe(none.body.contactId);
    expect([...all].sort()).toEqual([none.body.contactId, inA.body.contactId, inB.body.contactId].sort());
    // A capture under a client finds that client's contact, never another's.
    expect((await ensureContact({ tenantId, orgId: orgB, email, actor: 'public:form' }))?.contactId).toBe(inB.body.contactId);
    expect((await findContactByEmail(tenantId, email, {}))?.contactId).toBe(none.body.contactId);
    // A member of A sees A's contact only.
    expect(((await member.get(contacts)).body as unknown as ContactList).contacts.map((c) => c.name).sort()).toEqual(['Longer', 'Sam A']);
  });

  it('assign takes the claim and the index along; a contact the client already has at that address is a conflict, and nothing changes', async () => {
    const { owner, orgId, tenantId } = await setup();
    const taken = uniqEmail('taken');
    const clients = await owner.post(contacts, { name: 'Already in A', email: taken, orgId });
    const loose = await owner.post(contacts, { name: 'Loose', email: taken });
    const free = uniqEmail('free');
    const moving = await owner.post(contacts, { name: 'Moving', email: free });
    await owner.post(`${contacts}/${encodeURIComponent(moving.body.contactId)}/identifiers`, { type: 'phone', value: '+15550107777' });
    const res = await owner.post(`${contacts}/assign`, { contactIds: [loose.body.contactId, moving.body.contactId], orgId });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as unknown as { results: unknown[] }).results).toEqual([
      { contactId: loose.body.contactId, outcome: 'conflict', existingContactId: clients.body.contactId },
      { contactId: moving.body.contactId, outcome: 'assigned' },
    ]);
    // The conflict changed nothing: still not assigned, still holding its own claim.
    expect(((await owner.get(`${contacts}/${encodeURIComponent(loose.body.contactId)}`)).body as unknown as ContactRow).orgId).toBeUndefined();
    expect((await getContactKeyClaim(tenantId, taken))?.contactId).toBe(loose.body.contactId);
    expect((await getContactKeyClaim(tenantId, taken, orgId))?.contactId).toBe(clients.body.contactId);
    // The move: every key is now in the client's namespace, and the old ones are free.
    expect((await getContactKeyClaim(tenantId, free, orgId))?.contactId).toBe(moving.body.contactId);
    expect(await getContactKeyClaim(tenantId, free)).toBeNull();
    expect(await resolveContactIdByIdentifier(tenantId, 'email', free, { orgId })).toBe(moving.body.contactId);
    expect(await resolveContactIdByIdentifier(tenantId, 'phone', '+15550107777', { orgId })).toBe(moving.body.contactId);
    expect(await resolveContactIdByIdentifier(tenantId, 'email', free, {})).toBeNull();
    expect(await resolveContactIdByIdentifier(tenantId, 'phone', '+15550107777', {})).toBeNull();
    expect((await owner.post(contacts, { name: 'New loose', email: free })).status, 'the not-assigned address is free again').toBe(201);
  });

  it('an admin may merge a not-assigned contact into a client\'s contact; the reverse, two clients and a member are refused', async () => {
    const { owner, member, orgId, orgB, tenantId } = await setup();
    const email = uniqEmail('pair');
    const inA = await owner.post(contacts, { name: 'Pat A', email, orgId });
    const loose = await owner.post(contacts, { name: 'Pat', email });
    const inB = await owner.post(contacts, { name: 'Pat B', email, orgId: orgB });
    const merge = (survivor: string, source: string, who = owner) => who.post(`${contacts}/${encodeURIComponent(survivor)}/merge`, { sourceContactId: source });
    expect((await merge(inA.body.contactId, loose.body.contactId, member)).status, 'a member cannot reach the not-assigned one').toBe(404);
    const reverse = await merge(loose.body.contactId, inA.body.contactId);
    expect([reverse.status, reasonOf(reverse.body)]).toEqual([409, 'contacts_in_different_clients']);
    const across = await merge(inB.body.contactId, inA.body.contactId);
    expect([across.status, reasonOf(across.body)]).toEqual([409, 'contacts_in_different_clients']);
    const proposal = await owner.post(`${contacts}/${encodeURIComponent(loose.body.contactId)}/merge-proposal`, { sourceContactId: inA.body.contactId });
    expect(proposal.status, 'nor proposed').toBe(409);
    const ok = await merge(inA.body.contactId, loose.body.contactId);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    // The not-assigned claim and index entry are released; the client's stand.
    expect(await getContactKeyClaim(tenantId, email)).toBeNull();
    expect((await getContactKeyClaim(tenantId, email, orgId))?.contactId).toBe(inA.body.contactId);
    expect(await resolveContactIdByIdentifier(tenantId, 'email', email, {})).toBeNull();
    expect([...await resolveContactIdsByIdentifier(tenantId, 'email', email)].sort()).toEqual([inA.body.contactId, inB.body.contactId].sort());
  });

  it('CDP: an identifier held in several clients the caller can see is a 409 naming them; orgId picks one; a member sees only theirs', async () => {
    const { owner, member, orgId, orgB, tenantId } = await setup();
    const email = uniqEmail('cdp');
    const inA = await owner.post(contacts, { name: 'Cy A', email, orgId });
    const inB = await owner.post(contacts, { name: 'Cy B', email, orgId: orgB });
    const path = (q: string): string => `/host/openwop-app/cdp/identity/resolve?type=email&value=${encodeURIComponent(email)}${q}`;
    const cdp = getToggleDefault('cdp');
    if (cdp) await saveConfig({ ...cdp, status: 'on' }, 'test');
    const both = await owner.get(path(''));
    expect([both.status, reasonOf(both.body)]).toEqual([409, 'identity_in_several_clients']);
    expect([...((both.body as unknown as { details: { orgIds: string[] } }).details.orgIds)].sort()).toEqual([orgId, orgB].sort());
    const picked = await owner.get(path(`&orgId=${encodeURIComponent(orgB)}`));
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    expect((picked.body as unknown as { contact: { contactId: string } }).contact.contactId).toBe(inB.body.contactId);
    const mine = await member.get(path(''));
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect((mine.body as unknown as { contact: { contactId: string } }).contact.contactId).toBe(inA.body.contactId);
    expect((await member.get(path(`&orgId=${encodeURIComponent(orgB)}`))).status, "naming another client's does not reveal it").toBe(404);
    // The same rule through the shared helper the chat tool and the surface call.
    const viewer = { all: true, admin: true } as unknown as Parameters<typeof resolveIdentityWithAccess>[4];
    await expect(resolveIdentityWithAccess(tenantId, 'email', email, true, viewer)).rejects.toMatchObject({ httpStatus: 409 });
  });
});

describe('crm contacts per client — who a send reaches (ADR 1256 P4, Q2 decided 2026-12-20)', () => {
  /** A workspace with two clients (Alpha, Bravo), the owner's own non-client org,
   *  and five lead contacts: two in Alpha, one in Bravo, two not assigned. */
  async function agency(): Promise<{ owner: Client; tenantId: string; alpha: string; bravo: string; plain: string; userId: string }> {
    for (const id of ['crm', 'email']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
    const tenantId = `org:p4-${Date.now()}-${n++}`;
    const owner = client();
    const { userId } = await signup(owner, { tenantId });
    const plain = (await owner.post('/host/openwop-app/orgs', { name: 'Own business' })).body.orgId;
    const alpha = (await createClient({ tenantId, name: 'Alpha', createdBy: userId })).orgId;
    const bravo = (await createClient({ tenantId, name: 'Bravo', createdBy: userId })).orgId;
    const tag = n++;
    for (const [name, orgId] of [['a1', alpha], ['a2', alpha], ['b1', bravo], ['n1', undefined], ['n2', undefined]] as const) {
      await createContact({ tenantId, name, email: `${name}-${tag}@p4.test`, stage: 'lead', ...(orgId ? { orgId } : {}) });
    }
    return { owner, tenantId, alpha, bravo, plain, userId };
  }
  const local = (emails: string[]): string[] => emails.map((e) => e.split('-')[0]!).sort();

  it('a client\'s campaign reaches only its contacts and says how many not-assigned it left out; a non-client org reaches the not-assigned', async () => {
    const { owner, tenantId, alpha, plain, userId } = await agency();
    const campaignIn = async (orgId: string): Promise<string> => {
      const tpl = await createTemplate({ tenantId, orgId, name: 'Hello', subject: 'Hi', body: 'Body', createdBy: userId });
      return (await createCampaign({ tenantId, orgId, templateId: tpl.templateId, stage: 'lead', createdBy: userId })).campaignId;
    };
    const alphaCampaign = await campaignIn(alpha);
    const plainCampaign = await campaignIn(plain);

    const a = await campaignAudienceDetail(tenantId, (await getCampaign(tenantId, alpha, alphaCampaign))!);
    expect(a.reached.map((c) => c.name).sort()).toEqual(['a1', 'a2']);
    expect(a.leftOutNotAssigned).toBe(2);
    const p = await campaignAudienceDetail(tenantId, (await getCampaign(tenantId, plain, plainCampaign))!);
    expect(p.reached.map((c) => c.name).sort()).toEqual(['n1', 'n2']);
    expect(p.leftOutNotAssigned).toBe(0);

    // The email page's read is the same rule.
    const route = await owner.get(`/host/openwop-app/email/orgs/${encodeURIComponent(alpha)}/campaigns/${encodeURIComponent(alphaCampaign)}/audience`);
    expect(route.status, JSON.stringify(route.body)).toBe(200);
    expect(route.body).toEqual({ reached: 2, leftOutNotAssigned: 2 });

    // And the send itself: Bravo's and the not-assigned contacts get nothing.
    const delivered: EmailMessage[] = [];
    process.env.OPENWOP_EMAIL_LINK_BASE_URL ??= 'https://app.example'; // the unsubscribe link needs an https base
    await setEmailSender(tenantId, alpha, { senderAddress: 'sender@alpha.test', postalAddress: 'Alpha Ltd, 1 Test Street, Testville, TS 00001' }, userId);
    await sendCampaign(tenantId, alpha, alphaCampaign, { provider: { id: 'test-transport', send: async (m: EmailMessage) => { delivered.push(m); } } });
    expect(local(delivered.map((m) => m.to))).toEqual(['a1', 'a2']);

    // The approver is told the same: the estimate, and that not-assigned contacts are left out.
    const { approval } = await submitForReview(tenantId, alpha, await campaignIn(alpha), userId);
    expect(approval.emailSend?.estimatedRecipients).toBe(2);
    expect(approval.emailSend?.audienceLabel).toBe("stage: lead (this client's contacts only; 2 not-assigned contacts left out)");
  });

  it('journey fan-out and ad audience uploads follow the same rule; a journey must name its client', async () => {
    const { tenantId, alpha, plain, userId } = await agency();
    const seg = await createSegment({ tenantId, name: 'Everyone', filters: [], createdBy: userId });

    const j = await resolveSegment(tenantId, seg.segmentId, 5000, alpha);
    expect(j.total).toBe(2);
    expect(j.leftOutNotAssigned).toBe(2);
    // The workspace root (not a client): its own plus the not-assigned.
    const root = await resolveSegment(tenantId, seg.segmentId, 5000, tenantId);
    expect(root.total).toBe(2);
    expect(root.leftOutNotAssigned).toBe(0);
    // With clients in the workspace, an unnamed fan-out is refused, never workspace-wide.
    await expect(resolveSegment(tenantId, seg.segmentId)).rejects.toMatchObject({ httpStatus: 400 });

    // Ad upload: every reached contact is then judged on consent; none has it here,
    // so `consent` counts exactly the client's own contacts.
    const up = await buildAudienceUpload(tenantId, seg.segmentId, alpha);
    expect(up.excluded.notAssigned).toBe(2);
    expect(up.excluded.consent + up.excluded.consentUnreadable + up.size).toBe(2);
    const plainUp = await buildAudienceUpload(tenantId, seg.segmentId, plain);
    expect(plainUp.excluded.notAssigned).toBe(0);
    expect(plainUp.excluded.consent + plainUp.excluded.consentUnreadable + plainUp.size).toBe(2);
    // ADR 0832 D1 — an org-less upload is never tenant-wide: with clients it is refused.
    await expect(buildAudienceUpload(tenantId, seg.segmentId)).rejects.toMatchObject({ httpStatus: 400, details: { reason: 'org_required' } });
    // A build without campaign-ops has no clients: the org-less upload is the workspace's own org.
    const restore = __withoutCampaignClientDirectoryForTest();
    try {
      const rootUp = await buildAudienceUpload(tenantId, seg.segmentId);
      expect(rootUp.excluded.notAssigned, 'the root org is not a client: it reaches the not-assigned').toBe(0);
      expect(rootUp.excluded.consent + rootUp.excluded.consentUnreadable + rootUp.size, 'its own contacts and the not-assigned, no client\'s').toBe(2);
      // And Alpha, no longer known as a client, reaches the not-assigned again.
      expect((await buildAudienceUpload(tenantId, seg.segmentId, alpha)).excluded.notAssigned).toBe(0);
    } finally { restore(); }
  });
});

describe('email consent per client (ADR 1256 P5, D7)', () => {
  /** Alpha and Bravo each hold a contact for the same address; the workspace's own
   *  org sends too. Returns the unsubscribe token from a real send of `orgId`'s campaign. */
  async function sendAndGetToken(tenantId: string, orgId: string, userId: string): Promise<string> {
    process.env.OPENWOP_EMAIL_LINK_BASE_URL ??= 'https://app.example';
    const tpl = await createTemplate({ tenantId, orgId, name: 'News', subject: 'News', body: 'Hello', createdBy: userId });
    const campaignId = (await createCampaign({ tenantId, orgId, templateId: tpl.templateId, stage: 'lead', createdBy: userId })).campaignId;
    await setEmailSender(tenantId, orgId, { senderAddress: 'news@sender.test', postalAddress: 'Sender Ltd, 1 Test Street, Testville, TS 00001' }, userId);
    const delivered: EmailMessage[] = [];
    await sendCampaign(tenantId, orgId, campaignId, { provider: { id: 'test-transport', send: async (m: EmailMessage) => { delivered.push(m); } } });
    const m = /public-email\/u\/([^\s"<)]+)/.exec(delivered[0]?.body ?? '');
    expect(m, delivered[0]?.body).not.toBeNull();
    return decodeURIComponent(m![1]!);
  }
  async function twoClientsOneAddress(): Promise<{ owner: Client; tenantId: string; alpha: string; bravo: string; plain: string; userId: string; address: string; alphaContact: string; bravoContact: string }> {
    for (const id of ['crm', 'email']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
    const tenantId = `org:p5-${Date.now()}-${n++}`;
    const owner = client();
    const { userId } = await signup(owner, { tenantId });
    const plain = (await owner.post('/host/openwop-app/orgs', { name: 'Own business' })).body.orgId;
    const alpha = (await createClient({ tenantId, name: 'Alpha Bakery', createdBy: userId })).orgId;
    const bravo = (await createClient({ tenantId, name: 'Bravo', createdBy: userId })).orgId;
    const address = `pat-${n++}@p5.test`;
    const alphaContact = (await createContact({ tenantId, orgId: alpha, name: 'Pat', email: address, stage: 'lead' })).contactId;
    const bravoContact = (await createContact({ tenantId, orgId: bravo, name: 'Pat', email: address, stage: 'lead' })).contactId;
    return { owner, tenantId, alpha, bravo, plain, userId, address, alphaContact, bravoContact };
  }
  const guard = (tenantId: string, address: string, orgId?: string) =>
    consultRecipientEgressGuard({ channel: 'email', tenantId, addresses: [address], purpose: 'marketing', ...(orgId ? { orgId } : {}) });
  const unsubscribePage = async (token: string, form?: string): Promise<{ status: number; html: string }> => {
    const r = await fetch(`${BASE}/host/openwop-app/public-email/u/${encodeURIComponent(token)}`, form === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form,
    });
    return { status: r.status, html: await r.text() };
  };

  it("a client's unsubscribe link names the client and, by default, stops only that client", async () => {
    const { tenantId, alpha, bravo, plain, userId, address, alphaContact, bravoContact } = await twoClientsOneAddress();
    const token = await sendAndGetToken(tenantId, alpha, userId);

    const page = await unsubscribePage(token);
    expect(page.status).toBe(200);
    expect(page.html).toContain('Unsubscribe from Alpha Bakery');
    expect(page.html).toContain('Unsubscribe from all senders on this account');
    expect(page.html).toContain('name="scope" value="all"');

    // An RFC 8058 one-click POST carries no scope: it stops Alpha only.
    const done = await unsubscribePage(token, 'List-Unsubscribe=One-Click');
    expect(done.status).toBe(200);
    expect(done.html).toContain('You are unsubscribed from Alpha Bakery.');
    // Alpha's own suppression row, not a workspace-wide one: it holds with the consent
    // feature off (the shipped default, where consent reads are permissive).
    expect(await isSuppressed(tenantId, address)).toBe(false);
    expect(await suppressionCheck(tenantId, { channel: 'email', address, senderOrgId: alpha })).toBe('suppressed');
    expect(await suppressionCheck(tenantId, { channel: 'email', address, senderOrgId: bravo })).toBe('clear');
    expect((await getConsent(tenantId, alphaContact))?.categories['marketing.email']).toBe(false);
    expect(await getConsent(tenantId, bravoContact)).toBeNull();
    // Alpha may not mail the address again; Bravo still may.
    expect(await guard(tenantId, address, alpha)).toMatchObject({ ok: false, code: 'email_recipient_suppressed' });
    expect(await guard(tenantId, address, bravo)).toEqual({ ok: true });

    // Review of #7186 — the ad audience upload honours the same row: Alpha's upload
    // leaves the person out, Bravo's keeps them, and the workspace's own org (not a
    // client) treats any client's row as blocking.
    const ownContact = (await createContact({ tenantId, orgId: plain, name: 'Pat', email: address, stage: 'lead' })).contactId;
    expect(ownContact).toBeTruthy();
    const seg = await createSegment({ tenantId, name: 'Everyone', filters: [], createdBy: userId });
    const alphaUp = await buildAudienceUpload(tenantId, seg.segmentId, alpha);
    expect([alphaUp.size, alphaUp.excluded.suppressed]).toEqual([0, 1]);
    const bravoUp = await buildAudienceUpload(tenantId, seg.segmentId, bravo);
    expect([bravoUp.size, bravoUp.excluded.suppressed]).toEqual([1, 0]);
    const plainUp = await buildAudienceUpload(tenantId, seg.segmentId, plain);
    expect([plainUp.size, plainUp.excluded.suppressed]).toEqual([0, 1]);
  });

  // Consent is keyed by contact id, and importing a deleted contact's address makes a new one.
  it('delete a contact who said no and import the address again: still no, for the client they said it to', async () => {
    const { owner, tenantId, alpha, bravo, address, alphaContact } = await twoClientsOneAddress();
    const phone = `+1555010${String(6000 + n++)}`;
    const texter = (await createContact({ tenantId, orgId: alpha, name: 'Tex', phone, stage: 'lead' })).contactId;
    await recordConsent({ tenantId, subjectKey: alphaContact, categories: { marketing: true, 'marketing.email': false }, source: 'preference-center' });
    await recordClientChannelConsent({ tenantId, orgId: alpha, subjectKey: texter, channel: 'sms', granted: false, source: 'test' });
    for (const id of [alphaContact, texter]) expect((await owner.del(`/host/openwop-app/crm/contacts/${encodeURIComponent(id)}`)).status).toBe(204);

    const imported = await owner.post(c(alpha, '/import'), { entityType: 'contact', rows: [{ name: 'Pat', email: address }] });
    expect(imported.body.created, JSON.stringify(imported.body)).toBe(1);
    expect(await guard(tenantId, address, alpha)).toMatchObject({ ok: false, code: 'email_recipient_suppressed' });
    expect(await guard(tenantId, address, bravo), 'Bravo was never told no').toEqual({ ok: true });
    expect(await suppressionCheck(tenantId, { channel: 'sms', address: phone, senderOrgId: alpha })).toBe('suppressed');
    expect(await suppressionCheck(tenantId, { channel: 'sms', address: phone, senderOrgId: bravo })).toBe('clear');
    const { suppressions } = (await owner.get('/host/openwop-app/crm/suppressions')).body as unknown as { suppressions: Array<Record<string, unknown>> };
    expect(suppressions.map((s) => [s.address, s.reason, s.actor, s.note]).sort(), 'nothing about the person but the address').toEqual([[address, 'unsubscribed', 'contact-deleted', undefined], [phone, 'unsubscribed', 'contact-deleted', undefined]].sort());
  });

  it('a no said to one client stays with it when the contact moves; deleting the contact later stops both', async () => {
    const { owner, tenantId, alpha, bravo, address } = await twoClientsOneAddress();
    const [said, texts] = [`mo-${address}`, `+1555010${String(6000 + n++)}`];
    const mover = (await createContact({ tenantId, orgId: alpha, name: 'Mo', email: said, phone: texts, stage: 'lead' })).contactId;
    await recordConsent({ tenantId, subjectKey: mover, categories: { marketing: true, 'marketing.email': false }, source: 'preference-center' });
    await recordClientChannelConsent({ tenantId, orgId: alpha, subjectKey: mover, channel: 'sms', granted: false, source: 'test' });
    const fan = (await createContact({ tenantId, orgId: alpha, name: 'Fan', email: `fan-${address}`, stage: 'lead' })).contactId;
    await recordConsent({ tenantId, subjectKey: fan, categories: { 'marketing.email': true }, source: 'preference-center' });

    const moved = await owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [mover, fan], orgId: bravo });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const check = (channel: 'email' | 'sms', to: string, senderOrgId?: string) => suppressionCheck(tenantId, { channel, address: to, ...(senderOrgId ? { senderOrgId } : {}) });
    expect([await check('email', said, alpha), await check('sms', texts, alpha)], 'Alpha was told no').toEqual(['suppressed', 'suppressed']);
    expect(await check('email', `fan-${address}`, alpha), 'a yes leaves nothing behind').toBe('clear');

    expect((await owner.del(`/host/openwop-app/crm/contacts/${encodeURIComponent(mover)}`)).status).toBe(204);
    expect([await check('email', said, alpha), await check('email', said, bravo), await check('email', said)]).toEqual(['suppressed', 'suppressed', 'clear']);
  });

  it('a move that is refused leaves no row; one whose no cannot be kept is reported, and the others go on', async () => {
    const { owner, tenantId, alpha, bravo, address, alphaContact } = await twoClientsOneAddress();
    await recordConsent({ tenantId, subjectKey: alphaContact, categories: { 'marketing.email': false }, source: 'preference-center' });
    const move = async (contactIds: string[]): Promise<unknown> => (await owner.post('/host/openwop-app/crm/contacts/assign', { contactIds, orgId: bravo })).body;
    // Bravo already has this address, so the move is a conflict.
    expect(JSON.stringify(await move([alphaContact]))).toContain('"conflict"');
    expect(await listSuppressions(tenantId)).toEqual([]);

    const named = async (name: string, no: boolean): Promise<string> => {
      const id = (await createContact({ tenantId, orgId: alpha, name, email: `${name}-${address}`, stage: 'lead' })).contactId;
      if (no) await recordConsent({ tenantId, subjectKey: id, categories: { 'marketing.email': false }, source: 'preference-center' });
      return id;
    };
    const ids = [await named('one', false), await named('two', true), await named('three', false)];
    await addSuppression(tenantId, 'filler@p5.test', 'manual', 'test');
    process.env.OPENWOP_SUPPRESSION_MAX = '1';
    try {
      const { results = [] } = await move(ids) as { results?: Array<{ contactId: string; outcome: string }> };
      expect(results.map((r) => [r.contactId, r.outcome])).toEqual([[ids[0], 'moved'], [ids[1], 'refusal_not_kept'], [ids[2], 'moved']]);
      expect((await findContactByEmail(tenantId, `two-${address}`, { orgId: alpha }))?.contactId, 'still with Alpha').toBe(ids[1]);
      expect(await getContactKeyClaim(tenantId, `two-${address}`, bravo), 'and Bravo holds no claim on it').toBeFalsy();
    } finally { delete process.env.OPENWOP_SUPPRESSION_MAX; }
    expect(JSON.stringify(await move([ids[1]!])), 'with room, the move works').toContain('"moved"');
  });

  describe('a contact that comes back to a client it said no to', () => {
    async function backAgain(): Promise<{ tenantId: string; alpha: string; bravo: string; said: string; contactId: string; page: (form?: string) => Promise<{ status: number; html: string }> }> {
      const { owner, tenantId, alpha, bravo, address } = await twoClientsOneAddress();
      const said = `back-${address}`;
      const contactId = (await createContact({ tenantId, orgId: alpha, name: 'Back', email: said, stage: 'lead' })).contactId;
      await recordConsent({ tenantId, subjectKey: contactId, categories: { 'marketing.email': false }, source: 'preference-center' });
      for (const orgId of [bravo, alpha]) expect((await owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [contactId], orgId })).status).toBe(200);
      const token = await mintToken({ tenantId, orgId: alpha, campaignId: 'cmp-back', contactId, email: said, kind: 'preferences' });
      const page = async (form?: string): Promise<{ status: number; html: string }> => {
        const r = await fetch(`${BASE}/host/openwop-app/public-email/p/${encodeURIComponent(token)}`, form === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
        return { status: r.status, html: await r.text() };
      };
      return { tenantId, alpha, bravo, said, contactId, page };
    }
    const SAVED = 'Your preferences have been saved.';

    it('their own yes on the preference page lifts the kept no for that client; a workflow\'s does not', async () => {
      const { tenantId, alpha, bravo, said, contactId, page } = await backAgain();
      // Bravo keeps a no of its own from the move back; it is not Alpha's to lift.
      const of = (senderOrgId: string) => suppressionCheck(tenantId, { channel: 'email', address: said, senderOrgId });
      expect([await of(alpha), await of(bravo)]).toEqual(['suppressed', 'suppressed']);
      await mergeConsentCategories({ tenantId, subjectKey: contactId, categories: { 'marketing.email': true }, source: 'workflow:run-1' });
      expect(await of(alpha), 'a workflow is not the person').toBe('suppressed');
      expect((await page()).html, 'so the page shows email as off').not.toContain('name="email" checked');

      const saved = await page('email=on');
      expect(saved.status, saved.html.slice(0, 200)).toBe(200);
      expect(saved.html).toContain(SAVED);
      expect([await of(alpha), await of(bravo)], 'for that client only').toEqual(['clear', 'suppressed']);
      expect(await guard(tenantId, said, alpha)).toEqual({ ok: true });
    });

    it.each(['bounced', 'complaint', 'manual'] as const)('a %s row for that client is never lifted by it, and the page does not say saved', async (reason) => {
      const { tenantId, alpha, said, contactId, page } = await backAgain();
      await addSuppression(tenantId, said, reason, 'test', undefined, { channel: 'email', senderOrgId: alpha });
      const refused = await page('email=on');
      expect(refused.status).toBe(409);
      expect(refused.html).not.toContain(SAVED);
      expect((await listSuppressions(tenantId)).find((s) => s.senderOrgId === alpha), 'the no under it stays too').toMatchObject({ reason, unsubscribedBy: 'contact-changed' });
      expect((await getConsent(tenantId, contactId))?.categories['marketing.email'], 'and nothing was written').toBe(false);
    });

    it('a yes they already gave, with a bounce on the client: the other choices land and the page says email is still stopped', async () => {
      const { tenantId, alpha, address, alphaContact } = await twoClientsOneAddress();
      await recordConsent({ tenantId, subjectKey: alphaContact, categories: { 'marketing.email': true, 'marketing.push': true }, source: 'test' });
      await addSuppression(tenantId, address, 'bounced', 'test', undefined, { channel: 'email', senderOrgId: alpha });
      const token = await mintToken({ tenantId, orgId: alpha, campaignId: 'cmp-b', contactId: alphaContact, email: address, kind: 'preferences' });
      const r = await fetch(`${BASE}/host/openwop-app/public-email/p/${encodeURIComponent(token)}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=on' });
      const html = await r.text();
      expect(html).not.toContain(SAVED);
      expect(html).toContain('some of the messages you have on are still stopped');
      expect((await getConsent(tenantId, alphaContact))?.categories['marketing.push']).toBe(false);
    });
  });

  describe('a no kept from a contact outside any client', () => {
    /** Said no by email and text as a contact of no client, then deleted: a workspace-wide copy. */
    async function goneLoose() {
      const f = await twoClientsOneAddress();
      const phone = `+1555010${String(6000 + n++)}`;
      const loose = (await createContact({ tenantId: f.tenantId, name: 'Pat', email: f.address, phone, stage: 'lead' })).contactId;
      await recordConsent({ tenantId: f.tenantId, subjectKey: loose, categories: { 'marketing.email': false, 'marketing.sms': false }, source: 'preference-center:c1' });
      expect((await f.owner.del(`/host/openwop-app/crm/contacts/${encodeURIComponent(loose)}`)).status).toBe(204);
      const check = (channel: 'email' | 'sms', senderOrgId?: string) => suppressionCheck(f.tenantId, { channel, address: channel === 'sms' ? phone : f.address, ...(senderOrgId ? { senderOrgId } : {}) });
      const page = async (orgId: string, contactId: string, form: string): Promise<string> => {
        const token = await mintToken({ tenantId: f.tenantId, orgId, campaignId: 'cmp-gone', contactId, email: f.address, kind: 'preferences' });
        return (await fetch(`${BASE}/host/openwop-app/public-email/p/${encodeURIComponent(token)}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form })).text();
      };
      return { ...f, phone, check, page };
    }

    it('stops a client whose contact only says yes, and not one the person said yes to on a fresh link', async () => {
      const { owner, tenantId, alpha, bravo, plain, address, phone, bravoContact, check, page } = await goneLoose();
      expect((await owner.patch(`/host/openwop-app/crm/contacts/${encodeURIComponent(bravoContact)}`, { phone })).status).toBe(200);
      // A consent record, whoever wrote it, is not the person's own yes at this address.
      await mergeConsentCategories({ tenantId, subjectKey: bravoContact, categories: { 'marketing.email': true }, source: 'preference-center:old' });
      expect([await check('email', alpha), await check('email', bravo), await check('sms', bravo), await check('email')]).toEqual(['suppressed', 'suppressed', 'suppressed', 'suppressed']);

      await page(bravo, bravoContact, 'email=on&sms=on');
      expect(await guard(tenantId, address, bravo)).toEqual({ ok: true });
      expect([await check('email', alpha), await check('email', plain), await check('email')], 'nobody else was told yes').toEqual(['suppressed', 'suppressed', 'suppressed']);
      expect(await check('sms', bravo), 'an email link proves no phone number').toBe('suppressed');

      // Bravo's own row still stops Bravo, and so does any workspace-wide row that is not a copy.
      const kept = { channel: 'email', senderOrgId: bravo } as const;
      await addSuppression(tenantId, address, 'unsubscribed', 'contact-changed', undefined, kept);
      expect(await check('email', bravo), 'its own kept no').toBe('suppressed');
      await removeSuppression(tenantId, address, { ...kept, force: true, shown: 'unsubscribed' });
      await addSuppression(tenantId, address, 'manual', 'test');
      expect(await check('email', bravo), 'a hold').toBe('suppressed');
      await removeSuppression(tenantId, address);
      expect(await check('email', bravo), 'the hold lifted').toBe('clear');

      // A later no to Bravo ends the yes: on its page, or by an unsubscribe even once that is released.
      await page(bravo, bravoContact, 'push=on');
      expect(await check('email', bravo), 'turned off on the page').toBe('suppressed');
      await page(bravo, bravoContact, 'email=on');
      expect(await check('email', bravo)).toBe('clear');
      await addSuppression(tenantId, address, 'unsubscribed', 'contact:self', 'campaign:1', kept);
      await removeSuppression(tenantId, address, { ...kept, force: true, shown: 'unsubscribed' });
      expect(await check('email', bravo), 'unsubscribed since').toBe('suppressed');
    });

    it('the yes stays with the address and the client it was said to: not after an email edit, a move or a merge', async () => {
      const { owner, tenantId, alpha, bravo } = await twoClientsOneAddress();
      const mail = (who: string): string => `${who}-${n++}@p5.test`;
      const check = (address: string, senderOrgId: string) => suppressionCheck(tenantId, { channel: 'email', address, senderOrgId });
      /** A Bravo contact that said yes at `said`; that address and `other` both carry a workspace-wide kept no. */
      const yesAt = async () => {
        const [said, other] = [mail('said'), mail('other')];
        const contactId = (await createContact({ tenantId, orgId: bravo, name: 'Sam', email: said, stage: 'lead' })).contactId;
        for (const a of [said, other]) await addSuppression(tenantId, a, 'unsubscribed', 'contact-deleted');
        const token = await mintToken({ tenantId, orgId: bravo, campaignId: 'cmp-yes', contactId, email: said, kind: 'preferences' });
        await fetch(`${BASE}/host/openwop-app/public-email/p/${encodeURIComponent(token)}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=on' });
        expect([await check(said, bravo), await check(other, bravo)]).toEqual(['clear', 'suppressed']);
        return { said, other, contactId };
      };

      const edited = await yesAt();
      expect((await owner.patch(`/host/openwop-app/crm/contacts/${encodeURIComponent(edited.contactId)}`, { email: edited.other })).status).toBe(200);
      expect([await check(edited.said, bravo), await check(edited.other, bravo)], 'an email edit').toEqual(['clear', 'suppressed']);

      const moved = await yesAt();
      expect((await owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [moved.contactId], orgId: alpha })).status).toBe(200);
      expect([await check(moved.said, bravo), await check(moved.said, alpha)], 'a move').toEqual(['clear', 'suppressed']);

      const merged = await yesAt();
      const survivor = (await createContact({ tenantId, orgId: bravo, name: 'Sam', email: merged.other, stage: 'lead' })).contactId;
      await mergeContacts(tenantId, survivor, merged.contactId);
      expect([await check(merged.said, bravo), await check(merged.other, bravo)], 'a merge').toEqual(['clear', 'suppressed']);
    });

    it('a sender that is no client needs a yes said after the no was kept', async () => {
      const { tenantId, plain, address, bravo, check } = await goneLoose();
      const yes = (at: string) => recordOwnYes({ tenantId, orgId: plain, channel: 'email', address, source: 'form-optin:f1:s1', at });
      await yes('2020-01-01T00:00:00.000Z');
      expect(await check('email', plain)).toBe('suppressed');
      await yes(new Date(Date.now() + 1000).toISOString());
      expect([await check('email', plain), await check('email'), await check('email', bravo)]).toEqual(['clear', 'clear', 'suppressed']);

      // The no kept again, from another contact, is the newer word.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
      try { await addSuppression(tenantId, address, 'unsubscribed', 'contact-deleted', undefined, {}, { keepOptOut: true }); }
      finally { vi.useRealTimers(); }
      expect(await check('email', plain)).toBe('suppressed');
    });

    it('a yes on the page of a sender that is no client ends it; on a client\'s page it ends for that client only', async () => {
      const { tenantId, alpha, bravo, plain, alphaContact, check, page } = await goneLoose();
      expect(await page(alpha, alphaContact, 'email=on')).toContain('Your preferences have been saved.');
      expect([await check('email', alpha), await check('email', bravo), await check('email')]).toEqual(['clear', 'suppressed', 'suppressed']);

      const again = (await createContact({ tenantId, orgId: plain, name: 'Pat', email: `x-${n++}@p5.test`, stage: 'lead' })).contactId;
      expect(await page(plain, again, 'email=on')).toContain('Your preferences have been saved.');
      expect([await check('email'), await check('email', bravo)]).toEqual(['clear', 'clear']);
    });
  });

  it('an old link of a client the contact has left changes that client only, and only what was changed', async () => {
    const { owner, tenantId, alpha, bravo, address } = await twoClientsOneAddress();
    const [mail, phone] = [`left-${address}`, `+1555010${String(6000 + n++)}`];
    const contactId = (await createContact({ tenantId, orgId: alpha, name: 'Lee', email: mail, phone, stage: 'lead' })).contactId;
    await recordConsent({ tenantId, subjectKey: contactId, categories: { 'marketing.email': false }, source: 'preference-center:c1' });
    expect((await owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [contactId], orgId: bravo })).status).toBe(200);
    const yes = { marketing: true, 'marketing.email': true, 'marketing.sms': false, 'marketing.push': true };
    await mergeConsentCategories({ tenantId, subjectKey: contactId, categories: yes, source: 'preference-center:c2' });
    const token = await mintToken({ tenantId, orgId: alpha, campaignId: 'cmp-left', contactId, email: mail, kind: 'preferences' });
    const page = async (form?: string): Promise<string> => (await fetch(`${BASE}/host/openwop-app/public-email/p/${encodeURIComponent(token)}`, form === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form })).text();
    const rows = async () => (await listSuppressions(tenantId)).map((s) => [s.channel, s.senderOrgId, s.actor]).sort();
    const bravoKeepsItsYes = async (): Promise<void> => {
      expect((await getConsent(tenantId, contactId))?.categories).toMatchObject(yes);
      expect(await guard(tenantId, mail, bravo)).toEqual({ ok: true });
    };
    expect(await page()).not.toMatch(/name="\w+" checked/);

    // Email on for Alpha, SMS left off as it was: Alpha's kept no goes, no other row appears,
    // and what they once texted to Alpha ends. What they texted to Bravo does not.
    for (const orgId of [alpha, bravo]) await recordOwnYes({ tenantId, orgId, channel: 'sms', address: phone, source: 'sms:keyword:opt-in' });
    expect(await page('email=on')).toContain('Your preferences have been saved.');
    expect(await rows()).toEqual([]);
    expect([await ownYesTo(tenantId, alpha, 'sms', phone), !!(await ownYesTo(tenantId, bravo, 'sms', phone))], 'left off is a no to Alpha').toEqual([null, true]);
    expect(await page()).toContain('name="email" checked');
    await bravoKeepsItsYes();

    // Everything off: Alpha keeps both, Bravo keeps its yes, and nothing is workspace-wide.
    expect(await page('')).toContain('Your preferences have been saved.');
    expect(await rows()).toEqual([['email', alpha, 'contact-changed'], ['sms', alpha, 'contact-changed']]);
    await bravoKeepsItsYes();

    // Push cannot be turned on for a client that does not hold the contact.
    expect(await page('push=on')).toContain('some of the messages you have on are still stopped');
    await bravoKeepsItsYes();
  });

  it('unsubscribing from all, or turning all off on the workspace\'s own link, ends every yes by text too', async () => {
    const { tenantId, alpha, bravo, plain, address } = await twoClientsOneAddress();
    const phone = `+1555010${String(6000 + n++)}`;
    const left = async () => Promise.all([alpha, bravo].map(async (orgId) => !!(await ownYesTo(tenantId, orgId, 'sms', phone))));
    const texted = async (): Promise<void> => {
      for (const orgId of [alpha, bravo]) await recordOwnYes({ tenantId, orgId, channel: 'sms', address: phone, source: 'sms:keyword:opt-in' });
      expect(await left()).toEqual([true, true]);
    };
    const link = async (orgId: string, kind: 'unsubscribe' | 'preferences'): Promise<string> => {
      const email = `all-${n++}-${address}`;
      const contactId = (await createContact({ tenantId, orgId, name: 'Al', email, phone, stage: 'lead' })).contactId;
      return mintToken({ tenantId, orgId, campaignId: 'cmp-all', contactId, email, kind });
    };
    const token = await link(alpha, 'unsubscribe');
    await texted();
    expect((await unsubscribePage(token, 'List-Unsubscribe=One-Click')).status).toBe(200);
    expect(await left(), 'from Alpha').toEqual([false, true]);
    await texted();
    expect((await unsubscribePage(token, 'scope=all')).status).toBe(200);
    expect(await left(), 'from all').toEqual([false, false]);

    const own = await link(plain, 'preferences');
    await texted();
    const saved = await fetch(`${BASE}/host/openwop-app/public-email/p/${encodeURIComponent(own)}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
    expect(saved.status).toBe(200);
    expect(await left(), 'all off').toEqual([false, false]);
  });

  it.each(['a client since deleted', 'an org that never was a client'])('an old link of %s leaves the contact\'s client its consent, and keeps the no', async (which) => {
    const { owner, tenantId, alpha, bravo, plain, address } = await twoClientsOneAddress();
    const from = which.startsWith('a client') ? alpha : plain;
    const mail = `gone-${address}`;
    const contactId = (await createContact({ tenantId, orgId: from, name: 'Lee', email: mail, stage: 'lead' })).contactId;
    expect((await owner.post('/host/openwop-app/crm/contacts/assign', { contactIds: [contactId], orgId: bravo })).status).toBe(200);
    if (from === alpha) expect(await deleteClient(tenantId, alpha)).toBe(true);
    const page = async (orgId: string, form: string): Promise<string> => {
      const token = await mintToken({ tenantId, orgId, campaignId: 'cmp-old', contactId, email: mail, kind: 'preferences' });
      return (await fetch(`${BASE}/host/openwop-app/public-email/p/${encodeURIComponent(token)}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form })).text();
    };
    const check = (senderOrgId: string) => suppressionCheck(tenantId, { channel: 'email', address: mail, senderOrgId });
    expect(await page(bravo, 'email=on')).toContain('Your preferences have been saved.');

    expect(await page(from, '')).toContain('Your preferences have been saved.');
    expect((await getConsent(tenantId, contactId))?.categories['marketing.email'], 'Bravo\'s to change, not this link\'s').toBe(true);
    expect([await check(from), await check(bravo)]).toEqual(['suppressed', 'clear']);

    // A yes there is to that sender. The kept no still stops everyone else.
    expect(await page(from, 'email=on')).toContain('Your preferences have been saved.');
    const charlie = (await createClient({ tenantId, name: 'Charlie', createdBy: 'test' })).orgId;
    expect([await check(from), await check(bravo), await check(charlie)]).toEqual(['clear', 'clear', 'suppressed']);
  });

  it('a release over HTTP lifts the row it names: channel and client, never the workspace-wide one', async () => {
    const { owner, tenantId, alpha, address } = await twoClientsOneAddress();
    const at = '/host/openwop-app/crm/suppressions';
    const phone = `+1555010${String(6000 + n++)}`;
    await addSuppression(tenantId, address, 'manual', 'test');
    await addSuppression(tenantId, address, 'manual', 'test', undefined, { channel: 'email', senderOrgId: alpha });
    await addSuppression(tenantId, phone, 'manual', 'test', undefined, { channel: 'sms', senderOrgId: alpha });
    const left = async (): Promise<string[]> => (await listSuppressions(tenantId)).map((s) => `${s.channel} ${s.address} ${s.senderOrgId ?? '*'}`).sort();
    const client = `senderOrgId=${encodeURIComponent(alpha)}`;

    expect((await owner.del(`${at}/${encodeURIComponent(address)}?channel=email&${client}`)).body).toEqual({ removed: true });
    expect(await left()).toEqual([`email ${address} *`, `sms ${phone} ${alpha}`]);
    expect((await owner.del(`${at}/${encodeURIComponent(address)}?channel=email&${client}`)).body, 'nothing left there to remove').toEqual({ removed: false });
    expect((await owner.del(`${at}/${encodeURIComponent(phone)}?channel=sms`)).body, 'no workspace-wide SMS row').toEqual({ removed: false });
    expect((await owner.del(`${at}/${encodeURIComponent(phone)}?channel=sms&${client}`)).body).toEqual({ removed: true });
    expect(await left()).toEqual([`email ${address} *`]);
    expect((await owner.del(`${at}/${encodeURIComponent(address)}?channel=fax`)).status).toBe(400);
  });

  it('lifting a hold over HTTP says the unsubscribe still stands; a forced release records who attested it', async () => {
    const { owner, tenantId, userId, address } = await twoClientsOneAddress();
    const at = '/host/openwop-app/crm/suppressions';
    await owner.post(at, { email: address, reason: 'unsubscribed' });
    await owner.post(at, { email: address, reason: 'manual' });
    expect((await owner.del(`${at}/${encodeURIComponent(address)}`)).body).toMatchObject({ removed: true, suppression: { reason: 'unsubscribed', email: address } });
    expect((await owner.del(`${at}/${encodeURIComponent(address)}`)).status, 'and is not released without an attestation').toBe(400);
    const attested = async () => (await __hostExtStorage()!.listAudit({ actionPrefix: 'governance.decision.consent', limit: 500 }))
      .filter((d) => { const s = JSON.stringify(d.payload); return s.includes(tenantId) && s.includes('suppression_released_by_attestation'); });
    expect(await attested()).toEqual([]);
    const forced = (reason?: string) => owner.del(`${at}/${encodeURIComponent(address)}?force=true${reason ? `&reason=${reason}` : ''}`);
    expect([(await forced()).status, (await forced('other')).status], 'the reason that was shown is part of the request').toEqual([400, 400]);
    expect((await forced('manual')).status, 'a page that still shows the hold takes nothing').toBe(409);
    expect(await attested()).toEqual([]);
    expect((await forced('unsubscribed')).body).toEqual({ removed: true });
    const [row, ...more] = await attested();
    expect(more).toEqual([]);
    expect(row!.principalId).toBe(userId);
    expect(JSON.stringify(row), 'the address is hashed').not.toContain(address);
  });

  // ADR 1106 D4 — crm and email ask the host which orgs are clients. A build without
  // campaign-ops has none, so the same link is the workspace-wide one it was before.
  it('in a build without campaign-ops the link stops every sender', async () => {
    const { tenantId, alpha, userId, address } = await twoClientsOneAddress();
    const token = await sendAndGetToken(tenantId, alpha, userId);
    const restore = __withoutCampaignClientDirectoryForTest();
    try {
      const page = await unsubscribePage(token);
      expect(page.html).not.toContain('Unsubscribe from Alpha Bakery');
      const done = await unsubscribePage(token, 'List-Unsubscribe=One-Click');
      expect(done.status).toBe(200);
    } finally { restore(); }
    expect(await isSuppressed(tenantId, address), 'workspace-wide').toBe(true);
  });

  it('"Unsubscribe from all" stops every sender; the workspace\'s own email offers only that', async () => {
    const { tenantId, alpha, bravo, plain, userId, address } = await twoClientsOneAddress();
    const token = await sendAndGetToken(tenantId, alpha, userId);
    const all = await unsubscribePage(token, 'scope=all');
    expect(all.status).toBe(200);
    expect(all.html).toContain('You are unsubscribed. No further marketing email will be sent to this address.');
    expect(await isSuppressed(tenantId, address)).toBe(true);
    expect(await guard(tenantId, address, bravo)).toMatchObject({ ok: false, code: 'email_recipient_suppressed' });

    // A client cannot mail an address it holds no contact for, whatever other clients hold.
    const other = await twoClientsOneAddress();
    const charlie = (await createClient({ tenantId: other.tenantId, name: 'Charlie', createdBy: other.userId })).orgId;
    expect(await guard(other.tenantId, other.address, charlie)).toMatchObject({ ok: false, code: 'email_recipient_no_consent' });

    // The workspace's own (non-client) email: one button, a workspace-wide unsubscribe.
    const own = await twoClientsOneAddress();
    await createContact({ tenantId: own.tenantId, name: 'Pat', email: own.address.replace('@', '+own@'), stage: 'lead' });
    const ownToken = await sendAndGetToken(own.tenantId, own.plain, own.userId);
    const ownPage = await unsubscribePage(ownToken);
    expect(ownPage.html).not.toContain('name="scope"');
    expect(ownPage.html).not.toContain('Unsubscribe from all senders');

    // A link from before P4 that names Alpha but carries Bravo's contact cannot speak for
    // Alpha alone: it falls back to the workspace-wide unsubscribe (the safe direction).
    const mixed = await twoClientsOneAddress();
    const stale = await mintToken({ tenantId: mixed.tenantId, campaignId: 'cmp:before-p4', orgId: mixed.alpha, contactId: mixed.bravoContact, email: mixed.address, kind: 'unsubscribe' });
    const stalePage = await unsubscribePage(stale);
    expect(stalePage.html).not.toContain('Unsubscribe from Alpha Bakery');
    expect((await unsubscribePage(stale, 'List-Unsubscribe=One-Click')).status).toBe(200);
    expect(await isSuppressed(mixed.tenantId, mixed.address)).toBe(true);
    void alpha; void plain;
  });
});


// #7117 post-merge review (ADR 1256 D2) — the paths that skipped `contactVisibility.ts`:
// the `ctx.features.crm` surface's convert / stage / owner / email match, the import
// dedupe and the lead bind. A run acting for a client-A member reaches only what that
// member reaches over HTTP, with the same 404 / 409 the routes answer.
describe('crm contacts per client — the surface, import and lead paths (#7117 post-merge)', () => {
  const contacts = '/host/openwop-app/crm/contacts';
  const reasonOf = (b: unknown): string | undefined => (b as { details?: { reason?: string } }).details?.reason;
  type Crm = {
    convertContact(a: { orgId: string; contactId: string }): Promise<{ contact: { contactId: string; orgId?: string } }>;
    updateContactStage(a: { contactId: string; stage: string }): Promise<unknown>;
    updateContactOwner(a: { contactId: string; owner: string }): Promise<unknown>;
    findContactByEmail(a: { email: string }): Promise<{ contactId: string | null }>;
  };
  const surfaceFor = (tenantId: string, actingUserId?: string): Crm =>
    buildHostSurfaceBundle({ tenantId, runId: `run-crmfix-${n++}`, ...(actingUserId ? { actingUserId } : {}) }).features.crm as unknown as Crm;
  async function setup() {
    await enableCrm('on');
    const { owner, member, memberId, orgId } = await ownerWithMember('editor');
    const orgB = (await owner.post('/host/openwop-app/orgs', { name: 'Bravo' })).body.orgId;
    const inA = await owner.post(contacts, { name: 'Ann A', email: uniqEmail('ann'), orgId });
    const inB = await owner.post(contacts, { name: 'Bob B', email: uniqEmail('bob'), orgId: orgB });
    const loose = await owner.post(contacts, { name: 'Nia None', email: uniqEmail('nia') });
    for (const r of [inA, inB, loose]) expect(r.status, JSON.stringify(r.body)).toBe(201);
    const tenantId = (inA.body as unknown as ContactRow).tenantId!;
    return { owner, member, memberId, orgId, orgB, tenantId, a: inA.body.contactId, b: inB.body.contactId, none: loose.body.contactId };
  }
  const orgOf = async (owner: Client, id: string): Promise<string | undefined> =>
    ((await owner.get(`${contacts}/${encodeURIComponent(id)}`)).body as unknown as ContactRow).orgId;

  it('B1: a run for a client-A member cannot convert client B\'s contact or a not-assigned one; the route answers the same', async () => {
    const { owner, member, memberId, orgId, orgB, tenantId, a, b, none } = await setup();
    const crm = surfaceFor(tenantId, memberId);
    for (const id of [b, none]) {
      await expect(crm.convertContact({ orgId, contactId: id }), 'the surface').rejects.toMatchObject({ httpStatus: 404 });
      expect((await member.post(`${contacts}/${encodeURIComponent(id)}/convert`, { orgId })).status, 'the route').toBe(404);
    }
    expect(await orgOf(owner, b), 'B\'s contact stays in B').toBe(orgB);
    expect(await orgOf(owner, none), 'and the loose one stays loose').toBeUndefined();
    // Their own client's contact converts.
    expect((await crm.convertContact({ orgId, contactId: a })).contact.contactId).toBe(a);
    // A run with no acting person: another client's contact is still refused as on the
    // route (409), and a not-assigned one is assigned to the client it converts into.
    const system = surfaceFor(tenantId);
    await expect(system.convertContact({ orgId, contactId: b })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'contact_in_other_client' } });
    const viaOwner = await owner.post(`${contacts}/${encodeURIComponent(b)}/convert`, { orgId });
    expect([viaOwner.status, reasonOf(viaOwner.body)]).toEqual([409, 'contact_in_other_client']);
    await system.convertContact({ orgId, contactId: none });
    expect(await orgOf(owner, none), 'converting assigned it').toBe(orgId);
  });

  it('B2: a run for a client-A member cannot change client B\'s contact\'s stage or owner', async () => {
    const { owner, member, memberId, tenantId, a, b, none } = await setup();
    const crm = surfaceFor(tenantId, memberId);
    for (const id of [b, none]) {
      await expect(crm.updateContactStage({ contactId: id, stage: 'customer' })).rejects.toMatchObject({ httpStatus: 404 });
      await expect(crm.updateContactOwner({ contactId: id, owner: 'mallory' })).rejects.toMatchObject({ httpStatus: 404 });
      expect((await member.patch(`${contacts}/${encodeURIComponent(id)}`, { stage: 'customer' })).status, 'the route').toBe(404);
      const row = (await owner.get(`${contacts}/${encodeURIComponent(id)}`)).body as unknown as { stage?: string; owner?: string };
      expect([row.stage, row.owner]).not.toContain('customer');
      expect(row.owner).not.toBe('mallory');
    }
    await expect(crm.updateContactStage({ contactId: a, stage: 'qualified' })).resolves.toMatchObject({ success: true });
    await expect(crm.updateContactOwner({ contactId: a, owner: 'ann-owner' })).resolves.toMatchObject({ success: true });
  });

  it('the surface email match never names a contact the run\'s person cannot see', async () => {
    const { owner, memberId, orgB, tenantId } = await setup();
    const onlyB = uniqEmail('onlyb');
    const inB = await owner.post(contacts, { name: 'Only B', email: onlyB, orgId: orgB });
    const loose = uniqEmail('loose');
    await owner.post(contacts, { name: 'Loose', email: loose });
    expect((await surfaceFor(tenantId, memberId).findContactByEmail({ email: onlyB })).contactId).toBeNull();
    expect((await surfaceFor(tenantId, memberId).findContactByEmail({ email: loose })).contactId).toBeNull();
    // A run with no person (the Gmail sync's own lane) still matches.
    expect((await surfaceFor(tenantId).findContactByEmail({ email: onlyB })).contactId).toBe(inB.body.contactId);
  });

  // A sub-workflow follows the run that started it (ADR 1256 D2).
  const putRun = async (tenantId: string, metadata: Record<string, unknown>, parentRunId?: string, forkMode?: 'branch'): Promise<string> => {
    const now = new Date().toISOString();
    const run: RunRecord = { runId: randomUUID(), workflowId: 'wf.crm-sub.parent', tenantId, status: 'running', inputs: {}, metadata, configurable: {}, ...(parentRunId ? { parentRunId } : {}), ...(forkMode ? { forkMode } : {}), createdAt: now, updatedAt: now };
    await hostExtStorage().insertRun(run);
    return run.runId;
  };
  /** Dispatch a REAL child of `parentRunId` that reads a contact, then moves its stage. */
  const childReadsAndChanges = async (tenantId: string, parentRunId: string, contactId: string): Promise<{ read: string | null; status: string; runId: string }> => {
    const childWorkflowId = `wf.crm-sub.${randomUUID()}`;
    registerWorkflow({
      workflowId: childWorkflowId,
      nodes: [
        { nodeId: 'read', typeId: 'feature.crm.nodes.get-contact', config: { contactId } },
        { nodeId: 'change', typeId: 'feature.crm.nodes.update-contact-stage', config: { contactId, stage: 'customer' } },
      ],
      edges: [{ edgeId: 'e1', sourceNodeId: 'read', targetNodeId: 'change' }],
    });
    const out = await dispatchSubWorkflow({ parentRunId, parentTenantId: tenantId, childWorkflowId, parentNodeId: 'call' });
    const done = (await hostExtStorage().listEvents(out.childRunId)).find((e) => e.type === 'node.completed' && e.nodeId === 'read');
    expect(done, 'the read step ran').toBeDefined();
    const contact = (done!.payload as { outputs?: { contact?: { contactId?: string } | null } }).outputs?.contact;
    return { read: contact?.contactId ?? null, status: out.childStatus, runId: out.childRunId };
  };
  const stageOf = async (owner: Client, id: string): Promise<string | undefined> =>
    ((await owner.get(`${contacts}/${encodeURIComponent(id)}`)).body as unknown as { stage?: string }).stage;

  it('a sub-workflow of a client-A member\'s run neither reads nor changes client B\'s contact', async () => {
    const { owner, memberId, tenantId, a, b, none } = await setup();
    const parent = await putRun(tenantId, { actingUserId: memberId });
    for (const id of [b, none]) {
      expect(await childReadsAndChanges(tenantId, parent, id)).toMatchObject({ read: null, status: 'failed' });
      expect(await stageOf(owner, id)).not.toBe('customer');
    }
    expect(await childReadsAndChanges(tenantId, parent, a), 'their own client\'s contact').toMatchObject({ read: a, status: 'completed' });
    expect(await stageOf(owner, a)).toBe('customer');
  });

  it('a sub-workflow for a member of both clients reaches both', async () => {
    const { owner, memberId, orgB, tenantId, a, b, none } = await setup();
    const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgB)}/members`, { displayName: 'M', subject: memberId, roles: ['editor'] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    const parent = await putRun(tenantId, { actingUserId: memberId });
    for (const id of [a, b]) expect(await childReadsAndChanges(tenantId, parent, id)).toMatchObject({ read: id, status: 'completed' });
    expect(await childReadsAndChanges(tenantId, parent, none), 'a not-assigned one is still the workspace\'s').toMatchObject({ read: null, status: 'failed' });
  });

  it('a sub-workflow of a run nobody acts for keeps every contact', async () => {
    const { memberId, tenantId, a, b, none } = await setup();
    for (const [who, meta] of [['a webhook', {}], ['a trigger, which names who armed it', { orgScopeSubject: memberId }]] as const) {
      const parent = await putRun(tenantId, meta);
      for (const id of [a, b, none]) expect(await childReadsAndChanges(tenantId, parent, id), who).toMatchObject({ read: id, status: 'completed' });
    }
  });

  it('the owner of a personal workspace keeps their contacts, in their run and its sub-workflow; nobody else gets them', async () => {
    await enableCrm('on');
    const own = `user:${randomUUID()}`;
    const me = 'user:crm-sub-owner';
    const { contactId } = await createContact({ tenantId: own, name: 'Mine', stage: 'lead' });
    const readAs = async (runId: string, scope: { actingUserId?: string; orgScopeSubject?: string; personalTenant?: string }) =>
      (await (buildHostSurfaceBundle({ tenantId: own, runId, ...scope }).features.crm!.getContact!({ contactId })) as { contact: { contactId: string } | null }).contact?.contactId ?? null;
    const owned = await putRun(own, { actingUserId: me, personalTenant: own });
    expect(await readAs(owned, { actingUserId: me, personalTenant: own }), 'their own run').toBe(contactId);
    const child = await childReadsAndChanges(own, owned, contactId);
    expect(child.read, 'a real sub-workflow').toBe(contactId);
    expect((await hostExtStorage().getRun(child.runId))?.metadata, 'the stamp is not copied').not.toHaveProperty('personalTenant');
    const cause = { orgScopeSubject: me };
    expect(await readAs(await putRun(own, cause, child.runId), cause), 'a sub-workflow of that one').toBe(contactId);

    const { tenantId: elsewhere } = await setup();
    const fork = await putRun(own, { actingUserId: me }, owned, 'branch');
    for (const [why, parent] of [
      ['the parent does not own the workspace', await putRun(own, { actingUserId: me })],
      ['the parent runs for someone else', await putRun(own, { actingUserId: 'user:crm-sub-other', personalTenant: own })],
      ['the parent was caused by someone else', await putRun(own, { orgScopeSubject: 'user:crm-sub-other' }, owned)],
      ['the parent is in another workspace', await putRun(elsewhere, { actingUserId: me, personalTenant: own })],
      ['the parent is a fork without the stamp', fork],
      ['the parent is a fork with no actor', await putRun(own, cause, owned, 'branch')],
    ] as const) {
      expect(await readAs(await putRun(own, cause, parent), cause), why).toBeNull();
    }
    expect(await readAs('run-with-no-row', cause), 'the chain cannot be read').toBeNull();
  });

  it('the owner of a personal workspace changes a contact in their own run, with no member row', async () => {
    await enableCrm('on');
    const own = `user:${randomUUID()}`;
    const me = 'user:crm-own-change';
    const { contactId } = await createContact({ tenantId: own, name: 'Mine', stage: 'lead' });
    const change = (scope: { actingUserId: string; personalTenant?: string }, stage: string) =>
      buildHostSurfaceBundle({ tenantId: own, runId: `run-own-${n++}`, ...scope }).features.crm!.updateContactStage!({ contactId, stage });
    expect(await change({ actingUserId: me, personalTenant: own }, 'customer')).toMatchObject({ success: true, contact: { stage: 'customer' } });
    await expect(change({ actingUserId: me }, 'lead'), 'no owner stamp').rejects.toMatchObject({ httpStatus: 403 });

    // The stamp counts in a personal workspace only.
    const { tenantId, memberId, b } = await setup();
    const shared = buildHostSurfaceBundle({ tenantId, runId: `run-own-${n++}`, actingUserId: memberId, personalTenant: tenantId }).features.crm!;
    expect(await shared.getContact!({ contactId: b })).toEqual({ contact: null });
  });

  it('creating a contact at an id already in use answers only with one the person can see, or the run made', async () => {
    const { owner, memberId, orgId, orgB, tenantId, a, b, none } = await setup();
    const surfaceOf = (scope: Record<string, unknown>) => buildHostSurfaceBundle({ tenantId, ...scope }).features.crm!;
    const cause = { orgScopeSubject: memberId };
    const child = await putRun(tenantId, cause, await putRun(tenantId, { actingUserId: memberId }));
    for (const scope of [{ runId: `run-create-${n++}`, actingUserId: memberId }, { runId: child, ...cause }]) {
      const crm = surfaceOf(scope);
      const before = [await getContact(b), await getContact(none)];
      for (const contactId of [b, none]) await expect(crm.createContact!({ contactId, name: 'Taken' })).rejects.toMatchObject({ httpStatus: 404, message: 'Contact not found.' });
      expect([await getContact(b), await getContact(none)], 'unchanged').toEqual(before);
      expect(await crm.createContact!({ contactId: a, name: 'Taken' }), 'one they can see').toMatchObject({ contact: { contactId: a } });

      // The same step again gets the contact it made, though the person cannot see it (not assigned).
      const contactId = `crm:made-${n++}`;
      const made = await crm.createContact!({ contactId, name: 'Made' }) as { contact: Record<string, unknown> };
      expect(made.contact).not.toHaveProperty('createdByRun');
      expect(await crm.createContact!({ contactId, name: 'Again' }), 'a retry').toEqual(made);
      await expect(surfaceOf({ runId: `run-create-${n++}`, actingUserId: memberId }).createContact!({ contactId, name: 'Other run' })).rejects.toMatchObject({ httpStatus: 404 });

      // No answer and no export names the run, and a later change keeps it on the row.
      const twin = `crm:made-${n++}`;
      await crm.createContact!({ contactId: twin, name: 'Twin' });
      const phone = { type: 'phone', value: '+15550104444' };
      const answers = [await addContactIdentifier(contactId, tenantId, phone), await removeContactIdentifier(contactId, tenantId, phone.type, phone.value), await mergeContacts(tenantId, contactId, twin)];
      expect(answers.map((c) => c?.contactId)).toEqual([contactId, contactId, contactId]);
      const exported = await exportCrmSubject(tenantId, contactId);
      expect(exported).toMatchObject({ contact: [{ contactId }], mergedContacts: [{ contactId: twin }] });
      expect(JSON.stringify([answers, exported])).not.toContain('createdByRun');
      expect(await crm.createContact!({ contactId, name: 'Again' }), 'a retry after a change').toMatchObject({ contact: { contactId } });

      // Given to a client since: that client's rule decides, for the run that made it too.
      for (const [client, seen] of [[orgId, true], [orgB, false]] as const) {
        const moved = `crm:made-${n++}`;
        await crm.createContact!({ contactId: moved, name: 'Moved' });
        expect((await owner.post(`${contacts}/assign`, { contactIds: [moved], orgId: client })).status).toBe(200);
        expect(await orgOf(owner, moved)).toBe(client);
        const again = crm.createContact!({ contactId: moved, name: 'Again' });
        if (seen) expect(await again).toMatchObject({ contact: { contactId: moved } });
        else await expect(again).rejects.toMatchObject({ httpStatus: 404, message: 'Contact not found.' });
      }
    }
    // Two attempts at once: the one that loses is asked the same question.
    const contactId = `crm:race-${n++}`;
    const attempt = () => createContact({ tenantId, name: 'Race', contactId, mayReturnExisting: async () => false });
    const raced = await Promise.allSettled([attempt(), attempt()]);
    expect(raced.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(raced.find((r) => r.status === 'rejected')).toMatchObject({ reason: { httpStatus: 404, message: 'Contact not found.' } });
    // A run nobody acts for sees every contact, as before.
    expect(await surfaceOf({ runId: `run-create-${n++}` }).createContact!({ contactId: b, name: 'Taken' })).toMatchObject({ contact: { contactId: b } });
  });

  /** Press Run on a board card, over HTTP, for a workflow that reads a contact and moves its
   *  stage, itself or in a sub-workflow. Resolves when the run has ended. */
  const pressRun = async (who: Client, contactId: string, nested = false): Promise<{ read: string | null; run: RunRecord }> => {
    const steps = `wf.crm-card.${randomUUID()}`;
    registerWorkflow({
      workflowId: steps,
      nodes: [
        { nodeId: 'read', typeId: 'feature.crm.nodes.get-contact', config: { contactId } },
        { nodeId: 'change', typeId: 'feature.crm.nodes.update-contact-stage', config: { contactId, stage: 'customer' } },
      ],
      edges: [{ edgeId: 'e1', sourceNodeId: 'read', targetNodeId: 'change' }],
    });
    const outer = `wf.crm-card.outer.${randomUUID()}`;
    registerWorkflow({ workflowId: outer, nodes: [{ nodeId: 'call', typeId: 'core.subWorkflow', config: { workflowId: steps } }], edges: [] });
    const board = (await who.post('/host/openwop-app/kanban/boards', { name: 'Cards' })) as unknown as Res<{ id: string; tenantId: string }>;
    expect(board.status, JSON.stringify(board.body)).toBe(201);
    const plan = await applyBoardCommand({
      type: 'work-items.materialize', tenantId: board.body.tenantId, boardId: board.body.id,
      scope: { kind: 'canvas.any', externalRef: 'doc-1' }, source: { kind: 'reviewed.plan', id: 'plan-1', revision: '1' }, idempotencyKey: `card-${n++}`,
      items: [{ key: 'one', title: 'One', columnId: 'todo', workflowId: nested ? outer : steps, execution: { mode: 'manual', maxAttempts: 1 } }],
    });
    const started = (await who.post(`/host/openwop-app/kanban/boards/${board.body.id}/work-items/${plan.workItems[0]!.workItemId}/run`)) as unknown as Res<{ runId: string }>;
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const run = await vi.waitFor(async () => {
      const row = await hostExtStorage().getRun(started.body.runId);
      expect(['completed', 'failed']).toContain(row?.status);
      return row!;
    }, { timeout: 10_000 });
    const reader = nested ? (await hostExtStorage().listRunsByParent(run.runId))[0]!.runId : run.runId;
    const done = (await hostExtStorage().listEvents(reader)).find((e) => e.type === 'node.completed' && e.nodeId === 'read');
    expect(done, 'the read step ran').toBeDefined();
    return { read: (done!.payload as { outputs?: { contact?: { contactId?: string } | null } }).outputs?.contact?.contactId ?? null, run };
  };

  it('pressing Run on a board card reaches the contacts that person can reach, there and in its sub-workflow', async () => {
    const { owner, member, tenantId, a, b, none } = await setup();
    for (const nested of [false, true]) {
      for (const id of [b, none]) {
        const out = await pressRun(member, id, nested);
        expect([out.read, out.run.status], nested ? 'sub-workflow' : 'run').toEqual([null, 'failed']);
        expect(await stageOf(owner, id)).not.toBe('customer');
      }
      expect(await pressRun(member, a, nested), 'their own client\'s contact').toMatchObject({ read: a, run: { status: 'completed' } });
    }
    const mine = await pressRun(member, a);
    expect(mine.run.metadata, 'a shared workspace is nobody\'s own').not.toHaveProperty('kanbanWorkItem.startedByOwner');
    expect(mine.run.tenantId).toBe(tenantId);
  });

  it('pressing Run on a board card as a workspace admin reaches every contact, as before', async () => {
    const { owner, b, none } = await setup();
    for (const id of [b, none]) expect(await pressRun(owner, id)).toMatchObject({ read: id, run: { status: 'completed' } });
  });

  it('an approved proposal, and a card nobody pressed Run on, keep every contact', async () => {
    const { memberId, tenantId, a, b, none } = await setup();
    const card = { kanbanWorkItem: { workItemId: 'w1' } };
    for (const [why, meta] of [
      ['an approval', { orgScopeSubject: memberId, orgScopeSubjectStartedRun: true, approval: { approvalId: 'ap1' } }],
      ['the board daemon, for whoever filed the card', { orgScopeSubject: memberId, ...card }],
    ] as const) {
      const runId = await putRun(tenantId, meta);
      const crm = buildHostSurfaceBundle({ tenantId, runId, orgScopeSubject: memberId }).features.crm!;
      for (const id of [a, b, none]) expect(await crm.getContact!({ contactId: id }), why).toMatchObject({ contact: { contactId: id } });
    }
  });

  it('a personal workspace\'s owner who pressed Run keeps their contacts with no member row; an invited person does not get them', async () => {
    await enableCrm('on');
    const own = `user:${randomUUID()}`;
    const me = 'user:crm-card-owner';
    const { contactId } = await createContact({ tenantId: own, name: 'Mine', stage: 'lead' });
    const started = { orgScopeSubject: me, orgScopeSubjectStartedRun: true };
    const readIn = async (runId: string): Promise<unknown> => (await buildHostSurfaceBundle({ tenantId: own, runId, orgScopeSubject: me }).features.crm!.getContact!({ contactId }) as { contact: unknown }).contact;
    const pressed = await putRun(own, { ...started, kanbanWorkItem: { startedByOwner: true } });
    expect(await readIn(pressed), 'the run').toMatchObject({ contactId });
    expect(await readIn(await putRun(own, started, pressed)), 'its sub-workflow').toMatchObject({ contactId });
    expect(await readIn(await putRun(own, { ...started, kanbanWorkItem: {} })), 'not the owner').toBeNull();

    // Over HTTP the owner's own Run is recorded as theirs.
    const c1 = client();
    await signup(c1);
    const made = await c1.post(contacts, { name: 'Pat', email: uniqEmail('pat') });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const out = await pressRun(c1, made.body.contactId);
    expect(out).toMatchObject({ read: made.body.contactId, run: { status: 'completed', metadata: { kanbanWorkItem: { startedByOwner: true } } } });
    expect(out.run.metadata).not.toHaveProperty('personalTenant');
  });

  it('every contact path of a sub-workflow follows the same rule', async () => {
    const { owner, memberId, orgId, tenantId, a, b } = await setup();
    const cdp = getToggleDefault('cdp');
    if (cdp) await saveConfig({ ...cdp, status: 'on' }, 'test');
    const onlyB = ((await owner.get(`${contacts}/${encodeURIComponent(b)}`)).body as unknown as { email: string }).email;
    const { segmentId } = await createSegment({ tenantId, name: 'Leads', filters: [{ field: 'stage', op: 'eq', value: 'lead' }], createdBy: memberId });
    const cause = { orgScopeSubject: memberId };
    const runId = await putRun(tenantId, cause, await putRun(tenantId, { actingUserId: memberId }));
    const { crm, cdp: identity } = buildHostSurfaceBundle({ tenantId, runId, ...cause }).features;
    const members = (await crm!.listSegmentMembers!({ segmentId }) as { members: Array<{ contactId: string }> }).members.map((m) => m.contactId);
    expect(members, 'segment').toEqual([a]);
    expect(await crm!.findContactByEmail!({ email: onlyB }), 'email match').toEqual({ contactId: null });
    await expect(crm!.convertContact!({ orgId, contactId: b }), 'convert').rejects.toMatchObject({ httpStatus: 404 });
    await expect(crm!.updateContactOwner!({ contactId: b, owner: 'x' }), 'owner').rejects.toMatchObject({ httpStatus: 404 });
    expect(await identity!.resolveIdentity!({ type: 'email', value: onlyB }), 'customer lookup').toMatchObject({ resolved: null });
  });

  it('a deal, task or activity links only a contact the caller can see, in the row\'s own client', async () => {
    const { owner, member, memberId, orgId, orgB, tenantId, a, b, none } = await setup();
    const answer = (r: { status: number; body: unknown }): unknown => [r.status, (r.body as { error?: string }).error, (r.body as { message?: string }).message];
    const bodies: Array<[string, Record<string, unknown>]> = [['/deals', { title: 'D' }], ['/tasks', { title: 'T' }], ['/activities', { kind: 'note', body: 'N' }]];
    for (const [path, body] of bodies) {
      const as = (who: Client, contactId: string, org = orgId) => who.post(c(org, path), { ...body, contactId });
      const missing = answer(await as(member, 'crm:does-not-exist'));
      expect(missing, path).toEqual([404, 'not_found', 'Linked contact not found in this tenant.']);
      for (const id of [b, none]) expect(answer(await as(member, id)), `${path} as a member`).toEqual(missing);
      expect(answer(await as(owner, b)), `${path} as an admin, another client's contact`).toEqual(missing);
      expect((await as(member, a)).status, path).toBe(201);
      expect((await as(owner, none)).status, `${path} as an admin, not assigned`).toBe(201);
      expect((await as(owner, b, orgB)).status, `${path} in the contact's own client`).toBe(201);
    }
    // Moving a deal's link asks the same; saving it with the link it has does not.
    const deal = await owner.post(c(orgId, '/deals'), { title: 'Linked', contactId: none });
    const at = c(orgId, `/deals/${encodeURIComponent((deal.body as unknown as { dealId: string }).dealId)}`);
    expect((await member.patch(at, { title: 'Renamed', contactId: none })).status).toBe(200);
    expect((await member.patch(at, { contactId: b })).status).toBe(404);
    expect((await member.patch(at, { contactId: a })).status).toBe(200);

    // The workflow steps answer as the routes do, in the run and in its sub-workflow.
    const cause = { orgScopeSubject: memberId };
    const child = await putRun(tenantId, cause, await putRun(tenantId, { actingUserId: memberId }));
    for (const scope of [{ runId: `run-link-${n++}`, actingUserId: memberId }, { runId: child, ...cause }]) {
      const crm = buildHostSurfaceBundle({ tenantId, ...scope }).features.crm!;
      const verbs: Array<(contactId: string) => Promise<unknown>> = [
        (contactId) => crm.createDeal!({ orgId, title: 'D', contactId }),
        (contactId) => crm.logActivity!({ orgId, kind: 'note', body: 'N', contactId }),
      ];
      for (const verb of verbs) {
        for (const id of [b, none]) await expect(verb(id)).rejects.toMatchObject({ httpStatus: 404, message: 'Linked contact not found in this tenant.' });
        await expect(verb(a)).resolves.toBeDefined();
      }
      const mail = (contactId: string) => crm.logGmailActivity!({ orgId, contactId, messageId: `m-${n++}`, threadId: 't', direction: 'in', at: new Date().toISOString() });
      expect([await mail(b), await mail(a)]).toMatchObject([{ outcome: 'failed' }, { outcome: 'logged' }]);
    }
    // A run nobody acts for links a not-assigned contact, and still not another client's.
    const system = buildHostSurfaceBundle({ tenantId, runId: `run-link-${n++}` }).features.crm!;
    await expect(system.createDeal!({ orgId, title: 'T', contactId: none })).resolves.toBeDefined();
    await expect(system.createDeal!({ orgId, title: 'T', contactId: b })).rejects.toMatchObject({ httpStatus: 404 });
  });

  it('a custom field that points at a contact follows the same rule, on a deal, a company, a contact and an import', async () => {
    const { owner, member, orgId, a, b, none } = await setup();
    for (const entityType of ['deal', 'company', 'contact']) {
      const def = await owner.post(entityType === 'contact' ? '/host/openwop-app/crm/fields' : c(orgId, '/fields'), { entityType, key: 'referrer', label: 'Referrer', type: 'reference', refEntityType: 'contact' });
      expect(def.status, `${entityType}: ${JSON.stringify(def.body)}`).toBe(201);
      const note = await owner.post(entityType === 'contact' ? '/host/openwop-app/crm/fields' : c(orgId, '/fields'), { entityType, key: 'note', label: 'Note', type: 'string' });
      expect(note.status, `${entityType}: ${JSON.stringify(note.body)}`).toBe(201);
    }
    const fields = (id: string) => ({ customFields: { referrer: id } });
    const lanes: Array<[string, (who: Client, id: string) => Promise<Res>]> = [
      ['deal', (who, id) => who.post(c(orgId, '/deals'), { title: 'D', ...fields(id) })],
      ['company', (who, id) => who.post(c(orgId, '/companies'), { name: `Co ${n++}`, ...fields(id) })],
      ['contact', (who, id) => who.post(contacts, { name: 'C', email: uniqEmail('ref'), orgId, ...fields(id) })],
    ];
    for (const [what, make] of lanes) {
      const missing = await make(member, 'crm:does-not-exist');
      expect(missing.status, what).toBe(400);
      for (const [who, id] of [[member, b], [member, none], [owner, b]] as const) {
        const r = await make(who, id);
        expect([r.status, r.body.error], what).toEqual([400, missing.body.error]);
      }
      expect((await make(member, a)).status, what).toBe(201);
      // An admin points at a not-assigned contact; a member saves the row as it is, and cannot point it elsewhere.
      const row = (await make(owner, none)).body as unknown as { dealId?: string; companyId?: string; contactId?: string };
      const at = what === 'deal' ? c(orgId, `/deals/${encodeURIComponent(row.dealId!)}`) : what === 'company' ? c(orgId, `/companies/${encodeURIComponent(row.companyId!)}`) : `${contacts}/${encodeURIComponent(row.contactId!)}`;
      expect((await member.patch(at, fields(none))).status, `${what}, unchanged`).toBe(200);
      expect((await member.patch(at, fields(b))).status, `${what}, changed`).toBe(400);
      // An id typed into a text field first is still a new link in the contact field.
      expect((await member.patch(at, { customFields: { referrer: none, note: b } })).status, `${what}, as text`).toBe(200);
      expect((await member.patch(at, { customFields: { referrer: b, note: b } })).status, `${what}, after text`).toBe(400);
      // A contact deleted since does not block a save.
      const gone = (await owner.post(contacts, { name: 'Gone', email: uniqEmail('gone'), orgId })).body.contactId;
      expect((await owner.patch(at, fields(gone))).status, what).toBe(200);
      expect((await owner.del(`${contacts}/${encodeURIComponent(gone)}`)).status, what).toBeLessThan(300);
      expect((await owner.patch(at, fields(gone))).status, `${what}, deleted since`).toBe(200);
    }
    const imported = (entityType: string, id: string) => member.post(c(orgId, '/import'), { entityType, rows: [{ name: `I ${n++}`, ...fields(id) }] });
    for (const entityType of ['company', 'contact']) {
      expect((await imported(entityType, b)).body).toMatchObject({ created: 0, errors: [{ index: 0 }] });
      expect((await imported(entityType, a)).body).toMatchObject({ created: 1, errors: [] });
    }
  });

  it('B3: the import dedupe counts only the client imported into', async () => {
    const { owner, member, orgId, orgB } = await setup();
    const onlyB = uniqEmail('dedupe-b');
    await owner.post(contacts, { name: 'In B', email: onlyB, orgId: orgB });
    const inA = uniqEmail('dedupe-a');
    await owner.post(contacts, { name: 'In A', email: inA, orgId });
    const rows = [{ name: 'New to A', email: onlyB }, { name: 'Again', email: inA }];
    const dry = await member.post(c(orgId, '/import'), { entityType: 'contact', dedupeBy: 'email', dryRun: true, rows });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect((dry.body as unknown as { rows: Array<{ verdict: string }> }).rows.map((r) => r.verdict), 'B\'s address is not revealed as a duplicate').toEqual(['create', 'skip']);
    const real = await member.post(c(orgId, '/import'), { entityType: 'contact', dedupeBy: 'email', rows });
    expect([real.body.created, real.body.skipped], JSON.stringify(real.body)).toEqual([1, 1]);
    const mine = ((await member.get(contacts)).body as unknown as ContactList).contacts.map((x) => x.name);
    expect(mine).toContain('New to A');
  });

  it('lead bind: another client\'s contact is refused, and a not-assigned one is assigned as it binds', async () => {
    const { owner, member, orgId, orgB, a, b, none } = await setup();
    const lead = getToggleDefault(LEAD_INTEL_TOGGLE);
    if (lead) await saveConfig({ ...lead, status: 'on' }, 'test');
    const leads = `/host/openwop-app/crm/clients/${encodeURIComponent(orgId)}/leads`;
    expect((await member.post(leads, { contactId: b })).status, 'invisible to the member').toBe(404);
    expect((await member.post(leads, { contactId: none })).status, 'not-assigned: invisible to a client member').toBe(404);
    const across = await owner.post(leads, { contactId: b });
    expect([across.status, reasonOf(across.body)]).toEqual([409, 'contact_in_other_client']);
    expect(await orgOf(owner, b)).toBe(orgB);
    expect((await member.post(leads, { contactId: a })).status).toBe(201);
    const bound = await owner.post(leads, { contactId: none });
    expect(bound.status, JSON.stringify(bound.body)).toBe(201);
    expect(await orgOf(owner, none)).toBe(orgId);
  });
});

// ADR-1346 P2 — the plan limit on contacts. A member, a workflow step and an import are
// refused at it; a visitor's form answer or booking never is.
describe('ADR-1346 P2 — the plan limit on contacts', () => {
  const contacts = '/host/openwop-app/crm/contacts';
  interface Limited { details?: Record<string, unknown>; message?: string; overPlan?: unknown; planLimit?: unknown }
  const said = (r: Res): Limited => r.body as unknown as Limited;
  const billing = (status: 'on' | 'off'): Promise<unknown> => saveConfig({ id: 'billing', status, bucketUnit: 'tenant', salt: 'billing' }, 'test');
  const limit = (max: number): void => { process.env.OPENWOP_BILLING_PLAN_LIMITS = JSON.stringify({ free: { contacts: max } }); };
  beforeAll(async () => {
    await billing('on');
    await enableCrm('on');
    const forms = getToggleDefault('forms');
    if (forms) await saveConfig({ ...forms, status: 'on' }, 'test');
  });
  afterEach(() => { delete process.env.OPENWOP_BILLING_PLAN_LIMITS; delete process.env.OPENWOP_BILLING_EXEMPT_TENANTS; });
  afterAll(() => billing('off'));

  /** A workspace that already has two contacts, one of them in a client. */
  async function withTwo() {
    const { owner, member, memberId, orgId } = await ownerWithMember('editor');
    const first = await owner.post(contacts, { name: 'One', email: uniqEmail('one'), orgId });
    const second = await owner.post(contacts, { name: 'Two', email: uniqEmail('two') });
    expect([first.status, second.status], JSON.stringify(second.body)).toEqual([201, 201]);
    const tenantId = (first.body as unknown as ContactRow).tenantId!;
    return { owner, member, memberId, orgId, tenantId, first: first.body.contactId, count: async () => (await listContacts(tenantId)).length };
  }
  const row = (who: string): { name: string; email: string } => ({ name: who, email: uniqEmail(who) });

  it('a member is refused at the limit, existing contacts still work, and a deleted one makes room', async () => {
    const { owner, first, tenantId, count } = await withTwo();
    limit(3);
    expect((await owner.post(contacts, row('three'))).status).toBe(201);
    const over = await owner.post(contacts, row('four'));
    expect(over.status, JSON.stringify(over.body)).toBe(403);
    expect(said(over).details).toMatchObject({ reason: 'plan_limit_reached', limitKey: 'contacts', limit: 3, count: 3, planPath: '/billing' });
    expect(said(over).message).not.toMatch(/[$€£]/); // no price, ever
    expect(await count()).toBe(3);
    expect((await owner.patch(`${contacts}/${encodeURIComponent(first)}`, { stage: 'customer' })).status, 'an existing one is still edited').toBe(200);
    process.env.OPENWOP_BILLING_EXEMPT_TENANTS = tenantId;
    expect((await owner.post(contacts, row('exempt'))).status, 'an exempt workspace has no limit').toBe(201);
    delete process.env.OPENWOP_BILLING_EXEMPT_TENANTS;
    for (const c of (await listContacts(tenantId)).slice(0, 2)) await deleteContact(c.contactId);
    expect((await owner.post(contacts, row('fits again'))).status).toBe(201);
  });

  it('no number for the plan is no limit; sample contacts and merged ones do not count', async () => {
    const { owner, tenantId, first } = await withTwo();
    process.env.OPENWOP_BILLING_PLAN_LIMITS = JSON.stringify({ free: { clients: 1 } });
    const third = await owner.post(contacts, row('three'));
    expect(third.status).toBe(201);
    await createContact({ tenantId, contactId: `crm:demo-crm-limit-${n++}`, name: 'Sample' });
    await mergeContacts(tenantId, first, third.body.contactId, 'test');
    limit(3);
    expect((await owner.post(contacts, row('last that fits'))).status, 'two real ones were in use').toBe(201);
    expect((await owner.post(contacts, row('over'))).status).toBe(403);
  });

  it('a form answer and a booking over the limit still make a contact, and the page says it is over', async () => {
    const { owner, member, tenantId, orgId, count } = await withTwo();
    limit(2);
    expect(said(await owner.get(`${contacts}/access`)).overPlan, 'at the limit is not over it').toBeUndefined();
    const draft = await createForm({ tenantId, orgId, title: 'Contact', fields: [{ key: 'name', label: 'Name', type: 'text', required: true }, { key: 'email', label: 'Email', type: 'email', required: false }], createToContact: true, createdBy: 'own' });
    const form = (await setFormStatus(tenantId, orgId, draft.formId, 'published'))!;
    const visitor = row('visitor');
    const { submissionId } = await recordSubmission(form, validateValues(form, visitor), {});
    const landed = await findContactByEmail(tenantId, visitor.email, { orgId });
    expect(landed, 'the lead is kept').not.toBeNull();
    expect(await getSubmission(tenantId, orgId, form.formId, submissionId)).toMatchObject({ contactId: landed!.contactId, contactCreated: true });
    expect(await ensureContact({ tenantId, orgId, ...row('booker'), actor: 'public:booking' }), 'the booking, chat and checkout lane').not.toBeNull();
    expect(await count()).toBe(4);
    expect(said(await owner.get(`${contacts}/access`)).overPlan).toEqual({ limitKey: 'contacts', limit: 2, count: 4 });
    expect(said(await member.get(`${contacts}/access`)).overPlan, 'a client\'s member does not see every contact').toBeUndefined();
    expect((await owner.post(contacts, row('by hand'))).status, 'by hand is still refused').toBe(403);
  });

  it('an import that does not fit is refused before its first row and says how many would; one that fits goes in whole', async () => {
    const { owner, orgId, tenantId, count } = await withTwo();
    const known = (await listContacts(tenantId)).find((c) => c.orgId === orgId)!.email!;
    limit(4);
    // Three new people, one already here, one with no name: three would be created and two fit.
    const three = [row('a'), row('b'), row('c')];
    const rows = [...three, { name: 'Known', email: known }, { email: uniqEmail('nameless') }];
    const dry = await owner.post(c(orgId, '/import'), { entityType: 'contact', dedupeBy: 'email', dryRun: true, rows });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body.created).toBe(3);
    expect(said(dry).planLimit).toEqual({ limitKey: 'contacts', limit: 4, count: 2, batch: 3, fits: 2 });
    const over = await owner.post(c(orgId, '/import'), { entityType: 'contact', dedupeBy: 'email', rows });
    expect(over.status, JSON.stringify(over.body)).toBe(403);
    expect(said(over).details).toMatchObject({ reason: 'plan_limit_reached', limitKey: 'contacts', limit: 4, count: 2, batch: 3, fits: 2 });
    expect(await count(), 'nothing was written').toBe(2);

    // Two new ones fit. Rows that create nothing do not use up room.
    const fits = await owner.post(c(orgId, '/import'), { entityType: 'contact', dedupeBy: 'email', rows: rows.slice(1) });
    expect(fits.status, JSON.stringify(fits.body)).toBe(200);
    expect([fits.body.created, fits.body.skipped, fits.body.errors.length]).toEqual([2, 1, 1]);
    expect(await count()).toBe(4);
    // Full, and a file of people already here is still answered, not refused.
    const again = await owner.post(c(orgId, '/import'), { entityType: 'contact', dedupeBy: 'email', rows: rows.slice(1) });
    expect([again.status, again.body.created, again.body.skipped], JSON.stringify(again.body)).toEqual([200, 0, 3]);
    expect((await owner.post(c(orgId, '/import'), { entityType: 'company', rows: [{ name: 'Not a contact' }] })).body.created, 'companies have no limit').toBe(1);
  });

  it('a workflow step is refused like a member, gets its own contact back on a retry, and cannot pass one off as a sample', async () => {
    const { memberId, tenantId, count } = await withTwo();
    limit(3);
    const crm = buildHostSurfaceBundle({ tenantId, runId: `run-limit-${n++}`, actingUserId: memberId }).features.crm!;
    await expect(crm.createContact!({ contactId: `crm:demo-crm-forged-${n++}`, name: 'Free ride' })).rejects.toMatchObject({ httpStatus: 400 });
    const contactId = `crm:limit-${n++}`;
    expect(await crm.createContact!({ contactId, name: 'Fits' })).toMatchObject({ contact: { contactId } });
    expect(await crm.createContact!({ contactId, name: 'Again' }), 'a retry at the limit').toMatchObject({ contact: { contactId, name: 'Fits' } });
    await expect(crm.createContact!({ contactId: `crm:limit-${n++}`, name: 'Over' })).rejects.toMatchObject({ httpStatus: 403, details: { reason: 'plan_limit_reached', limitKey: 'contacts' } });
    expect(await count()).toBe(3);
  });
});
