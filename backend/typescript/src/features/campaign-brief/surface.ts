/**
 * Campaign Brief workflow surface (ADR 0156 Phase 3 / ADR 0014) —
 * `ctx.features['campaign-brief']`. Tenant-trusted reads + the pure context
 * assembler + `validate` + the kernel write the node calls. Generation (the LLM
 * kernel) stays in the node where the run-scoped provider + brand/kb surfaces are.
 *
 * @see docs/adr/0156-campaign-studio-personas-brief.md
 */

import type { BundleScope } from '../../host/inMemorySurfaces.js';
import { surfaceStr as str, surfaceOptStr as optStr, type FeatureSurface } from '../../host/featureSurfaces.js';
import { getPersona, listPersonas } from './personaService.js';
import { getBrief, listBriefs, markKernelReview, setKernel, validateBrief } from './briefService.js';
import { assembleBriefContextText, kernelForModel } from './briefContext.js';
import { listVocEvidence, parseVocSubjectFilter, persistVocEvidence, validateVocCandidate, type VocEvidenceInput, type VocSentiment, VOC_SENTIMENTS } from './vocService.js';
import { listAngles, persistAngles, deleteAngle, validateAngleCandidate, type AngleCandidateInput } from './angleService.js';
import { channelLabelOptionsFrom } from './channelLabels.js';
import { emitCandidateHooks, emitCopyBankLines, listAllHooks, listHooks, type CopyBankLineInput, type HookStatus, HOOK_STATUSES } from './hookBankService.js';
import { getTargetingPack, listTargetingPacks, persistTargetingPack, validateTargetingCandidate, isTargetingPlatform, type TargetingCandidateInput } from './targetingService.js';
import { OpenwopError } from '../../types.js';
import { runOrgScopeFilter } from '../../host/accessControlService.js';
import type { Scope } from '../../host/accessControlService.js';
import type { CampaignBrief, MessagingKernel } from './types.js';
import { presentOffer } from './offer.js';
import { leaveOutRejected, rejectedLinesSection } from './draftVerdicts.js';
import { CAMPAIGN_CHANNELS } from './types.js';

export function buildCampaignBriefSurface(scope: BundleScope): FeatureSurface {
  const tenantId = scope.tenantId;
  // Org scoping (the ADR 0832 floor, extended to rows named by id). Briefs, personas,
  // evidence, angles and targeting packs belong to ONE org, but every by-id read here
  // used to be tenant-only: in an agency workspace a run for client A could read,
  // ground on, or write client B's brief. The seam's floor only fires when a method
  // receives `orgId`, and these take an id instead. So:
  //  - `orgId` given: the seam has already checked the run's person against it; the
  //    row must ALSO belong to it, else a uniform not-found;
  //  - `orgId` absent: the run's person (actor, else causing member) must hold the
  //    scope in the ROW's org, else the same uniform not-found;
  //  - no person (an actorless, causeless run): unchanged, the seam's own rule.
  //    ACCEPTED RESIDUAL (security review of this fix, 2026-10-20): a scheduled or
  //    system run with neither an actor nor a causing member stays TENANT-WIDE here
  //    (`if (!subject) return true`), exactly as the ADR 0832 floor treats every
  //    surface. It is by design, not an oversight: there is no person to scope to,
  //    and such runs are host- or operator-authored. Do not "fix" it here alone; a
  //    change belongs to the seam, for every surface at once.
  const subject = scope.actingUserId ?? scope.orgScopeSubject;
  const cause = !scope.actingUserId && !!scope.orgScopeSubject;
  const mayUseOrg = async (rowOrgId: string, argsOrgId: string | undefined, needed: Scope): Promise<boolean> => {
    if (argsOrgId) return rowOrgId === argsOrgId;
    if (!subject) return true;
    return (await runOrgScopeFilter(tenantId, subject, [rowOrgId], needed, { cause })).has(rowOrgId);
  };
  /** A list with no `orgId`: keep only the orgs the run's person may read. */
  const visibleOrgs = async <T extends { orgId: string }>(rows: T[], argsOrgId: string | undefined): Promise<T[]> => {
    if (argsOrgId || !subject) return rows;
    const allowed = await runOrgScopeFilter(tenantId, subject, rows.map((r) => r.orgId), 'workspace:read', { cause });
    return rows.filter((r) => allowed.has(r.orgId));
  };
  /** The brief named by `args.briefId`, or null when absent OR out of scope. */
  const scopedBrief = async (briefId: string, orgId: string | undefined, needed: Scope = 'workspace:read'): Promise<CampaignBrief | null> => {
    const brief = await getBrief(tenantId, briefId);
    if (!brief) return null;
    return (await mayUseOrg(brief.orgId, orgId, needed)) ? brief : null;
  };
  const notFound = (briefId: string): OpenwopError => new OpenwopError('not_found', `Brief '${briefId}' not found.`, 404);
  return {
    listPersonas: async (args) => ({ personas: await visibleOrgs(await listPersonas(tenantId, optStr(args.orgId), optStr(args.brandId)), optStr(args.orgId)) }),
    getPersona: async (args) => {
      const persona = await getPersona(tenantId, str(args.personaId));
      return { persona: persona && (await mayUseOrg(persona.orgId, optStr(args.orgId), 'workspace:read')) ? persona : null };
    },

    listBriefs: async (args) => ({ briefs: await visibleOrgs(await listBriefs(tenantId, optStr(args.orgId)), optStr(args.orgId)) }),
    getBrief: async (args) => ({ brief: await scopedBrief(str(args.briefId), optStr(args.orgId)) }),

    /** ADR 0956 D5 — the ONE tracked-URL helper for outbound links: stamps the
     *  brief's UTM schema (the owner of `BriefUtm`) plus the variant key and ad
     *  reference, and — when Campaign Intelligence is on for the tenant — lints
     *  the result against the brief's client-org UTM policy. A caller must not
     *  publish a link with violations (`utm_policy_violation`). */
    trackedUrl: async (args) => {
      const briefId = str(args.briefId);
      // Org-scoped like every by-id method here: a brief outside the run's org (or
      // outside the orgs the run's person may read) is the same not-found as a
      // missing one, so a run for client A cannot mint client B's tracked link or
      // read B's UTM policy verdict.
      const brief = await scopedBrief(briefId, optStr(args.orgId));
      if (!brief) throw notFound(briefId);
      const { buildTrackedUrl } = await import('../../host/trackedUrl.js');
      const url = buildTrackedUrl(str(args.url), brief.utm, {
        fallbackCampaign: briefId,
        ...(optStr(args.variantKey) ? { variantKey: optStr(args.variantKey) } : {}),
        ...(optStr(args.adRef) ? { adRef: optStr(args.adRef) } : {}),
      });
      const { resolveOne } = await import('../../host/featureToggles/service.js');
      // ADR 1108 — tenant-only as before, plus the operator's plan exemption.
      const { tenantToggleSubject } = await import('../../host/operatorPlanExemption.js');
      const intel = await resolveOne('campaign-intel', tenantToggleSubject(scope));
      if (!intel?.enabled) return { url, linted: false, violations: [] };
      // Fail closed: a policy that cannot be read is an error, never "no violations".
      const { lintUrls } = await import('../campaign-intel/utmGovernance.js');
      const out = await lintUrls(tenantId, brief.orgId, [url]);
      return { url, linted: true, policyVersion: out.policyVersion, violations: out.results[0]?.violations ?? [] };
    },

    /** Validate completeness + the enabled channel set (drives 0158 fan-out). */
    validateBrief: async (args) => {
      const brief = await scopedBrief(str(args.briefId), optStr(args.orgId));
      if (!brief) return { valid: false, issues: [{ field: 'briefId', message: 'Brief not found.' }], enabledChannels: [] };
      return { ...validateBrief(brief) };
    },

    /**
     * Assemble the brief-owned context block (product + audience + messaging) plus
     * the metadata the node needs to add the brand-voice + KB grounding legs.
     */
    assembleContext: async (args) => {
      const brief = await scopedBrief(str(args.briefId), optStr(args.orgId));
      if (!brief) return { found: false };
      // Only the brief's own org's personas, whatever ids the row carries.
      const personas = (await Promise.all(brief.personaIds.map((id) => getPersona(tenantId, id)))).filter((p): p is NonNullable<typeof p> => p !== null && p.orgId === brief.orgId);
      return {
        found: true,
        brief: {
          id: brief.id,
          orgId: brief.orgId,
          brandId: brief.brandId ?? '',
          kbCollectionId: brief.kbCollectionId ?? '',
          productName: brief.productName,
          industryVertical: brief.industryVertical,
          // ADR 0351 P2: the packs read this off the projection — omitting it made
          // strict grounding silently degrade to best-effort (KB-CODE-13).
          groundingPolicy: brief.groundingPolicy ?? 'best-effort',
          // FU-CODE-1 (same seam class as KB-CODE-13): the channels pack reads
          // `brief.competitors` (the ADR 0355 P5 differentiation block) and
          // `brief.personaIds` (the persona-lens resolveVoice) off this
          // projection — both Array.isArray-guarded, so an omission silently
          // no-ops. The projection-contract test in
          // test/campaign-brief-kb-integration.test.ts pins every pack read.
          competitors: brief.competitors ?? [],
          personaIds: brief.personaIds ?? [],
          // CMP-05 (ADR 1273) — the channels pack checks the copy's offer terms against it.
          // Money rides as the host's exact major-unit strings (ISO 4217 exponents), so
          // the pack never converts minor units itself.
          offer: presentOffer(brief.offer),
        },
        // The kernel (ADR 0156) — channel generators (ADR 0157) echo it.
        // ADR 1020 D8 — a STALE kernel (the brief changed after it was approved)
        // is not a usable kernel: every reader here (channels, angles, the
        // production plan) would otherwise build on content the brief no longer
        // says. Readers get null and `kernelStale`, and refuse.
        // CMP-06 (ADR 1274 D4) — never the editor's user id.
        kernel: brief.kernelStale || !brief.kernel ? null : kernelForModel(brief.kernel),
        kernelStale: brief.kernelStale === true,
        // ADR 1020 D11 — the revision this context was assembled from; the kernel
        // promotion refuses `brief_changed` if the brief moved past it.
        briefVersion: brief.version ?? 1,
        // ADR 1020 (grade-code M3) — the kernel a new one would replace (its
        // generatedAt; null = none), so promotion can refuse a second approval.
        priorKernelAt: brief.kernel?.generatedAt ?? null,
        // ADR 0403 P2 — TESTED hooks only (human-attested via the promote
        // route; candidates are unvetted model output and feeding them back
        // into generation would be a self-reinforcing ungraded loop), capped
        // so the projection stays prompt-sized. Top-level sibling of `kernel`;
        // the projection pin lives in test/campaign-brief-kb-integration.test.ts.
        hooks: (await listHooks(tenantId, brief.orgId, { status: 'tested', limit: 20 }))
          .map((h) => ({ id: h.id, text: h.text, format: h.format, ...(h.angleId ? { angleId: h.angleId } : {}) })),
        // ADR-1347 D3 — with the client's rejected lines and why, for every reader of it.
        contextText: assembleBriefContextText(brief, personas, rejectedLinesSection(await listAllHooks(tenantId, brief.orgId))),
        // GEN-04 — the persona ids in the order the Audience section of
        // `contextText` lists them (the same `personas` array), so a generator can
        // point at ONE entry by its position. The context names personas by name
        // only; an id is not in it.
        personaOrder: personas.map((p) => p.id),
        // ADR 1347 D4 (GEN-04) — the labels a draft may be written for, from the same
        // `personas`. The generate node refuses any value outside them before its model call.
        labelOptions: channelLabelOptionsFrom(brief, personas),
        ...validateBrief(brief),
      };
    },

    /**
     * ADR-1347 D2 — an approved draft without the items a person rejected, for a
     * publishing step. The verdicts are those of the brief's client AND of the client
     * named, so naming another client cannot get round a rejection. Throws when the
     * brief is out of the run's scope, or there is no client to ask: a caller must not publish on an unread verdict.
     */
    draftVerdicts: async (args) => {
      const channel = CAMPAIGN_CHANNELS.find((c) => c === args.channel);
      if (!channel) throw new OpenwopError('validation_error', 'draftVerdicts needs a campaign channel.', 422, { field: 'channel' });
      const orgId = optStr(args.orgId);
      const briefId = optStr(args.briefId);
      const brief = briefId ? await getBrief(tenantId, briefId) : null;
      if (brief && !(await mayUseOrg(brief.orgId, undefined, 'workspace:read'))) throw notFound(brief.id);
      const orgIds = [...new Set([orgId, brief?.orgId].filter((o): o is string => !!o))];
      if (orgIds.length === 0) throw notFound(briefId ?? '');
      return { ...(await leaveOutRejected(tenantId, orgIds, channel, args.draft)) };
    },

    /** ADR 1020 D8 — note that a staged kernel waits for approval in this run, so
     *  the brief page can say so and link to it. Never writes the kernel. */
    markKernelReview: async (args) => {
      if (!(await scopedBrief(str(args.briefId), optStr(args.orgId), 'workspace:write'))) throw notFound(str(args.briefId));
      const runId = str(args.runId);
      if (!runId) return { marked: false };
      return { marked: await markKernelReview(tenantId, str(args.briefId), runId) };
    },

    /** Persist an APPROVED kernel (ADR 1020 D8: the promote-kernel node, after the approval). */
    setKernel: async (args) => {
      const kernel = args.kernel as MessagingKernel;
      // A refusal is a typed failure, as for the other writes: returning
      // `{brief:null}` let the kernel node report success with nothing saved.
      if (!(await scopedBrief(str(args.briefId), optStr(args.orgId), 'workspace:write'))) throw notFound(str(args.briefId));
      // ADR 1020 D11 — the promotion names the revision it was generated from.
      const expectedVersion = typeof args.expectedVersion === 'number' && Number.isInteger(args.expectedVersion) ? args.expectedVersion : undefined;
      const expectedPriorKernelAt = args.expectedPriorKernelAt === null || typeof args.expectedPriorKernelAt === 'string' ? args.expectedPriorKernelAt : undefined;
      const updated = await setKernel(tenantId, str(args.briefId), kernel, 'system', {
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
        ...(expectedPriorKernelAt === undefined ? {} : { expectedPriorKernelAt }),
      });
      return { brief: updated ?? null };
    },

    // ── ADR 0403 — market-intel reads + the nodes' narrow writes ────────────

    /** VOC evidence for a brief (quote-level, citation-carrying). Customer quotes,
     *  unless `subject` asks for competitor or market findings (ADR-1306 D1). */
    listVocEvidence: async (args) => {
      if (!(await scopedBrief(str(args.briefId), optStr(args.orgId)))) return { evidence: [] };
      const sentiment = optStr(args.sentiment);
      const subject = parseVocSubjectFilter(args.subject);
      return {
        evidence: await listVocEvidence(tenantId, str(args.briefId), {
          ...(sentiment && (VOC_SENTIMENTS as readonly string[]).includes(sentiment) ? { sentiment: sentiment as VocSentiment } : {}),
          ...(optStr(args.theme) ? { theme: optStr(args.theme)! } : {}),
          subject,
        }),
      };
    },

    /**
     * The extract-voc node's write (the setKernel precedent — ONE narrow,
     * validated write). Candidates are closed-world validated HERE (the TS
     * SSoT); invalid ones are dropped WITH a finding, and an all-dropped batch
     * is a typed failure — never success-with-empty (the grounding invariant).
     * Customer quotes only: a candidate with a `subject` is dropped with a finding,
     * because a person saves those (ADR-1306 D2).
     */
    persistVoc: async (args) => {
      const briefId = str(args.briefId);
      const brief = await scopedBrief(str(args.briefId), optStr(args.orgId), 'workspace:write');
      if (!brief) throw notFound(briefId);
      const raw = Array.isArray(args.candidates) ? (args.candidates as VocEvidenceInput[]) : [];
      const findings: ReturnType<typeof validateVocCandidate>[] = raw.map((c, i) => validateVocCandidate(c, i));
      const valid = findings.flatMap((f) => (f.ok ? [f.item] : []));
      const dropped = findings.flatMap((f) => (f.ok ? [] : [f.finding]));
      if (valid.length === 0) {
        throw new OpenwopError('validation_error', 'Every extracted candidate failed the grounding invariant (a quote must cite a resolvable source).', 422, { findings: dropped.slice(0, 10) });
      }
      const persisted = await persistVocEvidence(tenantId, brief.orgId, briefId, scope.actingUserId ?? 'agent', valid);
      return { evidence: persisted, droppedFindings: dropped };
    },

    /** Ad angles for a brief (each grounded in proofRefs → voc-evidence). */
    listAngles: async (args) => ({ angles: (await scopedBrief(str(args.briefId), optStr(args.orgId))) ? await listAngles(tenantId, str(args.briefId)) : [] }),

    /** The org hook bank (reads; promotion is a route-only HUMAN write). */
    listHooks: async (args) => {
      const status = optStr(args.status);
      return {
        hooks: await listHooks(tenantId, str(args.orgId), {
          ...(status && (HOOK_STATUSES as readonly string[]).includes(status) ? { status: status as HookStatus } : {}),
        }),
      };
    },

    /**
     * The generate-angles node's write (ADR 0403 P2). Closed-world: every
     * proofRef must resolve to a stored voc-evidence row of THIS brief at
     * persist time — the surface never trusts node/model-supplied ids. Invalid
     * candidates drop WITH findings; all-dropped is a typed 422. Angles persist
     * FIRST; their hook variants then project into the ORG bank as `candidate`
     * hooks with deterministic ids (idempotent, non-demoting) — a bank
     * emission failure is reported honestly, never fails the angles.
     */
    persistAngles: async (args) => {
      const briefId = str(args.briefId);
      const brief = await scopedBrief(str(args.briefId), optStr(args.orgId), 'workspace:write');
      if (!brief) throw notFound(briefId);
      const validIds = new Set((await listVocEvidence(tenantId, briefId)).map((e) => e.id));
      const raw = Array.isArray(args.candidates) ? (args.candidates as AngleCandidateInput[]) : [];
      const findings = raw.map((c, i) => validateAngleCandidate(c, i, validIds));
      const valid = findings.flatMap((f) => (f.ok ? [f.item] : []));
      const dropped = findings.flatMap((f) => (f.ok ? [] : [f.finding]));
      if (valid.length === 0) {
        throw new OpenwopError('validation_error', 'Every angle failed the grounding invariant (non-empty proofRefs resolving to stored evidence).', 422, { findings: dropped.slice(0, 10) });
      }
      const persisted = await persistAngles(tenantId, brief.orgId, briefId, scope.actingUserId ?? 'agent', valid);
      // MI-1 (grade pass): close the validate→put TOCTOU — evidence deleted
      // concurrently would leave a just-persisted angle dangling. Re-check and
      // roll back any angle whose refs no longer all resolve (finding, not
      // silence). The 409 route guard covers the human path; this covers the race.
      const postIds = new Set((await listVocEvidence(tenantId, briefId)).map((e) => e.id));
      const survivors: typeof persisted = [];
      for (const angle of persisted) {
        if (angle.proofRefs.every((r) => postIds.has(r))) { survivors.push(angle); continue; }
        await deleteAngle(tenantId, briefId, angle.id);
        dropped.push({ index: -1, field: 'proofRefs', message: `Angle '${angle.claim.slice(0, 60)}' lost a cited evidence row to a concurrent delete — rolled back.` });
      }
      if (survivors.length === 0) {
        throw new OpenwopError('validation_error', 'Every angle lost its cited evidence to a concurrent delete.', 422, { findings: dropped.slice(0, 10) });
      }
      const emittedHooks: unknown[] = [];
      const hookEmissionErrors: unknown[] = [];
      let skippedExistingHooks = 0;
      let skippedRejectedHooks = 0;
      for (const angle of survivors) {
        const r = await emitCandidateHooks(tenantId, brief.orgId, angle.id, angle.hookVariants, scope.actingUserId ?? 'agent');
        emittedHooks.push(...r.emitted);
        hookEmissionErrors.push(...r.errors);
        skippedExistingHooks += r.skippedExisting.length;
        skippedRejectedHooks += r.skippedRejected.length;
      }
      return { angles: survivors, droppedFindings: dropped, emittedHooks, skippedExistingHooks, skippedRejectedHooks, hookEmissionErrors };
    },

    /**
     * ADR 1270 D3 — the generate-copy-bank node's write. The brief is read with
     * write access in its org; each line's format and length are re-checked here
     * (never trusted from the node), and each lands in the ORG bank as a
     * `candidate` hook pointing back at the brief. A line already in the bank is
     * reported, not re-added. Candidates feed nothing back into generation: only
     * a person's promotion to `tested` does.
     */
    persistCopyBank: async (args) => {
      const briefId = str(args.briefId);
      const brief = await scopedBrief(briefId, optStr(args.orgId), 'workspace:write');
      if (!brief) throw notFound(briefId);
      const lines = Array.isArray(args.lines) ? (args.lines as CopyBankLineInput[]) : [];
      const r = await emitCopyBankLines(tenantId, brief.orgId, briefId, lines, scope.actingUserId ?? 'agent');
      const line = (h: { id: string; text: string; format: string }) => ({ id: h.id, text: h.text, format: h.format });
      return { emitted: r.emitted.map(line), alreadyInBank: r.alreadyInBank, refused: r.refused, errors: r.errors };
    },

    // ── ADR 0403 Phase 3 — targeting packs ──────────────────────────────────

    /** THE pack for a brief+platform (null when absent). */
    getTargetingPack: async (args) => {
      const platform = optStr(args.platform);
      if (!isTargetingPlatform(platform)) return { pack: null };
      if (!(await scopedBrief(str(args.briefId), optStr(args.orgId)))) return { pack: null };
      return { pack: await getTargetingPack(tenantId, str(args.briefId), platform) };
    },

    listTargetingPacks: async (args) => ({ packs: (await scopedBrief(str(args.briefId), optStr(args.orgId))) ? await listTargetingPacks(tenantId, str(args.briefId)) : [] }),

    /**
     * The build-targeting node's write. Closed-world: platform enum +
     * every evidenceRef resolves to stored voc-evidence of THIS brief at
     * persist time. A failed candidate is a typed 422 (single-item op —
     * there is no partial batch to drop from). Deterministic brief+platform
     * key: a re-run replaces, never duplicates.
     */
    persistTargeting: async (args) => {
      const briefId = str(args.briefId);
      const brief = await scopedBrief(str(args.briefId), optStr(args.orgId), 'workspace:write');
      if (!brief) throw notFound(briefId);
      const validIds = new Set((await listVocEvidence(tenantId, briefId)).map((e) => e.id));
      const verdict = validateTargetingCandidate((args.candidate ?? {}) as TargetingCandidateInput, validIds);
      if (!verdict.ok) {
        throw new OpenwopError('validation_error', `Targeting pack failed the grounding invariant: ${verdict.finding.message}`, 422, { finding: verdict.finding });
      }
      return { pack: await persistTargetingPack(tenantId, brief.orgId, briefId, scope.actingUserId ?? 'agent', verdict.item) };
    },
  };
}
