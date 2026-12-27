/**
 * The per-test timeout for a test that runs the FIRST real-tree
 * `checkBundleCatalog()` of its file (scripts/gen-distribution.mjs).
 *
 * What it pays for: once a feature with no toggle has left core (chat-autotitle,
 * collab, …), the catalog check runs the ADR 1241 U1 core-reachability rule, which
 * walks both layers' imports from their boot entries with the TypeScript parser.
 * Until 2026-12-23 that rule parsed every backend and frontend source module (about
 * 5,200) to build two whole graphs, then used only what the boot walk reaches.
 * `bootReachableIds` (scripts/lib/core-reachability.mjs) now reads only the reached
 * files (about 2,300) and parses one only while it could still add a file: 0.9 s
 * against 2.0–2.6 s, bare `node`, load ~15. The answer is cached for the rest of the
 * worker's process. A file that never runs the catalog check pays its first
 * `generate()` import-closure scan cold instead (the same parser, over the
 * `features/` subset): core-shrink-g5's delta test, 7.9 s at load ~14.
 *
 * Not slow any more: the second walk. `moduleEdges` memoises each parse on the
 * file's path plus a hash of its text (scripts/lib/distribution-import-closure.mjs),
 * so a file's `generate()` calls after the catalog check reuse its parses. Those
 * tests fell from 2.6–5.7 s to under 2 s, MEASURED, and need no timeout here.
 *
 * MEASURED 2026-12-18, before that change, 8 cores: 5.4–8.6 s in a bare `node` process at load 11–16,
 * 6–13 s per test with four core-shrink files sharing four workers at load ~10,
 * and over the 15 s default in train T16's gate at load ~22 (two reds on main's
 * own tree, tracegate packet backend-ea7da16598f7-20261218110010108-cf2b1d,
 * both passing alone). 60 s is about four times the worst measured value; a run
 * that still exceeds it is stuck, not loaded.
 */
export const CATALOG_WALK_TIMEOUT_MS = 60_000;
