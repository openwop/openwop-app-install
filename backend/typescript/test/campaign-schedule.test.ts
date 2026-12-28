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
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign, getCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import { parseCampaignSchedule } from '../src/features/campaign-orchestration/routes.js';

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
