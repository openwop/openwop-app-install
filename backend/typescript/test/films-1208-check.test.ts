import { describe, expect, it } from 'vitest';
import { checkSchema, FILM_CHECK, type FilmIssue, type SchemaCheckOptions } from '../../../contracts/films.js';

/** ADR 1208 review H1: the bounded checker is general, not film-specific. Film
 * wording is unchanged (pinned by films-1208-identity.test.ts); these cases pin
 * the generalisation itself. */
const PARAMS: SchemaCheckOptions = { ...FILM_CHECK, defaultMaxLength: 16, messages: { ...FILM_CHECK.messages, pattern: 'Does not match.', const: 'Wrong constant.', minProperties: 'Too few fields.' } };
const run = (schema: Record<string, unknown>, value: unknown, options?: SchemaCheckOptions) => { const errors: FilmIssue[] = []; checkSchema(schema, value, 'v', errors, options); return errors; };

describe('ADR 1208 T1: generalised schema checker', () => {
  it('takes the pattern from the schema, not a fixed id regex', () => {
    const schema = { type: 'string', maxLength: 20, pattern: '^[a-z]+\\.[a-z]+@[1-9][0-9]*$' };
    expect(run(schema, 'openwop.fade@1')).toEqual([]);
    // The old fixed id regex refused dots and `@`; it also accepted this value.
    expect(run(schema, 'Plain_id', PARAMS)).toEqual([{ path: 'v', message: 'Does not match.' }]);
  });
  it('treats a missing `required` as none and a missing `properties` as closed', () => {
    expect(run({ type: 'object', additionalProperties: false, properties: { a: { type: 'number', minimum: 0, maximum: 1 } } }, {})).toEqual([]);
    expect(run({ type: 'object', additionalProperties: false }, { a: 1 })).toEqual([{ path: 'v', message: 'Unknown fields are not permitted.' }]);
  });
  it('uses the caller-supplied wording and default text length', () => {
    expect(run({ const: 2 }, 1, PARAMS)).toEqual([{ path: 'v', message: 'Wrong constant.' }]);
    expect(run({ type: 'object', additionalProperties: false, properties: { a: { type: 'string' } }, minProperties: 1 }, {}, PARAMS)).toEqual([{ path: 'v', message: 'Too few fields.' }]);
    expect(run({ type: 'string' }, 'x'.repeat(17), PARAMS)).toEqual([{ path: 'v', message: 'Invalid or overlong text.' }]);
    expect(run({ type: 'string' }, 'x'.repeat(17))).toEqual([]);
  });
  it('checks booleans instead of passing them silently', () => {
    expect(run({ type: 'boolean' }, true)).toEqual([]);
    expect(run({ type: 'boolean' }, 'true')).toEqual([{ path: 'v', message: 'Expected true or false.' }]);
  });
});
