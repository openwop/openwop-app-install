import { useContext, useEffect, useState, type CSSProperties } from 'react';
import { evaluateFilm, type FilmElement, type FilmSceneState, type FilmSpec } from '../../../../../contracts/films.js';
import type { FilmLayerComposite, FilmTransition } from '../../../../../contracts/filmTransitions.js';
import type { FilmSceneRenderer } from '../../../../../contracts/filmSceneRenderer.js';
import { loadFilmScene, loadFilmTransition, peekFilmScene, peekFilmTransition, type FilmModules } from '../../filmScenes/registry.js';
import { FilmScenesContext } from '../../filmScenes/context.js';
import type { FilmRegistry } from '../../../../../contracts/films.js';
import { FilmSceneElement, FilmTransitionOverlayCanvas } from './FilmSceneElement.js';
import type { FilmPosition } from './playback.js';
import './films.css';

const sizes = { title: 'film-element--title', body: 'film-element--body', caption: 'film-element--caption' };
const pct = (n: number) => `${n * 100}%`;
interface Scenes { registry: FilmRegistry; modules: FilmModules }
const knownScene = (e: FilmElement, { registry, modules }: Scenes) => !!e.renderer && registry.scenes.has(e.renderer) && modules.scenes.has(e.renderer);
function sceneElements({ scene, poses }: FilmSceneState, assetUrls: Record<string, string>, scenes: Scenes): JSX.Element[] {
  return scene.elements.map(element => {
    const pose = poses[element.id]!;
    return <div key={element.id} className={`film-element ${sizes[element.size ?? 'body']} ${element.kind === 'shape' ? 'film-element--shape' : ''} ${element.tone === 'accent' ? 'film-element--accent' : ''}`}
      aria-hidden={pose.opacity === 0} data-testid={`film-element-${element.size ?? 'body'}`}
      style={{ left: `${pose.x * 100}%`, top: `${pose.y * 100}%`, width: `${element.width * 100}%`, height: `${element.height * 100}%`, opacity: pose.opacity, transform: `scale(${pose.scale})` }}>
      {element.kind === 'scene' ? <FilmSceneElement element={element} pose={pose} known={knownScene(element, scenes)} renderer={knownScene(element, scenes) ? peekFilmScene(element.renderer!, scenes.modules) : undefined} />
        : element.kind === 'text' ? element.text : element.kind === 'image' && element.assetId && assetUrls[element.assetId]
        ? <img src={assetUrls[element.assetId]} alt={element.alt ?? ''} draggable={false} /> : element.kind === 'image' ? element.alt : null}
    </div>;
  });
}
/** ADR 1208 D6: the closed compositing vocabulary applied as DOM opacity, transform and clip-path. */
export function layerStyle(c: FilmLayerComposite, zIndex: number): CSSProperties {
  const clip = c.clip?.kind === 'inset' ? `inset(${pct(c.clip.top)} ${pct(c.clip.right)} ${pct(c.clip.bottom)} ${pct(c.clip.left)})`
    : c.clip?.kind === 'circle' ? `circle(${pct(c.clip.r)} at ${pct(c.clip.cx)} ${pct(c.clip.cy)})` : undefined;
  return { opacity: c.opacity, zIndex, transform: `translate(${pct(c.x)}, ${pct(c.y)}) scale(${c.scale})${c.rotate ? ` rotate(${c.rotate}deg)` : ''}`, ...(clip ? { clipPath: clip } : {}) };
}

/** A registered transition: a host built-in at once, an adopter one once its module
 * has loaded and passed the continuity check. Until then (or if refused) the
 * transition is a cut. */
function useFilmTransition(id: string | undefined, modules: FilmModules): FilmTransition | undefined {
  const known = id ? peekFilmTransition(id, modules) : undefined;
  const [, loaded] = useState(0);
  useEffect(() => {
    if (!id || known) return;
    let live = true;
    void loadFilmTransition(id, modules).then(t => { if (live && t) loaded(n => n + 1); });
    return () => { live = false; };
  }, [id, known, modules]);
  return known;
}

/** Loads the renderers of the scenes on screen and re-renders when they arrive. */
function useSceneRenderers(ids: readonly string[], modules: FilmModules): void {
  const [, loaded] = useState(0);
  const key = [...new Set(ids)].sort().join(' ');
  useEffect(() => {
    let live = true;
    for (const id of key ? key.split(' ') : []) if (!peekFilmScene(id, modules)) void loadFilmScene(id, modules).then(r => { if (live && r) loaded(n => n + 1); });
    return () => { live = false; };
  }, [key, modules]);
}
/** D5: what a scene element says on screen, for the stage's accessible name. */
function sceneText(e: FilmElement, renderer: FilmSceneRenderer | undefined, phase: number): string {
  if (!renderer) return e.alt ?? '';
  try { const text = renderer.text(e.params ?? {}, phase); return typeof text === 'string' ? text.slice(0, 1000) : e.alt ?? ''; } catch { return e.alt ?? ''; }
}

/** Trusted DOM only. Film data cannot supply HTML, CSS, script, or a URL.
 * A scene's enter transition (ADR 1208 D6) composites two layers by a registered,
 * pure function; under reduced motion it is a cut to the incoming scene. */
export function FilmStage({ film, position, assetUrls = {}, reducedMotion = false }: { film: FilmSpec; position: FilmPosition; assetUrls?: Record<string, string>; reducedMotion?: boolean }): JSX.Element {
  const evaluated = evaluateFilm(film, position.step, position.progress);
  const { scene, poses } = evaluated;
  const { registry, modules } = useContext(FilmScenesContext);
  const scenes: Scenes = { registry, modules };
  const sceneIds = [evaluated, evaluated.previous].flatMap(s => s?.scene.elements ?? []).filter(e => knownScene(e, scenes)).map(e => e.renderer!);
  useSceneRenderers(sceneIds, modules);
  // A scene element names itself by its renderer's text() once loaded, its `alt` before (D5).
  const visibleText = scene.elements.filter(e => poses[e.id]!.opacity > 0 && ((e.kind === 'text' && e.text !== scene.title) || e.kind === 'scene'))
    .map(e => e.kind === 'scene' ? sceneText(e, knownScene(e, scenes) ? peekFilmScene(e.renderer!, modules) : undefined, poses[e.id]!.phase ?? 0) : e.text).join(' ');
  const registered = useFilmTransition(evaluated.transition?.id, modules);
  const transition = !reducedMotion && evaluated.transition && evaluated.previous ? registered : undefined;
  let content: JSX.Element[] | JSX.Element = sceneElements(evaluated, assetUrls, scenes);
  if (transition && evaluated.previous && evaluated.transition) {
    const c = transition.composite(evaluated.transition.progress, undefined);
    const incomingOver = c.order === 'incoming-over';
    content = <>
      <div className="film-layer" data-layer="outgoing" aria-hidden="true" style={layerStyle(c.outgoing, incomingOver ? 0 : 1)}>{sceneElements(evaluated.previous, assetUrls, scenes)}</div>
      <div className="film-layer" data-layer="incoming" style={layerStyle(c.incoming, incomingOver ? 1 : 0)}>{content}</div>
      {transition.overlay && <div className="film-layer film-layer--overlay" data-layer="overlay" aria-hidden="true"><FilmTransitionOverlayCanvas overlay={transition.overlay} progress={evaluated.transition.progress} id={transition.id} /></div>}
    </>;
  }
  return <div className="film-stage" role="img" aria-label={position.blank ? '' : [scene.title, visibleText].filter(Boolean).join('. ')} data-testid="film-stage">
    {!position.blank && content}
  </div>;
}
