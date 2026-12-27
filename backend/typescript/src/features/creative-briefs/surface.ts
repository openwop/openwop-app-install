/**
 * `ctx.features['creative-briefs']` (ADR 0353 P2) — the workflow surface the
 * campaign channel generator composes: when the toggle is ON, generated
 * creative-brief drafts become MANAGED entities (lifecycle/versions/sharing)
 * instead of transient run artifacts. Same toggle + tenant scoping as the
 * routes (the surface gate lives in the feature registration).
 */
import type { BundleScope } from '../../host/inMemorySurfaces.js';
import { surfaceStr as str, type FeatureSurface } from '../../host/featureSurfaces.js';
import { runFileReader } from '../../host/accessControlService.js';
import { runFileMaker } from '../../host/actingRun.js';
import { OpenwopError } from '../../types.js';
import { createBrief, listBriefs, getBrief } from './creativeBriefsService.js';
import { assertRenderCapacity, getRender, renderForBrief, renderVariantsForBrief, reelPromptForBrief, storeReelRender } from './render/renderService.js';
import { listTemplates } from './render/templates.js';
import { assertEditModeEnabled } from './groundingSettings.js';
import { assertProductGroundedEnabled, productShotSource, composeProductShot, checkFidelity, protectionMask } from './fidelityService.js';
import type { FeatureSurfaceOrgPolicy } from '../../host/featureSurfaces.js';

/** Every method that writes, or that a paid call follows, asks what its HTTP
 *  door asks (`workspace:write`). ADR 0945 P1 named the product-grounded four;
 *  ADR 1039 D1 (CB82WF-1) closed the gap it filed for the older ones, which let
 *  a Viewer's run create, render and reach the paid reel lane. `reelPrompt` is
 *  the reel node's first host call, so it is where a Viewer is refused before
 *  the video is paid for. Only `list`, `get` and `listRenderTemplates` keep the
 *  membership floor; `adr1039-creative-briefs-write-floor.test.ts` fails on any
 *  method that is neither. */
export const CREATIVE_BRIEFS_SURFACE_POLICY: FeatureSurfaceOrgPolicy = {
  methodScopes: {
    create: 'workspace:write', render: 'workspace:write', renderVariants: 'workspace:write',
    reelPrompt: 'workspace:write', storeReel: 'workspace:write',
    productShotSource: 'workspace:write', composeProductShot: 'workspace:write', checkFidelity: 'workspace:write', protectionMask: 'workspace:write',
  },
};

function requireOrg(args: Record<string, unknown>): string {
  const orgId = str(args.orgId);
  if (!orgId) throw new OpenwopError('validation_error', 'Field `orgId` is required.', 400, { field: 'orgId' });
  return orgId;
}

export function buildCreativeBriefsSurface(scope: BundleScope): FeatureSurface {
  const tenantId = scope.tenantId;
  const reader = runFileReader(scope); // ADR 1211 D5.1 — whose project files this run may open
  const maker = () => runFileMaker(scope); // the same, for a step that makes a file from them
  return {
    create: async (args) => {
      const orgId = str(args.orgId);
      if (!orgId) throw new OpenwopError('validation_error', 'Field `orgId` is required.', 400, { field: 'orgId' });
      // ADR 1039 D5 (CB82WF-5) — the surface's one attribution rule, never a
      // caller-supplied `args.actor` (any workflow could write any member's id).
      const brief = await createBrief(tenantId, orgId, scope.actingUserId ?? scope.runId ?? 'workflow', {
        title: args.title, assetType: args.assetType, sceneDescription: args.sceneDescription, subject: args.subject,
        composition: args.composition, cameraAngle: args.cameraAngle, lighting: args.lighting,
        brandPalette: args.brandPalette, messagingIntent: args.messagingIntent,
        platformSpec: args.platformSpec, directions: args.directions, moodBoard: args.moodBoard,
        campaignBriefId: args.campaignBriefId,
      });
      return { brief };
    },
    list: async (args) => {
      const orgId = str(args.orgId);
      if (!orgId) throw new OpenwopError('validation_error', 'Field `orgId` is required.', 400, { field: 'orgId' });
      return { briefs: await listBriefs(tenantId, orgId) };
    },
    get: async (args) => {
      const orgId = str(args.orgId);
      const b = await getBrief(tenantId, orgId, str(args.briefId));
      return { found: !!b, ...(b ? { brief: b } : {}) };
    },
    // ADR 0399 — the layout-template catalog (static geometry; the node's
    // template-id vocabulary comes from HERE, never a prompt hand-copy).
    listRenderTemplates: async () => ({ templates: listTemplates() }),
    // ADR 0399 §2/§3 — deterministic render(s) stored as media assets. Bytes
    // never cross the node result boundary (the ADR 0115 seam precedent): the
    // node gets ids + warnings, the library owns the pixels.
    render: async (args) => {
      const orgId = str(args.orgId);
      if (!orgId) throw new OpenwopError('validation_error', 'Field `orgId` is required.', 400, { field: 'orgId' });
      const record = await renderForBrief(tenantId, orgId, scope.actingUserId ?? scope.runId ?? 'workflow', {
        briefId: str(args.briefId),
        ...(await maker()),
        templateId: str(args.templateId),
        ...(typeof args.directionIndex === 'number' ? { directionIndex: args.directionIndex } : {}),
        ...(args.copy && typeof args.copy === 'object' ? { copy: args.copy as Record<string, unknown> } : {}),
        ...(args.layers && typeof args.layers === 'object' ? { layers: args.layers as Record<string, unknown> } : {}),
        ...(args.overrides !== undefined ? { overrides: args.overrides } : {}),
        ...(args.brandId !== undefined ? { brandId: args.brandId } : {}),
      });
      return { render: record, mediaAssetId: record.mediaAssetId, warnings: record.warnings };
    },
    // ADR 0411 P3 — the reel (video) legs, split so the generate-reel node can
    // gate video generation between them (derive → generate → store).
    // ADR 1039 D3 — the last host call before the paid video, so it also decides
    // whether the video may be paid for: a retried node whose render already
    // exists gets it back (no second video), and a brief at its cap is refused.
    reelPrompt: async (args) => {
      const orgId = str(args.orgId);
      if (!orgId) throw new OpenwopError('validation_error', 'Field `orgId` is required.', 400, { field: 'orgId' });
      const brief = await getBrief(tenantId, orgId, str(args.briefId));
      if (!brief) throw new OpenwopError('not_found', 'Creative brief not found.', 404, { briefId: str(args.briefId) });
      const renderId = str(args.renderId);
      if (renderId) {
        // Only a stored REEL under the deterministic `crender:` id (storeReelRender's own rule).
        const existing = renderId.startsWith('crender:') ? await getRender(tenantId, orgId, brief.briefId, renderId) : null;
        if (existing?.reel) return { prompt: existing.reel.prompt, existing };
      }
      await assertRenderCapacity(tenantId, orgId, brief.briefId);
      return { prompt: reelPromptForBrief(brief, typeof args.directionIndex === 'number' ? args.directionIndex : undefined) };
    },
    storeReel: async (args) => {
      const orgId = str(args.orgId);
      if (!orgId) throw new OpenwopError('validation_error', 'Field `orgId` is required.', 400, { field: 'orgId' });
      const record = await storeReelRender({
        tenantId, orgId,
        briefId: str(args.briefId),
        actor: scope.actingUserId ?? scope.runId ?? 'workflow',
        videoAssetId: str(args.videoAssetId),
        prompt: str(args.prompt),
        ...(str(args.renderId) ? { renderId: str(args.renderId) } : {}),
        ...(str(args.aspectRatio) ? { aspectRatio: str(args.aspectRatio) } : {}),
        ...(typeof args.durationSeconds === 'number' ? { durationSeconds: args.durationSeconds } : {}),
        ...(typeof args.directionIndex === 'number' ? { directionIndex: args.directionIndex } : {}),
        ...(str(args.provider) ? { provider: str(args.provider) } : {}),
      });
      return { render: record };
    },
    renderVariants: async (args) => {
      const orgId = str(args.orgId);
      if (!orgId) throw new OpenwopError('validation_error', 'Field `orgId` is required.', 400, { field: 'orgId' });
      const result = await renderVariantsForBrief(tenantId, orgId, scope.actingUserId ?? scope.runId ?? 'workflow', {
        briefId: str(args.briefId),
        ...(await maker()),
        templateIds: args.templateIds,
        ...(typeof args.directionIndex === 'number' ? { directionIndex: args.directionIndex } : {}),
        ...(args.copy && typeof args.copy === 'object' ? { copy: args.copy as Record<string, unknown> } : {}),
        ...(args.layers && typeof args.layers === 'object' ? { layers: args.layers as Record<string, unknown> } : {}),
        ...(args.overrides !== undefined ? { overrides: args.overrides } : {}),
        ...(args.brandId !== undefined ? { brandId: args.brandId } : {}),
      });
      return result;
    },
    // ADR 0945 P1 — composite mode. The source's BYTES are returned for the
    // node's recorded image-edit call and must never reach a node output.
    productShotSource: async (args) => {
      const orgId = requireOrg(args);
      await assertProductGroundedEnabled(tenantId, scope.actingUserId);
      // ADR 0945 Q1 — an edit-mode caller is refused HERE, before any paid call.
      if (str(args.mode) === 'edit') await assertEditModeEnabled(tenantId, orgId);
      return productShotSource(tenantId, orgId, str(args.productId), { ...(await maker()), ...(str(args.sourceAssetId) ? { sourceAssetId: str(args.sourceAssetId) } : {}), ...(str(args.backgroundAssetId) ? { backgroundAssetId: str(args.backgroundAssetId) } : {}) });
    },
    composeProductShot: async (args) => {
      const orgId = requireOrg(args);
      await assertProductGroundedEnabled(tenantId, scope.actingUserId);
      const render = await composeProductShot(tenantId, orgId, scope.actingUserId ?? scope.runId ?? 'workflow', {
        productId: str(args.productId), briefId: str(args.briefId), templateId: str(args.templateId), ...(await maker()),
        cutoutAssetId: str(args.cutoutAssetId), backgroundAssetId: str(args.backgroundAssetId),
        ...(typeof args.directionIndex === 'number' ? { directionIndex: args.directionIndex } : {}),
        ...(args.copy && typeof args.copy === 'object' ? { copy: args.copy as Record<string, unknown> } : {}),
      });
      return { render, mediaAssetId: render.mediaAssetId, warnings: render.warnings };
    },
    checkFidelity: async (args) => {
      const orgId = requireOrg(args);
      await assertProductGroundedEnabled(tenantId, scope.actingUserId);
      return { verdict: await checkFidelity(tenantId, orgId, str(args.assetId), { ...reader, ...(scope.runId ? { runId: scope.runId } : {}), ...(str(args.maskAssetId) ? { maskAssetId: str(args.maskAssetId) } : {}) }) };
    },
    // ADR 0945 P2 — edit mode's protection mask (bytes in-node only).
    protectionMask: async (args) => {
      const orgId = requireOrg(args);
      await assertProductGroundedEnabled(tenantId, scope.actingUserId);
      return protectionMask(tenantId, orgId, str(args.productId), str(args.cutoutAssetId), str(args.provider), reader.subject);
    },
  };
}
