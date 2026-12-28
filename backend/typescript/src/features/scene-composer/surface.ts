/**
 * ADR 1383 — `ctx.features['scene-composer'].compose`, for a workflow node. It takes a room
 * already in the library: a workflow makes one with the image-generate node, so the paid
 * call stays a step of its own that a replay does not repeat. Ids only in the answer; a
 * serve link would be a key to the picture in the run's log.
 */
import type { BundleScope } from '../../host/inMemorySurfaces.js';
import { surfaceStr as str, type FeatureSurface } from '../../host/featureSurfaces.js';
import { OpenwopError } from '../../types.js';
import { assertRunScopeOrg } from '../../host/accessControlService.js';
import { runFileMaker } from '../../host/actingRun.js';
import { cleanString } from '../../host/boundedStrings.js';
import { composeAndStore, parsePieces, readyPieces } from './sceneService.js';

export function buildSceneComposerSurface(scope: BundleScope): FeatureSurface {
  return {
    compose: async (args) => {
      const orgId = str(args.orgId);
      const sceneAssetId = str(args.sceneAssetId);
      if (!orgId || !sceneAssetId) throw new OpenwopError('validation_error', '`orgId` and `sceneAssetId` are required.', 400, { field: orgId ? 'sceneAssetId' : 'orgId' });
      await assertRunScopeOrg(scope, orgId, 'workspace:write');
      const { subject, causedOnly } = await runFileMaker(scope); // ADR 1211 D5.1
      const who = { tenantId: scope.tenantId, orgId, subject, causedOnly };
      const maker = causedOnly ? undefined : subject;
      const ready = await readyPieces(who, parsePieces(args.items));
      const name = cleanString(args.name, 200);
      const { asset, placed } = await composeAndStore(who, ready, { sceneAssetId, uploadedBy: maker ?? (scope.runId ? `run:${scope.runId}` : 'system'), ...(name ? { name } : {}), ...(scope.runId ? { runId: scope.runId } : {}) });
      return { assetId: asset.assetId, placed };
    },
  };
}
