/** ADR 1207 — the fixture films the byte-identity acceptance test and the
 * continuity tests run over. Test data only; nothing in the app imports it. */
import { blankFilm, type FilmSpec } from '../../../../../contracts/films.js';

/** Two scenes, every pose key, a zero-duration cue, an image and notes. */
export function multiSceneFilm(): FilmSpec {
  return { version: 1, title: 'Fixture story', scenes: [
    { id: 'intro', title: 'Intro', notes: 'PRIVATE-INTRO-NOTES', elements: [
      { id: 'title', kind: 'text', text: 'Hello film', size: 'title', width: 0.8, height: 0.2, initial: { x: 0.1, y: 0.1, opacity: 0, scale: 0.5 } },
      { id: 'bar', kind: 'shape', tone: 'accent', width: 0.5, height: 0.05, initial: { x: -0.5, y: 0.7, opacity: 1, scale: 1 } },
      { id: 'photo', kind: 'image', assetId: 'asset-1', alt: 'A photo', width: 0.3, height: 0.3, initial: { x: 0.6, y: 0.4, opacity: 0, scale: 1 } },
    ], cues: [
      { id: 'show-title', label: 'Show title', durationMs: 800, changes: [{ elementId: 'title', to: { opacity: 1, scale: 1 } }] },
      { id: 'slide-bar', label: 'Slide bar', durationMs: 1200, changes: [{ elementId: 'bar', to: { x: 0.1 } }, { elementId: 'title', to: { y: 0.05 } }] },
      { id: 'snap-photo', label: 'Snap photo', durationMs: 0, changes: [{ elementId: 'photo', to: { opacity: 1 } }] },
      { id: 'grow-photo', label: 'Grow photo', durationMs: 333, changes: [{ elementId: 'photo', to: { scale: 1.7, x: 0.35, y: 0.25 } }] },
    ] },
    { id: 'outro', title: 'Outro', elements: [
      { id: 'thanks', kind: 'text', text: 'Thanks', size: 'caption', width: 0.4, height: 0.1, initial: { x: 0.3, y: 0.45, opacity: 0, scale: 1 } },
    ], cues: [
      { id: 'thanks-in', label: 'Thanks in', durationMs: 10000, changes: [{ elementId: 'thanks', to: { opacity: 0.75 } }] },
    ] },
    { id: 'still', title: 'Still', elements: [
      { id: 'still-text', kind: 'text', text: 'No cues here', width: 0.5, height: 0.5, initial: { x: 0, y: 0, opacity: 1, scale: 1 } },
    ], cues: [] },
  ] };
}

/** The films whose evaluation must never change shape. The e2e acceptance film
 * is `blankFilm('A live visual story')` with notes (`e2e/films.acceptance.ts:16`). */
export function fixtureFilms(): Record<string, FilmSpec> {
  const e2e = blankFilm('A live visual story'); e2e.scenes[0]!.notes = 'PRIVATE-PRESENTER-CANARY';
  return { blank: blankFilm('Story'), e2e, multiScene: multiSceneFilm() };
}
