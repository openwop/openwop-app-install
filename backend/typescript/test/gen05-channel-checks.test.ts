/**
 * unique-kill: backend/typescript/src/features/campaign-orchestration/channelChecks.ts — a check that did not run (brand, length limits) reported as passed, or another campaign's draft checks read through a recorded run id
 *
 * Campaign Studio GEN-05 — the checks a channel draft went through, by name.
 *
 * Pure cases fold recorded reports; route cases use the real app (memory
 * storage, cookie sessions), a tagged run row and its recorded generate event.
 * The reports in the route cases are produced by the REAL node pack's
 * `contentQualityCheck`, so the shape under test is the one the pack writes.
 *
 *   1. a clean ad draft: every check has a name and a state; reading level is a
 *      measurement, never a pass;
 *   2. what did not run is `not-checked`, never a pass: no quality report; a
 *      platform with no limits on record; a brand the draft was not checked
 *      against;
 *   3. what does not apply says so: duplicates and length on a landing page,
 *      brand when the brief names none;
 *   4. findings keep the run's words and their items; an error fails, a warning
 *      warns; a failed brand report fails the brand check;
 *   5. the route: the channel's newest recorded run, the latest draft step in
 *      it; none / not generated / skipped are said, not drawn as empty passes;
 *   6. the route refuses a reader of another client (404), an unknown channel
 *      (400) and Campaign Studio off (404), and will not read a run that is not
 *      tagged with this campaign.
 *
 * Sabotages, each run and each red: no report read as a pass (2); unchecked
 * platform limits read as a pass (2); a brand never checked read as not applying
 * (2); duplicates passing on a landing page (3); an error finding only warning
 * (4); a failed brand report passing (4); the run's campaign tag not checked (6);
 * the first draft step read in place of the latest (5); any step's output read as
 * the draft step (5); a skipped channel read as checks (5); reading level given a
 * pass (1); the Campaign Studio toggle not checked on the route (6).
 * Not covered: a real channel run's events (the route cases record an event
 * shaped like the pack's output).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign, recordChannelOutcome } from '../src/features/campaign-orchestration/campaignService.js';
import { stampCampaignRun } from '../src/features/campaign-orchestration/campaignRunTag.js';
import { foldChannelChecks, CHANNEL_CHECK_NAMES, type ChannelCheck, type ChannelChecksRead } from '../src/features/campaign-orchestration/channelChecks.js';
import { buildUploadFile, type UploadFile } from '../src/features/campaign-orchestration/adUploadFiles.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import type { RunRecord } from '../src/types.js';
import { contentQualityCheck } from '../../../packs/feature.campaign-channels.nodes/index.mjs';

let BASE: string;
let server: http.Server;
let storage: Storage;
let TENANT: string;
let adminUser: string;
let cookieA: string;
let cookieB: string;
let orgA: string;
let orgB: string;
let n = 0;

/** The real pack's quality report for a draft (the `content-quality-check` node). */
async function qualityOf(draft: Record<string, unknown>, channel: string): Promise<Record<string, unknown>> {
  const out = await contentQualityCheck({ inputs: { draft, channel } }) as { status: string; outputs: { report: Record<string, unknown> } };
  expect(out.status).toBe('success');
  return out.outputs.report;
}
const AD = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  channel: 'ad_variants', citations: [{ id: 'src_1' }],
  platformSets: [{ platform: 'google', variants: [{ headline: 'Refills in a day', description: 'Order by noon and it ships today.' }, { headline: 'Never run out again', description: 'A reminder before the last one is gone.' }] }],
  ...over,
});
const byName = (checks: ChannelCheck[]): Record<string, ChannelCheck> => Object.fromEntries(checks.map((c) => [c.name, c]));

describe('GEN-05 — folding the recorded reports into named checks', () => {
  it('1. a clean ad draft: five named checks in a fixed order; reading level is a measurement', async () => {
    const draft = AD();
    const out = foldChannelChecks('ad_variants', { draft, qualityReport: await qualityOf(draft, 'ad_variants'), complianceReport: { deterministicScore: 96, issues: [], hasBannedPhrase: false, passesThreshold: true, checkedAt: '2026-12-18T00:00:00Z' } });
    expect(out.checks.map((c) => c.name)).toEqual([...CHANNEL_CHECK_NAMES]);
    const c = byName(out.checks);
    expect(c.claims).toMatchObject({ state: 'pass', findings: [], detail: { basis: 'citations-only' } });
    expect(c.duplicates).toMatchObject({ state: 'pass', findings: [] });
    expect(c['reading-level']!.state).toBe('info');
    expect(c['reading-level']!.detail).toMatchObject({ band: expect.stringMatching(/^(easy|standard|technical)$/), score: expect.any(Number) });
    expect(c.length).toMatchObject({ state: 'pass', findings: [] });
    expect(c.brand).toMatchObject({ state: 'pass', findings: [], detail: { score: 96 } });
    expect(out.contentMissing).toBe(false);
    expect(out.passes).toBe(true);
    expect(typeof out.score).toBe('number');
  });

  it('2. what did not run is not-checked, never a pass', async () => {
    // No quality report at all.
    const bare = byName(foldChannelChecks('ad_variants', { draft: AD() }).checks);
    for (const name of CHANNEL_CHECK_NAMES) expect(bare[name]!.state, name).toBe('not-checked');
    // A platform with no limits on record: its lengths were not checked.
    const odd = AD({ platformSets: [{ platform: 'carrier-pigeon', variants: [{ headline: 'A', description: 'B' }] }] });
    const length = byName(foldChannelChecks('ad_variants', { draft: odd, qualityReport: await qualityOf(odd, 'ad_variants') }).checks).length!;
    expect(length.state).toBe('not-checked');
    expect(length.findings.map((f) => f.text).join(' ')).toMatch(/Length limits were not checked for "carrier-pigeon"/);
    // The brief names a brand, and the draft was not checked against it.
    const flagged = AD({ brandNotApplied: { checked: false } });
    const q = await qualityOf(flagged, 'ad_variants');
    (q.issues as unknown[]).push({ dimension: 'brand', severity: 'warning', code: 'brand_not_checked', description: "This draft was not checked against the brand's rules (banned phrases, required phrases, tone). Check it by hand before approving." });
    const brand = byName(foldChannelChecks('ad_variants', { draft: flagged, qualityReport: q, complianceReport: null }).checks).brand!;
    expect(brand.state).toBe('not-checked');
    expect(brand.findings[0]!.text).toMatch(/was not checked against the brand's rules/);
  });

  it('3. what does not apply says so', async () => {
    const page = { channel: 'landing_page', citations: [{ id: 'src_1' }], sections: [{ heading: 'Refills', body: 'Order by noon and it ships today.' }] };
    const c = byName(foldChannelChecks('landing_page', { draft: page, qualityReport: await qualityOf(page, 'landing_page'), complianceReport: null }).checks);
    expect(c.duplicates!.state).toBe('not-applicable');
    expect(c.length!.state).toBe('not-applicable');
    expect(c.brand!.state).toBe('not-applicable');
    expect(c.claims!.state).toBe('pass');
  });

  it('4. findings keep the run\'s words and items; an error fails, a warning warns; a failed brand report fails brand', async () => {
    const long = 'x'.repeat(200);
    const draft = AD({
      citations: [],
      platformSets: [{ platform: 'google', variants: [
        { headline: long, description: 'Cuts costs by 40% for every team.' },
        { headline: 'Refills in a day for you', description: 'Order by noon and it ships today for you.' },
        { headline: 'Refills in a day for you', description: 'Order by noon and it ships today for you!' },
      ] }],
    });
    const out = foldChannelChecks('ad_variants', {
      draft, qualityReport: await qualityOf(draft, 'ad_variants'),
      complianceReport: { deterministicScore: 20, hasBannedPhrase: true, passesThreshold: false, checkedAt: 'x', issues: [{ category: 'banned-phrase', severity: 'error', description: 'Uses the banned phrase "world-class".', suggestion: 'Remove it or say what is measurably better.' }] },
    });
    const c = byName(out.checks);
    expect(c.length!.state).toBe('fail');
    expect(c.length!.findings.some((f) => f.severity === 'error' && /is 200 chars \(limit \d+\)/.test(f.text))).toBe(true);
    expect(c.claims!.state).toBe('warn');
    expect(c.claims!.findings.some((f) => /carry no \[src_N\] citation/.test(f.text) && (f.items ?? []).some((i) => i.includes('40%')))).toBe(true);
    expect(c.duplicates!.state).toBe('warn');
    expect(c.duplicates!.findings[0]!.text).toMatch(/near-duplicate variant pair/);
    expect(c.brand).toMatchObject({ state: 'fail', detail: { score: 20 }, findings: [{ severity: 'error', text: 'Uses the banned phrase "world-class".', suggestion: 'Remove it or say what is measurably better.' }] });
    expect(out.passes).toBe(false);
    // With the retrieved passages kept, the claim check says what it compared against.
    const grounded = foldChannelChecks('ad_variants', { draft, qualityReport: { issues: [], claimVerdicts: [{ claim: 'a', verdict: 'supported' }, { claim: 'b', verdict: 'unsupported' }, { claim: 'c', verdict: 'uncited' }, { claim: 'd', verdict: 'supported' }] } });
    expect(byName(grounded.checks).claims!.detail).toEqual({ basis: 'sources', supported: 2, unsupported: 1, uncited: 1 });
    // No content at all is flagged apart from the five checks.
    const empty = { channel: 'ad_variants' };
    expect(foldChannelChecks('ad_variants', { draft: empty, qualityReport: await qualityOf(empty, 'ad_variants') }).contentMissing).toBe(true);
  });
});

function cookieFor(userId: string, personalTenant: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId, personalTenant, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
}
async function get(cookie: string, p: string): Promise<{ status: number; body: { checks: ChannelChecksRead } }> {
  const res = await fetch(`${BASE}${p}`, { headers: { cookie } });
  const raw = await res.text();
  let parsed: unknown;
  try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
  return { status: res.status, body: parsed as { checks: ChannelChecksRead } };
}
const checksPath = (id: string, channel: string): string => `/host/openwop-app/campaign-orchestration/campaigns/${encodeURIComponent(id)}/channels/${channel}/checks`;
async function setToggle(id: string, on: boolean): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status: on ? 'on' : 'off' }, 'test');
}
async function campaignIn(orgId: string): Promise<MarketingCampaign> {
  const brief = await createBrief(TENANT, orgId, adminUser, {
    name: `Checks ${n++}`, productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: [{ type: 'ad_variants', enabled: true, config: {} }],
  } as Parameters<typeof createBrief>[3]);
  return (await ensureDraftCampaign(TENANT, brief, adminUser)).campaign;
}
/** A run row; `tagFor` is the campaign whose tag it carries. */
async function runFor(tagFor: MarketingCampaign): Promise<string> {
  const now = new Date().toISOString();
  const run: RunRecord = {
    runId: `r-gen05-${n++}`, workflowId: 'campaign-studio.channel.ad-variants', tenantId: TENANT, status: 'running', inputs: {},
    metadata: { campaignOrchestration: stampCampaignRun(tagFor, { role: 'stage' }), actingUserId: adminUser }, configurable: {}, createdAt: now, updatedAt: now,
  };
  await insertRunWithStartContext(storage, run, { admission: { plan: 'exempt:test-fixture' } });
  return run.runId;
}
const generated = (runId: string, outputs: Record<string, unknown>, nodeId = 'campaign-studio_channel_ad-variants_abc123_generate') =>
  storage.appendEvent({ eventId: randomUUID(), runId, type: 'node.completed', nodeId, payload: { outputs }, timestamp: new Date().toISOString() });

// One server for the route cases of every describe below (closed after the file).
afterAll(async () => { if (server) await new Promise<void>((res) => server.close(() => res())); });

describe('GEN-05 — the checks route', () => {
  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    storage = app.locals.storage;
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
    for (const id of ['campaign-orchestration', 'campaign-brief']) await setToggle(id, true);
    const ws = await createWorkspace({ name: 'Checks Agency', ownerSubject: 'oidc:gen05-owner' });
    TENANT = ws.tenantId;
    const mk = async (id: string) => (await upsertFromPrincipal({ tenantId: TENANT, principalId: `oidc:gen05-${id}`, source: 'oidc' })).userId;
    const [a, b] = [await mk('a'), await mk('b')];
    adminUser = a;
    for (const u of [a, b]) await createMember({ tenantId: TENANT, orgId: TENANT, subject: u, displayName: u, roles: ['viewer'] });
    orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client A' })).orgId;
    orgB = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client B' })).orgId;
    await createMember({ tenantId: TENANT, orgId: orgA, subject: a, displayName: 'A', roles: ['viewer'] });
    await createMember({ tenantId: TENANT, orgId: orgB, subject: b, displayName: 'B', roles: ['viewer'] });
    cookieA = cookieFor(a, 'ws:home-gen05-a');
    cookieB = cookieFor(b, 'ws:home-gen05-b');
  });

  it('5. the newest recorded run and the latest draft step in it; none, not generated and skipped are said', async () => {
    const c = await campaignIn(orgA);
    expect((await get(cookieA, checksPath(c.id, 'ad_variants'))).body.checks).toEqual({ status: 'none', channel: 'ad_variants', reason: 'no-run' });
    const runId = await runFor(c);
    await recordChannelOutcome(TENANT, c.id, 'ad_variants', { runId, state: 'drafting' });
    expect((await get(cookieA, checksPath(c.id, 'ad_variants'))).body.checks).toEqual({ status: 'none', channel: 'ad_variants', reason: 'not-generated', runId });
    // Another step of the same run finishing is not the draft step.
    await generated(runId, { draft: AD() }, 'campaign-studio_channel_ad-variants_abc123_approve');
    expect((await get(cookieA, checksPath(c.id, 'ad_variants'))).body.checks.status).toBe('none');
    const first = AD({ citations: [] });
    await generated(runId, { draft: first, qualityReport: await qualityOf(first, 'ad_variants'), complianceReport: null });
    const one = (await get(cookieA, checksPath(c.id, 'ad_variants'))).body.checks;
    expect(one.status).toBe('ok');
    expect(one.status === 'ok' ? byName(one.checks).claims!.state : '').toBe('warn');
    // The step completes again in the same run (a retry): the later one is read.
    const second = AD();
    await generated(runId, { draft: second, qualityReport: await qualityOf(second, 'ad_variants'), complianceReport: null });
    const two = (await get(cookieA, checksPath(c.id, 'ad_variants'))).body.checks;
    expect(two).toMatchObject({ status: 'ok', channel: 'ad_variants', runId, passes: true });
    expect(two.status === 'ok' ? byName(two.checks).claims!.state : '').toBe('pass');
    // A newer run of the channel that skipped: the board's run is the one read.
    const skippedRun = await runFor(c);
    await generated(skippedRun, { skipped: true, reason: 'channel_disabled', channel: 'ad_variants' });
    await recordChannelOutcome(TENANT, c.id, 'ad_variants', { runId: skippedRun, state: 'drafting' });
    expect((await get(cookieA, checksPath(c.id, 'ad_variants'))).body.checks).toEqual({ status: 'none', channel: 'ad_variants', reason: 'skipped', runId: skippedRun });
  });

  it('6. refuses another client\'s reader, an unknown channel and Campaign Studio off; never reads a run that is not this campaign\'s', async () => {
    const c = await campaignIn(orgA);
    const runId = await runFor(c);
    const draft = AD();
    await generated(runId, { draft, qualityReport: await qualityOf(draft, 'ad_variants'), complianceReport: null });
    await recordChannelOutcome(TENANT, c.id, 'ad_variants', { runId, state: 'awaiting-review' });
    expect((await get(cookieA, checksPath(c.id, 'ad_variants'))).body.checks.status).toBe('ok');
    expect((await get(cookieB, checksPath(c.id, 'ad_variants'))).status).toBe(404);
    expect((await get(cookieA, checksPath(c.id, 'carrier_pigeon'))).status).toBe(400);
    await setToggle('campaign-orchestration', false);
    try { expect((await get(cookieA, checksPath(c.id, 'ad_variants'))).status).toBe(404); }
    finally { await setToggle('campaign-orchestration', true); }
    // Client B's campaign records client A's run id on itself: B must not get A's checks.
    const theirs = await campaignIn(orgB);
    await recordChannelOutcome(TENANT, theirs.id, 'ad_variants', { runId, state: 'awaiting-review' });
    expect((await get(cookieB, checksPath(theirs.id, 'ad_variants'))).body.checks).toEqual({ status: 'none', channel: 'ad_variants', reason: 'run-missing', runId });
  });
});

// Campaign Studio ADS-14 (part) — bulk-upload files, read from the same draft step.
// Red when: copy not approved is exported; another client's reader or another
// campaign's run is served; a platform set is mixed into the other platform's file;
// Google's limits are not applied or the minimum not enforced; a formula cell is not
// neutralised; anything is created other than paused; a bad URL or budget is accepted;
// an unmapped call to action is not said; the file is called verified.
describe('ADS-14 — bulk-upload files for Google Ads Editor and Meta Ads Manager', () => {
  /** A small RFC 4180 reader: quoted cells, doubled quotes, empty cells kept. */
  const CSV_ROWS = (csv: string): string[][] => csv.replace(/^\uFEFF/, '').replace(/\r\n$/, '').split('\r\n').map((line) => {
    const out: string[] = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur); return out;
  });
  const DRAFT = {
    channel: 'ad_variants',
    platformSets: [
      { platform: 'Google Search', variants: [
        { headline: 'Refills in a day', description: 'Order by noon and it ships today.', cta: 'Shop now' },
        { headline: 'Never run out', description: 'A reminder before the last one is gone.', cta: 'Learn more' },
        { headline: 'Refills in a day', description: 'Order by noon and it ships today.' },
        { headline: 'Free returns, always', description: 'Send it back for free, no questions.' },
        { headline: 'A headline far too long for a Google ad slot', description: 'Fine.' },
      ] },
      { platform: 'Meta (Facebook + Instagram)', variants: [
        { headline: 'Refills, sorted', description: '=HYPERLINK("http://x")', cta: 'Shop now' },
        { headline: 'Never out again', description: 'Line one\nline two, with "quotes".', cta: 'Grab it' },
      ] },
    ],
  };
  const upload = (id: string, platform: string, q: string) => `/host/openwop-app/campaign-orchestration/campaigns/${encodeURIComponent(id)}/ad-upload/${platform}${q}`;
  async function getFile(cookie: string, p: string): Promise<{ status: number; file?: UploadFile; reason?: string }> {
    const res = await fetch(`${BASE}${p}`, { headers: { cookie } });
    const body = (await res.json().catch(() => ({}))) as { file?: UploadFile; details?: { reason?: string } };
    return { status: res.status, ...(body.file ? { file: body.file } : {}), ...(body.details?.reason ? { reason: body.details.reason } : {}) };
  }

  it('pure: Google gets one paused responsive search ad within its limits; Meta one paused ad per variant', () => {
    const g = buildUploadFile('google', { campaignName: 'Spring, refills', draft: DRAFT, finalUrl: 'https://shop.example/refills', dailyBudget: '25.50' });
    expect([g.filename, g.rows, g.verified]).toEqual(['Spring_refills_google-ads-editor.csv', 1, false]);
    const [head, row] = CSV_ROWS(g.csv);
    const at = (col: string): string => row![head!.indexOf(col)]!;
    expect(head!.slice(0, 6)).toEqual(['Campaign', 'Campaign type', 'Campaign status', 'Campaign daily budget', 'Ad group', 'Ad type']);
    expect(head).toContain('Headline 15');
    expect(head).toContain('Description 4');
    expect([at('Campaign'), at('Campaign type'), at('Campaign status'), at('Campaign daily budget'), at('Ad type'), at('Final URL'), at('Status')])
      .toEqual(['Spring, refills', 'Search', 'Paused', '25.50', 'Responsive search ad', 'https://shop.example/refills', 'Paused']);
    // Duplicates once; the over-long headline left out and said; nothing of Meta's.
    expect([at('Headline 1'), at('Headline 2'), at('Headline 3'), at('Headline 4')]).toEqual(['Refills in a day', 'Never run out', 'Free returns, always', '']);
    expect([at('Description 1'), at('Description 2'), at('Description 3'), at('Description 4'), at('Description 5' as string)]).toEqual(['Order by noon and it ships today.', 'A reminder before the last one is gone.', 'Send it back for free, no questions.', 'Fine.', undefined]);
    expect(g.csv).not.toContain('Refills, sorted');
    expect(g.warnings).toEqual([{ code: 'too_long_left_out', detail: '1' }]);

    const m = buildUploadFile('meta', { campaignName: 'Spring', draft: DRAFT, finalUrl: 'https://shop.example/refills' });
    expect([m.filename, m.rows]).toEqual(['Spring_meta-ads-manager.csv', 2]);
    const rows = CSV_ROWS(m.csv);
    expect(rows[0]).toEqual(['Campaign Name', 'Campaign Status', 'Campaign Objective', 'Ad Set Name', 'Ad Set Daily Budget', 'Ad Name', 'Ad Status', 'Title', 'Body', 'Link', 'Call to Action']);
    expect(rows[1]).toEqual(['Spring', 'PAUSED', 'OUTCOME_TRAFFIC', 'Spring - ad set 1', '', 'Spring - ad 1', 'PAUSED', 'Refills, sorted', `'=HYPERLINK("http://x")`, 'https://shop.example/refills', 'SHOP_NOW']);
    expect(rows[2]).toEqual(['Spring', 'PAUSED', 'OUTCOME_TRAFFIC', 'Spring - ad set 1', '', 'Spring - ad 2', 'PAUSED', 'Never out again', 'Line one line two, with "quotes".', 'https://shop.example/refills', '']);
    expect(m.csv).not.toContain('Refills in a day');
    expect(m.warnings).toEqual([{ code: 'no_daily_budget' }, { code: 'cta_not_mapped', detail: 'Grab it' }, { code: 'cell_neutralised', detail: 'Body' }]);
    expect(m.csv.startsWith('\uFEFF')).toBe(true);

    // Too little copy for a responsive search ad is refused with the counts.
    const thin = { platformSets: [{ platform: 'google', variants: [{ headline: 'One', description: 'Only one.' }, { headline: 'Two', description: 'Only one.' }] }] };
    expect(() => buildUploadFile('google', { campaignName: 'x', draft: thin, finalUrl: 'https://a.example/' })).toThrow(/at least 3 headlines/);
    expect(() => buildUploadFile('meta', { campaignName: 'x', draft: thin, finalUrl: 'https://a.example/' })).toThrow(/no Meta variants/);
  });

  it('the route: approved copy only, this client only, a checked address and budget', async () => {
    const c = await campaignIn(orgA);
    const ok = `?finalUrl=${encodeURIComponent('https://shop.example/refills')}&dailyBudget=25`;
    expect((await getFile(cookieA, upload(c.id, 'google', ok))).reason).toBe('ad_copy_not_approved');
    const runId = await runFor(c);
    await generated(runId, { draft: DRAFT });
    await recordChannelOutcome(TENANT, c.id, 'ad_variants', { runId, state: 'awaiting-review' });
    expect((await getFile(cookieA, upload(c.id, 'google', ok))).reason).toBe('ad_copy_not_approved');
    await recordChannelOutcome(TENANT, c.id, 'ad_variants', { runId, state: 'approved' });
    const g = await getFile(cookieA, upload(c.id, 'google', ok));
    expect([g.status, g.file?.rows, g.file?.platform]).toEqual([200, 1, 'google']);
    expect((await getFile(cookieA, upload(c.id, 'meta', ok))).file?.rows).toBe(2);
    for (const [q, field] of [
      ['?finalUrl=http%3A%2F%2Fshop.example%2F', 400], ['', 400], [`?finalUrl=${encodeURIComponent('https://u:p@shop.example/')}`, 400],
      [`${ok.replace('25', '-5')}`, 400], [`${ok.replace('25', '2.555')}`, 400], [`${ok.replace('25', '0')}`, 400],
    ] as const) expect((await getFile(cookieA, upload(c.id, 'google', q))).status, q).toBe(field);
    expect((await getFile(cookieA, upload(c.id, 'tiktok', ok))).status).toBe(400);
    // Another client's reader; another client's campaign pointing at this run.
    expect((await getFile(cookieB, upload(c.id, 'google', ok))).status).toBe(404);
    const theirs = await campaignIn(orgB);
    await recordChannelOutcome(TENANT, theirs.id, 'ad_variants', { runId, state: 'approved' });
    expect((await getFile(cookieB, upload(theirs.id, 'google', ok))).reason).toBe('ad_copy_run-missing');
  });
});

