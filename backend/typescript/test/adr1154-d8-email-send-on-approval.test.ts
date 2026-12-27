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
// Post-merge review of #7109 — an access store that cannot be read, for one case.
const accessRead = vi.hoisted(() => ({ fails: false }));
vi.mock('../src/host/accessControlService.js', async (orig) => {
  const real = await orig<typeof import('../src/host/accessControlService.js')>();
  return { ...real, resolveEffectiveAccess: (...a: Parameters<typeof real.resolveEffectiveAccess>) => (accessRead.fails ? Promise.reject(new Error('access store down')) : real.resolveEffectiveAccess(...a)) };
});
vi.mock('../src/features/email/brokeredProvider.js', async (orig) => {
  const real = await orig<typeof import('../src/features/email/brokeredProvider.js')>();
  return { ...real, makeBrokeredCampaignProvider: async (deps: { actingUserId: string }) => (providerFor.fn ? providerFor.fn(deps) : real.makeBrokeredCampaignProvider(deps as never)) };
});

import { bootPlanningApp, makeClient, enableToggle, uniqEmail, type Client, type Res } from './planningHarness.js';
import { getApproval } from '../src/host/approvalService.js';
import { emailSendReviewHash, submitForReview } from '../src/features/email/sendApproval.js';
import { getCampaign, setEmailSender, __setBeforePinHookForTests, type EmailMessage, type EmailTemplate } from '../src/features/email/emailService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { OpenwopError } from '../src/types.js';
import { processScheduledSends, isScheduledSendSweepRunning, runScheduledSend } from '../src/features/email/scheduledSendSweep.js';
import { dueIndex, eraseScheduleSubject, getSchedule, recipientDueAt, recordTestSend, scheduleCampaign, scheduleReadiness, schedules } from '../src/features/email/scheduledSends.js';
import { zonedWallTimeToInstant } from '../src/host/localClock.js';
import { buildFeatureSurfaces } from '../src/host/featureSurfaces.js';
import { createAgentToolProvider } from '../src/host/agentToolProvider.js';
import { EMAIL_SCHEDULE_TOOL_ID } from '../src/features/email/agentTools.js';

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
afterEach(() => { providerFor.fn = null; accessRead.fails = false; __setBeforePinHookForTests(null); vi.restoreAllMocks(); });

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
  expect((await owner.put(E(orgId, '/settings'), { senderAddress: 'news@agency.test', postalAddress: 'Agency Ltd, 1 Test Street, Testville, TS 00001' })).status).toBe(200);
  const tpl: Res<{ templateId: string }> = await editor.post(E(orgId, '/templates'), { name: 'Launch', subject: 'Big news', body: 'Hello {{contact.name}}' });
  const cmp: Res<{ campaignId: string }> = await editor.post(E(orgId, '/campaigns'), { templateId: tpl.body.templateId });
  expect(cmp.status, JSON.stringify(cmp.body)).toBe(201);
  for (const x of ['a', 'b']) await createContact({ tenantId, name: x, email: `${x}-${n}@x.test`, stage: 'lead' });
  return { tenantId, orgId, admin, adminId, editor, editorId, campaignId: cmp.body.campaignId };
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
    // The approver and the submitter are both told, with the reason.
    for (const who of [t.admin, t.editor]) {
      const inbox: Res<{ notifications: Array<{ type: string; message: string; actionUrl?: string; priority: string }> }> = await who.get('/host/openwop-app/notifications?limit=50');
      expect(inbox.body.notifications.filter((x) => x.type === 'approval.email-send-held'))
        .toMatchObject([{ message: 'Connect an email account.', actionUrl: '/email', priority: 'high' }]);
    }
  });

  const notSent = async (who: Client) => {
    const inbox: Res<{ notifications: Array<{ type: string; title: string; priority: string }> }> = await who.get('/host/openwop-app/notifications?limit=50');
    return inbox.body.notifications.filter((x) => x.type === 'approval.email-send-held');
  };

  it('one notice that cannot be written does not keep the others from theirs', async () => {
    const t = await team();
    providerFor.fn = async () => { throw new OpenwopError('credential_required', 'Connect an email account.', 409, {}); };
    const { approval } = await submitForReview(t.tenantId, t.orgId, t.campaignId, t.editorId, undefined, { sendOnApproval: true });
    const store = hostExtStorage();
    const insert = store.insertNotification.bind(store);
    vi.spyOn(store, 'insertNotification').mockImplementation(async (record) => {
      if (record.recipientUserId === t.adminId) throw new Error('inbox down');
      return insert(record);
    });
    expect((await approve(t.admin, approval.approvalId)).status).toBe(200);
    expect(await notSent(t.admin)).toHaveLength(0);
    expect(await notSent(t.editor)).toHaveLength(1);
  });

  it('a list longer than one batch is a normal notice; a failed address is a high one', async () => {
    for (const [fails, priority] of [[false, 'normal'], [true, 'high']] as const) {
      const t = await team();
      // One pass sends to at most 50 people; the team has 2 already.
      if (!fails) await Promise.all(Array.from({ length: 50 }, (_, i) => createContact({ tenantId: t.tenantId, name: `x${i}`, email: `x${i}-${n}@x.test`, stage: 'lead' })));
      providerFor.fn = async () => ({ id: 'test-transport', send: async (m: EmailMessage) => { if (fails && m.to.startsWith('a-')) throw new Error('mailbox_refused'); } });
      const { approval } = await submitForReview(t.tenantId, t.orgId, t.campaignId, t.editorId, undefined, { sendOnApproval: true });
      expect((await approve(t.admin, approval.approvalId)).status).toBe(200);
      expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status).toBe('sending');
      expect(await notSent(t.admin)).toMatchObject([{ title: expect.stringContaining('not fully sent'), priority }]);
    }
  });
});

/**
 * ADR 1257 P1 (Campaign Studio LIF-02, user decision 2026-12-19) — scheduled sends.
 * Same team, same provider stub: the sweep must send through the SCHEDULER's
 * connection, refuse every unmet guard, and hold (never retry) on a provider failure.
 */
describe('ADR 1257 — scheduled sends', () => {
  beforeAll(async () => { await enableToggle('email.scheduled-sends', 'on'); });
  afterAll(async () => { await enableToggle('email.scheduled-sends', 'off'); });
  type Sched = { state: string; at: string; heldReason?: string; startedAt?: string };
  type Ready = { toggle: boolean; approved: boolean; testSend: boolean; sender: boolean; postalAddress: boolean };
  const later = (min: number): string => new Date(Date.now() + min * 60_000).toISOString().replace(/\.\d{3}Z$/, '.000Z');
  const S = (orgId: string, campaignId: string, x = ''): string => E(orgId, `/campaigns/${encodeURIComponent(campaignId)}/schedule${x}`);
  const inbox = async (who: Client) => ((await who.get('/host/openwop-app/notifications?limit=50')) as Res<{ notifications: Array<{ type: string; title: string; message: string; priority: string }> }>).body.notifications.filter((x) => x.type === 'email.schedule');

  /** A team whose campaign is approved and test-sent by the admin, with a recording provider. */
  async function ready(opts: { failFor?: string; failWith?: string } = {}) {
    const t = await team();
    const delivered: string[] = [];
    const actors: string[] = [];
    providerFor.fn = async (deps) => {
      actors.push(deps.actingUserId);
      return { id: 'test-transport', send: async (m: EmailMessage) => { if (opts.failFor && m.to.startsWith(opts.failFor)) throw new Error(opts.failWith ?? 'email_timeout'); delivered.push(m.to); } };
    };
    const { approval } = await submitForReview(t.tenantId, t.orgId, t.campaignId, t.editorId, undefined);
    expect((await approve(t.admin, approval.approvalId)).status).toBe(200);
    expect((await t.admin.post(E(t.orgId, `/campaigns/${t.campaignId}/test-send`), { to: 'me@agency.test' })).status).toBe(204);
    delivered.length = 0; actors.length = 0;
    return { ...t, delivered, actors };
  }

  it('is started at boot', () => { expect(isScheduledSendSweepRunning()).toBe(true); });

  it('refuses each unmet guard in order, then schedules once', async () => {
    await enableToggle('email.scheduled-sends', 'off');
    const t = await team();
    providerFor.fn = async () => ({ id: 'test-transport', send: async () => undefined });
    const post = (at: unknown, who = t.admin, extra: Record<string, unknown> = {}) => who.post(S(t.orgId, t.campaignId), { at, ...extra });
    const reason = async (r: Promise<Res<unknown>>) => { const x = await r as Res<{ details?: { reason?: string } }>; return [x.status, x.body.details?.reason]; };
    expect(await reason(post(later(60)))).toEqual([409, 'schedule_off']);
    await enableToggle('email.scheduled-sends', 'on');
    expect(await reason(post(later(60)))).toEqual([409, 'not_approved']);
    const { approval } = await submitForReview(t.tenantId, t.orgId, t.campaignId, t.editorId, undefined);
    expect((await approve(t.admin, approval.approvalId)).status).toBe(200);
    expect(await reason(post(later(60)))).toEqual([409, 'test_send_required']);
    // Someone else's test send is not the scheduler's.
    expect((await t.editor.post(E(t.orgId, `/campaigns/${t.campaignId}/test-send`), { to: 'ed@agency.test' })).status).toBe(204);
    expect(await reason(post(later(60)))).toEqual([409, 'test_send_required']);
    expect((await t.admin.post(E(t.orgId, `/campaigns/${t.campaignId}/test-send`), { to: 'me@agency.test' })).status).toBe(204);
    const r0 = await t.admin.get(S(t.orgId, t.campaignId)) as Res<{ schedule: Sched | null; readiness: Ready }>;
    expect(r0.body).toEqual({ schedule: null, readiness: { toggle: true, approved: true, testSend: true, sender: true, postalAddress: true } });
    expect(await reason(post(later(5)))).toEqual([409, 'schedule_too_soon']);
    expect(await reason(post(later(31 * 24 * 60)))).toEqual([409, 'schedule_too_far']);
    for (const bad of ['tomorrow', '2027-01-05 14:00', 7]) expect((await post(bad)).status, String(bad)).toBe(400);
    expect((await post(later(60), t.admin, { sendAs: 'someone' })).status).toBe(400);
    const at = later(60);
    const ok = await post(at) as Res<{ schedule: Sched }>;
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.schedule).toMatchObject({ state: 'scheduled', at });
    expect(await reason(post(later(90)))).toEqual([409, 'already_scheduled']);
    // The campaign list carries the schedule, without the pin or anyone's id.
    const list = await t.editor.get(E(t.orgId, '/campaigns')) as Res<{ campaigns: Array<{ campaignId: string; schedule?: Record<string, unknown> }> }>;
    const row = list.body.campaigns.find((c) => c.campaignId === t.campaignId)!;
    expect(row.schedule).toMatchObject({ state: 'scheduled', at });
    expect((row as { canSchedule?: boolean }).canSchedule, 'approved, and the sub-toggle is on').toBe(true);
    for (const k of ['pin', 'sendAs', 'scheduledBy']) expect(row.schedule, k).not.toHaveProperty(k);
    // The Send button now refuses: the schedule sends it.
    const send = await t.admin.post(E(t.orgId, `/campaigns/${t.campaignId}/send`), {}) as Res<{ details?: { reason?: string } }>;
    expect([send.status, send.body.details?.reason]).toEqual([409, 'campaign_scheduled']);
  });

  it('sends at its time through the scheduler’s own connection, once, and says so', async () => {
    const t = await ready();
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    await processScheduledSends(Date.parse(at) - 60_000);
    expect(t.delivered).toEqual([]);
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(t.delivered.length).toBe(2);
    expect([...new Set(t.actors)]).toEqual([t.adminId]);
    expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status).toBe('sent');
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');
    expect(await inbox(t.admin)).toMatchObject([{ title: 'Scheduled email sent', priority: 'normal' }]);
    await processScheduledSends(Date.parse(at) + 120_000);
    expect(t.delivered.length, 'nothing is sent twice').toBe(2);
  });

  it('cancelling before it starts sends nothing; an edit after approval cancels it and says why', async () => {
    const t = await ready();
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    expect(await dueIndex.get(`${t.tenantId}::${t.campaignId}`), 'scheduled: in the due index').toBeTruthy();
    const del = await t.admin.del(S(t.orgId, t.campaignId)) as Res<{ schedule: Sched }>;
    expect([del.status, del.body.schedule.state]).toEqual([200, 'cancelled']);
    expect(await dueIndex.get(`${t.tenantId}::${t.campaignId}`), 'cancelled: out of the due index').toBeNull();
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(t.delivered).toEqual([]);

    const u = await ready();
    const at2 = later(30);
    expect((await u.admin.post(S(u.orgId, u.campaignId), { at: at2 })).status).toBe(201);
    const cmp = await getCampaign(u.tenantId, u.orgId, u.campaignId);
    expect((await u.editor.patch(E(u.orgId, `/templates/${cmp!.templateId}`), { subject: 'Changed after approval' })).status).toBeLessThan(300);
    expect((await getSchedule(u.tenantId, u.orgId, u.campaignId))).toMatchObject({ state: 'cancelled', heldReason: 'campaign_changed' });
    expect(await inbox(u.admin)).toMatchObject([{ title: 'Schedule cancelled: the email changed', priority: 'high' }]);
    await processScheduledSends(Date.parse(at2) + 1_000);
    expect(u.delivered).toEqual([]);
  });

  it('a provider failure holds it: no retry, nobody sent twice, and a person resumes it', async () => {
    const t = await ready({ failFor: 'a-' });
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toMatchObject({ state: 'held', heldReason: 'provider_failure' });
    expect(await inbox(t.admin)).toMatchObject([{ title: 'Scheduled email stopped part-way', priority: 'high' }]);
    const sentBefore = [...t.delivered];
    await processScheduledSends(Date.parse(at) + 120_000);
    expect(t.delivered, 'a held schedule sends nothing').toEqual(sentBefore);
    // It started, so it cannot be cancelled, only resumed or left.
    const del = await t.admin.del(S(t.orgId, t.campaignId)) as Res<{ details?: { reason?: string } }>;
    expect([del.status, del.body.details?.reason]).toEqual([409, 'schedule_started']);
    // Resume re-checks what can still change after the first batch: the postal address.
    await setEmailSender(t.tenantId, t.orgId, { postalAddress: '' }, 'test');
    const refused = await t.editor.post(S(t.orgId, t.campaignId, '/resume'), {}) as Res<{ details?: { reason?: string } }>;
    expect([refused.status, refused.body.details?.reason]).toEqual([409, 'postal_address_missing']);
    await setEmailSender(t.tenantId, t.orgId, { postalAddress: 'Agency Ltd, 1 Test Street, Testville, TS 00001' }, 'test');
    // The editor resumes it, so the rest goes through the editor's connection.
    const resumed = await t.editor.post(S(t.orgId, t.campaignId, '/resume'), {}) as Res<{ schedule: Sched }>;
    expect([resumed.status, resumed.body.schedule?.state]).toEqual([200, 'sending']);
    // The provider is back: the person a person chose to resume for is sent once,
    // and nobody already sent is sent again.
    t.actors.length = 0;
    providerFor.fn = async (deps) => { t.actors.push(deps.actingUserId); return { id: 'test-transport', send: async (m: EmailMessage) => { t.delivered.push(m.to); } }; };
    await processScheduledSends(Date.parse(at) + 180_000);
    expect([...new Set(t.actors)], 'whoever resumed it sends the rest').toEqual([t.editorId]);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');
    expect(t.delivered.length).toBe(2);
    expect(new Set(t.delivered).size).toBe(2);
  });

  it('“Stop the rest” holds a schedule part-way; resuming sends only the rest', async () => {
    const prev = process.env.OPENWOP_EMAIL_SCHEDULE_BATCHES_PER_TICK;
    process.env.OPENWOP_EMAIL_SCHEDULE_BATCHES_PER_TICK = '1';
    try {
      const t = await ready();
      // One batch is 50 people; the team has 2 already.
      await Promise.all(Array.from({ length: 50 }, (_, i) => createContact({ tenantId: t.tenantId, name: `s${i}`, email: `s${i}-${n}@x.test`, stage: 'lead' })));
      const at = later(30);
      expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
      expect((await t.admin.post(S(t.orgId, t.campaignId, '/hold'), {})).status, 'not sending yet').toBe(409);
      await processScheduledSends(Date.parse(at) + 1_000);
      expect(t.delivered.length).toBe(50);
      expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('sending');
      const held = await t.admin.post(S(t.orgId, t.campaignId, '/hold'), {}) as Res<{ schedule: Sched }>;
      expect([held.status, held.body.schedule.state, held.body.schedule.heldReason]).toEqual([200, 'held', 'stopped']);
      await processScheduledSends(Date.parse(at) + 120_000);
      expect(t.delivered.length, 'stopped: nothing more').toBe(50);
      expect((await t.admin.post(S(t.orgId, t.campaignId, '/resume'), {})).status).toBe(200);
      await processScheduledSends(Date.parse(at) + 180_000);
      expect(t.delivered.length).toBe(52);
      expect(new Set(t.delivered).size, 'nobody twice').toBe(52);
      expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_EMAIL_SCHEDULE_BATCHES_PER_TICK; else process.env.OPENWOP_EMAIL_SCHEDULE_BATCHES_PER_TICK = prev;
    }
  });

  it('a test send counts only for this version and for 24 hours; a missing sender or postal address is refused', async () => {
    const t = await ready();
    const reason = async (r: Promise<Res<unknown>>) => { const x = await r as Res<{ details?: { reason?: string } }>; return [x.status, x.body.details?.reason]; };
    const post = () => t.admin.post(S(t.orgId, t.campaignId), { at: later(60) });
    const cmp = (await getCampaign(t.tenantId, t.orgId, t.campaignId))!;
    expect((await scheduleReadiness(t.tenantId, t.orgId, cmp, t.adminId)).testSend).toBe(true);
    expect((await scheduleReadiness(t.tenantId, t.orgId, cmp, t.adminId, Date.now() + 25 * 3_600_000)).testSend, 'older than 24 hours').toBe(false);
    expect((await scheduleReadiness(t.tenantId, t.orgId, cmp, t.adminId, Date.now() + 23 * 3_600_000)).testSend, 'within 24 hours').toBe(true);

    // The postal address is not part of the approved version: it is checked on its own.
    await setEmailSender(t.tenantId, t.orgId, { postalAddress: '' }, 'test');
    expect(await scheduleReadiness(t.tenantId, t.orgId, cmp, t.adminId)).toMatchObject({ approved: true, sender: true, postalAddress: false });
    expect(await reason(post())).toEqual([409, 'postal_address_missing']);
    await setEmailSender(t.tenantId, t.orgId, { postalAddress: 'Agency Ltd, 1 Test Street, Testville, TS 00001' }, 'test');

    // A new version, approved again: the old test send no longer counts.
    expect((await t.editor.patch(E(t.orgId, `/templates/${cmp.templateId}`), { subject: 'Version two' })).status).toBeLessThan(300);
    const { approval } = await submitForReview(t.tenantId, t.orgId, t.campaignId, t.editorId, undefined);
    expect((await approve(t.admin, approval.approvalId)).status).toBe(200);
    const again = (await getCampaign(t.tenantId, t.orgId, t.campaignId))!;
    expect(await scheduleReadiness(t.tenantId, t.orgId, again, t.adminId)).toMatchObject({ approved: true, testSend: false });
    expect(await reason(post())).toEqual([409, 'test_send_required']);
    expect((await t.admin.post(E(t.orgId, `/campaigns/${t.campaignId}/test-send`), { to: 'me@agency.test' })).status).toBe(204);
    expect((await post()).status).toBe(201);
    expect((await t.admin.del(S(t.orgId, t.campaignId))).status, 'leave no due schedule for later cases').toBe(200);
  });

  it('removing the sender address closes the approval: scheduling is refused and a pending schedule is cancelled', async () => {
    const t = await ready();
    const at = later(60);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    await setEmailSender(t.tenantId, t.orgId, { senderAddress: '' }, 'test');
    expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status).toBe('draft');
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toMatchObject({ state: 'cancelled', heldReason: 'campaign_changed' });
    const cmp = (await getCampaign(t.tenantId, t.orgId, t.campaignId))!;
    expect(await scheduleReadiness(t.tenantId, t.orgId, cmp, t.adminId)).toMatchObject({ approved: false, sender: false });
    const r = await t.admin.post(S(t.orgId, t.campaignId), { at: later(90) }) as Res<{ details?: { reason?: string } }>;
    expect([r.status, r.body.details?.reason]).toEqual([409, 'not_approved']);
    await processScheduledSends(Date.parse(at) + 1_000);
    expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status, 'nothing sent').toBe('draft');
  });

  it('a review that authorised a RE-send cannot be scheduled: scheduling is for a first send', async () => {
    const t = await ready();
    const sent = await t.admin.post(E(t.orgId, `/campaigns/${t.campaignId}/send`), {}) as Res<{ status?: string }>;
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status).toBe('sent');
    const { approval } = await submitForReview(t.tenantId, t.orgId, t.campaignId, t.editorId, undefined);
    expect((await approve(t.admin, approval.approvalId)).status).toBe(200);
    expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status).toBe('approved');
    expect((await t.admin.post(E(t.orgId, `/campaigns/${t.campaignId}/test-send`), { to: 'me@agency.test' })).status).toBe(204);
    const r = await t.admin.post(S(t.orgId, t.campaignId), { at: later(60) }) as Res<{ details?: { reason?: string } }>;
    expect([r.status, r.body.details?.reason]).toEqual([409, 'not_approved']);
  });

  it('a scheduler who is gone (erased) is refused at fire time, never replaced', async () => {
    const t = await ready();
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    const before = (await getCampaign(t.tenantId, t.orgId, t.campaignId))!;
    expect((await scheduleReadiness(t.tenantId, t.orgId, before, t.adminId)).testSend).toBe(true);
    await eraseScheduleSubject(t.tenantId, t.adminId);
    // The erased member's test-send record is gone with them.
    expect((await scheduleReadiness(t.tenantId, t.orgId, before, t.adminId)).testSend, 'test send erased').toBe(false);
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(t.delivered).toEqual([]);
    expect(t.actors).toEqual([]);
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toMatchObject({ state: 'cancelled', heldReason: 'scheduler_lost_access' });
  });

  // D4 at fire time: each guard re-checked by the sweep itself, not only by the route.
  it('at its time, a guard that no longer holds cancels it unsent: sub-toggle off, postal address gone, approval pin moved', async () => {
    const off = await ready();
    const at = later(30);
    expect((await off.admin.post(S(off.orgId, off.campaignId), { at })).status).toBe(201);
    await enableToggle('email.scheduled-sends', 'off');
    try { await processScheduledSends(Date.parse(at) + 1_000); } finally { await enableToggle('email.scheduled-sends', 'on'); }
    expect(off.delivered).toEqual([]);
    expect(await getSchedule(off.tenantId, off.orgId, off.campaignId)).toMatchObject({ state: 'cancelled', heldReason: 'schedule_off' });
    expect(await inbox(off.admin)).toMatchObject([{ title: 'Scheduled email not sent', priority: 'high' }]);

    const postal = await ready();
    expect((await postal.admin.post(S(postal.orgId, postal.campaignId), { at })).status).toBe(201);
    await setEmailSender(postal.tenantId, postal.orgId, { postalAddress: '' }, 'test');
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(postal.delivered).toEqual([]);
    expect(await getSchedule(postal.tenantId, postal.orgId, postal.campaignId)).toMatchObject({ state: 'cancelled', heldReason: 'postal_address_missing' });

    // A pin that no longer matches what was approved (the edit hook missed it).
    const pin = await ready();
    expect((await pin.admin.post(S(pin.orgId, pin.campaignId), { at })).status).toBe(201);
    const row = (await schedules.get(`${pin.tenantId}::${pin.campaignId}`))!;
    expect(await schedules.compareAndSwap(row, { ...row, pin: { ...row.pin, contentHash: 'not-what-was-approved' } })).toBe(true);
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(pin.delivered).toEqual([]);
    expect(await getSchedule(pin.tenantId, pin.orgId, pin.campaignId)).toMatchObject({ state: 'cancelled', heldReason: 'campaign_changed' });
  });

  it('never sends before its time, even when asked directly, and runs once per minute across instances', async () => {
    const t = await ready();
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    await runScheduledSend(t.tenantId, t.campaignId, Date.parse(at) - 1_000);
    expect(t.delivered).toEqual([]);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('scheduled');
    // Two instances sweeping the same minute at once: one takes the lease, the other runs nothing.
    const now = Date.parse(at) + 1_000;
    const ran = await Promise.all([processScheduledSends(now), processScheduledSends(now)]);
    expect(ran.reduce((a, b) => a + b, 0), 'one run per campaign at a time').toBe(1);
    expect(t.delivered.length).toBe(2);
    expect(new Set(t.delivered).size).toBe(2);
  });

  it('a bad address is counted and the send goes on; it does not hold the schedule', async () => {
    const t = await ready({ failFor: 'a-', failWith: 'email_recipient_invalid' });
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(t.delivered.length).toBe(1);
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId), 'finished, not retried every minute').toMatchObject({ state: 'done' });
    const notes = await inbox(t.admin);
    // Post-merge review of #7109 — the notice names who could not be sent.
    expect(notes).toMatchObject([{ title: 'Scheduled email sent', priority: 'high' }]);
    expect(notes[0]!.message).toContain('1 could not be sent');
    await processScheduledSends(Date.parse(at) + 120_000);
    expect(t.delivered.length, 'nothing more after done').toBe(1);
  });

  // ── Post-merge review of #7109 ────────────────────────────────────────────────────────
  it('a schedule another instance holds the lease on is left alone until the lease runs out', async () => {
    const t = await ready();
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    const key = `${t.tenantId}::${t.campaignId}`;
    const row = (await schedules.get(key))!;
    const until = new Date(Date.parse(at) + 10 * 60_000).toISOString();
    expect(await schedules.compareAndSwap(row, { ...row, leaseUntil: until, leaseId: 'another-instance' })).toBe(true);
    expect(await processScheduledSends(Date.parse(at) + 1_000)).toBe(0);
    expect(t.delivered, 'leased elsewhere: nothing sent').toEqual([]);
    expect((await schedules.get(key))?.state).toBe('scheduled');
    // The other instance died; its lease runs out and this one takes over.
    await processScheduledSends(Date.parse(until) + 1_000);
    expect(t.delivered.length).toBe(2);
    const done = await schedules.get(key);
    expect(done?.state).toBe('done');
    expect(done?.leaseId, 'the lease is given back when the run ends').toBeUndefined();
  });

  it('a person someone else is sending right now (in flight) is retried next tick, not held as a provider failure', async () => {
    const t = await ready({ failFor: 'a-', failWith: 'email_send_in_flight' });
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toMatchObject({ state: 'sending' });
    expect(t.delivered.length).toBe(1);
    providerFor.fn = async () => ({ id: 'test-transport', send: async (m: EmailMessage) => { t.delivered.push(m.to); } });
    await processScheduledSends(Date.parse(at) + 120_000);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');
    expect(new Set(t.delivered).size).toBe(2);
  });

  it('“only bad addresses left” is checked against everyone pending: a person behind 50 bad addresses holds it, never done', async () => {
    const t = await ready();
    // Newest contacts send first: the one good address is older than 50 bad ones.
    await createContact({ tenantId: t.tenantId, name: 'good', email: `good-${n}@x.test`, stage: 'lead' });
    await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 50; i++) await createContact({ tenantId: t.tenantId, name: `bad${i}`, email: `bad${i}-${n}@x.test`, stage: 'lead' });
    providerFor.fn = async () => ({ id: 'test-transport', send: async (m: EmailMessage) => { if (!m.to.startsWith('good-')) throw new Error('email_recipient_invalid'); t.delivered.push(m.to); } });
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(t.delivered, 'the first batch was all bad addresses').toEqual([]);
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toMatchObject({ state: 'held', heldReason: 'recipients_unsent' });
    expect((await inbox(t.admin))[0]?.message).toMatch(/^Sending stopped and the rest is held: 3 people have not been sent to yet/);
  });

  it('with the approval gate OFF, the first batch sends the APPROVED version, never a live edit an old instance slipped in', async () => {
    const t = await ready();
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    const subjects: string[] = [];
    providerFor.fn = async () => ({ id: 'test-transport', send: async (m: EmailMessage) => { subjects.push(m.subject); } });
    const { templateId } = (await getCampaign(t.tenantId, t.orgId, t.campaignId))!;
    const raw = new DurableCollection<EmailTemplate>('email:template', (x) => x.templateId, undefined, (x) => x.tenantId);
    __setBeforePinHookForTests(async (id) => {
      if (id !== t.campaignId) return;
      const row = await raw.get(templateId);
      await raw.put({ ...row!, subject: 'Sneaky', version: (row!.version ?? 1) + 1, contentHash: 'changed' });
    });
    await enableToggle('email-approval-gate', 'off');
    try { await processScheduledSends(Date.parse(at) + 1_000); } finally { await enableToggle('email-approval-gate', 'on'); }
    expect(subjects, 'the edited version is never sent').not.toContain('Sneaky');
    expect(subjects).toEqual([]);
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toMatchObject({ state: 'held', heldReason: 'approval_stale' });
  });

  it('an access store that cannot be read skips the tick; it never cancels the schedule', async () => {
    const t = await ready();
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    accessRead.fails = true;
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(t.delivered).toEqual([]);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state, 'still scheduled, not cancelled').toBe('scheduled');
    accessRead.fails = false;
    await processScheduledSends(Date.parse(at) + 120_000);
    expect(t.delivered.length).toBe(2);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');
  });

  it('“Stop the rest” pressed during a batch stops before the next batch of the same tick', async () => {
    const t = await ready();
    await Promise.all(Array.from({ length: 50 }, (_, i) => createContact({ tenantId: t.tenantId, name: `m${i}`, email: `m${i}-${n}@x.test`, stage: 'lead' })));
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    let stopped = false;
    providerFor.fn = async () => ({ id: 'test-transport', send: async (m: EmailMessage) => {
      if (!stopped) { stopped = true; expect((await t.admin.post(S(t.orgId, t.campaignId, '/hold'), {})).status).toBe(200); }
      t.delivered.push(m.to);
    } });
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(t.delivered.length, 'the batch in flight finishes; the next one does not start').toBe(50);
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toMatchObject({ state: 'held', heldReason: 'stopped' });
  });

  it('the warm-up ceiling defers the rest to a later tick; it does not hold the schedule', async () => {
    const t = await ready();
    await Promise.all(Array.from({ length: 3 }, (_, i) => createContact({ tenantId: t.tenantId, name: `w${i}`, email: `w${i}-${n}@x.test`, stage: 'lead' })));
    const at = later(30);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { at })).status).toBe(201);
    await enableToggle('email.warmup', 'on');
    const prevRamp = process.env.OPENWOP_EMAIL_WARMUP_RAMP;
    process.env.OPENWOP_EMAIL_WARMUP_RAMP = '2,5';
    try {
      await processScheduledSends(Date.parse(at) + 1_000);
      expect(t.delivered.length, 'a new sender\'s day-one ceiling').toBeLessThan(5);
      const s = await getSchedule(t.tenantId, t.orgId, t.campaignId);
      expect(s?.state).toBe('sending');
      expect(s?.heldReason).toBeUndefined();
    } finally {
      await enableToggle('email.warmup', 'off');
      if (prevRamp === undefined) delete process.env.OPENWOP_EMAIL_WARMUP_RAMP; else process.env.OPENWOP_EMAIL_WARMUP_RAMP = prevRamp;
    }
    await processScheduledSends(Date.parse(at) + 120_000);
    expect(new Set(t.delivered).size).toBe(5);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');
  });

  /*
   * ADR 1257 P2 — `recipient-local`: each recipient at the same wall-clock time on their own
   * clock. The zone-free cases use a date three days ahead of the real clock (zones without
   * DST, so the expected instants are plain arithmetic); the DST cases inject the clock, so
   * they never depend on today's date (the gate's date-shift sweep).
   */
  const day = (offsetDays: number): string => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
  const utc = (date: string, hhmm: string): number => Date.parse(`${date}T${hhmm}:00.000Z`);
  const who = (delivered: string[]): string[] => [...new Set(delivered.map((to) => to.split('-')[0]!))].sort();
  async function person(tenantId: string, tag: string, extra: { timezone?: string; phone?: string } = {}) {
    return createContact({ tenantId, name: tag, email: `${tag}-${n}@x.test`, stage: 'lead', ...(extra.timezone ? { customFields: { timezone: extra.timezone } } : {}), ...(extra.phone ? { phone: extra.phone } : {}) } as Parameters<typeof createContact>[0]);
  }

  it('wall time to instant: zones, the spring-forward gap (moved forward) and the fall-back repeat (the first)', () => {
    const z = (d: string, t: string, zone: string) => { const v = zonedWallTimeToInstant(d, t, zone); return v === null ? null : new Date(v).toISOString(); };
    expect(z('2027-01-05', '09:00', 'America/New_York')).toBe('2027-01-05T14:00:00.000Z');
    expect(z('2027-01-05', '09:00', 'Asia/Tokyo')).toBe('2027-01-05T00:00:00.000Z');
    expect(z('2027-01-05', '09:00', 'Asia/Kolkata')).toBe('2027-01-05T03:30:00.000Z');
    expect(z('2027-07-05', '09:00', 'America/New_York'), 'summer time').toBe('2027-07-05T13:00:00.000Z');
    // Spring forward: 02:30 does not exist; it is read as 03:30 the new offset.
    expect(z('2027-03-14', '02:30', 'America/New_York')).toBe('2027-03-14T07:30:00.000Z');
    expect(z('2027-03-28', '01:30', 'Europe/London')).toBe('2027-03-28T01:30:00.000Z');
    expect(z('2027-10-03', '02:15', 'Australia/Lord_Howe'), 'a 30-minute DST gap').toBe('2027-10-02T15:45:00.000Z');
    // Fall back: 01:30 happens twice; the first one.
    expect(z('2027-11-07', '01:30', 'America/New_York')).toBe('2027-11-07T05:30:00.000Z');
    expect(z('2027-10-31', '01:30', 'Europe/London')).toBe('2027-10-31T00:30:00.000Z');
    expect(z('2027-04-04', '02:30', 'Australia/Sydney')).toBe('2027-04-03T15:30:00.000Z');
    for (const [d, t, zone] of [['2027-02-30', '09:00', 'UTC'], ['2027-01-05', '24:00', 'UTC'], ['2027-01-05', '09:00', 'Mars/Base'], ['5 Jan', '09:00', 'UTC']] as const) expect(z(d, t, zone), `${d} ${t} ${zone}`).toBeNull();
    // A recipient: own zone, else client default, else a ONE-zone phone country, else the schedule's `at`.
    const sched = { localDate: '2027-01-05', localTime: '09:00', at: '2027-01-05T00:00:00.000Z' };
    expect(recipientDueAt(sched, { customFields: { timezone: 'Asia/Kolkata' } }, 'America/New_York')).toEqual({ dueAt: utc('2027-01-05', '03:30'), basis: 'contact_timezone', zone: 'Asia/Kolkata' });
    expect(recipientDueAt(sched, { customFields: {}, phone: '+447700900000' }, 'America/New_York')).toEqual({ dueAt: utc('2027-01-05', '14:00'), basis: 'client_default', zone: 'America/New_York' });
    expect(recipientDueAt(sched, { customFields: {}, phone: '+447700900000' })).toEqual({ dueAt: utc('2027-01-05', '09:00'), basis: 'phone_country', zone: 'Europe/London' });
    expect(recipientDueAt(sched, { customFields: {}, phone: '+15555550100' }), '+1 spans six zones: not a known zone').toEqual({ dueAt: utc('2027-01-05', '00:00'), basis: 'schedule_at' });
    expect(recipientDueAt(sched, { customFields: { timezone: 'Mars/Base' } })).toEqual({ dueAt: utc('2027-01-05', '00:00'), basis: 'schedule_at' });
  });

  it('recipient-local sends each person at the time on their own clock, records why, and sleeps between zones', async () => {
    const t = await ready();
    const D = day(3);
    await person(t.tenantId, 'tok', { timezone: 'Asia/Tokyo' });       // D 00:00Z
    await person(t.tenantId, 'ind', { phone: '+919800000000' });       // Kolkata, D 03:30Z
    await person(t.tenantId, 'sao', { timezone: 'America/Sao_Paulo' }); // D 12:00Z
    await person(t.tenantId, 'us', { phone: '+15555550100' });          // +1: no single zone ⇒ `at`
    await person(t.tenantId, 'bad', { timezone: 'Mars/Base' });          // unknown zone ⇒ `at`
    const post = (body: Record<string, unknown>) => t.admin.post(S(t.orgId, t.campaignId), body) as Promise<Res<{ schedule: Sched & { kind?: string; localDate?: string; localTime?: string }; details?: { reason?: string; field?: string } }>>;
    for (const bad of [{ kind: 'later' }, { kind: 'recipient-local', localDate: D, localTime: '9:00' }, { kind: 'recipient-local', localDate: '2027-02-30', localTime: '09:00' }, { kind: 'recipient-local', localDate: D, localTime: '09:00', at: later(60) }, { at: later(60), localTime: '09:00' }]) {
      expect((await post(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    const ok = await post({ kind: 'recipient-local', localDate: D, localTime: '09:00' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    // `at` is the earliest recipient's moment: Tokyo's 09:00.
    expect(ok.body.schedule).toMatchObject({ state: 'scheduled', kind: 'recipient-local', localDate: D, localTime: '09:00', at: new Date(utc(D, '00:00')).toISOString() });
    await processScheduledSends(utc(D, '00:00') - 60_000);
    expect(t.delivered).toEqual([]);
    await processScheduledSends(utc(D, '00:00') + 1_000);
    expect(who(t.delivered), 'Tokyo, plus everyone with no known zone, at `at`').toEqual(['a', 'b', 'bad', 'tok', 'us']);
    expect(await dueIndex.get(`${t.tenantId}::${t.campaignId}`), 'asleep until Kolkata’s 09:00').toMatchObject({ nextAt: new Date(utc(D, '03:30')).toISOString() });
    await processScheduledSends(utc(D, '03:29'));
    expect(t.delivered.length).toBe(5);
    await processScheduledSends(utc(D, '03:30') + 1_000);
    expect(who(t.delivered)).toEqual(['a', 'b', 'bad', 'ind', 'tok', 'us']);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('sending');
    expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status, 'São Paulo is still to come').toBe('sending');
    await processScheduledSends(utc(D, '11:59'));
    expect(t.delivered.length).toBe(6);
    await processScheduledSends(utc(D, '12:00') + 1_000);
    expect(t.delivered.length).toBe(7);
    expect(new Set(t.delivered).size, 'nobody twice').toBe(7);
    expect((await getCampaign(t.tenantId, t.orgId, t.campaignId))?.status).toBe('sent');
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');
    expect(await inbox(t.admin)).toMatchObject([{ title: 'Scheduled email sent' }]);
    // The basis is on each send-log row.
    const { listSends } = await import('../src/features/email/emailService.js');
    const { listContacts } = await import('../src/features/crm/contactsService.js');
    const names = new Map((await listContacts(t.tenantId)).map((c) => [c.contactId, c.name]));
    const basis = Object.fromEntries((await listSends(t.tenantId, t.campaignId)).map((r) => [names.get(r.contactId), [r.localBasis, r.localZone ?? null]]));
    expect(basis).toEqual({
      a: ['schedule_at', null], b: ['schedule_at', null], us: ['schedule_at', null], bad: ['schedule_at', null],
      tok: ['contact_timezone', 'Asia/Tokyo'], ind: ['phone_country', 'Asia/Kolkata'], sao: ['contact_timezone', 'America/Sao_Paulo'],
    });
  });

  it('recipient-local: a client default zone covers people with no zone of their own; with no zone anywhere it is refused', async () => {
    const t = await ready();
    const D = day(3);
    const post = () => t.admin.post(S(t.orgId, t.campaignId), { kind: 'recipient-local', localDate: D, localTime: '09:00' }) as Promise<Res<{ schedule: Sched & { clientZone?: string }; details?: { reason?: string } }>>;
    const refused = await post();
    expect([refused.status, refused.body.details?.reason], 'nobody’s zone is known and the client has none').toEqual([409, 'timezone_unknown']);
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toBeNull();
    const { setSendPolicy } = await import('../src/features/campaign-journeys/sendPolicy.js');
    await setSendPolicy({ tenantId: t.tenantId, orgId: t.orgId, defaultTimezone: 'Asia/Kolkata', updatedBy: t.adminId });
    await person(t.tenantId, 'tok', { timezone: 'Asia/Tokyo' });
    await person(t.tenantId, 'us', { phone: '+15555550100' }); // the client default comes before the phone country
    const ok = await post();
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.schedule).toMatchObject({ at: new Date(utc(D, '00:00')).toISOString(), clientZone: 'Asia/Kolkata' });
    const view = await t.editor.get(S(t.orgId, t.campaignId)) as Res<{ schedule: { clientZone?: string }; clientZone?: string }>;
    expect([view.body.schedule.clientZone, view.body.clientZone]).toEqual(['Asia/Kolkata', 'Asia/Kolkata']);
    await processScheduledSends(utc(D, '00:00') + 1_000);
    expect(who(t.delivered)).toEqual(['tok']);
    await processScheduledSends(utc(D, '03:30') + 1_000);
    expect(who(t.delivered), 'the client’s 09:00').toEqual(['a', 'b', 'tok', 'us']);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');
  });

  it('recipient-local across DST: the spring-forward gap sends at the moved time, the fall-back repeat sends once (injected clock)', async () => {
    // Spring forward, US 2027-03-14: 02:30 does not exist in New York or Chicago.
    const t = await ready();
    await person(t.tenantId, 'ny', { timezone: 'America/New_York' }); // 03:30 EDT = 07:30Z
    await person(t.tenantId, 'chi', { timezone: 'America/Chicago' }); // 03:30 CDT = 08:30Z
    const T0 = Date.parse('2027-03-12T12:00:00.000Z');
    await recordTestSend(t.tenantId, t.orgId, t.campaignId, t.adminId, T0 - 60_000);
    const s = await scheduleCampaign(t.tenantId, t.orgId, t.campaignId, t.adminId, { kind: 'recipient-local', localDate: '2027-03-14', localTime: '02:30' }, T0);
    expect(s.at).toBe('2027-03-14T07:30:00.000Z');
    await processScheduledSends(Date.parse('2027-03-14T07:29:00.000Z'));
    expect(t.delivered).toEqual([]);
    await processScheduledSends(Date.parse('2027-03-14T07:30:01.000Z'));
    expect(who(t.delivered)).toEqual(['a', 'b', 'ny']);
    await processScheduledSends(Date.parse('2027-03-14T08:29:00.000Z'));
    expect(who(t.delivered)).toEqual(['a', 'b', 'ny']);
    await processScheduledSends(Date.parse('2027-03-14T08:30:01.000Z'));
    expect(who(t.delivered)).toEqual(['a', 'b', 'chi', 'ny']);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');

    // Fall back, US 2027-11-07: 01:30 happens twice in New York; it goes at the first.
    const u = await ready();
    await person(u.tenantId, 'ny', { timezone: 'America/New_York' }); // 01:30 EDT = 05:30Z (again at 06:30Z EST)
    await person(u.tenantId, 'lon', { timezone: 'Europe/London' });   // GMT by then: 01:30Z
    const T1 = Date.parse('2027-11-05T12:00:00.000Z');
    await recordTestSend(u.tenantId, u.orgId, u.campaignId, u.adminId, T1 - 60_000);
    const s2 = await scheduleCampaign(u.tenantId, u.orgId, u.campaignId, u.adminId, { kind: 'recipient-local', localDate: '2027-11-07', localTime: '01:30' }, T1);
    expect(s2.at).toBe('2027-11-07T01:30:00.000Z');
    await processScheduledSends(Date.parse('2027-11-07T01:30:01.000Z'));
    expect(who(u.delivered)).toEqual(['a', 'b', 'lon']);
    await processScheduledSends(Date.parse('2027-11-07T05:30:01.000Z'));
    expect(who(u.delivered)).toEqual(['a', 'b', 'lon', 'ny']);
    expect((await getSchedule(u.tenantId, u.orgId, u.campaignId))?.state).toBe('done');
    await processScheduledSends(Date.parse('2027-11-07T06:30:01.000Z'));
    expect(u.delivered.length, 'the second 01:30 sends nobody again').toBe(4);
  });

  it('recipient-local: a bad address is not retried every tick while others wait; the send finishes when only bad addresses are left', async () => {
    const t = await ready({ failFor: 'oops', failWith: 'email_recipient_invalid' });
    const D = day(3);
    await person(t.tenantId, 'oops', { timezone: 'Asia/Tokyo' });
    await person(t.tenantId, 'sao', { timezone: 'America/Sao_Paulo' });
    let calls = 0;
    const base = providerFor.fn!;
    providerFor.fn = async (deps) => { const p = await base(deps) as { id: string; send: (m: EmailMessage) => Promise<void> }; return { ...p, send: async (m: EmailMessage) => { if (m.to.startsWith('oops')) calls += 1; return p.send(m); } }; };
    expect((await t.admin.post(S(t.orgId, t.campaignId), { kind: 'recipient-local', localDate: D, localTime: '09:00' })).status).toBe(201);
    await processScheduledSends(utc(D, '00:00') + 1_000);
    expect(who(t.delivered)).toEqual(['a', 'b']);
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId), 'a bad address does not hold it').toMatchObject({ state: 'sending' });
    for (const hhmm of ['00:01', '00:02', '06:00']) await processScheduledSends(utc(D, hhmm) + 1_000);
    expect(calls, 'tried once, not on every tick').toBe(1);
    await processScheduledSends(utc(D, '12:00') + 1_000);
    expect(who(t.delivered)).toEqual(['a', 'b', 'sao']);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');
    expect(await inbox(t.admin)).toMatchObject([{ title: 'Scheduled email sent', priority: 'high' }]);
  });

  /*
   * ADR 1257 P3 — `ctx.features.email.schedule` (the chain and agent lane). The same guards
   * as the Email page, through the floored surface a run gets (`buildFeatureSurfaces`): the
   * org write floor, the run's own person, the sub-toggle, the approval, a test send by that
   * person, the time bounds. The sweep then sends on that person's connection.
   */
  const runSurface = (tenantId: string, actingUserId?: string) => buildFeatureSurfaces({ tenantId, runId: `run-${n++}`, ...(actingUserId ? { actingUserId } : {}) }).email!;
  const refusal = async (p: Promise<unknown>) => { try { await p; return 'scheduled'; } catch (e) { return e instanceof OpenwopError ? ((e.details as { reason?: string } | undefined)?.reason ?? e.code) : String(e); } };

  it('P3: a run schedules through ctx.features.email.schedule with every guard, and the sweep sends on the run’s person', async () => {
    const t = await ready();
    const at = later(30);
    const args = { orgId: t.orgId, campaignId: t.campaignId, at };
    expect(await refusal(runSurface(t.tenantId).schedule!(args)), 'a run that acts for nobody').toBe('acting_user_required');
    expect(await refusal(runSurface(t.tenantId, t.editorId).schedule!(args)), 'the editor has not test-sent this version').toBe('test_send_required');
    await enableToggle('email.scheduled-sends', 'off');
    try { expect(await refusal(runSurface(t.tenantId, t.adminId).schedule!(args))).toBe('schedule_off'); }
    finally { await enableToggle('email.scheduled-sends', 'on'); }
    expect(await refusal(runSurface(t.tenantId, t.adminId).schedule!({ ...args, at: later(5) }))).toBe('schedule_too_soon');
    // Another workspace's run cannot reach this campaign.
    const other = await team();
    expect(await refusal(runSurface(other.tenantId, other.adminId).schedule!(args))).not.toBe('scheduled');
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toBeNull();
    // A viewer of the client is stopped by the write floor before the service.
    const viewer = client(); const viewerId = await signup(viewer, t.tenantId);
    const owner = (await import('../src/host/accessControlService.js'));
    await owner.createMember({ tenantId: t.tenantId, orgId: t.orgId, displayName: 'V', subject: viewerId, roles: ['viewer'] });
    // Even with a test send of their own on record, so only the floor can stop them.
    await recordTestSend(t.tenantId, t.orgId, t.campaignId, viewerId);
    expect(await refusal(runSurface(t.tenantId, viewerId).schedule!(args))).not.toBe('scheduled');
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toBeNull();

    const out = await runSurface(t.tenantId, t.adminId).schedule!(args) as { campaignId: string; schedule: Record<string, unknown>; existing?: boolean };
    expect(out).toMatchObject({ campaignId: t.campaignId, schedule: { state: 'scheduled', kind: 'at', at } });
    for (const k of ['pin', 'sendAs', 'scheduledBy']) expect(out.schedule, k).not.toHaveProperty(k);
    // The same person asking for the same time again converges (a branch fork re-running it).
    expect(await runSurface(t.tenantId, t.adminId).schedule!(args)).toMatchObject({ existing: true, schedule: { state: 'scheduled', at } });
    // A different time is a second schedule, refused; so is the same time asked by someone else.
    expect(await refusal(runSurface(t.tenantId, t.adminId).schedule!({ ...args, at: later(60) }))).toBe('already_scheduled');
    await recordTestSend(t.tenantId, t.orgId, t.campaignId, t.editorId);
    expect(await refusal(runSurface(t.tenantId, t.editorId).schedule!(args))).toBe('already_scheduled');
    await processScheduledSends(Date.parse(at) + 1_000);
    expect(t.delivered.length).toBe(2);
    expect([...new Set(t.actors)], 'the run’s person’s own connection').toEqual([t.adminId]);
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.state).toBe('done');
  });

  it('P3: a run can schedule recipient-local too, with the same refusal when no zone is known', async () => {
    const t = await ready();
    const D = day(3);
    const args = { orgId: t.orgId, campaignId: t.campaignId, kind: 'recipient-local', localDate: D, localTime: '09:00' };
    expect(await refusal(runSurface(t.tenantId, t.adminId).schedule!(args))).toBe('timezone_unknown');
    await person(t.tenantId, 'tok', { timezone: 'Asia/Tokyo' });
    const out = await runSurface(t.tenantId, t.adminId).schedule!(args);
    expect(out).toMatchObject({ schedule: { kind: 'recipient-local', localDate: D, localTime: '09:00', at: new Date(utc(D, '00:00')).toISOString() } });
    await processScheduledSends(utc(D, '00:00') + 1_000);
    expect(who(t.delivered)).toEqual(['a', 'b', 'tok']);
  });

  /*
   * ADR 1257 (user decision 2026-12-20) — the copywriter's `openwop:email.schedule` chat tool
   * IS the surface above: the route's org + write predicate, then `schedule` with the acting
   * person. Without a person it refuses before anything is scheduled, even on a campaign that
   * is otherwise ready, so a missing actor can never be filled in with someone else.
   */
  it('chat tool: openwop:email.schedule schedules through the same surface, as the acting person only', async () => {
    const t = await ready();
    const at = later(30);
    const input = { orgId: t.orgId, campaignId: t.campaignId, at };
    const call = async (actingUserId?: string, extra: Record<string, unknown> = {}) => {
      const r = await createAgentToolProvider({ tenantId: t.tenantId, runId: `run-${n++}`, ...(actingUserId ? { actingUserId } : {}) }).executeTool({ name: EMAIL_SCHEDULE_TOOL_ID, input: { ...input, ...extra } });
      return { isError: r.isError === true, body: JSON.parse(r.content) as Record<string, unknown> };
    };
    // No person on the turn: refused as such, and nothing is scheduled (the admin's test send is on record).
    const none = await call();
    expect(none).toMatchObject({ isError: true, body: { error: 'acting_user_required' } });
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toBeNull();
    // A viewer, even with a test send of their own, is stopped by the route's write predicate.
    const viewer = client(); const viewerId = await signup(viewer, t.tenantId);
    const acl = await import('../src/host/accessControlService.js');
    await acl.createMember({ tenantId: t.tenantId, orgId: t.orgId, displayName: 'V', subject: viewerId, roles: ['viewer'] });
    await recordTestSend(t.tenantId, t.orgId, t.campaignId, viewerId);
    expect(await call(viewerId)).toMatchObject({ isError: true, body: { error: 'forbidden' } });
    // The surface's own guards: the editor has not test-sent this version; too soon is refused.
    expect((await call(t.editorId)).body).toMatchObject({ error: 'test_send_required' });
    expect((await call(t.adminId, { at: later(5) })).body).toMatchObject({ error: 'schedule_too_soon' });
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toBeNull();
    // The acting admin schedules it; the same call again converges.
    const ok = await call(t.adminId);
    expect(ok.isError, JSON.stringify(ok.body)).toBe(false);
    expect(ok.body).toMatchObject({ campaignId: t.campaignId, schedule: { state: 'scheduled', kind: 'at', at } });
    expect(await call(t.adminId)).toMatchObject({ isError: false, body: { existing: true } });
    expect((await getSchedule(t.tenantId, t.orgId, t.campaignId))?.scheduledBy).toBe(t.adminId);
    await processScheduledSends(Date.parse(at) + 1_000);
    expect([...new Set(t.actors)], 'the acting person’s own connection').toEqual([t.adminId]);
  });

  it('recipient-local: the earliest recipient’s time must still be 10 minutes away; a provider failure holds it as for a set time', async () => {
    const t = await ready({ failFor: 'sao', failWith: 'email_timeout' });
    await person(t.tenantId, 'tok', { timezone: 'Asia/Tokyo' });
    await person(t.tenantId, 'sao', { timezone: 'America/Sao_Paulo' });
    // Kiritimati (UTC+14) reaches any date first: yesterday's date has passed there already.
    await person(t.tenantId, 'kir', { timezone: 'Pacific/Kiritimati' });
    const soon = await t.admin.post(S(t.orgId, t.campaignId), { kind: 'recipient-local', localDate: day(-1), localTime: '09:00' }) as Res<{ details?: { reason?: string } }>;
    expect([soon.status, soon.body.details?.reason]).toEqual([409, 'schedule_too_soon']);
    const D = day(3);
    expect((await t.admin.post(S(t.orgId, t.campaignId), { kind: 'recipient-local', localDate: D, localTime: '09:00' })).status).toBe(201);
    await processScheduledSends(utc(D, '00:00') + 1_000);
    expect(who(t.delivered)).toEqual(['a', 'b', 'kir', 'tok']);
    await processScheduledSends(utc(D, '12:00') + 1_000);
    expect(await getSchedule(t.tenantId, t.orgId, t.campaignId)).toMatchObject({ state: 'held', heldReason: 'provider_failure' });
    await processScheduledSends(utc(D, '12:05'));
    expect(t.delivered.length, 'held: nothing more, no retry').toBe(4);
  });
});

