/**
 * UX_UPGRADE-production ROUND 2 — PROD2-B1 / PROD2-B2.
 *
 * R1 for this feature graded ONE file (the page) and declared plan generation
 * "the correct pattern [that] stays untouched". The workflow surface it excused
 * had no org authorization at all.
 *
 * `surface.ts`'s own docblock said tenant comes from the run scope and "the
 * SERVICE enforces the tenant+org key (CTI-1) — a cross-tenant id is not found".
 * That is cross-TENANT protection, and it was silently doing duty as
 * authorization. It is not the same thing: a same-tenant member of org A
 * resolves to ZERO scopes in org B, so every REST route and both chat tools
 * already refused them there — while `POST /v1/runs {orgId: "<org B>"}` reached
 * this surface with no org check, read org B's vendors into a model prompt, and
 * WROTE a plan row into org B. Run-create gates on tenant + `runs:create` and
 * nothing else, and the chain-backed workflow resolves for any tenant, so no
 * workflow authoring was needed.
 *
 * These drive the SURFACE directly — the seam the run lane actually reaches.
 * The REST routes were already correct and their tests already passed, which is
 * exactly why this went unseen.
 *
 * w32 (grade-tests):
 *  - The non-member READ refusals are DOUBLE-guarded: the ADR 0832 seam org floor
 *    (`featureSurfaces.ts` `orgFloor`, `workspace:read`) refuses a non-member before
 *    `requireScope` runs, so disabling `requireScope` alone leaves them red-proof.
 *    `requireScope` is the ONLY guard on the WRITE scope — a read-only member passes
 *    the floor — so a viewer-of-org-B savePlan case now witnesses it.
 *  - The PROD2-R4 control stubbed `callAI` → `{ content }`, but the node reads
 *    `ai.data`, so it returned `failed / generation_empty` and the control passed
 *    with nothing generated. It now returns `{ data }` and reads the plan back.
 *  - The PROD2-R1 case (never touched the route guard it named) is cut: covered by
 *    `production-route.test.ts` "an editor’s PATCH carrying priceRanges leaves the
 *    stored rates alone" + "an ADMIN can still change them" (probes
 *    w32g1-sa-updatevendor-pr / w32g1-rt-updatevendor-pr both red). The PROD2-R2
 *    currency case is cut: both legs live in `production-plan-reject-invalid.test.ts` T6.
 *  - PIC-8: the artifact must use the saved plan. The ordinary regression reads
 *    the real durable row and keeps the USD/no-ghost-vendor assertions; a separate
 *    boundary case refuses a missing save acknowledgement, and the generation
 *    fixtures are canonical-complete (ADR 0172 correction).
 */
import http from 'node:http';
import Ajv2020 from 'ajv/dist/2020.js';
import type { AiCallRequest } from '../src/executor/types.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { validateArtifact } from '../src/host/artifactTypes.js';
import { persistRunArtifact, getRunArtifact } from '../src/host/runArtifactStore.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { buildHostSurfaceBundle } from '../src/host/inMemorySurfaces.js';
import { createOrg, createMember } from '../src/host/accessControlService.js';
import { createVendor, getPlan, savePlan, transitionPlan } from '../src/features/production/productionService.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';

const TENANT = 'org:prod-authz';
const MEMBER_A = 'u-a';   // member of org A only
const MEMBER_B = 'u-b';   // member of org B, with write
const ADMIN_B = 'u-b-admin'; // org B admin — holds host:members:manage, so entitled to see rates
const VIEWER_B = 'u-b-viewer'; // org B read-only member: passes the read floor, lacks workspace:write

let server: http.Server;
let orgA: string;
let orgB: string;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', res); });
  const d = getToggleDefault('production');
  if (d) await saveConfig({ ...d, status: 'on' }, 'test');

  orgA = (await createOrg({ tenantId: TENANT, name: 'Alpha', createdBy: MEMBER_A })).orgId;
  orgB = (await createOrg({ tenantId: TENANT, name: 'Beta', createdBy: MEMBER_B })).orgId;
  await createMember({ tenantId: TENANT, orgId: orgA, subject: MEMBER_A, displayName: 'A', roles: ['editor'] });
  await createMember({ tenantId: TENANT, orgId: orgB, subject: MEMBER_B, displayName: 'B', roles: ['editor'] });
  await createMember({ tenantId: TENANT, orgId: orgB, subject: ADMIN_B, displayName: 'BA', roles: ['admin'] });
  await createMember({ tenantId: TENANT, orgId: orgB, subject: VIEWER_B, displayName: 'BV', roles: ['viewer'] });

  // Org B holds a vendor whose NAME and rates are org-B business data.
  await createVendor({
    tenantId: TENANT, orgId: orgB, name: 'Beta Secret Studio', type: 'agency',
    contractStatus: 'preferred', createdBy: MEMBER_B,
    capabilities: [{ name: 'Landing page design', category: 'design', qualityRating: 5 }],
    priceRanges: [{ capability: 'Landing page design', min: 4000, max: 9000, unit: 'per-project' }],
  });
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** The surface as a run owned by `actingUserId` would see it. */
const surfaceFor = (actingUserId?: string) =>
  buildHostSurfaceBundle({ tenantId: TENANT, ...(actingUserId ? { actingUserId } : {}), runId: 'run-1' })
    .features.production as Record<string, (a: Record<string, unknown>) => Promise<Record<string, unknown>>>;

describe('PROD2-B1 — the run lane enforces the run owner’s org RBAC', () => {
  it('refuses a same-tenant NON-MEMBER of the target org on every read', async () => {
    const s = surfaceFor(MEMBER_A);
    for (const [verb, args] of [
      ['buildContext', { orgId: orgB, channels: ['landing_page'] }],
      ['listVendors', { orgId: orgB }],
      ['getVendor', { orgId: orgB, vendorId: 'v-1' }],
      ['listPlans', { orgId: orgB }],
      ['getPlan', { orgId: orgB, planId: 'p-1' }],
    ] as const) {
      await expect(s[verb]!(args as Record<string, unknown>), `${verb} must refuse a non-member`)
        .rejects.toMatchObject({ code: 'forbidden_scope' });
    }
  });

  it('refuses the WRITE — a plan can no longer be planted in another org', async () => {
    // The sharpest half: `savePlan` wrote a row into org B that every org-B
    // member then saw at /production?tab=plans, with attacker-influenced
    // summary and rationale text.
    const s = surfaceFor(MEMBER_A);
    await expect(s.savePlan!({
      orgId: orgB, strategySummary: 'planted', recommendations: [], totalBudget: {}, timeline: {},
    })).rejects.toMatchObject({ code: 'forbidden_scope' });
  });

  it('refuses a READ-ONLY member of the target org the WRITE (savePlan needs workspace:write)', async () => {
    // The seam's org floor asks only `workspace:read`, so a viewer passes it —
    // `requireScope(…, 'workspace:write')` is the one guard on this leg.
    const s = surfaceFor(VIEWER_B);
    const vendors = await s.listVendors!({ orgId: orgB });
    expect((vendors.vendors as Array<{ name: string }>).map((v) => v.name), 'the viewer may read').toContain('Beta Secret Studio');
    await expect(s.savePlan!({ orgId: orgB, strategySummary: 'viewer plan', recommendations: [] }))
      .rejects.toMatchObject({ code: 'forbidden_scope', message: expect.stringContaining('workspace:write') });
  });

  it('refuses a SYSTEM run with no acting user (fail-closed)', async () => {
    const s = surfaceFor(undefined);
    await expect(s.listVendors!({ orgId: orgB }))
      .rejects.toMatchObject({ code: 'forbidden_scope', message: expect.stringMatching(/acting user/) });
  });

  it('ALLOWS a real member of that org (the negative control)', async () => {
    // Without this, "refuses everything" would pass while breaking the feature.
    const s = surfaceFor(MEMBER_B);
    const out = await s.listVendors!({ orgId: orgB });
    expect((out.vendors as Array<{ name: string }>).map((v) => v.name)).toContain('Beta Secret Studio');
    const saved = await s.savePlan!({ orgId: orgB, strategySummary: 'member plan', recommendations: [] });
    const planId = (saved.plan as { planId: string }).planId;
    const plans = await s.listPlans!({ orgId: orgB });
    expect((plans.plans as Array<{ planId: string }>).map((p) => p.planId), 'the member\'s write is readable back').toContain(planId);
  });
});

describe('PROD2-B2 — the budget the model is asked to ground has rates to ground on', () => {
  it('puts entitled price ranges into the prompt context', async () => {
    // The node's prompt says "recommend … with a budget estimate" and "Ground
    // every recommendation in the provided context" — and the context carried
    // no pricing at all, because `rankVendor` never read `priceRanges`. Every
    // min/max the model emitted was invented, then sanitised, AJV-validated,
    // persisted and rendered as a plain number range.
    const s = surfaceFor(ADMIN_B);
    const ctx = await s.buildContext!({ orgId: orgB, channels: ['landing_page'] });
    expect(String(ctx.vendorSectionPriced)).toContain('Beta Secret Studio');
    expect(String(ctx.vendorSectionPriced), 'the rates must reach the prompt').toContain('4000-9000');
    // PROD2-R3 — and NOT the recordable projection, which a node echoes into
    // the tenant-scoped run event log where any viewer could read it back.
    expect(String(ctx.vendorSection), 'the recordable section stays priceless').not.toContain('4000-9000');
  });

  it('withholds them from a caller who may not see pricing (the control)', async () => {
    // Entitlement is the SAME predicate the REST face and the chat tool use
    // (`canSeeVendorPricing` → `host:members:manage`). An `editor` sees the
    // vendor and NOT the rate — and the line says nothing at all rather than
    // "no pricing on file", because claiming a vendor has no rates when it has
    // rates you may not see would be a different lie.
    const s = surfaceFor(MEMBER_B);
    const ctx = await s.buildContext!({ orgId: orgB, channels: ['landing_page'] });
    for (const section of [String(ctx.vendorSection), String(ctx.vendorSectionPriced)]) {
      expect(section, 'the vendor is still ranked').toContain('Beta Secret Studio');
      expect(section, 'the rate is withheld').not.toContain('4000-9000');
      expect(section).not.toContain('no pricing on file');
    }
  });
});

describe('PROD2-R4 — a system run SKIPS honestly instead of failing the spine', () => {
  it('plan-generate returns skipped:true when the surface refuses for want of an acting user', async () => {
    // PROD2-B1 made the surface fail-closed for runs with no acting user, and
    // `planGenerate`'s buildContext call sits OUTSIDE its try/catch — so an
    // inbound webhook (a genuine system run) would have thrown and failed the
    // node, taking the campaign spine down with it. That is exactly the failure
    // the node's own "ADR 0356 P1 — spine-slottable: SKIP honestly instead of
    // failing the whole campaign run" note exists to prevent; the new gate
    // recreated it, with no reason surfaced to the operator.
    const pack = await import('../../../packs/feature.production.nodes/index.mjs') as {
      planGenerate: (c: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: unknown }>;
    };
    const features = buildHostSurfaceBundle({ tenantId: TENANT, runId: 'run-sys' }).features;
    const out = await pack.planGenerate({
      inputs: { orgId: orgB, channels: ['landing_page'] },
      features,
      callAI: async () => ({ content: '{}' }),
    });
    expect(out.status, 'the run must not fail').toBe('success');
    expect(out.outputs?.skipped).toBe(true);
    expect(String(out.outputs?.reason), 'the reason names the real cause').toMatch(/acting user/i);
  });

  it('…and a run WITH an entitled acting user still generates (the control)', async () => {
    // Without this, "skips" is satisfied by a node that never does anything.
    const pack = await import('../../../packs/feature.production.nodes/index.mjs') as {
      planGenerate: (c: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: unknown }>;
    };
    const features = buildHostSurfaceBundle({ tenantId: TENANT, actingUserId: ADMIN_B, runId: 'run-ok' }).features;
    const out = await pack.planGenerate({
      inputs: { orgId: orgB, channels: ['landing_page'] },
      features,
      // The node reads `ai.data` (the schema-constrained object), not `content`.
      callAI: async () => ({ data: { strategySummary: 'entitled plan', recommendations: [] } }),
    });
    expect(out.status, JSON.stringify(out.error ?? null)).toBe('success');
    expect(out.outputs?.skipped, 'an entitled run is not skipped').toBeUndefined();
    const planId = (out.outputs?.plan as { planId?: string } | undefined)?.planId;
    expect(planId, 'the node generated a plan').toBeTruthy();
    expect((await getPlan(TENANT, orgB, planId!))?.strategySummary, 'and it was persisted').toBe('entitled plan');
  });

  it('PIC-8: the production.plan ARTIFACT carries the CLEANED plan, not the raw model output', async () => {
    const pack = await import('../../../packs/feature.production.nodes/index.mjs') as {
      planGenerate: (c: unknown) => Promise<{ status: string; outputs?: Record<string, unknown> }>;
    };
    const features = buildHostSurfaceBundle({ tenantId: TENANT, actingUserId: ADMIN_B, runId: 'run-art' }).features;
    const out = await pack.planGenerate({
      inputs: { orgId: orgB, channels: ['landing_page'] },
      features,
      callAI: async () => ({
        data: {
          strategySummary: 'artifact plan',
          totalBudget: { min: 1, max: 2, currency: 'dollars' },
          timeline: { milestones: [{ date: 'Week 1', deliverable: 'Review video' }] },
          capabilityAssessment: { strengths: [], gaps: ['video'], overallRecommendation: 'Review agency work.', confidence: 0.5 },
          recommendations: [{
            assetType: 'video', executionRoute: 'agency', rationale: 'r', timelineEstimate: 'Week 1',
            budget: { min: 1, max: 2, currency: 'dollars' },
            matchingVendors: [{ vendorId: 'vnd:ghost-artifact', name: 'Ghost Co', type: 'agency', matchReason: 'hallucinated' }],
          }],
        },
      }),
    });
    expect(out.status).toBe('success');
    const planId = (out.outputs?.plan as { planId?: string } | undefined)?.planId;
    expect(planId, 'successful generation acknowledges an actual saved plan').toBeTruthy();
    if (!planId) throw new Error('The generated plan has no saved id.');
    const persisted = await getPlan(TENANT, orgB, planId);
    expect(persisted, 'read the durable plan, not a copied model fixture').not.toBeNull();
    if (!persisted) throw new Error('The acknowledged plan was not persisted.');
    const artifact = out.outputs?.artifact as { payload: { recommendations: Array<{ budget?: { currency?: string }; matchingVendors?: unknown[] }> } };
    const rec = artifact.payload.recommendations[0]!;
    expect(rec.budget?.currency, 'PROD2-R2 — the renderer gets an ISO code').toBe('USD');
    expect(rec.matchingVendors ?? [], 'PIC-1 — the ghost vendor never reaches the artifact').toEqual([]);
    expect(artifact.payload, 'all artifact content comes from the actual saved record').toEqual({
      strategySummary: persisted.strategySummary,
      recommendations: persisted.recommendations,
      totalBudget: persisted.totalBudget,
      timeline: persisted.timeline,
      capabilityAssessment: persisted.capabilityAssessment,
    });
  });

  it('PIC-8: no artifact is reported when savePlan returns no saved-plan acknowledgement', async () => {
    const pack = await import('../../../packs/feature.production.nodes/index.mjs') as {
      planGenerate: (c: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code?: string } }>;
    };
    const features = buildHostSurfaceBundle({ tenantId: TENANT, actingUserId: ADMIN_B, runId: 'run-art-ack' }).features;
    let saveInput: unknown;
    const out = await pack.planGenerate({
      inputs: { orgId: orgB, channels: ['landing_page'] },
      features: {
        ...features,
        production: {
          ...features.production,
          savePlan: async (args: unknown) => { saveInput = args; return {}; },
        },
      },
      callAI: async () => ({ data: { strategySummary: 'ack guard plan', recommendations: [] } }),
    });
    expect(saveInput, 'valid generation reached the save boundary').toMatchObject({ strategySummary: 'ack guard plan', recommendations: [] });
    expect(out.status).toBe('failed');
    expect(out.error?.code).toBe('plan_invalid');
    expect(out.outputs).toBeUndefined();
  });
});


const ACTUAL_1415_NODE_PAYLOAD = {
  "timeline": {
    "phases": [
      {
        "phase": "Strategy & briefs",
        "route": "agency",
        "weeks": "1–2"
      },
      {
        "phase": "Landing page",
        "route": "agency",
        "weeks": "3–6"
      },
      {
        "phase": "Ad variants",
        "route": "agency",
        "weeks": "3–5"
      },
      {
        "phase": "Email sequence",
        "route": "contractor",
        "weeks": "3–5"
      },
      {
        "phase": "Social posts",
        "route": "contractor",
        "weeks": "4–6"
      }
    ],
    "criticalPath": "Agency sourcing → creative briefs → landing page build/QA",
    "sourcingPhase": "Weeks -2 to 0: RFP to 2–3 agencies; shortlist freelance email copywriter and social content creator",
    "totalDuration": "About 6 weeks of production plus 1–2 weeks of vendor sourcing (7–8 weeks end to end)"
  },
  "totalBudget": {
    "low": 19500,
    "high": 49000,
    "notes": "Estimates only. No vendors are on file, so final figures depend on sourcing and quotes. Media spend, video, photography and audio are excluded.",
    "split": {
      "agency": {
        "low": 15000,
        "high": 38000
      },
      "contractor": {
        "low": 4500,
        "high": 11000
      }
    },
    "currency": "USD",
    "withContingency": {
      "low": 21500,
      "high": 56000
    },
    "contingencyRecommended": "10–15% for revisions and scope changes"
  },
  "recommendations": [
    {
      "budget": {
        "low": 3000,
        "high": 8000,
        "basis": "Agency strategy sprint and 5 channel briefs; market estimate, no vendor quote available",
        "currency": "USD"
      },
      "assetType": "creative_briefs",
      "rationale": "Strategy and writing are both coverage gaps, and every other asset depends on these briefs. An agency with in-house strategy and copy capacity can deliver a coherent foundation quickly. Using the same agency for the landing page and ads avoids a costly handoff. There is no internal team, so internal and hybrid routes are not viable.",
      "executionRoute": "agency",
      "assetDescription": "Campaign strategy and creative briefs: positioning, messaging pillars, audience, tone, and a per-channel brief for landing page, ads, email and social. These are the foundation for every other asset.",
      "timelineEstimate": "1.5–2 weeks after agency onboarding (production weeks 1–2)"
    },
    {
      "budget": {
        "low": 8000,
        "high": 20000,
        "basis": "Single campaign page incl. design, copy, build, QA; range depends on CMS/custom build and integrations",
        "currency": "USD"
      },
      "assetType": "landing_page",
      "rationale": "This page needs design, development and writing together, and all three are gaps. One agency delivering all three avoids coordinating several freelancers with no internal project manager or developer to integrate the work. Reusing the briefing agency keeps messaging aligned.",
      "executionRoute": "agency",
      "assetDescription": "Campaign landing page: copy, UX/visual design, responsive build, form/CTA integration and basic analytics tagging.",
      "timelineEstimate": "3–4 weeks (production weeks 3–6)"
    },
    {
      "budget": {
        "low": 4000,
        "high": 10000,
        "basis": "Static variants plus copy permutations; excludes video/motion and media spend",
        "currency": "USD"
      },
      "assetType": "ad_variants",
      "rationale": "Design and writing are gaps, and ad visuals must match the landing page. Producing them with the same agency guarantees visual and message consistency between ad and landing page, which supports conversion rates. Video is a gap and is excluded; motion variants can be added later if needed.",
      "executionRoute": "agency",
      "assetDescription": "Paid ad creative set: approx. 10–20 static variants across 2–3 concepts, sized for primary paid platforms, with headline/body copy variations for testing.",
      "timelineEstimate": "2–3 weeks, running in parallel with the landing page (production weeks 3–5)"
    },
    {
      "budget": {
        "low": 2000,
        "high": 5000,
        "basis": "Freelance copywriter for 5–7 emails plus light template design; market estimate",
        "currency": "USD"
      },
      "assetType": "email_sequence",
      "rationale": "Writing is a gap, but this is well-scoped work that a freelance email copywriter can execute from the agency brief. That is cheaper than agency rates. Template design can come from a freelance designer or from the agency's landing page visual system. An internal owner is still needed for ESP setup and approvals.",
      "executionRoute": "contractor",
      "assetDescription": "Nurture/conversion email sequence of approx. 5–7 emails: copy, subject-line variants, and a reusable branded template for the ESP.",
      "timelineEstimate": "2–3 weeks once briefs are approved (production weeks 3–5)"
    },
    {
      "budget": {
        "low": 2500,
        "high": 6000,
        "basis": "Batch of 20–30 static posts with captions; excludes community management and paid boosting",
        "currency": "USD"
      },
      "assetType": "social_posts",
      "rationale": "Social media, design and writing are gaps. This is high-volume, template-driven work that suits a freelance social content creator or a freelance copywriter and designer pair working from the brief and the ad creative system. That costs less than agency rates. Video and photography are gaps, so the batch uses static graphics and stock imagery.",
      "executionRoute": "contractor",
      "assetDescription": "Organic social content batch: approx. 20–30 posts with captions and static graphics across primary platforms, aligned to campaign launch.",
      "timelineEstimate": "2–3 weeks, starting after ad concepts are set (production weeks 4–6)"
    }
  ],
  "strategySummary": "There is no internal capability and no vendor on file for any enabled channel. Every needed discipline is an open gap: design, development, writing, strategy, social-media, video, photography and audio. Because nothing exists to build on, the plan relies entirely on outside partners, sourced in two tiers.\n\n1. **One full-service agency** covers the strategy-heavy, integrated work: creative briefs, the landing page and ad variants. One agency closes the strategy, design, development and writing gaps together and keeps messaging consistent from the start.\n2. **Freelance contractors** cover the more modular, repeatable work: the email sequence and social posts. They work from the agency's briefs to keep costs down.\n\nNo internal or hybrid routes are recommended because there is no internal team to split work with. However, someone internal must own approvals, brand decisions and vendor coordination. Video, photography and audio stay out of scope; use stock assets or agency-sourced imagery unless they become required. Since no vendors are on file, the plan adds 1–2 weeks of sourcing before production. All budget figures are market-rate estimates, not quotes.",
  "capabilityAssessment": {
    "gaps": [
      "design",
      "development",
      "writing",
      "strategy",
      "social-media",
      "video",
      "photography",
      "audio"
    ],
    "risks": [
      "No internal owner currently identified for approvals, brand decisions and vendor coordination; one is required to avoid delays",
      "Vendor sourcing from scratch adds lead time and quality uncertainty",
      "Contractor output depends on brief quality; a dependency on agency deliverables"
    ],
    "gapsDeferred": {
      "audio": "Not required for the enabled channels.",
      "video": "Excluded; use static creative. Add an agency or contractor video scope if motion ads or social video are required.",
      "photography": "Use stock or agency-licensed imagery; commission a shoot only if brand-specific imagery is essential."
    },
    "vendorCoverage": "None. No external vendors are on file.",
    "recommendations": [
      "Assign an internal project owner before sourcing begins",
      "Use the agency's brief and visual system as the single source of truth for contractors",
      "Once quality is proven, add the selected agency and contractors to the vendor roster to close future gaps"
    ],
    "internalCoverage": "None. No internal team members match the enabled channels.",
    "gapsAddressedByPlan": [
      "strategy",
      "design",
      "development",
      "writing",
      "social-media"
    ]
  }
};
function object1423(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('fixture expected an object');
  return value as Record<string, unknown>;
}
function repaired1423() {
  return {
    ...ACTUAL_1415_NODE_PAYLOAD,
    recommendations: ACTUAL_1415_NODE_PAYLOAD.recommendations.map((rec) => ({ ...rec,
      budget: { min: rec.budget.low, max: rec.budget.high, currency: 'USD' },
    })),
    totalBudget: { min: 19500, max: 49000, currency: 'USD' },
    timeline: { milestones: [{ date: 'Week 1', deliverable: 'Approve creative briefs' }, { date: 'Week 6', deliverable: 'Review channel assets' }] },
    capabilityAssessment: { strengths: [], gaps: ['design', 'writing'], overallRecommendation: 'Source an agency and contractors.', confidence: 0.5 },
  };
}
async function generate1423(runId: string, callAI: (request: AiCallRequest) => Promise<{ data: unknown }>, actor = ADMIN_B) {
  const pack = await import('../../../packs/feature.production.nodes/index.mjs') as {
    planGenerate: (ctx: unknown) => Promise<{ status: string; outputs?: Record<string, unknown>; error?: { code?: string } }>;
  };
  return pack.planGenerate({ runId, inputs: { orgId: orgB, channels: ['landing_page'] },
    features: buildHostSurfaceBundle({ tenantId: TENANT, actingUserId: actor, runId }).features, callAI });
}
function content1423(plan: Record<string, unknown>) {
  return { strategySummary: plan.strategySummary, recommendations: plan.recommendations,
    totalBudget: plan.totalBudget, timeline: plan.timeline, capabilityAssessment: plan.capabilityAssessment };
}

describe('1415 — real node/store/canonical artifact contract', () => {
  it('repairs the actual malformed response once, then preserves the canonical range in store and artifact', async () => {
    const requests: AiCallRequest[] = [];
    const runId = 'qa-1423-actual-repair';
    const out = await generate1423(runId, async (request) => {
      requests.push(request);
      return { data: requests.length === 1 ? ACTUAL_1415_NODE_PAYLOAD : repaired1423() };
    });
    expect(out.status).toBe('success');
    expect(requests).toHaveLength(2);
    expect(requests[1]!.responseSchema).toBe(requests[0]!.responseSchema);
    expect(requests[1]!.messages.at(-1)?.content).toContain('totalBudget');
    const validate = new Ajv2020({ strict: false }).compile(object1423(requests[0]!.responseSchema));
    expect(validate(ACTUAL_1415_NODE_PAYLOAD), JSON.stringify(validate.errors)).toBe(false);
    expect(validate(repaired1423()), JSON.stringify(validate.errors)).toBe(true);
    const saved = await getPlan(TENANT, orgB, `pln:run:${runId}`);
    expect(saved?.totalBudget).toEqual({ min: 19500, max: 49000, currency: 'USD' });
    expect(saved?.recommendations.map((rec) => rec.budget)).toEqual([
      { min: 3000, max: 8000, currency: 'USD' }, { min: 8000, max: 20000, currency: 'USD' },
      { min: 4000, max: 10000, currency: 'USD' }, { min: 2000, max: 5000, currency: 'USD' }, { min: 2500, max: 6000, currency: 'USD' },
    ]);
    const projected = object1423(out.outputs?.plan);
    const payload = object1423(object1423(out.outputs?.artifact).payload);
    expect(payload).toEqual(content1423(projected));
    expect(payload).toEqual(content1423(object1423(saved)));
    expect(projected).not.toHaveProperty('tenantId');
    expect(payload).not.toHaveProperty('tenantId');
    expect(validateArtifact('production.plan', payload)).toMatchObject({ registered: true, valid: true });
    // Real artifact writer/reader. This isolated synthetic run has no client
    // stamp, so this proves typed content/idempotency, not client-binding policy.
    const artifact = await persistRunArtifact({ tenantId: TENANT, runId, nodeId: 'plan', role: 'deliverable', output: out.outputs, now: '2026-11-10T00:00:00.000Z' });
    expect(artifact).not.toBeNull();
    const stored = await getRunArtifact(`${runId}:plan`);
    expect(stored?.artifactTypeId).toBe('production.plan');
    expect(JSON.parse(stored!.content)).toEqual(payload);
    const retry = await persistRunArtifact({ tenantId: TENANT, runId, nodeId: 'plan', role: 'deliverable', output: out.outputs, now: '2026-11-10T00:00:01.000Z' });
    expect(retry).toEqual(artifact);
  });

  it('fails two malformed responses with no plan and no artifact instead of silently persisting zeros', async () => {
    let calls = 0;
    const runId = 'qa-1423-invalid';
    const out = await generate1423(runId, async () => { calls += 1; return { data: ACTUAL_1415_NODE_PAYLOAD }; });
    expect(calls).toBe(2);
    expect(out.status).toBe('failed');
    expect(out.error?.code).toBe('plan_invalid');
    expect(out.outputs).toBeUndefined();
    expect(await getPlan(TENANT, orgB, `pln:run:${runId}`)).toBeNull();
  });

  it('repairs only a durable content-rule refusal, using the same single repair budget', async () => {
    let calls = 0;
    const runId = 'qa-1423-durable-rule';
    const canonical = repaired1423();
    const out = await generate1423(runId, async () => {
      calls += 1;
      return { data: calls === 1 ? { ...canonical, totalBudget: { ...canonical.totalBudget, low: 19500 } } : canonical };
    });
    expect(calls).toBe(2);
    expect(out.status).toBe('success');
    expect((await getPlan(TENANT, orgB, `pln:run:${runId}`))?.totalBudget).toEqual(canonical.totalBudget);
  });

  it('does not turn a real write-scope refusal into a model retry', async () => {
    let calls = 0;
    const runId = 'qa-1423-viewer';
    const out = await generate1423(runId, async () => { calls += 1; return { data: repaired1423() }; }, VIEWER_B);
    expect(calls).toBe(1);
    expect(out.status).toBe('failed');
    expect(await getPlan(TENANT, orgB, `pln:run:${runId}`)).toBeNull();
  });

  it('keeps finite explicit zero estimates and same-run plan identity through the real node', async () => {
    const runId = 'qa-1423-zero'; const canonical = repaired1423();
    const data = { ...canonical, totalBudget: { min: 0, max: 0, currency: 'USD' },
      recommendations: canonical.recommendations.map((r) => ({ ...r, budget: { min: 0, max: 0, currency: 'USD' } })) };
    const first = await generate1423(runId, async () => ({ data }));
    const second = await generate1423(runId, async () => ({ data }));
    expect(first.status).toBe('success'); expect(second.status).toBe('success');
    const a = object1423(first.outputs?.plan); const b = object1423(second.outputs?.plan);
    expect(a.planId).toBe(`pln:run:${runId}`); expect(b.planId).toBe(a.planId);
    expect((await getPlan(TENANT, orgB, `pln:run:${runId}`))?.totalBudget).toEqual({ min: 0, max: 0, currency: 'USD' });
    expect(object1423(first.outputs?.artifact).payload).toEqual(content1423(a));
  });
});


it('1423: an actual plan-row storage error does not consume a model repair', async () => {
  const runId = 'qa-1423-storage'; const storage = hostExtStorage();
  // Plan rows are written atomically (2f671a0912): compareAndSwap / putIfAbsent both go
  // through kvCompareAndSwap, so that is where the storage failure is injected.
  const cas = storage.kvCompareAndSwap.bind(storage); let writes = 0; let calls = 0;
  const spy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (key, ...rest) => {
    if (key === `hostext:production:plan:pln:run:${runId}`) { writes += 1; throw new Error('owned fixture plan-row failure'); }
    return cas(key, ...rest);
  });
  try {
    const out = await generate1423(runId, async () => { calls += 1; return { data: repaired1423() }; });
    expect(writes).toBe(1); expect(calls).toBe(1); expect(out.status).toBe('failed');
  } finally { spy.mockRestore(); }
  expect(await getPlan(TENANT, orgB, `pln:run:${runId}`)).toBeNull();
  // An earlier index-marker write may exist: no rollback/zero-side-effect claim.
});

it('1423: an approved-content conflict is not a content-repair invitation', async () => {
  const runId = 'qa-1423-approved'; const data = repaired1423();
  const saved = await savePlan({ tenantId: TENANT, orgId: orgB, planId: `pln:run:${runId}`, ...data });
  await transitionPlan(TENANT, orgB, saved.planId, 'approved', ADMIN_B);
  const before = await getPlan(TENANT, orgB, saved.planId); let calls = 0;
  const out = await generate1423(runId, async () => { calls += 1; return { data: { ...data, strategySummary: 'Unapproved replacement' } }; });
  expect(calls).toBe(1); expect(out.status).toBe('failed');
  expect(await getPlan(TENANT, orgB, saved.planId)).toEqual(before);
});

it('1423: a provider exception fails directly rather than taking a feature repair turn', async () => {
  const runId = 'qa-1423-provider'; let calls = 0;
  const out = await generate1423(runId, async () => { calls += 1; throw new Error('owned fixture provider failure'); });
  expect(calls).toBe(1); expect(out.status).toBe('failed'); expect(out.error?.code).toBe('generation_failed');
  expect(await getPlan(TENANT, orgB, `pln:run:${runId}`)).toBeNull();
});


it.each(['totalBudget', 'timeline', 'capabilityAssessment', 'recommendationBudget', 'timelineEstimate', 'unknownTop'] as const)(
  '1423: generation independently refuses incomplete/unknown %s before the first save', async (field) => {
    const runId = `qa-1423-missing-${field}`; const data = object1423(JSON.parse(JSON.stringify(repaired1423())));
    if (field === 'recommendationBudget' || field === 'timelineEstimate') {
      if (!Array.isArray(data.recommendations)) throw new Error('fixture expected recommendations');
      delete object1423(data.recommendations[0])[field === 'recommendationBudget' ? 'budget' : 'timelineEstimate'];
    } else if (field === 'unknownTop') data.unknownProjection = 'must not disappear';
    else delete data[field];
    let calls = 0;
    const out = await generate1423(runId, async () => {
      calls += 1;
      if (calls === 2) expect(await getPlan(TENANT, orgB, `pln:run:${runId}`), 'no incomplete first candidate was written').toBeNull();
      return { data: calls === 1 ? data : repaired1423() };
    });
    expect(calls).toBe(2); expect(out.status).toBe('success');
    expect((await getPlan(TENANT, orgB, `pln:run:${runId}`))?.totalBudget).toEqual({ min: 19500, max: 49000, currency: 'USD' });
  },
);
