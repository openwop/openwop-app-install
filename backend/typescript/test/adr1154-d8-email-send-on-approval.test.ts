/**
 * ADR 1154 D8 — a send review submitted with `sendOnApproval` sends once approved.
 *
 *   - the flag rides the approval row and its review digest (the approver
 *     approves a send they were shown); a review without it keeps the old digest;
 *   - approving a flagged review sends the campaign through the approver's own
 *     brokered connection (the same `sendCampaign` path as the Send button);
 *   - approving an unflagged review only marks it approved (unchanged behaviour);
 *   - a send that cannot happen (no connection) leaves the campaign `approved`
 *     and the decision standing.
 *
 * Sabotage witnesses: dropping the `sendOnApproval` line in `decideEmailSend`
 * reds "approving a flagged review sends it"; dropping the flag from
 * `emailSendReviewHash` reds "the flag rides the digest"; making
 * `sendApprovedCampaign` rethrow reds "a send that cannot happen…".
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const providerFor = vi.hoisted(() => ({ fn: null as null | ((deps: { actingUserId: string }) => Promise<unknown>) }));
vi.mock('../src/features/email/brokeredProvider.js', async (orig) => {
  const real = await orig<typeof import('../src/features/email/brokeredProvider.js')>();
  return { ...real, makeBrokeredCampaignProvider: async (deps: { actingUserId: string }) => (providerFor.fn ? providerFor.fn(deps) : real.makeBrokeredCampaignProvider(deps as never)) };
});

import { bootPlanningApp, makeClient, enableToggle, uniqEmail, type Client, type Res } from './planningHarness.js';
import { getApproval } from '../src/host/approvalService.js';
import { emailSendReviewHash, submitForReview } from '../src/features/email/sendApproval.js';
import { getCampaign, type EmailMessage } from '../src/features/email/emailService.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { OpenwopError } from '../src/types.js';

let BASE = '';
let closeApp: () => Promise<void>;
let n = 0;

beforeAll(async () => {
  const h = await bootPlanningApp(); BASE = h.base; closeApp = h.close;
  process.env.OPENWOP_EMAIL_LINK_BASE_URL = 'https://app.example';
  delete process.env.OPENWOP_DEMO_MODE;
  for (const id of ['users', 'crm', 'email', 'email-approval-gate']) await enableToggle(id, 'on');
});
afterAll(async () => { await enableToggle('email-approval-gate', 'off'); await closeApp(); });
afterEach(() => { providerFor.fn = null; vi.restoreAllMocks(); });

const client = (): Client => makeClient(() => BASE);
const E = (orgId: string, s = ''): string => `/host/openwop-app/email/orgs/${encodeURIComponent(orgId)}${s}`;

async function signup(c: Client, tenantId: string): Promise<string> {
  const r: Res<{ user: { userId: string } }> = await c.post('/host/openwop-app/test/login', { email: uniqEmail('d8em'), tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user.userId;
}

/** An org with an owner, an admin (the approver) and an editor (the submitter). */
async function team() {
  const tenantId = `org:d8em-${Date.now()}-${n++}`;
  const owner = client(); await signup(owner, tenantId);
  const org: Res<{ orgId: string }> = await owner.post('/host/openwop-app/orgs', { name: 'Agency' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const orgId = org.body.orgId;
  const admin = client(); const adminId = await signup(admin, tenantId);
  const editor = client(); const editorId = await signup(editor, tenantId);
  for (const [subject, roles] of [[adminId, ['admin']], [editorId, ['editor']]] as const) {
    const r = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'M', subject, roles });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  }
  expect((await owner.put(E(orgId, '/settings'), { senderAddress: 'news@agency.test' })).status).toBe(200);
  const tpl: Res<{ templateId: string }> = await editor.post(E(orgId, '/templates'), { name: 'Launch', subject: 'Big news', body: 'Hello {{contact.name}}' });
  const cmp: Res<{ campaignId: string }> = await editor.post(E(orgId, '/campaigns'), { templateId: tpl.body.templateId });
  expect(cmp.status, JSON.stringify(cmp.body)).toBe(201);
  for (const x of ['a', 'b']) await createContact({ tenantId, name: x, email: `${x}-${n}@x.test`, stage: 'lead' });
  return { tenantId, orgId, admin, adminId, editorId, campaignId: cmp.body.campaignId };
}

async function approve(c: Client, approvalId: string) {
  const row = await getApproval(approvalId);
  return c.post(`/host/openwop-app/approvals/${approvalId}/claim`, { expectedContentHash: row?.emailSend?.reviewHash });
}

describe('ADR 1154 D8 — send on approval', () => {
  it('the flag rides the approval row and its digest; an unflagged review keeps the old digest', async () => {
    const t = await team();
    const { approval } = await submitForReview(t.tenantId, t.orgId, t.campaignId, t.editorId, undefined, { sendOnApproval: true });
    const row = (await getApproval(approval.approvalId))!;
    expect(row.emailSend?.sendOnApproval).toBe(true);
    expect(row.proposal).toContain('approving sends it');
    expect(row.emailSend?.reviewHash).toBe(emailSendReviewHash(row.emailSend!));
    const unflagged = { ...row.emailSend! };
    delete unflagged.sendOnApproval;
    expect(emailSendReviewHash(unflagged)).not.toBe(row.emailSend?.reviewHash);
  });

  it('approving a flagged review sends it through the approver\'s connection', async () => {
    const t = await team();
    const delivered: EmailMessage[] = [];
    const actors: string[] = [];
    providerFor.fn = async (deps) => { actors.push(deps.actingUserId); return { id: 'test-transport', send: async (m: EmailMessage) => { delivered.push(m); } }; };
    const { approval } = await submitForReview(t.tenantId, t.orgId, t.campaignId, t.editorId, undefined, { sendOnApproval: true });
    const r = await approve(t.admin, approval.approvalId);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status).toBe('sent');
    expect(actors).toEqual([t.adminId]);
    expect(delivered.length).toBe(2);
  });

  it('approving an unflagged review only marks it approved', async () => {
    const t = await team();
    providerFor.fn = async () => { throw new Error('must not build a provider'); };
    const { approval } = await submitForReview(t.tenantId, t.orgId, t.campaignId, t.editorId, undefined);
    expect((await approve(t.admin, approval.approvalId)).status).toBe(200);
    expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status).toBe('approved');
  });

  it('a send that cannot happen leaves the campaign approved and the decision standing', async () => {
    const t = await team();
    providerFor.fn = async () => { throw new OpenwopError('credential_required', 'Connect an email account.', 409, {}); };
    const { approval } = await submitForReview(t.tenantId, t.orgId, t.campaignId, t.editorId, undefined, { sendOnApproval: true });
    expect((await approve(t.admin, approval.approvalId)).status).toBe(200);
    expect((await getApproval(approval.approvalId))?.status).toBe('approved');
    expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status).toBe('approved');
  });
});
