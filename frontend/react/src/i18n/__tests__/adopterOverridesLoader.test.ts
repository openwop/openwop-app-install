/**
 * ADR 1107 P4 (ADR 1236 PR 8, #5788) — the per-load merge in `resources.ts`.
 *
 * The stock tree ships no override file, so without this file nothing would show
 * that `resources.ts` applies overrides at all four places a catalog is produced.
 * The override set is replaced by `vi.mock` (the module's real functions are
 * kept), the build constant `__ADOPTER_WORDING__` is switched on, and each
 * path is read back through `t()`:
 *   - the eager `en` bundle (`nav`),
 *   - a lazy `en` feature namespace (`projects`, `loadEnNamespace`),
 *   - a lazy locale's shell chunk (`fr` `nav`, `loadLocaleResources`),
 *   - a lazy locale's deferred namespace (`fr` `settings`, `loadLocaleNamespace`).
 *
 * Sabotage that turns this red: delete `if (WORDING) withOverrides('en', en.resources);`
 * in `resources.ts` (the eager case reads the stock hint), or make the lazy-locale
 * shell return `build(loaded).resources` unconditionally (the `fr` shell case does).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createInstance, type Resource } from 'i18next';

vi.mock('../adopterOverrides.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../adopterOverrides.js')>();
  return {
    ...real,
    ADOPTER_WORDING_OVERRIDES: real.collectAdopterOverrides({
      '/src/adopter/i18n/overrides/en.ts': {
        overrides: {
          nav: { projectsHint: 'Jobs, boards and notes' },
          projects: { listLede: 'Jobs: each one owns a board, notes and its workflows.' },
        },
      },
      '/src/adopter/i18n/overrides/fr.ts': {
        overrides: {
          nav: { projectsHint: 'Chantiers et tableaux' },
          settings: { adminLede: 'Gérez ce compte.' },
        },
      },
    }),
  };
});

/**
 * The test setup has already loaded `resources.ts` (through `src/test/i18n-setup.ts`)
 * with the build constant off and the real, empty override set. So: switch the
 * constant on (in the app build `vite.config.ts` defines it), drop the module
 * cache, and load a fresh copy that sees both the constant and the mock above.
 */
let res: typeof import('../resources.js');
beforeAll(async () => {
  vi.stubGlobal('__ADOPTER_WORDING__', true);
  vi.resetModules();
  res = await import('../resources.js');
});
afterAll(() => { vi.unstubAllGlobals(); });

/** An i18next instance over the given catalogs, so each case reads its copy through `t()`. */
async function tOver(resources: Resource, lng: string): Promise<(key: string) => string> {
  const i18n = createInstance();
  await i18n.init({ resources, lng, fallbackLng: 'en', interpolation: { escapeValue: false } });
  return (key) => i18n.t(key);
}

describe('resources.ts merges adopter wording as each catalog loads', () => {
  it('the eager en bundle', async () => {
    const nav = res.enResources.nav;
    if (!nav) throw new Error('the stock nav catalog did not load');
    const t = await tOver({ en: { nav } }, 'en');
    expect(t('nav:projectsHint')).toBe('Jobs, boards and notes');
  });

  it('a lazy en namespace, leaving the keys the adopter did not name', async () => {
    const projects = await res.loadEnNamespace('projects');
    if (!projects) throw new Error('the stock projects catalog did not load');
    const t = await tOver({ en: { projects } }, 'en');
    expect(t('projects:listLede')).toBe('Jobs: each one owns a board, notes and its workflows.');
    expect(t('projects:listTitle')).toBe('Projects');
  });

  it("a lazy locale's shell chunk", async () => {
    const nav = (await res.loadLocaleResources('fr'))?.nav;
    if (!nav) throw new Error('the stock fr nav catalog did not load');
    const t = await tOver({ fr: { nav } }, 'fr');
    expect(t('nav:projectsHint')).toBe('Chantiers et tableaux');
  });

  it("a lazy locale's deferred namespace", async () => {
    const settings = await res.loadLocaleNamespace('fr', 'settings');
    if (!settings) throw new Error('the stock fr settings catalog did not load');
    const t = await tOver({ fr: { settings } }, 'fr');
    expect(t('settings:adminLede')).toBe('Gérez ce compte.');
  });
});
