/**
 * PIC-2 — the durable ProductionPlan write must REJECT semantically-invalid model
 * output with a typed failure, never coerce-and-succeed (the non-negotiable
 * "invalid model output is a typed failure, never success-with-empty").
 *
 * Proved by probe P2: `cleanRecommendations` returned `[]` for a non-array
 * `recommendations` (succeed-with-empty), and coerced an unknown `executionRoute`
 * to 'internal' (P3, silent semantic corruption) — both persisted a durable row.
 *
 * The reject boundary is SEMANTIC (keyed on the SSoT enum constants + structure),
 * NOT cosmetic: length caps, currency ISO-normalisation (PROD2-R2), numeric
 * clamping and array truncation still COERCE; only structural/enum violations that
 * change a plan's MEANING become a typed `OpenwopError('validation_error')` that
 * blocks `plans.put`. A legitimately-sparse-but-well-formed plan (empty
 * recommendations, absent optionals) still persists.
 *
 * w32 (grade-tests) — each rejection now asserts the typed 422 AND which rule
 * fired (`details.errors`), so a refusal from a different guard cannot stand in
 * for the one a case names; T6 also carries the PROD2-R2 upper-casing leg that
 * used to live in `production-surface-authz.test.ts`.
 */

/** The typed PIC-2 refusal, naming the rule that fired. */
const rejected = (rule: string) => ({
  code: 'validation_error',
  httpStatus: 422,
  details: { errors: [expect.stringContaining(rule)] },
});
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { savePlan, listPlans, getPlan, __resetProduction } from '../src/features/production/productionService.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';

const TENANT = 'user:pic2-tenant';
const ORG = 'org-pic2';

beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
});
beforeEach(async () => {
  await __resetProduction();
});
afterEach(async () => {
  await __resetProduction();
});

/** Count plan rows visible to the tenant/org (proves nothing was persisted). */
async function planCount(): Promise<number> {
  return (await listPlans(TENANT, ORG)).length;
}

describe('PIC-2 — savePlan rejects semantically-invalid model output (typed failure, no durable write)', () => {
  it('T1 — non-array `recommendations` is a typed failure, NOT succeed-with-empty (P2)', async () => {
    await expect(
      savePlan({ tenantId: TENANT, orgId: ORG, strategySummary: 'a strategy', recommendations: 'not-an-array' }),
    ).rejects.toMatchObject(rejected('recommendations must be an array'));
    expect(await planCount(), 'a rejected plan must leave NO durable row').toBe(0);
  });

  it('T2 — an unknown `executionRoute` is rejected, NOT silently coerced to internal (P3)', async () => {
    await expect(
      savePlan({
        tenantId: TENANT,
        orgId: ORG,
        strategySummary: 'a strategy',
        recommendations: [{ assetType: 'video', executionRoute: 'martian', rationale: 'because' }],
      }),
    ).rejects.toMatchObject(rejected("executionRoute 'martian'"));
    expect(await planCount()).toBe(0);
  });

  it('T3 — a non-object recommendation entry is rejected, NOT fabricated into a placeholder rec', async () => {
    // `[42]` / `[null]` would otherwise become a full `asset / internal / $0` rec.
    await expect(
      savePlan({ tenantId: TENANT, orgId: ORG, strategySummary: 'a strategy', recommendations: [42] }),
    ).rejects.toMatchObject(rejected('recommendations[0] must be an object'));
    expect(await planCount()).toBe(0);
  });

  it('T3b — a hallucinated matchingVendor with a bad `type` is DROPPED (PIC-1), NOT a whole-plan rejection', async () => {
    // A rec is otherwise valid; its matchingVendor has an unknown type. The gate
    // does not hard-fail the plan on it (PIC-1 owns the vendor-hallucination path);
    // the plan persists (with the vendor dropped for want of a directory entry).
    const plan = await savePlan({
      tenantId: TENANT,
      orgId: ORG,
      strategySummary: 'a strategy',
      recommendations: [
        { assetType: 'video', executionRoute: 'agency', rationale: 'because', matchingVendors: [{ vendorId: 'ghost', name: 'Nope', type: 'wizard' }] },
      ],
    });
    expect(plan.recommendations).toHaveLength(1);
    expect(plan.recommendations[0]!.matchingVendors ?? [], 'the hallucinated vendor is dropped').toEqual([]);
    expect(await planCount()).toBe(1);
  });

  it('T4 — a blank strategySummary is rejected (the one required content field)', async () => {
    await expect(
      savePlan({ tenantId: TENANT, orgId: ORG, strategySummary: '   ', recommendations: [] }),
    ).rejects.toMatchObject(rejected('strategySummary is required'));
    expect(await planCount()).toBe(0);
  });

  it('T5 — a legitimately-sparse plan (valid summary, EMPTY recommendations) still PERSISTS (no over-rejection)', async () => {
    const plan = await savePlan({ tenantId: TENANT, orgId: ORG, strategySummary: 'early-stage strategy', recommendations: [] });
    expect(plan.recommendations).toEqual([]);
    expect(await planCount()).toBe(1);
  });

  it('T6 — a fully valid plan persists, and cosmetic values are still COERCED not rejected (PROD2-R2 intact)', async () => {
    const plan = await savePlan({
      tenantId: TENANT,
      orgId: ORG,
      strategySummary: 'x',
      recommendations: [
        { assetType: 'landing', executionRoute: 'agency', rationale: 'r', budget: { min: 1, max: 2, currency: 'dollars' } },
        { assetType: 'video', executionRoute: 'internal', rationale: 'r', budget: { min: 1, max: 2, currency: 'eur' } },
      ],
    });
    // currency 'dollars' is COSMETIC → normalised to USD + persisted (not rejected).
    expect(plan.recommendations[0]!.budget.currency).toBe('USD');
    // …and a real ISO code is kept, upper-cased (PROD2-R2 — `Intl.NumberFormat` needs it).
    expect(plan.recommendations[1]!.budget.currency).toBe('EUR');
    expect(await planCount()).toBe(1);
  });
});


// Exact 1415 artifact payload, identity-free content only. Its low/high and
// phased timeline were accepted then fabricated into zero/empty stored fields.
const ACTUAL_1415_PAYLOAD = {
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
const canonical1423 = {
  tenantId: TENANT, orgId: ORG, strategySummary: 'Use external production estimates.',
  recommendations: [{ assetType: 'landing', executionRoute: 'agency', rationale: 'No internal team', budget: { min: 100, max: 200, currency: 'USD' } }],
  totalBudget: { min: 100, max: 200, currency: 'USD' },
  timeline: { milestones: [{ date: 'Week 1', deliverable: 'Review draft' }] },
  capabilityAssessment: { strengths: [], gaps: ['design'], overallRecommendation: 'Source an agency.', confidence: 0.5 },
};

describe('1415 — supplied estimates are validated before canonical cleaning/write', () => {
  it('rejects the actual low/high/phases payload rather than storing six zero budgets', async () => {
    await expect(savePlan({ tenantId: TENANT, orgId: ORG, ...ACTUAL_1415_PAYLOAD }))
      .rejects.toMatchObject({ code: 'validation_error', httpStatus: 422,
        details: { reason: 'production_plan_content_invalid', errors: expect.arrayContaining([
          expect.stringContaining('totalBudget'), expect.stringContaining('recommendations[0].budget'),
        ]) } });
    expect(await planCount()).toBe(0);
  });

  // Rescue (2026-12-01): the reported error list is capped at 10 (PIC-2), and this payload's
  // budget errors fill it first, so the timeline/assessment shapes are proven separately.
  it('rejects the actual low/high/phases timeline and assessment shapes when budgets are valid', async () => {
    const validBudget = { min: 0, max: 0, currency: 'USD' };
    const recommendations = (ACTUAL_1415_PAYLOAD as { recommendations: Array<Record<string, unknown>> }).recommendations
      .map((r) => ({ ...r, budget: validBudget }));
    await expect(savePlan({ tenantId: TENANT, orgId: ORG, ...ACTUAL_1415_PAYLOAD, totalBudget: validBudget, recommendations }))
      .rejects.toMatchObject({ code: 'validation_error', httpStatus: 422,
        details: { reason: 'production_plan_content_invalid', errors: expect.arrayContaining([
          expect.stringContaining('timeline'), expect.stringContaining('capabilityAssessment'),
        ]) } });
    expect(await planCount()).toBe(0);
  });

  it.each([
    [{ totalBudget: { low: 100, high: 200, currency: 'USD' } }, 'totalBudget'],
    [{ totalBudget: { min: '100', max: 200, currency: 'USD' } }, 'totalBudget'],
    [{ totalBudget: { min: -1, max: 200, currency: 'USD' } }, 'totalBudget'],
    [{ totalBudget: { min: 100, max: Number.POSITIVE_INFINITY, currency: 'USD' } }, 'totalBudget'],
    [{ totalBudget: { min: 100, max: 200, currency: 'USD', basis: 'silently discarded' } }, 'totalBudget'],
    [{ totalBudget: [] }, 'totalBudget'],
    [{ totalBudget: null }, 'totalBudget'],
    [{ recommendations: [{ assetType: 'landing', executionRoute: 'agency', rationale: 'r', budget: { low: 100, high: 200, currency: 'USD' } }] }, 'recommendations[0].budget'],
    [{ timeline: { phases: [{ name: 'Review' }] } }, 'timeline'],
    [{ timeline: [] }, 'timeline'],
    [{ timeline: { milestones: [{ date: 'Week 1' }] } }, 'timeline.milestones'],
    [{ capabilityAssessment: { gaps: [], risks: ['unsupported projection'] } }, 'capabilityAssessment'],
    [{ capabilityAssessment: { gaps: 'design' } }, 'capabilityAssessment.gaps'],
    [{ capabilityAssessment: { confidence: 2 } }, 'capabilityAssessment.confidence'],
    [{ totalBudget: { min: 1, max: 2, currency: 'USD', breakdown: [{ item: 'Work', cost: '2' }] } }, 'totalBudget.breakdown'],
  ] satisfies [Partial<Parameters<typeof savePlan>[0]>, string][])('refuses supplied shape %j without a durable row', async (patch, rule) => {
    await expect(savePlan({ ...canonical1423, ...patch })).rejects.toMatchObject({ code: 'validation_error', httpStatus: 422,
      details: { reason: 'production_plan_content_invalid', errors: expect.arrayContaining([expect.stringContaining(rule)]) } });
    expect(await planCount()).toBe(0);
  });

  it('preserves explicit finite zero estimates instead of treating zero as missing', async () => {
    const plan = await savePlan({ ...canonical1423, totalBudget: { min: 0, max: 0, currency: 'USD' },
      recommendations: [{ assetType: 'existing', executionRoute: 'internal', rationale: 'Already available', budget: { min: 0, max: 0, currency: 'USD' } }] });
    expect(plan.totalBudget).toEqual({ min: 0, max: 0, currency: 'USD' });
    expect(plan.recommendations[0]!.budget).toEqual({ min: 0, max: 0, currency: 'USD' });
    expect((await getPlan(TENANT, ORG, plan.planId))?.totalBudget).toEqual(plan.totalBudget);
  });

  it('retains generic sparse/empty placeholder compatibility without claiming a verified estimate', async () => {
    const plan = await savePlan({ tenantId: TENANT, orgId: ORG, strategySummary: 'Early sparse draft', recommendations: [],
      totalBudget: {}, timeline: {}, capabilityAssessment: {} });
    expect(plan.recommendations).toEqual([]);
    expect(plan.totalBudget).toEqual({ min: 0, max: 0, currency: 'USD' });
    expect(plan.timeline.milestones).toEqual([]);
    expect(await planCount()).toBe(1);
  });

  it('leaves an existing draft intact when a later supplied shape is rejected', async () => {
    const saved = await savePlan({ ...canonical1423, planId: 'pln:1423-draft' });
    await expect(savePlan({ ...canonical1423, planId: saved.planId, totalBudget: { low: 999, high: 9999, currency: 'USD' } }))
      .rejects.toMatchObject({ code: 'validation_error', details: { reason: 'production_plan_content_invalid' } });
    expect(await getPlan(TENANT, ORG, saved.planId)).toEqual(saved);
    expect(await planCount()).toBe(1);
  });
});
