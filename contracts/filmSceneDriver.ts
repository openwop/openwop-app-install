/** ADR 1208 D5/D3a — the shared-context driver: ONE WebGL 2 context (and one 2D
 * context) per document, on an `OffscreenCanvas` the driver owns, shared by every
 * scene element of every stage. Each draw sets the surface to the element's pixel
 * size, clears it, lets the renderer draw, and moves the result into the element's
 * own `<canvas>` with `transferToImageBitmap()`, so DOM z-order and DOM-layer
 * transitions are unchanged and the browser's live-context cap is never approached.
 *
 * Self-contained on purpose (type imports only): D3a has the pack build inline this
 * same module into the offline release, so the stage and the release cannot draw a
 * renderer through different drivers.
 */
import type { FilmSceneContext, FilmSceneEnv, FilmSceneFrame, FilmSceneInstance, FilmSceneRenderer } from './filmSceneRenderer.js';

/** What the driver needs from an `OffscreenCanvas`. */
export interface FilmSceneSurface {
  width: number; height: number;
  getContext(kind: 'webgl2' | '2d', options?: Record<string, unknown>): unknown;
  transferToImageBitmap(): ImageBitmap;
  addEventListener?(type: string, listener: (event: Event) => void): void;
}
export interface FilmSceneTarget { transferFromImageBitmap(bitmap: ImageBitmap | null): void }
export interface FilmSceneMount {
  /** False = this frame could not be drawn (context lost, renderer threw): show `alt`. */
  draw(frame: FilmSceneFrame, target: FilmSceneTarget): boolean;
  dispose(): void;
}
export interface FilmSceneDriver {
  /** Null = cannot draw here (no context, budget spent, `init` false or threw). */
  mount(renderer: FilmSceneRenderer, env: FilmSceneEnv): FilmSceneMount | null;
  /** Called on WebGL context loss and restore; mounts must be recreated after a loss. */
  subscribe(listener: () => void): () => void;
  /** D7 shared render-scale ladder, from measured draw time. */
  readonly renderScale: number;
  readonly live: number;
}
/** D7: the one ladder every stage uses; no renderer implements its own. */
export const FILM_RENDER_SCALES = [1, 0.84, 0.7, 0.58] as const;
/** Step down when a frame's scene drawing is slow, back up when it is cheap. */
export function nextRenderScale(current: number, drawMs: number): number {
  const i = Math.max(0, FILM_RENDER_SCALES.indexOf(current as typeof FILM_RENDER_SCALES[number]));
  if (drawMs > 12 && i < FILM_RENDER_SCALES.length - 1) return FILM_RENDER_SCALES[i + 1]!;
  if (drawMs < 4 && i > 0) return FILM_RENDER_SCALES[i - 1]!;
  return FILM_RENDER_SCALES[i]!;
}
/** D5 (review M3): live instances per document, which bounds GPU memory. */
export const FILM_SCENE_MAX_INSTANCES = 8;

interface Slot { surface: FilmSceneSurface; ctx: FilmSceneContext; lost: boolean }
interface Live { kind: 'webgl2' | '2d'; instance: FilmSceneInstance; dead: boolean }

export function createFilmSceneDriver(options: { createSurface(): FilmSceneSurface | null; maxInstances?: number; now?: () => number }): FilmSceneDriver {
  const max = options.maxInstances ?? FILM_SCENE_MAX_INSTANCES;
  const now = options.now ?? (() => 0);
  const slots: Partial<Record<'webgl2' | '2d', Slot | null>> = {};
  const live = new Set<Live>(), listeners = new Set<() => void>();
  let scale: number = FILM_RENDER_SCALES[0];
  const notify = () => { for (const l of [...listeners]) l(); };
  const killAll = (kind: 'webgl2' | '2d') => {
    for (const l of live) if (l.kind === kind && !l.dead) { l.dead = true; try { l.instance.dispose(); } catch { /* a lost context may refuse */ } live.delete(l); }
  };
  function slot(kind: 'webgl2' | '2d'): Slot | null {
    if (slots[kind] !== undefined) return slots[kind]!;
    const surface = options.createSurface();
    const ctx = surface?.getContext(kind, kind === 'webgl2' ? { premultipliedAlpha: true, antialias: true } : {}) as FilmSceneContext | null | undefined;
    const made: Slot | null = surface && ctx ? { surface, ctx, lost: false } : null;
    if (made && kind === 'webgl2') {
      made.surface.addEventListener?.('webglcontextlost', event => { event.preventDefault(); made.lost = true; killAll('webgl2'); notify(); });
      made.surface.addEventListener?.('webglcontextrestored', () => { made.lost = false; notify(); });
    }
    slots[kind] = made;
    return made;
  }
  return {
    get renderScale() { return scale; },
    get live() { return live.size; },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    mount(renderer, env) {
      if (live.size >= max) return null;
      const s = slot(renderer.context);
      if (!s || s.lost) return null;
      let instance: FilmSceneInstance | false;
      try { instance = renderer.init(s.ctx, env); } catch { return null; }
      if (!instance) return null;
      const entry: Live = { kind: renderer.context, instance, dead: false };
      live.add(entry);
      return {
        draw(frame, target) {
          if (entry.dead || s.lost) return false;
          const width = Math.max(1, Math.round(frame.width)), height = Math.max(1, Math.round(frame.height));
          if (s.surface.width !== width) s.surface.width = width;
          if (s.surface.height !== height) s.surface.height = height;
          const started = now();
          try {
            if (renderer.context === 'webgl2') {
              const gl = s.ctx as WebGL2RenderingContext;
              gl.bindFramebuffer(gl.FRAMEBUFFER, null);
              gl.viewport(0, 0, width, height);
              gl.clearColor(0, 0, 0, 0);
              gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
            } else {
              const c2d = s.ctx as OffscreenCanvasRenderingContext2D;
              c2d.setTransform(1, 0, 0, 1, 0, 0);
              c2d.clearRect(0, 0, width, height);
            }
            entry.instance.draw({ ...frame, width, height });
            target.transferFromImageBitmap(s.surface.transferToImageBitmap());
          } catch { return false; }
          scale = nextRenderScale(scale, now() - started);
          return true;
        },
        dispose() {
          if (entry.dead) return;
          entry.dead = true; live.delete(entry);
          try { entry.instance.dispose(); } catch { /* disposal is best effort */ }
        },
      };
    },
  };
}
