/**
 * ADR 1200 § SEC-5 (P0): every `Storage` member is in exactly one storage port.
 *
 * `src/storage/ports.ts` already refuses to type-check when a `Storage` member
 * is unmapped. This test adds what the type system cannot say: no member is
 * mapped twice, and every mapped name is a real member (a stale name left
 * after a method is removed or renamed). The member list is read from the
 * `Storage` interface's own declaration, so it cannot drift from it.
 */
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { STORAGE_PORT_METHODS, STORAGE_PORTS_COMPLETE } from '../src/storage/ports.js';

function storageMembers(): string[] {
  const file = join(process.cwd(), 'src/storage/storage.ts');
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const members: string[] = [];
  sf.forEachChild((node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'Storage') {
      for (const m of node.members) {
        if (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) members.push(m.name.text);
      }
    }
  });
  return members;
}

describe('storage ports (ADR 1200 SEC-5 P0)', () => {
  const members = storageMembers();
  const owners = new Map<string, string[]>();
  for (const [port, methods] of Object.entries(STORAGE_PORT_METHODS)) {
    for (const m of methods) owners.set(m, [...(owners.get(m) ?? []), port]);
  }

  it('reads the Storage interface', () => {
    // A floor, so a parse that finds nothing cannot pass the checks below.
    expect(members.length).toBeGreaterThan(200);
    expect(STORAGE_PORTS_COMPLETE).toBe(true);
  });

  it('maps every Storage member to exactly one port', () => {
    const unmapped = members.filter((m) => !owners.has(m));
    const mappedTwice = [...owners].filter(([, ports]) => ports.length > 1)
      .map(([m, ports]) => `${m}: ${ports.join(', ')}`);
    expect(unmapped).toEqual([]);
    expect(mappedTwice).toEqual([]);
  });

  it('maps no name that is not a Storage member', () => {
    const known = new Set(members);
    expect([...owners.keys()].filter((m) => !known.has(m))).toEqual([]);
  });

  it('keeps the five ports ADR 1185 D7 names', () => {
    for (const p of ['runs', 'kv', 'secrets', 'messaging', 'meters']) {
      expect(Object.keys(STORAGE_PORT_METHODS)).toContain(p);
    }
  });
});
