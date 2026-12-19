/**
 * ADR 1235 B2 (RLS-7) — which changed paths touch the row-level-security
 * surface, and the two ADR 1185 live files that must have run on a PR's head
 * when any does. The gate runs those files as SKIPPED with no DSN (a skip reads
 * as a pass), and the release machine has no Postgres (ADR 1235 B2's overturn,
 * answered 2026-12-07), so the REVIEW LANE requires a `local/pg-live` status on
 * the exact head instead of ci.sh running them. Tested by
 * scripts/test-rls-live-trigger.mjs.
 */
export const RLS_SURFACE_RE = /^backend\/typescript\/(src\/storage\/rlsEnforce\.ts|src\/storage\/storageScopeMap\.ts|src\/storage\/postgres\/rlsShadowPolicies\.ts|src\/storage\/postgres\/rlsShapeMap\.ts|src\/storage\/postgres\/index\.ts|src\/storage\/tenantTxContext\.ts|test\/helpers\/rlsReplayCoverage\.ts|test\/helpers\/rlsRunLifecycleScenario\.ts|test\/adr1185-iso10-cross-tenant-routes\.test\.ts|test\/adr1185-enforce-(replay-)?postgres-live\.test\.ts)$/;
export const RLS_LIVE_FILES = ['test/adr1185-enforce-postgres-live.test.ts', 'test/adr1185-enforce-replay-postgres-live.test.ts'];
/** The changed paths that touch the RLS surface. */
export const rlsSurfacePaths = (paths) => paths.filter((p) => RLS_SURFACE_RE.test(p));
