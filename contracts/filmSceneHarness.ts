/** ADR 1208 D2/D7 — the conformance harness every registered scene renderer's own
 * tests run (browser only). The host cannot prove a renderer pure; this checks what
 * can be checked by running it:
 *
 * - **No network, storage, eval, clock or randomness** (review H2: enforced by review
 *   and this harness, NOT by CSP). While the renderer runs, `fetch`,
 *   `XMLHttpRequest`, `WebSocket`, `localStorage`, `sessionStorage`, `indexedDB`,
 *   `eval`, `Math.random`, `Date.now` and `performance.now` throw.
 * - **Exact seek:** drawing a phase after a jump equals drawing it after stepping to
 *   it on one instance, within a pixel tolerance.
 * - **Shared context, stateless draws:** two instances interleaved on ONE context
 *   draw what each draws alone.
 * - **Repeatable `text`** of at most 1000 characters, **idempotent `dispose`**, and
 *   `init` succeeding on the surface given (pass an `OffscreenCanvas`-backed surface
 *   in a real browser to check OffscreenCanvas support).
 *
 * Transitions have their own check, `filmTransitionIssues` (filmTransitions.ts).
 */
import type { FilmSceneContext, FilmSceneEnv, FilmSceneInstance, FilmSceneRenderer } from './filmSceneRenderer.js';
import type { FilmTransition } from './filmTransitions.js';

export interface FilmSceneHarnessSurface { context: FilmSceneContext; clear(): void; pixels(): ArrayLike<number> }
export interface FilmSceneHarnessOptions {
  params: unknown;
  /** Params for the second instance of the shared-context check (default: `params`). */
  otherParams?: unknown;
  createSurface(width: number, height: number): FilmSceneHarnessSurface;
  width?: number; height?: number;
  phases?: readonly number[];
  /** Largest per-channel difference that still counts as equal (default 2 of 255). */
  tolerance?: number;
  env?: FilmSceneEnv;
}

const FORBIDDEN_GLOBALS = ['fetch', 'XMLHttpRequest', 'WebSocket', 'localStorage', 'sessionStorage', 'indexedDB', 'eval'] as const;
class Forbidden extends Error {}

/** Runs `fn` with the forbidden globals trapped; reports which one it touched. */
function sandboxed<T>(fn: () => T): { ok: true; value: T } | { ok: false; why: string } {
  const g = globalThis as unknown as Record<string, unknown>;
  let used: string | null = null;
  const trap = (name: string) => { used ??= name; throw new Forbidden(`${name} is forbidden in a film scene renderer`); };
  const restore: (() => void)[] = [];
  for (const name of FORBIDDEN_GLOBALS) {
    const before = Object.getOwnPropertyDescriptor(g, name);
    try {
      Object.defineProperty(g, name, { configurable: true, get: () => trap(name) });
      restore.push(() => { if (before) Object.defineProperty(g, name, before); else delete g[name]; });
    } catch { /* a non-configurable global stays as it is */ }
  }
  const swap = <O extends object, K extends keyof O>(owner: O | undefined, key: K, label: string) => {
    if (!owner) return;
    const before = owner[key];
    try { (owner as Record<K, unknown>)[key] = () => trap(label); restore.push(() => { (owner as Record<K, unknown>)[key] = before; }); } catch { /* frozen */ }
  };
  swap(Math, 'random', 'Math.random');
  swap(Date, 'now', 'Date.now');
  swap(globalThis.performance, 'now', 'performance.now');
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, why: used ? `used ${used}` : `threw: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    for (const undo of restore.reverse()) undo();
  }
}

function differs(a: ArrayLike<number>, b: ArrayLike<number>, tolerance: number): boolean {
  if (a.length !== b.length) return true;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > tolerance) return true;
  return false;
}
const frame = (phase: number, params: unknown, width: number, height: number) => ({ phase, params, width, height, pose: { x: 0, y: 0, opacity: 1, scale: 1, phase } });

/** Empty array = the renderer passes. */
export function filmSceneHarnessIssues(renderer: FilmSceneRenderer, options: FilmSceneHarnessOptions): string[] {
  const issues = new Set<string>();
  const width = options.width ?? 64, height = options.height ?? 48, tolerance = options.tolerance ?? 2;
  const env = options.env ?? { pixelRatio: 1, colorScheme: 'light' };
  const phases = options.phases ?? [0, 0.25, 0.5, 0.75, 1];
  const otherParams = options.otherParams ?? options.params;

  for (const phase of phases) {
    const a = sandboxed(() => renderer.text(options.params, phase)), b = sandboxed(() => renderer.text(options.params, phase));
    if (!a.ok) issues.add(`text: ${a.why}`);
    else if (typeof a.value !== 'string' || a.value.length > 1000) issues.add('text must return at most 1000 characters');
    else if (!b.ok || b.value !== a.value) issues.add('text is not repeatable');
  }

  const start = (surface: FilmSceneHarnessSurface, label: string): FilmSceneInstance | null => {
    const made = sandboxed(() => renderer.init(surface.context, env));
    if (!made.ok) { issues.add(`init: ${made.why}`); return null; }
    if (made.value === false) { issues.add(`init returned false on the ${label} surface`); return null; }
    return made.value;
  };
  const draw = (instance: FilmSceneInstance, surface: FilmSceneHarnessSurface, phase: number, params: unknown): ArrayLike<number> | null => {
    surface.clear();
    const done = sandboxed(() => instance.draw(frame(phase, params, width, height)));
    if (!done.ok) { issues.add(`draw: ${done.why}`); return null; }
    return Array.from(surface.pixels());
  };
  const solo = (phase: number, params: unknown): ArrayLike<number> | null => {
    const surface = options.createSurface(width, height), instance = start(surface, 'harness');
    if (!instance) return null;
    const pixels = draw(instance, surface, phase, params);
    instance.dispose();
    return pixels;
  };

  // Exact seek: a jump equals stepping there on one instance.
  const stepSurface = options.createSurface(width, height), stepper = start(stepSurface, 'harness');
  if (stepper) {
    let at = 0;
    for (const target of [...phases].sort((x, y) => x - y)) {
      for (; at < target; at = Math.min(target, at + 0.1)) draw(stepper, stepSurface, at, options.params);
      const stepped = draw(stepper, stepSurface, target, options.params), jumped = solo(target, options.params);
      if (stepped && jumped && differs(stepped, jumped, tolerance)) issues.add(`phase ${target}: drawing after stepping differs from drawing after a jump`);
      const again = draw(stepper, stepSurface, target, options.params);
      if (again && stepped && differs(again, stepped, tolerance)) issues.add(`phase ${target}: drawing twice gives different pixels`);
    }
    for (let i = 0; i < 2; i++) { const gone = sandboxed(() => stepper.dispose()); if (!gone.ok) issues.add(`dispose is not idempotent: ${gone.why}`); }
  }

  // Shared context: two instances interleaved on one context match their solo draws.
  const [p1, p2] = [0.25, 0.75];
  const alone1 = solo(p1, options.params), alone2 = solo(p2, otherParams);
  const shared = options.createSurface(width, height);
  const first = start(shared, 'shared'), second = start(shared, 'shared');
  if (first && second && alone1 && alone2) {
    const runs: [FilmSceneInstance, number, unknown, ArrayLike<number>][] = [[first, p1, options.params, alone1], [second, p2, otherParams, alone2], [first, p1, options.params, alone1]];
    for (const [instance, phase, params, expected] of runs) {
      const got = draw(instance, shared, phase, params);
      if (got && differs(got, expected, tolerance)) { issues.add('draws depend on state another instance on the shared context changed'); break; }
    }
  }
  first?.dispose(); second?.dispose();
  return [...issues];
}

/** ADR 1208 D6 continuity rule for a transition's overlay (review H3): it runs the
 * renderer harness, and it must draw nothing (every pixel fully transparent) at
 * progress 0 and 1, so `evaluate(k, 0) === evaluate(k-1, 1)` still holds on screen. */
export function filmTransitionOverlayIssues(transition: FilmTransition, options: Omit<FilmSceneHarnessOptions, 'params' | 'otherParams'>): string[] {
  const overlay: FilmSceneRenderer | undefined = transition.overlay;
  if (!overlay) return [];
  const issues = filmSceneHarnessIssues(overlay, { ...options, params: undefined }).map(i => `overlay ${i}`);
  const width = options.width ?? 64, height = options.height ?? 48;
  for (const phase of [0, 1]) {
    const surface = options.createSurface(width, height);
    const made = sandboxed(() => overlay.init(surface.context, options.env ?? { pixelRatio: 1, colorScheme: 'light' }));
    if (!made.ok || !made.value) continue;
    const instance = made.value;
    surface.clear();
    const drawn = sandboxed(() => instance.draw(frame(phase, undefined, width, height)));
    const pixels = surface.pixels();
    let visible = false;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]! !== 0) { visible = true; break; }
    if (drawn.ok && visible) issues.push(`overlay draws at progress ${phase}; it must draw nothing at both ends`);
    instance.dispose();
  }
  return issues;
}
