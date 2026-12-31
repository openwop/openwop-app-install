/**
 * ADR 1378 D1 — the library the reader shows: the adopter's, when it declared a
 * config (`adopterTutorials.ts`), else the stock registry.
 *
 * Only `TutorialsPage` imports this module. The glob is here, and not beside the
 * config's, so an adopter's tutorial text loads with the reader and never with
 * the hint that is mounted on every page.
 *
 * REPLACES, not adds: with an adopter library the stock tutorials are not
 * listed and their addresses answer "not found". The reader then also skips
 * the server's tutorial content (the backend does not know an adopter's
 * tutorials; a follow-up in ADR 1378); progress is still saved per tutorial id.
 */
import { TUTORIALS } from './registry.js';
import { ADOPTER_TUTORIALS_CONFIG, type AdopterTutorialsConfig } from './adopterTutorials.js';
import type { TutorialData } from './tutorialTypes.js';

type LibraryModule = { ADOPTER_TUTORIALS?: readonly TutorialData[] } | undefined;

/** The first package's library (by path), or null when none is declared. */
export function collectAdopterLibrary(modules: Readonly<Record<string, LibraryModule>>): readonly TutorialData[] | null {
  for (const path of Object.keys(modules).sort()) {
    const library = modules[path]?.ADOPTER_TUTORIALS;
    if (library) return library;
  }
  return null;
}

/** The library the reader shows, and whether it is the adopter's. */
export function resolveLibrary(
  config: AdopterTutorialsConfig | null,
  modules: Readonly<Record<string, LibraryModule>>,
  stock: readonly TutorialData[],
): { tutorials: readonly TutorialData[]; adopterOwned: boolean } {
  const adopter = config ? collectAdopterLibrary(modules) : null;
  return adopter ? { tutorials: adopter, adopterOwned: true } : { tutorials: stock, adopterOwned: false };
}

/**
 * What is wrong with a declaration, for the adopter's own test (the loaders
 * check nothing at runtime). Empty when sound: unique tutorial ids, and every
 * surface names a tutorial, a phase and step ids the library has.
 */
export function adopterTutorialsProblems(config: AdopterTutorialsConfig, library: readonly TutorialData[]): string[] {
  const problems: string[] = [];
  const byId = new Map<string, TutorialData>();
  for (const tut of library) {
    if (byId.has(tut.id)) problems.push(`duplicate tutorial id '${tut.id}'`);
    byId.set(tut.id, tut);
  }
  for (const [name, path] of [['indexPath', config.indexPath], ['readerPath', config.readerPath]] as const) {
    if (path !== undefined && (!path.startsWith('/') || path.endsWith('/'))) problems.push(`${name} '${path}' must start with '/' and not end with one`);
  }
  for (const s of config.surfaces ?? []) {
    const at = `surface '${s.path}'`;
    const tut = byId.get(s.tutorialId);
    if (!tut) { problems.push(`${at}: no tutorial '${s.tutorialId}'`); continue; }
    if (!s.title.trim()) problems.push(`${at}: empty title`);
    if (s.hash !== undefined && (!s.hash || s.hash.startsWith('#'))) problems.push(`${at}: hash must be the fragment without its '#'`);
    if (s.phase !== undefined && !tut.phases.some((ph) => ph.number === s.phase)) problems.push(`${at}: tutorial '${tut.id}' has no phase ${s.phase}`);
    const steps = new Set(tut.phases.flatMap((ph) => ph.steps.map((st) => st.id)));
    for (const id of s.stepIds ?? []) if (!steps.has(id)) problems.push(`${at}: tutorial '${tut.id}' has no step '${id}'`);
  }
  return problems;
}

/**
 * The tutorials the reader lists and opens, and whether they are an adopter's
 * (the reader then reads no server content). With no adopter declaration,
 * `tutorials` is the stock registry array itself.
 */
export const READER_LIBRARY: { tutorials: readonly TutorialData[]; adopterOwned: boolean } = resolveLibrary(
  ADOPTER_TUTORIALS_CONFIG,
  import.meta.glob<{ ADOPTER_TUTORIALS?: readonly TutorialData[] }>('/src/adopter/features/*/tutorialsLibrary.ts', { eager: true }),
  TUTORIALS,
);
