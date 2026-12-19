import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import { audienceFilm, canonicalJsonBytes, evaluateFilm, FILM_SCHEMA, filmParamsSchemaIssues, filmSteps, validateFilm, type FilmRegistry } from '../../../contracts/films.js';
import { EMPTY_FILM_REGISTRY } from '../../../contracts/filmSceneRegistry.js';
import { installFilmRegistry } from '../src/features/filmSceneRegistry.js';
import { ADOPTER_FILM_DESCRIPTORS } from '../src/features/adopterFilmScenes.generated.js';
import { LADDER, ladderFilm, TEST_REGISTRY } from './support/filmSceneTestRegistry.js';
import { storyFilm } from './support/filmIdentityFixtures.js';

/** ADR 1208 P1: the `'scene'` element kind, `phase`, and strict/tolerant validation. */
const msgs = (issues: { message: string }[]) => issues.map(i => i.message);

describe('ADR 1208 P1: scene elements in the film contract', () => {
  it('accepts a known renderer with valid params on write', () => {
    expect(validateFilm(ladderFilm(), TEST_REGISTRY, 'write')).toEqual([]);
    expect(validateFilm(ladderFilm(), TEST_REGISTRY, 'read')).toEqual([]);
  });

  it('fails closed: no registry, or the empty install registry, refuses every scene element on write', () => {
    expect(msgs(validateFilm(ladderFilm()))).toEqual(['Unknown scene renderer.']);
    expect(msgs(validateFilm(ladderFilm(), installFilmRegistry(), 'write'))).toEqual(['Unknown scene renderer.']);
    expect(msgs(validateFilm(ladderFilm(), EMPTY_FILM_REGISTRY, 'write'))).toEqual(['Unknown scene renderer.']);
    // openwop-app ships no adopter descriptor, so the install registry is empty there;
    // an adopter's install registry holds exactly its own scene descriptors (none is the test ladder).
    expect(installFilmRegistry().scenes.size).toBe(ADOPTER_FILM_DESCRIPTORS.filter((d) => 'filmSceneDescriptor' in d.module).length);
  });

  it('reads tolerate only an unknown renderer id', () => {
    expect(validateFilm(ladderFilm('test.removed@1'), TEST_REGISTRY, 'read')).toEqual([]);
    expect(validateFilm(ladderFilm(), undefined, 'read')).toEqual([]);
    expect(msgs(validateFilm(ladderFilm('test.removed@1'), TEST_REGISTRY, 'write'))).toEqual(['Unknown scene renderer.']);
    // A known renderer's params are checked on read too.
    for (const mode of ['write', 'read'] as const) {
      expect(validateFilm(ladderFilm(LADDER.id, { rungs: 11 }), TEST_REGISTRY, mode)).toEqual([{ path: 'ladder.params.rungs', message: 'Number is outside its limits.' }]);
      expect(validateFilm(ladderFilm(LADDER.id, { rungs: 2, shader: 'void main(){}' }), TEST_REGISTRY, mode)).toEqual([{ path: 'ladder.params', message: 'Unknown field: shader.' }]);
      expect(validateFilm(ladderFilm(LADDER.id, { label: 'x' }), TEST_REGISTRY, mode)).toEqual([{ path: 'ladder.params.rungs', message: 'Required field.' }]);
      expect(validateFilm(ladderFilm(LADDER.id, { rungs: 2, colors: ['red'] }), TEST_REGISTRY, mode)).toEqual([{ path: 'ladder.params.colors[0]', message: 'Unsupported value.' }]);
    }
  });

  it('caps params at 8 KB of canonical JSON on every path, known or not', () => {
    const big = { rungs: 2, label: 'x', pad: 'y'.repeat(8200) };
    expect(canonicalJsonBytes(big)).toBeGreaterThan(8192);
    for (const [renderer, mode] of [[LADDER.id, 'write'], [LADDER.id, 'read'], ['test.removed@1', 'read']] as const) {
      expect(msgs(validateFilm(ladderFilm(renderer, big), TEST_REGISTRY, mode))).toEqual(['Scene params exceed their size limit.']);
    }
    const tight: FilmRegistry = { scenes: new Map([[LADDER.id, { ...LADDER, maxParamsBytes: 10 }]]) };
    expect(msgs(validateFilm(ladderFilm(), tight, 'write'))).toEqual(['Scene params exceed their size limit.']);
  });

  it('refuses a descriptor whose params schema is outside the interpreter subset', () => {
    const open: FilmRegistry = { scenes: new Map([[LADDER.id, { ...LADDER, paramsSchema: { type: 'object', properties: { rungs: { type: 'integer' } } } }]]) };
    expect(msgs(validateFilm(ladderFilm(LADDER.id, { rungs: 1 }), open, 'write'))).toEqual(['This scene renderer is not usable here.']);
    expect(msgs(validateFilm(ladderFilm(LADDER.id, { rungs: 1 }), open, 'read'))).toEqual(['This scene renderer is not usable here.']);
    const misnamed: FilmRegistry = { scenes: new Map([[LADDER.id, { ...LADDER, id: 'test.other@1' }]]) };
    expect(msgs(validateFilm(ladderFilm(), misnamed, 'write'))).toEqual(['This scene renderer is not usable here.']);
  });

  it('filmParamsSchemaIssues names every unsupported construct', () => {
    expect(filmParamsSchemaIssues(LADDER.paramsSchema)).toEqual([]);
    expect(filmParamsSchemaIssues({ type: 'string' })).toEqual(['paramsSchema: params must be an object']);
    expect(filmParamsSchemaIssues({ type: 'object', additionalProperties: false, properties: { a: { type: 'string', format: 'uri' } } })).toEqual(['paramsSchema.a: unsupported keyword format']);
    expect(filmParamsSchemaIssues({ type: 'object', additionalProperties: false, properties: { a: { type: 'string', pattern: '(a)\\1' } } })).toEqual(['paramsSchema.a: pattern must be a bounded expression without backreferences']);
    expect(filmParamsSchemaIssues({ type: 'object', additionalProperties: false, properties: { a: { type: 'object', properties: {} } } })).toEqual(['paramsSchema.a: objects must set additionalProperties: false']);
    expect(filmParamsSchemaIssues({ type: 'object', additionalProperties: false, properties: {}, required: ['b'] })).toEqual(['paramsSchema: required must name listed properties']);
    expect(filmParamsSchemaIssues({ type: 'object', additionalProperties: false, properties: { a: { type: 'array' } } })).toEqual(['paramsSchema.a: arrays must declare items']);
    expect(filmParamsSchemaIssues({ type: 'object', additionalProperties: false, properties: { a: { $ref: '#/x' } } })).toEqual(['paramsSchema.a: unsupported keyword $ref', 'paramsSchema.a: type or enum is required']);
  });

  it('keeps phase, renderer and params to scene elements, and bounds scene elements per scene', () => {
    const textPhase = storyFilm(); textPhase.scenes[0]!.elements[0]!.initial.phase = 0.5;
    expect(msgs(validateFilm(textPhase, TEST_REGISTRY))).toEqual(['Only scene elements have a phase.']);
    const cuePhase = storyFilm(); cuePhase.scenes[0]!.cues[0]!.changes[0]!.to = { phase: 1 };
    expect(msgs(validateFilm(cuePhase, TEST_REGISTRY))).toEqual(['Only scene elements have a phase.']);
    const textRenderer = storyFilm(); textRenderer.scenes[0]!.elements[0]!.renderer = LADDER.id;
    expect(msgs(validateFilm(textRenderer, TEST_REGISTRY))).toEqual(['Only scene elements take a renderer and params.']);
    const noAlt = ladderFilm(); delete noAlt.scenes[1]!.elements[1]!.alt;
    expect(msgs(validateFilm(noAlt, TEST_REGISTRY))).toEqual(['Scene elements require a renderer, params and alternative text.']);
    const withText = ladderFilm(); withText.scenes[1]!.elements[1]!.text = 'hi';
    expect(msgs(validateFilm(withText, TEST_REGISTRY))).toEqual(['Scene elements take no text or Media asset.']);
    const crowded = ladderFilm();
    for (let i = 0; i < 4; i++) crowded.scenes[1]!.elements.push({ ...structuredClone(crowded.scenes[1]!.elements[1]!), id: `more-${i}` });
    expect(msgs(validateFilm(crowded, TEST_REGISTRY))).toEqual(['Too many scene elements in one scene.']);
    crowded.scenes[1]!.elements.pop();
    expect(validateFilm(crowded, TEST_REGISTRY)).toEqual([]);
    const badPhase = ladderFilm(); badPhase.scenes[1]!.cues[0]!.changes[0]!.to = { phase: 1.5 };
    expect(msgs(validateFilm(badPhase, TEST_REGISTRY))).toEqual(['Number is outside film limits.']);
  });

  it('interpolates phase like opacity across cues, starting from 0, and is continuous between steps', () => {
    const film = ladderFilm(), steps = filmSteps(film);
    const at = (cueId: string) => steps.findIndex(s => s.cueId === cueId);
    expect(evaluateFilm(film, at('rung-1') - 1).poses.ladder!.phase).toBeUndefined();
    expect(evaluateFilm(film, at('rung-1'), 0.5).poses.ladder!.phase).toBeCloseTo(0.165);
    expect(evaluateFilm(film, at('rung-2'), 0.5).poses.ladder!.phase).toBeCloseTo(0.495);
    expect(evaluateFilm(film, at('rung-3'), 1).poses.ladder!.phase).toBe(1);
    for (let k = at('rung-2'); k <= at('rung-3'); k++) expect(evaluateFilm(film, k, 0).poses).toEqual(evaluateFilm(film, k - 1, 1).poses);
  });

  it('gives the audience a deep copy of params and the advertised schema still compiles', () => {
    const film = ladderFilm(), audience = audienceFilm(film);
    expect(audience.scenes[1]!.elements[1]!.params).toEqual({ rungs: 3, label: 'Growth' });
    audience.scenes[1]!.elements[1]!.params!.rungs = 9;
    expect(film.scenes[1]!.elements[1]!.params!.rungs).toBe(3);
    const validate = new Ajv2020({ allErrors: true, strict: false }).compile(FILM_SCHEMA);
    expect(validate(film)).toBe(true);
    const badId = ladderFilm('Test.Ladder'); expect(validate(badId)).toBe(false);
  });
});
