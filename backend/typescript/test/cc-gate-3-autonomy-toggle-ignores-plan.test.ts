/**
 * CC-GATE-3 — an exempt operator's run freezes an autonomy policy in a workspace
 * whose plan lacks `marketing`; a non-exempt customer's never does.
 *
 * MEASURED on prod 2026-11-16 (run b34a112d): a listed operator in a workspace whose
 * plan lacks the `marketing` bundle started a campaign orchestration through the
 * Strategist. The chat tool carries the operator's plan exemption (ADR 1108), but
 * `autonomyToggleOn` resolved the toggles through the plan entitlement for the
 * bare tenant (no exemption) and said OFF. The run froze no policy, and the kernel autonomy gate decided `legacy`
 * (`legacy: true` in its output): a plain approval the requester approved themselves.
 *
 * The fix keeps the plan check (a frozen policy is bounded auto-approval, a paid
 * capability) and lets only the run's ADR 1108 exemption, re-checked against the
 * allowlist, through it. Every caller that holds a run passes that scope.
 *
 * Sabotage witnesses: drop the exemption from `autonomyToggleOn` (main's code) → the
 * operator cases go red; make it toggle-only → the customer contributor cases go red.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createScopedAgentToolProvider, type AgentToolCallScope } from '../src/host/agentToolProvider.js';
import { CAMPAIGN_ORCH_RUN_TOOL_ID } from '../src/features/campaign-orchestration/agentTools.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createPage } from '../src/features/cms/cmsService.js';
import { bindClientPresetIfAbsent } from '../src/host/autonomyPolicy/store.js';
import { clientPolicyGatesPublish } from '../src/features/cms/contentApproval.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { AUTONOMY_TOGGLE, decideGate } from '../src/host/autonomyPolicy/index.js';
import { autonomyToggleOn } from '../src/host/autonomyPolicy/service.js';
import { AUTONOMY_STAMP_KEY } from '../src/host/autonomyPolicy/frozen.js';
import { campaignAutonomyContributor } from '../src/features/campaign-orchestration/autonomyStamp.js';
import { clientAutonomyContributor } from '../src/features/campaign-ops/autonomyStamp.js';
import { CAMPAIGN_RUN_TAG_KEY } from '../src/host/campaignRefs.js';

const OPERATOR_PERSONAL = 'user:gate3-operator';
const CUSTOMER_PERSONAL = 'user:gate3-customer';
const FREE_WS = 'ws:cc-gate-3-free';
let server: http.Server;
let storage: Storage;
let briefId = '';
let orgId = '';
let operatorTag: unknown;
const saved: Record<string, string | undefined> = {};
const ENV = {
  OPENWOP_STORAGE_DSN: 'memory://',
  OPENWOP_SESSION_SECRET: 'test-session-secret-at-least-32-characters-long',
  OPENWOP_SUPERADMIN_TENANTS: OPERATOR_PERSONAL,
  OPENWOP_BILLING_BUNDLE_PRICES: JSON.stringify({ price_mktg: 'marketing' }),
  OPENWOP_BILLING_PLAN_FEATURES: JSON.stringify({ free: ['billing'], pro: ['billing'] }),
};

async function setToggle(id: string, status: 'on' | 'off'): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status }, 'test');
}
function call(scope: Omit<AgentToolCallScope, 'runId'>, name: string, input: Record<string, unknown>) {
  return createScopedAgentToolProvider({ runId: 'run-gate3', ...scope }).executeTool({ name, input });
}
const operator = { tenantId: FREE_WS, actingUserId: 'gate3-operator', personalTenant: OPERATOR_PERSONAL, planExempt: true };
const customer = { tenantId: FREE_WS, actingUserId: 'gate3-customer', personalTenant: CUSTOMER_PERSONAL };

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
  for (const id of ['campaign-brief', 'campaign-orchestration', 'campaign-channels', 'billing', AUTONOMY_TOGGLE]) await setToggle(id, 'on');
  const org = await createOrg({ tenantId: FREE_WS, createdBy: 'gate3-operator', name: 'Gate3 Co', ownerSubject: 'gate3-operator' });
  orgId = org.orgId;
  briefId = (await createBrief(FREE_WS, org.orgId, 'gate3-operator', { name: 'Gate3 Launch', productName: 'Acme' })).id;
});
afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await new Promise<void>((res) => server.close(() => res()));
});

describe('CC-GATE-3 — an exempt operator in a workspace without marketing', () => {
  it('the access read says ON for the operator\'s exemption, and OFF for the bare tenant (the plan still applies)', async () => {
    expect(await autonomyToggleOn(FREE_WS, { tenantId: FREE_WS, planExempt: true, personalTenant: OPERATOR_PERSONAL })).toBe(true);
    expect(await autonomyToggleOn(FREE_WS)).toBe(false);
  });

  it('an orchestration started through the Strategist tool freezes a policy, so its gates are not legacy', async () => {
    const res = await call(operator, CAMPAIGN_ORCH_RUN_TOOL_ID, { briefId });
    expect(res.isError, res.content).toBeFalsy();
    const { runId } = JSON.parse(res.content) as { runId: string };
    const run = await storage.getRun(runId);
    expect(run?.metadata).toMatchObject({ planExempt: true });
    expect(run?.metadata?.[AUTONOMY_STAMP_KEY]).toBeDefined();
    operatorTag = run?.metadata?.[CAMPAIGN_RUN_TAG_KEY];
    expect(operatorTag).toBeDefined();
    const verdict = decideGate({ run: run!, actionClass: 'plan.approve', facts: {}, toggleOn: await autonomyToggleOn(FREE_WS) });
    expect(verdict.mode).toBe('approve');
    if (verdict.mode === 'approve') expect(verdict.interruptData.autonomy).toMatchObject({ actionClass: 'plan.approve' });
  });
});

describe('CC-GATE-3 — controls', () => {
  it('a non-exempt customer in the same workspace keeps today\'s behaviour: refused at the plan gate, no run', async () => {
    const before = (await storage.listRuns({ tenantId: FREE_WS, limit: 500 })).map((r) => r.runId);
    const res = await call(customer, CAMPAIGN_ORCH_RUN_TOOL_ID, { briefId });
    const body = JSON.parse(res.content) as { error?: string; runId?: string };
    expect(body.error, res.content).toBe('not_entitled');
    expect(body.runId).toBeUndefined();
    // No run was created for the customer, so no autonomy policy froze and no gate
    // could open, whatever the toggle-only read says.
    const after = (await storage.listRuns({ tenantId: FREE_WS, limit: 500 })).map((r) => r.runId);
    expect(after).toEqual(before);
  });

  it('the campaign stamp contributor freezes nothing for a non-exempt run, or a forged exemption, on the same campaign tag', async () => {
    expect(operatorTag).toBeDefined();
    expect(await campaignAutonomyContributor({ tenantId: FREE_WS, metadata: { [CAMPAIGN_RUN_TAG_KEY]: operatorTag } })).toEqual({});
    // `planExempt` is a reserved key a caller cannot set; even if one appeared, the
    // allowlist re-check refuses a person who is not listed.
    expect(await campaignAutonomyContributor({ tenantId: FREE_WS, metadata: { [CAMPAIGN_RUN_TAG_KEY]: operatorTag, planExempt: true, personalTenant: CUSTOMER_PERSONAL } })).toEqual({});
    const op = await campaignAutonomyContributor({ tenantId: FREE_WS, metadata: { [CAMPAIGN_RUN_TAG_KEY]: operatorTag, planExempt: true, personalTenant: OPERATOR_PERSONAL } });
    expect(op[AUTONOMY_STAMP_KEY]).toBeDefined();
  });

  it('the client stamp contributor freezes nothing for a non-exempt client-bound run (any run creation, not only campaign lanes)', async () => {
    const bound = { 'openwop-app.campaignOps': { orgId } };
    expect(await clientAutonomyContributor({ tenantId: FREE_WS, metadata: bound })).toEqual({});
    expect(await clientAutonomyContributor({ tenantId: FREE_WS, metadata: { ...bound, planExempt: true, personalTenant: CUSTOMER_PERSONAL } })).toEqual({});
    const op = await clientAutonomyContributor({ tenantId: FREE_WS, metadata: { ...bound, planExempt: true, personalTenant: OPERATOR_PERSONAL } });
    expect(op[AUTONOMY_STAMP_KEY]).toBeDefined();
  });

  it('the autonomy toggle OFF still means off (today\'s posture)', async () => {
    await setToggle(AUTONOMY_TOGGLE, 'off');
    try {
      expect(await autonomyToggleOn(FREE_WS, { tenantId: FREE_WS, planExempt: true, personalTenant: OPERATOR_PERSONAL })).toBe(false);
    } finally {
      await setToggle(AUTONOMY_TOGGLE, 'on');
    }
  });
});

// Campaign Studio GOV-02 × CC-GATE-3 (post-merge review of #7143). A client's
// autonomy policy gates publishing that client's pages only while autonomy is on
// (`clientPolicyGatesPublish` → `autonomyToggleOn`), an ACCESS read. The operator's
// agents pass their run's exemption and are gated; the cms route sites passed none,
// so the same operator in person was not. The routes now pass the request's scope
// (`planExemptScopeOfRequest`). Two admins of one client bound to
// `review-everything@1`: only the listed operator's direct publish is refused,
// which shows the exemption decides it, not the policy alone.
// Sabotage: drop the exemption at the publish route, or in
// `clientPolicyGatesPublish`'s call to `autonomyToggleOn` → the operator's publish is 200.
describe('CC-GATE-3 — a client policy gates the listed operator in person, as it gates their agents', () => {
  let ws = '';
  let clientOrg = '';
  let operatorCookie = '';
  let customerCookie = '';
  const cookieFor = (userId: string, personalTenant: string): string => {
    const now = Math.floor(Date.now() / 1000);
    return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: ws, tier: 'user', userId, personalTenant, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
  };
  type Res = { status: number; body: { status?: string; pendingApproval?: boolean; page?: { status?: string } | null; experimentId?: string; versions?: Array<{ versionId: string; snapshot: { title: string } }>; details?: { gate?: string; reason?: string } } };
  const call = async (cookie: string, method: string, path: string, body: unknown = {}): Promise<Res> => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/host/openwop-app${path}`, { method, headers: { cookie, 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) as Res['body'] : {} };
  };
  const cmsPath = (s: string): string => `/cms/orgs/${encodeURIComponent(clientOrg)}${s}`;
  const publish = (cookie: string, pageId: string): Promise<Res> => call(cookie, 'POST', cmsPath(`/pages/${pageId}/publish`));
  /** A live page with an older published version (v1), built by the customer,
   *  whose publish the client policy does not gate. */
  const pageWithHistory = async (): Promise<{ pageId: string; v1: string }> => {
    const pageId = await draft('V1 Title');
    expect((await publish(customerCookie, pageId)).status).toBe(200);
    expect((await call(customerCookie, 'POST', cmsPath(`/pages/${pageId}/unpublish`))).status).toBe(200);
    expect((await call(customerCookie, 'PATCH', cmsPath(`/pages/${pageId}`), { title: 'V2 Title', sections: [{ type: 'hero', data: { heading: 'Two' } }] })).status).toBe(200);
    expect((await publish(customerCookie, pageId)).status).toBe(200);
    const v1 = (await call(customerCookie, 'GET', cmsPath(`/pages/${pageId}/versions`))).body.versions!.find((v) => v.snapshot.title === 'V1 Title')!.versionId;
    return { pageId, v1 };
  };
  const runningExperiment = async (pageId: string, v1: string): Promise<string> => {
    const exps = cmsPath(`/pages/${pageId}/experiments`);
    const e = await call(customerCookie, 'POST', exps, { name: 'Hero test', variants: [{ key: 'control', versionId: null, weight: 50 }, { key: 'legacy', versionId: v1, weight: 50 }] });
    expect(e.status, JSON.stringify(e.body)).toBe(201);
    expect((await call(customerCookie, 'POST', `${exps}/${e.body.experimentId}/start`)).status).toBe(200);
    return `${exps}/${e.body.experimentId}`;
  };
  const draft = async (title: string): Promise<string> =>
    (await createPage({ tenantId: ws, orgId: clientOrg, title, createdBy: 'seed', sections: [{ type: 'hero', data: { heading: 'Hi' } }] })).pageId;

  beforeAll(async () => {
    for (const id of ['cms']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
    const gate = getToggleDefault('cms-approval-gate'); if (gate) await saveConfig({ ...gate, status: 'off' }, 'test');
    ws = (await createWorkspace({ name: 'Free Agency', ownerSubject: 'oidc:gate3-cms-owner' })).tenantId;
    // Each person's durable row lives in their own personal (home) tenant, as in
    // production: that is the row the org-scope check resolves the caller to.
    const operatorId = (await upsertFromPrincipal({ tenantId: OPERATOR_PERSONAL, principalId: 'oidc:gate3-cms-operator', source: 'oidc' })).userId;
    const customerId = (await upsertFromPrincipal({ tenantId: CUSTOMER_PERSONAL, principalId: 'oidc:gate3-cms-customer', source: 'oidc' })).userId;
    clientOrg = (await createOrg({ tenantId: ws, createdBy: 'seed', name: 'Client (synthetic)' })).orgId;
    for (const subject of [operatorId, customerId]) {
      await createMember({ tenantId: ws, orgId: ws, subject, displayName: subject, roles: ['viewer'] });
      await createMember({ tenantId: ws, orgId: clientOrg, subject, displayName: subject, roles: ['admin'] });
    }
    expect(await bindClientPresetIfAbsent(ws, clientOrg, 'review-everything@1', 'test')).toBe(true);
    operatorCookie = cookieFor(operatorId, OPERATOR_PERSONAL);
    customerCookie = cookieFor(customerId, CUSTOMER_PERSONAL);
  });

  it('the gate predicate: off on the plan alone, on with a holding exemption, off when the exemption does not re-check', async () => {
    expect(await clientPolicyGatesPublish(ws, clientOrg), 'no exemption: the plan lacks the feature').toBe(false);
    expect(await clientPolicyGatesPublish(ws, clientOrg, { tenantId: ws, planExempt: true, personalTenant: OPERATOR_PERSONAL })).toBe(true);
    expect(await clientPolicyGatesPublish(ws, clientOrg, { tenantId: ws, planExempt: true, personalTenant: CUSTOMER_PERSONAL }), 'a stamp alone grants nothing').toBe(false);
  });

  it('direct publish: refused for the listed operator, allowed for an ordinary admin of the same client', async () => {
    const op = await publish(operatorCookie, await draft('Operator page'));
    expect(op.status, JSON.stringify(op.body)).toBe(409);
    expect(op.body.details?.gate).toBe('cms-approval-gate');
    const cu = await publish(customerCookie, await draft('Customer page'));
    expect(cu.status, JSON.stringify(cu.body)).toBe(200);
    expect(cu.body.status).toBe('published');
  });

  // #7180 review — the two other person-in-request lanes that put content live.
  it('experiment promote: the listed operator\'s promote is queued for review, an ordinary admin\'s goes live', async () => {
    const a = await pageWithHistory();
    const op = await call(operatorCookie, 'POST', `${await runningExperiment(a.pageId, a.v1)}/promote`, { variantKey: 'legacy' });
    expect(op.status, JSON.stringify(op.body)).toBe(200);
    expect([op.body.pendingApproval, op.body.page?.status], 'not live: the inbox decides').toEqual([true, 'in_review']);
    const b = await pageWithHistory();
    const cu = await call(customerCookie, 'POST', `${await runningExperiment(b.pageId, b.v1)}/promote`, { variantKey: 'legacy' });
    expect(cu.status, JSON.stringify(cu.body)).toBe(200);
    expect([cu.body.pendingApproval, cu.body.page?.status]).toEqual([false, 'published']);
  });

  it('SEO on a live page: refused for the listed operator, allowed for an ordinary admin', async () => {
    const pageId = await draft('SEO page');
    expect((await publish(customerCookie, pageId)).status).toBe(200);
    const seo = `/publishing/orgs/${encodeURIComponent(clientOrg)}/pages/${pageId}/seo`;
    const op = await call(operatorCookie, 'PUT', seo, { title: 'Operator title' });
    expect(op.status, JSON.stringify(op.body)).toBe(409);
    expect(op.body.details?.gate).toBe('cms-approval-gate');
    const cu = await call(customerCookie, 'PUT', seo, { title: 'Customer title' });
    expect(cu.status, JSON.stringify(cu.body)).toBe(200);
  });

  it('approving your own submission: the listed operator is refused while another admin can approve', async () => {
    const pageId = await draft('Self approval page');
    expect((await call(operatorCookie, 'POST', cmsPath(`/pages/${pageId}/submit`))).status).toBe(200);
    const self = await call(operatorCookie, 'POST', cmsPath(`/pages/${pageId}/approve`));
    expect(self.status, JSON.stringify(self.body)).toBe(403);
    expect(self.body.details?.reason).toBe('separation-of-duties');
    expect((await call(customerCookie, 'POST', cmsPath(`/pages/${pageId}/approve`))).status).toBe(200);
  });
});
