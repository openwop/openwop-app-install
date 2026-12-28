/**
 * ADR 1107 P4 (ADR 1236 PR 8, #5788) — adopter wording reaches `t()`, and its
 * absence changes nothing.
 *
 * An adopter could rename a menu entry but not the page under it: `/projects`
 * kept "Work containers — …" and the Admin overview kept "Operate, govern, and
 * configure …". The seam is `src/adopter/i18n/overrides/<locale>.ts`, collected by
 * `collectAdopterOverrides` and merged by `applyAdopterOverrides` as each catalog
 * loads (`resources.ts`). These cases drive the REAL stock catalogs through an
 * i18next instance and assert the copy through `t()`; the build-time rules (key
 * exists, placeholders match, `auth`/`consent` refused) are pinned by
 * `scripts/__tests__/adopterWordingGate.test.ts`.
 *
 * Sabotage that turns this red: make `applyAdopterOverrides` return `messages`
 * unconditionally (the override cases read the stock text), or return
 * `{ ...messages, ...own }` without the early return (the stock catalog is no
 * longer the same object and the no-override case reds).
 */
import { describe, it, expect } from 'vitest';
import { createInstance, type Resource } from 'i18next';
import { messages as projectsEn } from '../../features/projects/i18n/en.js';
import { messages as settingsEn } from '../../settings/i18n/en.js';
import { messages as settingsFr } from '../../settings/i18n/fr.js';
import { messages as commonEn } from '../locales/en/common.js';
import {
  ADOPTER_WORDING_OVERRIDES,
  applyAdopterOverrides,
  collectAdopterOverrides,
  type WordingOverrides,
} from '../adopterOverrides.js';
import { enResources, loadEnNamespace, loadLocaleNamespace, loadLocaleResources } from '../resources.js';
import { SUPPORTED_LOCALES } from '../locales.js';

const PATH = (locale: string): string => `/src/adopter/i18n/overrides/${locale}.ts`;

/** An i18next instance over the given stock catalogs with `all` applied, as resources.ts does. */
async function tFor(
  all: Readonly<Record<string, WordingOverrides>>,
  stock: Record<string, Record<string, Record<string, unknown>>>,
): Promise<(key: string, opts?: Record<string, unknown>) => string> {
  const resources: Resource = {};
  for (const [locale, byNs] of Object.entries(stock)) {
    const merged: Record<string, Record<string, unknown>> = {};
    for (const [ns, messages] of Object.entries(byNs)) merged[ns] = applyAdopterOverrides(all, locale, ns, messages);
    resources[locale] = merged;
  }
  const i18n = createInstance();
  await i18n.init({ resources, lng: Object.keys(stock)[0] ?? 'en', fallbackLng: 'en', interpolation: { escapeValue: false } });
  return (key, opts) => i18n.t(key, opts ?? {});
}

describe('adopter wording overrides (ADR 1107 D3)', () => {
  it('rewords the /projects lede and the Admin overview lede through t()', async () => {
    const all = collectAdopterOverrides({
      [PATH('en')]: {
        overrides: {
          projects: { listLede: 'Jobs: each one owns a board, notes and its workflows.' },
          settings: { adminLede: 'Run this company account.' },
        },
      },
    });
    const t = await tFor(all, { en: { projects: { ...projectsEn }, settings: { ...settingsEn } } });
    expect(t('projects:listLede')).toBe('Jobs: each one owns a board, notes and its workflows.');
    expect(t('settings:adminLede')).toBe('Run this company account.');
    // Only the named keys move.
    expect(t('projects:listTitle')).toBe(projectsEn.listTitle);
    expect(t('settings:adminLede')).not.toBe(settingsEn.adminLede);
  });

  it('interpolates the stock placeholders into the adopter text', async () => {
    const all = collectAdopterOverrides({
      [PATH('en')]: { overrides: { projects: { projectCreated: 'Job {{name}} is ready.', agentCount_one: '{{count}} helper' } } },
    });
    const t = await tFor(all, { en: { projects: { ...projectsEn } } });
    expect(t('projects:projectCreated', { name: 'Kitchen' })).toBe('Job Kitchen is ready.');
    expect(t('projects:agentCount', { count: 1 })).toBe('1 helper');
    expect(t('projects:agentCount', { count: 2 })).toBe(projectsEn.agentCount_other.replace('{{count}}', '2'));
  });

  it('applies an override only to its own locale', async () => {
    const all = collectAdopterOverrides({ [PATH('fr')]: { overrides: { settings: { adminLede: 'Gérez ce compte.' } } } });
    const tFr = await tFor(all, { fr: { settings: { ...settingsFr } }, en: { settings: { ...settingsEn } } });
    expect(tFr('settings:adminLede')).toBe('Gérez ce compte.');
    const tEn = await tFor(all, { en: { settings: { ...settingsEn } } });
    expect(tEn('settings:adminLede')).toBe(settingsEn.adminLede);
  });

  it('refuses the auth and consent namespaces at load as well as at build', () => {
    expect(() => collectAdopterOverrides({ [PATH('en')]: { overrides: { auth: { signInFailed: 'x {{code}}' } } } }))
      .toThrow("the 'auth' namespace cannot be overridden");
    expect(() => collectAdopterOverrides({ [PATH('en')]: { overrides: { consent: { title: 'x' } } } }))
      .toThrow("the 'consent' namespace cannot be overridden");
  });

  it('refuses a file without an overrides object, and a non-string value', () => {
    expect(() => collectAdopterOverrides({ [PATH('en')]: { messages: {} } })).toThrow("must export an 'overrides' object");
    expect(() => collectAdopterOverrides({ [PATH('en')]: { overrides: { projects: { listLede: 3 } } } })).toThrow('value must be a string');
  });
});

// #7257 — these cases used to assert that the tree ships NO override, so an
// adopter that uses the seam failed them and had to skip them. They now read
// what the tree ships: a stock tree has no override file and collects nothing;
// an adopter tree's every override is checked against the real catalogs.
const OVERRIDE_FILES = Object.keys(import.meta.glob('/src/adopter/i18n/overrides/*.ts'));

/** The real catalog for a namespace, from the app's own loaders: the eager
 *  shell first, then the lazy feature chunk. */
async function realNamespace(locale: string, ns: string): Promise<Record<string, unknown> | null> {
  if (locale === 'en') return enResources[ns] ?? await loadEnNamespace(ns);
  return (await loadLocaleResources(locale))?.[ns] ?? await loadLocaleNamespace(locale, ns);
}

describe('the override files this tree ships', () => {
  it('collects only from the files present: none in the stock tree', () => {
    const fileLocales = OVERRIDE_FILES.map((f) => f.replace(/^.*\/([^/]+)\.ts$/, '$1'));
    expect(Object.keys(ADOPTER_WORDING_OVERRIDES).filter((l) => !fileLocales.includes(l))).toEqual([]);
    if (OVERRIDE_FILES.length === 0) expect(ADOPTER_WORDING_OVERRIDES).toEqual({});
  });

  it('every shipped override names a real key and reaches the merged catalog; an en override exists in every locale', async () => {
    const problems: string[] = [];
    for (const [locale, byNs] of Object.entries(ADOPTER_WORDING_OVERRIDES)) {
      for (const [ns, keys] of Object.entries(byNs)) {
        const real = await realNamespace(locale, ns);
        // The loaders apply the overrides only in a build that defines
        // `__ADOPTER_WORDING__`; applying them here is the same merge, and a no-op when already applied.
        const merged = real ? applyAdopterOverrides(ADOPTER_WORDING_OVERRIDES, locale, ns, real) : null;
        for (const [key, text] of Object.entries(keys)) {
          if (!real || !(key in real)) problems.push(`${locale}/${ns}.${key}: no such key in the catalog`);
          else if (merged?.[key] !== text) problems.push(`${locale}/${ns}.${key}: the merged catalog does not carry the override`);
          // A string reworded in the source locale must be reworded for every
          // reader, or the other locales keep the stock wording. (An override in
          // one other locale alone is fine: it corrects that translation.)
          if (locale !== 'en') continue;
          for (const other of SUPPORTED_LOCALES) {
            if (typeof ADOPTER_WORDING_OVERRIDES[other]?.[ns]?.[key] !== 'string') problems.push(`${other}/${ns}.${key}: overridden in en but not here`);
          }
        }
      }
    }
    expect([...new Set(problems)]).toEqual([]);
  });
});

describe('no overrides means no change', () => {

  it('keeps every stock catalog object as-is', async () => {
    const stock = { ...projectsEn };
    expect(applyAdopterOverrides({}, 'en', 'projects', stock)).toBe(stock);
    // A locale with overrides for OTHER namespaces leaves this one alone too.
    const other = collectAdopterOverrides({ [PATH('en')]: { overrides: { settings: { adminLede: 'x' } } } });
    expect(applyAdopterOverrides(other, 'en', 'projects', stock)).toBe(stock);
    // The real loader: the eager `common` bundle and a lazy feature namespace are
    // the stock catalogs themselves, so every string is unchanged.
    // (An adopter tree that rewords one of these two namespaces gets a copy.)
    if (!ADOPTER_WORDING_OVERRIDES.en?.common) expect(enResources.common).toBe(commonEn);
    if (!ADOPTER_WORDING_OVERRIDES.en?.projects) expect(await loadEnNamespace('projects')).toBe(projectsEn);
  });

  it('renders the stock copy through t()', async () => {
    const t = await tFor(ADOPTER_WORDING_OVERRIDES, { en: { projects: { ...projectsEn }, settings: { ...settingsEn } } });
    // The stock sentence, unless THIS tree rewords that very key.
    const own = ADOPTER_WORDING_OVERRIDES.en;
    expect(t('projects:listLede')).toBe(own?.projects?.listLede ?? 'Work containers — each project owns a board, memory, and assigned workflows.');
    expect(t('settings:adminLede')).toBe(own?.settings?.adminLede ?? 'Operate, govern, and configure this workspace and its deployment.');
  });
});
