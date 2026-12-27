/**
 * unique-kill: backend/typescript/src/features/campaign-orchestration/channelRetry.ts — Generate (startChannel) allowed without runs:create, for a channel that already started, without the campaign tag, or leaving a claim behind when the run did not start
 *
 * ADR 1246 P5 (D3, D8) — Generate starts a channel that has not started, on
 * its existing chain; `startChannel` and `scheduleLaunch` join the workflow
 * surfaces with nodes.
 *
 * Real app (memory storage, cookie sessions), the real route, the real run
 * starter and the real channel chain. Proves:
 *   1. the route refuses, and changes nothing, when: Campaign Studio is off; the
 *      caller only reads; the caller can edit but not start runs; the channel is
 *      unknown or not in the campaign; the body has fields; the campaign is closed
 *      or another client's the caller cannot see;
 *   2. a channel with no entry gets a run of its own chain from the brief, tagged
 *      with the campaign and under its review policy; its entry is `drafting`;
 *   3. a second Generate is `already_started`, and two at once start one run;
 *   4. a campaign whose channel runs cannot be seen (finalized before outcomes
 *      were recorded) is refused: its channel may have run already;
 *   5. with Campaign Channels off it is refused before the claim;
 *   6. a run that does not start gives the claim back (and a refusal of the run
 *      starter keeps its own code); a release ignores another claim's entry;
 *   7. the surface's startChannel takes the campaign only from the run's tag,
 *      needs an acting person with write and runs:create, and a re-entered call
 *      resolves the same run; 7b. a re-entered call whose first start has not
 *      produced its run yet is `start_in_progress`, never `resumed`;
 *   8. the surface's scheduleLaunch: tag-bound, acting person with write only
 *      (a reader is refused for want of workspace:write);
 *   9. the nodes hand the surfaces the keys they read.
 *
 * ADR 1246 D8 / P7 — the follow-up campaign (`followUp.ts`), same route and
 * surface fixtures (cases P7-1..5): refused, and nothing made, for a reader,
 * another client, Campaign Studio or Campaign Brief off, unknown body fields;
 * a DRAFT brief carrying audience, messaging and the approved message with its
 * campaign linked under the parent and no run started; brief_missing; the
 * surface's tag-only parent, acting person with write, and `resumed` only for a
 * follow-up that exists; the node's keys. Sabotages: the write check dropped;
 * setCampaignParent skipped; the kernel dropped; the derived brief id dropped;
 * `resumed` answered without the brief.
 *
 * Sabotages, each meant to red: runs:create not required (1, 7); read access
 * enough (1, 7); an existing entry overwritten (3); the outcomes-unknown check
 * dropped (4); the channel feature check skipped (5); the claim not released (6);
 * a release ignoring whose claim it is (6); the tag left off the run (2); the
 * deterministic surface run id dropped (7, a second run starts); `resumed`
 * answered from the claim without the run (7b); a causing member allowed to
 * schedule (8).
 *
 * ADR 1347 D9 (GEN-02, search half) — "Write a search article" (`searchArticle.ts`,
 * cases S1..S4): refused, and nothing started, for a reader, a writer without
 * runs:create, another client, unknown or ill-typed body fields and a closed
 * campaign; the research brief runs `seo.keyword-brief` as the campaign's run with
 * the brief's topic (or the person's); the draft runs `seo.draft-for-review` from a
 * FINISHED brief's text, once, under an id derived from the brief run, whether the
 * run-end hook or a person starts it; a fork, another campaign's brief and an empty
 * brief start nothing. Sabotages, each red: runs:create not required (S1); the tag
 * left off (S2); the derived draft id replaced by a random one (S3, a second draft);
 * the finished check dropped (S3); the hook following a fork (S4); the campaign
 * check on the brief run dropped (S3, another campaign's brief drafts).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const failStart = vi.hoisted(() => ({ mode: 'off' as 'off' | 'throw' | 'refuse' }));
vi.mock('../src/host/runStarter.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/host/runStarter.js')>();
  const { OpenwopError } = await import('../src/types.js');
  return {
    ...real,
    startWorkflowRun: (async (...a: Parameters<typeof real.startWorkflowRun>) => {
      if (failStart.mode === 'throw') throw new Error('boom');
      if (failStart.mode === 'refuse') throw new OpenwopError('conflict', 'The run limit refused it.', 409, { reason: 'run_limit_probe' });
      return real.startWorkflowRun(...a);
    }) as typeof real.startWorkflowRun,
  };
});

import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createCustomRole, createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createBrief, deleteBrief, getBrief, listBriefs, setKernel, updateBrief } from '../src/features/campaign-brief/briefService.js';
import { claimChannelStart, ensureDraftCampaign, finalizeFromBrief, getCampaign, listCampaigns, mutateCampaign, recordChannelOutcome, releaseChannelStart, updateCampaignStatus } from '../src/features/campaign-orchestration/campaignService.js';
import { readCampaignRunTag, stampCampaignRun } from '../src/features/campaign-orchestration/campaignRunTag.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { AUTONOMY_STAMP_KEY } from '../src/host/autonomyPolicy/index.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import type { RunRecord } from '../src/types.js';
import { buildCampaignStudioSurface } from '../src/features/campaign-orchestration/surface.js';
import { onSearchBriefTerminal, searchDraftRunId, SEARCH_BRIEF_WORKFLOW_ID, SEARCH_DRAFT_WORKFLOW_ID } from '../src/features/campaign-orchestration/searchArticle.js';
import { buildCampaignAutopilotSurface } from '../src/features/campaign-autopilot/surface.js';
import { readScheduledLaunch } from '../src/features/campaign-autopilot/scheduledLaunch.js';
import { nodes as orchestrationNodes } from '../../../packs/feature.campaign-orchestration.nodes/index.mjs';
import { nodes as autopilotNodes } from '../../../packs/feature.campaign-autopilot.nodes/index.mjs';

let BASE: string;
let server: http.Server;
let storage: Storage;
let TENANT: string;
let editor: string;
let viewer: string;
let noRuns: string;
let editorCookie: string;
let viewerCookie: string;
let noRunsCookie: string;
let orgA: string;
let orgB: string;
let n = 0;

function cookieFor(userId: string, personalTenant: string): string {
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId, personalTenant, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
}
interface Res<T> { status: number; body: T }
async function call<T = Record<string, unknown>>(cookie: string, method: string, p: string, body?: unknown): Promise<Res<T>> {
  const res = await fetch(`${BASE}${p}`, { method, headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const raw = await res.text();
  let parsed: unknown;
  try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = undefined; }
  return { status: res.status, body: parsed as T };
}
const ORCH = '/host/openwop-app/campaign-orchestration';
const startPath = (id: string, channel: string): string => `${ORCH}/campaigns/${encodeURIComponent(id)}/channels/${channel}/start`;
type Refusal = { error: string; details?: { reason?: string; state?: string; requiredScope?: string } };
type Started = { runId: string; campaignId: string; channel: string; resumed?: boolean };

async function setToggle(id: string, on: boolean): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status: on ? 'on' : 'off' }, 'test');
}
async function campaignIn(orgId: string, types: string[] = ['email_sequence']): Promise<MarketingCampaign> {
  const brief = await createBrief(TENANT, orgId, editor, {
    name: `Generate ${n++}`, productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: types.map((type) => ({ type, enabled: true, config: {} })),
  } as Parameters<typeof createBrief>[3]);
  return (await ensureDraftCampaign(TENANT, brief, editor)).campaign;
}
const entryOf = async (c: MarketingCampaign) => (await getCampaign(TENANT, c.id))?.channelState?.email_sequence;
const runCount = async (): Promise<number> => (await storage.listRuns({ tenantId: TENANT })).length;

// ADR 1246 P7 — follow-up fixtures.
const KERNEL = {
  headline: 'Fresher coffee', supportingStatement: 'Roasted weekly', proofPoints: ['Ships in a day'], primaryCta: 'Order', secondaryCta: 'See how',
  tone: 'warm', channelTones: {}, sourceDocIds: [], generatedAt: '2026-12-01T00:00:00Z',
};
const followPath = (id: string): string => `${ORCH}/campaigns/${encodeURIComponent(id)}/follow-up`;
type FollowUp = { campaignId: string; briefId: string; parentCampaignId: string; resumed?: boolean };
async function parentIn(orgId: string): Promise<MarketingCampaign> {
  const brief = await createBrief(TENANT, orgId, editor, {
    name: `Spring ${n++}`, productName: 'Widget', objective: 'Grow subs', personaIds: ['p-1', 'p-2'],
    messaging: { primaryValueProp: 'Fresher coffee', proofPoints: ['Roasted weekly'] },
    channels: [{ type: 'email_sequence', enabled: true, config: {} }],
  } as Parameters<typeof createBrief>[3]);
  await setKernel(TENANT, brief.id, KERNEL);
  return (await ensureDraftCampaign(TENANT, (await getBrief(TENANT, brief.id))!, editor)).campaign;
}
const counts = async (): Promise<{ briefs: number; campaigns: number; runs: number }> => ({
  briefs: (await listBriefs(TENANT)).length,
  campaigns: (await listCampaigns(TENANT)).length,
  runs: await runCount(),
});

/** A stored run of the campaign (tagged), as the surface's caller. */
async function taggedRun(c: MarketingCampaign | null, actingUserId?: string): Promise<string> {
  const now = new Date().toISOString();
  const run: RunRecord = {
    runId: `r-p5-${n++}`, workflowId: 'campaign-studio.campaign-orchestration', tenantId: TENANT, status: 'running', inputs: {},
    metadata: { ...(c ? { campaignOrchestration: stampCampaignRun(c, { role: 'stage' }) } : {}), ...(actingUserId ? { actingUserId } : {}) },
    configurable: {}, createdAt: now, updatedAt: now,
  };
  await insertRunWithStartContext(storage, run, { admission: { plan: 'exempt:test-fixture' } });
  return run.runId;
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['campaign-orchestration', 'campaign-orchestration.autonomy', 'campaign-brief', 'campaign-channels', 'campaign-autopilot']) await setToggle(id, true);
  const ws = await createWorkspace({ name: 'Generate Agency', ownerSubject: 'oidc:p5-owner' });
  TENANT = ws.tenantId;
  const mk = async (id: string) => (await upsertFromPrincipal({ tenantId: TENANT, principalId: `oidc:p5-${id}`, source: 'oidc' })).userId;
  [editor, viewer, noRuns] = [await mk('editor'), await mk('viewer'), await mk('noruns')];
  for (const u of [editor, viewer, noRuns]) await createMember({ tenantId: TENANT, orgId: TENANT, subject: u, displayName: u, roles: ['viewer'] });
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client A' })).orgId;
  orgB = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client B' })).orgId;
  await createMember({ tenantId: TENANT, orgId: orgA, subject: editor, displayName: 'Editor', roles: ['editor'] });
  await createMember({ tenantId: TENANT, orgId: orgA, subject: viewer, displayName: 'Viewer', roles: ['viewer'] });
  const writer = await createCustomRole({ tenantId: TENANT, orgId: orgA, name: 'Writer', scopes: ['workspace:read', 'workspace:write'] });
  await createMember({ tenantId: TENANT, orgId: orgA, subject: noRuns, displayName: 'Writer', roles: [writer.roleId] });
  editorCookie = cookieFor(editor, 'ws:home-p5-editor');
  viewerCookie = cookieFor(viewer, 'ws:home-p5-viewer');
  noRunsCookie = cookieFor(noRuns, 'ws:home-p5-noruns');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ADR 1246 D3 — Generate a channel that has not started', () => {
  it('1. refuses, and changes nothing, for every caller and request that must not start it', async () => {
    const c = await campaignIn(orgA);
    const before = await getCampaign(TENANT, c.id);
    const runsBefore = await runCount();

    await setToggle('campaign-orchestration', false);
    try { expect((await call(editorCookie, 'POST', startPath(c.id, 'email_sequence'))).status).toBe(404); }
    finally { await setToggle('campaign-orchestration', true); }
    expect((await call(viewerCookie, 'POST', startPath(c.id, 'email_sequence'))).status).toBe(403);
    const nr = await call<Refusal>(noRunsCookie, 'POST', startPath(c.id, 'email_sequence'));
    expect([nr.status, nr.body.details?.requiredScope]).toEqual([403, 'runs:create']);
    expect((await call(editorCookie, 'POST', startPath(c.id, 'carrier_pigeon'))).status).toBe(400);
    expect((await call(editorCookie, 'POST', startPath(c.id, 'email_sequence'), { refineOp: 'simplify' })).status).toBe(400);
    const notIn = await call<Refusal>(editorCookie, 'POST', startPath(c.id, 'social_posts'));
    expect([notIn.status, notIn.body.details?.reason]).toEqual([422, 'channel_not_in_campaign']);
    const other = await campaignIn(orgB);
    expect((await call(editorCookie, 'POST', startPath(other.id, 'email_sequence'))).status).toBe(404);

    expect(await getCampaign(TENANT, c.id)).toEqual(before);
    expect(await runCount()).toBe(runsBefore);

    const closed = await campaignIn(orgA);
    await updateCampaignStatus(TENANT, closed.id, 'archived');
    const r = await call<Refusal>(editorCookie, 'POST', startPath(closed.id, 'email_sequence'));
    expect([r.status, r.body.details?.reason]).toEqual([422, 'campaign_closed']);
    expect(await entryOf(closed)).toBeUndefined();
  });

  it('2. starts the channel\'s own chain from the brief, tagged and under the campaign\'s policy; the entry is drafting', async () => {
    const c = await campaignIn(orgA);
    const r = await call<Started>(editorCookie, 'POST', startPath(c.id, 'email_sequence'));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toEqual({ runId: r.body.runId, campaignId: c.id, channel: 'email_sequence' });
    const run = await storage.getRun(r.body.runId);
    expect(run?.workflowId).toBe('campaign-studio.channel.email-sequence');
    expect(run?.inputs).toEqual({ briefId: c.briefId });
    expect(run?.metadata?.actingUserId).toBe(editor);
    expect(run?.metadata?.channelStart).toBe(true);
    expect(readCampaignRunTag(run?.metadata)).toMatchObject({ campaignId: c.id, orgId: orgA, role: 'stage' });
    expect(run?.metadata?.[AUTONOMY_STAMP_KEY]).toMatchObject({ orgId: orgA });
    expect(await entryOf(c)).toMatchObject({ runId: r.body.runId, state: 'drafting' });
  });

  it('3. a channel already started is refused with its state; two at once start one run', async () => {
    const c = await campaignIn(orgA);
    await recordChannelOutcome(TENANT, c.id, 'email_sequence', { runId: 'r-existing', state: 'awaiting-review' });
    const r = await call<Refusal>(editorCookie, 'POST', startPath(c.id, 'email_sequence'));
    expect([r.status, r.body.details?.reason, r.body.details?.state]).toEqual([409, 'already_started', 'awaiting-review']);
    expect((await entryOf(c))?.runId).toBe('r-existing');

    const fresh = await campaignIn(orgA);
    const runsBefore = await runCount();
    const out = await Promise.all([1, 2].map(() => call<Started & Refusal>(editorCookie, 'POST', startPath(fresh.id, 'email_sequence'))));
    expect(out.map((o) => o.status).sort()).toEqual([201, 409]);
    expect(out.find((o) => o.status === 409)?.body.details?.reason).toBe('already_started');
    expect(await runCount()).toBe(runsBefore + 1);
  });

  it('4. a campaign finalized before channel outcomes were recorded is refused: its channel may have run', async () => {
    const c = await campaignIn(orgA);
    await mutateCampaign(TENANT, c.id, (row) => { const next = { ...row, finalizedAt: '2026-11-01T00:00:00.000Z' }; delete next.ignitedAt; return next; });
    const r = await call<Refusal>(editorCookie, 'POST', startPath(c.id, 'email_sequence'));
    expect([r.status, r.body.details?.reason]).toEqual([409, 'outcomes_unknown']);
    expect(await entryOf(c)).toBeUndefined();
  });

  it('5. with Campaign Channels off it is refused before the claim', async () => {
    const c = await campaignIn(orgA);
    const before = await getCampaign(TENANT, c.id);
    await setToggle('campaign-channels', false);
    try {
      expect((await call(editorCookie, 'POST', startPath(c.id, 'email_sequence'))).status).toBe(403);
      expect(await getCampaign(TENANT, c.id)).toEqual(before);
    } finally { await setToggle('campaign-channels', true); }
  });

  it('6. a run that does not start gives the claim back; a run-starter refusal keeps its code; a release leaves another claim alone', async () => {
    const c = await campaignIn(orgA);
    failStart.mode = 'throw';
    try {
      const r = await call<Refusal>(editorCookie, 'POST', startPath(c.id, 'email_sequence'));
      expect([r.status, r.body.details?.reason]).toEqual([502, 'dispatch_failed']);
      expect(await entryOf(c)).toBeUndefined();
      failStart.mode = 'refuse';
      const p = await call<Refusal>(editorCookie, 'POST', startPath(c.id, 'email_sequence'));
      expect([p.status, p.body.details?.reason]).toEqual([409, 'run_limit_probe']);
      expect(await entryOf(c)).toBeUndefined();
    } finally { failStart.mode = 'off'; }
    expect((await call(editorCookie, 'POST', startPath(c.id, 'email_sequence'))).status).toBe(201);

    const d = await campaignIn(orgA);
    expect(await claimChannelStart(TENANT, d.id, 'email_sequence', { newRunId: 'new-1' })).toBe(true);
    expect(await claimChannelStart(TENANT, d.id, 'email_sequence', { newRunId: 'new-2' })).toMatchObject({ prior: { runId: 'new-1', state: 'drafting' } });
    await releaseChannelStart(TENANT, d.id, 'email_sequence', { newRunId: 'new-2' });
    expect((await entryOf(d))?.runId).toBe('new-1');
    await releaseChannelStart(TENANT, d.id, 'email_sequence', { newRunId: 'new-1' });
    expect(await entryOf(d)).toBeUndefined();
    expect(await claimChannelStart(TENANT, 'no-such-campaign', 'email_sequence', { newRunId: 'new-3' })).toBeNull();
  });
});

describe('ADR 1246 D8 — the workflow surfaces', () => {
  it('7. startChannel: the campaign from the run\'s tag only, an acting person with write and runs:create, and a re-entered call resolves the same run', async () => {
    const c = await campaignIn(orgA);
    const surface = (runId: string, actingUserId?: string) => buildCampaignStudioSurface({ tenantId: TENANT, runId, ...(actingUserId ? { actingUserId } : {}) });
    await expect(surface(await taggedRun(null, editor), editor).startChannel!({ channel: 'email_sequence' })).rejects.toMatchObject({ httpStatus: 403 });
    const tagged = await taggedRun(c, editor);
    await expect(surface(tagged).startChannel!({ channel: 'email_sequence' })).rejects.toMatchObject({ httpStatus: 403, details: { reason: 'no_acting_user' } });
    await expect(buildCampaignStudioSurface({ tenantId: TENANT, runId: tagged, orgScopeSubject: editor }).startChannel!({ channel: 'email_sequence' }))
      .rejects.toMatchObject({ details: { reason: 'no_acting_user' } });
    await expect(surface(await taggedRun(c, viewer), viewer).startChannel!({ channel: 'email_sequence' })).rejects.toMatchObject({ httpStatus: 403, details: { requiredScope: 'workspace:write' } });
    await expect(surface(await taggedRun(c, noRuns), noRuns).startChannel!({ channel: 'email_sequence' })).rejects.toMatchObject({ httpStatus: 403, details: { requiredScope: 'runs:create' } });
    await expect(surface(tagged, editor).startChannel!({ channel: 'carrier_pigeon' })).rejects.toMatchObject({ httpStatus: 400 });
    expect(await entryOf(c)).toBeUndefined();

    const runsBefore = await runCount();
    const first = await surface(tagged, editor).startChannel!({ channel: 'email_sequence' }) as Started;
    expect(first).toMatchObject({ campaignId: c.id, channel: 'email_sequence' });
    expect(first.runId).toMatch(/^channel-start-[0-9a-f]{32}$/);
    expect(first.resumed).toBeUndefined();
    const again = await surface(tagged, editor).startChannel!({ channel: 'email_sequence' }) as Started;
    expect(again).toMatchObject({ runId: first.runId, resumed: true });
    expect(await runCount()).toBe(runsBefore + 1);
    expect(readCampaignRunTag((await storage.getRun(first.runId))?.metadata)).toMatchObject({ campaignId: c.id });
    // Another run asking for the same channel is a second Generate: refused.
    await expect(surface(await taggedRun(c, editor), editor).startChannel!({ channel: 'email_sequence' })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'already_started' } });
  });

  it('7b. a re-entered call whose first start has not produced its run yet is start_in_progress, never resumed', async () => {
    // The race: the first call holds the claim under the derived run id and is
    // still dispatching (that dispatch may yet fail and give the claim back).
    const c = await campaignIn(orgA);
    const tagged = await taggedRun(c, editor);
    const derived = `channel-start-${createHash('sha256').update([TENANT, tagged, 'email_sequence'].join('\u0000')).digest('hex').slice(0, 32)}`;
    expect(await claimChannelStart(TENANT, c.id, 'email_sequence', { newRunId: derived })).toBe(true);
    const surface = () => buildCampaignStudioSurface({ tenantId: TENANT, runId: tagged, actingUserId: editor });
    const runsBefore = await runCount();
    await expect(surface().startChannel!({ channel: 'email_sequence' })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'start_in_progress' } });
    expect(await storage.getRun(derived)).toBeNull();
    expect(await runCount()).toBe(runsBefore);
    expect((await entryOf(c))?.runId).toBe(derived);
    // The first call's dispatch failed and gave the claim back: a retry starts it.
    await releaseChannelStart(TENANT, c.id, 'email_sequence', { newRunId: derived });
    const out = await surface().startChannel!({ channel: 'email_sequence' }) as Started;
    expect([out.runId, out.resumed]).toEqual([derived, undefined]);
    expect(await storage.getRun(derived)).not.toBeNull();
    // Now the run exists, the same call resolves it.
    expect(await surface().startChannel!({ channel: 'email_sequence' })).toMatchObject({ runId: derived, resumed: true });
    expect(await runCount()).toBe(runsBefore + 1);
  });

  it('8. scheduleLaunch: the campaign from the run\'s tag only, set by an acting person who can write', async () => {
    const c = await campaignIn(orgA);
    const launchAt = new Date(Date.now() + 86_400_000).toISOString();
    const surface = (runId: string, actingUserId?: string) => buildCampaignAutopilotSurface({ tenantId: TENANT, runId, ...(actingUserId ? { actingUserId } : {}) });
    const tagged = await taggedRun(c, editor);
    await expect(surface(tagged).scheduleLaunch!({ launchAt })).rejects.toMatchObject({ details: { reason: 'no_acting_user' } });
    await expect(buildCampaignAutopilotSurface({ tenantId: TENANT, runId: tagged, orgScopeSubject: editor }).scheduleLaunch!({ launchAt }))
      .rejects.toMatchObject({ details: { reason: 'no_acting_user' } });
    await expect(surface(await taggedRun(null, editor), editor).scheduleLaunch!({ launchAt })).rejects.toMatchObject({ httpStatus: 403 });
    await expect(surface(await taggedRun(c, viewer), viewer).scheduleLaunch!({ launchAt })).rejects.toMatchObject({ httpStatus: 403, details: { requiredScope: 'workspace:write' } });
    expect(await readScheduledLaunch(TENANT, c.id)).toBeNull();
    await expect(surface(tagged, editor).scheduleLaunch!({ launchAt: 'tomorrow' })).rejects.toMatchObject({ details: { reason: 'launch_at_invalid' } });

    const out = await surface(tagged, editor).scheduleLaunch!({ launchAt }) as { scheduled: { launchAt: string; scheduledBy: string; state: string } };
    expect(out.scheduled).toEqual({ launchAt, scheduledBy: editor, state: 'pending' });
    expect(await readScheduledLaunch(TENANT, c.id)).toMatchObject({ launchAt, state: 'pending' });
  });

  it('9. the nodes hand the surfaces the keys they read', async () => {
    const seen: unknown[] = [];
    const orch = { startChannel: async (a: unknown) => { seen.push(a); return { runId: 'r1', campaignId: 'c1', channel: 'social_posts', resumed: true }; } };
    const out = await orchestrationNodes['feature.campaign-orchestration.nodes.start-channel']!({ features: { 'campaign-orchestration': orch }, config: { channel: 'social_posts' }, inputs: {} } as never);
    expect(out).toEqual({ status: 'success', outputs: { runId: 'r1', campaignId: 'c1', channel: 'social_posts', resumed: true } });
    await orchestrationNodes['feature.campaign-orchestration.nodes.start-channel']!({ features: { 'campaign-orchestration': orch }, config: {}, inputs: { channel: 'landing_page' } } as never);
    expect(seen).toEqual([{ channel: 'social_posts' }, { channel: 'landing_page' }]);

    const ap = { scheduleLaunch: async (a: { launchAt: string }) => { seen.push(a); return { scheduled: { launchAt: a.launchAt, scheduledBy: 'u', state: 'pending' } }; } };
    const s = await autopilotNodes['feature.campaign-autopilot.nodes.schedule-launch']!({ features: { 'campaign-autopilot': ap }, config: {}, inputs: { launchAt: '2027-01-01T10:00:00.000Z' } } as never);
    expect(s).toEqual({ status: 'success', outputs: { scheduled: { launchAt: '2027-01-01T10:00:00.000Z', scheduledBy: 'u', state: 'pending' } } });
    expect(seen.at(-1)).toEqual({ launchAt: '2027-01-01T10:00:00.000Z' });
  });
});

describe('ADR 1246 D8 / P7 — a follow-up campaign', () => {
  it('P7-1. refuses, and makes nothing, for every caller and request that must not start one', async () => {
    const parent = await parentIn(orgA);
    const before = await counts();
    for (const off of ['campaign-orchestration', 'campaign-brief']) {
      await setToggle(off, false);
      try { expect((await call(editorCookie, 'POST', followPath(parent.id))).status, off).toBe(404); }
      finally { await setToggle(off, true); }
    }
    const v = await call<Refusal>(viewerCookie, 'POST', followPath(parent.id));
    expect([v.status, v.body.details?.requiredScope]).toEqual([403, 'workspace:write']);
    expect((await call(editorCookie, 'POST', followPath((await parentIn(orgB)).id))).status).toBe(404);
    expect((await call(editorCookie, 'POST', followPath(parent.id), { name: 'x', status: 'active' })).status).toBe(400);
    expect((await call(editorCookie, 'POST', followPath(parent.id), { name: 7 })).status).toBe(400);
    const after = await counts();
    expect(after.runs).toBe(before.runs);
    expect(after.briefs).toBe(before.briefs + 1); // orgB's parent only
    expect(after.campaigns).toBe(before.campaigns + 1);
  });

  it('P7-2. a draft brief carrying audience, messaging and the approved message, its campaign linked under the parent; nothing runs', async () => {
    const parent = await parentIn(orgA);
    const parentBefore = await getCampaign(TENANT, parent.id);
    const before = await counts();
    const r = await call<FollowUp>(editorCookie, 'POST', followPath(parent.id), { name: 'Summer follow-up' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toEqual({ campaignId: r.body.campaignId, briefId: r.body.briefId, parentCampaignId: parent.id });

    const child = await getCampaign(TENANT, r.body.campaignId);
    expect(child?.parentCampaignId).toBe(parent.id);
    expect(child?.briefId).toBe(r.body.briefId);
    expect(child?.orgId).toBe(orgA);
    expect(child?.finalizedAt).toBeUndefined();

    const src = await getBrief(TENANT, parent.briefId!);
    const copy = await getBrief(TENANT, r.body.briefId);
    expect(copy?.name).toBe('Summer follow-up');
    expect(copy?.status).toBe('draft');
    expect(copy?.version).toBe(1);
    expect(copy?.personaIds).toEqual(['p-1', 'p-2']);
    expect(copy?.messaging).toEqual(src?.messaging);
    expect(copy?.kernel?.headline, 'the winning message carries over').toBe('Fresher coffee');
    expect(copy?.createdBy).toBe(editor);

    expect(await getCampaign(TENANT, parent.id)).toEqual(parentBefore);
    const after = await counts();
    expect(after.runs, 'a follow-up starts no run').toBe(before.runs);
    expect([after.briefs, after.campaigns]).toEqual([before.briefs + 1, before.campaigns + 1]);
  });

  it('P7-2b. a parent whose approved message went stale hands the copy a stale message, which cannot finalize', async () => {
    const parent = await parentIn(orgA);
    const edited = await updateBrief(TENANT, parent.briefId!, {
      name: 'Spring edited', productName: 'Widget', objective: 'Grow subs', personaIds: ['p-1', 'p-2'],
      messaging: { primaryValueProp: 'Cheaper coffee', proofPoints: ['Roasted weekly'] },
      channels: [{ type: 'email_sequence', enabled: true, config: {} }],
    } as Parameters<typeof updateBrief>[2], editor);
    expect(edited?.kernelStale, 'the parent edit marks its message stale').toBe(true);
    const r = await call<FollowUp>(editorCookie, 'POST', followPath(parent.id));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const copy = (await getBrief(TENANT, r.body.briefId))!;
    expect(copy.kernelStale, 'a stale message never reads as approved on the copy').toBe(true);
    await expect(finalizeFromBrief(TENANT, copy, editor, { expectedCampaignId: r.body.campaignId }))
      .rejects.toMatchObject({ details: { reason: 'kernel_stale' } });
  });

  it('P7-3. a parent whose brief is gone is brief_missing, and nothing is made', async () => {
    const parent = await parentIn(orgA);
    await deleteBrief(TENANT, parent.briefId!);
    const before = await counts();
    const r = await call<Refusal>(editorCookie, 'POST', followPath(parent.id));
    expect([r.status, r.body.details?.reason]).toEqual([422, 'brief_missing']);
    expect(await counts()).toEqual(before);
  });
});

describe('ADR 1246 D8 / P7 — the workflow surface', () => {
  it('P7-4. startFollowUp: the parent from the run\'s tag only, an acting person with write, and a re-entered call resolves the same follow-up', async () => {
    const parent = await parentIn(orgA);
    const surface = (runId: string, actingUserId?: string) => buildCampaignStudioSurface({ tenantId: TENANT, runId, ...(actingUserId ? { actingUserId } : {}) });
    const before = await counts();
    await expect(surface(await taggedRun(null, editor), editor).startFollowUp!({})).rejects.toMatchObject({ httpStatus: 403, details: { reason: 'not_a_campaign_run' } });
    const tagged = await taggedRun(parent, editor);
    await expect(surface(tagged).startFollowUp!({})).rejects.toMatchObject({ httpStatus: 403, details: { reason: 'no_acting_user' } });
    await expect(buildCampaignStudioSurface({ tenantId: TENANT, runId: tagged, orgScopeSubject: editor }).startFollowUp!({}))
      .rejects.toMatchObject({ httpStatus: 403, details: { reason: 'no_acting_user' } });
    await expect(surface(await taggedRun(parent, viewer), viewer).startFollowUp!({})).rejects.toMatchObject({ httpStatus: 403, details: { requiredScope: 'workspace:write' } });
    const refused = await counts();
    expect([refused.briefs, refused.campaigns], 'a refused call makes nothing').toEqual([before.briefs, before.campaigns]);

    const first = await surface(tagged, editor).startFollowUp!({ name: 'From chat' }) as FollowUp;
    expect(first).toEqual({ campaignId: first.campaignId, briefId: first.briefId, parentCampaignId: parent.id });
    expect((await getCampaign(TENANT, first.campaignId))?.parentCampaignId).toBe(parent.id);
    expect((await getBrief(TENANT, first.briefId))?.name).toBe('From chat');

    const again = await surface(tagged, editor).startFollowUp!({ name: 'From chat' }) as FollowUp;
    expect(again).toEqual({ ...first, resumed: true });
    const after = await counts();
    expect([after.briefs, after.campaigns], 'a re-entered node makes one follow-up').toEqual([before.briefs + 1, before.campaigns + 1]);

    // A different run of the same campaign is a different follow-up, not a resume.
    const other = await surface(await taggedRun(parent, editor), editor).startFollowUp!({}) as FollowUp;
    expect(other.resumed).toBeUndefined();
    expect(other.campaignId).not.toBe(first.campaignId);
  });

  it('P7-5. the node hands the surface the keys it reads', async () => {
    const seen: unknown[] = [];
    const ctx = (config: Record<string, unknown>, inputs: Record<string, unknown>) => ({
      config, inputs,
      features: { 'campaign-orchestration': { startFollowUp: async (a: unknown) => { seen.push(a); return { campaignId: 'c2', briefId: 'b2', parentCampaignId: 'c1', resumed: true }; } } },
    });
    const node = orchestrationNodes['feature.campaign-orchestration.nodes.start-follow-up']!;
    expect(await node(ctx({ name: 'From config' }, { name: 'From inputs' }))).toEqual({ status: 'success', outputs: { campaignId: 'c2', briefId: 'b2', parentCampaignId: 'c1', resumed: true } });
    await node(ctx({}, { name: 'From inputs' }));
    await node(ctx({}, {}));
    expect(seen).toEqual([{ name: 'From config' }, { name: 'From inputs' }, { name: '' }]);
  });
});

describe('ADR 1347 D9 — Write a search article', () => {
  const articlesPath = (id: string): string => `${ORCH}/campaigns/${encodeURIComponent(id)}/search-articles`;
  const draftPath = (id: string, runId: string): string => `${articlesPath(id)}/${encodeURIComponent(runId)}/draft`;
  /** A FINISHED research brief of the campaign, whose `brief` step wrote `text`. */
  async function finishedBrief(c: MarketingCampaign, text: string, extra: Partial<RunRecord> = {}): Promise<string> {
    const now = new Date().toISOString();
    const run: RunRecord = {
      runId: `r-sa-${n++}`, workflowId: SEARCH_BRIEF_WORKFLOW_ID, tenantId: TENANT, status: 'completed', inputs: {},
      metadata: { campaignOrchestration: stampCampaignRun(c, { role: 'stage' }), actingUserId: editor },
      configurable: {}, createdAt: now, updatedAt: now, ...extra,
    };
    await insertRunWithStartContext(storage, run, { admission: { plan: 'exempt:test-fixture' } });
    await storage.appendEvent({ eventId: randomUUID(), runId: run.runId, type: 'node.completed', nodeId: 'brief', payload: { outputs: { content: text } }, timestamp: now });
    return run.runId;
  }

  it('S1. refuses, and starts nothing, for every caller and request that must not start it', async () => {
    const c = await campaignIn(orgA);
    const runsBefore = await runCount();
    expect((await call(viewerCookie, 'POST', articlesPath(c.id))).status).toBe(403);
    const nr = await call<Refusal>(noRunsCookie, 'POST', articlesPath(c.id));
    expect([nr.status, nr.body.details?.requiredScope]).toEqual([403, 'runs:create']);
    expect((await call(editorCookie, 'POST', articlesPath(c.id), { voice: 'loud' })).status).toBe(400);
    expect((await call(editorCookie, 'POST', articlesPath(c.id), { topic: 7 })).status).toBe(400);
    const other = await campaignIn(orgB);
    expect((await call(editorCookie, 'POST', articlesPath(other.id))).status).toBe(404);
    const closed = await campaignIn(orgA);
    await updateCampaignStatus(TENANT, closed.id, 'archived');
    const cl = await call<Refusal>(editorCookie, 'POST', articlesPath(closed.id));
    expect([cl.status, cl.body.details?.reason]).toEqual([422, 'campaign_closed']);
    expect(await runCount()).toBe(runsBefore);
  });

  it('S2. the research brief is the campaign\'s run, about the brief\'s topic or the person\'s', async () => {
    const c = await campaignIn(orgA);
    const own = await call<{ briefRunId: string; topic: string }>(editorCookie, 'POST', articlesPath(c.id));
    expect(own.status).toBe(201);
    expect(own.body.topic).toBe('Widget');
    const run = await storage.getRun(own.body.briefRunId);
    expect(run?.workflowId).toBe(SEARCH_BRIEF_WORKFLOW_ID);
    expect(run?.inputs).toMatchObject({ topic: 'Widget', orgId: orgA });
    expect(readCampaignRunTag(run?.metadata)?.campaignId).toBe(c.id);
    const asked = await call<{ briefRunId: string; topic: string }>(editorCookie, 'POST', articlesPath(c.id), { topic: '  Widget   care tips ' });
    expect(asked.body.topic).toBe('Widget care tips');
    const listed = await call<{ articles: Array<{ briefRunId: string }> }>(viewerCookie, 'GET', articlesPath(c.id));
    expect(listed.status).toBe(200);
    expect(listed.body.articles.map((a) => a.briefRunId).sort()).toEqual([own.body.briefRunId, asked.body.briefRunId].sort());
  });

  it('S3. the draft starts once, from a FINISHED brief of this campaign, as the brief\'s text', async () => {
    const c = await campaignIn(orgA);
    const running = await finishedBrief(c, 'outline', { status: 'running' });
    const early = await call<Refusal>(editorCookie, 'POST', draftPath(c.id, running));
    expect([early.status, early.body.details?.reason]).toEqual([409, 'brief_not_finished']);
    const elsewhere = await finishedBrief(await campaignIn(orgA), 'not yours');
    expect((await call(editorCookie, 'POST', draftPath(c.id, elsewhere))).status).toBe(404);
    const empty = await finishedBrief(c, '   ');
    const e = await call<Refusal>(editorCookie, 'POST', draftPath(c.id, empty));
    expect([e.status, e.body.details?.reason]).toEqual([422, 'brief_empty']);
    expect((await call(viewerCookie, 'POST', draftPath(c.id, running))).status).toBe(403);

    const brief = await finishedBrief(c, 'Angle: care. Outline: 1. Clean 2. Store.');
    const first = await call<{ draftRunId: string; resumed?: boolean }>(editorCookie, 'POST', draftPath(c.id, brief));
    expect(first.status).toBe(201);
    expect(first.body.draftRunId).toBe(searchDraftRunId(brief));
    const draft = await storage.getRun(first.body.draftRunId);
    expect(draft?.workflowId).toBe(SEARCH_DRAFT_WORKFLOW_ID);
    expect(draft?.inputs).toMatchObject({ content: 'Angle: care. Outline: 1. Clean 2. Store.' });
    expect(readCampaignRunTag(draft?.metadata)?.campaignId).toBe(c.id);
    const before = await runCount();
    const again = await call<{ draftRunId: string; resumed?: boolean }>(editorCookie, 'POST', draftPath(c.id, brief));
    expect([again.status, again.body.draftRunId, again.body.resumed]).toEqual([200, first.body.draftRunId, true]);
    expect(await runCount()).toBe(before);
  });

  it('S4. a finished brief starts its own draft through the run-end hook, once; a fork does not', async () => {
    const c = await campaignIn(orgA);
    const brief = await finishedBrief(c, 'Brief text.');
    await onSearchBriefTerminal(brief, 'completed');
    await onSearchBriefTerminal(brief, 'completed');
    expect((await storage.getRun(searchDraftRunId(brief)))?.workflowId).toBe(SEARCH_DRAFT_WORKFLOW_ID);
    const failed = await finishedBrief(c, 'x');
    await onSearchBriefTerminal(failed, 'failed');
    expect(await storage.getRun(searchDraftRunId(failed))).toBeNull();
    const fork = await finishedBrief(c, 'Brief text.', { parentRunId: brief });
    await onSearchBriefTerminal(fork, 'completed');
    expect(await storage.getRun(searchDraftRunId(fork))).toBeNull();
    const listed = await call<{ articles: Array<{ briefRunId: string; draftRunId?: string }> }>(editorCookie, 'GET', articlesPath(c.id));
    expect(listed.body.articles.find((a) => a.briefRunId === brief)?.draftRunId).toBe(searchDraftRunId(brief));
  });
});
