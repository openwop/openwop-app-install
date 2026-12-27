/**
 * Host artifact-type registry (ADR 0055 / RFC 0071/0075) — unit. The seeded
 * host-native types, ajv validation (registered must validate; unregistered is the
 * escape hatch), and listing.
 *
 * TST-BZD-26 (grade-tests w66). Red when: a host doc type stops being seeded; a registered
 * payload stops being validated (or an invalid one passes); the unregistered escape hatch
 * stops answering valid. The registry is reset AND reseeded per case — case 3 registers a
 * pack type, which made case 1's "every type is host" order-dependent under shuffle.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  seedHostArtifactTypes, validateArtifact, isRegisteredArtifactType, listArtifactTypes,
  registerArtifactType, __resetArtifactTypes,
} from '../src/host/artifactTypes.js';

describe('host artifact-type registry', () => {
  beforeEach(() => { __resetArtifactTypes(); seedHostArtifactTypes(); });

  it('seeds host-native doc.* types', () => {
    expect(isRegisteredArtifactType('doc.sow')).toBe(true);
    expect(isRegisteredArtifactType('doc.markdown')).toBe(true);
    const ids = listArtifactTypes().map((t) => t.artifactTypeId);
    expect(ids).toEqual(expect.arrayContaining(['doc.sow', 'doc.prd', 'doc.rfp', 'doc.epic-brief', 'doc.board-agenda']));
    expect(listArtifactTypes().every((t) => t.registrationSource === 'host')).toBe(true);
  });

  it('validates a registered payload, flags an invalid one, and escape-hatches unregistered', () => {
    expect(validateArtifact('doc.sow', { content: '# SOW', title: 'Acme' })).toMatchObject({ registered: true, valid: true });
    const bad = validateArtifact('doc.sow', { title: 'no content' });
    expect(bad).toMatchObject({ registered: true, valid: false });
    expect((bad.errors ?? []).length).toBeGreaterThan(0);
    // Unregistered id stays valid (RFC 0071 escape hatch).
    expect(validateArtifact('doc.unknown', { anything: true })).toMatchObject({ registered: false, valid: true });
  });

  it('registers a pack-sourced type through the same seam', () => {
    registerArtifactType({ artifactTypeId: 'vendor.x', title: 'X', schema: { type: 'object', required: ['a'] }, export: [], registrationSource: 'pack' });
    expect(validateArtifact('vendor.x', { a: 1 })).toMatchObject({ registered: true, registrationSource: 'pack', valid: true });
    const bad = validateArtifact('vendor.x', {});
    expect(bad).toMatchObject({ registered: true, registrationSource: 'pack', valid: false });
    expect((bad.errors ?? []).length, 'the pack schema really validates').toBeGreaterThan(0);
  });

  it('validates a type registered again, and a second type, with a schema `$id` already compiled', () => {
    const schema = (field: string) => ({ $id: 'https://packs.example.test/x/1.0.0/y.schema.json', type: 'object', required: [field] });
    const register = (artifactTypeId: string, field: string): void =>
      registerArtifactType({ artifactTypeId, title: 'Y', schema: schema(field), export: [], registrationSource: 'pack' });
    register('vendor.y', 'a');
    expect(validateArtifact('vendor.y', { a: 1 }).valid).toBe(true);
    register('vendor.y', 'b');
    expect(validateArtifact('vendor.y', { a: 1 }).valid, 'the new schema decides').toBe(false);
    expect(validateArtifact('vendor.y', { b: 1 }).valid).toBe(true);
    register('vendor.z', 'c');
    expect(validateArtifact('vendor.z', { c: 1 }).valid).toBe(true);
  });
});
