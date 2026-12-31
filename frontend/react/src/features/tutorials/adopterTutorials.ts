/**
 * ADR 1378 D1 — the adopter tutorials seam, its small always-loaded half.
 *
 * An adopter distribution (a white-label downstream, ADR 1031) can put its own
 * tutorials in the stock reader. It declares two modules in ONE of its feature
 * packages, under a path openwop-app never writes:
 *
 *   src/adopter/features/<id>/tutorialsConfig.ts
 *     export const ADOPTER_TUTORIALS_CONFIG: AdopterTutorialsConfig | null = {
 *       indexPath: '/help',                // its own index page (optional)
 *       readerPath: '/help/tutorials',     // where it mounts <TutorialsPage /> (optional)
 *       surfaces: [{ path: '/things/:id', query: { tab: 'money' }, tutorialId: 'money', phase: 2, title: 'Budgets' }],
 *     };
 *
 *   src/adopter/features/<id>/tutorialsLibrary.ts
 *     export const ADOPTER_TUTORIALS: readonly TutorialData[] = [ … ];
 *
 * The config is the switch. With one declared, the reader shows the adopter's
 * library IN PLACE OF the stock tutorials (`adopterLibrary.ts`), and the hint
 * places by the config's `surfaces` alone.
 *
 * Two files, because of what loads where. `TutorialHint` is mounted on every
 * signed-in page and reads THIS module, so the config must stay small and must
 * import no tutorial text: a surface carries its own `title` and `stepIds`.
 * Only the reader (a lazy page) reads the library.
 *
 * Both globs are literals under `/src/adopter/features/`, which
 * `scripts/hostOnlyBuild.mjs` points away in an adopter's host-only budget
 * build. With no such file (openwop-app itself) the config is null and nothing
 * here changes the stock feature.
 *
 * Under the test runner the adopter's config should be null, as its
 * `src/adopter/menu.ts` layer is empty there: the stock tutorial tests pin the
 * stock library and hint. Export the real value under another name for the
 * adopter's own tests, and check it against the library with
 * `adopterTutorialsProblems` (`adopterLibrary.ts`); this loader checks nothing.
 */
import type { DeclaredSurface } from './placement.js';

export type AdopterTutorialSurface = DeclaredSurface;

export interface AdopterTutorialsConfig {
  /**
   * The adopter's own tutorials index. "All tutorials" in the reader leads
   * here, and the stock list route redirects here. Omitted: the stock list.
   */
  indexPath?: string;
  /**
   * Where the adopter mounts `<TutorialsPage />` for one tutorial, as
   * `<readerPath>/:tutorialId`. The hint and the stock list link there.
   * Omitted: the stock `/tutorials`.
   */
  readerPath?: string;
  /** Where the hint offers which tutorial or phase. */
  surfaces?: readonly AdopterTutorialSurface[];
}

export const STOCK_TUTORIALS_PATH = '/tutorials';

/** The first package's config (by path), or null. */
export function collectAdopterTutorialsConfig(
  modules: Readonly<Record<string, { ADOPTER_TUTORIALS_CONFIG?: AdopterTutorialsConfig | null } | undefined>>,
): AdopterTutorialsConfig | null {
  for (const path of Object.keys(modules).sort()) {
    const config = modules[path]?.ADOPTER_TUTORIALS_CONFIG;
    if (config) return config;
  }
  return null;
}

/** The addresses the reader and the hint use, from a config (or the stock ones). */
export function tutorialPaths(config: AdopterTutorialsConfig | null): { index: string; reader: string; own: string[] } {
  const index = config?.indexPath ?? STOCK_TUTORIALS_PATH;
  const reader = config?.readerPath ?? STOCK_TUTORIALS_PATH;
  return { index, reader, own: [...new Set([STOCK_TUTORIALS_PATH, index, reader])] };
}

/** The adopter's declaration (null in openwop-app, which has no `src/adopter/`). */
export const ADOPTER_TUTORIALS_CONFIG: AdopterTutorialsConfig | null = collectAdopterTutorialsConfig(
  import.meta.glob<{ ADOPTER_TUTORIALS_CONFIG?: AdopterTutorialsConfig | null }>('/src/adopter/features/*/tutorialsConfig.ts', { eager: true }),
);
