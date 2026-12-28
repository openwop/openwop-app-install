/**
 * ADR 1383 — `POST /host/openwop-app/scene-composer/orgs/:orgId/compose` [workspace:write].
 * `scene` is a room already in the library (`{ assetId }`: free) or a brief for a new one
 * (`{ brief, provider?, model?, credentialRef? }`: one paid image on the workspace's key).
 */
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { OpenwopError } from '../../types.js';
import { cleanString } from '../../host/boundedStrings.js';
import { callerSubject } from '../../host/requestSubject.js';
import { authorizeOrgScope } from '../featureRoute.js';
import { generateLibraryImages } from '../media/imageGenRoutes.js';
import { viewAsset } from '../media/mediaService.js';
import { composeAndStore, parsePieces, readyPieces, roomPrompt, SCENE_COMPOSER_TOGGLE } from './sceneService.js';

const MAX_BRIEF = 2_000;

export function registerSceneComposerRoutes({ app, hostSuite }: RouteDeps): void {
  app.post('/host/openwop-app/scene-composer/orgs/:orgId/compose', async (req, res, next) => {
    try {
      const { user, orgId, tenantId } = await authorizeOrgScope(req, { toggleId: SCENE_COMPOSER_TOGGLE, label: 'Room concepts' }, 'workspace:write');
      const body = (req.body ?? {}) as { scene?: unknown; items?: unknown; name?: unknown };
      const scene = (body.scene && typeof body.scene === 'object' ? body.scene : {}) as Record<string, unknown>;
      const brief = typeof scene.brief === 'string' ? scene.brief.trim() : '';
      const given = typeof scene.assetId === 'string' ? scene.assetId.trim() : '';
      if (Boolean(brief) === Boolean(given)) throw new OpenwopError('validation_error', '`scene` needs an `assetId` or a `brief`, not both.', 400, { field: 'scene' });
      if (brief.length > MAX_BRIEF) throw new OpenwopError('validation_error', `\`scene.brief\` may be at most ${MAX_BRIEF} characters.`, 400, { field: 'scene.brief' });
      const name = cleanString(body.name, 200);

      const who = { tenantId, orgId, subject: callerSubject(req) };
      const ready = await readyPieces(who, parsePieces(body.items));
      const sceneAssetId = given || (await generateLibraryImages({
        tenantId, orgId, userId: user.userId, nodeId: 'scene.generate', policyResolver: hostSuite.providerPolicyResolver,
        body: { prompt: roomPrompt(brief), provider: scene.provider, model: scene.model, credentialRef: scene.credentialRef, n: 1, ...((scene.provider ?? 'openai') === 'openai' ? { size: '1536x1024' } : {}) },
      }))[0]!.assetId;
      const { asset, placed } = await composeAndStore(who, ready, { sceneAssetId, uploadedBy: user.userId, ...(name ? { name } : {}) });
      res.status(201).json({ asset: viewAsset(asset), sceneAssetId, placed });
    } catch (err) { next(err); }
  });
}
