import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilmElement, FilmPose } from '../../../../../contracts/films.js';
import type { FilmSceneMount } from '../../../../../contracts/filmSceneDriver.js';
import type { FilmSceneRenderer } from '../../../../../contracts/filmSceneRenderer.js';
import { FilmScenesContext } from '../../filmScenes/context.js';
import { filmColorScheme } from './filmColorScheme.js';

/** Nominal stage size when layout gives no size (no layout engine, e.g. a test). */
const NOMINAL = { width: 1280, height: 720 };
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const v of Object.values(value)) deepFreeze(v); Object.freeze(value); }
  return value;
}
const colorScheme = () => filmColorScheme(document.documentElement, () => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false);

interface CanvasProps {
  renderer: FilmSceneRenderer; phase: number; pose: FilmPose; params: unknown;
  /** Box as a fraction of the stage, for sizing when layout gives none. */
  box: { width: number; height: number };
  label: string; fallback: JSX.Element | null;
}
/** One renderer instance on the document's shared-context driver, drawn into its own
 * `<canvas>` (ImageBitmap context) on every render. `fallback` replaces it whenever it
 * cannot draw: `init` false or threw, a draw threw, the budget is spent, or the WebGL
 * context was lost (logged once; it remounts when the context is restored). */
function SceneCanvas({ renderer, phase, pose, params, box, label, fallback }: CanvasProps): JSX.Element | null {
  const { driver } = useContext(FilmScenesContext);
  const canvas = useRef<HTMLCanvasElement>(null);
  const mount = useRef<FilmSceneMount | null>(null);
  const logged = useRef(false);
  const [failed, setFailed] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const fail = useRef((why: string) => {
    if (!logged.current) { logged.current = true; console.warn(`film scene ${label} shows its fallback: ${why}`); }
    setFailed(true);
  }).current;
  useEffect(() => driver.subscribe(() => setEpoch(n => n + 1)), [driver]);
  useLayoutEffect(() => {
    const made = driver.mount(renderer, { pixelRatio: window.devicePixelRatio || 1, colorScheme: colorScheme() });
    if (!made) { fail('the renderer cannot draw here'); return; }
    setFailed(false); mount.current = made;
    return () => { made.dispose(); mount.current = null; };
  }, [renderer, driver, epoch, fail]);
  useLayoutEffect(() => {
    const m = mount.current, c = canvas.current;
    if (!m || !c || failed) return;
    const target = c.getContext('bitmaprenderer');
    if (!target) { fail('no ImageBitmap context'); return; }
    const size = { width: c.clientWidth || box.width * NOMINAL.width, height: c.clientHeight || box.height * NOMINAL.height };
    const k = (window.devicePixelRatio || 1) * driver.renderScale;
    if (!m.draw({ phase, pose, params, width: size.width * k, height: size.height * k }, target)) fail('drawing failed or the context was lost');
  });
  return failed ? fallback : <canvas ref={canvas} className="film-scene-canvas" aria-hidden="true" />;
}

/**
 * ADR 1208 D5 — one `'scene'` element, drawn with the evaluated `phase` and pose.
 * Fallbacks, in order: module not loaded yet → `alt`; it cannot draw → `alt` (see
 * SceneCanvas); a renderer the install no longer has → `alt` plus a visible note.
 * Params reach the renderer as a frozen deep copy.
 */
export function FilmSceneElement({ element, pose, renderer, known }: { element: FilmElement; pose: FilmPose; renderer: FilmSceneRenderer | undefined; known: boolean }): JSX.Element {
  const { t } = useTranslation('films');
  const params = useMemo(() => deepFreeze(structuredClone(element.params ?? {})), [element.params]);
  if (!known) return <>{element.alt}<span className="film-scene-note">{t('sceneUnavailable')}</span></>;
  if (!renderer) return <>{element.alt}</>;
  return <SceneCanvas renderer={renderer} phase={pose.phase ?? 0} pose={pose} params={params} box={element} label={`${element.id} (${element.renderer ?? '?'})`} fallback={<>{element.alt}</>} />;
}

/** D6: a transition's optional overlay, over both layers, with phase = progress. Draws nothing if it cannot. */
export function FilmTransitionOverlayCanvas({ overlay, progress, id }: { overlay: FilmSceneRenderer; progress: number; id: string }): JSX.Element {
  return <SceneCanvas renderer={overlay} phase={progress} pose={{ x: 0, y: 0, opacity: 1, scale: 1, phase: progress }} params={undefined} box={{ width: 1, height: 1 }} label={`transition ${id}`} fallback={null} />;
}
