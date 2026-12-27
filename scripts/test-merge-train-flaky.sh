#!/usr/bin/env bash
# ADR 1229 — behaviour test for merge-train.sh's flaky verdict (D1), adaptive
# batches, retry-before-bisect and one-sided bisection (D2), and the delta
# re-gate (D3), plus unit checks of scripts/lib/train-{flaky,window,delta}.mjs.
#
# Offline. A throwaway origin, a fake `gh` that merges for real into it, a fake
# `npm run ci` whose result is scripted per case and which writes a Tracegate-
# shaped red packet when it fails, and a fake release-bus.mjs that logs events.
# No real test suite, no real bus, no real ledger.
set -euo pipefail
unset OPENWOP_TRAIN_RETRY_RED TRACEGATE_TRAIN_ID TRACEGATE_TRAIN_PRS TRACEGATE_TRAIN OPENWOP_TRAIN_VERDICT_CMD \
  OPENWOP_TRAIN_ADR1229 OPENWOP_TRAIN_FLAKY OPENWOP_TRAIN_ADAPTIVE OPENWOP_TRAIN_RETRY_BEFORE_BISECT OPENWOP_TRAIN_ONE_SIDED \
  OPENWOP_TRAIN_DELTA_REGATE OPENWOP_TRAIN_WINDOW_START OPENWOP_TRAIN_WINDOW_MIN OPENWOP_TRAIN_WINDOW_MAX OPENWOP_TRAIN_WINDOW_FILE \
  OPENWOP_CI_EXTRA_SERIAL_LIST OPENWOP_TRACEGATE OPENWOP_TRACEGATE_BACKEND OPENWOP_TRACEGATE_FRONTEND OPENWOP_TRAIN_RED_FILES_CMD \
  OPENWOP_TRAIN_FLAKE_CHECK OPENWOP_REMOTE_GATE OPENWOP_TRAIN_PACKETS_FILE OPENWOP_TRAIN_FLAKY_LEDGER
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/mt-flaky.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
G() { git -c user.email=t@t -c user.name=t "$@"; }
LIB="$ROOT/scripts/lib"
# The full-run fixtures are THIS host's rows: a foreign row counts only on a tree in
# our history (lib/tracegate-full.mjs, ADR 0880 D8 note 2026-12-19).
TGHOST="$(node -e 'process.stdout.write((process.env.OPENWOP_TRACEGATE_HOST || require("os").hostname().split(".")[0] || "host").replace(/[^A-Za-z0-9_-]/g, "_"))')"
# Our own log counts as ours only while sealed by full-done (second review of #7091):
# a fixture standing in for full-done's output seals it too.
seal_own() { node --input-type=module -e 'const m = await import(process.argv[1]); m.sealOwn(process.argv[2], process.argv[3]);' "$LIB/tracegate-full.mjs" "$1" "$TGHOST"; }

# ── unit: train-flaky.mjs ────────────────────────────────────────────────────
echo "▶ train-flaky.mjs: failure kind, critical areas, the verdict"
# (From a file, not stdin: risk-rules.mjs's entry check cannot resolve argv[1] "-".)
cat > "$TMP/fp.mjs" <<'JS'
// fp.mjs <ledger> <test file> [module…]: a Tracegate footprint (fp/<lane>/<sha>/x.json.gz
// pointing at a blobs/<id>.json.gz list of loaded modules), the shape tracegate.mjs writes.
import { createHash } from 'node:crypto'; import { mkdirSync, writeFileSync } from 'node:fs'; import { join } from 'node:path'; import { gzipSync } from 'node:zlib';
const [ledger, file, ...mods] = process.argv.slice(2);
const lane = file.startsWith('frontend/') ? 'frontend' : 'backend';
const d = join(ledger, 'fp', lane, createHash('sha256').update(file).digest('hex').slice(0, 32)); mkdirSync(d, { recursive: true }); mkdirSync(join(ledger, 'blobs'), { recursive: true });
const id = createHash('sha256').update(mods.join('\n')).digest('hex').slice(0, 40);
writeFileSync(join(ledger, 'blobs', `${id}.json.gz`), gzipSync(JSON.stringify(mods)));
// FP_COMMIT: the commit it was recorded at; FP_AT: when (default now).
// FP_READS: comma-separated repo files it READ (a second blob, as tracegate.mjs writes).
const reads = (process.env.FP_READS || '').split(',').filter(Boolean); let rid;
if (reads.length) { rid = createHash('sha256').update('r\n' + reads.join('\n')).digest('hex').slice(0, 40); writeFileSync(join(ledger, 'blobs', `${rid}.json.gz`), gzipSync(JSON.stringify(reads))); }
writeFileSync(join(d, 'h.json.gz'), gzipSync(JSON.stringify({ recordedAt: process.env.FP_AT || new Date().toISOString(), loaded: id, ...(rid ? { reads: rid } : {}), commit: process.env.FP_COMMIT || null, testFile: file })));
JS
fp() { node "$TMP/fp.mjs" "$@"; }
NEUTRAL=backend/typescript/src/host/analytics/analyticsQuery.ts
UL="$TMP/unit-ledger"; mkdir -p "$UL"
# A repo the unit footprints were recorded in: base commit U0, then an unrelated
# commit, so HEAD descends from U0 and the diff U0..HEAD touches nothing loaded.
UREPO="$TMP/urepo"; mkdir -p "$UREPO"; git -C "$UREPO" init -q -b main
( cd "$UREPO" && echo 0 > base.txt && git add -A && git -c user.email=t@t -c user.name=t commit -qm u0 && echo 1 > other.txt && git add -A && git -c user.email=t@t -c user.name=t commit -qm u1 )
export FP_COMMIT="$(git -C "$UREPO" rev-parse HEAD~1)"
for t in workflow-author-draft adr1192-analytics-parquet plain b; do fp "$UL" "backend/typescript/test/$t.test.ts" "$NEUTRAL"; done
FP_READS=docs/qualification/ledger.json fp "$UL" backend/typescript/test/a.test.ts "$NEUTRAL"
fp "$UL" backend/typescript/test/kb-cross-org-isolation.test.ts "$NEUTRAL" backend/typescript/src/storage/postgresKb.ts
fp "$UL" backend/typescript/test/kb-cross-org.test.ts "$NEUTRAL" backend/typescript/src/storage/postgresKb.ts
fp "$UL" backend/typescript/test/jwt-thing.test.ts "$NEUTRAL" backend/typescript/src/byok/textRedaction.ts
# ADR 1229 correction (2026-12-11): loading a translation catalog or a types-only
# module is not loading auth. The first three are the files batch/core-shrink-w0
# was stopped on; their module lists carry the auth/byok catalogs exactly as the
# real kept footprints did (contextPickerReads: auth/i18n/en.ts + byok/i18n/en.ts).
FEN=frontend/react/src/features/advisory-board/AdvisoryBoardPage.tsx
fp "$UL" frontend/react/src/features/advisory-board/__tests__/contextPickerReads.test.tsx "$FEN" frontend/react/src/auth/i18n/en.ts frontend/react/src/byok/i18n/en.ts frontend/react/src/auth/i18n/pt-BR.ts
fp "$UL" frontend/react/src/canvas/__tests__/collabTypes.test.ts "$FEN" frontend/react/src/auth/i18n/en.ts frontend/react/src/byok/i18n/en.ts frontend/react/src/auth/authTypes.ts frontend/react/src/auth/authConstants.ts
fp "$UL" frontend/react/scripts/__tests__/bundleBudgetHashNoise.test.ts frontend/react/scripts/check-bundle-budget.mjs
fp "$UL" backend/typescript/test/whd18-certification-bundle-routes.test.ts "$NEUTRAL"
fp "$UL" frontend/react/src/features/marketplace/__tests__/bundledPackHonesty.test.tsx "$FEN"
# Real auth / payments code still makes a neutral test critical, catalog or not.
fp "$UL" frontend/react/src/features/cms/__tests__/heroArt.test.tsx "$FEN" frontend/react/src/auth/i18n/en.ts frontend/react/src/auth/backendSession.ts
fp "$UL" frontend/react/src/canvas/__tests__/collabReal.test.ts "$FEN" frontend/react/src/auth/i18n/en.ts frontend/react/src/auth/finalizeSession.ts
fp "$UL" frontend/react/src/features/x/__tests__/profileLoad.test.tsx "$FEN" frontend/react/src/auth/session.ts
fp "$UL" backend/typescript/test/report-totals.test.ts "$NEUTRAL" backend/typescript/src/features/billing/stripeApi.ts
fp "$UL" frontend/react/src/features/x/__tests__/sneaky.test.tsx "$FEN" frontend/react/src/auth/authHelpers.ts
fp "$UL" frontend/react/src/features/x/__tests__/unreadable.test.tsx "$FEN" frontend/react/src/auth/goneTypes.ts
fp "$UL" frontend/react/src/features/x/__tests__/catalogIndex.test.tsx "$FEN" frontend/react/src/auth/i18n/index.ts
fp "$UL" frontend/react/src/features/x/__tests__/catalogAndClient.test.tsx "$FEN" frontend/react/src/byok/i18n/en.ts frontend/react/src/byok/lib/byokClient.ts
# A checkout holding the types-only / constants-only modules (read as TEXT), and
# one named like them that holds code.
UROOT="$TMP/uroot"; mkdir -p "$UROOT/frontend/react/src/auth"
cat > "$UROOT/frontend/react/src/auth/authTypes.ts" <<'TS'
/** Types only. */
import type { User } from '../features/users/usersClient.js';
export type Session = {
  readonly user: User | null;
  readonly resolved: boolean;
};
export interface Grant { id: string }
export type Kind =
  | 'a'
  | 'b';
export type { User };
TS
cat > "$UROOT/frontend/react/src/auth/authConstants.ts" <<'TS'
// Literal constants only.
export const SESSION_COOKIE = 'owp_session';
export const MAX_AGE_S = 3600;
export const STRICT: boolean = true;
TS
cat > "$UROOT/frontend/react/src/auth/authHelpers.ts" <<'TS'
export type Session = { user: string | null };
export const SESSION_COOKIE = 'owp_session';
export function readSession(): Session { return { user: document.cookie }; }
TS
# Kept records, made by the REAL tracegate.mjs report dropping a failed file.
realdrop() { # realdrop <ledger> <file> <module…>
  local led="$1" file="$2"; shift 2; fp "$led" "$file" "$@"
  local r; r="$(mktemp -d "$TMP/rd.XXXXXX")"; mkdir -p "$TMP/rdroot"; git -C "$TMP/rdroot" init -q 2>/dev/null
  printf '{"mode":"shadow","head":"0000000000000000000000000000000000000000","decisions":{"%s":{"run":true}}}' "$file" > "$r/predict.json"
  printf '{"testResults":[{"name":"%s/%s","status":"failed"}]}' "$TMP/rdroot" "$file" > "$r/results.json"
  ( cd "$TMP/rdroot" && OPENWOP_TRACEGATE_ROOT="$TMP/rdroot" OPENWOP_TRACEGATE_LEDGER="$led" node "$LIB/../tracegate.mjs" report --lane backend --run "$r" ) >/dev/null 2>&1
}
realdrop "$UL" backend/typescript/test/dropped-neutral.test.ts "$NEUTRAL"
realdrop "$UL" backend/typescript/test/dropped-storage.test.ts "$NEUTRAL" backend/typescript/src/storage/postgresKb.ts
realdrop "$UL" backend/typescript/test/dropped-old.test.ts "$NEUTRAL"
FP_READS=docs/qualification/kept.json realdrop "$UL" backend/typescript/test/dropped-reads.test.ts "$NEUTRAL"
node -e '
  const z=require("zlib"),fs=require("fs"),c=require("crypto"),p=require("path");
  const f=p.join(process.argv[1],"dropped-loaded","backend",c.createHash("sha256").update("backend/typescript/test/dropped-old.test.ts").digest("hex").slice(0,32)+".json.gz");
  const r=JSON.parse(z.gunzipSync(fs.readFileSync(f)));r.droppedAt=new Date(Date.now()-15*864e5).toISOString();fs.writeFileSync(f,z.gzipSync(JSON.stringify(r)));' "$UL" || bad "could not age the kept record (the real drop did not write one)"
for t in dropped-neutral dropped-storage; do
  [ -e "$UL/fp/backend/$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex").slice(0,32))' "backend/typescript/test/$t.test.ts")" ] && bad "the real report did not drop $t's footprint" || ok "the real tracegate.mjs report dropped $t's footprint (as after a real red)"
done
cat > "$TMP/unit-flaky.mjs" <<'JS'
const m = await import(process.argv[2]);
const out = [];
const eq = (name, got, want) => out.push(`${JSON.stringify(got) === JSON.stringify(want) ? 'OK' : 'BAD'} ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
eq('vitest timeout placeholder', m.failureKind('✗ census\nError: STACK_TRACE_ERROR\n    at task (file:///x/chunk-artifact.js:1784:27)'), 'timeout');
eq('test timed out', m.failureKind('Error: Test timed out in 5000ms.\nIf this is a long-running test, pass a timeout value'), 'timeout');
eq('spawnSync ETIMEDOUT', m.failureKind('Error: spawnSync bash ETIMEDOUT'), 'timeout');
eq('busy error is load', m.failureKind('AnalyticsBusyError: analytics: the server is running its maximum number of analytics queries'), 'load');
eq('EADDRINUSE is load', m.failureKind('Error: listen EADDRINUSE: address already in use :::4000'), 'load');
eq('AssertionError', m.failureKind('AssertionError: expected 3 to be 4 // Object.is equality'), 'assertion');
eq('expected/received diff', m.failureKind('Error: x\n- Expected\n+ Received\n- 1\n+ 2'), 'assertion');
eq('a wrong value that also timed out is an assertion', m.failureKind('AssertionError: expected false to be true\nError: Test timed out in 5000ms.'), 'assertion');
eq('TypeError is unknown', m.failureKind("TypeError: Cannot read properties of undefined (reading 'x')"), 'unknown');
eq('no text is unknown', m.failureKind(''), 'unknown');
const UL = process.argv[3];
const crit = async (f, t = '', ledger = UL) => (await m.criticalArea(f, t, { ledger }))?.area ?? null;
eq('tenant path', await crit('backend/typescript/test/adr1189-tenant-tx-context.test.ts'), 'erasure-tenant');
eq('stripe path', await crit('backend/typescript/test/stripe-webhook-routing.test.ts'), 'payments');
eq('byok path', await crit('frontend/react/src/byok/__tests__/vault.test.tsx'), 'secrets');
eq('migration path', await crit('backend/typescript/test/app-migration-idempotence.test.ts'), 'migration');
eq('auth path', await crit('backend/typescript/test/oidc-verifier.test.ts'), 'auth');
eq('workflow-author matches the name list (a safe false positive, kept identical to #6610)', await crit('backend/typescript/test/workflow-author-draft.test.ts'), 'named');
eq('explicit list (census)', await crit('backend/typescript/test/destructive-lane-census.test.ts'), 'erasure-tenant');
eq('neutral path, neutral footprint', await crit('backend/typescript/test/b.test.ts'), null);
eq('a real test that imports storage/ is critical by its imports', await crit('backend/typescript/test/adr1192-analytics-parquet.test.ts'), 'erasure-tenant');
eq('stack through billing source', await crit('backend/typescript/test/plain.test.ts', 'Error: Test timed out\n    at f (/Users/x/openwop-app-train/backend/typescript/src/features/billing/stripeApi.ts:12:3)'), 'payments');
eq('stack through neutral source', await crit('backend/typescript/test/plain.test.ts', 'Error: Test timed out\n    at f (/Users/x/openwop-app-train/backend/typescript/src/host/analytics/analyticsQuery.ts:199:31)'), null);
eq('kb-cross-org-isolation (timeout) is critical', await crit('backend/typescript/test/kb-cross-org-isolation.test.ts', 'Error: Test timed out in 5000ms.'), 'named');
eq('critical by what it LOADS, not its name (storage/)', await crit('backend/typescript/test/kb-cross-org.test.ts', 'Error: Test timed out in 5000ms.'), 'erasure-tenant');
eq('critical by what it LOADS (byok/)', await crit('backend/typescript/test/jwt-thing.test.ts'), 'secrets');
eq('no footprint is critical', await crit('backend/typescript/test/never-recorded.test.ts'), 'no-footprint');
eq('no ledger at all is critical', await crit('backend/typescript/test/plain.test.ts', '', null), 'no-footprint');
eq('no footprint: the verdict is unknown (pre-1229 path), not critical', (await m.classifyPackets([{ id: 'p3', lane: 'backend', head: 'abc', failed: [{ file: 'backend/typescript/test/never-recorded.test.ts', text: 'Error: Test timed out in 5000ms.', recheckAlone: 'passed' }] }], { ledger: UL })).class, 'unknown');
eq('a footprint kept before the drop is read (neutral)', await crit('backend/typescript/test/dropped-neutral.test.ts'), null);
eq('a footprint kept before the drop is read (storage/)', await crit('backend/typescript/test/dropped-storage.test.ts'), 'erasure-tenant');
eq('a kept record older than 14 days is not used', await crit('backend/typescript/test/dropped-old.test.ts'), 'no-footprint');
eq('a record kept by the real tracegate.mjs report keeps what the test READ', m.footprintOf('backend/typescript/test/dropped-reads.test.ts', UL)?.reads, ['docs/qualification/kept.json']);
// ADR 1229 correction (2026-12-11): narrowed, not weakened.
const UROOT = process.argv[6];
const critR = async (f, t = '') => (await m.criticalArea(f, t, { ledger: UL, root: UROOT }))?.area ?? null;
eq('contextPickerReads (loads the auth + byok i18n catalogs only) is NOT critical', await critR('frontend/react/src/features/advisory-board/__tests__/contextPickerReads.test.tsx'), null);
eq('collabTypes loading catalogs + a types-only + a literal-constants auth module is NOT critical', await critR('frontend/react/src/canvas/__tests__/collabTypes.test.ts'), null);
eq('bundleBudgetHashNoise (a JS build bundle, not a paid bundle) is NOT critical', await critR('frontend/react/scripts/__tests__/bundleBudgetHashNoise.test.ts'), null);
eq('a certification bundle is not a paid bundle', await critR('backend/typescript/test/whd18-certification-bundle-routes.test.ts'), null);
eq('a bundled pack is not a paid bundle', await critR('frontend/react/src/features/marketplace/__tests__/bundledPackHonesty.test.tsx'), null);
eq('a paid-bundle test path is still payments', await critR('backend/typescript/test/bundle-gating-invariant.test.ts'), 'payments');
eq('the bundle shop test path is still payments', await critR('frontend/react/src/features/marketplace/__tests__/BundleShopPage.test.tsx'), 'payments');
eq('bundle purchase path is still payments', await critR('backend/typescript/test/adr0892-bundle-purchase-auto-enable.test.ts'), 'payments');
eq('a test that loads auth/backendSession.ts (beside the catalog) is still critical', await critR('frontend/react/src/features/cms/__tests__/heroArt.test.tsx'), 'auth');
eq('a test that loads auth/finalizeSession.ts is still critical', await critR('frontend/react/src/canvas/__tests__/collabReal.test.ts'), 'auth');
eq('a test that loads auth/session.ts is still critical', await critR('frontend/react/src/features/x/__tests__/profileLoad.test.tsx'), 'auth');
eq('a test that loads billing/stripeApi.ts is still critical', await critR('backend/typescript/test/report-totals.test.ts'), 'payments');
eq('a types-and-constants module that also holds a function is still critical', await critR('frontend/react/src/features/x/__tests__/sneaky.test.tsx'), 'auth');
eq('a module the checkout cannot read is still critical (not proven inert)', await critR('frontend/react/src/features/x/__tests__/unreadable.test.tsx'), 'auth');
eq('i18n/index.ts is code, not a catalog: still critical', await critR('frontend/react/src/features/x/__tests__/catalogIndex.test.tsx'), 'auth');
eq('a byok catalog beside byokClient.ts is still critical', await critR('frontend/react/src/features/x/__tests__/catalogAndClient.test.tsx'), 'secrets');
eq('the auth and payments path words still fire', [await critR('frontend/react/src/auth/__tests__/x.test.ts'), await critR('backend/typescript/test/stripe-webhook-routing.test.ts')], ['auth', 'payments']);
eq('catalog paths', ['frontend/react/src/auth/i18n/en.ts', 'frontend/react/src/auth/i18n/pt-BR.ts', 'frontend/react/src/i18n/locales/fr/ui.ts', 'x/locales/es.json', 'frontend/react/src/auth/i18n/index.ts', 'frontend/react/src/i18n/resources.ts', 'frontend/react/src/auth/en.ts'].map((p) => m.CATALOG_MODULE.test(p)), [true, true, true, true, false, false, false]);
eq('types/constants text', [
  m.isTypesOrConstantsOnly("export type A = { b: string };\nexport interface C {\n  d: number;\n}\n"),
  m.isTypesOrConstantsOnly("export const K = 'v';\nexport const N = 3;\n"),
  m.isTypesOrConstantsOnly("export const K = 'v';\nexport function f() { return 1; }\n"),
  m.isTypesOrConstantsOnly("export const L = ['a', 'b'];\n"),
  m.isTypesOrConstantsOnly("export const K = compute();\n"),
  m.isTypesOrConstantsOnly("import { x } from './y.js';\nexport type A = typeof x;\n"),
  m.isTypesOrConstantsOnly("export class S {}\n"),
  m.isTypesOrConstantsOnly(''),
], [true, true, false, false, false, false, false, false]);
const r5 = await m.classifyPackets([{ id: 'p5', lane: 'frontend', head: 'abc', failed: ['frontend/react/src/features/advisory-board/__tests__/contextPickerReads.test.tsx', 'frontend/react/src/canvas/__tests__/collabTypes.test.ts', 'frontend/react/scripts/__tests__/bundleBudgetHashNoise.test.ts'].map((file) => ({ file, text: 'Error: Test timed out in 5000ms.', recheckAlone: 'passed' })) }], { ledger: UL, root: UROOT });
eq('the batch/core-shrink-w0 frontend red is no longer a critical stop (frontend ⇒ unknown: one identical re-gate)', r5.class, 'unknown');
const r6 = await m.classifyPackets([{ id: 'p6', lane: 'frontend', head: 'abc', failed: [{ file: 'frontend/react/src/features/cms/__tests__/heroArt.test.tsx', text: 'Error: Test timed out in 5000ms.', recheckAlone: 'passed' }] }], { ledger: UL, root: UROOT });
eq('a red that loads auth/backendSession.ts is still a critical stop', r6.class, 'critical');
const UR = process.argv[4];
const pk = [{ id: 'p4', lane: 'backend', head: 'abc', failed: [{ file: 'backend/typescript/test/a.test.ts', text: 'Error: Test timed out in 5000ms.', recheckAlone: 'passed' }] }];
const ck = (o) => m.classifyPackets(pk, { ledger: UL, root: UR, baseRef: 'HEAD', ...o });
eq('diff of non-source files: still flaky', (await ck({ changed: ['f1.txt'] })).class, 'flaky');
eq('diff touches critical source: unknown', (await ck({ changed: ['backend/typescript/src/storage/y.ts'] })).class, 'unknown');
eq('diff changes a module the test loaded: unknown', (await ck({ changed: ['backend/typescript/src/host/analytics/analyticsQuery.ts'] })).class, 'unknown');
eq('diff changes a file the test READ (not loaded): unknown', (await ck({ changed: ['docs/qualification/ledger.json'] })).class, 'unknown');
eq('diff unreadable: unknown', (await ck({ changed: null })).class, 'unknown');
eq('a diff check with no base ref: unknown', (await ck({ changed: ['f1.txt'], baseRef: undefined })).class, 'unknown');
const fresh = (fp) => m.footprintStale('backend/typescript/test/a.test.ts', fp, { root: UR, baseRef: 'HEAD' });
const C0 = process.argv[5]; const NOW = new Date().toISOString(); const N = 'backend/typescript/src/host/analytics/analyticsQuery.ts';
eq('fresh footprint at an ancestor, nothing loaded changed', fresh({ modules: [N], commit: C0, recordedAt: NOW }), null);
eq('footprint with no commit', !!fresh({ modules: [N], commit: null, recordedAt: NOW }), true);
eq('footprint at a commit the checkout lacks (stale, reviewer demo)', /not in the train checkout/.test(fresh({ modules: [N], commit: 'deadbeef0000', recordedAt: NOW })), true);
eq('footprint recorded over 72 h ago', /over 72 h ago/.test(fresh({ modules: [N], commit: C0, recordedAt: '2026-10-15T00:00:00Z' })), true);
eq('a loaded module changed since the footprint commit', /other\.txt changed since its footprint/.test(fresh({ modules: ['other.txt'], commit: C0, recordedAt: NOW })), true);
eq('a file it READ changed since the footprint commit', /other\.txt changed since its footprint/.test(fresh({ modules: [N], reads: ['other.txt'], commit: C0, recordedAt: NOW })), true);
eq('a file under a directory it READ is covered; a sibling name is not', m.footprintHits({ modules: [], reads: ['docs/q'] }, ['docs/q/new.json', 'docs/qx.json', 'docs/q']), ['docs/q/new.json', 'docs/q']);
eq('kb-cross-org-isolation timeout packet is NOT flaky', (await m.classifyPackets([{ id: 'p2', lane: 'backend', head: 'abc', failed: [{ file: 'backend/typescript/test/kb-cross-org-isolation.test.ts', text: 'Error: Test timed out in 5000ms.', recheckAlone: 'passed' }] }], { ledger: UL })).class, 'critical');
const f = (file, kind, o = {}) => ({ file, lane: file.startsWith('frontend/') ? 'frontend' : 'backend', kind, critical: null, recheckAlone: 'passed', ...o });
eq('verdict flaky', m.verdict([f('backend/typescript/test/a.test.ts', 'timeout'), f('backend/typescript/test/b.test.ts', 'load')]).class, 'flaky');
eq('verdict critical', m.verdict([f('backend/typescript/test/a.test.ts', 'timeout', { critical: 'auth', criticalWhy: 'x' })]).class, 'critical');
eq('verdict assertion', m.verdict([f('backend/typescript/test/a.test.ts', 'timeout'), f('backend/typescript/test/b.test.ts', 'assertion')]).class, 'assertion');
eq('verdict unknown kind', m.verdict([f('backend/typescript/test/a.test.ts', 'unknown')]).class, 'unknown');
eq('verdict failed its solo re-run', m.verdict([f('backend/typescript/test/a.test.ts', 'timeout', { recheckAlone: 'failed' })]).class, 'unknown');
eq('verdict frontend file', m.verdict([f('frontend/react/src/x.test.tsx', 'timeout')]).class, 'unknown');
eq('verdict nothing', m.verdict([]).class, 'none');
const c = await m.classifyPackets([{ id: 'p1', lane: 'backend', head: 'abc', failed: [{ file: 'backend/typescript/test/a.test.ts', text: 'Error: Test timed out in 5000ms.', recheckAlone: 'passed', miss: true }] }], { ledger: UL });
eq('classifyPackets', [c.class, c.files[0].kind, c.files[0].miss, c.files[0].packets], ['flaky', 'timeout', true, ['p1']]);
console.log(out.join('\n'));
JS
node "$TMP/unit-flaky.mjs" "$LIB/train-flaky.mjs" "$UL" "$UREPO" "$FP_COMMIT" "$UROOT" > "$TMP/unit-flaky" 2>&1 || true
while IFS= read -r l; do case "$l" in OK*) ok "${l#OK }" ;; BAD*) bad "${l#BAD }" ;; *) bad "unit output: $l" ;; esac; done < "$TMP/unit-flaky"

# ── unit: train-window.mjs ───────────────────────────────────────────────────
echo "▶ train-window.mjs: grow on green, halve on red, bounds, batches"
cat > "$TMP/unit-window.mjs" <<'JS'
const m = await import(process.argv[2]);
const out = [];
const eq = (name, got, want) => out.push(`${JSON.stringify(got) === JSON.stringify(want) ? 'OK' : 'BAD'} ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
const b = { min: 2, max: 8, start: 5 };
eq('defaults', m.bounds({}), b);
eq('green +1', m.next(5, 'green', b), 6);
eq('cap 8', m.next(8, 'green', b), 8);
eq('red halves', m.next(7, 'red', b), 3);
eq('floor 2', m.next(3, 'red', b), 2);
eq('neutral keeps', m.next(4, 'neutral', b), 4);
eq('chunks', m.chunks(['1', '2', '3', '4', '5', '6', '7', '8', '9'], 4, b), [['1', '2', '3', '4'], ['5', '6', '7', '8', '9']]);
eq('a lone remainder joins the batch before it', m.chunks(['1', '2', '3', '4', '5', '6'], 5, b), [['1', '2', '3', '4', '5', '6']]);
eq('but never past the cap', m.chunks(['1', '2', '3', '4', '5', '6', '7', '8', '9'], 8, b), [['1', '2', '3', '4', '5', '6', '7', '8'], ['9']]);
process.env.OPENWOP_TRAIN_WINDOW_FILE = process.argv[3];
eq('fresh state reads start', m.read('.', b).size, 5);
m.record('.', 'green', '1,2', b); m.record('.', 'green', '3', b);
eq('persisted +2', m.read('.', b).size, 7);
m.record('.', 'red', '4', b);
eq('persisted halve', m.read('.', b).size, 3);
let threw = false; try { m.record('.', 'maybe', '', b); } catch { threw = true; }
eq('an unknown outcome is refused', threw, true);
console.log(out.join('\n'));
JS
node "$TMP/unit-window.mjs" "$LIB/train-window.mjs" "$TMP/window.json" > "$TMP/unit-window" 2>&1 || true
while IFS= read -r l; do case "$l" in OK*) ok "${l#OK }" ;; BAD*) bad "${l#BAD }" ;; *) bad "unit output: $l" ;; esac; done < "$TMP/unit-window"

# ── unit: train-delta.mjs ────────────────────────────────────────────────────
echo "▶ train-delta.mjs: when a moved main may re-gate as a delta"
D="$TMP/delta"; mkdir -p "$D/repo" "$D/ledger"
( cd "$D/repo" && G init -q -b main && mkdir -p backend/typescript/src && echo a > backend/typescript/src/a.ts && echo '{}' > backend/typescript/package.json \
  && G add -A && G commit -qm base && echo b > backend/typescript/src/a.ts && G commit -qam src && echo '{"x":1}' > backend/typescript/package.json && G commit -qam pkg )
now="$(node -e 'console.log(new Date().toISOString())')"
old="$(node -e 'console.log(new Date(Date.now() - 30 * 3600e3).toISOString())')"
printf 'at\tlane\thead\n%s\tbackend\tx\n%s\tfrontend\tx\n' "$now" "$now" > "$D/ledger/full-$TGHOST.tsv"
seal_own "$D/ledger"
decide() { ( cd "$D/repo" && OPENWOP_TRACEGATE_LEDGER="$D/ledger" node "$LIB/train-delta.mjs" decide --old "$1" --new "$2" ); }
lanes() { node -e 'const j = JSON.parse(process.argv[1]); process.stdout.write(`${j.lanes.backend}/${j.lanes.frontend}`)' "$1"; }
r="$(decide HEAD~2 HEAD~1)"; [ "$(lanes "$r")" = enforce/enforce ] && ok "a source-only move with fresh full runs: both lanes enforce" || bad "src-only: $r"
r="$(decide HEAD~1 HEAD)"; [ "$(lanes "$r")" = null/null ] && grep -q 'package.json' <<<"$r" && ok "a package.json move: a full re-gate, and it says why" || bad "pkg move: $r"
r="$(OPENWOP_TRAIN_DELTA_REGATE=off decide HEAD~2 HEAD~1)"; [ "$(lanes "$r")" = null/null ] && ok "OPENWOP_TRAIN_DELTA_REGATE=off: no delta" || bad "off: $r"
for tv in OPENWOP_TRACEGATE=off OPENWOP_TRACEGATE_BACKEND=shadow OPENWOP_TRACEGATE_FRONTEND=off; do
  r="$(env "$tv" bash -c "$(declare -f decide); D='$D'; LIB='$LIB'; decide HEAD~2 HEAD~1")"
  [ "$(lanes "$r")" = null/null ] && grep -q 'the caller set' <<<"$r" && ok "caller set $tv: no delta, never overridden" || bad "caller $tv: $r"
done
printf 'at\tlane\thead\n%s\tbackend\tx\n%s\tfrontend\tx\n' "$now" "$old" > "$D/ledger/full-$TGHOST.tsv"
seal_own "$D/ledger"
r="$(decide HEAD~2 HEAD~1)"; [ "$(lanes "$r")" = enforce/null ] && ok "a lane with no full run in 24 h keeps its own mode (the daily full run)" || bad "stale full: $r"
# Another host's fresh frontend full run (synced in): it counts only on a tree in the train's history.
anc="$(cd "$D/repo" && G rev-parse --short=12 HEAD~2)"
( cd "$D/repo" && G checkout -q -b side HEAD~2 && echo s > side.txt && G add side.txt && G commit -qm side && G checkout -q main )
off="$(cd "$D/repo" && G rev-parse --short=12 side)"; offtree="$(cd "$D/repo" && G rev-parse side^{tree})"
printf 'at\tlane\thead\ttree\n%s\tfrontend\t%s\t%s\n' "$now" "$off" "$offtree" > "$D/ledger/full-otherhost.tsv"
r="$(decide HEAD~2 HEAD~1)"; [ "$(lanes "$r")" = enforce/null ] && ok "a foreign full run on a commit NOT in the train's history does not reset the clock" || bad "foreign off-history: $r"
printf 'at\tlane\thead\n%s\tfrontend\t%s\n' "$now" "$anc" > "$D/ledger/full-otherhost.tsv"
r="$(decide HEAD~2 HEAD~1)"; [ "$(lanes "$r")" = enforce/enforce ] && ok "...one on an ancestor of the rebuilt train does" || bad "foreign ancestor: $r"
rm -f "$D/ledger/full-otherhost.tsv"
printf 'at\tlane\thead\n%s\tbackend\tx\n%s\tfrontend\tx\n' "$now" "$now" > "$D/ledger/full-$TGHOST.tsv"
seal_own "$D/ledger"
printf 'at\tlane\thead\tfile\treason\n%s\tbackend\th1\tbackend/typescript/test/x.test.ts\tgreen\n' "$now" > "$D/ledger/misses-h.tsv"
r="$(decide HEAD~2 HEAD~1)"; [ "$(lanes "$r")" = null/enforce ] && grep -q 'untriaged miss' <<<"$r" && ok "an untriaged miss keeps that lane's selection suspended" || bad "untriaged miss: $r"
printf 'at\tlane\tfile\thead\tverdict\n%s\tbackend\tbackend/typescript/test/x.test.ts\th1\tflake\n' "$now" > "$D/ledger/triage-h.tsv"
r="$(decide HEAD~2 HEAD~1)"; [ "$(lanes "$r")" = enforce/enforce ] && ok "...a miss triaged flake does not" || bad "flake-triaged: $r"
later="$(node -e 'console.log(new Date(Date.now() + 1000).toISOString())')"
printf 'at\tlane\tfile\thead\tverdict\n%s\tbackend\tbackend/typescript/test/x.test.ts\th1\thole\n' "$later" > "$D/ledger/escalations-h.tsv"
r="$(decide HEAD~2 HEAD~1)"; [ "$(lanes "$r")" = null/enforce ] && grep -q 'hole' <<<"$r" && ok "...a later hole escalation suspends it again" || bad "hole: $r"

echo "▶ D1 CLI: an empty or bare --diff-base is unreadable, so FLAKY is refused"
printf '[{"id":"p9","at":"2000-01-01T00:00:00Z","head":"abc","lane":"backend","failed":[{"file":"backend/typescript/test/a.test.ts","text":"Error: Test timed out in 5000ms.","recheckAlone":"passed"}]}]' > "$TMP/cli-packets.json"
cls() { OPENWOP_TRAIN_PACKETS_FILE="$TMP/cli-packets.json" node "$LIB/train-flaky.mjs" classify --root "$UREPO" --src "$UREPO" --ledger "$UL" "$@" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).class)'; }
[ "$(cls --diff-base HEAD)" = flaky ] && ok "a readable, empty diff: flaky" || bad "--diff-base HEAD: $(cls --diff-base HEAD)"
[ "$(cls --diff-base '')" = unknown ] && ok "--diff-base '': unknown (refused)" || bad "--diff-base '': $(cls --diff-base '')"
[ "$(cls --diff-base)" = unknown ] && ok "a bare --diff-base: unknown (refused)" || bad "bare --diff-base: $(cls --diff-base)"
[ "$(cls --diff-base no-such-ref)" = unknown ] && ok "an unknown ref: unknown (refused)" || bad "--diff-base no-such-ref: $(cls --diff-base no-such-ref)"

# ── the fixture ──────────────────────────────────────────────────────────────
setup() {
  rm -rf "$TMP/origin.git" "$TMP/repo" "$TMP/repo-train" "$TMP/repo-train.lock" "$TMP/bin" "$TMP/fake" "$TMP/ledger"
  G init -q --bare -b main "$TMP/origin.git"
  G clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null
  cd "$TMP/repo"
  mkdir -p scripts/lib backend/typescript/test frontend/react
  cp "$ROOT/scripts/merge-train.sh" scripts/
  cp "$LIB/train-lock.sh" "$LIB/remote-gate-train.sh" "$LIB/release-bus.sh" "$LIB/risk-rules.mjs" scripts/lib/
  for t in train-flaky train-window train-delta tracegate-full; do cp "$LIB/$t.mjs" scripts/lib/; done
  printf '#!/usr/bin/env bash\nexit 0\n' > scripts/release-freeze.sh
  # The bus: a stand-in for release-bus.mjs that logs what it was asked.
  printf '%s\n' "import { appendFileSync } from 'node:fs';" "appendFileSync(process.env.FAKE_DIR + '/bus', process.argv.slice(2).join(' ') + '\n');" > scripts/lib/release-bus.mjs
  echo '{}' > backend/typescript/package-lock.json
  echo '{}' > frontend/react/package-lock.json
  printf 'node_modules/\n' > .gitignore
  echo base > base.txt
  G add -A && G commit -qm base && G push -q origin main
  for n in 1 2 3 4 5 6 7; do
    G checkout -q -b "pr$n" main
    echo "$n" > "f$n.txt"
    [ "$n" = 3 ] && echo boom > BREAK
    # PR 5 adds a neutrally named test whose IMPORT is critical: only the train's
    # checkout has it, so classifying from the main checkout would miss it.
    [ "$n" = 5 ] && { mkdir -p backend/typescript/test; echo "import { x } from '../src/features/billing/stripeApi';" > backend/typescript/test/plain-import.test.ts; }
    # PR 6 edits a module slow.test.ts LOADED (its kept record is from an older
    # tree, so a new import there could reach critical code); PR 7 touches
    # critical source directly. Neither may land a red as FLAKY.
    [ "$n" = 6 ] && { mkdir -p backend/typescript/src/host/analytics; echo "import '../../storage/postgresKb';" > backend/typescript/src/host/analytics/analyticsQuery.ts; }
    [ "$n" = 7 ] && { mkdir -p backend/typescript/src/storage; echo "export const y = 1;" > backend/typescript/src/storage/y.ts; }
    G add -A && G commit -qm "pr$n" && G push -q origin "pr$n"
  done
  G checkout -q main
  mkdir -p "$TMP/bin" "$TMP/fake" "$TMP/ledger"
  cat > "$TMP/bin/gh" <<'FAKE'
#!/usr/bin/env bash
set -e
[ "$1" = api ] && { echo '[]'; exit 0; }
n="$3"
case "$1 $2" in
  "pr view")
    if [ -f "$FAKE_DIR/merged-$n" ]; then st=MERGED; else st=OPEN; fi
    oid=$(git --git-dir="$FAKE_ORIGIN" rev-parse "refs/heads/pr$n")
    case "$*" in
      *headRefName*) printf '%s\tmain\tpr%s\t%s\tfalse\n' "$st" "$n" "$oid" ;;
      *headRefOid*) printf '%s\t%s\n' "$st" "$oid" ;;
      *) echo "$st" ;;
    esac ;;
  "pr merge")
    w="$FAKE_DIR/mergewt"; rm -rf "$w"
    git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
    git -C "$w" -c user.email=t@t -c user.name=t merge -q --no-ff --no-edit -m "Merge pr$n" "origin/pr$n"
    git -C "$w" push -q origin main
    touch "$FAKE_DIR/merged-$n" ;;
esac
FAKE
  # fake `npm run ci`. Red when: BREAK is in the tree; FAKE_ALWAYS_RED=1; the
  # gate is among the first FAKE_RED_FIRST_N; or FAKE_FLAKY=1 and the gate did
  # NOT get the extra serial list. A red writes a packet naming FAKE_FAIL_FILE
  # with FAKE_FAIL_TEXT (FAKE_NO_PACKET=1: none). FAKE_MOVE_MAIN=<path> pushes a
  # commit touching <path> to main during the FIRST gate (FAKE_MOVE_MAIN_AT=<n>: the
  # n-th). FAKE_FLAKY_MAX_N=<n>: FAKE_FLAKY reddens only gates 1..n.
  cat > "$TMP/bin/npm" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  ci*) mkdir -p node_modules; touch node_modules/.package-lock.json ;;
  "run ci")
    serial="$( [ -n "${OPENWOP_CI_EXTRA_SERIAL_LIST:-}" ] && tr '\n' ' ' < "$OPENWOP_CI_EXTRA_SERIAL_LIST" || echo none)"
    echo "gate $(git rev-parse --short HEAD) $(git rev-parse 'HEAD^{tree}'): $(ls f*.txt 2>/dev/null | tr '\n' ' ')| serial=${serial} be=${OPENWOP_TRACEGATE_BACKEND:-auto} fe=${OPENWOP_TRACEGATE_FRONTEND:-auto}" >> "$FAKE_DIR/gates"
    n=$(wc -l < "$FAKE_DIR/gates" | tr -d ' ')
    if [ -n "${FAKE_MOVE_MAIN:-}" ] && [ ! -f "$FAKE_DIR/main-moved" ] && [ "$n" -ge "${FAKE_MOVE_MAIN_AT:-1}" ]; then
      w="$FAKE_DIR/movewt"; rm -rf "$w"; git clone -q "$FAKE_ORIGIN" "$w" 2>/dev/null
      mkdir -p "$w/$(dirname "$FAKE_MOVE_MAIN")"; echo moved > "$w/$FAKE_MOVE_MAIN"
      git -C "$w" add -A; git -C "$w" -c user.email=t@t -c user.name=t commit -qm "peer lands $FAKE_MOVE_MAIN"; git -C "$w" push -q origin main
      touch "$FAKE_DIR/main-moved"
    fi
    red=0
    [ ! -f BREAK ] || red=1
    [ "${FAKE_ALWAYS_RED:-0}" = 0 ] || red=1
    [ -z "${FAKE_RED_FIRST_N:-}" ] || [ "$n" -gt "$FAKE_RED_FIRST_N" ] || red=1
    [ "${FAKE_FLAKY:-0}" = 0 ] || [ "$serial" != none ] || { [ -n "${FAKE_FLAKY_MAX_N:-}" ] && [ "$n" -gt "$FAKE_FLAKY_MAX_N" ]; } || red=1
    [ "$red" = 1 ] || exit 0
    [ "${FAKE_NO_PACKET:-0}" = 1 ] || node -e '
      const fs = require("fs"); const f = process.env.FAKE_DIR + "/packets.json";
      const all = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : [];
      const head = require("child_process").execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const file = process.env.FAKE_FAIL_FILE || "backend/typescript/test/slow.test.ts";
      all.push({ id: `backend-${head.slice(0, 12)}-${Date.now()}`, at: new Date().toISOString(), head, lane: file.startsWith("frontend/") ? "frontend" : "backend",
        failed: [{ file, text: process.env.FAKE_FAIL_TEXT || "Error: Test timed out in 5000ms.", recheckAlone: "passed", miss: false }] });
      fs.writeFileSync(f, JSON.stringify(all));'
    # What a REAL red does to the ledger (review lane, 2026-12-03): the gate's
    # `tracegate.mjs report` drops every failed file's footprints. Driven through
    # the real tracegate.mjs under test, so the fixture cannot hide the drop.
    if [ -n "${FAKE_TG:-}" ] && [ "${FAKE_NO_PACKET:-0}" != 1 ]; then
      ff="${FAKE_FAIL_FILE:-backend/typescript/test/slow.test.ts}"; fl=backend; case "$ff" in frontend/*) fl=frontend ;; esac
      r="$(mktemp -d "${TMPDIR:-/tmp}/fake-tg-run.XXXXXX")"
      printf '{"mode":"shadow","head":"%s","decisions":{"%s":{"run":true}}}' "$(git rev-parse HEAD)" "$ff" > "$r/predict.json"
      printf '{"testResults":[{"name":"%s/%s","status":"failed"}]}' "$FAKE_TG_ROOT" "$ff" > "$r/results.json"
      ( cd "$FAKE_TG_ROOT" && OPENWOP_TRACEGATE_ROOT="$FAKE_TG_ROOT" node "$FAKE_TG" report --lane "$fl" --run "$r" ) >/dev/null 2>&1 || echo "report failed" >> "$FAKE_DIR/tg-errors"
      rm -rf "$r"
    fi
    exit 1 ;;
esac
FAKE
  printf '#!/usr/bin/env bash\ncase "$*" in "-y npm@10.9.8 ci") shift 2; exec npm "$@" ;; *) exit 2 ;; esac\n' > "$TMP/bin/npx"
  chmod +x "$TMP/bin/gh" "$TMP/bin/npm" "$TMP/bin/npx"
  now="$(node -e 'console.log(new Date().toISOString())')"
  printf 'at\tlane\thead\n%s\tbackend\tx\n%s\tfrontend\tx\n' "$now" "$now" > "$TMP/ledger/full-$TGHOST.tsv"
  seal_own "$TMP/ledger"
  # What each fixture test LOADED (ADR 1229 review-lane correction): the flaky one
  # loads only neutral source; the kb one loads storage/ (tenant data).
  # Recorded at main's base commit (what a gate on a recent main would record).
  local FP_COMMIT; FP_COMMIT="$(git -C "$TMP/repo" rev-parse main)"; export FP_COMMIT
  fp "$TMP/ledger" backend/typescript/test/slow.test.ts "$NEUTRAL"
  fp "$TMP/ledger" frontend/react/src/x.test.tsx frontend/react/src/ui/Button.tsx
  fp "$TMP/ledger" backend/typescript/test/plain-import.test.ts "$NEUTRAL"
  fp "$TMP/ledger" backend/typescript/test/kb-cross-org-isolation.test.ts "$NEUTRAL" backend/typescript/src/storage/postgresKb.ts
  fp "$TMP/ledger" backend/typescript/test/kb-cross-org.test.ts "$NEUTRAL" backend/typescript/src/storage/postgresKb.ts
}
run_train() {
  ( cd "$TMP/repo" && PATH="$TMP/bin:$PATH" FAKE_DIR="$TMP/fake" FAKE_ORIGIN="$TMP/origin.git" OPENWOP_RELEASE_BUS=on \
      OPENWOP_TRAIN_DIR="$TMP/repo-train" OPENWOP_TRAIN_PACKETS_FILE="$TMP/fake/packets.json" OPENWOP_TRACEGATE_LEDGER="$TMP/ledger" FAKE_TG="$LIB/../tracegate.mjs" FAKE_TG_ROOT="$TMP/repo" \
      OPENWOP_TRAIN_ISOLATE_CMD="${ISO:-exit 0}" bash scripts/merge-train.sh "$@" > "$TMP/out" 2>&1; echo $? )
}
landed() { git -C "$TMP/repo" fetch -q origin; git -C "$TMP/repo" ls-tree --name-only origin/main | tr '\n' ' '; }
ngates() { [ -f "$TMP/fake/gates" ] && wc -l < "$TMP/fake/gates" | tr -d ' ' || echo 0; }
gate() { sed -n "${1}p" "$TMP/fake/gates"; }
flaky_rows() { [ -f "$TMP/repo/.git/train-flaky.tsv" ] && tail -n +2 "$TMP/repo/.git/train-flaky.tsv" | wc -l | tr -d ' ' || echo 0; }

echo "▶ D1: a red on a timeout that passes alone re-gates the same tree with it in the serial lane, and lands FLAKY"
setup
rc=$(FAKE_FLAKY=1 run_train 1 2 4)
[ "$rc" = 0 ] && ok "the train exits 0" || bad "exit $rc: $(tail -6 "$TMP/out")"
[ "$(ngates)" = 2 ] && ok "...after exactly two gates" || bad "$(ngates) gates: $(cat "$TMP/fake/gates")"
[ "$(gate 1 | sed 's/^gate [^ ]* \([^:]*\):.*/\1/')" = "$(gate 2 | sed 's/^gate [^ ]* \([^:]*\):.*/\1/')" ] && ok "...both on the SAME tree" || bad "trees differ: $(cat "$TMP/fake/gates")"
gate 2 | grep -q 'serial=test/slow.test.ts ' && ok "...the second with the flaky file in the serial lane (relative to backend/typescript)" || bad "serial list: $(gate 2)"
gate 1 | grep -q 'serial=none' && ok "...and the first without it" || bad "first gate: $(gate 1)"
case "$(landed)" in *f1.txt*f2.txt*f4.txt*) ok "...and every PR landed";; *) bad "landed: $(landed)";; esac
grep -q 'GREEN-WITH-FLAKY' "$TMP/out" && ok "...said GREEN-WITH-FLAKY, not a plain pass" || bad "no GREEN-WITH-FLAKY line: $(tail -4 "$TMP/out")"
[ "$(flaky_rows)" = 1 ] && grep -q $'\tFLAKY\t.*\tbackend/typescript/test/slow.test.ts\ttimeout\t' "$TMP/repo/.git/train-flaky.tsv" && ok "...recorded FLAKY in train-flaky.tsv" || bad "train-flaky.tsv: $(cat "$TMP/repo/.git/train-flaky.tsv" 2>/dev/null)"
grep -q '"phase":"flaky-landed"' "$TMP/fake/bus" && grep -q '"result":"GREEN-WITH-FLAKY"' "$TMP/fake/bus" && ok "...and posted flaky-landed and a GREEN-WITH-FLAKY result on the bus" || bad "bus: $(cat "$TMP/fake/bus" 2>/dev/null)"
grep -q 'is NOT' "$TMP/out" && bad "a merge landed an ungated tree" || ok "...main's tree is the gated tree"
fpd() { node -e 'const c=require("crypto");process.stdout.write(c.createHash("sha256").update(process.argv[1]).digest("hex").slice(0,32))' "$1"; }
[ ! -e "$TMP/ledger/fp/backend/$(fpd backend/typescript/test/slow.test.ts)" ] && [ -f "$TMP/ledger/dropped-loaded/backend/$(fpd backend/typescript/test/slow.test.ts).json.gz" ] && [ ! -f "$TMP/fake/tg-errors" ] \
  && ok "...classified AFTER the real red dropped its footprint, from the record tracegate.mjs kept" || bad "drop: fp still there or no kept record ($(ls -R "$TMP/ledger" | head -20); $(cat "$TMP/fake/tg-errors" 2>/dev/null))"

echo "▶ D1: main moves during the green flaky re-gate — the rebuilt train re-passes and still lands FLAKY"
setup
rc=$(FAKE_FLAKY=1 FAKE_FLAKY_MAX_N=1 FAKE_MOVE_MAIN=backend/typescript/src/peer.ts FAKE_MOVE_MAIN_AT=2 OPENWOP_TRAIN_DELTA_REGATE=off run_train 1 2)
[ "$rc" = 0 ] && [ "$(ngates)" = 3 ] && ok "exit 0 after three gates (red, flaky re-gate, the rebuilt tree's own gate)" || bad "rc $rc, $(ngates) gates: $(cat "$TMP/fake/gates")"
[ "$(gate 3 | sed 's/^gate [^ ]* \([^:]*\):.*/\1/')" = "$(git -C "$TMP/repo" rev-parse 'origin/main^{tree}')" ] && ok "...main's tree is the rebuilt tree that gate 3 passed" || bad "gate 3 $(gate 3) vs main"
grep -q 'GREEN-WITH-FLAKY: #1 2 landed on a rebuilt tree' "$TMP/out" && ok "...and it says GREEN-WITH-FLAKY, carried to the rebuilt tree" || bad "carry: $(grep -m2 'FLAKY\|GREEN' "$TMP/out")"
[ "$(flaky_rows)" = 1 ] && grep -q '"landedTree"' "$TMP/fake/bus" && ok "...recorded in train-flaky.tsv, and the bus names the landed tree" || bad "record: $(flaky_rows) rows, $(grep flaky-landed "$TMP/fake/bus")"

echo "▶ D1: the flaky re-gate red again is NOT A PR, nothing lands, nothing is recorded FLAKY"
setup
rc=$(FAKE_ALWAYS_RED=1 run_train 1 2 4)
[ "$rc" = 1 ] && [ "$(ngates)" = 2 ] && ok "exit 1 after two gates" || bad "rc $rc, $(ngates) gates"
grep -q 'NOT A PR, left open: #1 2 4' "$TMP/out" && ! grep -q 'RED, left open' "$TMP/out" && ok "...NOT A PR, blaming nobody" || bad "summary: $(tail -3 "$TMP/out")"
case "$(landed)" in *f1.txt*|*f2.txt*|*f4.txt*) bad "something landed";; *) ok "...nothing landed";; esac
[ "$(flaky_rows)" = 0 ] && ok "...and nothing was recorded FLAKY" || bad "a FLAKY row was written for a red train"

echo "▶ D1: a critical-area file is never retried"
setup
rc=$(FAKE_FLAKY=1 FAKE_FAIL_FILE=backend/typescript/test/tenant-erasure-sweep.test.ts run_train 1 2 4)
[ "$rc" = 1 ] && [ "$(ngates)" = 1 ] && ok "exit 1 after ONE gate (no re-gate, though the next one would have been green)" || bad "rc $rc, $(ngates) gates"
grep -q 'critical area, which is never retried' "$TMP/out" && grep -q 'NOT A PR, left open: #1 2 4' "$TMP/out" && ok "...says critical area, leaves the PRs open, blames none" || bad "summary: $(tail -3 "$TMP/out")"
case "$(landed)" in *f1.txt*|*f2.txt*|*f4.txt*) bad "a critical red landed";; *) ok "...nothing landed";; esac
setup
rc=$(FAKE_FLAKY=1 FAKE_FAIL_TEXT=$'Error: Test timed out in 5000ms.\n    at q (/x/openwop-app-train/backend/typescript/src/features/billing/stripeApi.ts:9:1)' run_train 1)
[ "$rc" = 1 ] && [ "$(ngates)" = 1 ] && grep -q 'critical area' "$TMP/out" && ok "a neutral file whose failure runs through billing source is critical too" || bad "stack-critical: rc $rc, $(ngates) gates, $(tail -2 "$TMP/out")"

for kf in kb-cross-org-isolation kb-cross-org; do
  setup
  rc=$(FAKE_FLAKY=1 FAKE_FAIL_FILE=backend/typescript/test/$kf.test.ts run_train 1 2)
  [ "$rc" = 1 ] && [ "$(ngates)" = 1 ] && grep -q 'critical area' "$TMP/out" && [ "$(flaky_rows)" = 0 ] && ok "$kf.test.ts timing out is critical (never retried, never FLAKY)" || bad "$kf: rc $rc, $(ngates) gates, $(flaky_rows) flaky rows, $(grep -m1 'critical\|FLAKY' "$TMP/out")"
done
echo "▶ D1: a footprint from another tree never clears a test (review round 5)"
# main moves BEFORE the train is built, changing a module slow.test.ts loaded:
# BASE..TRAIN cannot see it; only the footprint's own commit..TRAIN can.
setup
w="$TMP/premove"; rm -rf "$w"; git clone -q "$TMP/origin.git" "$w" 2>/dev/null
mkdir -p "$w/backend/typescript/src/host/analytics"; echo "import '../../features/orgs/x';" > "$w/$NEUTRAL"
git -C "$w" add -A; git -C "$w" -c user.email=t@t -c user.name=t commit -qm "peer: analyticsQuery now reaches orgs"; git -C "$w" push -q origin main
rc=$(FAKE_FLAKY=1 run_train 1)
[ "$rc" = 1 ] && [ "$(ngates)" = 2 ] && ! grep -q 'serial=test' "$TMP/fake/gates" && grep -q 'changed since its footprint' "$TMP/out" && [ "$(flaky_rows)" = 0 ] \
  && ok "main changed a loaded module after the footprint's commit: never FLAKY (one identical re-gate)" || bad "fp-stale: rc $rc, $(cat "$TMP/fake/gates"), $(grep -m1 'footprint\|FLAKY' "$TMP/out")"
setup
FP_COMMIT=deadbeef00000000000000000000000000000000 fp "$TMP/ledger" backend/typescript/test/slow.test.ts "$NEUTRAL"
rc=$(FAKE_FLAKY=1 run_train 1)
[ "$rc" = 1 ] && [ "$(ngates)" = 2 ] && grep -q 'not in the train checkout' "$TMP/out" && [ "$(flaky_rows)" = 0 ] && ok "a footprint at a commit the train lacks: never FLAKY" || bad "fp-commit: rc $rc, $(grep -m1 'footprint\|FLAKY' "$TMP/out")"
setup
FP_COMMIT="$(git -C "$TMP/repo" rev-parse main)" FP_AT=2026-10-15T00:00:00Z fp "$TMP/ledger" backend/typescript/test/slow.test.ts "$NEUTRAL"
rc=$(FAKE_FLAKY=1 run_train 1)
[ "$rc" = 1 ] && [ "$(ngates)" = 2 ] && grep -q 'over 72 h ago' "$TMP/out" && [ "$(flaky_rows)" = 0 ] && ok "a footprint recorded over 72 h ago: never FLAKY" || bad "fp-age: rc $rc, $(grep -m1 'footprint\|FLAKY' "$TMP/out")"

for st in "6:changed since its footprint" "7:touches critical source"; do
  setup
  rc=$(FAKE_FLAKY=1 run_train "${st%%:*}")
  [ "$rc" = 1 ] && [ "$(ngates)" = 2 ] && ! grep -q 'serial=test' "$TMP/fake/gates" && grep -q "${st#*:}" "$TMP/out" && [ "$(flaky_rows)" = 0 ] \
    && ok "stale record: a train whose diff ${st#*:} is never FLAKY (one identical re-gate)" || bad "stale ${st%%:*}: rc $rc, $(cat "$TMP/fake/gates"), $(grep -m1 'NOT A PR\|FLAKY' "$TMP/out")"
done
setup
rc=$(FAKE_FLAKY=1 FAKE_FAIL_FILE=backend/typescript/test/plain-import.test.ts run_train 5)
[ "$rc" = 1 ] && [ "$(ngates)" = 1 ] && grep -q 'imports backend/typescript/src/features/billing/stripeApi.ts' "$TMP/out" \
  && ok "a test only the train's tree has, importing billing, is critical (imports read from the train checkout)" || bad "src: rc $rc, $(ngates) gates, $(grep -m1 'critical\|FLAKY' "$TMP/out")"
setup
rc=$(FAKE_FLAKY=1 FAKE_FAIL_FILE=backend/typescript/test/never-recorded.test.ts run_train 1 2)
[ "$rc" = 1 ] && [ "$(ngates)" = 2 ] && ! grep -q 'serial=test' "$TMP/fake/gates" && grep -q 'no footprint shows what it loads' "$TMP/out" && [ "$(flaky_rows)" = 0 ] \
  && ok "a file with NO footprint (live or kept) takes the pre-1229 path: one identical re-gate, never FLAKY, never a critical stop" || bad "no-footprint: rc $rc, $(cat "$TMP/fake/gates"), $(grep -m1 'footprint\|critical' "$TMP/out")"

echo "▶ D1: a wrong-value assertion is a real red, never retried as a flake"
setup
rc=$(FAKE_FLAKY=1 FAKE_FAIL_TEXT='AssertionError: expected 3 to be 4' run_train 1)
[ "$rc" = 1 ] && [ "$(ngates)" = 1 ] && ok "exit 1 after ONE gate" || bad "rc $rc, $(ngates) gates"
grep -q 'RED, left open: #1$' "$TMP/out" && ! grep -q 'NOT A PR' "$TMP/out" && ok "...named as the PR's red" || bad "summary: $(tail -3 "$TMP/out")"
! grep -q 'serial=test' "$TMP/fake/gates" && ok "...and no gate ran it in the serial lane" || bad "an assertion was moved to the serial lane"

echo "▶ D1: a frontend file, or OPENWOP_TRAIN_FLAKY=off, takes the older identical re-gate"
setup
rc=$(FAKE_FLAKY=1 FAKE_FAIL_FILE=frontend/react/src/x.test.tsx run_train 1 2)
[ "$rc" = 1 ] && [ "$(ngates)" = 2 ] && ! grep -q 'serial=test\|serial=src' "$TMP/fake/gates" && ok "frontend: an identical re-gate (no serial list), then NOT A PR" || bad "frontend: rc $rc, $(cat "$TMP/fake/gates")"
setup
rc=$(OPENWOP_TRAIN_FLAKY=off OPENWOP_TRAIN_RED_FILES_CMD="echo backend/typescript/test/slow.test.ts" FAKE_FLAKY=1 run_train 1 2)
[ "$rc" = 1 ] && [ "$(ngates)" = 2 ] && ! grep -q 'serial=test' "$TMP/fake/gates" && ok "OPENWOP_TRAIN_FLAKY=off: the identical re-gate, then NOT A PR" || bad "off: rc $rc, $(cat "$TMP/fake/gates")"
setup
rc=$(OPENWOP_TRAIN_ADR1229=off OPENWOP_TRAIN_RED_FILES_CMD="echo backend/typescript/test/slow.test.ts" FAKE_FLAKY=1 run_train 1 2)
[ "$rc" = 1 ] && ! grep -q 'serial=test' "$TMP/fake/gates" && ok "OPENWOP_TRAIN_ADR1229=off turns it off too" || bad "master off: rc $rc"

echo "▶ D2: a red no packet explains is re-gated once before bisecting"
setup
rc=$(FAKE_NO_PACKET=1 FAKE_RED_FIRST_N=1 run_train 1 2 4)
[ "$rc" = 0 ] && [ "$(ngates)" = 2 ] && ok "red once, green on the retry: lands in two gates, no bisect" || bad "rc $rc, $(ngates) gates: $(tail -3 "$TMP/out")"
grep -q 'no failing test file named — re-gating the same train once before bisecting' "$TMP/out" && ! grep -q bisecting: "$TMP/out" && ok "...and says so" || bad "no retry line"
setup
rc=$(OPENWOP_TRAIN_RETRY_BEFORE_BISECT=off FAKE_NO_PACKET=1 FAKE_RED_FIRST_N=1 run_train 1 2 4)
grep -q 'train RED — bisecting' "$TMP/out" && ok "OPENWOP_TRAIN_RETRY_BEFORE_BISECT=off bisects at once" || bad "off: $(tail -3 "$TMP/out")"

echo "▶ D2: one-sided bisection — a green left half lands, the right half is the red tree already"
setup
rc=$(FAKE_NO_PACKET=1 run_train 1 2 3 4)
[ "$rc" = 1 ] && grep -q 'RED, left open: #3$' "$TMP/out" && ok "names #3" || bad "rc $rc: $(tail -3 "$TMP/out")"
case "$(landed)" in *f1.txt*f2.txt*f4.txt*) ok "...#1 #2 #4 landed";; *) bad "landed: $(landed)";; esac
grep -q 'IS the tree the whole train gated red' "$TMP/out" && ok "...the right half was known red by its tree hash, not re-gated" || bad "no inference line"
[ "$(ngates)" = 5 ] && ok "...in 5 gates (whole, its retry, #1 2, #3, #4; both-sided needs 6)" || bad "$(ngates) gates: $(cat "$TMP/fake/gates")"
grep -q 'is NOT' "$TMP/out" && bad "a merge landed an ungated tree" || ok "...every merge with the tree check"
setup
rc=$(OPENWOP_TRAIN_ONE_SIDED=off FAKE_NO_PACKET=1 run_train 1 2 3 4)
[ "$rc" = 1 ] && [ "$(ngates)" = 6 ] && grep -q 'gating both halves before acting on either' "$TMP/out" && ok "OPENWOP_TRAIN_ONE_SIDED=off gates both halves (6 gates)" || bad "off: rc $rc, $(ngates) gates"

echo "▶ D2: adaptive batches"
setup
rc=$(OPENWOP_TRAIN_WINDOW_START=2 run_train 1 2 4 5)
[ "$rc" = 0 ] && [ "$(ngates)" = 2 ] && ok "window 2, four green PRs: two batches, two gates, exit 0" || bad "rc $rc, $(ngates) gates: $(tail -3 "$TMP/out")"
grep -q 'batch 1 of 2: #1 2' "$TMP/out" && grep -q 'batch 2 of 2: #4 5' "$TMP/out" && ok "...in order" || bad "batches: $(grep batch "$TMP/out")"
case "$(landed)" in *f1.txt*f2.txt*f4.txt*f5.txt*) ok "...all four landed";; *) bad "landed: $(landed)";; esac
[ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).size)' "$TMP/repo/.git/train-window.json")" = 4 ] && ok "...and the window grew 2 → 3 → 4" || bad "window: $(cat "$TMP/repo/.git/train-window.json")"
setup
rc=$(FAKE_NO_PACKET=1 run_train 1 3)
[ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).size)' "$TMP/repo/.git/train-window.json")" = 2 ] && ok "a batch that names a culprit halves the window (5 → 2)" || bad "window after red: $(cat "$TMP/repo/.git/train-window.json")"
setup
rc=$(FAKE_ALWAYS_RED=1 run_train 1 2)
[ "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).size)' "$TMP/repo/.git/train-window.json")" = 5 ] && ok "a NOT-A-PR stop leaves the window alone" || bad "window after not-a-pr: $(cat "$TMP/repo/.git/train-window.json")"
setup
rc=$(OPENWOP_TRAIN_WINDOW_START=2 FAKE_ALWAYS_RED=1 run_train 1 2 4 5)
[ "$rc" = 1 ] && [ "$(ngates)" = 2 ] && grep -q 'later batches not gated, left open: #4 5' "$TMP/out" && ok "a stop leaves later batches ungated and open" || bad "rc $rc, $(ngates) gates: $(tail -3 "$TMP/out")"
setup
# ADR 1253 P4: a train of several batches logs one prediction AND one bisect answer
# per batch, under its own key. Before, it logged predictions and no answer at all,
# so no drain train (always batched) could be scored.
cat > "$TMP/repo/scripts/train-blame.mjs" <<'FAKEB'
import fs from 'node:fs';
fs.appendFileSync(`${process.env.FAKE_DIR}/blame`, process.argv.slice(2).join(' ') + '\n');
FAKEB
( cd "$TMP/repo" && G add scripts/train-blame.mjs && G commit -qm 'fake blame' && G push -q origin main ) >/dev/null 2>&1
rc=$(OPENWOP_TRAIN_WINDOW_START=2 FAKE_NO_PACKET=1 run_train 1 3 4 5)
pk="$(sed -n 's/^predict .* --train \([^ ]*\) .*/\1/p' "$TMP/fake/blame" 2>/dev/null | sort -u | tr '\n' ' ')"
case "$pk" in *-b1\ ) ok "a batched train predicts under the batch's own key ($pk)";; *) bad "prediction keys: '$pk' ($(cat "$TMP/fake/blame" 2>/dev/null))";; esac
grep -q '^actual --train .*-b1 --culprits 3$' "$TMP/fake/blame" && ok "...and logs that batch's bisect answer (#3) under the same key" || bad "no per-batch actual: $(cat "$TMP/fake/blame" 2>/dev/null)"
[ "$(grep -c '^actual ' "$TMP/fake/blame")" = 1 ] && ok "...once: the green batch 2 asked nothing and settles nothing" || bad "actual rows: $(grep '^actual ' "$TMP/fake/blame")"
setup
rc=$(OPENWOP_TRAIN_ADAPTIVE=off OPENWOP_TRAIN_WINDOW_START=2 run_train 1 2 4 5)
[ "$rc" = 0 ] && [ "$(ngates)" = 1 ] && [ ! -e "$TMP/repo/.git/train-window.json" ] && ok "OPENWOP_TRAIN_ADAPTIVE=off: one train, one gate, no window state" || bad "off: rc $rc, $(ngates) gates"

echo "▶ D3: main moved by a non-docs commit — a delta re-gate of the exact merged tree"
setup
rc=$(FAKE_MOVE_MAIN=backend/typescript/src/peer.ts run_train 1 2)
[ "$rc" = 0 ] && [ "$(ngates)" = 2 ] && ok "lands after two gates" || bad "rc $rc, $(ngates) gates: $(tail -4 "$TMP/out")"
gate 2 | grep -q 'be=enforce fe=enforce' && ok "...the second with both vitest lanes selected by Tracegate" || bad "gate 2: $(gate 2)"
gate 1 | grep -q 'be=auto fe=auto' && ok "...the first as configured" || bad "gate 1: $(gate 1)"
grep -q 'DELTA re-gate' "$TMP/out" && ok "...and says DELTA" || bad "no DELTA line"
git -C "$TMP/repo" ls-tree -r --name-only origin/main | grep -q 'backend/typescript/src/peer.ts' && case "$(landed)" in *f1.txt*f2.txt*) true;; *) false;; esac && ok "...main holds the peer's commit and both PRs" || bad "landed: $(landed)"
grep -q 'is NOT' "$TMP/out" && bad "a merge landed an ungated tree" || ok "...and its tree is the tree the delta gated"
[ "$(gate 2 | sed 's/^gate [^ ]* \([^:]*\):.*/\1/')" = "$(git -C "$TMP/repo" rev-parse 'origin/main^{tree}')" ] && ok "...exactly (tree hash of the second gate == main's tree)" || bad "gated $(gate 2) vs main $(git -C "$TMP/repo" rev-parse 'origin/main^{tree}')"
setup
rc=$(FAKE_MOVE_MAIN=backend/typescript/package.json run_train 1 2)
[ "$rc" = 0 ] && gate 2 | grep -q 'be=auto fe=auto' && grep -q 'delta: main.s new commits change what Tracegate cannot see' "$TMP/out" && ok "a lockfile/package move: a full re-gate, with the reason" || bad "pkg move: rc $rc, $(gate 2), $(grep delta "$TMP/out")"
setup
rc=$(OPENWOP_TRACEGATE_BACKEND=shadow FAKE_MOVE_MAIN=backend/typescript/src/peer.ts run_train 1 2)
[ "$rc" = 0 ] && gate 1 | grep -q 'be=shadow fe=auto' && gate 2 | grep -q 'be=shadow fe=auto' && ! grep -q 'DELTA re-gate' "$TMP/out" && grep -q 'the caller set OPENWOP_TRACEGATE_BACKEND=shadow' "$TMP/out" \
  && ok "a caller's OPENWOP_TRACEGATE_BACKEND=shadow: a full re-gate that keeps shadow, never forced to enforce" || bad "caller-set: rc $rc, $(cat "$TMP/fake/gates"), $(grep -m2 'delta' "$TMP/out")"
setup
rc=$(OPENWOP_TRAIN_DELTA_REGATE=off FAKE_MOVE_MAIN=backend/typescript/src/peer.ts run_train 1 2)
[ "$rc" = 0 ] && gate 2 | grep -q 'be=auto fe=auto' && ! grep -q 'DELTA' "$TMP/out" && ok "OPENWOP_TRAIN_DELTA_REGATE=off: a full re-gate" || bad "off: rc $rc, $(gate 2)"

echo
echo "== merge-train ADR 1229: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
