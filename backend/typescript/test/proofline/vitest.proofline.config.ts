/**
 * ADR 1237 E2 — the spike's vitest config: the ordinary backend config plus a
 * timing reporter, an RSS probe and a switch between
 *
 *  - the cold pool (today): isolate: true, a fresh module graph per file;
 *  - the warm pool (PROOFLINE_WARM=1): two projects. `warm` runs with
 *    isolate: false, so a worker keeps its module graph across files, with
 *    warmReset.ts putting process-global state back before each file. `cold`
 *    keeps isolate: true for the files that replace modules (vi.mock,
 *    vi.doMock, vi.resetModules, vi.importActual): a replaced module cannot take
 *    effect in a graph where its importers are already evaluated.
 *
 * The routing is a static scan of each file's text (moduleSwapping below).
 */
import { readFileSync } from 'node:fs';
import { mergeConfig, type ViteUserConfig } from 'vitest/config';
import rawBase from '../../vitest.config';

const warm = process.env.PROOFLINE_WARM === '1';
// mergeConfig concatenates arrays, so the base include would re-add every test
// file to each project. The spike always names its files.
const baseConfig = rawBase as ViteUserConfig; // vitest.config.ts exports a plain object
const base: ViteUserConfig = { ...baseConfig, test: { ...baseConfig.test, include: [] } };

/** True when a test file swaps modules, so it cannot share a warm module graph. */
export function moduleSwapping(text: string): boolean {
  return /\bvi\.(mock|doMock|unmock|doUnmock|resetModules|importActual|importMock)\s*\(/.test(text);
}

const common: ViteUserConfig = {
  test: {
    pool: 'forks',
    setupFiles: ['test/proofline/rssProbe.ts'],
    reporters: ['default', './test/proofline/timingReporter.ts'],
  },
};

function split(files: string[]): { warmFiles: string[]; coldFiles: string[] } {
  const warmFiles: string[] = [];
  const coldFiles: string[] = [];
  for (const f of files) (moduleSwapping(readFileSync(f, 'utf8')) ? coldFiles : warmFiles).push(f);
  return { warmFiles, coldFiles };
}

// The sample is passed as PROOFLINE_FILES (a file of paths) so the projects can
// be given exact include lists; a CLI filter would apply to both projects.
const listed = process.env.PROOFLINE_FILES
  ? readFileSync(process.env.PROOFLINE_FILES, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)
  : [];

const mode: ViteUserConfig = warm
  ? {
    test: {
      projects: (() => {
        const { warmFiles, coldFiles } = split(listed);
        return [
          { extends: true as const, test: { name: 'warm', isolate: false, include: warmFiles, setupFiles: ['test/proofline/warmReset.ts'] } },
          ...(coldFiles.length ? [{ extends: true as const, test: { name: 'cold', isolate: true, include: coldFiles } }] : []),
        ];
      })(),
    },
  }
  : { test: { isolate: true, include: listed } };

export default mergeConfig(mergeConfig(base, common), mode);
