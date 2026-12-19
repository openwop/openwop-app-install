/**
 * ADR 0968 P2 — read a src module's exports out of vitest's module runner, for the
 * Tracegate boot digest (test/support/tracegateBootDigest.ts). It imports nothing:
 * the digest may only see what the test file's own boot already evaluated.
 *
 * Everything here is an INTERNAL of vitest and vite, so it is trusted only on the
 * exact versions it was checked against. On any other version the lookup throws, and
 * every registry part of the digest then reads `error:…`. That is not loud: the
 * digest string as a whole is still accepted, so two such digests compare equal on
 * the route table alone. From vitest 4.1.12 (2026-10-24) to 2026-12-16 nobody noticed.
 * test/tracegate-module-lookup.test.ts now fails on a version change. The lockfile is
 * a whole-lane input, so a bump always runs it.
 *
 * TO BUMP: diff the old and new packages (`npm pack`) for these internals, then
 * change VERIFIED_TOOLCHAIN. Do not change the numbers alone.
 *  vitest: `globalThis.__vitest_worker__` (dist/chunks/utils.*.js) is the worker state;
 *          its `evaluatedModules` (dist/chunks/base.*.js) is a VitestEvaluatedModules
 *          (dist/chunks/evaluatedModules.*.js), which extends vite's EvaluatedModules,
 *          and is the instance the module runner fills (startVitestModuleRunner.*.js).
 *  vite:   dist/node/module-runner.js: `getModulesByFile(file)` is keyed by the plain
 *          file path, and a node's `evaluated` and `exports` are set once it has run.
 */
import { createRequire } from 'node:module';
import path from 'node:path';

// vite 8.2.4 -> 8.2.6 (2026-12-18, #6858): dist/node/module-runner.js diffed; the EvaluatedModules
// class is identical once bundler region comments are removed, and `evaluated`/`exports` are set the same way.
export const VERIFIED_TOOLCHAIN = { vitest: '4.1.12', vite: '8.2.6' } as const;
export type Toolchain = { vitest: string; vite: string };

const req = createRequire(import.meta.url);
const version = (r: NodeJS.Require, name: string): string => (r(`${name}/package.json`) as { version: string }).version;
/** The installed versions: vite as VITEST resolves it, since vitest's runner uses that one. */
export const INSTALLED_TOOLCHAIN: Toolchain = {
  vitest: version(req, 'vitest'),
  vite: version(createRequire(req.resolve('vitest/package.json')), 'vite'),
};

const SRC = path.resolve(import.meta.dirname, '..', '..', 'src');
type RunnerNode = { evaluated: boolean; exports?: unknown };
type WorkerState = { evaluatedModules?: { getModulesByFile(file: string): Set<RunnerNode> | undefined } };

/** The exports of `src/<rel>.ts` as already evaluated; throws when it is not, or when
 *  the toolchain is not the verified one. */
export function evaluatedModule(rel: string, installed: Toolchain = INSTALLED_TOOLCHAIN): unknown {
  for (const name of ['vitest', 'vite'] as const) {
    if (installed[name] !== VERIFIED_TOOLCHAIN[name]) throw new Error(`${name} ${installed[name]}: module lookup verified only on ${VERIFIED_TOOLCHAIN[name]}`);
  }
  const runner = (globalThis as { __vitest_worker__?: WorkerState }).__vitest_worker__?.evaluatedModules;
  if (!runner) throw new Error('no vitest module runner state');
  const node = [...(runner.getModulesByFile(path.join(SRC, `${rel}.ts`)) ?? [])].find((n) => n.evaluated && n.exports);
  if (!node) throw new Error(`not loaded: ${rel}`);
  return node.exports;
}
