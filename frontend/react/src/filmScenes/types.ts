/** ADR 1208 D3 — what an ADOPTER frontend feature declares to supply scene renderer
 * and transition CODE. The id binds to a descriptor (pure data) under
 * `contracts/adopter/film-scenes/<feature-id>/`; the module is adopter source compiled
 * into the app bundle (`src/adopter/features/<id>/film-scenes/<name>.ts`), never bytes
 * a pack delivers at runtime (RFC 0117 §2). Keep `load` a dynamic `import()`: this
 * declaration ships in the entry chunk, the renderer in its own. */
import type { FilmSceneRenderer } from '../../../../contracts/filmSceneRenderer.js';
import type { FilmTransition } from '../../../../contracts/filmTransitions.js';

export interface FilmSceneModuleDeclaration { id: string; load: () => Promise<FilmSceneRenderer> }
export interface FilmTransitionModuleDeclaration { id: string; load: () => Promise<FilmTransition> }
