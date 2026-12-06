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
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { hostExtNamespacesWithSeveralHandles } from '../src/host/hostExtPersistence.js';

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'hostext-several-handles.json'), 'utf8')) as { several: string[]; indexDisagree: string[] };
let actual: Array<{ namespace: string; handles: number; indexedAgree: boolean }> = [];

describe('ADR 1179 — one handle per namespace', () => {
  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    const { createApp } = await import('../src/index.js');
    await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    actual = hostExtNamespacesWithSeveralHandles();
  }, 300_000);

  it('1. no namespace gains a second handle', () => {
    const allowed = new Set(FIXTURE.several);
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
  });
});
