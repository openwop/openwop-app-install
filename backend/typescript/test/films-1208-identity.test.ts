import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { filmIdentitySnapshot } from './support/filmIdentityFixtures.js';

/**
 * ADR 1208 acceptance, written before any ADR 1208 code: a film WITHOUT the new
 * fields (`enter`, `'scene'` elements, `phase`) produces byte-identical
 * `filmSteps`, `evaluateFilm`, `audienceFilm` and `validateFilm` output, and every
 * existing checker error path and message is unchanged (review H1). The fixture was
 * generated from the unchanged contract on `origin/main`.
 *
 * `INTENTIONAL` lists invalid-film cases whose message changes ONLY because an
 * accepted ADR added a field to that object's schema. The checker's bound
 * "more keys than the schema has fields" then no longer trips for a single extra
 * key, and the next check names the key instead. Each entry is still refused, at
 * the same path. Nothing else may differ.
 */
const INTENTIONAL: Record<string, { adr: string; now: { path: string; message: string }[] }> = {
  // A scene object gained `enter`; one extra key on a scene with notes is now named.
  sceneUnknown: { adr: 'ADR 1208 T1 (FilmScene.enter)', now: [{ path: 'film.scenes[0]', message: 'Unknown field: html.' }] },
  // A pose gained `phase`; one extra key on `initial` is now named.
  poseUnknown: { adr: 'ADR 1208 P1 (FilmPose.phase)', now: [{ path: 'film.scenes[0].elements[0].initial', message: 'Unknown field: rotation.' }] },
};

describe('ADR 1208: films without the new fields are unchanged', () => {
  it('matches the pre-ADR snapshot byte for byte', () => {
    const before = JSON.parse(readFileSync(new URL('./fixtures/films-1208-identity.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    const now = JSON.parse(JSON.stringify(filmIdentitySnapshot())) as Record<string, unknown>;
    const invalidBefore = { ...(before.invalid as Record<string, unknown>) };
    const invalidNow = { ...(now.invalid as Record<string, unknown>) };
    for (const [name, change] of Object.entries(INTENTIONAL)) {
      expect(invalidNow[name], `${name} (${change.adr})`).toEqual(change.now);
      const was = invalidBefore[name] as { path: string }[];
      expect(change.now.map(e => e.path), `${name} keeps its path`).toEqual(was.map(e => e.path));
      delete invalidBefore[name]; delete invalidNow[name];
    }
    expect({ ...now, invalid: invalidNow }).toEqual({ ...before, invalid: invalidBefore });
    // toEqual ignores key order; the claim is byte identity, so compare the bytes too.
    expect(JSON.stringify({ ...now, invalid: invalidNow })).toBe(JSON.stringify({ ...before, invalid: invalidBefore }));
  });
});
