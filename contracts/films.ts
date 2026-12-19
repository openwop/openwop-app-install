/** Host-local film data and deterministic evaluation shared by server and browser.
 * No HTML, provider calls, DOM, clocks or application-specific state belong here.
 */
import { FILM_TRANSITION_ID_PATTERN, hostFilmTransition } from './filmTransitions.js';
/** `phase` (0–1) exists only on `'scene'` elements (ADR 1208 D1): a renderer's
 * position, interpolated by cues exactly like `opacity`. Absent means 0. */
export interface FilmPose { x: number; y: number; opacity: number; scale: number; phase?: number }
export interface FilmElement {
  id: string;
  kind: 'text' | 'image' | 'shape' | 'scene';
  text?: string;
  /** `'scene'` only: a registered renderer id, e.g. `decktalk.compounding-ladder@1`. Never code. */
  renderer?: string;
  /** `'scene'` only: data validated against the renderer's params schema. */
  params?: Record<string, unknown>;
  assetId?: string;
  alt?: string;
  width: number;
  height: number;
  size?: 'title' | 'body' | 'caption';
  tone?: 'default' | 'accent';
  initial: FilmPose;
}
export interface FilmCue {
  id: string;
  label: string;
  durationMs: number;
  /** ADR 1207 D4 — the cue's motion starts this long after it is triggered (manual, replay, autoplay, render). */
  delayMs?: number;
  /** ADR 1207 D4 — unattended playback only (autoplay, render default timing): wait after the cue settles. */
  holdMs?: number;
  changes: { elementId: string; to: Partial<FilmPose> }[];
}
/** ADR 1208 D6: how a scene enters from the previous main-path scene. */
export interface FilmSceneEnter { transition: string; durationMs: number }
export interface FilmScene { id: string; title: string; notes?: string; enter?: FilmSceneEnter; elements: FilmElement[]; cues: FilmCue[] }
export interface FilmSpec { version: 1; title: string; scenes: FilmScene[] }
/** `durationMs` is the step's TOTAL motion time: a delayed cue's `delayMs + durationMs`
 * (ADR 1207 D4). `delayMs`/`holdMs` appear only when the cue has them. `transition` is
 * present only on the scene-start step of a scene with `enter` (ADR 1208 D6). */
export interface FilmStep { sceneId: string; cueId: string | null; label: string; durationMs: number; delayMs?: number; holdMs?: number; transition?: string }
export interface FilmSceneState { scene: FilmScene; poses: Record<string, FilmPose> }
/** `previous` and `transition` are present only while a scene's enter transition runs. */
export interface FilmEvaluation extends FilmSceneState { previous?: FilmSceneState; transition?: { id: string; progress: number } }
export interface FilmIssue { path: string; message: string }
export const FILM_LIMITS = { scenes: 100, elements: 40, cues: 40, totalCues: 1000, totalAssets: 100, text: 4000, notes: 8000, durationMs: 10000, delayMs: 10000, holdMs: 60000, sceneElements: 4, sceneParamsBytes: 8192 } as const;
/** A registered renderer id (ADR 1208 D3): `<adopter-feature>.<name>@<major>`. */
export const FILM_RENDERER_ID_PATTERN = FILM_TRANSITION_ID_PATTERN;
/** Pure data that binds a renderer id to its params schema (ADR 1208 D3). Film data
 * supplies only an id and params, never a descriptor. */
export interface FilmSceneDescriptor {
  id: string; paramsSchema: Record<string, unknown>; maxParamsBytes: number;
  /** ADR 1208 D3a: SHA-256 of the renderer module's LF-normalised source (required in an adopter descriptor). */
  sourceSha256?: string;
}
/** An adopter transition's descriptor: its id (v1 `enter` carries no params) and its D3a pin. */
export interface FilmTransitionDescriptor { id: string; sourceSha256?: string }
/** The install's closed registry, passed to `validateFilm` (ADR 1208 D4). Host
 * built-in transitions are always known and are not listed here. */
export interface FilmRegistry { scenes: ReadonlyMap<string, FilmSceneDescriptor>; transitions?: ReadonlyMap<string, FilmTransitionDescriptor> }
/** `write`: strict (save, seed). `read`: tolerant of ONE thing, a renderer id the
 * install no longer has; known renderers' params are still checked. */
export type FilmValidationMode = 'write' | 'read';
const idSchema = { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' };
const text = (maxLength: number) => ({ type: 'string', maxLength });
const number = (minimum: number, maximum: number) => ({ type: 'number', minimum, maximum });
const object = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', additionalProperties: false, properties, required });
const poseFields = { x: number(-1, 2), y: number(-1, 2), opacity: number(0, 1), scale: number(0.1, 4), phase: number(0, 1) };
export const FILM_SCHEMA = object({
  version: { const: 1 }, title: text(240), scenes: { type: 'array', minItems: 1, maxItems: FILM_LIMITS.scenes, items: object({
    id: idSchema, title: text(240), notes: text(FILM_LIMITS.notes),
    enter: object({ transition: { type: 'string', maxLength: 100, pattern: FILM_TRANSITION_ID_PATTERN }, durationMs: { type: 'integer', minimum: 0, maximum: FILM_LIMITS.durationMs } }, ['transition', 'durationMs']),
    elements: { type: 'array', minItems: 1, maxItems: FILM_LIMITS.elements, items: object({
      id: idSchema, kind: { enum: ['text', 'image', 'shape', 'scene'] }, text: text(FILM_LIMITS.text), assetId: text(200), alt: text(1000),
      // `params` is an open object here; its size and its renderer's schema are semantic checks (ADR 1208 D4).
      renderer: { type: 'string', maxLength: 100, pattern: FILM_RENDERER_ID_PATTERN }, params: { type: 'object' },
      width: number(0.01, 1), height: number(0.01, 1), size: { enum: ['title', 'body', 'caption'] }, tone: { enum: ['default', 'accent'] },
      initial: object(poseFields, ['x', 'y', 'opacity', 'scale']),
    }, ['id', 'kind', 'width', 'height', 'initial']) },
    cues: { type: 'array', maxItems: FILM_LIMITS.cues, items: object({
      id: idSchema, label: text(240), durationMs: { type: 'integer', minimum: 0, maximum: FILM_LIMITS.durationMs },
      delayMs: { type: 'integer', minimum: 0, maximum: FILM_LIMITS.delayMs }, holdMs: { type: 'integer', minimum: 0, maximum: FILM_LIMITS.holdMs },
      changes: { type: 'array', minItems: 1, maxItems: FILM_LIMITS.elements, items: object({ elementId: idSchema, to: { ...object(poseFields, []), minProperties: 1 } }, ['elementId', 'to']) },
    }, ['id', 'label', 'durationMs', 'changes']) },
  }, ['id', 'title', 'elements', 'cues']) },
}, ['version', 'title', 'scenes']);

/** Wording and defaults of the bounded checker. Parameterised (ADR 1208 review H1)
 * so a schema other than `FILM_SCHEMA` (a scene renderer's params) words its own
 * errors; `FILM_CHECK` reproduces the film checker's messages exactly.
 */
export interface SchemaCheckOptions {
  /** Applied to a string schema with no `maxLength`. */
  defaultMaxLength: number;
  messages: { const: string; enum: string; object: string; required: string; tooManyFields: string; minProperties: string; unknownField: (key: string) => string;
    list: string; listBounds: string; text: string; pattern: string; number: string; boolean: string };
}
export const FILM_CHECK: SchemaCheckOptions = {
  defaultMaxLength: 64,
  messages: {
    const: 'Unsupported film version.', enum: 'Unsupported value.', object: 'Expected an object.', required: 'Required field.',
    tooManyFields: 'Unknown fields are not permitted.', minProperties: 'An animation must change a property.', unknownField: key => `Unknown field: ${key}.`,
    list: 'Expected a list.', listBounds: 'List exceeds film limits.', text: 'Invalid or overlong text.', pattern: 'Use a stable alphanumeric ID.',
    number: 'Number is outside film limits.', boolean: 'Expected true or false.',
  },
};
const patterns = new Map<string, RegExp>();
function compiledPattern(source: string): RegExp {
  let re = patterns.get(source);
  if (!re) { re = new RegExp(source); patterns.set(source, re); }
  return re;
}
/** Bounded interpreter of a small closed schema vocabulary (`const`, `enum`, `type`,
 * `properties`, `required`, `additionalProperties: false`, `minProperties`, `items`,
 * `minItems`, `maxItems`, `maxLength`, `pattern`, `minimum`, `maximum`). Keeps
 * browser and server validation identical without bundling a schema compiler in
 * playback. An object with `additionalProperties: false` is closed: a key the schema
 * does not name is refused. Only `FILM_SCHEMA`'s `params` is open (checked
 * semantically); a params schema must close every object (`filmParamsSchemaIssues`).
 */
export function checkSchema(schema: Record<string, unknown>, value: unknown, path: string, errors: FilmIssue[], options: SchemaCheckOptions = FILM_CHECK, maxErrors = 30): void {
  if (errors.length >= maxErrors) return;
  const m = options.messages;
  const bad = (message: string) => { errors.push({ path, message }); };
  if ('const' in schema && value !== schema.const) { bad(m.const); return; }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) { bad(m.enum); return; }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { bad(m.object); return; }
    if (schema.additionalProperties !== false) return;
    const fields = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const raw = value as Record<string, unknown>;
    for (const required of (schema.required ?? []) as string[]) if (!(required in raw)) errors.push({ path: `${path}.${required}`, message: m.required });
    const keys = Object.keys(raw);
    if (keys.length > Object.keys(fields).length) { bad(m.tooManyFields); return; }
    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) bad(m.minProperties);
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(fields, key)) { bad(m.unknownField(key)); continue; }
      checkSchema(fields[key]!, raw[key], `${path}.${key}`, errors, options, maxErrors);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) { bad(m.list); return; }
    if (value.length < Number(schema.minItems ?? 0) || value.length > Number(schema.maxItems)) { bad(m.listBounds); return; }
    value.forEach((item, i) => checkSchema(schema.items as Record<string, unknown>, item, `${path}[${i}]`, errors, options, maxErrors));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string' || value.length > Number(schema.maxLength ?? options.defaultMaxLength)) { bad(m.text); return; }
    if (typeof schema.pattern === 'string' && !compiledPattern(schema.pattern).test(value)) bad(m.pattern);
  } else if (schema.type === 'number' || schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < Number(schema.minimum) || value > Number(schema.maximum) || (schema.type === 'integer' && !Number.isInteger(value))) bad(m.number);
  } else if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') bad(m.boolean);
  }
}
/** Wording for a renderer's params; `FILM_CHECK` stays the film's own. */
export const FILM_PARAMS_CHECK: SchemaCheckOptions = {
  defaultMaxLength: 64,
  messages: { ...FILM_CHECK.messages, const: 'Unsupported value.', minProperties: 'Too few fields.', listBounds: 'List length is outside its limits.', pattern: 'Text does not match its required format.', number: 'Number is outside its limits.' },
};
const PARAMS_KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems', 'enum', 'minimum', 'maximum', 'maxLength', 'pattern']);
const PARAMS_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean']);
/** ADR 1208 D3 (review H1): a params schema may use only the normalised subset the
 * bounded checker interprets. Anything else is refused, never silently passed. */
export function filmParamsSchemaIssues(schema: unknown, path = 'paramsSchema', root = true): string[] {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [`${path}: not a schema object`];
  const s = schema as Record<string, unknown>, out: string[] = [];
  for (const key of Object.keys(s)) if (!PARAMS_KEYWORDS.has(key)) out.push(`${path}: unsupported keyword ${key}`);
  if (root && s.type !== 'object') out.push(`${path}: params must be an object`);
  if (s.enum !== undefined && (!Array.isArray(s.enum) || s.enum.length === 0 || !s.enum.every(v => v === null || ['string', 'number', 'boolean'].includes(typeof v)))) out.push(`${path}: enum must list primitive values`);
  if (s.type === undefined && s.enum === undefined) out.push(`${path}: type or enum is required`);
  if (s.type !== undefined && !PARAMS_TYPES.has(String(s.type))) out.push(`${path}: unsupported type ${String(s.type)}`);
  for (const key of ['minimum', 'maximum', 'minItems', 'maxItems', 'maxLength'] as const) if (s[key] !== undefined && (typeof s[key] !== 'number' || !Number.isFinite(s[key]))) out.push(`${path}: ${key} must be a number`);
  if (s.pattern !== undefined) {
    if (typeof s.pattern !== 'string' || s.pattern.length > 200 || /\\[1-9]|\\k</.test(s.pattern)) out.push(`${path}: pattern must be a bounded expression without backreferences`);
    else { try { new RegExp(s.pattern); } catch { out.push(`${path}: pattern does not compile`); } }
  }
  if (s.type === 'object') {
    if (s.additionalProperties !== false) out.push(`${path}: objects must set additionalProperties: false`);
    const props = s.properties;
    if (!props || typeof props !== 'object' || Array.isArray(props)) out.push(`${path}: objects must list properties`);
    else for (const [k, v] of Object.entries(props as Record<string, unknown>)) out.push(...filmParamsSchemaIssues(v, `${path}.${k}`, false));
    if (s.required !== undefined && (!Array.isArray(s.required) || !s.required.every(r => typeof r === 'string' && !!props && typeof props === 'object' && Object.prototype.hasOwnProperty.call(props, r)))) out.push(`${path}: required must name listed properties`);
  } else if (s.properties !== undefined || s.required !== undefined || s.additionalProperties !== undefined) out.push(`${path}: object keywords on a non-object`);
  if (s.type === 'array') {
    if (s.items === undefined) out.push(`${path}: arrays must declare items`);
    else out.push(...filmParamsSchemaIssues(s.items, `${path}[]`, false));
  } else if (s.items !== undefined) out.push(`${path}: items on a non-array`);
  return out;
}
const canonicalJson = (x: unknown): unknown => Array.isArray(x) ? x.map(canonicalJson) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canonicalJson((x as Record<string, unknown>)[k])])) : x;
/** Size of a value's canonical JSON in UTF-8 bytes (ADR 1208 D1: params ≤ 8 KB). */
export function canonicalJsonBytes(value: unknown): number { return new TextEncoder().encode(JSON.stringify(canonicalJson(value))).length; }

/** ADR 1208 D4: strict on write, tolerant on read, fail closed. Without a registry
 * every `'scene'` element is unknown, so a write path that forgets it refuses them. */
export function validateFilm(value: unknown, registry?: FilmRegistry, mode: FilmValidationMode = 'write'): FilmIssue[] {
  const errors: FilmIssue[] = [];
  checkSchema(FILM_SCHEMA, value, 'film', errors);
  if (errors.length) return errors;
  const film = value as FilmSpec;
  const scenes = new Set<string>(), cues = new Set<string>();
  const assets = new Set<string>();
  let count = 0;
  for (const [sceneIndex, scene] of film.scenes.entries()) {
    if (scenes.has(scene.id)) errors.push({ path: scene.id, message: 'Duplicate scene ID.' });
    // ADR 1208 D6: transitions come from a closed registry (host built-ins in T1),
    // and the first main-path scene has nothing to transition from.
    if (scene.enter && sceneIndex === 0) errors.push({ path: scene.id, message: 'The first scene has no scene to transition from.' });
    // An adopter transition the install no longer has is tolerated on read (a cut), like a renderer.
    else if (scene.enter && !hostFilmTransition(scene.enter.transition) && !registry?.transitions?.has(scene.enter.transition) && mode === 'write') errors.push({ path: scene.id, message: 'Unknown scene transition.' });
    scenes.add(scene.id);
    const elements = new Set<string>(), sceneKinds = new Set<string>();
    let sceneElements = 0;
    for (const e of scene.elements) {
      if (elements.has(e.id)) errors.push({ path: e.id, message: 'Duplicate element ID.' });
      elements.add(e.id);
      if (e.kind === 'scene') { sceneKinds.add(e.id); sceneElements++; validateSceneElement(e, registry, mode, errors); }
      else if (e.renderer !== undefined || e.params !== undefined) errors.push({ path: e.id, message: 'Only scene elements take a renderer and params.' });
      else if (e.initial.phase !== undefined) errors.push({ path: e.id, message: 'Only scene elements have a phase.' });
      if (e.kind === 'text' && typeof e.text !== 'string') errors.push({ path: e.id, message: 'Text elements require text.' });
      if (e.kind === 'image' && (!e.assetId || typeof e.alt !== 'string')) errors.push({ path: e.id, message: 'Images require a Media asset ID and alternative text.' });
      if (e.kind === 'image' && e.assetId) assets.add(e.assetId);
    }
    if (sceneElements > FILM_LIMITS.sceneElements) errors.push({ path: scene.id, message: 'Too many scene elements in one scene.' });
    for (const cue of scene.cues) {
      count++;
      if (cues.has(cue.id)) errors.push({ path: cue.id, message: 'Duplicate cue ID.' });
      cues.add(cue.id);
      const targets = new Set<string>();
      for (const change of cue.changes) {
        if (!elements.has(change.elementId) || targets.has(change.elementId)) errors.push({ path: cue.id, message: 'Cue targets must name distinct elements in this scene.' });
        else if (change.to.phase !== undefined && !sceneKinds.has(change.elementId)) errors.push({ path: cue.id, message: 'Only scene elements have a phase.' });
        targets.add(change.elementId);
      }
    }
  }
  if (count > FILM_LIMITS.totalCues) errors.push({ path: 'film.scenes', message: 'Too many animation cues.' });
  if (assets.size > FILM_LIMITS.totalAssets) errors.push({ path: 'film.scenes', message: 'Too many image assets.' });
  return errors;
}
function validateSceneElement(e: FilmElement, registry: FilmRegistry | undefined, mode: FilmValidationMode, errors: FilmIssue[]): void {
  if (typeof e.renderer !== 'string' || !e.params || typeof e.alt !== 'string') { errors.push({ path: e.id, message: 'Scene elements require a renderer, params and alternative text.' }); return; }
  if (e.text !== undefined || e.assetId !== undefined) { errors.push({ path: e.id, message: 'Scene elements take no text or Media asset.' }); return; }
  const descriptor = registry?.scenes.get(e.renderer);
  const limit = Math.min(FILM_LIMITS.sceneParamsBytes, descriptor?.maxParamsBytes ?? FILM_LIMITS.sceneParamsBytes);
  if (canonicalJsonBytes(e.params) > limit) { errors.push({ path: e.id, message: 'Scene params exceed their size limit.' }); return; }
  if (!descriptor) {
    // Read paths tolerate a renderer the install no longer has: the stage draws `alt`.
    if (mode === 'write') errors.push({ path: e.id, message: 'Unknown scene renderer.' });
    return;
  }
  if (descriptor.id !== e.renderer || filmParamsSchemaIssues(descriptor.paramsSchema).length) { errors.push({ path: e.id, message: 'This scene renderer is not usable here.' }); return; }
  checkSchema(descriptor.paramsSchema, e.params, `${e.id}.params`, errors, FILM_PARAMS_CHECK);
}
export function audienceFilm(film: FilmSpec): FilmSpec {
  return { version: film.version, title: film.title, scenes: film.scenes.map(({ notes: _notes, ...scene }) => ({ ...scene, ...(scene.enter ? { enter: { ...scene.enter } } : {}), elements: scene.elements.map(e => ({ ...e, ...(e.params ? { params: structuredClone(e.params) } : {}), initial: { ...e.initial } })), cues: scene.cues.map(c => ({ ...c, changes: c.changes.map(change => ({ elementId: change.elementId, to: { ...change.to } })) })) })) };
}
export function filmSteps(film: FilmSpec): FilmStep[] {
  // A scene's enter transition rides its existing scene-start step (ADR 1208 D6), so no
  // step index moves and a film without `enter` gets byte-identical steps.
  return film.scenes.flatMap(scene => [scene.enter ? { sceneId: scene.id, cueId: null, label: scene.title, durationMs: scene.enter.durationMs, transition: scene.enter.transition } : { sceneId: scene.id, cueId: null, label: scene.title, durationMs: 0 }, ...scene.cues.map((c): FilmStep => {
    const step: FilmStep = { sceneId: scene.id, cueId: c.id, label: c.label, durationMs: (c.delayMs ?? 0) + c.durationMs };
    if (c.delayMs !== undefined) step.delayMs = c.delayMs;
    if (c.holdMs !== undefined) step.holdMs = c.holdMs;
    return step;
  })]);
}
export interface FilmTimelineEntry { startMs: number; endMs: number }
/** ADR 1207 D4 — the one owner of when each step happens. `holds: false` is the
 * motion timeline (a presenter's `positionMs`); `holds: true` is the unattended
 * schedule any autoplay or render must use. Nobody re-derives either.
 * With holds, a step's `holdMs` delays the NEXT step's start; `endMs` is always motion end. */
export function filmTimeline(film: FilmSpec, options: { holds: boolean } = { holds: false }): FilmTimelineEntry[] {
  let at = 0;
  return filmSteps(film).map(step => {
    const startMs = at, endMs = startMs + step.durationMs;
    at = endMs + (options.holds ? step.holdMs ?? 0 : 0);
    return { startMs, endMs };
  });
}
function cueProgress(stepProgress: number, delayMs: number, durationMs: number): number {
  const elapsed = stepProgress * (delayMs + durationMs) - delayMs;
  if (durationMs === 0) return elapsed >= 0 ? 1 : 0;
  return Math.max(0, Math.min(1, elapsed / durationMs));
}
export function evaluateFilm(film: FilmSpec, index: number, progress = 1): FilmEvaluation {
  const steps = filmSteps(film);
  const at = Math.max(0, Math.min(steps.length - 1, Math.floor(index)));
  const step = steps[at];
  const scene = film.scenes.find(s => s.id === step?.sceneId) ?? film.scenes[0]!;
  const poses: Record<string, FilmPose> = Object.create(null) as Record<string, FilmPose>;
  for (const e of scene.elements) poses[e.id] = { ...e.initial };
  const stepProgress = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 1;
  if (step?.cueId) for (const cue of scene.cues) {
    const active = cue.id === step.cueId;
    // ADR 1207 D4: step progress spans delay + motion; remap to the cue's own
    // progress. Undelayed cues take the identity, so existing films are unchanged.
    const p = active && cue.delayMs ? cueProgress(stepProgress, cue.delayMs, cue.durationMs) : stepProgress;
    for (const change of cue.changes) {
      const pose = poses[change.elementId];
      if (!pose) continue;
      for (const key of ['x', 'y', 'opacity', 'scale', 'phase'] as const) {
        const to = change.to[key];
        // `phase` may be absent from `initial` (ADR 1208 D1): it starts at 0.
        if (to !== undefined) { const from = pose[key] ?? 0; pose[key] = active ? from + (to - from) * p : to; }
      }
    }
    if (active) break;
  }
  // ADR 1208 D6: while an enter transition runs, the previous main-path scene takes
  // part settled at its last step. The scene-start step's own poses are the
  // incoming layer. (ADR 1209 detail scenes, when they exist, choose `previous` from
  // film data; until then every scene is on the main path.)
  if (step?.transition && step.cueId === null && step.durationMs > 0 && stepProgress < 1) {
    const sceneIndex = film.scenes.indexOf(scene);
    const before = sceneIndex > 0 ? at - 1 : -1;
    if (before >= 0) {
      const { scene: previousScene, poses: previousPoses } = evaluateFilm(film, before, 1);
      return { scene, poses, previous: { scene: previousScene, poses: previousPoses }, transition: { id: step.transition, progress: stepProgress } };
    }
  }
  return { scene, poses };
}
export function blankFilm(title: string): FilmSpec {
  return { version: 1, title, scenes: [{ id: 'opening', title, elements: [
    { id: 'heading', kind: 'text', text: title, size: 'title', width: 0.84, height: 0.3, initial: { x: 0.08, y: 0.18, opacity: 1, scale: 1 } },
    { id: 'message', kind: 'text', text: 'One visual story. Your pace.', size: 'body', width: 0.84, height: 0.25, initial: { x: 0.08, y: 0.6, opacity: 0, scale: 1 } },
  ], cues: [{ id: 'reveal-message', label: 'Reveal message', durationMs: 500, changes: [{ elementId: 'message', to: { opacity: 1, y: 0.55 } }] }] }] };
}
