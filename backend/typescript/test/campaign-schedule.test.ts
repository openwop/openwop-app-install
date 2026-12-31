/**
 * Campaign Studio CMP-01 (part) — a campaign's planned start and end dates:
 *  - the campaign PATCH sets them, together or one alone, and reads them back;
 *  - `null`, or an object with neither date, clears them;
 *  - a date that is not a real calendar date, a time, an end before the start and an
 *    unknown field are each a typed 400 naming the field, and nothing is written;
 *  - the same dates again write nothing (no new `updatedAt`);
 *  - the dates survive a rename and a goal edit;
 *  - a caller in another tenant gets a 404 and the campaign is unchanged.
 *
 * Sabotage witness (features/campaign-orchestration/routes.ts `parseCampaignSchedule`):
 * dropping the end-before-start check, or accepting any string matching the date
 * pattern, reds the refusal case; (campaignService.ts) dropping the no-change return
 * reds the "same dates again" case.
 *
 * ADR-1302 P1 (CMP-11) — the campaign calendar: every owner's dates in one ordered read;
 * a failed or slow source is named and the rest still answer; each owner's access rule
 * and toggle hold. Sabotage: dropping the `may(…, 'workspace:read')` check in
 * `email/calendarSource.ts` reds the "another client" case; reporting a thrown source as
 * `ok` in `host/campaignCalendar.ts` reds the failed-source case; dropping `mayRead` in
 * `calendarRoutes.ts` reds the "may not read the campaign" case; asking for the admin right
 * instead of `host:content:publish` in `cms/calendarSource.ts` reds the "a reader sees" case; dropping the approval gate
 * or the closed-campaign check from a `move` hint reds the "route would refuse" case;
 * finding every plan's campaign before its dates reds the "dates first" case, and not
 * aborting a source that ran past its bound reds the "slow source" case; a brief refresh
 * (`refreshDraftFromBrief`) that dropped the campaign's `schedule` reds the "confirming the brief" case.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createBrief, updateBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign, getCampaign, updateCampaignStatus } from '../src/features/campaign-orchestration/campaignService.js';
import { parseCampaignSchedule } from '../src/features/campaign-orchestration/routes.js';
import { setCampaignGoal, setCampaignSchedule } from '../src/features/campaign-orchestration/campaignService.js';
import { registerCampaignRunTagHooks } from '../src/features/campaign-orchestration/campaignRunTag.js';
import { ensureCampaignProject } from '../src/features/campaign-orchestration/campaignProject.js';
import { scheduleLaunch } from '../src/features/campaign-autopilot/scheduledLaunch.js';
import { createCampaign as createEmailCampaign, createTemplate } from '../src/features/email/emailService.js';
import { schedules } from '../src/features/email/scheduledSends.js';
import { createDraft } from '../src/features/social-publishing/postService.js';
import { clearScheduledUnpublish, createPage, setScheduledPublish, setScheduledUnpublish } from '../src/features/cms/cmsService.js';
import { createClient as createClientAccount } from '../src/features/campaign-ops/clientService.js';
import { addAsset } from '../src/features/campaign-ops/assetService.js';
import { createRequest, recordInterpretation } from '../src/features/campaign-ops/requestService.js';
import { proposeChangeSet, transitionChangeSet } from '../src/features/campaign-ops/changeSetService.js';
import { savePlan } from '../src/features/production/productionService.js';
import { addProjectMember, setProjectFacet, setProjectVisibility, updateProject } from '../src/features/projects/projectsService.js';
import { createCustomRole, createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { getBinding, savePolicy } from '../src/host/autonomyPolicy/store.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { registerCampaignRefResolver } from '../src/host/campaignRefs.js';
import {
  CALENDAR_MAX_ITEMS, __unregisterCampaignCalendar, calendarPast, calendarPlace, readCampaignCalendar, registerCampaignCalendar,
  type CalendarItem, type CampaignCalendarSource,
} from '../src/host/campaignCalendar.js';

let BASE: string; let server: http.Server; let n = 0;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const d = getToggleDefault('campaign-orchestration');
  if (d) await saveConfig({ ...d, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Body { campaign?: { schedule?: { startDate?: string; endDate?: string }; name?: string; updatedAt?: string; goal?: unknown }; error?: string; details?: { field?: string } }
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body; text: string }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m?.[1]) cookie = m[1]; }
    const text = await res.text();
    // The wire is untyped: `Body` names only the fields the cases below assert.
    let parsed: unknown; try { parsed = JSON.parse(text); } catch { parsed = {}; }
    return { status: res.status, body: parsed as Body, text };
  };
  return { get: (p: string) => call('GET', p), post: (p: string, b?: unknown) => call('POST', p, b), patch: (p: string, b?: unknown) => call('PATCH', p, b) };
}
const C = '/host/openwop-app/campaign-orchestration';

async function setup() {
  const tenantId = `org:sched-${Date.now()}-${n++}`;
  const user = client();
  const login = await user.post('/host/openwop-app/test/login', { email: `sched-${n++}@acme.test`, tenantId });
  expect(login.status).toBe(201);
  const userId = (login.body as { user?: { userId?: string } }).user?.userId ?? '';
  const org = await user.post('/host/openwop-app/orgs', { name: 'Client A' });
  const orgId = (org.body as { orgId?: string }).orgId ?? '';
  const brief = await createBrief(tenantId, orgId, userId, { name: `Launch ${n}`, channels: [{ type: 'email_sequence', enabled: true, config: {} }] });
  const { campaign } = await ensureDraftCampaign(tenantId, brief, userId);
  return { tenantId, user, id: campaign.id, path: `${C}/campaigns/${campaign.id}` };
}

describe('a campaign schedule', () => {
  it('sets both dates, one alone, and clears them', async () => {
    const s = await setup();
    expect((await s.user.get(s.path)).body.campaign).not.toHaveProperty('schedule');

    const both = await s.user.patch(s.path, { schedule: { startDate: '2027-03-01', endDate: '2027-03-31' } });
    expect(both.status, both.text).toBe(200);
    expect(both.body.campaign?.schedule).toEqual({ startDate: '2027-03-01', endDate: '2027-03-31' });
    expect((await s.user.get(s.path)).body.campaign?.schedule).toEqual({ startDate: '2027-03-01', endDate: '2027-03-31' });

    // A one-day campaign is allowed, and an empty string means "no date".
    expect((await s.user.patch(s.path, { schedule: { startDate: '2027-03-01', endDate: '2027-03-01' } })).body.campaign?.schedule).toEqual({ startDate: '2027-03-01', endDate: '2027-03-01' });
    expect((await s.user.patch(s.path, { schedule: { startDate: '', endDate: '2027-04-15' } })).body.campaign?.schedule).toEqual({ endDate: '2027-04-15' });
    expect((await s.user.patch(s.path, { schedule: { startDate: '2028-02-29' } })).body.campaign?.schedule).toEqual({ startDate: '2028-02-29' });

    const cleared = await s.user.patch(s.path, { schedule: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.campaign).not.toHaveProperty('schedule');
    expect(await getCampaign(s.tenantId, s.id)).not.toHaveProperty('schedule');
    await s.user.patch(s.path, { schedule: { startDate: '2027-03-01' } });
    expect((await s.user.patch(s.path, { schedule: {} })).body.campaign).not.toHaveProperty('schedule');
  });

  it('refuses a date that is not a calendar date, an end before the start and an unknown field, and writes nothing', async () => {
    const s = await setup();
    await s.user.patch(s.path, { schedule: { startDate: '2027-03-01', endDate: '2027-03-31' } });
    const before = await getCampaign(s.tenantId, s.id);
    const refused: Array<[unknown, string]> = [
      [{ startDate: '2027-02-30' }, 'schedule.startDate'],
      [{ startDate: '2027-13-01' }, 'schedule.startDate'],
      [{ endDate: '2027-03-31T10:00:00Z' }, 'schedule.endDate'],
      [{ endDate: '31/03/2027' }, 'schedule.endDate'],
      [{ startDate: 20270301 }, 'schedule.startDate'],
      [{ startDate: '2027-03-10', endDate: '2027-03-09' }, 'schedule.endDate'],
      [{ startDate: '2027-03-01', owner: 'someone' }, 'schedule'],
      ['2027-03-01', 'schedule'],
      [['2027-03-01'], 'schedule'],
    ];
    for (const [schedule, field] of refused) {
      const r = await s.user.patch(s.path, { schedule, name: 'Must not be applied' });
      expect(r.status, JSON.stringify(schedule)).toBe(400);
      expect(r.body, JSON.stringify(schedule)).toMatchObject({ error: 'validation_error', details: { field } });
    }
    expect(await getCampaign(s.tenantId, s.id)).toEqual(before);
  });

  it('the same dates again write nothing; a rename and a goal edit keep the dates', async () => {
    const s = await setup();
    const set = await s.user.patch(s.path, { schedule: { startDate: '2027-03-01', endDate: '2027-03-31' } });
    await new Promise((r) => setTimeout(r, 5));
    const again = await s.user.patch(s.path, { schedule: { endDate: '2027-03-31', startDate: '2027-03-01' } });
    expect(again.status).toBe(200);
    expect(again.body.campaign?.updatedAt).toBe(set.body.campaign?.updatedAt);

    const renamed = await s.user.patch(s.path, { name: 'Spring launch' });
    expect(renamed.body.campaign).toMatchObject({ name: 'Spring launch', schedule: { startDate: '2027-03-01', endDate: '2027-03-31' } });
    const goal = await s.user.patch(s.path, { goal: { outcome: { metric: 'leads', target: 50 } } });
    expect(goal.status).toBe(200);
    expect(goal.body.campaign?.schedule).toEqual({ startDate: '2027-03-01', endDate: '2027-03-31' });
  });

  it('another tenant gets a 404 and the campaign is unchanged', async () => {
    const s = await setup();
    await s.user.patch(s.path, { schedule: { startDate: '2027-03-01' } });
    const before = await getCampaign(s.tenantId, s.id);
    const other = await setup();
    const r = await other.user.patch(s.path, { schedule: { startDate: '2029-01-01' } });
    expect(r.status).toBe(404);
    expect(r.text).not.toContain('2027-03-01');
    expect(await getCampaign(s.tenantId, s.id)).toEqual(before);
    // A signed-out caller is a tenant of its own here: the same 404, and nothing cleared.
    expect((await client().patch(s.path, { schedule: null })).status).toBe(404);
    expect(await getCampaign(s.tenantId, s.id)).toEqual(before);
  });

  it('(pure) the parser normalises and clears', () => {
    expect(parseCampaignSchedule(null)).toBeNull();
    expect(parseCampaignSchedule({})).toBeNull();
    expect(parseCampaignSchedule({ startDate: null, endDate: '' })).toBeNull();
    expect(parseCampaignSchedule({ endDate: '2027-12-31' })).toEqual({ endDate: '2027-12-31' });
    expect(() => parseCampaignSchedule({ startDate: '2027-02-29' })).toThrow(/calendar date/);
  });
});

describe('ADR-1302 P1 — the campaign calendar', () => {
  interface Calendar { items: CalendarItem[]; campaigns: Array<{ id: string; name: string }>; sources: Record<string, CampaignCalendarSource> }
  const DAY = 86_400_000;
  const at = (days: number): string => new Date(Date.now() + days * DAY).toISOString();
  const day = (days: number): string => at(days).slice(0, 10);
  const TOGGLES = ['campaign-brief', 'campaign-autopilot', 'email', 'social-publishing', 'campaign-ops', 'production'];
  const setToggle = async (id: string, on: boolean): Promise<void> => {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: on ? 'on' : 'off' }, 'test');
  };
  let tenantId = ''; let orgA = ''; let orgB = ''; let adminId = ''; let editorId = '';
  let admin = ''; let editorA = ''; let viewerA = '';
  let campaignA = ''; let campaignB = ''; let emailB = '';

  const cookieFor = (userId: string, personalTenant = `ws:home-${userId}`): string => {
    const now = Math.floor(Date.now() / 1000);
    return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId, tier: 'user', userId, personalTenant, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
  };
  const raw = async (cookie: string, query: string): Promise<{ status: number; body: { calendar: Calendar; error?: string; details?: { field?: string } } }> => {
    const res = await fetch(`${BASE}${C}/calendar?${query}`, { headers: { cookie } });
    // JSON boundary: the cases assert each field they read.
    return { status: res.status, body: (await res.json()) as { calendar: Calendar; error?: string; details?: { field?: string } } };
  };
  const WINDOW = (): string => `from=${day(-1)}&to=${day(40)}`;
  const read = async (cookie: string, extra = ''): Promise<Calendar> => {
    const r = await raw(cookie, `${WINDOW()}${extra}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.calendar;
  };
  const kinds = (c: Calendar): string[] => c.items.map((i) => i.kind);
  /** `pages:<pageId>:<lane>`, where a page id has a colon of its own. */
  const pageIdOf = (i: CalendarItem | undefined): string => i?.id.split(':').slice(1, -1).join(':') ?? '';

  async function campaignIn(orgId: string, name: string): Promise<string> {
    const brief = await createBrief(tenantId, orgId, adminId, { name, channels: [{ type: 'email_sequence', enabled: true, config: {} }] });
    return (await ensureDraftCampaign(tenantId, brief, adminId)).campaign.id;
  }
  async function emailIn(orgId: string, name: string, when: string, marketingCampaignId?: string): Promise<string> {
    const template = await createTemplate({ tenantId, orgId, name, subject: 'Hello', body: 'Hello there', createdBy: adminId });
    const send = await createEmailCampaign({ tenantId, orgId, templateId: template.templateId, stage: 'lead', createdBy: adminId, ...(marketingCampaignId ? { marketingCampaignId } : {}) });
    await schedules.put({
      tenantId, orgId, campaignId: send.campaignId, kind: 'at', at: when, sendAs: adminId, scheduledBy: adminId, scheduledAt: at(0),
      pin: { templateId: template.templateId, templateVersion: 1, contentHash: 'h', senderAddress: 'a@example.test', audienceHash: 'h' },
      testSendAt: at(0), state: 'scheduled', updatedAt: at(0),
    });
    return send.campaignId;
  }

  beforeAll(async () => {
    for (const t of TOGGLES) await setToggle(t, true);
    tenantId = (await createWorkspace({ name: 'Agency', ownerSubject: 'oidc:cal-owner' })).tenantId;
    const person = async (id: string): Promise<string> => (await upsertFromPrincipal({ tenantId, principalId: `oidc:cal-${id}`, source: 'oidc' })).userId;
    adminId = await person('admin');
    editorId = await person('editor'); const viewerId = await person('viewer');
    orgA = (await createOrg({ tenantId, createdBy: 'seed', name: 'Client A' })).orgId;
    orgB = (await createOrg({ tenantId, createdBy: 'seed', name: 'Client B' })).orgId;
    await createMember({ tenantId, orgId: tenantId, subject: adminId, displayName: 'Admin', roles: ['admin'] });
    // A session stays in a shared workspace only for someone seated at its root; the root
    // seat grants nothing in a client.
    for (const subject of [editorId, viewerId]) await createMember({ tenantId, orgId: tenantId, subject, displayName: 'Seat', roles: ['viewer'] });
    for (const orgId of [orgA, orgB]) await createMember({ tenantId, orgId, subject: adminId, displayName: 'Admin', roles: ['admin'] });
    await createMember({ tenantId, orgId: orgA, subject: editorId, displayName: 'Editor', roles: ['editor'] });
    await createMember({ tenantId, orgId: orgA, subject: viewerId, displayName: 'Viewer', roles: ['viewer'] });
    admin = cookieFor(adminId); editorA = cookieFor(editorId); viewerA = cookieFor(viewerId);
    for (const [orgId, name] of [[orgA, 'Client A'], [orgB, 'Client B']] as const) await createClientAccount({ tenantId, orgId, name, createdBy: adminId });

    campaignA = await campaignIn(orgA, 'Spring');
    campaignB = await campaignIn(orgB, 'Autumn');
    for (const [id, orgId] of [[campaignA, orgA], [campaignB, orgB]] as const) {
      // Written out of time order, so the order below is the read's.
      await setCampaignGoal(tenantId, id, { outcome: { metric: 'leads', target: 5, by: day(30) } });
      await setCampaignSchedule(tenantId, id, { startDate: day(2), endDate: day(28) });
      const campaign = await getCampaign(tenantId, id);
      if (!campaign) throw new Error('campaign missing');
      await scheduleLaunch({ tenantId, campaign, actingUserId: adminId, launchAt: at(8) });
      await createDraft(tenantId, orgId, { platform: 'linkedin', accountRef: 'page-1', text: 'Big   news\nfor spring', campaignId: id, scheduledFor: at(6) }, adminId);
      const email = await emailIn(orgId, 'Launch email', at(4), id);
      if (orgId === orgB) emailB = email;
      const projectId = await ensureCampaignProject(campaign, adminId);
      await updateProject(tenantId, projectId, { charter: { milestones: [
        { id: 'm1', title: 'Copy signed off', dueDate: day(10), done: true }, { id: 'm2', title: 'Someday', dueDate: 'week 3', done: false }, { id: 'm3', title: 'No date', done: false },
      ] } });
      for (const deliverable of ['Old video', 'Video']) {
        await savePlan({ tenantId, orgId, briefId: campaign.briefId, strategySummary: 'Plan', timeline: { milestones: [{ date: day(12), deliverable }] } });
        await new Promise((r) => setTimeout(r, 5)); // `generatedAt` decides which draft is newest
      }
      const page = await createPage({ tenantId, orgId, title: 'Landing', createdBy: adminId, sections: [{ type: 'hero', data: { heading: 'Tuesday' } }] });
      const field = `sections[${page.sections[0]!.sectionId}].data.heading`;
      const asset = await addAsset({ tenantId, orgId, campaignId: id, destination: 'openwop.cms.page', locator: { pageId: page.pageId }, label: 'Landing', editableFields: [field], createdBy: adminId });
      await setScheduledPublish(tenantId, orgId, page.pageId, at(14), adminId);
      const request = await createRequest({ tenantId, orgId, text: 'Move it to Thursday', assetIds: [asset.assetId], campaignId: id, createdBy: adminId });
      await recordInterpretation(tenantId, orgId, request.requestId, 1, { intents: [{ kind: 'replace_text', find: 'Tuesday', replace: 'Thursday', evidence: 'date' }], questions: [] });
      const proposed = await proposeChangeSet({ tenantId, orgId, requestId: request.requestId, version: 1, idempotencyKey: `cal:${request.requestId}`, createdBy: adminId, proposal: { assets: [{ assetId: asset.assetId, edits: [{ field, find: 'Tuesday', replace: 'Thursday' }] }] } });
      if (proposed.kind !== 'created') throw new Error(JSON.stringify(proposed));
      await transitionChangeSet(tenantId, orgId, proposed.changeSet.changeSetId, ['proposed'], 'in_review', { reviewDueAt: at(5) });
    }
    // A page and an email of client A that belong to no campaign.
    const loose = await createPage({ tenantId, orgId: orgA, title: 'Loose page', createdBy: adminId, sections: [] });
    await setScheduledPublish(tenantId, orgA, loose.pageId, at(16), adminId);
    await emailIn(orgA, 'Loose email', at(17));
  });
  afterAll(async () => { for (const t of TOGGLES) await setToggle(t, false); });

  it('one campaign returns every owner\'s date, in order, with its state', async () => {
    const c = await read(admin, `&campaignId=${campaignA}`);
    expect(kinds(c)).toEqual(['campaign-start', 'email', 'review-due', 'post', 'launch', 'milestone', 'deliverable', 'page-publish', 'campaign-end', 'goal']);
    expect(c.items.every((i) => i.orgId === orgA && i.campaignId === campaignA)).toBe(true);
    expect(c.campaigns).toEqual([{ id: campaignA, name: 'Spring' }]);
    const of = (kind: string): CalendarItem | undefined => c.items.find((i) => i.kind === kind);
    expect(of('campaign-start')).toMatchObject({ at: day(2), allDay: true, state: 'planned', move: 'campaign' });
    expect(of('email')).toMatchObject({ title: 'Launch email', allDay: false, state: 'planned', move: 'email' });
    expect(of('post')).toMatchObject({ title: 'Big news for spring', move: 'post' });
    expect(of('post')).not.toHaveProperty('href');
    expect(of('milestone')).toMatchObject({ title: 'Copy signed off', state: 'done', move: 'milestone' });
    expect(of('deliverable')).toMatchObject({ title: 'Video' }); // the newest draft only
    expect(of('deliverable')).not.toHaveProperty('move');
    expect(of('review-due')).toMatchObject({ title: 'Move it to Thursday' });
    expect(Object.values(c.sources).map((s) => s.status)).toEqual(Array(8).fill('ok'));
    // A date that is not a date is counted, not dropped in silence.
    expect(c.sources.milestones).toEqual({ status: 'ok', count: 1, undated: 1 });
  });

  it('confirming the brief brings the draft up to date and leaves its dates and goal on the calendar', async () => {
    const id = await campaignIn(orgA, 'Confirmed later');
    await setCampaignSchedule(tenantId, id, { startDate: day(50), endDate: day(55) });
    await setCampaignGoal(tenantId, id, { outcome: { metric: 'leads', target: 5, by: day(56) } });
    const dates = async (): Promise<Array<[string, string]>> => {
      const r = await raw(admin, `from=${day(45)}&to=${day(60)}&campaignId=${id}`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.calendar.items.map((i) => [i.kind, i.at]);
    };
    const expected = [['campaign-start', day(50)], ['campaign-end', day(55)], ['goal', day(56)]];
    expect(await dates()).toEqual(expected);
    const briefId = (await getCampaign(tenantId, id))?.briefId ?? '';
    await updateBrief(tenantId, briefId, { productName: 'Bottle', personaIds: ['p-1'], messaging: { primaryValueProp: 'Cold' }, channels: [{ type: 'ad_variants', enabled: true, config: {} }] }, adminId);
    await updateBrief(tenantId, briefId, { status: 'confirmed' }, adminId);
    expect((await getCampaign(tenantId, id))?.channels).toEqual(['ad_variants']); // the refresh ran
    expect(await dates()).toEqual(expected);
    // A date cleared afterwards leaves the calendar.
    await setCampaignSchedule(tenantId, id, { endDate: day(55) });
    expect(await dates()).toEqual(expected.slice(1));
  });

  it('a row with no campaign is in the all-campaigns view only', async () => {
    const all = await read(admin);
    const loose = all.items.filter((i) => i.title.startsWith('Loose'));
    expect(loose.map((i) => i.kind)).toEqual(['page-publish', 'email']);
    for (const i of loose) expect(i).not.toHaveProperty('campaignId');
    expect((await read(admin, `&campaignId=${campaignA}`)).items.some((i) => i.title.startsWith('Loose'))).toBe(false);
  });

  it('another client\'s dates are absent for every source; asking for them is a 404 or nothing', async () => {
    const both = await read(admin);
    expect(both.items.filter((i) => i.orgId === orgB)).toHaveLength(10);
    expect(both.items.some((i) => i.id === `emails:${emailB}`)).toBe(true);
    const mine = await read(editorA);
    expect(mine.items.filter((i) => i.orgId !== orgA)).toEqual([]);
    expect(mine.items).toHaveLength(12);
    expect(mine.campaigns.map((x) => x.id)).toEqual([campaignA]);
    expect((await read(editorA, `&orgId=${orgB}`)).items).toEqual([]);
    expect((await raw(editorA, `${WINDOW()}&campaignId=${campaignB}`)).status).toBe(404);
    expect((await raw(admin, `${WINDOW()}&campaignId=${campaignA}&orgId=${orgB}`)).status).toBe(404);
  });

  it('a reader sees the dates and is offered no move; a page schedule needs the publish right', async () => {
    const seen = await read(viewerA, `&campaignId=${campaignA}`);
    expect(seen.items).toHaveLength(10);
    expect(seen.items.filter((i) => i.move)).toEqual([]);
    const page = (c: Calendar): CalendarItem | undefined => c.items.find((i) => i.kind === 'page-publish' && i.campaignId === campaignA);
    expect(page(await read(editorA))).not.toHaveProperty('move');
    expect(page(await read(admin))).toMatchObject({ move: 'page' });
    // A custom role can hold the publish right without being an admin (ADR 0942 D13), and
    // the page's own route accepts it.
    const { userId } = await upsertFromPrincipal({ tenantId, principalId: 'oidc:cal-publisher', source: 'oidc' });
    const role = await createCustomRole({ tenantId, orgId: orgA, name: 'Publisher', scopes: ['workspace:read', 'host:content:publish'] });
    await createMember({ tenantId, orgId: tenantId, subject: userId, displayName: 'Publisher', roles: ['viewer'] });
    await createMember({ tenantId, orgId: orgA, subject: userId, displayName: 'Publisher', roles: [role.roleId] });
    const theirs = await read(cookieFor(userId), `&campaignId=${campaignA}`);
    expect(theirs.items.filter((i) => i.move).map((i) => i.kind)).toEqual(['page-publish']);
    const row = page(theirs);
    const res = await fetch(`${BASE}/host/openwop-app/cms/orgs/${orgA}/pages/${pageIdOf(row)}/schedule`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: cookieFor(userId) }, body: JSON.stringify({ at: row?.at }),
    });
    expect(res.status, await res.text()).toBe(200);
  });

  it('a project member who may not read the campaign sees the milestone without its campaign', async () => {
    const { userId } = await upsertFromPrincipal({ tenantId, principalId: 'oidc:cal-guest', source: 'oidc' });
    await createMember({ tenantId, orgId: tenantId, subject: userId, displayName: 'Guest', roles: ['viewer'] });
    const role = await createCustomRole({ tenantId, orgId: orgA, name: 'Runs only', scopes: ['runs:read'] });
    await createMember({ tenantId, orgId: orgA, subject: userId, displayName: 'Guest', roles: [role.roleId] });
    const campaign = await getCampaign(tenantId, campaignA);
    if (!campaign) throw new Error('campaign missing');
    const projectId = await ensureCampaignProject(campaign, adminId);
    await addProjectMember(tenantId, projectId, `user:${userId}`, 'contributor');
    // Today the projects feature refuses to make a campaign's project private (ADR 0852 D1).
    // The calendar must not depend on that lock, so the case lifts it.
    await setProjectFacet(tenantId, projectId, undefined);
    await setProjectVisibility(tenantId, projectId, 'private');
    try {
      const c = await read(cookieFor(userId));
      expect(kinds(c)).toEqual(['milestone']);
      expect(c.items[0]).toMatchObject({ title: 'Copy signed off' });
      expect(c.items[0]).not.toHaveProperty('campaignId');
      expect(c.campaigns).toEqual([]);
      expect((await raw(cookieFor(userId), `${WINDOW()}&campaignId=${campaignA}`)).status).toBe(404);
    } finally {
      await setProjectVisibility(tenantId, projectId, 'org');
      await setProjectFacet(tenantId, projectId, 'campaign');
    }
  });

  it('no move is offered where the owner\'s route would refuse the row: a gated publish, a closed campaign\'s launch', async () => {
    const send = async (method: string, path: string, body: unknown): Promise<number> =>
      (await fetch(`${BASE}/host/openwop-app${path}`, { method, headers: { 'content-type': 'application/json', cookie: admin }, body: JSON.stringify(body) })).status;
    const moves = async (): Promise<Record<string, string | undefined>> =>
      Object.fromEntries((await read(admin, `&campaignId=${campaignA}`)).items.map((i) => [i.kind, i.move]));
    const page = (await read(admin, `&campaignId=${campaignA}`)).items.find((i) => i.kind === 'page-publish');
    const pageId = pageIdOf(page);
    await setScheduledUnpublish(tenantId, orgA, pageId, at(20), adminId);
    const publishPath = `/cms/orgs/${orgA}/pages/${pageId}/schedule`;
    const launchPath = `/campaign-autopilot/campaigns/${campaignA}/launch-schedule`;
    try {
      expect(await moves()).toMatchObject({ 'page-publish': 'page', 'page-unpublish': 'page', launch: 'launch' });
      expect(await send('POST', publishPath, { at: page?.at })).toBe(200);

      await setToggle('cms-approval-gate', true);
      const gated = await moves();
      expect(gated['page-publish']).toBeUndefined();
      expect(gated['page-unpublish']).toBe('page'); // taking a page down is never gated
      expect(await send('POST', publishPath, { at: page?.at })).toBe(409);

      await updateCampaignStatus(tenantId, campaignA, 'paused');
      expect((await moves()).launch).toBeUndefined();
      expect(await send('PUT', launchPath, { launchAt: at(8) })).toBe(409);
    } finally {
      await setToggle('cms-approval-gate', false);
      await clearScheduledUnpublish(tenantId, orgA, pageId, adminId);
      await updateCampaignStatus(tenantId, campaignA, 'active'); // clears the remembered stop
      await updateCampaignStatus(tenantId, campaignA, 'draft');
    }
  });

  it('a source that throws is failed and one that is off is unavailable; the rest still answer', async () => {
    registerCampaignCalendar('broken', { featureId: null, read: () => Promise.reject(new Error('store down')) });
    await setToggle('email', false);
    try {
      const c = await read(admin, `&campaignId=${campaignA}`);
      expect(c.sources.broken).toEqual({ status: 'failed', error: 'read_failed' });
      expect(c.sources.emails).toEqual({ status: 'unavailable', reason: 'feature_off' });
      expect(kinds(c)).not.toContain('email');
      expect(c.items).toHaveLength(9);
    } finally {
      __unregisterCampaignCalendar('broken');
      await setToggle('email', true);
    }
  });

  it('with Operations off, the pages of one campaign are unavailable, and the view of all campaigns still shows them', async () => {
    await setToggle('campaign-ops', false);
    try {
      const one = await read(admin, `&campaignId=${campaignA}`);
      expect(one.sources.pages).toEqual({ status: 'unavailable', reason: 'feature_off' });
      expect(kinds(one)).not.toContain('page-publish');
      const all = await read(admin);
      expect(all.sources.pages).toEqual({ status: 'ok', count: 3 });
      for (const i of all.items.filter((x) => x.kind === 'page-publish')) expect(i).not.toHaveProperty('campaignId');
    } finally { await setToggle('campaign-ops', true); }
  });

  it('client reviews whose access cannot be read are failed, not absent', async () => {
    const access = { isEnabled: async (id: string) => id === 'campaign-ops', planIncludes: async () => true, planExemption: null };
    const reviewsWhen = async (userId: string, brokenOrg?: string): Promise<CampaignCalendarSource | undefined> => {
      const real = DurableCollection.prototype.get;
      const spy = vi.spyOn(DurableCollection.prototype, 'get').mockImplementation(async function (this: DurableCollection<unknown>, id: string) {
        if (id === brokenOrg) throw new Error('store down');
        return real.call(this, id);
      });
      try {
        return (await readCampaignCalendar({ tenantId, from: day(-1), to: day(40), reader: { subject: userId, userId, durable: true } }, access)).sources.reviews;
      } finally { spy.mockRestore(); }
    };
    expect(await reviewsWhen(editorId)).toEqual({ status: 'ok', count: 1 });
    expect(await reviewsWhen(adminId)).toEqual({ status: 'ok', count: 2 });
    // The client's own row, then the workspace root that says who is an agency admin.
    expect(await reviewsWhen(editorId, orgA)).toEqual({ status: 'failed', error: 'read_failed' });
    expect(await reviewsWhen(adminId, tenantId)).toEqual({ status: 'failed', error: 'read_failed' });
  });

  it('an operator whose plan lacks autonomy is judged by the client\'s publish policy, as on the page\'s route', async () => {
    const operatorTenant = 'user:cal-operator';
    const ENV = {
      OPENWOP_SUPERADMIN_TENANTS: operatorTenant,
      OPENWOP_BILLING_BUNDLE_PRICES: JSON.stringify({ price_mktg: 'marketing' }),
      OPENWOP_BILLING_PLAN_FEATURES: JSON.stringify({ free: ['billing'], pro: ['billing'] }),
    };
    const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
    // A person with their own workspace is judged as that workspace's account.
    const { userId } = await upsertFromPrincipal({ tenantId: operatorTenant, principalId: 'oidc:cal-operator', source: 'oidc' });
    for (const orgId of [tenantId, orgA]) await createMember({ tenantId, orgId, subject: userId, displayName: 'Operator', roles: ['admin'] });
    const operator = cookieFor(userId, operatorTenant);
    const policy = async (preset: 'review-everything@1' | 'guarded@1'): Promise<unknown> =>
      savePolicy({ tenantId, orgId: orgA, input: { kind: 'preset', preset }, actor: adminId, expected: await getBinding(tenantId, orgA) });
    const pageRow = async (): Promise<CalendarItem | undefined> =>
      (await read(operator, `&campaignId=${campaignA}`)).items.find((i) => i.kind === 'page-publish');
    const schedule = async (row: CalendarItem | undefined): Promise<number> =>
      (await fetch(`${BASE}/host/openwop-app/cms/orgs/${orgA}/pages/${pageIdOf(row)}/schedule`, {
        method: 'POST', headers: { 'content-type': 'application/json', cookie: operator }, body: JSON.stringify({ at: row?.at }),
      })).status;
    Object.assign(process.env, ENV);
    for (const t of ['billing', 'campaign-orchestration.autonomy']) await setToggle(t, true);
    try {
      expect((await raw(admin, WINDOW())).status, 'the plan lacks Campaign Studio').toBe(403);
      const open = await pageRow();
      expect(open).toMatchObject({ move: 'page' });
      expect(await schedule(open)).toBe(200);

      await policy('review-everything@1');
      const gated = await pageRow();
      expect(gated).toBeDefined();
      expect(gated).not.toHaveProperty('move');
      expect(await schedule(gated)).toBe(409);
    } finally {
      await policy('guarded@1');
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      for (const t of ['billing', 'campaign-orchestration.autonomy']) await saveConfig({ ...getToggleDefault(t)! }, 'test');
    }
  });

  it('refuses a window that is missing, reversed, not a date or over 92 days', async () => {
    for (const [query, field] of [['', 'from'], ['from=2027-01-01', 'to'], ['from=2027-02-30&to=2027-03-01', 'from'], ['from=2027-01-02&to=2027-01-01', 'to'], ['from=2027-01-01&to=2027-04-03', 'to']] as const) {
      const r = await raw(admin, query);
      expect(r.status, query).toBe(400);
      expect(r.body.details?.field, query).toBe(field);
    }
    expect((await raw(admin, 'from=2027-01-01&to=2027-04-02')).status).toBe(200); // 92 days
  });

  it('(seam) plans go by their dates first: only a plan with something to show has its campaign looked up', async () => {
    const plan = (briefId: string, date: string): Promise<unknown> =>
      savePlan({ tenantId, orgId: orgA, briefId, strategySummary: 'Plan', timeline: { milestones: [{ date, deliverable: 'Elsewhere' }] } });
    await plan('brief-long-ago', day(-300)); await plan('brief-next-year', day(300)); await plan('brief-no-date', 'week 3');
    const asked: string[] = [];
    const none = async (): Promise<null> => null;
    registerCampaignRefResolver({ get: none, ofBriefRecord: none, runTagForBrief: none, forBrief: async (_tenant, briefId) => { asked.push(briefId); return null; } });
    try {
      const only = { isEnabled: async (id: string) => id === 'production', planIncludes: async () => false, planExemption: null };
      const query = { tenantId, from: day(-1), to: day(40), reader: { subject: adminId, userId: adminId, durable: true } };
      const all = await readCampaignCalendar(query, only);
      expect(all.items.filter((i) => i.kind === 'deliverable').map((i) => i.title)).toEqual(['Video', 'Video']);
      const briefs = await Promise.all([campaignA, campaignB].map(async (id) => (await getCampaign(tenantId, id))?.briefId));
      expect([...asked].sort()).toEqual([...briefs].sort());
      expect(all.sources.production).toEqual({ status: 'ok', count: 2, undated: 1 });
      // One campaign's view must know whose the unplaceable date is, and it is not this campaign's.
      const one = await readCampaignCalendar({ ...query, campaignId: campaignA }, only);
      expect(asked).toContain('brief-no-date');
      expect(one.sources.production).toEqual({ status: 'ok', count: 0 });
    } finally {
      registerCampaignRunTagHooks(); // puts the real resolver back
    }
  });

  it('(seam) a slow source times out alone and stops reading, and a crowded one says it was cut', async () => {
    const item = (i: number): CalendarItem => ({ id: `many:${String(i).padStart(4, '0')}`, kind: 'post', title: 't', at: '2027-01-05', allDay: true, orgId: 'o', state: 'planned' });
    registerCampaignCalendar('slow', { featureId: null, read: () => new Promise(() => undefined) });
    let reads = 0;
    registerCampaignCalendar('busy', { featureId: null, read: async (ctx) => {
      for (let i = 0; i < 100; i += 1) {
        ctx.signal.throwIfAborted();
        reads += 1;
        await new Promise((r) => setTimeout(r, 20));
      }
      return { items: [] };
    } });
    let lateReads = 0;
    registerCampaignCalendar('stuck', { featureId: 'stuck', read: async () => ({ items: [] }) });
    registerCampaignCalendar('late', { featureId: 'late', read: async () => { lateReads += 1; return { items: [] }; } });
    registerCampaignCalendar('many', { featureId: null, read: async () => ({ items: Array.from({ length: CALENDAR_MAX_ITEMS + 1 }, (_, i) => item(i)) }) });
    try {
      // Only the two sources above run: every feature reads as off, and the always-on ones find no such tenant.
      // `stuck` never learns whether it is on, and `late` learns it after its bound.
      const isEnabled = (id: string): Promise<boolean> =>
        id === 'stuck' ? new Promise(() => undefined) : id === 'late' ? new Promise((r) => setTimeout(() => r(true), 220)) : Promise.resolve(false);
      const off = { isEnabled, planIncludes: async () => false, planExemption: null };
      const out = await readCampaignCalendar({ reader: { subject: 'nobody', durable: false }, tenantId: 'none', from: '2027-01-01', to: '2027-01-31' }, off, { timeoutMs: 200 });
      expect(out.sources.slow).toEqual({ status: 'failed', error: 'timeout' });
      expect(out.sources.busy).toEqual({ status: 'failed', error: 'timeout' });
      expect(out.sources.stuck).toEqual({ status: 'failed', error: 'timeout' });
      expect(out.sources.late).toEqual({ status: 'failed', error: 'timeout' });
      const readsAtTimeout = reads;
      await new Promise((r) => setTimeout(r, 100));
      expect(reads).toBe(readsAtTimeout);
      expect(lateReads).toBe(0);
      expect(out.sources.many).toEqual({ status: 'ok', count: CALENDAR_MAX_ITEMS, truncated: true });
      expect(out.items).toHaveLength(CALENDAR_MAX_ITEMS);
    } finally {
      __unregisterCampaignCalendar('slow');
      __unregisterCampaignCalendar('busy');
      __unregisterCampaignCalendar('stuck');
      __unregisterCampaignCalendar('late');
      __unregisterCampaignCalendar('many');
    }
  });

  it('needs no request: a person reads what the route shows them, and nobody reads nothing', async () => {
    const on = { isEnabled: async () => true, planIncludes: async () => true, planExemption: null };
    const window = { tenantId, from: day(-1), to: day(40) };
    const mine = await readCampaignCalendar({ ...window, reader: { subject: editorId, userId: editorId, durable: true } }, on);
    expect(mine.items.map((i) => i.id)).toEqual((await read(editorA)).items.map((i) => i.id));
    expect(mine.items).toHaveLength(12);
    // The rules answer OWNER when they are given no subject, so this must stop before them.
    const nobody = await readCampaignCalendar({ ...window, reader: null }, on);
    expect(nobody.items).toEqual([]);
    expect(Object.values(nobody.sources)).toEqual(Array(8).fill({ status: 'unavailable', reason: 'no_person' }));
    // Someone with no account has no client-org rows, whatever is switched on.
    const guest = await readCampaignCalendar({ ...window, reader: { subject: 'session:x', durable: false } }, on);
    expect(guest.items).toEqual([]);
  });

  it('(pure) a date is over once the day has ended everywhere; text is not a date', () => {
    const place = { at: '2027-01-05', allDay: true };
    expect(calendarPast(place, Date.parse('2027-01-06T11:59:00Z'))).toBe(false);
    expect(calendarPast(place, Date.parse('2027-01-06T12:01:00Z'))).toBe(true);
    expect(calendarPlace('2027-02-30')).toBeNull();
    expect(calendarPlace('week 3')).toBeNull();
    expect(calendarPlace('2027-01-05T09:00:00+02:00')).toEqual({ at: '2027-01-05T07:00:00.000Z', allDay: false });
  });
});

/** ADR 0167 (addition 2026-12-26). Sabotage: dropping the per-platform `allowed` list in
 *  `parseCampaignAdTarget`, or a required extra, reds the refusal case; dropping
 *  `sameAdTarget` in `setCampaignAdTarget` reds the "same choice" step. */
describe('a campaign ad account', () => {
  const META = { platform: 'meta', adAccountId: 'act_123', landingUrl: 'https://acme.test/spring', dailyBudgetMinor: 2500, currency: 'USD', pageId: '998877' };
  const targetOf = async (tenantId: string, id: string) => (await getCampaign(tenantId, id))?.adTarget;

  it('is set, kept by a rename, written once, and cleared', async () => {
    const s = await setup();
    const set = await s.user.patch(s.path, { adTarget: META });
    expect(set.status, set.text).toBe(200);
    expect(await targetOf(s.tenantId, s.id)).toEqual(META);
    await new Promise((r) => setTimeout(r, 5));
    expect((await s.user.patch(s.path, { adTarget: { ...META } })).body.campaign?.updatedAt).toBe(set.body.campaign?.updatedAt);
    await s.user.patch(s.path, { name: 'Renamed' });
    expect(await targetOf(s.tenantId, s.id)).toEqual(META);
    expect((await s.user.patch(s.path, { adTarget: null })).status).toBe(200);
    expect(await getCampaign(s.tenantId, s.id)).not.toHaveProperty('adTarget');
  });

  it('refuses a choice the platform could not use, and writes nothing', async () => {
    const s = await setup();
    const { pageId: _page, ...noPage } = META;
    const refused: Array<[unknown, string]> = [
      ['act_123', 'adTarget'],
      [{ ...META, platform: 'googel' }, 'adTarget.platform'],
      [{ ...META, adAccountId: 'act_1; DROP' }, 'adTarget.adAccountId'],
      [{ ...META, landingUrl: 'http://acme.test' }, 'adTarget.landingUrl'],
      [{ ...META, dailyBudgetMinor: 0 }, 'adTarget.dailyBudgetMinor'],
      [{ ...META, dailyBudgetMinor: 25.5 }, 'adTarget.dailyBudgetMinor'],
      [{ ...META, currency: 'usd' }, 'adTarget.currency'],
      [noPage, 'adTarget.pageId'],
      [{ ...noPage, platform: 'tiktok' }, 'adTarget.identityId'],
      [{ ...noPage, platform: 'google' }, 'adTarget.euPoliticalAdvertising'],
      [{ ...META, platform: 'linkedin' }, 'adTarget'],
    ];
    for (const [adTarget, field] of refused) {
      const r = await s.user.patch(s.path, { adTarget, name: 'Must not be applied' });
      expect(r.status, JSON.stringify(adTarget)).toBe(400);
      expect(r.body, JSON.stringify(adTarget)).toMatchObject({ error: 'validation_error', details: { field } });
    }
    const other = await setup();
    expect((await other.user.patch(s.path, { adTarget: META })).status).toBe(404);
    const after = await getCampaign(s.tenantId, s.id);
    expect(after).not.toHaveProperty('adTarget');
    expect(after?.name).not.toBe('Must not be applied');
  });
});
