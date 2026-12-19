/** ADR 1208 D2 — the scene renderer module contract (browser only: it names DOM
 * canvas types, so the backend never imports this file).
 *
 * A renderer is reviewed adopter source compiled into the app bundle (D3); film data
 * names it by id and gives it params, never code. It draws into a context the HOST
 * owns: one WebGL 2 context per document, shared by every element and renderer
 * (D5), or one shared 2D context.
 */
import type { FilmPose } from './films.js';

export type FilmSceneContext = WebGL2RenderingContext | OffscreenCanvasRenderingContext2D;
export interface FilmSceneEnv { pixelRatio: number; colorScheme: 'light' | 'dark' }
export interface FilmSceneFrame { phase: number; pose: FilmPose; params: unknown; width: number; height: number }

export interface FilmSceneRenderer {
  context: 'webgl2' | '2d';
  /** Create this element's resources in the host's context; `false` = cannot draw here. */
  init(ctx: FilmSceneContext, env: FilmSceneEnv): FilmSceneInstance | false;
  /** ≤ 1000 characters: what is on screen at `phase`. Feeds the stage's accessible name. */
  text(params: unknown, phase: number): string;
}
export interface FilmSceneInstance {
  /** Draws into the context's current viewport. Pure: a function of its argument only
   * (no clock, randomness, network, storage, eval or DOM outside the given canvas). It
   * may assume NO GL state from any earlier call: the context is shared. */
  draw(frame: FilmSceneFrame): void;
  /** Releases this instance's resources. Idempotent. */
  dispose(): void;
}
