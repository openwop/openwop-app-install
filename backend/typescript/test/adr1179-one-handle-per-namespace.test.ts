/**
 * ADR 1179 — one DurableCollection handle per namespace (Data A+ plan MAN-6).
 *
 * The collection registry keeps ONE slot per namespace and a later handle
 * replaces it, so with two handles the slot that tenant teardown and indexed
 * purge use belongs to whichever module loaded last. When the handles also
 * disagree on tenant indexing, teardown semantics depend on import order.
 * MEASURED 2026-11-27 on a booted app: 58 namespaces have several handles and 5
 * disagree on indexing. Both sets are pinned here and may only shrink.
 *
 * Red when: a namespace gains a second handle (1); a namespace starts to
 * disagree on indexing (2); a pinned namespace was fixed and the fixture was not
 * trimmed (3).
 *
 * ADR 1241 S4 (2026-12-17): the example-data seeders moved into their features and
 * now load on first use, so a booted app no longer constructs their handles. Boot
 * alone read 30 namespaces as fixed while each seed still built its second handle.
 * The test therefore loads every lazily imported seed module after the boot.
 */
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { hostExtNamespacesWithSeveralHandles } from '../src/host/hostExtPersistence.js';
import { collectFeatureRatchetDeclarations, featurePackageSources } from './helpers/featureRatchetDeclarations.js';
import { buildsNamespace, mergeFeatureDeclarations, reasonlessDeclarations, staleDeclarations, unownedDeclarations } from './helpers/featureRatchetSeams.js';

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'hostext-several-handles.json'), 'utf8')) as { several: string[]; indexDisagree: string[] };
let actual: Array<{ namespace: string; handles: number; indexedAgree: boolean }> = [];
/** ADR 1031 P2 — namespaces a feature package declares several handles on, with why. */
let featureSeveral: Record<string, string> = {};

/** Every module a feature's `demoSeeders.ts` imports on first use. */
function lazySeedModules(): string[] {
  const root = join(import.meta.dirname, '..', 'src', 'features');
  return globSync('*/demoSeeders.ts', { cwd: root }).flatMap((rel) =>
    [...readFileSync(join(root, rel), 'utf8').matchAll(/import\('\.\/([^']+)\.js'\)/g)]
      .map((m) => join(root, rel, '..', `${m[1]}.ts`)));
}

describe('ADR 1179 — one handle per namespace', () => {
  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    const { createApp } = await import('../src/index.js');
    await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    const seedModules = lazySeedModules();
    // A floor, so a renamed `demoSeeders.ts` cannot make the scan find nothing.
    expect(seedModules.length).toBeGreaterThanOrEqual(19);
    for (const f of seedModules) await import(pathToFileURL(f).href);
    actual = hostExtNamespacesWithSeveralHandles();
    featureSeveral = mergeFeatureDeclarations(await collectFeatureRatchetDeclarations(), 'hostExtSeveralHandles');
  }, 300_000);

  it('1. no namespace gains a second handle', () => {
    const allowed = new Set([...FIXTURE.several, ...Object.keys(featureSeveral)]);
    expect(actual.map((a) => a.namespace).filter((n) => !allowed.has(n)), 'import the existing handle instead of constructing another').toEqual([]);
  });

  it('2. no namespace starts to disagree on tenant indexing', () => {
    const allowed = new Set(FIXTURE.indexDisagree);
    expect(actual.filter((a) => !a.indexedAgree).map((a) => a.namespace).filter((n) => !allowed.has(n))).toEqual([]);
  });

  it('3. the fixture is trimmed when a namespace is fixed (both sets only shrink)', () => {
    const several = new Set(actual.map((a) => a.namespace));
    const disagree = new Set(actual.filter((a) => !a.indexedAgree).map((a) => a.namespace));
    expect(FIXTURE.several.filter((n) => !several.has(n)), 'delete these from test/fixtures/hostext-several-handles.json "several"').toEqual([]);
    expect(FIXTURE.indexDisagree.filter((n) => !disagree.has(n)), 'delete these from "indexDisagree"').toEqual([]);
    expect(staleDeclarations(featureSeveral, (n) => several.has(n)), 'delete these from the feature\'s hostExtSeveralHandles').toEqual([]);
    expect(reasonlessDeclarations(featureSeveral)).toEqual([]);
  });

  it('4. a package declares only namespaces its own source builds a handle on (issue 6760)', async () => {
    expect(unownedDeclarations(await collectFeatureRatchetDeclarations(), 'hostExtSeveralHandles', (dir, ns) => buildsNamespace(featurePackageSources(dir), ns))).toEqual([]);
  });
});
