/**
 * ADR 1176 — `host/` must not grow new imports from `features/`.
 *
 * The host is the platform; a feature is a package that registers into it
 * (ADR 0001). An import from `host/` into `features/` makes a core module depend
 * on one feature, so the feature can no longer be left out of a slim
 * distribution, and its data stops being visible to the seams (catalog, erasure,
 * export) that only see what is registered. MEASURED 2026-11-27: 86 host modules
 * do it. This pins that set: a NEW importer fails here; removing one passes and
 * should delete its line from the fixture.
 *
 * Red when: a host module that was not importing a feature starts to (1); a
 * module listed in the fixture no longer exists or no longer imports a feature
 * and the fixture was not trimmed (2).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', 'src');
const FIXTURE = join(import.meta.dirname, 'fixtures', 'host-feature-imports.json');
/** `from '…/features/…'`, `from "…/features/…"`, a bare `import '…/features/…'`,
 *  and a dynamic `import('…/features/…')` (review: quotes and side-effect imports). */
const IMPORTS_FEATURE = /(?:from|import)\s*\(?\s*['"](\.\.\/)+features\//;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith('.ts')) out.push(p);
  }
  return out;
}

const allowed = new Set((JSON.parse(readFileSync(FIXTURE, 'utf8')) as { files: string[] }).files);
const actual = walk(join(SRC, 'host'))
  .filter((f) => IMPORTS_FEATURE.test(readFileSync(f, 'utf8')))
  .map((f) => relative(SRC, f).split('\\').join('/'))
  .sort();

describe('ADR 1176 — host/ → features/ imports', () => {
  it('1. no host module imports a feature unless it already did', () => {
    const added = actual.filter((f) => !allowed.has(f));
    expect(added, 'register into a host seam instead of importing the feature').toEqual([]);
  });

  it('2. the fixture is trimmed when an import is removed (the count only goes down)', () => {
    const gone = [...allowed].filter((f) => !actual.includes(f));
    expect(gone, 'delete these lines from test/fixtures/host-feature-imports.json').toEqual([]);
    expect(actual.length).toBeLessThanOrEqual(86);
  });
});
