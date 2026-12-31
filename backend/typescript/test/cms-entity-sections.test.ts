/**
 * ADR 0407 Phase 2 — the entity-backed section builders (`entityList` /
 * `entityDetail`): structural validation only (reference-not-copy — the
 * productGrid model), bounded/clamped config, partial-mode tolerance.
 *
 * Sabotage-witnessed (/grade-tests w16): dropping the `Math.min(…, 24)` clamp, the
 * `cleanOpaqueToken(termId)` guard, the asc/desc `sortDir` allowlist, the finite-number
 * `limit` check, or the `!partial && !typeName` / `!entityId` throws in
 * `validateSection` each turns the named case red.
 */
import { describe, expect, it } from 'vitest';
import { validateSections } from '../src/features/cms/cmsService.js';

const sec = (type: string, data: Record<string, unknown>) => [{ sectionId: 's1', type, data }];

describe('ADR 0407 entity-backed sections — validation', () => {
  it('accepts a full entityList config and clamps limit to 24', () => {
    const [s] = validateSections(sec('entityList', {
      eyebrow: 'Team', heading: 'Meet the team',
      tenantId: 'tenant-1', typeName: 'team-member',
      titleField: 'name', bodyField: 'role',
      limit: 500, sortKey: 'name', sortDir: 'asc',
    }));
    expect(s?.data).toMatchObject({
      tenantId: 'tenant-1', typeName: 'team-member', titleField: 'name',
      bodyField: 'role', limit: 24, sortKey: 'name', sortDir: 'asc',
    });
  });

  // ADR 1377 item 27 — one item over the cap is refused by name; it used to be left out without a word.
  // Sabotage: `metaFields: values(9, …)` or `filters: list(9, …)` in cmsSectionFields.
  it('keeps the list look and up to three details and filters, refuses a fourth, and stores no unknown layout (ADR 1367 D3)', () => {
    const base = { tenantId: 'a', typeName: 't', titleField: 'n' };
    const [s] = validateSections(sec('entityList', {
      ...base, layout: 'table', imageField: 'photo', linkField: 'url', metaFields: ['a', '', 'b', 'c'],
      filters: [{ key: 'kind', value: 'talk' }, { key: 'x' }, { key: 'y', value: 'z' }],
      paged: true, emptyText: 'Nothing yet.', hideEmpty: false,
    }));
    expect(s?.data).toEqual({
      ...base, layout: 'table', imageField: 'photo', linkField: 'url', metaFields: ['a', 'b', 'c'],
      filters: [{ key: 'kind', value: 'talk' }, { key: 'y', value: 'z' }], paged: true, emptyText: 'Nothing yet.',
    });
    const refused = (data: Record<string, unknown>): unknown => {
      try { validateSections(sec('entityList', { ...base, ...data })); return 'stored'; } catch (err) { return (err as { details?: unknown }).details; }
    };
    const full = [{ key: 'a', value: '1' }, { key: 'b', value: '2' }, { key: 'c', value: '3' }];
    expect(refused({ metaFields: ['a', '', 'b', 'c', 'd'] })).toMatchObject({ field: 'sections[0].metaFields', reason: 'too_many', count: 4, max: 3 });
    expect(refused({ filters: [...full, { key: 'over', value: 'cap' }] })).toMatchObject({ field: 'sections[0].filters', reason: 'too_many', count: 4, max: 3 });
    // An empty or half-filled filter is not one of the three, and is not stored.
    expect(validateSections(sec('entityList', { ...base, filters: [{}, { key: 'x' }, ...full] }))[0]?.data).toEqual({ ...base, filters: full });
    expect(validateSections(sec('entityList', { ...base, layout: 'mosaic', filters: 'no', metaFields: 3 }))[0]?.data).toEqual(base);
  });

  it('rejects an entityList missing its reference triplet (tenantId/typeName/titleField)', () => {
    expect(() => validateSections(sec('entityList', { typeName: 't', titleField: 'x' }))).toThrow(/tenantId/);
    expect(() => validateSections(sec('entityList', { tenantId: 'a', titleField: 'x' }))).toThrow(/typeName/);
    expect(() => validateSections(sec('entityList', { tenantId: 'a', typeName: 't' }))).toThrow(/titleField/);
  });

  it('stores a bounded termId and drops a malformed one (ADR 0407 Phase 3)', () => {
    const [ok] = validateSections(sec('entityList', {
      tenantId: 'a', typeName: 't', titleField: 'n', termId: 'term-abc_123',
    }));
    expect(ok?.data.termId).toBe('term-abc_123');
    const [bad] = validateSections(sec('entityList', {
      tenantId: 'a', typeName: 't', titleField: 'n', termId: 'nope nope!',
    }));
    expect(bad?.data.termId).toBeUndefined();
  });

  it('drops an invalid sortDir and non-numeric limit instead of storing them', () => {
    const [s] = validateSections(sec('entityList', {
      tenantId: 'a', typeName: 't', titleField: 'n', sortDir: 'sideways', limit: 'many',
    }));
    expect(s?.data.sortDir).toBeUndefined();
    expect(s?.data.limit).toBeUndefined();
  });

  it('accepts entityDetail and requires its entityId', () => {
    const [s] = validateSections(sec('entityDetail', {
      tenantId: 'a', typeName: 'team-member', entityId: 'e-42', titleField: 'name', imageField: 'photo', metaFields: ['a', '', 'b', 'c'], linkField: 'x',
    }));
    expect(s?.data).toEqual({ tenantId: 'a', typeName: 'team-member', entityId: 'e-42', titleField: 'name', imageField: 'photo', metaFields: ['a', 'b', 'c'] });
    expect(() => validateSections(sec('entityDetail', { tenantId: 'a', typeName: 't', titleField: 'n' }))).toThrow(/entityId/);
  });
});
