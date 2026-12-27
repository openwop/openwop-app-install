/**
 * Creative Briefs routes (ADR 0353) — org-scoped, toggle+RBAC gated:
 *   read  (list/get/versions/diff/pdf)      → workspace:read
 *   write (create/update/transition/delete/build/moodboard) → workspace:write
 * Approval (`review → approved`) is privileged (`host:members:manage`) — an
 * approved brief is externally shareable (the documents-status precedent).
 * PDF export composes the ADR 0057 markdown→PDF renderer over a deterministic
 * brief→markdown projection (no new render stack).
 */

import { getGroundingSettings, setGroundingSettings } from './groundingSettings.js';
import type { Request } from 'express';
import { ownerStampFromRequest } from '../../host/runOwner.js';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { OpenwopError } from '../../types.js';
import { authorizeOrgScope, optionalString } from '../featureRoute.js';
import { renderMarkdownToPdf } from '../documents/render.js';
import { purgeLinksForResource } from '../sharing/sharingService.js';
import { readAssetAs } from '../media/mediaService.js';
import { callerSubject } from '../../host/requestSubject.js';
import {
  listBriefs, getBrief, createBrief, updateBrief, transitionBrief, deleteBrief,
  listVersions, diffVersions, assembleMoodBoard, validateBriefContent, mergeBriefContent, extractBriefContent,
  type BriefContentInput,
} from './creativeBriefsService.js';
import { renderForBrief, renderVariantsForBrief, listRenders, deleteRender, type RenderBriefArgs } from './render/renderService.js';
import { listTemplates } from './render/templates.js';
import type { CreativeBrief } from './types.js';
import { buildRunRecord, dispatchRunInBackground } from '../../host/runDispatch.js';
import { chargedAdmission, insertRunWithStartContext } from '../../host/runInsert.js';
import { seedRunVariables } from '../../host/variablesRuntime.js';
import { refuseRunAdmission, runAdmissionFor, runQuotaMiddleware } from '../../middleware/rateLimit.js';
import { AdmissionRefusedError } from '../../storage/storage.js';
import { CREATIVE_BRIEFS_REEL_ID } from './reelWorkflow.js';
import { runLinks } from '../../middleware/protocolVersion.js';
import { resolveHeadlessAiDescribed, resolveHeadlessAiForSpec } from '../../host/headlessAi.js';
import { runJudgeEval, FIDELITY_RULESET_VERSION, type ProviderErrorSummary } from '../../host/creativeFidelity/index.js';
import { createLogger } from '../../observability/logger.js';
import { listSecretRefs } from '../../byok/secretResolver.js';
import { byokRunConfigurable } from '../../host/runCredentials.js';
import { explicitRefNamesOtherProvider, isManagedRef, pickCredentialRef } from '../../aiProviders/credentialRefLadder.js';

const FEATURE = { toggleId: 'creative-briefs', label: 'Creative Briefs' };
const log = createLogger('creative-briefs.routes');
/** Workspaces with a judge check in flight on this instance (spend guard). */
const judgeChecksRunning = new Set<string>();

/** The provider's status and codes for the log line; its message is never logged. */
const providerErrorFields = (e: ProviderErrorSummary | undefined): Record<string, unknown> =>
  (e ? { ...(e.status !== undefined ? { providerStatus: e.status } : {}), providerCodes: e.codes.join(',') } : {});

const ORG = '/host/openwop-app/creative-briefs/orgs/:orgId';

/** The only video provider wired on this host (`aiProvidersHost` VIDEO_PROVIDERS). */
const REEL_PROVIDER = 'replicate';

/** The reel ratios the generate-reel node can request (its `REEL_DIMENSIONS`). */
const REEL_ASPECT_RATIOS = new Set(['9:16', '16:9', '1:1']);

/**
 * ADR 1039 D2 (CB82WF-2) — the reel's video key, decided BEFORE a run exists.
 * Video generation is BYOK-only and `callVideoGenerator` needs an explicit ref,
 * so a launch that has none can only fail after it was admitted and charged.
 * This picks the ref with the ladder the dispatch applies (`pickCredentialRef`),
 * run here over the WORKSPACE's stored ref names (the ADR 0706 ignition
 * pre-flight precedent), and refuses a ref named for another vendor. The caller
 * then registers the pick on the run (`byokRunConfigurable`), because a run's
 * secret set holds only declared refs: a ref passed as an input alone resolves
 * to nothing at dispatch (`host/runCredentials.ts`). Names only here; the
 * cleartext is read, and policy enforced, by `callVideoGenerator` alone. `mock`
 * is the test seam and is refused unless the seam is on.
 */
export async function resolveReelCredential(tenantId: string, provider: string, explicit: string | undefined): Promise<string | undefined> {
  const { CREDENTIAL_PROVIDERS, mockProviderEnabled } = await import('../../aiProviders/aiProvidersHost.js');
  if (provider === 'mock' && mockProviderEnabled()) return explicit;
  if (provider !== REEL_PROVIDER) {
    throw new OpenwopError('validation_error', `Reels are generated with ${REEL_PROVIDER}.`, 400, { field: 'provider' });
  }
  const refusal = (): OpenwopError => new OpenwopError(
    'credential_required',
    'Reels need a Replicate key in this workspace. A host administrator can add one in the Secrets Vault, at workspace scope, named "replicate" or starting with "replicate:".',
    422,
    { provider: REEL_PROVIDER },
  );
  if (explicit && (isManagedRef(explicit) || explicitRefNamesOtherProvider(REEL_PROVIDER, explicit, CREDENTIAL_PROVIDERS) !== null)) throw refusal();
  const pick = pickCredentialRef(REEL_PROVIDER, explicit, await listSecretRefs({ tenantId }));
  if (pick.ref === null) throw refusal();
  return pick.ref;
}

type Scope = 'workspace:read' | 'workspace:write' | 'host:members:manage';

/** Resolve the mood board's asset ids → display names via the media service.
 *  Deleted / foreign ids simply don't resolve, so they drop from any render
 *  (CB-CODE-6 / CS-DATA-10 — no dead `masset:` ids on an export). ADR 1211 D5.1 —
 *  neither does a private project's file for a `subject` who cannot open the project;
 *  `undefined` is the public page, whose reader is nobody. */
export async function resolveMoodBoardNames(b: CreativeBrief, subject: string | undefined): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const item of b.moodBoard) {
    const a = await readAssetAs(b.tenantId, b.orgId, item.mediaAssetId, subject);
    if (a) names.set(item.mediaAssetId, a.name);
  }
  return names;
}

/** Deterministic brief → markdown projection. Mood-board items render by
 *  RESOLVED asset name only — raw `masset:` ids never print, and unresolvable
 *  ids are dropped (CB-CODE-6). `audience: 'internal'` (the authed PDF) keeps
 *  the selection notes + the internal needsAsset note; `'shared'` (the public
 *  page) renders neither. The PDF renderer owns its visible title; only that
 *  producer passes includeTitle:false. Other Markdown keeps its H1. */
/** PRO-05 — who a brief PDF is written for. `internal` is the team's own copy.
 *  `agency` is the whole brief without the team's working notes. `contractor` is
 *  what a person needs to make the asset: no messaging strategy and no reasons
 *  behind the directions. */
export type BriefPdfAudience = 'internal' | 'contractor' | 'agency';
export const BRIEF_PDF_AUDIENCES: readonly BriefPdfAudience[] = ['internal', 'contractor', 'agency'];
const OUTSIDE_LABEL: Record<Exclude<BriefPdfAudience, 'internal'>, string> = { contractor: 'Contractor', agency: 'Agency' };

export function briefToMarkdown(b: CreativeBrief, opts: { moodBoardNames: ReadonlyMap<string, string>; audience: BriefPdfAudience | 'shared'; includeTitle?: boolean }): string {
  const internal = opts.audience === 'internal';
  const production = opts.audience === 'contractor';
  const lines: string[] = [
    ...(opts.includeTitle === false ? [] : [`# ${b.title}`, '']),
    `**Asset type:** ${b.assetType} · **Status:** ${b.status} · **Version:** ${b.version}`,
    // A copy leaving the team names its reader, and says so when nobody has approved it.
    ...(opts.audience === 'contractor' || opts.audience === 'agency'
      ? ['', `**Prepared for:** ${OUTSIDE_LABEL[opts.audience]}${b.status === 'approved' ? '' : ' · **Not approved yet.** Do not start work from this copy.'}`]
      : []),
    '',
    '## Scene',
    b.sceneDescription,
  ];
  if (b.subject) lines.push('', '## Subject', b.subject);
  if (b.composition) lines.push('', '## Composition', b.composition);
  if (b.cameraAngle || b.lighting) lines.push('', '## Camera & lighting', [b.cameraAngle, b.lighting].filter(Boolean).join(' · '));
  if (b.brandPalette?.length) lines.push('', '## Brand palette', b.brandPalette.join(', '));
  if (b.messagingIntent && !production) lines.push('', '## Messaging intent', b.messagingIntent);
  if (b.platformSpec) lines.push('', '## Platform spec', [b.platformSpec.platform, b.platformSpec.format, b.platformSpec.widthPx && b.platformSpec.heightPx ? `${b.platformSpec.widthPx} × ${b.platformSpec.heightPx} px` : '', b.platformSpec.textRulePct !== undefined ? `text ≤ ${b.platformSpec.textRulePct}%` : ''].filter(Boolean).join(' · '));
  if (b.directions.length > 0) {
    lines.push('', '## Creative directions');
    for (const d of b.directions) lines.push(`- **${d.label}**${d.rationale && !production ? ` — ${d.rationale}` : ''}`);
  }
  const board = b.moodBoard
    .map((m) => ({ name: opts.moodBoardNames.get(m.mediaAssetId), note: m.note }))
    .filter((m): m is { name: string; note: string | undefined } => Boolean(m.name));
  if (board.length > 0) {
    lines.push('', '## Mood board');
    for (const m of board) lines.push(`- ${m.name}${internal && m.note ? ` — ${m.note}` : ''}`);
  }
  if (internal && b.needsAssetNote) lines.push('', '> ' + b.needsAssetNote);
  return lines.join('\n');
}

/** The SHARED/public projection (CB-CODE-6) — resolvable asset names only, no
 *  internal notes. The sharing resolver's one entry point. */
export async function briefToSharedMarkdown(b: CreativeBrief): Promise<string> {
  return briefToMarkdown(b, { moodBoardNames: await resolveMoodBoardNames(b, undefined), audience: 'shared' });
}

export function registerCreativeBriefsRoutes(deps: RouteDeps): void {
  const { app, storage, hostSuite } = deps;
  const authz = (req: Request, scope: Scope) => authorizeOrgScope(req, FEATURE, scope);
  const notFound = (briefId: string): OpenwopError => new OpenwopError('not_found', 'Creative brief not found.', 404, { briefId });

  // ADR 0945 Q1 — the client's product-grounding settings (edit mode opt-in).
  // Reading needs membership; changing needs the client org's admin authority.
  app.get(`${ORG}/grounding-settings`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      res.json(await getGroundingSettings(tenantId, orgId));
    } catch (err) { next(err); }
  });
  app.put(`${ORG}/grounding-settings`, async (req, res, next) => {
    try {
      const { orgId, tenantId, user } = await authz(req, 'host:members:manage');
      const body = (req.body ?? {}) as { editModeEnabled?: unknown };
      if (typeof body.editModeEnabled !== 'boolean') throw new OpenwopError('validation_error', '`editModeEnabled` must be true or false.', 400, { field: 'editModeEnabled' });
      res.json(await setGroundingSettings(tenantId, orgId, user.userId, { editModeEnabled: body.editModeEnabled }));
    } catch (err) { next(err); }
  });

  // ADR 0945 P2 — the judge check: the fixture's known-bad edits sent to a real
  // vision model on the caller's own BYOK key. The caller names
  // {provider, model, credentialRef}, or sends none of them to test whatever
  // the fidelity check would use today. It spends the workspace's key, so it
  // needs admin authority, and one runs at a time per workspace.
  app.post(`${ORG}/fidelity/judge-check`, async (req, res, next) => {
    try {
      const { tenantId, user } = await authz(req, 'host:members:manage');
      const body = (req.body ?? {}) as { provider?: unknown; model?: unknown; credentialRef?: unknown };
      const named = [body.provider, body.model, body.credentialRef].filter((v) => v !== undefined).length;
      if (named !== 0 && named !== 3) throw new OpenwopError('validation_error', 'Send provider, model and credentialRef together, or none of them.', 400, { field: 'provider' });
      const described = named === 3
        ? await resolveHeadlessAiForSpec({ tenantId, actorId: user.userId }, body, 'image')
        : await resolveHeadlessAiDescribed(tenantId, 'image', { featureId: FEATURE.toggleId, actingSubject: user.userId });
      if (!described) throw new OpenwopError('validation_error', 'No vision-capable AI provider is available. Choose one of your AI keys and a vision model.', 422, { reason: 'no_vision_provider' });
      if (judgeChecksRunning.has(tenantId)) throw new OpenwopError('conflict', 'A judge check is already running for this workspace.', 409, {});
      judgeChecksRunning.add(tenantId);
      try {
        const report = await runJudgeEval(described.dispatch);
        log.info('fidelity_judge_check', {
          tenantId, provider: described.provider, model: described.model, route: described.route,
          calls: report.calls, completed: report.completed, passed: report.passed,
          cases: report.cases.map((c) => `${c.id}:${c.error ?? c.outcome}:${c.passed ? 'ok' : 'miss'}`).join(','),
          ...providerErrorFields(report.cases.find((c) => c.providerError)?.providerError),
        });
        res.json({ provider: described.provider, ...(described.model ? { model: described.model } : {}), route: described.route, rulesetVersion: FIDELITY_RULESET_VERSION, checkedAt: new Date().toISOString(), ...report });
      } finally { judgeChecksRunning.delete(tenantId); }
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/briefs`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      res.json({ briefs: await listBriefs(tenantId, orgId) });
    } catch (err) { next(err); }
  });

  app.post(`${ORG}/briefs`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as BriefContentInput & { mode?: unknown; base?: unknown; kernel?: unknown; platform?: unknown };
      // ADR 0353 P2 — the three ported build modes. `manual` (default) uses the
      // body fields; `extraction` projects a campaign kernel; `merge` overlays
      // sparse fields onto a base.
      let content: BriefContentInput = body;
      if (body.mode === 'extraction') {
        content = extractBriefContent({
          ...(optionalString(body.title) ? { title: optionalString(body.title) } : {}),
          ...(optionalString(body.assetType) ? { assetType: optionalString(body.assetType) } : {}),
          ...(body.kernel && typeof body.kernel === 'object' ? { kernel: body.kernel as Record<string, string> } : {}),
          ...(optionalString(body.platform) ? { platform: optionalString(body.platform) } : {}),
        });
      } else if (body.mode === 'merge') {
        if (!body.base || typeof body.base !== 'object') throw new OpenwopError('validation_error', '`base` is required for merge mode.', 400, { field: 'base' });
        content = mergeBriefContent(body.base as BriefContentInput, body);
      }
      const brief = await createBrief(tenantId, orgId, user.userId, content);
      res.status(201).json(brief);
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/briefs/:briefId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const b = await getBrief(tenantId, orgId, req.params.briefId);
      if (!b) throw notFound(req.params.briefId);
      res.json({ ...b, issues: validateBriefContent(b) });
    } catch (err) { next(err); }
  });

  app.patch(`${ORG}/briefs/:briefId`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const before = await getBrief(tenantId, orgId, req.params.briefId);
      const b = await updateBrief(tenantId, orgId, req.params.briefId, user.userId, (req.body ?? {}) as BriefContentInput);
      // A content edit demoted an approved brief → purge its share links
      // (fail-closed: an externally shared brief never silently drifts).
      if (before?.status === 'approved' && b.status !== 'approved') {
        await purgeLinksForResource(tenantId, 'creative_brief', b.briefId);
      }
      res.json(b);
    } catch (err) { next(err); }
  });

  app.post(`${ORG}/briefs/:briefId/transition`, async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { status?: unknown };
      // Approval is privileged; other transitions stay at write.
      const scope: Scope = body.status === 'approved' ? 'host:members:manage' : 'workspace:write';
      const { user, orgId, tenantId } = await authz(req, scope);
      const before = await getBrief(tenantId, orgId, req.params.briefId);
      const b = await transitionBrief(tenantId, orgId, req.params.briefId, user.userId, body.status);
      if (before?.status === 'approved' && b.status !== 'approved') {
        await purgeLinksForResource(tenantId, 'creative_brief', b.briefId);
      }
      res.json(b);
    } catch (err) { next(err); }
  });

  app.delete(`${ORG}/briefs/:briefId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      // ADR 1039 D6 — `deleteBrief` owns every cascade (versions, usage refs,
      // share links, render records, comment threads), so no caller can skip one.
      const ok = await deleteBrief(tenantId, orgId, req.params.briefId);
      if (!ok) throw notFound(req.params.briefId);
      res.status(204).end();
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/briefs/:briefId/versions`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      res.json({ versions: await listVersions(tenantId, orgId, req.params.briefId) });
    } catch (err) { next(err); }
  });

  // Field-level diff between two versions (?from=2&to=5).
  app.get(`${ORG}/briefs/:briefId/diff`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const all = await listVersions(tenantId, orgId, req.params.briefId);
      const from = all.find((v) => v.version === Number(req.query.from));
      const to = all.find((v) => v.version === Number(req.query.to));
      if (!from || !to) throw new OpenwopError('not_found', 'Version not found.', 404, { from: req.query.from, to: req.query.to });
      res.json({ changes: diffVersions(from, to) });
    } catch (err) { next(err); }
  });

  // ADR 0353 P3 — assemble the mood board via media's weighted selection.
  app.post(`${ORG}/briefs/:briefId/moodboard`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as { product?: unknown; industry?: unknown; useCase?: unknown; personaIds?: unknown; limit?: unknown };
      const before = await getBrief(tenantId, orgId, req.params.briefId);
      const b = await assembleMoodBoard(tenantId, orgId, req.params.briefId, user.userId, {
        ...(optionalString(body.product) ? { product: optionalString(body.product) } : {}),
        ...(optionalString(body.industry) ? { industry: optionalString(body.industry) } : {}),
        ...(optionalString(body.useCase) ? { useCase: optionalString(body.useCase) } : {}),
        ...(Array.isArray(body.personaIds) ? { personaIds: body.personaIds.filter((x): x is string => typeof x === 'string') } : {}),
        ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
      }, callerSubject(req));
      // CB-CODE-1 — assembly demoted an approved brief → purge its share links,
      // exactly like the PATCH content-edit flow above.
      if (before?.status === 'approved' && b.status !== 'approved') {
        await purgeLinksForResource(tenantId, 'creative_brief', b.briefId);
      }
      res.json(b);
    } catch (err) { next(err); }
  });

  // ADR 0353 P4 — PDF export (bytes, direct — the doc-editor export precedent).
  app.post(`${ORG}/briefs/:briefId/pdf`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      const b = await getBrief(tenantId, orgId, req.params.briefId);
      if (!b) throw notFound(req.params.briefId);
      // PRO-05 — absent means the team's own copy, as before; anything else must be a known reader.
      const asked = (req.body as { audience?: unknown } | undefined)?.audience;
      const audience = asked === undefined || asked === null ? 'internal' : BRIEF_PDF_AUDIENCES.find((a) => a === asked);
      if (!audience) throw new OpenwopError('validation_error', `audience must be one of: ${BRIEF_PDF_AUDIENCES.join(', ')}.`, 400, { field: 'audience' });
      const pdf = await renderMarkdownToPdf(briefToMarkdown(b, { moodBoardNames: await resolveMoodBoardNames(b, callerSubject(req)), audience, includeTitle: false }), { title: b.title });
      res.setHeader('content-type', 'application/pdf');
      res.setHeader('content-disposition', `attachment; filename="${b.title.replace(/[^\w.-]+/g, '_').slice(0, 80)}${audience === 'internal' ? '' : `_${audience}`}.pdf"`);
      res.send(pdf);
    } catch (err) { next(err); }
  });

  // ── ADR 0399 — ad-layout renders ──────────────────────────────────────────

  // The static template catalog (geometry + safe zones) — the FE gallery +
  // safe-zone overlay draw from this, never from a server SVG.
  app.get(`${ORG}/render-templates`, async (req, res, next) => {
    try {
      await authz(req, 'workspace:read');
      res.json({ templates: listTemplates() });
    } catch (err) { next(err); }
  });

  // Render one template, or fan a template family (`templateIds`) — one brief,
  // N platform-correct creatives (ADR 0399 §3).
  app.post(`${ORG}/briefs/:briefId/renders`, async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const body = (req.body ?? {}) as Partial<RenderBriefArgs> & { templateIds?: unknown };
      const common = {
        briefId: req.params.briefId,
        ...(body.directionIndex !== undefined ? { directionIndex: Number(body.directionIndex) } : {}),
        ...(body.copy && typeof body.copy === 'object' ? { copy: body.copy } : {}),
        ...(body.layers && typeof body.layers === 'object' ? { layers: body.layers } : {}),
        ...(body.overrides !== undefined ? { overrides: body.overrides } : {}),
        ...(body.brandId !== undefined ? { brandId: body.brandId } : {}),
        ...(body.animate !== undefined ? { animate: body.animate } : {}),
      };
      if (Array.isArray(body.templateIds)) {
        const result = await renderVariantsForBrief(tenantId, orgId, user.userId, { ...common, templateIds: body.templateIds, subject: callerSubject(req) });
        res.status(201).json(result);
        return;
      }
      const templateId = optionalString(body.templateId);
      if (!templateId) throw new OpenwopError('validation_error', 'Provide `templateId` (one render) or `templateIds` (variant fan-out).', 400, { field: 'templateId' });
      const render = await renderForBrief(tenantId, orgId, user.userId, { ...common, templateId, subject: callerSubject(req) });
      res.status(201).json(render);
    } catch (err) { next(err); }
  });

  // ADR 0411 P3b — "Generate reel" (text-to-video). Video is slow (30–120 s), so
  // this is the ASYNC lane: it launches the pinned single-node reel workflow (the
  // P3a generate-reel node, boundary-clean over ctx) as a RUN and returns 202 +
  // the run's status/events URLs; the FE polls, then the reel render appears in
  // the brief's renders list. A sync route would force a creative-briefs→
  // aiProviders adapter import — the coupling the node avoids (ADR 0411 P3b).
  // ADR 0987 D3 — a run-creating route: per-minute and per-day windows and the
  // caller's concurrency scope, like every other HTTP run lane (it had none).
  app.post(`${ORG}/briefs/:briefId/reel`, runQuotaMiddleware(), async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authz(req, 'workspace:write');
      const briefId = req.params.briefId;
      const brief = await getBrief(tenantId, orgId, briefId);
      if (!brief) throw new OpenwopError('not_found', 'Creative brief not found.', 404, { briefId });
      const body = (req.body ?? {}) as { directionIndex?: unknown; aspectRatio?: unknown; durationSeconds?: unknown; provider?: unknown; credentialRef?: unknown };
      const aspectRatio = optionalString(body.aspectRatio);
      if (aspectRatio && !REEL_ASPECT_RATIOS.has(aspectRatio)) {
        throw new OpenwopError('validation_error', `\`aspectRatio\` must be one of: ${[...REEL_ASPECT_RATIOS].join(', ')}.`, 400, { field: 'aspectRatio' });
      }
      const provider = optionalString(body.provider) ?? REEL_PROVIDER;
      const credentialRef = await resolveReelCredential(tenantId, provider, optionalString(body.credentialRef));
      const wf = await hostSuite.workflowCatalog.getWorkflow(CREATIVE_BRIEFS_REEL_ID);
      if (!wf) throw new OpenwopError('internal_error', 'creative-briefs reel workflow is not registered.', 500, {});
      const inputs: Record<string, unknown> = {
        orgId, briefId, provider,
        ...(typeof body.directionIndex === 'number' ? { directionIndex: body.directionIndex } : {}),
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(typeof body.durationSeconds === 'number' ? { durationSeconds: body.durationSeconds } : {}),
        ...(credentialRef ? { credentialRef } : {}),
      };
      const run = buildRunRecord({
        workflowId: CREATIVE_BRIEFS_REEL_ID,
        tenantId,
        inputs,
        metadata: { source: 'creative-briefs-reel', briefId },
        // ADR 1039 D2 (grade-code B1) — register the picked key on the run, or
        // prepareRunSecrets leaves it out of the run's secret set.
        configurable: byokRunConfigurable(credentialRef),
        ...(user.userId ? { actingUserId: user.userId } : {}),
        owner: ownerStampFromRequest(req),
      });
      // ADR 0551 P1 — `enqueueDispatch`: the 202 below promises a start.
      // ADR 0987 D3 — the plan's monthly run limit and the caller's concurrency
      // slot, counted in the insert (D2); a full scope wrote nothing.
      try {
        await insertRunWithStartContext(storage, run, { admission: chargedAdmission(runAdmissionFor(req)), definition: wf.definition, enqueueDispatch: true });
      } catch (err) {
        if (err instanceof AdmissionRefusedError) {
          refuseRunAdmission(req, res);
          return;
        }
        throw err;
      }
      seedRunVariables(run.runId, wf.definition.variables, inputs);
      res.status(202).json({
        runId: run.runId,
        status: 'pending',
        // ADR 0669: links follow the cut (`runLinks`), never a `/v1` literal.
        ...runLinks(`${req.protocol}://${req.get('host')}`, run.runId, run.tenantId),
      });
      dispatchRunInBackground({ storage, run, definition: wf.definition, hostSuite });
    } catch (err) { next(err); }
  });

  app.get(`${ORG}/briefs/:briefId/renders`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:read');
      res.json({ renders: await listRenders(tenantId, orgId, req.params.briefId) });
    } catch (err) { next(err); }
  });

  app.delete(`${ORG}/briefs/:briefId/renders/:renderId`, async (req, res, next) => {
    try {
      const { orgId, tenantId } = await authz(req, 'workspace:write');
      const ok = await deleteRender(tenantId, orgId, req.params.briefId, req.params.renderId);
      if (!ok) throw new OpenwopError('not_found', 'Render not found.', 404, { renderId: req.params.renderId });
      res.status(204).end();
    } catch (err) { next(err); }
  });

}
