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
 *
 * KNO-06 (ADR 1286) — the claims check carries every factual claim with the
 * sources it cites and the sources that state it. A source is named (title,
 * reference) only when the knowledge base lets THIS viewer read the document; any
 * other, and every source for a caller with no person, is `unavailable` with its
 * number alone. Malformed recorded entries are dropped, never guessed.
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
import { recordHookVerdict } from '../src/features/campaign-brief/hookBankService.js';
import { ensureDraftCampaign, recordChannelOutcome } from '../src/features/campaign-orchestration/campaignService.js';
import { stampCampaignRun } from '../src/features/campaign-orchestration/campaignRunTag.js';
import { foldChannelChecks, sourcesForViewer, CHANNEL_CHECK_NAMES, type ChannelCheck, type ChannelChecksRead } from '../src/features/campaign-orchestration/channelChecks.js';
import { createCollection, ingestDocument } from '../src/features/kb/kbService.js';
import { buildUploadFile, MAX_ADS, type UploadFile, type UploadGroupInput } from '../src/features/campaign-orchestration/adUploadFiles.js';
import { attachCampaignAssets } from '../src/features/campaign-orchestration/campaignService.js';
import { __setVariantSetStatus, createVariantSet, parseVariantSetContent } from '../src/features/campaign-orchestration/variants/variantSetService.js';
import * as mediaStorage from '../src/features/media/mediaStorage.js';
import { createAsset } from '../src/features/media/mediaService.js';
import JSZip from 'jszip';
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

describe('KNO-06 — every claim with the passages behind it', () => {
  const evidenceRun = (sources: unknown[], extra: Record<string, unknown> = {}) => ({
    draft: AD(),
    qualityReport: { issues: [], claimVerdicts: [], claimEvidence: [
      { claim: 'Acme serves 450 warehouses [src_1].', verdict: 'supported', cited: [1], matched: [1] },
      { claim: 'Founded in 1998 [src_2].', verdict: 'miscited', cited: [2], matched: [1] },
      { claim: 'Serving 300 sites.', verdict: 'uncited', cited: [], matched: [] },
      { claim: 'bad', verdict: 'made-up', cited: [1], matched: [] },
      { claim: 'Big [src_3].', verdict: 'unsupported', cited: [3, 3, 0, 999, 'x'], matched: [] },
    ] },
    sources, ...extra,
  });

  it('folds the recorded claims with the sources they name; a malformed entry is dropped, never guessed', () => {
    const ok = (n: number, doc: string) => ({ n, collectionId: 'kc1', documentId: doc, chunkIndex: n, fingerprint: '0a1b2c3d', headingPath: ['Facts'], pageNumber: 2 });
    const claims = byName(foldChannelChecks('ad_variants', evidenceRun([ok(1, 'd1'), { ...ok(2, 'd2'), fingerprint: 'not-hex' }, ok(9, 'd9')])).checks).claims!;
    expect(claims.evidence).toEqual([
      { claim: 'Acme serves 450 warehouses [src_1].', verdict: 'supported', cited: [1], matched: [1] },
      { claim: 'Founded in 1998 [src_2].', verdict: 'miscited', cited: [2], matched: [1] },
      { claim: 'Serving 300 sites.', verdict: 'uncited', cited: [], matched: [] },
      { claim: 'Big [src_3].', verdict: 'unsupported', cited: [3], matched: [] },
    ]);
    // Only the sources a claim names; one the run did not record properly is a number alone.
    expect(claims.sources).toEqual([ok(1, 'd1'), { n: 2, unavailable: true }, { n: 3, unavailable: true }]);
    // A run that recorded no evidence adds nothing: no empty list that reads as "checked".
    expect(byName(foldChannelChecks('ad_variants', { draft: AD(), qualityReport: { issues: [] } }).checks).claims).not.toHaveProperty('evidence');
  });

  it("the route names a source only when the viewer may read it; a caller with no person sees none", async () => {
    const col = await createCollection(TENANT, orgA, adminUser, { name: `Facts ${n++}` });
    const doc = await ingestDocument(TENANT, orgA, adminUser, col.collectionId, { title: 'Company facts', text: 'Founded in 1998, Acme serves 450 warehouses.' });
    const theirs = await createCollection(TENANT, orgB, adminUser, { name: `Theirs ${n++}` });
    const hidden = await ingestDocument(TENANT, orgB, adminUser, theirs.collectionId, { title: 'Client B secrets', text: 'Founded in 1998.' });
    const c = await campaignIn(orgA);
    const runId = await runFor(c);
    await generated(runId, evidenceRun([
      { n: 1, collectionId: col.collectionId, documentId: doc.documentId, chunkIndex: 0, fingerprint: '0a1b2c3d' },
      // A reference to another client's document (a run is never trusted to name only its own).
      { n: 2, collectionId: theirs.collectionId, documentId: hidden.documentId, chunkIndex: 0, fingerprint: '0a1b2c3d' },
      { n: 3, collectionId: col.collectionId, documentId: 'deleted-doc', chunkIndex: 0, fingerprint: '0a1b2c3d' },
    ]));
    await recordChannelOutcome(TENANT, c.id, 'ad_variants', { runId, state: 'awaiting-review' });
    const read = (await get(cookieA, checksPath(c.id, 'ad_variants'))).body.checks;
    expect(read.status).toBe('ok');
    const claims = read.status === 'ok' ? byName(read.checks).claims! : null;
    expect(claims!.sources).toEqual([
      { n: 1, collectionId: col.collectionId, documentId: doc.documentId, chunkIndex: 0, fingerprint: '0a1b2c3d', title: 'Company facts' },
      { n: 2, unavailable: true },
      { n: 3, unavailable: true },
    ]);
    expect(JSON.stringify(read)).not.toContain('Client B secrets');
    expect(JSON.stringify(read)).not.toContain(hidden.documentId);
    // No person, no names: the seam is not even asked.
    const named = claims!.sources!.filter((s) => !('unavailable' in s));
    expect(await sourcesForViewer(TENANT, orgA, {}, named)).toEqual([{ n: 1, unavailable: true }]);
    expect(await sourcesForViewer(TENANT, orgA, { preAuthorized: true }, named)).toEqual([{ n: 1, unavailable: true }]);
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
    expect((await getFile(cookieA, upload(c.id, 'snapchat', ok))).status).toBe(400);
    // TikTok is a platform now (ADR 1310 D8); this copy has no TikTok variants.
    expect((await getFile(cookieA, upload(c.id, 'tiktok', ok))).reason).toBe('no_variants_for_platform');
    // Another client's reader; another client's campaign pointing at this run.
    expect((await getFile(cookieB, upload(c.id, 'google', ok))).status).toBe(404);
    const theirs = await campaignIn(orgB);
    await recordChannelOutcome(TENANT, theirs.id, 'ad_variants', { runId, state: 'approved' });
    expect((await getFile(cookieB, upload(theirs.id, 'google', ok))).reason).toBe('ad_copy_run-missing');
  });
  const img = (assetId: string, contentType = 'image/png', sizeBytes = 10) => ({ assetId, contentType, sizeBytes });
  const DRAFT4 = { platformSets: [...DRAFT.platformSets,
    { platform: 'TikTok', variants: [{ headline: 'Refills fast', description: 'Ships today.', cta: 'Shop now' }, { headline: 'Never out', description: '', cta: 'Buy it' }] },
    { platform: 'LinkedIn', variants: [{ headline: 'H'.repeat(201), description: 'For teams that refill.', cta: 'request demo' }] },
  ] };

  it('ADR 1310 D8 pure: TikTok and LinkedIn are sheets to paste; each image gets an ad and one name; groups stay distinct', () => {
    const groups: UploadGroupInput[] = [
      { label: 'Saves an hour', images: [img('a1'), img('a2'), img('a3', 'image/jpeg'), img('svg', 'image/svg+xml')] },
      { label: 'Saves an hour', images: [img('a1')] },
    ];
    const t = buildUploadFile('tiktok', { campaignName: 'Spring', draft: DRAFT4, finalUrl: 'https://shop.example/', groups });
    expect([t.kind, t.filename, t.groups, t.rows, t.verified]).toEqual(['copy-sheet', 'Spring_tiktok-paste-sheet.csv', 2, 5, false]);
    const rows = CSV_ROWS(t.csv);
    expect(rows[0]).toEqual(['Campaign Name', 'Ad group Name', 'Ad group Budget', 'Ad Name', 'Ad text', 'Call to action', 'Landing page URL', 'Image file name', 'Status']);
    // Three images and two variants: three ads, the copy rotating; an SVG is not named.
    // The same image in two groups keeps one name; a second group of the same label gets its own name.
    expect(rows.slice(1).map((r) => [r[1], r[4], r[5], r[7]])).toEqual([
      ['Spring - Saves an hour', 'Ships today.', 'Shop Now', 'Saves_an_hour_1.png'],
      ['Spring - Saves an hour', 'Never out', '', 'Saves_an_hour_2.png'],
      ['Spring - Saves an hour', 'Ships today.', 'Shop Now', 'Saves_an_hour_3.jpg'],
      ['Spring - Saves an hour (2)', 'Ships today.', 'Shop Now', 'Saves_an_hour_1.png'],
      ['Spring - Saves an hour (2)', 'Never out', '', 'Saves_an_hour_1.png'],
    ]);
    expect(rows.slice(1).every((r) => r[8] === 'Paused')).toBe(true);
    expect(t.images.map((i) => [i.assetId, i.filename])).toEqual([['a1', 'Saves_an_hour_1.png'], ['a2', 'Saves_an_hour_2.png'], ['a3', 'Saves_an_hour_3.jpg']]);
    expect(t.warnings).toEqual([{ code: 'no_daily_budget' }, { code: 'cta_not_mapped', detail: 'Buy it' }]);

    // LinkedIn: one ad set; an over-long headline is left out and said; its CTA label matched.
    const l = buildUploadFile('linkedin', { campaignName: 'Spring', draft: DRAFT4, finalUrl: 'https://shop.example/' });
    expect([l.kind, l.filename, l.groups, l.rows, l.images]).toEqual(['copy-sheet', 'Spring_linkedin-paste-sheet.csv', 1, 1, []]);
    expect(CSV_ROWS(l.csv)[1]).toEqual(['Spring', 'Spring - ad set 1', '', 'Spring - ad 1', '', 'For teams that refill.', 'https://shop.example/', 'Request Demo', '', 'Paused']);
    expect(l.warnings).toEqual([{ code: 'no_daily_budget' }, { code: 'too_long_left_out', detail: '1' }]);

    // Meta names its images in its own column; Google takes none and gets one ad per group.
    const m = buildUploadFile('meta', { campaignName: 'Spring', draft: DRAFT, finalUrl: 'https://shop.example/', groups: [{ label: 'One', images: [img('a1')] }, { label: 'Two', images: [] }] });
    const mr = CSV_ROWS(m.csv);
    expect(mr[0]!.at(-1)).toBe('Image File Name');
    expect(mr.slice(1).map((r) => [r[3], r.at(-1)])).toEqual([['Spring - One', 'One_1.png'], ['Spring - One', 'One_1.png'], ['Spring - Two', ''], ['Spring - Two', '']]);
    const g = buildUploadFile('google', { campaignName: 'Spring', draft: DRAFT, finalUrl: 'https://shop.example/', groups: [{ label: 'One', images: [img('a1')] }, { label: 'Two', images: [] }] });
    expect([g.rows, g.groups, g.images]).toEqual([2, 2, []]);
    expect(CSV_ROWS(g.csv).slice(1).map((r) => r[4])).toEqual(['Spring - One', 'Spring - Two']);

    // Caps: at most 20 ads and 5 groups, each said.
    const many = buildUploadFile('meta', { campaignName: 'S', draft: DRAFT, finalUrl: 'https://a.example/', groups: Array.from({ length: 7 }, (_, gi) => ({ label: `g${gi}`, images: Array.from({ length: 6 }, (_, ii) => img(`x${gi}-${ii}`)) })) });
    expect([many.rows, many.groups]).toEqual([MAX_ADS, 4]);
    expect(many.warnings).toEqual([{ code: 'no_daily_budget' }, { code: 'groups_left_out', detail: '2' }, { code: 'ads_left_out', detail: '10' }, { code: 'cta_not_mapped', detail: 'Grab it' }, { code: 'cell_neutralised', detail: 'Body' }]);
  });

  it('ADR 1310 D8 route: picked images, a zip of exactly the named images, an approved set decides, a report verifies the import file', async () => {
    const c = await campaignIn(orgA);
    const runId = await runFor(c);
    await generated(runId, { draft: DRAFT });
    await recordChannelOutcome(TENANT, c.id, 'ad_variants', { runId, state: 'approved' });
    const media = async (name: string, text: string, contentType = 'image/png'): Promise<string> => {
      const stored = await mediaStorage.put(TENANT, { owner: { orgId: orgA }, contentBase64: Buffer.from(text).toString('base64'), contentType });
      return (await createAsset({ tenantId: TENANT, orgId: orgA, name, contentType, ...stored, uploadedBy: adminUser })).assetId;
    };
    const [i1, i2, pdf, loose] = [await media('one.png', 'first image'), await media('two.png', 'second image'), await media('brief.pdf', 'a pdf', 'application/pdf'), await media('loose.png', 'not attached')];
    await attachCampaignAssets(TENANT, c.id, [i1, i2, pdf]);
    const imagesPath = `/host/openwop-app/campaign-orchestration/campaigns/${encodeURIComponent(c.id)}/ad-upload-images`;
    const list = async (cookie: string) => { const r = await fetch(`${BASE}${imagesPath}`, { headers: { cookie } }); return { status: r.status, body: (await r.json()) as unknown }; };
    // Attached images only; never a serve token; another client's reader is refused.
    expect(await list(cookieA)).toEqual({ status: 200, body: { source: 'campaign', images: [
      { assetId: i1, name: 'one.png', contentType: 'image/png', sizeBytes: 11 }, { assetId: i2, name: 'two.png', contentType: 'image/png', sizeBytes: 12 },
    ] } });
    expect((await list(cookieB)).status).toBe(404);

    const url = `?finalUrl=${encodeURIComponent('https://shop.example/refills')}`;
    const m = await getFile(cookieA, upload(c.id, 'meta', `${url}&images=${i2},${i1}`));
    expect(m.file!.images.map((i) => [i.assetId, i.filename])).toEqual([[i2, 'ad_set_1_1.png'], [i1, 'ad_set_1_2.png']]);
    expect(JSON.stringify(m.file)).not.toMatch(/serveToken|\/media\//);
    expect((await getFile(cookieA, upload(c.id, 'meta', `${url}&images=${loose}`))).reason).toBe('image_not_in_campaign');
    // An attached file that is not an image is not named, and said.
    const withPdf = (await getFile(cookieA, upload(c.id, 'meta', `${url}&images=${pdf},${i1}`))).file!;
    expect([withPdf.images.map((i) => i.assetId), withPdf.warnings]).toEqual([[i1], [{ code: 'no_daily_budget' }, { code: 'cta_not_mapped', detail: 'Grab it' }, { code: 'cell_neutralised', detail: 'Body' }, { code: 'image_unavailable', detail: '1' }]]);
    expect((await getFile(cookieA, upload(c.id, 'meta', `${url}&images=${i1},${i1}`))).status).toBe(400);

    // The zip: the sheet and exactly the images it names, with their bytes.
    const z = await fetch(`${BASE}${upload(c.id, 'meta/zip', `${url}&images=${i2},${i1}`)}`, { headers: { cookie: cookieA } });
    expect([z.status, z.headers.get('content-type')]).toEqual([200, 'application/zip']);
    const zip = await JSZip.loadAsync(Buffer.from(await z.arrayBuffer()));
    const entries = Object.keys(zip.files).filter((n) => !zip.files[n]!.dir).sort();
    expect(entries).toEqual([m.file!.filename, 'images/ad_set_1_1.png', 'images/ad_set_1_2.png'].sort());
    expect(await zip.file('images/ad_set_1_1.png')!.async('string')).toBe('second image');
    const sheet = CSV_ROWS(await zip.file(m.file!.filename)!.async('string'));
    const named = new Set(sheet.slice(1).map((r) => r[sheet[0]!.indexOf('Image File Name')]!));
    expect([...named].sort()).toEqual(['ad_set_1_1.png', 'ad_set_1_2.png']);
    // No images named: no zip.
    const none = await fetch(`${BASE}${upload(c.id, 'meta/zip', url)}`, { headers: { cookie: cookieA } });
    expect([none.status, ((await none.json()) as { details?: { reason?: string } }).details?.reason]).toEqual([409, 'no_images']);
    expect((await fetch(`${BASE}${upload(c.id, 'meta/zip', `${url}&images=${i1}`)}`, { headers: { cookie: cookieB } })).status).toBe(404);

    // The report: a reader cannot make one; an editor can; it covers import files only.
    const editor = (await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:gen05-ed', source: 'oidc' })).userId;
    for (const o of [TENANT, orgA]) await createMember({ tenantId: TENANT, orgId: o, subject: editor, displayName: 'Ed', roles: o === TENANT ? ['viewer'] : ['editor'] });
    const cookieEd = cookieFor(editor, 'ws:home-gen05-ed');
    const report = (cookie: string, platform: string) => fetch(`${BASE}${upload(c.id, `${platform}/import-report`, '')}`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    expect(m.file!.verified).toBe(false);
    expect((await report(cookieA, 'meta')).status).toBe(403);
    const ok = await report(cookieEd, 'meta');
    const okBody = (await ok.json()) as { verified: boolean; verifiedAt: string };
    expect([ok.status, okBody.verified, okBody.verifiedAt]).toEqual([201, true, expect.stringMatching(/^\d{4}-\d\d-\d\dT/)]);
    const after = await getFile(cookieA, upload(c.id, 'meta', url));
    expect([after.file!.verified, after.file!.verifiedAt]).toEqual([true, okBody.verifiedAt]);
    expect((await getFile(cookieA, upload(c.id, 'google', url))).file!.verified).toBe(false);
    const sheetReport = await report(cookieEd, 'tiktok');
    expect([sheetReport.status, ((await sheetReport.json()) as { details?: { reason?: string } }).details?.reason]).toEqual([409, 'not_an_import_file']);

    // An approved variant set decides: its concepts are the groups, its images per platform; a pick is refused.
    const content = await parseVariantSetContent(TENANT, orgA, {
      concepts: [
        { conceptId: 'c1', axes: { angle: 'Saves an hour', hook: 'benefit', visual: 'product_hero', format: 'static' }, rationale: 'r' },
        { conceptId: 'c2', axes: { angle: 'Teams switched', hook: 'social_proof', visual: 'ugc', format: 'static' }, rationale: 'r' },
      ],
      members: [
        { conceptId: 'c1', channel: 'meta.feed', kind: 'image', ref: { mediaAssetId: i1 } },
        { conceptId: 'c2', channel: 'meta.feed', kind: 'image', ref: { mediaAssetId: i2 } },
        { conceptId: 'c1', channel: 'tiktok.feed', kind: 'image', ref: { mediaAssetId: i2 } },
      ],
    }, { subject: adminUser });
    const set = await createVariantSet(c, content, adminUser);
    // A draft set decides nothing.
    expect((await getFile(cookieA, upload(c.id, 'meta', url))).file!.groups).toBe(1);
    await __setVariantSetStatus(TENANT, c.id, set.setId, set.version, 'approved');
    expect((await list(cookieA)).body).toEqual({ source: 'variant-set', images: [] });
    const fromSet = (await getFile(cookieA, upload(c.id, 'meta', url))).file!;
    expect([fromSet.groups, fromSet.images.map((i) => [i.assetId, i.filename])]).toEqual([2, [[i1, 'Saves_an_hour_1.png'], [i2, 'Teams_switched_1.png']]]);
    expect(CSV_ROWS(fromSet.csv).slice(1).map((r) => r[3])).toEqual(['Name - Saves an hour', 'Name - Saves an hour', 'Name - Teams switched', 'Name - Teams switched'].map((x) => x.replace('Name', c.name)));
    expect((await getFile(cookieA, upload(c.id, 'tiktok', url))).reason).toBe('no_variants_for_platform');
    expect((await getFile(cookieA, upload(c.id, 'meta', `${url}&images=${i1}`))).reason).toBe('variant_set_decides_images');
  });

  // ADR-1347 D2. A rejection holds for the whole client, so this case has copy of its own.
  it('a rejected ad is marked in the checks and is in neither the sheet nor the zip; all rejected, neither is made', async () => {
    const c = await campaignIn(orgA);
    const runId = await runFor(c);
    await generated(runId, { draft: { channel: 'ad_variants', platformSets: [{ platform: 'Meta', variants: [
      { headline: 'Keep this pear ad', description: 'Pears in a box.', cta: 'Shop now' },
      { headline: 'Drop this plum ad', description: 'Plums in a bag.', cta: 'Shop now' },
    ] }] } });
    await recordChannelOutcome(TENANT, c.id, 'ad_variants', { runId, state: 'approved' });
    const stored = await mediaStorage.put(TENANT, { owner: { orgId: orgA }, contentBase64: Buffer.from('fruit').toString('base64'), contentType: 'image/png' });
    const { assetId } = await createAsset({ tenantId: TENANT, orgId: orgA, name: 'fruit.png', contentType: 'image/png', ...stored, uploadedBy: adminUser });
    await attachCampaignAssets(TENANT, c.id, [assetId]);
    const query = `?finalUrl=${encodeURIComponent('https://shop.example/fruit')}`;
    const getZip = () => fetch(`${BASE}${upload(c.id, 'meta/zip', `${query}&images=${assetId}`)}`, { headers: { cookie: cookieA } });
    const zipSheet = async (): Promise<string> => {
      const res = await getZip();
      expect(res.status).toBe(200);
      const zip = await JSZip.loadAsync(Buffer.from(await res.arrayBuffer()));
      const name = Object.keys(zip.files).find((n) => n.endsWith('.csv'))!;
      return zip.file(name)!.async('string');
    };
    const items = async () => { const r = (await get(cookieA, checksPath(c.id, 'ad_variants'))).body.checks; return r?.status === 'ok' ? r.items : []; };
    const reject = async (text: string): Promise<void> => {
      expect(await recordHookVerdict(TENANT, orgA, { text, verdict: 'reject', reasonCode: 'off_brand', note: 'No' }, adminUser)).toMatchObject({ ok: true });
    };

    const [keep, drop] = await items();
    expect(await items()).toHaveLength(2);
    expect(drop!.text).toContain('Drop this plum ad');
    expect(drop!.leftOut).toBeUndefined();
    // One picked image rotates the copy, so both ads are in the sheet before the rejection.
    const before = await zipSheet();
    expect([before.includes('Keep this pear ad'), before.includes('Drop this plum ad')]).toEqual([true, true]);

    await reject(drop!.text);
    expect((await items()).filter((i) => i.leftOut)).toEqual([{ ...drop, leftOut: { reasonCode: 'off_brand', note: 'No' } }]);
    const sheet = (await getFile(cookieA, upload(c.id, 'meta', query))).file!;
    expect([sheet.rows, sheet.csv.includes('Drop this plum ad')]).toEqual([1, false]);
    const after = await zipSheet();
    expect([after.includes('Keep this pear ad'), after.includes('Drop this plum ad')]).toEqual([true, false]);

    await reject(keep!.text);
    expect((await getFile(cookieA, upload(c.id, 'meta', query))).reason).toBe('all_items_rejected');
    const none = await getZip();
    expect([none.status, ((await none.json()) as { details?: { reason?: string } }).details?.reason]).toEqual([409, 'all_items_rejected']);
  });
});

