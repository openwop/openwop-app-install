#!/usr/bin/env node
/**
 * ADR 1235 B2 — scripts/lib/rls-live-trigger.mjs matches exactly the RLS surface.
 * Red when a surface path stops matching (the review lane would not ask for a
 * pg-live run on a diff that needs one) or an unrelated path starts matching.
 * Sabotage witness: dropping `rlsEnforce\.ts` from the pattern reds the first case.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RLS_LIVE_FILES, rlsSurfacePaths } from './lib/rls-live-trigger.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const B = 'backend/typescript/';

test('every RLS surface path matches', () => {
  const surface = ['src/storage/rlsEnforce.ts', 'src/storage/storageScopeMap.ts', 'src/storage/postgres/rlsShadowPolicies.ts', 'src/storage/postgres/rlsShapeMap.ts',
    'src/storage/postgres/index.ts', 'src/storage/tenantTxContext.ts', 'test/helpers/rlsReplayCoverage.ts', 'test/helpers/rlsRunLifecycleScenario.ts',
    'test/adr1185-iso10-cross-tenant-routes.test.ts', 'test/adr1185-enforce-postgres-live.test.ts', 'test/adr1185-enforce-replay-postgres-live.test.ts'].map((p) => B + p);
  assert.deepEqual(rlsSurfacePaths(surface), surface);
});

test('unrelated paths do not match', () => {
  const other = [`${B}src/storage/sqlite/index.ts`, `${B}src/storage/storage.ts`, 'frontend/react/src/App.tsx', 'scripts/ci.sh', 'docs/adr/1185-x.md', `${B}src/storage/postgres/index.ts.bak`, `${B}test/adr1185-rls-enforce.test.ts`];
  assert.deepEqual(rlsSurfacePaths(other), []);
});

test('the two live files exist', () => {
  assert.equal(RLS_LIVE_FILES.length, 2);
  for (const f of RLS_LIVE_FILES) assert.ok(existsSync(join(ROOT, B, f)), f);
});
