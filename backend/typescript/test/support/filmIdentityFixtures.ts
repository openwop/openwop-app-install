/**
 * ADR 1208 — the fixture films and invalid-film corpus whose contract output is
 * pinned byte-for-byte by `films-1208-identity.test.ts`. The snapshot
 * (`test/fixtures/films-1208-identity.json`) was taken on `origin/main` BEFORE any
 * ADR 1208 change, so a film without the new fields must keep producing it.
 */
import { audienceFilm, blankFilm, evaluateFilm, filmSteps, validateFilm, type FilmSpec } from '../../../../contracts/films.js';

/** A richer film: three scenes, every element kind, grouped and sequential cues, notes. */
export function storyFilm(): FilmSpec {
  return {
    version: 1, title: 'Identity story', scenes: [
      { id: 'one', title: 'One', notes: 'PRIVATE one', elements: [
        { id: 'head', kind: 'text', text: 'One', size: 'title', tone: 'accent', width: 0.8, height: 0.2, initial: { x: 0.1, y: 0.1, opacity: 1, scale: 1 } },
        { id: 'pic', kind: 'image', assetId: 'asset-1', alt: 'A picture', width: 0.3, height: 0.3, initial: { x: 0.6, y: 0.5, opacity: 0, scale: 0.5 } },
        { id: 'box', kind: 'shape', width: 0.2, height: 0.1, initial: { x: -0.5, y: 0.8, opacity: 1, scale: 1 } },
      ], cues: [
        { id: 'c1', label: 'Picture', durationMs: 400, changes: [{ elementId: 'pic', to: { opacity: 1, scale: 1 } }] },
        { id: 'c2', label: 'Box', durationMs: 0, changes: [{ elementId: 'box', to: { x: 0.1 } }, { elementId: 'head', to: { y: 0.05, opacity: 0.5 } }] },
        { id: 'c3', label: 'Out', durationMs: 900, changes: [{ elementId: 'pic', to: { x: 2, opacity: 0 } }] },
      ] },
      { id: 'two', title: 'Two', elements: [
        { id: 'body', kind: 'text', text: 'Two body', size: 'body', width: 0.5, height: 0.5, initial: { x: 0.25, y: 0.25, opacity: 1, scale: 1 } },
      ], cues: [] },
      { id: 'three', title: 'Three', notes: 'PRIVATE three', elements: [
        { id: 'cap', kind: 'text', text: 'Caption', size: 'caption', width: 0.4, height: 0.1, initial: { x: 0, y: 0.9, opacity: 0, scale: 4 } },
      ], cues: [{ id: 'c4', label: 'Caption', durationMs: 10000, changes: [{ elementId: 'cap', to: { opacity: 1, scale: 0.1 } }] }] },
    ],
  };
}

export const IDENTITY_FILMS: Record<string, () => FilmSpec> = { blank: () => blankFilm('A story'), story: storyFilm };
export const IDENTITY_PROGRESS = [0, 0.25, 0.5, 1, -1, 2, Number.NaN] as const;

/** One mutation per error branch of the bounded checker plus the semantic checks. */
export const INVALID_FILMS: Record<string, (f: FilmSpec) => unknown> = {
  notObject: () => 'film',
  array: () => [],
  version: f => ({ ...f, version: 2 }),
  missingTitle: f => { const { title: _t, ...rest } = f; return rest; },
  unknownTop: f => ({ ...f, extra: 1 }),
  tooManyTop: f => ({ ...f, a: 1, b: 2, c: 3 }),
  scenesNotList: f => ({ ...f, scenes: {} }),
  scenesEmpty: f => ({ ...f, scenes: [] }),
  sceneUnknown: f => { f.scenes[0] = { ...f.scenes[0]!, html: '<b>' } as never; return f; },
  badSceneId: f => { f.scenes[0]!.id = '-bad id'; return f; },
  longSceneId: f => { f.scenes[0]!.id = 'a'.repeat(65); return f; },
  longTitle: f => { f.scenes[0]!.title = 'x'.repeat(241); return f; },
  titleNumber: f => { (f.scenes[0] as unknown as Record<string, unknown>).title = 7; return f; },
  kindEnum: f => { (f.scenes[0]!.elements[0] as unknown as Record<string, unknown>).kind = 'video'; return f; },
  sizeEnum: f => { (f.scenes[0]!.elements[0] as unknown as Record<string, unknown>).size = 'huge'; return f; },
  widthRange: f => { f.scenes[0]!.elements[0]!.width = 0; return f; },
  poseNaN: f => { f.scenes[0]!.elements[0]!.initial.x = Number.NaN; return f; },
  poseMissing: f => { const { scale: _s, ...rest } = f.scenes[0]!.elements[0]!.initial; (f.scenes[0]!.elements[0] as unknown as Record<string, unknown>).initial = rest; return f; },
  poseUnknown: f => { (f.scenes[0]!.elements[0]!.initial as unknown as Record<string, unknown>).rotation = 0.5; return f; },
  elementsEmpty: f => { f.scenes[0]!.elements = []; return f; },
  durationFloat: f => { f.scenes[0]!.cues[0]!.durationMs = 1.5; return f; },
  durationHigh: f => { f.scenes[0]!.cues[0]!.durationMs = 10001; return f; },
  changesEmpty: f => { f.scenes[0]!.cues[0]!.changes = []; return f; },
  toEmpty: f => { f.scenes[0]!.cues[0]!.changes[0]!.to = {}; return f; },
  toUnknown: f => { (f.scenes[0]!.cues[0]!.changes[0]!.to as Record<string, unknown>).rotation = 1; return f; },
  dupScene: f => { f.scenes.push(structuredClone(f.scenes[0]!)); return f; },
  dupElement: f => { f.scenes[0]!.elements.push(structuredClone(f.scenes[0]!.elements[0]!)); return f; },
  textNoText: f => { delete f.scenes[0]!.elements[0]!.text; return f; },
  imageNoAlt: f => { f.scenes[0]!.elements.push({ id: 'img', kind: 'image', assetId: 'a', width: 0.1, height: 0.1, initial: { x: 0, y: 0, opacity: 1, scale: 1 } }); return f; },
  dupCue: f => { f.scenes[0]!.cues.push(structuredClone(f.scenes[0]!.cues[0]!)); return f; },
  badTarget: f => { f.scenes[0]!.cues[0]!.changes[0]!.elementId = 'missing'; return f; },
  manyErrors: f => { for (const s of Array.from({ length: 40 }, (_, i) => i)) f.scenes.push({ ...structuredClone(f.scenes[0]!), id: `-${s}` }); return f; },
  sceneExtraKey: f => { (f.scenes[1] as unknown as Record<string, unknown>).exit = 'fade'; return f; },
};

/** Everything a film without ADR 1208 fields must keep producing, as one JSON value. */
export function filmIdentitySnapshot(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, make] of Object.entries(IDENTITY_FILMS)) {
    const film = make();
    const steps = filmSteps(film);
    const evaluated: unknown[] = [];
    for (let i = -1; i <= steps.length; i++) for (const p of IDENTITY_PROGRESS) evaluated.push({ i, p: String(p), out: evaluateFilm(film, i, p) });
    out[name] = { validate: validateFilm(film), steps, audience: audienceFilm(film), evaluated };
  }
  const invalid: Record<string, unknown> = {};
  for (const [name, mutate] of Object.entries(INVALID_FILMS)) invalid[name] = validateFilm(mutate(storyFilm()));
  out.invalid = invalid;
  return out;
}
