/**
 * Room concepts (ADR 1383, issue 5888) — several product cut-outs together in one empty
 * room, as a library image. A concept picture, not a rendering or a specification.
 */
import type { BackendFeature } from '../types.js';
import { registerSceneComposerRoutes } from './routes.js';
import { SCENE_COMPOSER_TOGGLE } from './sceneService.js';
import { buildSceneComposerSurface } from './surface.js';

export const sceneComposerFeature: BackendFeature = {
  id: SCENE_COMPOSER_TOGGLE,
  registerRoutes: registerSceneComposerRoutes,
  surface: { id: SCENE_COMPOSER_TOGGLE, build: buildSceneComposerSurface },
  toggleDefault: {
    id: SCENE_COMPOSER_TOGGLE,
    label: 'Room concepts',
    description: 'Places several product cut-outs together in one empty room and saves the picture to the media library. A new room uses one paid image on the workspace\'s own key; reusing a room is free.',
    category: 'Content',
    status: 'off',
    bucketUnit: 'tenant',
    salt: SCENE_COMPOSER_TOGGLE,
  },
};
