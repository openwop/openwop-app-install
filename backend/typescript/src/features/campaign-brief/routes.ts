/**
 * Campaign Brief routes (ADR 0156) — host-extension under
 * /v1/host/openwop-app/campaign-brief/*.
 *
 * Gating, fail-closed (ADR 0006), mirroring the brand/priority-matrix per-entity
 * org gate: toggle `campaign-brief` ON → RBAC in the entity's org (read =
 * workspace:read, a miss → uniform 404; write = workspace:write).
 *
 * Phase 1 mounts the persona routes; Phase 2 adds the brief routes.
 *
 * @see docs/adr/0156-campaign-studio-personas-brief.md
 */

import { applyBriefSeeds, lastBriefSeedsRun, parseBriefSeedsChoice, startBriefSeedsRun } from './briefSeeds.js';
import type { Request } from 'express';
import { OpenwopError } from '../../types.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { resolveEffectiveAccess, type Scope } from '../../host/accessControlService.js';
import { requireFeatureEnabled, requireString } from '../featureRoute.js';
import { forwardedPlanExemption, planExemptScopeOfRequest } from '../../host/operatorPlanExemption.js';
import {
  listPersonas, getPersona, createPersona, updatePersona, deletePersona,
} from './personaService.js';
import {
  listBriefs, getBrief, createBrief, updateBrief, deleteBrief, validateBrief, listBriefVersions, duplicateBrief,
  saveBriefDraft, discardBriefDraft, setKernel,
} from './briefService.js';
import { BUYER_STAGES, CAMPAIGN_CHANNELS, type CampaignBrief, type MessagingKernel, type Persona } from './types.js';
import { listVocEvidence, deleteVocEvidence, parseVocSubjectFilter, VOC_SENTIMENTS, type VocSentiment } from './vocService.js';
import { listAngles, deleteAngle, anglesCiting } from './angleService.js';
import { listHooks, getHook, promoteHook, recordHookVerdict, HOOK_STATUSES, VERDICT_BATCH_MAX, type HookStatus, type HookVerdictResult } from './hookBankService.js';
import { startCopyBankRun, lastCopyBankRun, copyBankLines, COPY_BANK_MAX_PER_FORMAT } from './copyBankStart.js';
import { listTargetingPacks, deleteTargetingPack, targetingCiting, isTargetingPlatform } from './targetingService.js';

const TOGGLE_ID = 'campaign-brief';
const LABEL = 'Campaign Brief';

const tenantOf = (req: Request): string => req.tenantId ?? 'default';
const actingUserOf = (req: Request): string | undefined => req.userId ?? req.principal?.principalId;

/**
 * The org-scope predicate the routes gate on — extracted so the chat agent tools
 * (agentTools.ts) share the EXACT same authority as the HTTP routes (CFP-1 hard
 * rule #1: one helper, route + tool both call it). `subject` undefined ⇒ never
 * granted (fail-closed, no anonymous authority).
 */
export async function orgScopeGranted(tenantId: string, subject: string | undefined, orgId: string, scope: Scope): Promise<boolean> {
  const access = await resolveEffectiveAccess(tenantId, { subject, orgId });
  return access.scopes.includes(scope);
}

export async function hasOrgScope(req: Request, orgId: string, scope: Scope): Promise<boolean> {
  return orgScopeGranted(tenantOf(req), actingUserOf(req), orgId, scope);
}

export async function requireOrgScopeFor(req: Request, orgId: string, scope: Scope): Promise<void> {
  if (!(await hasOrgScope(req, orgId, scope))) {
    throw new OpenwopError('forbidden_scope', `Missing required scope: ${scope}`, 403, { requiredScope: scope, orgId });
  }
}

async function loadPersonaScoped(req: Request, scope: Scope): Promise<Persona> {
  const persona = await getPersona(tenantOf(req), req.params.personaId);
  if (!persona || !(await hasOrgScope(req, persona.orgId, 'workspace:read'))) {
    throw new OpenwopError('not_found', 'Persona not found.', 404, { personaId: req.params.personaId });
  }
  if (scope !== 'workspace:read') await requireOrgScopeFor(req, persona.orgId, scope);
  return persona;
}

async function readablePersonas(req: Request, orgId?: string, brandId?: string): Promise<Persona[]> {
  const all = await listPersonas(tenantOf(req), orgId, brandId);
  const readable = new Map<string, boolean>();
  const out: Persona[] = [];
  for (const p of all) {
    let ok = readable.get(p.orgId);
    if (ok === undefined) { ok = await hasOrgScope(req, p.orgId, 'workspace:read'); readable.set(p.orgId, ok); }
    if (ok) out.push(p);
  }
  return out;
}

/**
 * PLT-02 — a brief does not take a persona of ANOTHER client. A persona id the brief
 * does not already carry, and that is a persona of a different client of this
 * workspace, is refused. (Reading was already safe: the brief context drops such a
 * persona. This stops the id being stored at all.)
 *
 * An id that matches no persona is NOT refused here: the brief's completeness check
 * is where a missing persona is reported, and briefs are saved with ids of personas
 * that were since deleted. The cost is that the two answers differ, so a caller who
 * already holds another client's persona id learns it exists. Persona ids are
 * random and are never listed across clients.
 */
async function refuseForeignPersonas(tenantId: string, orgId: string, raw: unknown, already: readonly string[]): Promise<void> {
  if (!Array.isArray(raw)) return; // absent, or a shape the service's own cleaner drops
  const known = new Set(already);
  for (const id of raw) {
    if (typeof id !== 'string' || id.length === 0 || known.has(id)) continue;
    const persona = await getPersona(tenantId, id);
    if (persona && persona.orgId !== orgId) {
      throw new OpenwopError('validation_error', 'A persona on a brief must belong to the same client as the brief.', 422, { reason: 'persona_not_in_client', field: 'personaIds' });
    }
  }
}

/** CMP-02 — a present buying stage is one of the closed set, or null / '' to clear.
 *  Anything else is a typed 400 naming the set, never a save that quietly drops it. */
function refuseUnknownBuyerStage(raw: unknown): void {
  if (raw === undefined || raw === null || raw === '') return;
  if (typeof raw !== 'string' || !(BUYER_STAGES as readonly string[]).includes(raw)) {
    throw new OpenwopError('validation_error', `buyerStage must be one of: ${BUYER_STAGES.join(', ')} (or null to clear).`, 400, { field: 'buyerStage' });
  }
}

/**
 * ADR 1272 D1 — create a brief after the create route's own checks (a persona from
 * another client, an unknown buying stage). The route and the Strategist's
 * `create-brief` tool both call this, after each has checked `workspace:write` in
 * the org, so the two doors cannot drift.
 */
export async function createBriefChecked(tenantId: string, orgId: string, actor: string, body: Record<string, unknown>): Promise<CampaignBrief> {
  await refuseForeignPersonas(tenantId, orgId, body.personaIds, []);
  refuseUnknownBuyerStage(body.buyerStage);
  return createBrief(tenantId, orgId, actor, body);
}

export function registerCampaignBriefRoutes(deps: RouteDeps): void {
  const { app } = deps;
  const BASE = '/host/openwop-app/campaign-brief';

  // ── static vocabulary ──
  app.get(`${BASE}/buyer-stages`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      res.json({ buyerStages: BUYER_STAGES, channels: CAMPAIGN_CHANNELS });
    } catch (err) { next(err); }
  });

  // ── personas ──
  app.get(`${BASE}/personas`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = typeof req.query.orgId === 'string' && req.query.orgId.length > 0 ? req.query.orgId : undefined;
      const brandId = typeof req.query.brandId === 'string' && req.query.brandId.length > 0 ? req.query.brandId : undefined;
      res.json({ personas: await readablePersonas(req, orgId, brandId) });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/personas`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const orgId = requireString(body.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const persona = await createPersona(tenantOf(req), orgId, actingUserOf(req) ?? 'unknown', body);
      res.status(201).json({ persona });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/personas/:personaId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      res.json({ persona: await loadPersonaScoped(req, 'workspace:read') });
    } catch (err) { next(err); }
  });

  app.patch(`${BASE}/personas/:personaId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const persona = await loadPersonaScoped(req, 'workspace:write');
      const updated = await updatePersona(tenantOf(req), persona.id, (req.body ?? {}) as Record<string, unknown>);
      if (!updated) throw new OpenwopError('not_found', 'Persona not found.', 404, { personaId: persona.id });
      res.json({ persona: updated });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/personas/:personaId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const persona = await loadPersonaScoped(req, 'workspace:write');
      await deletePersona(tenantOf(req), persona.id);
      res.json({ deleted: true, personaId: persona.id });
    } catch (err) { next(err); }
  });

  // ── briefs (ADR 0156 Phase 2) ──
  const loadBriefScoped = async (req: Request, scope: Scope): Promise<CampaignBrief> => {
    const brief = await getBrief(tenantOf(req), req.params.briefId);
    if (!brief || !(await hasOrgScope(req, brief.orgId, 'workspace:read'))) {
      throw new OpenwopError('not_found', 'Brief not found.', 404, { briefId: req.params.briefId });
    }
    if (scope !== 'workspace:read') await requireOrgScopeFor(req, brief.orgId, scope);
    return brief;
  };

  app.get(`${BASE}/briefs`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = typeof req.query.orgId === 'string' && req.query.orgId.length > 0 ? req.query.orgId : undefined;
      const all = await listBriefs(tenantOf(req), orgId);
      const out: CampaignBrief[] = [];
      const readable = new Map<string, boolean>();
      for (const b of all) {
        let ok = readable.get(b.orgId);
        if (ok === undefined) { ok = await hasOrgScope(req, b.orgId, 'workspace:read'); readable.set(b.orgId, ok); }
        if (ok) out.push(b);
      }
      res.json({ briefs: out });
    } catch (err) { next(err); }
  });

  app.post(`${BASE}/briefs`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const orgId = requireString(body.orgId, 'orgId');
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const brief = await createBriefChecked(tenantOf(req), orgId, actingUserOf(req) ?? 'unknown', body);
      res.status(201).json({ brief });
    } catch (err) { next(err); }
  });

  app.get(`${BASE}/briefs/:briefId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:read');
      // ADR 1020 D8 — a generated kernel waiting for approval is reported only
      // while its run still waits (a rejected or finished run leaves no claim).
      let pendingKernelRunId: string | undefined;
      if (brief.kernelReview?.runId) {
        const run = await deps.storage.getRun(brief.kernelReview.runId).catch(() => null);
        if (run && run.tenantId === brief.tenantId && run.status === 'waiting-approval') pendingKernelRunId = run.runId;
      }
      res.json({ brief, ...(pendingKernelRunId ? { pendingKernelRunId } : {}) });
    } catch (err) { next(err); }
  });

  app.patch(`${BASE}/briefs/:briefId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      await refuseForeignPersonas(tenantOf(req), brief.orgId, (req.body as Record<string, unknown> | undefined)?.personaIds, brief.personaIds);
      refuseUnknownBuyerStage((req.body as Record<string, unknown> | undefined)?.buyerStage);
      const updated = await updateBrief(tenantOf(req), brief.id, (req.body ?? {}) as Record<string, unknown>, actingUserOf(req) ?? 'unknown');
      if (!updated) throw new OpenwopError('not_found', 'Brief not found.', 404, { briefId: brief.id });
      res.json({ brief: updated });
    } catch (err) { next(err); }
  });

  // CMP-06 (ADR 1274 D2) — a person writes the core message by hand. The write is the
  // same closed-world `cleanKernel` as a generated one, and it holds only while the
  // brief is still the version, and the core still the one, the person started from:
  // two editors, or an editor and an approval, cannot overwrite each other. A person
  // writing the core is its approval, so it is current again (not stale) afterwards.
  app.put(`${BASE}/briefs/:briefId/kernel`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.expectedVersion !== 'number' || !Number.isInteger(body.expectedVersion)) {
        throw new OpenwopError('validation_error', '`expectedVersion` (the brief version you edited from) is required.', 400, { field: 'expectedVersion' });
      }
      if (body.expectedKernelAt !== null && typeof body.expectedKernelAt !== 'string') {
        throw new OpenwopError('validation_error', '`expectedKernelAt` (the core message you edited, or null for none) is required.', 400, { field: 'expectedKernelAt' });
      }
      const actor = actingUserOf(req) ?? 'unknown';
      const kernel = body.kernel && typeof body.kernel === 'object' && !Array.isArray(body.kernel) ? body.kernel as Record<string, unknown> : {};
      const updated = await setKernel(tenantOf(req), brief.id, {
        ...(kernel as unknown as MessagingKernel),
        // Host-set: a hand edit keeps the grounding it was edited from, and its own time.
        channelTones: brief.kernel?.channelTones ?? {},
        sourceDocIds: brief.kernel?.sourceDocIds ?? [],
        generatedAt: new Date().toISOString(),
        editedBy: actor,
      }, actor, { expectedVersion: body.expectedVersion, expectedPriorKernelAt: body.expectedKernelAt });
      if (!updated) throw new OpenwopError('not_found', 'Brief not found.', 404, { briefId: brief.id });
      res.json({ brief: updated });
    } catch (err) { next(err); }
  });

  // ADR 1246 D7 — the editor's autosave: a working copy beside the brief. Same
  // bar and refusals as the update; the brief itself is never changed here.
  app.put(`${BASE}/briefs/:briefId/draft`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      const body = (req.body ?? {}) as Record<string, unknown>;
      await refuseForeignPersonas(tenantOf(req), brief.orgId, body.personaIds, brief.personaIds);
      refuseUnknownBuyerStage(body.buyerStage);
      const updated = await saveBriefDraft(tenantOf(req), brief.id, body);
      if (!updated) throw new OpenwopError('not_found', 'Brief not found.', 404, { briefId: brief.id });
      res.json({ brief: updated });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/briefs/:briefId/draft`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      const updated = await discardBriefDraft(tenantOf(req), brief.id);
      if (!updated) throw new OpenwopError('not_found', 'Brief not found.', 404, { briefId: brief.id });
      res.json({ brief: updated });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/briefs/:briefId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      await deleteBrief(tenantOf(req), brief.id, actingUserOf(req) ?? 'unknown');
      res.json({ deleted: true, briefId: brief.id });
    } catch (err) { next(err); }
  });

  // Validate completeness + compute the enabled channel set (drives 0158 fan-out).
  app.post(`${BASE}/briefs/:briefId/validate`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:read');
      res.json(validateBrief(brief));
    } catch (err) { next(err); }
  });

  // Duplicate as a fresh draft (C8 "use as template").
  app.post(`${BASE}/briefs/:briefId/duplicate`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      const name = typeof (req.body ?? {})?.name === 'string' ? (req.body as { name: string }).name : undefined;
      const copy = await duplicateBrief(tenantOf(req), brief.id, actingUserOf(req) ?? 'unknown', name);
      if (!copy) throw new OpenwopError('not_found', 'Brief not found.', 404, { briefId: brief.id });
      res.status(201).json({ brief: copy });
    } catch (err) { next(err); }
  });

  // Revision history (campaign gap plan §5B B4 — the CMS versions precedent).
  app.get(`${BASE}/briefs/:briefId/versions`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:read');
      res.json({ versions: await listBriefVersions(tenantOf(req), brief.id) });
    } catch (err) { next(err); }
  });

  // ── ADR 0403 Phase 1 — VOC evidence (quote-level, citation-carrying) ──────
  app.get(`${BASE}/briefs/:briefId/voc`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:read');
      const sentiment = typeof req.query.sentiment === 'string' && (VOC_SENTIMENTS as readonly string[]).includes(req.query.sentiment)
        ? (req.query.sentiment as VocSentiment) : undefined;
      const theme = typeof req.query.theme === 'string' && req.query.theme ? req.query.theme : undefined;
      const subject = parseVocSubjectFilter(req.query.subject); // absent = customer quotes (ADR-1306 D1)
      res.json({ evidence: await listVocEvidence(tenantOf(req), brief.id, { ...(sentiment ? { sentiment } : {}), ...(theme ? { theme } : {}), subject }) });
    } catch (err) { next(err); }
  });

  // Curation: prune a bad quote (workspace:write; uniform 404 cross-tenant).
  // An angle citing this evidence blocks the delete (409) — a delete must not
  // silently break the "every proofRef resolves" invariant; prune the angle first.
  app.delete(`${BASE}/briefs/:briefId/voc/:evidenceId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      const evidenceId = requireString(req.params.evidenceId, 'evidenceId');
      const citing = await anglesCiting(tenantOf(req), brief.id, evidenceId);
      if (citing.length > 0) {
        throw new OpenwopError('conflict', 'This evidence is cited by stored angles — delete those angles first.', 409, { evidenceId, citingAngleIds: citing.map((a) => a.id).slice(0, 20) });
      }
      const citingPacks = await targetingCiting(tenantOf(req), brief.id, evidenceId);
      if (citingPacks.length > 0) {
        throw new OpenwopError('conflict', 'This evidence is cited by stored targeting packs — delete those packs first.', 409, { evidenceId, citingPlatforms: citingPacks.map((p) => p.platform) });
      }
      const removed = await deleteVocEvidence(tenantOf(req), brief.id, evidenceId);
      if (!removed) throw new OpenwopError('not_found', 'Evidence not found.', 404, { evidenceId });
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // ── ADR 0403 Phase 2 — ad angles + the org hook bank ──────────────────────
  app.get(`${BASE}/briefs/:briefId/angles`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:read');
      res.json({ angles: await listAngles(tenantOf(req), brief.id) });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/briefs/:briefId/angles/:angleId`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      const removed = await deleteAngle(tenantOf(req), brief.id, requireString(req.params.angleId, 'angleId'));
      if (!removed) throw new OpenwopError('not_found', 'Angle not found.', 404, { angleId: req.params.angleId });
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // Hook bank (org-scoped, brief-independent). Uniform 404 when the caller
  // lacks read in the org — the hooks-carry-no-briefId loadHookScoped shape.
  app.get(`${BASE}/hooks`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.query.orgId, 'orgId');
      if (!(await hasOrgScope(req, orgId, 'workspace:read'))) {
        throw new OpenwopError('not_found', 'Not found.', 404);
      }
      const status = typeof req.query.status === 'string' && (HOOK_STATUSES as readonly string[]).includes(req.query.status)
        ? (req.query.status as HookStatus) : undefined;
      res.json({ hooks: await listHooks(tenantOf(req), orgId, { ...(status ? { status } : {}) }) });
    } catch (err) { next(err); }
  });

  // Promotion is the HUMAN gate (candidate→tested→retired) — deliberately a
  // route-only write, never a surface op the agent could call (ADR 0403 P2).
  app.post(`${BASE}/hooks/:hookId/promote`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const orgId = requireString(body.orgId, 'orgId');
      const hookId = requireString(req.params.hookId, 'hookId');
      const existing = await getHook(tenantOf(req), orgId, hookId);
      if (!existing || !(await hasOrgScope(req, orgId, 'workspace:read'))) {
        throw new OpenwopError('not_found', 'Hook not found.', 404, { hookId });
      }
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const updated = await promoteHook(tenantOf(req), orgId, hookId, requireString(body.status, 'status'), body.metricRef);
      if (!updated) throw new OpenwopError('not_found', 'Hook not found.', 404, { hookId });
      res.json({ hook: updated });
    } catch (err) { next(err); }
  });

  // ADR-1347 D2 — a person rejects lines with a reason, or reconsiders them. The hook
  // routes' access check; like promotion, never a surface op a model could call. One
  // result per item, so one bad item does not lose the others.
  app.post(`${BASE}/orgs/:orgId/hooks/verdicts`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const orgId = requireString(req.params.orgId, 'orgId');
      if (!(await hasOrgScope(req, orgId, 'workspace:read'))) throw new OpenwopError('not_found', 'Not found.', 404);
      await requireOrgScopeFor(req, orgId, 'workspace:write');
      const person = actingUserOf(req);
      if (!person) throw new OpenwopError('unauthenticated', 'Sign in to review copy.', 401);
      const items: unknown = (req.body as { items?: unknown } | undefined)?.items;
      if (!Array.isArray(items) || items.length === 0 || items.length > VERDICT_BATCH_MAX) {
        throw new OpenwopError('validation_error', `Send between 1 and ${VERDICT_BATCH_MAX} items.`, 422, { field: 'items' });
      }
      const results: HookVerdictResult[] = [];
      for (const item of items as unknown[]) {
        results.push(typeof item === 'object' && item !== null ? await recordHookVerdict(tenantOf(req), orgId, item, person) : { ok: false, reason: 'invalid' });
      }
      res.json({ results });
    } catch (err) { next(err); }
  });

  // ── ADR 1270 P2 — the brief's copy bank (its lines, the last run, a new run) ──
  // The read is `workspace:read` on the brief's client. The lines are the client's hook
  // bank narrowed to this brief, so promotion stays the existing `hooks/:id/promote`.
  app.get(`${BASE}/briefs/:briefId/copy-bank`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:read');
      res.json({
        lines: await copyBankLines(tenantOf(req), brief.orgId, brief.id),
        lastRun: await lastCopyBankRun(deps.storage, tenantOf(req), brief.id),
        kernel: { approved: !!brief.kernel, stale: !!brief.kernelStale },
        maxPerFormat: COPY_BANK_MAX_PER_FORMAT,
      });
    } catch (err) { next(err); }
  });

  // The same start as the chat tool (`startCopyBankRun`): counts, kernel and the
  // duplicate-start guard are checked in one place for both doors.
  app.post(`${BASE}/briefs/:briefId/copy-bank`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      const actingUserId = actingUserOf(req);
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to start a copy-bank run.', 401);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const started = await startCopyBankRun({ storage: deps.storage, hostSuite: deps.hostSuite }, {
        tenantId: tenantOf(req), briefId: brief.id, actingUserId,
        input: { headlines: body.headlines, subheads: body.subheads, ctas: body.ctas },
        runExtras: forwardedPlanExemption(planExemptScopeOfRequest(req, tenantOf(req))), // ADR 1108
      });
      if (!started.ok) {
        if (started.code === 'start_failed') {
          // A plan, budget or quota refusal keeps its own status and code.
          if (started.error instanceof OpenwopError) throw started.error;
          throw new OpenwopError('internal_error', started.message, 502, { reason: 'dispatch_failed' });
        }
        const status = started.code === 'validation_error' ? 400 : 409;
        throw new OpenwopError(started.code === 'validation_error' ? 'validation_error' : 'conflict', started.message, status, { reason: started.code, ...(started.field ? { field: started.field } : {}) });
      }
      res.status(202).json({ runId: started.runId, reused: started.reused });
    } catch (err) { next(err); }
  });

  // ── ADR 1272 D2–D3 — start from a web page or a document ─────────────────
  app.get(`${BASE}/briefs/:briefId/seeds`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:read');
      res.json({ lastRun: await lastBriefSeedsRun(deps.storage, tenantOf(req), brief.id), version: brief.version ?? 1 });
    } catch (err) { next(err); }
  });

  // The same start as the chat tool (`startBriefSeedsRun`).
  app.post(`${BASE}/briefs/:briefId/seeds`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      const actingUserId = actingUserOf(req);
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to start from a source.', 401);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const started = await startBriefSeedsRun({ storage: deps.storage, hostSuite: deps.hostSuite }, {
        tenantId: tenantOf(req), briefId: brief.id, actingUserId,
        input: { url: body.url, contentBase64: body.contentBase64, contentType: body.contentType, title: body.title },
        runExtras: forwardedPlanExemption(planExemptScopeOfRequest(req, tenantOf(req))), // ADR 1108
      });
      if (!started.ok) {
        if (started.code === 'ingest_failed' || started.code === 'start_failed') {
          // A KB refusal (size, type, fetch) or a plan, budget or quota refusal keeps its own status and code.
          if (started.error instanceof OpenwopError) throw started.error;
          throw new OpenwopError('internal_error', started.message, 502, { reason: started.code === 'ingest_failed' ? 'ingest_failed' : 'dispatch_failed' });
        }
        if (started.code === 'not_found') throw new OpenwopError('not_found', 'Brief not found', 404, {});
        throw new OpenwopError('validation_error', started.message, 400, 'field' in started && started.field ? { field: started.field } : {});
      }
      res.status(202).json({ runId: started.runId, reused: started.reused });
    } catch (err) { next(err); }
  });

  // The human gate: the proposals are re-read from the run, never from this body.
  app.post(`${BASE}/briefs/:briefId/seeds/apply`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      const actingUserId = actingUserOf(req);
      if (!actingUserId) throw new OpenwopError('unauthenticated', 'Sign in to apply proposals.', 401);
      const choice = parseBriefSeedsChoice((req.body ?? {}) as Record<string, unknown>);
      const out = await applyBriefSeeds(deps.storage, { tenantId: tenantOf(req), brief, actingUserId, choice });
      res.json(out);
    } catch (err) { next(err); }
  });

  // ── ADR 0403 Phase 3 — targeting packs (read + curation delete) ──────────
  app.get(`${BASE}/briefs/:briefId/targeting`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:read');
      res.json({ packs: await listTargetingPacks(tenantOf(req), brief.id) });
    } catch (err) { next(err); }
  });

  app.delete(`${BASE}/briefs/:briefId/targeting/:platform`, async (req, res, next) => {
    try {
      await requireFeatureEnabled(req, TOGGLE_ID, LABEL);
      const brief = await loadBriefScoped(req, 'workspace:write');
      const platform = req.params.platform;
      if (!isTargetingPlatform(platform)) throw new OpenwopError('not_found', 'Targeting pack not found.', 404, { platform });
      const removed = await deleteTargetingPack(tenantOf(req), brief.id, platform);
      if (!removed) throw new OpenwopError('not_found', 'Targeting pack not found.', 404, { platform });
      res.status(204).end();
    } catch (err) { next(err); }
  });
}
