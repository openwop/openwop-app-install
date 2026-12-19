/**
 * ADR 1237 P5 (review of #6687) — `hostExtCollectionProbe(namespace)` hands out
 * a collection's own `put` for ANY registered namespace, with no tenant check. It
 * exists for the generated probes, which seed synthetic rows into a booted test
 * app. Anywhere else it would be a write path around every feature's service
 * layer and its tenant guards. So only `src/proofline/**` may use it, besides
 * the module that defines it.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', '..', 'src');
const DEFINER = 'host/hostExtPersistence.ts';
const USES = /\bhostExtCollectionProbe\b/;

/** The source files, outside src/proofline/ and the definer, that name the accessor. */
export function probeAccessorOutsiders(files: ReadonlyArray<{ path: string; text: string }>): string[] {
  return files
    .filter((f) => f.path !== DEFINER && !f.path.startsWith('proofline/') && USES.test(f.text))
    .map((f) => f.path)
    .sort();
}

function sources(dir: string, out: Array<{ path: string; text: string }> = []): Array<{ path: string; text: string }> {
  for (const e of readdirSync(dir)) {
    const f = join(dir, e);
    if (statSync(f).isDirectory()) sources(f, out);
    else if (e.endsWith('.ts')) out.push({ path: relative(SRC, f).split(sep).join('/'), text: readFileSync(f, 'utf8') });
  }
  return out;
}

describe('ADR 1237 P5 — hostExtCollectionProbe stays inside src/proofline', () => {
  const all = sources(SRC);

  it('no source file outside src/proofline/ uses it', () => {
    expect(probeAccessorOutsiders(all)).toEqual([]);
  });

  it('non-vacuous: the definer and the probes do use it', () => {
    const users = all.filter((f) => USES.test(f.text)).map((f) => f.path);
    expect(users).toContain(DEFINER);
    expect(users.some((p) => p.startsWith('proofline/'))).toBe(true);
  });

  it('witness: a feature that imports it is flagged', () => {
    const planted = [...all, { path: 'features/crm/sneaky.ts', text: "import { hostExtCollectionProbe } from '../../host/hostExtPersistence.js';" }];
    expect(probeAccessorOutsiders(planted)).toEqual(['features/crm/sneaky.ts']);
  });
});
