/**
 * feature.production.nodes — Production Intelligence nodes (ADR 0172).
 * Both role:"action" so the engine records outputs (replay/fork read the recorded
 * plan/context rather than re-generating). Pure-JS, Node-20 stdlib only.
 *
 * plan-generate composes the production context (ctx.features.production.
 * buildContext — team + vendor ranking, ADR 0005/0172) then calls the run-scoped
 * ctx.callAI for the routing plan, persists it via ctx.features.production.savePlan,
 * and emits a `production.plan` artifact (ADR 0055/0083).
 */

/** ADR 0903 — no hard-coded vendor. A call passes the provider/model the node
 *  was given (a chain param frozen at instantiation, or a node input) and leaves
 *  the rest to the host: `ctx.callAI` fills a missing provider/model from the
 *  run's choice (`configurable.ai`), else the workspace's active AI binding, else
 *  the catalog default — resolved once at run start (host/runAiDefault.ts). */

// XCH-PROD-2 — one schema literal, used by the first call AND the repair retry.
const BUDGET_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['min', 'max', 'currency'],
  properties: {
    min: { type: 'number', minimum: 0 }, max: { type: 'number', minimum: 0 },
    currency: { type: 'string', minLength: 1, maxLength: 8 },
    breakdown: { type: 'array', maxItems: 40, items: { type: 'object', additionalProperties: false,
      required: ['item', 'cost'], properties: { item: { type: 'string', maxLength: 120 }, cost: { type: 'number', minimum: 0 } } } },
  },
};
const PLAN_RESPONSE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['strategySummary', 'recommendations'],
  properties: {
    strategySummary: { type: 'string', minLength: 1, maxLength: 2000 },
    recommendations: { type: 'array', maxItems: 100, items: {
      type: 'object', additionalProperties: true,
      required: ['assetType', 'executionRoute', 'rationale', 'budget', 'timelineEstimate'],
      properties: {
        assetType: { type: 'string', minLength: 1, maxLength: 120 },
        assetDescription: { type: 'string', maxLength: 2000 },
        executionRoute: { type: 'string', enum: ['internal', 'contractor', 'agency', 'hybrid'] },
        rationale: { type: 'string', minLength: 1, maxLength: 2000 }, budget: BUDGET_SCHEMA,
        timelineEstimate: { type: 'string', minLength: 1, maxLength: 120 },
      },
    } },
    totalBudget: BUDGET_SCHEMA,
    timeline: { type: 'object', additionalProperties: false, properties: {
      estimatedDeliveryDate: { type: 'string', maxLength: 40 },
      milestones: { type: 'array', maxItems: 40, items: { type: 'object', additionalProperties: false,
        required: ['date', 'deliverable'], properties: { date: { type: 'string', minLength: 1, maxLength: 40 }, deliverable: { type: 'string', minLength: 1, maxLength: 200 } } } },
    } },
    capabilityAssessment: { type: 'object', additionalProperties: false, properties: {
      strengths: { type: 'array', maxItems: 40, items: { type: 'string', maxLength: 120 } },
      gaps: { type: 'array', maxItems: 40, items: { type: 'string', maxLength: 120 } },
      overallRecommendation: { type: 'string', maxLength: 2000 }, confidence: { type: 'number', minimum: 0, maximum: 1 },
    } },
  },
};

function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined; }
function nonblank(value) { return typeof value === 'string' && value.trim().length > 0; }
function completeBudget(value) {
  const b = record(value);
  return b && typeof b.min === 'number' && Number.isFinite(b.min) && b.min >= 0
    && typeof b.max === 'number' && Number.isFinite(b.max) && b.max >= 0 && nonblank(b.currency);
}
/** Generation completeness is stricter than legacy generic sparse saves.
 * Supplied-shape validation remains authoritative at savePlan, before any put;
 * this feature check does not trust the host's shallow provider schema check. */
function generatedPlanErrors(value) {
  const data = record(value);
  if (!data || !nonblank(data.strategySummary) || !Array.isArray(data.recommendations)) return ['A plan needs strategySummary and a recommendations array.'];
  if (Object.keys(data).some((key) => !['strategySummary', 'recommendations', 'totalBudget', 'timeline', 'capabilityAssessment'].includes(key))) return ['The generated plan contains unsupported top-level fields.'];
  if (data.recommendations.length > 100) return ['recommendations must contain at most 100 entries.'];
  if (data.recommendations.length === 0) return []; // explicit sparse compatibility, not a verified estimate
  const errors = [];
  if (!completeBudget(data.totalBudget)) errors.push('totalBudget needs finite min/max and currency; low/high aliases are not supported.');
  data.recommendations.forEach((value, i) => {
    const r = record(value);
    if (!r || !nonblank(r.assetType) || !nonblank(r.rationale) || !nonblank(r.timelineEstimate)
      || !['internal', 'contractor', 'agency', 'hybrid'].includes(r.executionRoute) || !completeBudget(r.budget)) {
      errors.push(`recommendations[${i}] needs assetType, executionRoute, rationale, timelineEstimate and a min/max/currency budget.`);
    }
  });
  const t = record(data.timeline);
  if (!t || !Array.isArray(t.milestones) || t.milestones.length === 0
    || t.milestones.some((m) => !record(m) || !nonblank(m.date) || !nonblank(m.deliverable))) errors.push('timeline needs nonempty milestones with date and deliverable (relative weeks are acceptable).');
  const c = record(data.capabilityAssessment);
  if (!c || !Array.isArray(c.strengths) || !c.strengths.every((v) => typeof v === 'string')
    || !Array.isArray(c.gaps) || !c.gaps.every((v) => typeof v === 'string') || !nonblank(c.overallRecommendation)
    || typeof c.confidence !== 'number' || !Number.isFinite(c.confidence) || c.confidence < 0 || c.confidence > 1) errors.push('capabilityAssessment needs strengths/gaps arrays, overallRecommendation and confidence between zero and one.');
  return errors.slice(0, 10);
}
function contentErrors(error) {
  return error && error.code === 'validation_error' && error.details
    && error.details.reason === 'production_plan_content_invalid' && Array.isArray(error.details.errors)
    ? error.details.errors.filter((v) => typeof v === 'string').slice(0, 10).map((v) => v.slice(0, 400)) : undefined;
}

function ensureProduction(ctx) {
  const p = ctx.features && ctx.features.production;
  if (!p || typeof p.buildContext !== 'function') {
    throw Object.assign(
      new Error('host does not expose ctx.features.production — the Production Intelligence feature must be composed (ADR 0014)'),
      { code: 'host_capability_missing', capability: 'host.sample.production' },
    );
  }
  return p;
}

function str(v) { return typeof v === 'string' ? v : ''; }
function strArr(v) { return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; }

export async function contextBuild(ctx) {
  const p = ensureProduction(ctx);
  const i = ctx.inputs ?? {};
  const out = await p.buildContext({ orgId: str(i.orgId), channels: strArr(i.channels) });
  // PROD2-R3 — a node's outputs are RECORDED in the run event log, and run
  // reads are TENANT-scoped (`runs:read` + matching tenantId — no org check, no
  // run-owner check). `vendorSection` now carries vendor RATES when the run
  // owner is entitled to them, so echoing it here would let any viewer in the
  // tenant — including a member of another org with zero scopes here — read
  // them back out of the run bundle. That is the cross-org reach PROD2-B1 just
  // closed at the surface, re-entered one hop later, carrying the one field
  // with a dedicated redaction subsystem, a route gate, a surface gate and an
  // explicit KB carve-out.
  //
  // Entitlement was evaluated for the run OWNER; the log has a WIDER audience,
  // so the priced block stays out of the recorded projection. `plan-generate`
  // keeps it in the prompt only, which is where it is needed.
  const { vendorSectionPriced, ...recordable } = out;
  void vendorSectionPriced;
  return { status: 'success', outputs: recordable };
}

export async function planGenerate(ctx) {
  const i = ctx.inputs ?? {};
  // ADR 0356 P1 — spine-slottable: when the production feature is OFF (surface
  // absent), SKIP honestly instead of failing the whole campaign run.
  const prod = ctx.features && ctx.features.production;
  if (!prod || typeof prod.buildContext !== 'function') {
    return { status: 'success', outputs: { skipped: true, reason: 'production feature is not enabled for this tenant' } };
  }
  const p = ensureProduction(ctx);
  let orgId = str(i.orgId);
  let channels = strArr(i.channels);
  // Spine calls pass only briefId — resolve org + enabled channels from the brief.
  const briefIdIn = str(i.briefId);
  if ((!orgId || channels.length === 0) && briefIdIn) {
    const cb = ctx.features && ctx.features['campaign-brief'];
    if (cb && typeof cb.assembleContext === 'function') {
      try {
        const asm = await cb.assembleContext({ briefId: briefIdIn });
        if (asm && asm.found) {
          if (!orgId && asm.brief && typeof asm.brief.orgId === 'string') orgId = asm.brief.orgId;
          if (channels.length === 0 && Array.isArray(asm.enabledChannels)) channels = asm.enabledChannels.map(String);
        }
      } catch { /* fall through to the explicit-input contract */ }
    }
  }
  if (!orgId) return { status: 'failed', error: { code: 'missing_input', message: '`orgId` is required (directly or resolvable from `briefId`).' } };

  // 1) Ranked production context (team + vendors + gaps).
  // PROD2-R4 — the surface is now fail-closed for runs with no acting user
  // (PROD2-B1), and this call sits outside the try/catch below. An inbound
  // webhook starts a genuine system run with no `actingUserId`, so the new gate
  // would throw here and fail the whole node — and with it the campaign spine —
  // producing exactly the failure mode the "SKIP honestly" note fifteen lines
  // above was written to prevent. A missing acting user is a legitimate,
  // non-exceptional state for a slotted node: skip with a reason rather than
  // taking the run down.
  let context;
  try {
    context = await p.buildContext({ orgId, channels });
  } catch (err) {
    if (err && err.code === 'forbidden_scope') {
      return {
        status: 'success',
        outputs: { skipped: true, reason: 'a production plan needs an acting user with access to this organization; this run has neither' },
      };
    }
    // ADR 0356 P1 — the "SKIP honestly" promise above, made true. The host always
    // builds `ctx.features.production` and its gate throws `host_capability_disabled`
    // per call when the feature is off (or outside the plan), so the
    // `typeof … !== 'function'` check above never fires on this host and the
    // campaign spine failed here instead of skipping. Same pattern as
    // feature.knowledge-sync.nodes and feature.campaign-channels.nodes.
    if (err && err.code === 'host_capability_disabled') {
      return { status: 'success', outputs: { skipped: true, reason: 'production feature is not enabled for this tenant' } };
    }
    throw err;
  }

  // 2) Generate the routing plan with the run-scoped provider.
  if (typeof ctx.callAI !== 'function') {
    return { status: 'failed', error: { code: 'capability_missing', message: 'host does not expose ctx.callAI' } };
  }
  const assets = strArr(i.assets);
  const assetLine = assets.length ? `ASSETS TO PRODUCE:\n${assets.map((a) => `- ${a}`).join('\n')}` : 'ASSETS: infer the asset set from the enabled channels.';
  const systemPrompt =
    'You are a senior production strategist. Given the ranked internal team, external vendors, coverage gaps, and the assets to produce, recommend a per-asset execution route (internal / contractor / agency / hybrid) with a budget estimate, a timeline estimate, and a rationale. Prefer internal for covered capabilities; recommend contractors/agencies for gaps; use hybrid when a split is clearly better. Ground every recommendation in the provided context; do not invent team members or vendors. Use the canonical keys min/max/currency for every budget and totalBudget, never low/high. Supply timeline.milestones with date/deliverable (use relative weeks when no real date is provided), not phases/criticalPath. Supply capabilityAssessment strengths/gaps arrays, overallRecommendation and confidence (0..1). A nonempty plan must include all these fields; estimates are not quotes or actual spend. Reply with strict JSON only.';
  const userParts = [
    `ENABLED CHANNELS: ${channels.join(', ') || '(none specified)'}`,
    context.teamCapabilitySection || 'INTERNAL TEAM: (none)',
    context.vendorSectionPriced || context.vendorSection || 'EXTERNAL VENDORS: (none)',
    (context.gaps && context.gaps.length) ? `COVERAGE GAPS: ${context.gaps.join(', ')}` : '',
    assetLine,
  ].filter(Boolean);

  let data;
  let plan;
  let repairErrors = [];
  // ONE existing feature repair budget, shared by completeness and durable
  // content refusals. Provider/permission/storage/approval errors never retry.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const messages = [{ role: 'user', content: userParts.join('\n\n') }];
      if (attempt === 1) messages.push(
        { role: 'assistant', content: JSON.stringify(data ?? null).slice(0, 16000) },
        { role: 'user', content: `Your previous plan was INVALID: ${repairErrors.join(' ')} Return the corrected FULL canonical plan object only.` },
      );
      const ai = await ctx.callAI({
        provider: str(i.provider) || undefined, model: str(i.model) || undefined,
        systemPrompt, messages, ...(attempt === 1 ? { temperature: 0 } : {}), responseSchema: PLAN_RESPONSE_SCHEMA,
      });
      data = ai && typeof ai === 'object' ? ai.data : undefined;
    } catch (e) {
      return { status: 'failed', error: { code: 'generation_failed', message: e instanceof Error ? e.message : 'plan generation failed' } };
    }
    repairErrors = generatedPlanErrors(data);
    if (repairErrors.length === 0) {
      try {
        const saved = await p.savePlan({
          orgId, ...(str(i.briefId) ? { briefId: str(i.briefId) } : {}),
          ...(str(ctx.runId) ? { planId: `pln:run:${str(ctx.runId)}`, workflowRunId: str(ctx.runId) } : {}),
          strategySummary: data.strategySummary, recommendations: data.recommendations,
          totalBudget: data.totalBudget, timeline: data.timeline, capabilityAssessment: data.capabilityAssessment,
        });
        plan = record(saved) && record(saved.plan);
        if (!plan || typeof plan.strategySummary !== 'string' || !Array.isArray(plan.recommendations)
          || !record(plan.totalBudget) || !record(plan.timeline) || !record(plan.capabilityAssessment)) {
          // Save may already have happened. Fail honestly; do not retry a
          // malformed acknowledgement or claim a rollback.
          return { status: 'failed', error: { code: 'plan_invalid', message: 'The saved plan response was incomplete; verify the existing plan before retrying.' } };
        }
        break;
      } catch (e) {
        const errors = contentErrors(e);
        if (!errors || errors.length === 0) return { status: 'failed', error: { code: 'plan_invalid', message: e instanceof Error ? e.message : 'plan save failed' } };
        repairErrors = errors;
      }
    }
    if (attempt === 1) {
      // XCH-PROD-2: no plan at all after the repair stays generation_empty; a plan that fails content checks is plan_invalid.
      const d = record(data);
      if (!d || !nonblank(d.strategySummary) || !Array.isArray(d.recommendations)) return { status: 'failed', error: { code: 'generation_empty', message: 'The provider returned no plan (after one repair attempt).' } };
      return { status: 'failed', error: { code: 'plan_invalid', message: `The generated plan failed content validation after one repair: ${repairErrors.join(' ')}` } };
    }
  }

  // 4) Typed-artifact envelope (ADR 0055/0083) — the host persists a renderable
  //    production.plan artifact from this `outputs.artifact` envelope.
  //    CORRECTION 2026-08-10: this comment used to say "+ emits artifact.created".
  //    It does not, and never did. `runArtifactStore.persistRunArtifact` persists
  //    WITHOUT emitting, by explicit design (`runArtifactStore.ts:18`); the only
  //    `ctx.emit('artifact.created', ...)` in this tree is
  //    `feature.documents.nodes:125`. Measured while wiring the RFC 0142 leg-B
  //    witness, which is exactly the claim it had to check. This is why `store`
  //    is advertised PER-TYPE for the emitting types only — a global `store: true`
  //    would be false for everything that reaches persistence through here.
  return {
    status: 'success',
    outputs: {
      plan,
      artifact: {
        artifactTypeId: 'production.plan',
        payload: {
          strategySummary: plan.strategySummary,
          recommendations: plan.recommendations,
          totalBudget: plan.totalBudget,
          timeline: plan.timeline,
          capabilityAssessment: plan.capabilityAssessment,
        },
        title: `Production plan${channels.length ? ` — ${channels.join(', ')}` : ''}`,
      },
    },
  };
}

export const nodes = {
  'feature.production.nodes.context-build': contextBuild,
  'feature.production.nodes.plan-generate': planGenerate,
};
