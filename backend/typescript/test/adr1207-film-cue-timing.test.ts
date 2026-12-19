/**
 * ADR 1207 P2 — cue `delayMs`/`holdMs` on the server side of the shared contract.
 * The browser and server run one `validateFilm`; the served `canvas.film` schema is
 * the same `FILM_SCHEMA`, which must still compile under Ajv 2020-12 (RFC gate
 * note) and agree with the bounded in-file checker on the new bounds.
 */
import Ajv2020 from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { blankFilm, FILM_SCHEMA, validateFilm, type FilmSpec } from '../../../contracts/films.js';

function timed(fields: Record<string, unknown>): FilmSpec {
  const film = blankFilm('Server timing');
  Object.assign(film.scenes[0]!.cues[0]!, fields);
  return film;
}
const cases: [Record<string, unknown>, boolean][] = [
  [{}, true], [{ delayMs: 0 }, true], [{ delayMs: 10_000 }, true], [{ holdMs: 60_000 }, true], [{ delayMs: 250, holdMs: 1500 }, true],
  [{ delayMs: 10_001 }, false], [{ holdMs: 60_001 }, false], [{ delayMs: -1 }, false], [{ holdMs: 2.5 }, false], [{ delayMs: '5' }, false], [{ pauseMs: 5 }, false],
];

describe('ADR 1207 P2 — cue timing fields, server side', () => {
  it('the served schema compiles under Ajv 2020-12 and agrees with validateFilm on every bound', () => {
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const validate = ajv.compile(FILM_SCHEMA);
    for (const [fields, ok] of cases) {
      const film = timed(fields);
      expect({ fields, ajv: validate(film) }).toEqual({ fields, ajv: ok });
      expect({ fields, checker: validateFilm(film).length === 0 }).toEqual({ fields, checker: ok });
    }
  });
});
