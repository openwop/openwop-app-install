/** ADR 1208 D6 — scene transitions as pure compositing over two DOM layers.
 *
 * A transition never captures a texture: no browser API turns a DOM subtree into
 * one, so a texture contract could not run in the live stage. It returns, for a
 * transition progress, how the outgoing and incoming scene layers are composited
 * in a closed vocabulary (opacity, translate, scale, rotate, clip) that the DOM
 * stage and any canvas rasteriser apply identically.
 *
 * Film data names a transition by id only; code comes from this module (host
 * built-ins) and, from ADR 1208 P2, from reviewed adopter source. Pure data and
 * functions: no DOM, clock, randomness or I/O.
 */

/** Same shape as a renderer id: `<namespace>.<name>@<major>`. */
export const FILM_TRANSITION_ID_PATTERN = '^[a-z0-9-]+\\.[a-z0-9-]+@[1-9][0-9]*$';

export interface FilmLayerComposite {
  opacity: number;
  /** Translation as a fraction of the stage width / height, like a pose. */
  x: number; y: number;
  scale: number;
  /** Degrees, clockwise. */
  rotate?: number;
  /** Fractions of the stage (0–1). */
  clip?: { kind: 'inset'; top: number; right: number; bottom: number; left: number }
    | { kind: 'circle'; cx: number; cy: number; r: number };
}
export interface FilmTransitionComposite { outgoing: FilmLayerComposite; incoming: FilmLayerComposite; order: 'incoming-over' | 'outgoing-over' }
/** A renderer drawn over both layers while the transition runs, with `phase` =
 * transition progress (D6: particles, light sweeps). Structurally the browser's
 * `FilmSceneRenderer` (filmSceneRenderer.ts); declared loosely here because this
 * module is shared with the backend, which has no DOM types. It must draw nothing at
 * progress 0 and 1 (`filmTransitionOverlayIssues` in filmSceneHarness.ts). */
export interface FilmTransitionOverlay {
  context: 'webgl2' | '2d';
  init(ctx: unknown, env: { pixelRatio: number; colorScheme: 'light' | 'dark' }): { draw(frame: unknown): void; dispose(): void } | false;
  text(params: unknown, phase: number): string;
}
export interface FilmTransition {
  id: string;
  /** Pure: the same `(progress, params)` always returns the same composite. */
  composite(progress: number, params: unknown): FilmTransitionComposite;
  overlay?: FilmTransitionOverlay;
}

const IDENTITY: FilmLayerComposite = Object.freeze({ opacity: 1, x: 0, y: 0, scale: 1 });
const clamp01 = (p: number) => Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : 1;
const ease = (p: number) => p * p * (3 - 2 * p);

/** Cross-fade: the incoming layer fades in over the outgoing one, which stays put
 * until the incoming layer is fully opaque. */
const fade: FilmTransition = {
  id: 'openwop.fade@1',
  composite(progress) {
    const p = clamp01(progress), e = ease(p);
    return { outgoing: { ...IDENTITY, opacity: p < 1 ? 1 : 0 }, incoming: { ...IDENTITY, opacity: e }, order: 'incoming-over' };
  },
};
/** Push: the incoming scene slides in from the right and pushes the outgoing one out. */
const slide: FilmTransition = {
  id: 'openwop.slide@1',
  composite(progress) {
    const p = clamp01(progress), e = ease(p);
    return { outgoing: { ...IDENTITY, x: 0 - e /* never -0 */, opacity: p < 1 ? 1 : 0 }, incoming: { ...IDENTITY, x: 1 - e, opacity: p > 0 ? 1 : 0 }, order: 'incoming-over' };
  },
};

/** The host's own transitions: first-party users of the seam, independent of any adopter. */
export const HOST_FILM_TRANSITIONS: readonly FilmTransition[] = Object.freeze([fade, slide]);
const HOST = new Map(HOST_FILM_TRANSITIONS.map(t => [t.id, t]));
export function hostFilmTransition(id: string): FilmTransition | undefined { return HOST.get(id); }

function isIdentity(layer: FilmLayerComposite): boolean {
  const clipNone = !layer.clip || (layer.clip.kind === 'inset' && layer.clip.top === 0 && layer.clip.right === 0 && layer.clip.bottom === 0 && layer.clip.left === 0);
  return layer.opacity === 1 && layer.x === 0 && layer.y === 0 && layer.scale === 1 && (layer.rotate ?? 0) === 0 && clipNone;
}
function finiteLayer(layer: FilmLayerComposite): boolean {
  const nums = [layer.opacity, layer.x, layer.y, layer.scale, layer.rotate ?? 0];
  if (layer.clip?.kind === 'inset') nums.push(layer.clip.top, layer.clip.right, layer.clip.bottom, layer.clip.left);
  if (layer.clip?.kind === 'circle') nums.push(layer.clip.cx, layer.clip.cy, layer.clip.r);
  return nums.every(Number.isFinite) && layer.opacity >= 0 && layer.opacity <= 1;
}

/** ADR 1208 D6 continuity rule (review H3) plus purity by repeated sampling. ADR 1207
 * relies on `evaluate(k, 0) === evaluate(k-1, 1)`; a transition step keeps that only
 * if `composite(0)` shows the outgoing layer unchanged with the incoming one
 * invisible, and `composite(1)` the reverse. Empty array = the transition passes. */
export function filmTransitionIssues(transition: FilmTransition, params: unknown = undefined): string[] {
  const issues: string[] = [];
  if (!new RegExp(FILM_TRANSITION_ID_PATTERN).test(transition.id)) issues.push('id is not <namespace>.<name>@<major>');
  const start = transition.composite(0, params), end = transition.composite(1, params);
  if (!isIdentity(start.outgoing) || start.incoming.opacity !== 0) issues.push('composite(0) must show only the unchanged outgoing layer');
  if (!isIdentity(end.incoming) || end.outgoing.opacity !== 0) issues.push('composite(1) must show only the unchanged incoming layer');
  for (let i = 0; i <= 20; i++) {
    const p = i / 20, a = transition.composite(p, params), b = transition.composite(p, params);
    if (JSON.stringify(a) !== JSON.stringify(b)) { issues.push(`composite(${p}) is not pure`); break; }
    if (!finiteLayer(a.outgoing) || !finiteLayer(a.incoming) || !['incoming-over', 'outgoing-over'].includes(a.order)) { issues.push(`composite(${p}) is outside the compositing vocabulary`); break; }
  }
  return issues;
}
