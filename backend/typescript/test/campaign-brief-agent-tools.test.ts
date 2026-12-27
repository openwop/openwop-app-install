/**
 * CFP-1 — the Campaign Brief Strategist's chat tools (vendor.openwop-app.campaign-brief.agents).
 * Before this the pack allowlisted raw `feature.campaign-brief.nodes.*` typeIds
 * that project into NO conversational tool, so the Strategist resolved zero tools
 * and the flagship kernel + market-intel pipeline had no igniter. These tests
 * boot the REAL app (the ADR 0308 registration seam) and assert: the reads
 * (get-brief, validate) fail EMPTY without an acting user and fail closed on the
 * toggle; the actions (research.run, generate-kernel) fail TYPED and ignite the
 * feature's builtin workflows via the shared run-starter.
 *
 * Wave 30 (grade-tests): the write-scope gate is driven by a real VIEWER member
 * (read but not write) — before, the only "reader" was a stranger refused at the
 * read gate, so the `forbidden` branch was never run. The validate verdict and the
 * ignited workflow id are asserted, not just the presence of a key / a runId.
 * Sabotage-witnessed: dropping the write check, the toggle check, the read gate,
 * the platform pick or the claim release each reds a case here.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createAgentToolProvider, builtinAgentToolIds } from '../src/host/agentToolProvider.js';
import {
  CAMPAIGN_BRIEF_GET_TOOL_ID,
  CAMPAIGN_BRIEF_VALIDATE_TOOL_ID,
  CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID,
  CAMPAIGN_BRIEF_GENERATE_KERNEL_TOOL_ID,
  CAMPAIGN_BRIEF_COPY_BANK_TOOL_ID,
  CAMPAIGN_BRIEF_CREATE_TOOL_ID,
  CAMPAIGN_BRIEF_SEEDS_RUN_TOOL_ID,
  runResearchRunTool,
  runGenerateKernelTool,
  runCopyBankTool,
} from '../src/features/campaign-brief/agentTools.js';
import { BRIEF_SEEDS_WORKFLOW_ID, COPY_BANK_WORKFLOW_ID, MARKET_INTEL_WORKFLOW_ID, KERNEL_WORKFLOW_ID } from '../src/features/campaign-brief/intelWorkflows.js';
import { applyBriefSeeds, briefSourcesCollectionId, lastBriefSeedsRun, startBriefSeedsRun } from '../src/features/campaign-brief/briefSeeds.js';
import { getBrief, deleteBrief } from '../src/features/campaign-brief/briefService.js';
import { listPersonas } from '../src/features/campaign-brief/personaService.js';
import { listDocuments } from '../src/features/kb/kbService.js';
import { safeModeBaseline } from '../src/host/laneFirewall.js';
import type { StartRunDeps } from '../src/host/runStarter.js';
import { lastCopyBankRun, copyBankLines } from '../src/features/campaign-brief/copyBankStart.js';
import { emitCopyBankLines } from '../src/features/campaign-brief/hookBankService.js';
import { openStorage } from '../src/storage/index.js';
import { claimIgnition, ignitionKey, recordIgnitionRun } from '../src/host/ignitionGuard.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createOrg, createMember } from '../src/host/accessControlService.js';
import { createBrief, setKernel, updateBrief, validateBrief } from '../src/features/campaign-brief/briefService.js';
import { buildCampaignBriefSurface } from '../src/features/campaign-brief/surface.js';

/** ADR 1020 — research.run argues an APPROVED, current kernel, so its fixtures carry one. */
const KERNEL = { headline: 'Pick faster', supportingStatement: 'Save hours', proofPoints: ['40%'], primaryCta: 'Demo', secondaryCta: '', tone: 'direct', channelTones: {}, sourceDocIds: [], generatedAt: '2026-10-31T00:00:00Z' };
async function briefWithKernel(name: string): Promise<string> {
  const b = await createBrief(TENANT, orgId, 'u-1', { name, productName: 'Acme' });
  await setKernel(TENANT, b.id, KERNEL);
  return b.id;
}

const TENANT = 'default';
const ALL_IDS = [
  CAMPAIGN_BRIEF_GET_TOOL_ID,
  CAMPAIGN_BRIEF_VALIDATE_TOOL_ID,
  CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID,
  CAMPAIGN_BRIEF_GENERATE_KERNEL_TOOL_ID,
  CAMPAIGN_BRIEF_COPY_BANK_TOOL_ID,
  CAMPAIGN_BRIEF_CREATE_TOOL_ID,
  CAMPAIGN_BRIEF_SEEDS_RUN_TOOL_ID,
];

let server: http.Server;
let orgId: string;
let briefId: string;

const setToggle = async (status: 'on' | 'off'): Promise<void> => {
  const d = getToggleDefault('campaign-brief');
  if (d) await saveConfig({ ...d, status }, 'test');
};

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { void (server.address() as AddressInfo); res(); }); });
  const org = await createOrg({ tenantId: TENANT, createdBy: 'u-1', name: 'Acme', ownerSubject: 'u-1' });
  orgId = org.orgId;
  briefId = await briefWithKernel('Launch Brief');
  // A VIEWER in the brief's org: workspace:read, no workspace:write.
  await createMember({ orgId, tenantId: TENANT, displayName: 'Reader', subject: 'u-reader', roles: ['viewer'] });
  await setToggle('on');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

function provider(scope: { actingUserId?: string; runId?: string; conversationId?: string } = {}) {
  return createAgentToolProvider({ tenantId: TENANT, ...scope });
}

describe('CFP-1 — campaign-brief agent tools register + allowlist parity', () => {
  it('all seven tools register into the builtin surface', () => {
    const ids = builtinAgentToolIds();
    for (const id of ALL_IDS) expect(ids).toContain(id);
  });

  it('the pack allowlist is exactly the seven registered tool ids (all offerable)', () => {
    const packDir = new URL('../../../packs/vendor.openwop-app.campaign-brief.agents/', import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('pack.json', packDir), 'utf8')) as { agents: { toolAllowlist: string[] }[] };
    expect([...manifest.agents[0]!.toolAllowlist].sort()).toEqual([...ALL_IDS].sort());
    const universe = new Set(builtinAgentToolIds());
    for (const id of manifest.agents[0]!.toolAllowlist) expect(universe.has(id)).toBe(true);
  });
});

describe('CFP-1 — reads: toggle honesty + empty-without-acting-user', () => {
  it('get-brief reads the brief + its validation for the org owner', async () => {
    await setToggle('on');
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId } });
    expect(out.isError).toBeFalsy();
    const parsed = JSON.parse(out.content) as { brief: { id: string; name: string; messaging?: unknown; status?: string; objective?: unknown } | null; validation: { valid: boolean } };
    expect(parsed.brief?.id).toBe(briefId);
    expect(parsed.validation).toBeTruthy();
    // R2 CB-SP-10 — the projection omitted the sections the tool tells the
    // model to ground in: the human-authored messaging (value prop, proof
    // points), objective and status were invisible to the strategist.
    expect(parsed.brief?.messaging).toBeTruthy();
    expect(parsed.brief?.status).toBeTruthy();
    expect(parsed.brief).toHaveProperty('objective');
  });

  // CMP-06 (ADR 1274 D4) — what a model reads of a hand-written kernel: its objections,
  // and that a person wrote it, never that person's user id.
  it('CMP-06: get-brief and the channel context carry the objections and writtenByHand, never the editor id', async () => {
    await setToggle('on');
    const b = await createBrief(TENANT, orgId, 'u-1', { name: 'Hand kernel', productName: 'Acme' });
    await setKernel(TENANT, b.id, { ...KERNEL, editedBy: 'u-editor-secret', objections: [{ objection: 'Too slow', response: 'Ships in a day.' }] });
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId: b.id } });
    expect(out.isError).toBeFalsy();
    expect(out.content).not.toContain('u-editor-secret');
    const k = (JSON.parse(out.content) as { brief: { kernel: Record<string, unknown> } }).brief.kernel;
    expect(k).toMatchObject({ writtenByHand: true, objections: [{ objection: 'Too slow', response: 'Ships in a day.' }] });
    expect(k).not.toHaveProperty('editedBy');
    const asm = await buildCampaignBriefSurface({ tenantId: TENANT }).assembleContext({ briefId: b.id }) as { kernel: Record<string, unknown> };
    expect(JSON.stringify(asm)).not.toContain('u-editor-secret');
    expect(asm.kernel).toMatchObject({ writtenByHand: true, objections: [{ objection: 'Too slow', response: 'Ships in a day.' }] });
    // A generated kernel says nothing about a hand.
    const gen = await buildCampaignBriefSurface({ tenantId: TENANT }).assembleContext({ briefId }) as { kernel: Record<string, unknown> };
    expect(gen.kernel).not.toHaveProperty('writtenByHand');
  });

  it('get-brief fails closed (typed) when the toggle is OFF', async () => {
    await setToggle('off');
    try {
      const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId } });
      expect(out.isError).toBe(true);
      expect(JSON.parse(out.content)).toMatchObject({ error: 'feature_disabled' });
    } finally { await setToggle('on'); }
  });

  it('get-brief fails EMPTY (not error) without an acting user', async () => {
    const out = await provider().executeTool({ name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId } });
    expect(out.isError).toBeFalsy();
    expect(JSON.parse(out.content)).toMatchObject({ brief: null });
    // The no-actor branch answered (the not-found fallback would ALSO be brief:null).
    expect(JSON.parse(out.content).note).toMatch(/No acting user/);
  });

  it('get-brief never reads a brief the caller cannot access (uniform not-found)', async () => {
    const out = await provider({ actingUserId: 'stranger' }).executeTool({ name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId } });
    expect(out.isError).toBeFalsy();
    expect(JSON.parse(out.content)).toMatchObject({ brief: null });
  });

  it('validate returns the completeness verdict', async () => {
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_VALIDATE_TOOL_ID, input: { briefId } });
    expect(out.isError).toBeFalsy();
    // The seeded brief has no persona, no value prop and no enabled channel — the
    // REAL verdict names them (the not-found / no-actor branches return issues: []).
    const verdict = JSON.parse(out.content) as { valid: boolean; issues: Array<{ field: string }>; enabledChannels: string[] };
    expect(verdict).toMatchObject({ valid: false, enabledChannels: [] });
    expect(verdict.issues.map((i) => i.field)).toEqual(expect.arrayContaining(['personaIds', 'messaging.primaryValueProp', 'channels']));
  });
});

describe('campaign brief tool monetary grounding', () => {
  async function readBudget(budget?: { totalMinor?: number; currency?: string; perChannel?: { ad_variants?: number; landing_page?: number } }) {
    const brief = await createBrief(TENANT, orgId, 'u-1', { name: 'Money grounding', ...(budget ? { budget } : {}) });
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId: brief.id } });
    expect(out.isError).toBeFalsy();
    const parsed = JSON.parse(out.content);
    // Presentation must not reinterpret the durable/raw contract or validation.
    expect(parsed.brief.budget).toEqual(brief.budget ?? null);
    expect(parsed.validation).toEqual(validateBrief(brief));
    return parsed;
  }

  it.each([
    { currency: 'USD', totalMinor: 30000, major: '300.00' },
    { currency: 'JPY', totalMinor: 30000, major: '30000' },
    { currency: 'KWD', totalMinor: 30000, major: '30.000' },
    { currency: 'USD', totalMinor: 0, major: '0.00' },
    { currency: 'KWD', totalMinor: 1, major: '0.001' },
    { currency: 'USD', totalMinor: Number.MAX_SAFE_INTEGER, major: '90071992547409.91' },
  ])('grounds $currency $totalMinor minor as $major major without rounding', async ({ currency, totalMinor, major }) => {
    const parsed = await readBudget({ currency, totalMinor });
    expect(parsed.budgetPresentation).toEqual({ unit: 'major_currency_units', currency, minorUnitExponent: currency === 'JPY' ? 0 : currency === 'KWD' ? 3 : 2, total: { status: 'available', major }, perChannel: {} });
  });

  it('keeps an absent budget absent without inventing money', async () => {
    expect((await readBudget()).budgetPresentation).toBeNull();
  });

  // CMP-05 (ADR 1273) — the offer's money is read the same way: stored minor units,
  // plus exact major-unit strings, never a float the model has to divide.
  it('CMP-05: get-brief returns the offer with exact major-unit price and bonus values', async () => {
    const offer = { promise: 'Twice as fast', price: { amountMinor: 49900, currency: 'JPY' }, bonuses: [{ name: 'Workshop', valueMinor: 1200 }, { name: 'Guide' }], guarantee: '', riskReversal: '' };
    const brief = await createBrief(TENANT, orgId, 'u-1', { name: 'Offer grounding', offer });
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId: brief.id } });
    const parsed = JSON.parse(out.content);
    expect(parsed.brief.offer).toEqual({ ...brief.offer, pricePresentation: { currency: 'JPY', major: '49900' }, bonusValuePresentation: ['1200', null] });
    expect((await readBudget()).brief.offer).toBeNull();
  });

  it('presents allocations independently without inventing a missing total or channel', async () => {
    const parsed = await readBudget({ currency: 'KWD', perChannel: { ad_variants: 1234, landing_page: 0 } });
    expect(parsed.budgetPresentation).toEqual({ unit: 'major_currency_units', currency: 'KWD', minorUnitExponent: 3, total: { status: 'unavailable', reason: 'amount_missing' }, perChannel: { ad_variants: { status: 'available', major: '1.234' }, landing_page: { status: 'available', major: '0.000' } } });
  });

  it.each([
    { label: 'absent', budget: { totalMinor: 30000 }, currency: null, reason: 'currency_missing' },
    { label: 'blank', budget: { totalMinor: 30000, currency: '' }, currency: null, reason: 'currency_missing' },
    { label: 'unsupported', budget: { totalMinor: 30000, currency: 'ZZZ' }, currency: 'ZZZ', reason: 'unsupported_currency' },
  ])('refuses to guess the $label currency', async ({ budget, currency, reason }) => {
    const parsed = await readBudget(budget);
    expect(parsed.budgetPresentation).toEqual({ unit: 'major_currency_units', currency, minorUnitExponent: null, total: { status: 'unavailable', reason }, perChannel: {} });
  });

  it('does not claim exact major amounts for unsafe stored integers', async () => {
    const parsed = await readBudget({ currency: 'USD', totalMinor: Number.MAX_SAFE_INTEGER + 1, perChannel: { ad_variants: Number.MAX_SAFE_INTEGER + 1 } });
    expect(parsed.budgetPresentation).toEqual({
      unit: 'major_currency_units', currency: 'USD', minorUnitExponent: 2,
      total: { status: 'unavailable', reason: 'invalid_amount' },
      perChannel: { ad_variants: { status: 'unavailable', reason: 'invalid_amount' } },
    });
  });

  it('never adds presentation to a denied or actorless read', async () => {
    const brief = await createBrief(TENANT, orgId, 'u-1', { name: 'Private money', budget: { currency: 'USD', totalMinor: 30000 } });
    for (const scope of [{ actingUserId: 'stranger' }, {}]) {
      const out = await provider(scope).executeTool({ name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId: brief.id } });
      expect(JSON.parse(out.content)).toMatchObject({ brief: null });
      expect(JSON.parse(out.content)).not.toHaveProperty('budgetPresentation');
    }
    await setToggle('off');
    try {
      const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_GET_TOOL_ID, input: { briefId: brief.id } });
      expect(out.isError).toBe(true);
      expect(JSON.parse(out.content)).toMatchObject({ error: 'feature_disabled' });
      expect(JSON.parse(out.content)).not.toHaveProperty('budgetPresentation');
    } finally { await setToggle('on'); }
  });
});

describe('CFP-1 — actions: typed gating + real ignition', () => {
  it('research.run requires an acting user (typed)', async () => {
    const out = await provider().executeTool({ name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID, input: { briefId } });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.content)).toMatchObject({ error: 'acting_user_required' });
  });

  it('research.run fails closed when the toggle is OFF', async () => {
    await setToggle('off');
    try {
      const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID, input: { briefId } });
      expect(out.isError).toBe(true);
      expect(JSON.parse(out.content)).toMatchObject({ error: 'feature_disabled' });
    } finally { await setToggle('on'); }
  });

  it('research.run forbids a reader without write scope', async () => {
    // A viewer can READ the brief but lacks workspace:write → typed forbidden.
    const reader = await provider({ actingUserId: 'u-reader' }).executeTool({ name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID, input: { briefId } });
    expect(reader.isError).toBe(true);
    expect(JSON.parse(reader.content)).toMatchObject({ error: 'forbidden' });
    // A stranger has no read either → uniform not_found (no existence leak).
    const out = await provider({ actingUserId: 'stranger' }).executeTool({ name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID, input: { briefId } });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.content)).toMatchObject({ error: 'not_found' });
  });

  it('research.run ignites the market-intel workflow and returns a runId', async () => {
    const out = await provider({ actingUserId: 'u-1', runId: 'run-x' }).executeTool({
      name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID,
      input: { briefId, platform: 'linkedin' },
    });
    expect(out.isError).toBeFalsy();
    const parsed = JSON.parse(out.content) as { runId: string; platform: string };
    expect(parsed.runId).toBeTruthy();
    expect(parsed.platform).toBe('linkedin');
  });

  it('research.run: an unknown platform is a typed refusal, never a silent meta run (CS70WF-18)', async () => {
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID, input: { briefId, platform: 'myspace' } });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.content)).toMatchObject({ error: 'validation_error', validPlatforms: ['meta', 'google', 'linkedin', 'tiktok'] });
  });

  it('research.run: a run for ANOTHER platform on the same brief is a new run, not the reused one (CS70WF-18)', async () => {
    const fresh = { id: await briefWithKernel('Two platforms') };
    const first = JSON.parse((await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID, input: { briefId: fresh.id, platform: 'meta' } })).content) as { runId: string; platform: string };
    const second = JSON.parse((await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID, input: { briefId: fresh.id, platform: 'google' } })).content) as { runId: string; platform: string; ignited?: boolean };
    expect(first.runId).toBeTruthy();
    expect(second.ignited).not.toBe(false);
    expect(second.platform).toBe('google');
    expect(second.runId).not.toBe(first.runId);
  });

  it('research.run refuses before starting when the brief has no approved kernel, or a stale one (ADR 1020)', async () => {
    const none = await createBrief(TENANT, orgId, 'u-1', { name: 'No kernel', productName: 'Acme' });
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID, input: { briefId: none.id } });
    expect(JSON.parse(out.content)).toMatchObject({ error: 'kernel_required' });
    const stale = await briefWithKernel('Stale kernel');
    await updateBrief(TENANT, stale, { productName: 'Changed' });
    const out2 = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID, input: { briefId: stale } });
    expect(JSON.parse(out2.content)).toMatchObject({ error: 'kernel_stale' });
  });

  it('research.run accepts a platform in any case (Meta → meta)', async () => {
    const id = await briefWithKernel('Case');
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_RESEARCH_RUN_TOOL_ID, input: { briefId: id, platform: 'Meta' } });
    expect(JSON.parse(out.content)).toMatchObject({ platform: 'meta' });
  });

  it('generate-kernel ignites the messaging-kernel workflow and returns a runId', async () => {
    const out = await provider({ actingUserId: 'u-1', runId: 'run-y' }).executeTool({
      name: CAMPAIGN_BRIEF_GENERATE_KERNEL_TOOL_ID,
      input: { briefId },
    });
    expect(out.isError).toBeFalsy();
    expect(JSON.parse(out.content)).toHaveProperty('runId');
  });

  // ADR 1270 — the copy bank's launcher. The real-app ignition proves the chain is
  // registered under its id and resolves (a missing registration is dispatch_failed).
  it('copy-bank ignites the copy-bank workflow and returns a runId', async () => {
    const id = await briefWithKernel('Copy bank');
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_COPY_BANK_TOOL_ID, input: { briefId: id, headlines: 5, ctas: 0 } });
    expect(out.isError, out.content).toBeFalsy();
    expect(JSON.parse(out.content)).toMatchObject({ briefId: id });
    expect(JSON.parse(out.content).runId).toBeTruthy();
  });

  it('copy-bank refuses a bad count, or no lines at all, before a run starts', async () => {
    const id = await briefWithKernel('Copy bank counts');
    for (const bad of [{ headlines: 51 }, { subheads: -1 }, { ctas: 2.5 }, { headlines: '5' }, { headlines: 0, subheads: 0, ctas: 0 }]) {
      const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_COPY_BANK_TOOL_ID, input: { briefId: id, ...bad } });
      expect(out.isError, JSON.stringify(bad)).toBe(true);
      expect(JSON.parse(out.content), JSON.stringify(bad)).toMatchObject({ error: 'validation_error' });
    }
  });

  it('copy-bank refuses a brief with no approved kernel, or a stale one, and a reader without write', async () => {
    const none = await createBrief(TENANT, orgId, 'u-1', { name: 'CB no kernel', productName: 'Acme' });
    expect(JSON.parse((await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_COPY_BANK_TOOL_ID, input: { briefId: none.id } })).content)).toMatchObject({ error: 'kernel_required' });
    const stale = await briefWithKernel('CB stale');
    await updateBrief(TENANT, stale, { productName: 'Changed' });
    expect(JSON.parse((await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_COPY_BANK_TOOL_ID, input: { briefId: stale } })).content)).toMatchObject({ error: 'kernel_stale' });
    expect(JSON.parse((await provider({ actingUserId: 'u-reader' }).executeTool({ name: CAMPAIGN_BRIEF_COPY_BANK_TOOL_ID, input: { briefId } })).content)).toMatchObject({ error: 'forbidden' });
  });

  it('copy-bank asks the run-starter for the copy-bank workflow, and releases the claim when it cannot start', async () => {
    const id = await briefWithKernel('CB dispatch');
    const requested: string[] = [];
    const deps: StartRunDeps = {
      storage: await openStorage('memory://'),
      hostSuite: {
        workflowCatalog: { getWorkflow: async (wid: string) => { requested.push(wid); return null; } },
        providerPolicyResolver: { resolveForRun: async () => [] },
      },
    };
    const out = await runCopyBankTool(deps, { briefId: id, headlines: 3 }, { tenantId: TENANT, actingUserId: 'u-1' });
    expect(JSON.parse(out.content)).toMatchObject({ error: 'dispatch_failed' });
    expect(requested).toEqual([COPY_BANK_WORKFLOW_ID]);
    const reclaim = await claimIgnition(TENANT, ignitionKey('campaign-brief.copy-bank', id, '3,,'));
    expect(reclaim.claimed, 'a failed start must not hold the dedup window').toBe(true);
  });

  // ADR 1270 P2 — the brief page's "last run" read: the newest copy-bank run stamped for
  // THIS brief, and what its copy-bank step reported (a later completion wins).
  it('the last copy-bank run is this brief\'s newest, with its shortfall read from the step', async () => {
    const storage = await openStorage('memory://');
    const at = (m: number): string => new Date(Date.UTC(2026, 11, 19, 10, m)).toISOString();
    const run = (runId: string, briefId: string, m: number, extra: { workflowId?: string; kind?: string; tenantId?: string; status?: 'completed' | 'failed'; error?: { code: string; message: string } } = {}) => storage.insertRun({
      runId, workflowId: extra.workflowId ?? COPY_BANK_WORKFLOW_ID, tenantId: extra.tenantId ?? TENANT, status: extra.status ?? 'completed', inputs: null,
      metadata: { campaignBrief: { briefId, kind: extra.kind ?? 'copy-bank' } }, configurable: {}, createdAt: at(m), updatedAt: at(m),
      ...(extra.error ? { error: extra.error } : {}),
    });
    await run('cb-old', 'b-1', 1);
    await run('cb-new', 'b-1', 2);
    await run('cb-brief-2', 'b-2', 3, { status: 'failed', error: { code: 'copy_bank_empty', message: 'No usable line came back.' } });
    await run('cb-kernel', 'b-1', 4, { workflowId: KERNEL_WORKFLOW_ID, kind: 'messaging-kernel' });
    await run('cb-elsewhere', 'b-1', 5, { tenantId: 'tenant-other' });
    const done = (eventId: string, runId: string, nodeId: string, outputs: Record<string, unknown>, m: number) =>
      storage.appendEvent({ eventId, runId, type: 'node.completed', nodeId, payload: { outputs }, timestamp: at(m) });
    await done('e-1', 'cb-new', 'campaign_studio_copy_bank_generate_copy_bank', { requested: { headline: 5, subhead: 0, cta: 9 }, complete: false, shortfall: [{ format: 'cta', requested: 9, got: 1, dropped: {} }] }, 2);
    // A retry within the run completes the step again: the later report wins.
    await done('e-2', 'cb-new', 'campaign_studio_copy_bank_generate_copy_bank', {
      requested: { headline: 5, subhead: 0, cta: 2 }, complete: false,
      shortfall: [{ format: 'headline', requested: 5, got: 3, dropped: { too_long: 2, bogus: 'x' } }, { format: 'subhead' }],
    }, 3);
    await done('e-3', 'cb-new', 'some_other_step', { complete: true, shortfall: [] }, 4);
    expect(await lastCopyBankRun(storage, TENANT, 'b-1')).toEqual({
      runId: 'cb-new', status: 'completed', createdAt: at(2),
      requested: { headline: 5, subhead: 0, cta: 2 }, complete: false,
      shortfall: [{ format: 'headline', requested: 5, got: 3, dropped: { too_long: 2 } }],
    });
    expect(await lastCopyBankRun(storage, TENANT, 'b-2')).toEqual({ runId: 'cb-brief-2', status: 'failed', createdAt: at(3), error: { code: 'copy_bank_empty', message: 'No usable line came back.' } });
    expect(await lastCopyBankRun(storage, TENANT, 'b-3')).toBeNull();
  });

  it('a brief\'s lines are read from the whole bank, not from the 200-line page the bank list stops at', async () => {
    const mine = await briefWithKernel('CB oldest line');
    const busy = await briefWithKernel('CB busy');
    await emitCopyBankLines(TENANT, orgId, mine, [{ text: 'The oldest line in the bank', format: 'headline' }], 'u-1');
    await new Promise((r) => setTimeout(r, 5));
    for (const batch of [0, 1]) await emitCopyBankLines(TENANT, orgId, busy, Array.from({ length: 101 }, (_, i) => ({ text: `Busy line ${batch}-${i}`, format: 'headline' })), 'u-1');
    expect((await copyBankLines(TENANT, orgId, mine)).map((h) => h.text)).toEqual(['The oldest line in the bank']);
    expect(await copyBankLines(TENANT, orgId, busy)).toHaveLength(202);
  });

  it('generate-kernel validates its input (missing briefId → typed error)', async () => {
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_GENERATE_KERNEL_TOOL_ID, input: {} });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.content)).toMatchObject({ error: 'validation_error' });
  });

  // CFPT-2 — when startWorkflowRun fails to dispatch, the igniter must RELEASE the
  // ignition claim it took, so an honest retry inside the window is not blocked by
  // a latch guarding a run that never started. Driven directly with a deps whose
  // workflowCatalog resolves NOTHING (→ startWorkflowRun returns null).
  it('research.run releases the ignition claim on a dispatch failure', async () => {
    await setToggle('on');
    // A FRESH brief so its ignition key is un-claimed (the "ignites" test above
    // already latched the shared briefId's key inside the window).
    const fresh = { id: await briefWithKernel('Retry Brief') };
    const requested: string[] = [];
    const failingDeps: StartRunDeps = {
      storage: await openStorage('memory://'),
      hostSuite: {
        workflowCatalog: { getWorkflow: async (id: string) => { requested.push(id); return null; } },
        providerPolicyResolver: { resolveForRun: async () => [] },
      },
    };
    const out = await runResearchRunTool(failingDeps, { briefId: fresh.id, platform: 'linkedin' }, { tenantId: TENANT, actingUserId: 'u-1' });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.content)).toMatchObject({ error: 'dispatch_failed' });
    // The claim was released: an honest retry re-claims immediately (would be
    // refused if the failed dispatch had left the latch behind).
    const key = ignitionKey('campaign-brief.research.run', fresh.id, 'linkedin'); // ADR 1020: the key names the platform
    expect((await claimIgnition(TENANT, key)).claimed).toBe(true);
    // research.run asked the run-starter for the MARKET-INTEL workflow, not another.
    expect(requested).toContain(MARKET_INTEL_WORKFLOW_ID);
    expect(requested).not.toContain(KERNEL_WORKFLOW_ID);
  });

  it('generate-kernel asks the run-starter for the messaging-kernel workflow (and releases on failure)', async () => {
    await setToggle('on');
    const fresh = await createBrief(TENANT, orgId, 'u-1', { name: 'Kernel Brief', productName: 'Acme' });
    const requested: string[] = [];
    const deps: StartRunDeps = {
      storage: await openStorage('memory://'),
      hostSuite: {
        workflowCatalog: { getWorkflow: async (id: string) => { requested.push(id); return null; } },
        providerPolicyResolver: { resolveForRun: async () => [] },
      },
    };
    const out = await runGenerateKernelTool(deps, { briefId: fresh.id }, { tenantId: TENANT, actingUserId: 'u-1' });
    expect(JSON.parse(out.content)).toMatchObject({ error: 'dispatch_failed' });
    expect(requested).toContain(KERNEL_WORKFLOW_ID);
    expect(requested).not.toContain(MARKET_INTEL_WORKFLOW_ID);
  });

  it('generate-kernel after a REJECTED (finished) run starts a new one instead of reusing it (grade-ux H2)', async () => {
    await setToggle('on');
    const fresh = await createBrief(TENANT, orgId, 'u-1', { name: 'Regenerate Brief', productName: 'Acme' });
    const storage = await openStorage('memory://');
    const now = new Date().toISOString();
    // The rejected kernel run still holds the 5-minute ignition claim.
    await storage.insertRun({ runId: 'run-rejected-kernel', workflowId: KERNEL_WORKFLOW_ID, tenantId: TENANT, status: 'failed', inputs: { briefId: fresh.id }, metadata: {}, configurable: {}, createdAt: now, updatedAt: now });
    const key = ignitionKey('campaign-brief.generate-kernel', fresh.id);
    expect((await claimIgnition(TENANT, key)).claimed).toBe(true);
    await recordIgnitionRun(TENANT, key, 'run-rejected-kernel');
    const requested: string[] = [];
    const deps: StartRunDeps = {
      storage,
      hostSuite: {
        workflowCatalog: { getWorkflow: async (id: string) => { requested.push(id); return null; } },
        providerPolicyResolver: { resolveForRun: async () => [] },
      },
    };
    const out = await runGenerateKernelTool(deps, { briefId: fresh.id }, { tenantId: TENANT, actingUserId: 'u-1' });
    // It tried to start a NEW run (the stand-in catalog then fails it), rather than
    // answering "reusing it" with the rejected run.
    expect(JSON.parse(out.content)).not.toMatchObject({ runId: 'run-rejected-kernel' });
    expect(requested).toContain(KERNEL_WORKFLOW_ID);
  });

  // DATA-4 — the release must also happen when startWorkflowRun THROWS, not only
  // when it returns null. A throwing catalog stands in for a dispatch that blows up.
  it('research.run releases the ignition claim when dispatch THROWS', async () => {
    await setToggle('on');
    const fresh = { id: await briefWithKernel('Throw Brief') };
    const throwingDeps: StartRunDeps = {
      storage: await openStorage('memory://'),
      hostSuite: {
        workflowCatalog: { getWorkflow: async () => { throw new Error('catalog exploded'); } },
        providerPolicyResolver: { resolveForRun: async () => [] },
      },
    };
    const out = await runResearchRunTool(throwingDeps, { briefId: fresh.id, platform: 'linkedin' }, { tenantId: TENANT, actingUserId: 'u-1' });
    expect(out.isError).toBe(true);
    expect(JSON.parse(out.content)).toMatchObject({ error: 'dispatch_failed' });
    const key = ignitionKey('campaign-brief.research.run', fresh.id, 'linkedin'); // ADR 1020: the key names the platform
    expect((await claimIgnition(TENANT, key)).claimed).toBe(true);
  });
});

// ── ADR 1272 (CMP-03) — start a brief from chat, a web page or a document ────
const failingDeps = (requested: string[]): Promise<StartRunDeps> => openStorage('memory://').then((storage) => ({
  storage,
  hostSuite: {
    workflowCatalog: { getWorkflow: async (id: string) => { requested.push(id); return null; } },
    providerPolicyResolver: { resolveForRun: async () => [] },
  },
}));
const textFile = (text: string): Record<string, unknown> => ({ contentBase64: Buffer.from(text, 'utf8').toString('base64'), contentType: 'text/plain', title: 'About us' });

describe('ADR 1272 D1 — create-brief', () => {
  it('creates a DRAFT brief in the org with only the fields given, channels switched on by name', async () => {
    await setToggle('on');
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_CREATE_TOOL_ID, input: { orgId, name: 'Spring sale', objective: 'Sell out the spring line', buyerStage: 'solution_aware', channels: ['email_sequence'] } });
    expect(out.isError, out.content).toBeFalsy();
    const { briefId: id } = JSON.parse(out.content) as { briefId: string };
    const b = await getBrief(TENANT, id);
    expect(b).toMatchObject({ orgId, name: 'Spring sale', objective: 'Sell out the spring line', buyerStage: 'solution_aware', status: 'draft', createdBy: 'u-1' });
    expect(b!.channels.filter((c) => c.enabled).map((c) => c.type)).toEqual(['email_sequence']);
  });

  it('refuses a reader, an unknown stage or channel, a missing org, and a turn with no person', async () => {
    await setToggle('on');
    const run = async (input: Record<string, unknown>, actingUserId?: string) => JSON.parse((await provider(actingUserId ? { actingUserId } : {}).executeTool({ name: CAMPAIGN_BRIEF_CREATE_TOOL_ID, input })).content) as Record<string, unknown>;
    expect(await run({ orgId, name: 'R' }, 'u-reader')).toMatchObject({ error: 'forbidden' });
    expect(await run({ orgId, name: 'S', buyerStage: 'ready' }, 'u-1')).toMatchObject({ error: 'validation_error', field: 'buyerStage' });
    expect(await run({ orgId, name: 'C', channels: ['fax'] }, 'u-1')).toMatchObject({ error: 'validation_error', field: 'channels' });
    expect(await run({ name: 'O' }, 'u-1')).toMatchObject({ error: 'validation_error' });
    expect(await run({ orgId, name: 'N' })).toMatchObject({ error: 'acting_user_required' });
    await setToggle('off');
    try { expect((await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_CREATE_TOOL_ID, input: { orgId, name: 'Off' } })).isError).toBe(true); } finally { await setToggle('on'); }
  });
});

describe('ADR 1272 D2 — seeds start', () => {
  it('seeds.run asks in safe mode (it fetches a model-chosen address); create-brief does not', () => {
    const { tools } = safeModeBaseline();
    expect(tools.has(CAMPAIGN_BRIEF_SEEDS_RUN_TOOL_ID)).toBe(true);
    expect(tools.has(CAMPAIGN_BRIEF_CREATE_TOOL_ID)).toBe(false);
  });

  it('seeds.run refuses a non-web address and a reader before anything is fetched', async () => {
    await setToggle('on');
    const id = (await createBrief(TENANT, orgId, 'u-1', { name: 'Seeds refusals' })).id;
    for (const url of ['ftp://example.com/x', 'not a url', '']) {
      expect(JSON.parse((await provider({ actingUserId: 'u-1' }).executeTool({ name: CAMPAIGN_BRIEF_SEEDS_RUN_TOOL_ID, input: { briefId: id, url } })).content), url).toMatchObject({ error: 'validation_error' });
    }
    expect(JSON.parse((await provider({ actingUserId: 'u-reader' }).executeTool({ name: CAMPAIGN_BRIEF_SEEDS_RUN_TOOL_ID, input: { briefId: id, url: 'https://example.com/' } })).content)).toMatchObject({ error: 'forbidden' });
    expect((await getBrief(TENANT, id))!.kbCollectionId).toBeUndefined();
  });

  it('stores the source in the brief\'s own sources collection, asks for the seeds workflow, and releases the claim when it cannot start', async () => {
    const b = await createBrief(TENANT, orgId, 'u-1', { name: 'Seeds file' });
    const requested: string[] = [];
    const out = await startBriefSeedsRun(await failingDeps(requested), { tenantId: TENANT, briefId: b.id, actingUserId: 'u-1', input: textFile('We sell bakery ovens to independent bakers.') });
    expect(out).toMatchObject({ ok: false, code: 'start_failed' });
    expect(requested).toEqual([BRIEF_SEEDS_WORKFLOW_ID]);
    const docs = await listDocuments(TENANT, orgId, briefSourcesCollectionId(b.id), { subject: 'u-1' });
    expect(docs.map((d) => d.title)).toEqual(['About us']);
    // The same source again is not latched by the failed start: it claims and stores again.
    const again = await startBriefSeedsRun(await failingDeps([]), { tenantId: TENANT, briefId: b.id, actingUserId: 'u-1', input: textFile('We sell bakery ovens to independent bakers.') });
    expect(again).toMatchObject({ ok: false, code: 'start_failed' });
    // Starting a source does not touch the brief: binding waits for a person's apply.
    expect((await getBrief(TENANT, b.id))!.kbCollectionId).toBeUndefined();
  });

  it('a refused source stores nothing and releases the claim', async () => {
    const b = await createBrief(TENANT, orgId, 'u-1', { name: 'Seeds refused' });
    const bad = { contentBase64: Buffer.from('x').toString('base64'), contentType: 'application/x-msdownload', title: 'Bad' };
    const out = await startBriefSeedsRun(await failingDeps([]), { tenantId: TENANT, briefId: b.id, actingUserId: 'u-1', input: bad });
    expect(out).toMatchObject({ ok: false, code: 'ingest_failed' });
    const retry = await startBriefSeedsRun(await failingDeps([]), { tenantId: TENANT, briefId: b.id, actingUserId: 'u-1', input: bad });
    expect(retry, 'a refused source must not hold the dedup window').toMatchObject({ ok: false, code: 'ingest_failed' });
  });
});

describe('ADR 1272 D3 — proposals and the apply gate', () => {
  const at = (m: number): string => new Date(Date.UTC(2026, 11, 20, 10, m)).toISOString();
  const PROPOSALS = {
    personas: [
      { name: 'Owner-baker', role: 'Owner', buyerStage: 'problem_aware', painPoints: ['Uneven bakes'], objections: ['Price'], sourceDocIds: ['d-1'] },
      { name: 'Head baker', role: 'Lead', buyerStage: 'unknown_stage', painPoints: [], objections: [], sourceDocIds: [] },
      { name: '   ', role: 'Blank' },
    ],
    productSummary: 'Deck ovens for small bakeries.',
    competitors: ['OvenCo', 'BakeMax', 'ovenco'],
  };
  async function seedsRun(storage: Awaited<ReturnType<typeof openStorage>>, runId: string, briefId: string, m: number, extra: { kind?: string; tenantId?: string; workflowId?: string; outputs?: Record<string, unknown> } = {}): Promise<void> {
    await storage.insertRun({
      runId, workflowId: extra.workflowId ?? BRIEF_SEEDS_WORKFLOW_ID, tenantId: extra.tenantId ?? TENANT, status: 'completed', inputs: null,
      metadata: { campaignBrief: { briefId, kind: extra.kind ?? 'seeds' } }, configurable: {}, createdAt: at(m), updatedAt: at(m),
    });
    await storage.appendEvent({ eventId: `e-${runId}`, runId, type: 'node.completed', nodeId: 'campaign_studio_brief_seeds_extract_seeds', payload: { outputs: extra.outputs ?? { proposals: PROPOSALS, citations: [{ documentId: 'd-1', title: 'About us' }], coverage: 'ok' } }, timestamp: at(m) });
  }

  it('the last run is this brief\'s newest seeds run, with bounded proposals read from the step', async () => {
    const storage = await openStorage('memory://');
    await seedsRun(storage, 's-old', 'b-1', 1, { outputs: { proposals: { personas: [], productSummary: 'old', competitors: [] } } });
    await seedsRun(storage, 's-new', 'b-1', 2);
    await seedsRun(storage, 's-copy', 'b-1', 3, { kind: 'copy-bank' });
    await seedsRun(storage, 's-elsewhere', 'b-1', 4, { tenantId: 'tenant-other' });
    const last = await lastBriefSeedsRun(storage, TENANT, 'b-1');
    expect(last).toMatchObject({ runId: 's-new', status: 'completed' });
    expect(last!.proposals!.personas.map((p) => p.name)).toEqual(['Owner-baker', 'Head baker']);
    expect(last!.proposals!.sources).toEqual([{ documentId: 'd-1', title: 'About us' }]);
    expect(await lastBriefSeedsRun(storage, TENANT, 'b-2')).toBeNull();
  });

  it('applies only what was chosen, from the run, and binds the sources once', async () => {
    const storage = await openStorage('memory://');
    const b = await createBrief(TENANT, orgId, 'u-1', { name: 'Apply', competitors: ['OvenCo'] });
    await seedsRun(storage, 'apply-1', b.id, 5);
    const before = (await listPersonas(TENANT, orgId)).length;
    const out = await applyBriefSeeds(storage, { tenantId: TENANT, brief: b, actingUserId: 'u-1', choice: { runId: 'apply-1', version: b.version ?? 1, personas: [0, 1], productSummary: true, competitors: [0, 1, 2] } });
    expect(out.personas.map((p) => [p.name, p.orgId, p.buyerStage])).toEqual([['Owner-baker', orgId, 'problem_aware'], ['Head baker', orgId, 'problem_aware']]);
    expect((await listPersonas(TENANT, orgId)).length).toBe(before + 2);
    expect(out.brief.personaIds).toEqual(out.personas.map((p) => p.id));
    expect(out.brief.productDescription).toBe('Deck ovens for small bakeries.');
    expect(out.brief.competitors, 'merged without duplicates, any case').toEqual(['OvenCo', 'BakeMax']);
    expect(out.brief.kbCollectionId).toBe(briefSourcesCollectionId(b.id));
  });

  it('refuses a stale version, a run that is not the latest, an unknown position and an empty choice, creating nothing', async () => {
    const storage = await openStorage('memory://');
    const b = await createBrief(TENANT, orgId, 'u-1', { name: 'Apply refusals' });
    await seedsRun(storage, 'ref-1', b.id, 6);
    await seedsRun(storage, 'ref-2', b.id, 7);
    const before = (await listPersonas(TENANT, orgId)).length;
    const v = b.version ?? 1;
    const apply = (choice: Partial<{ runId: string; version: number; personas: number[]; productSummary: boolean; competitors: number[] }>) =>
      applyBriefSeeds(storage, { tenantId: TENANT, brief: b, actingUserId: 'u-1', choice: { runId: 'ref-2', version: v, personas: [], productSummary: false, competitors: [], ...choice } });
    await expect(apply({ version: v + 1, personas: [0] })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'brief_changed' } });
    await expect(apply({ runId: 'ref-1', personas: [0] })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'seeds_superseded' } });
    await expect(apply({ personas: [0, 2] })).rejects.toMatchObject({ httpStatus: 400, details: { field: 'personas' } });
    await expect(apply({ competitors: [3] })).rejects.toMatchObject({ httpStatus: 400, details: { field: 'competitors' } });
    await expect(apply({})).rejects.toMatchObject({ httpStatus: 400 });
    expect((await listPersonas(TENANT, orgId)).length).toBe(before);
    expect((await getBrief(TENANT, b.id))!.personaIds).toEqual([]);
  });

  // Review of #7232: the version was checked once, before the write, so an edit landing
  // between the check and the write was overwritten (personaIds and competitors are
  // built from the brief as first read). The write itself now names the version.
  it('refuses, and removes its personas, when the brief changes between the check and the write', async () => {
    const storage = await openStorage('memory://');
    const b = await createBrief(TENANT, orgId, 'u-1', { name: 'Apply while edited', competitors: ['Acme'] });
    await seedsRun(storage, 'race-1', b.id, 8);
    // The person's edit lands after apply read the brief (apply still holds `b`).
    await updateBrief(TENANT, b.id, { competitors: ['Acme', 'Edited in'] }, 'u-1');
    const before = (await listPersonas(TENANT, orgId)).length;
    await expect(applyBriefSeeds(storage, { tenantId: TENANT, brief: b, actingUserId: 'u-1', choice: { runId: 'race-1', version: b.version ?? 1, personas: [0], productSummary: false, competitors: [0] } }))
      .rejects.toMatchObject({ httpStatus: 409, details: { reason: 'brief_changed' } });
    expect((await getBrief(TENANT, b.id))!.competitors).toEqual(['Acme', 'Edited in']);
    expect((await listPersonas(TENANT, orgId)).length).toBe(before);
  });

  it('removes the personas it created when the brief write fails', async () => {
    const storage = await openStorage('memory://');
    const b = await createBrief(TENANT, orgId, 'u-1', { name: 'Apply then gone' });
    await seedsRun(storage, 'gone-1', b.id, 8);
    await deleteBrief(TENANT, b.id);
    const before = (await listPersonas(TENANT, orgId)).length;
    await expect(applyBriefSeeds(storage, { tenantId: TENANT, brief: b, actingUserId: 'u-1', choice: { runId: 'gone-1', version: b.version ?? 1, personas: [0, 1], productSummary: false, competitors: [] } })).rejects.toMatchObject({ httpStatus: 404 });
    expect((await listPersonas(TENANT, orgId)).length).toBe(before);
  });
});
