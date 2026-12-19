/**
 * ADR 0586 D6 correction (ADR 0366) — the subject erasers THIS BUILD may report
 * as `excluded` rather than `missing`.
 *
 * This checked-in file is the default build's list, and it is EMPTY: every
 * manifest eraser is expected. A distribution build (`OPENWOP_DISTRIBUTION`)
 * replaces this module's source in the bundle with the list
 * `scripts/build.mjs` measures from the esbuild metafile
 * (`scripts/lib/subject-eraser-exclusions.mjs`): an eraser is listed only when
 * the bundle holds no module of its feature directory at all, so no store of
 * that feature can be written. Composition never decides it: a feature the
 * build does not compose can still have its store pulled in by host code, and
 * then its unregistered eraser must stay a failure.
 *
 * It must import nothing (the build checks that the second pass bundles the
 * same modules the first pass measured). Vitest and `tsc` read this file, so
 * tests see the default build.
 */
export const BUILD_EXCLUDED_SUBJECT_ERASERS: readonly string[] = Object.freeze([]);
