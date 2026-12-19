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
import { enResources, loadEnNamespace } from '../resources.js';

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
      [PATH('en')]: { overrides: { projects: { projectCreated: 'Job {{name}} is ready.', workflowCount_one: '{{count}} routine' } } },
    });
    const t = await tFor(all, { en: { projects: { ...projectsEn } } });
    expect(t('projects:projectCreated', { name: 'Kitchen' })).toBe('Job Kitchen is ready.');
    expect(t('projects:workflowCount', { count: 1 })).toBe('1 routine');
    expect(t('projects:workflowCount', { count: 2 })).toBe(projectsEn.workflowCount_other.replace('{{count}}', '2'));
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

describe('no overrides means no change (the stock tree)', () => {
  it('ships no override file, so the collected set is empty', () => {
    expect(ADOPTER_WORDING_OVERRIDES).toEqual({});
  });

  it('keeps every stock catalog object as-is', async () => {
    const stock = { ...projectsEn };
    expect(applyAdopterOverrides({}, 'en', 'projects', stock)).toBe(stock);
    // A locale with overrides for OTHER namespaces leaves this one alone too.
    const other = collectAdopterOverrides({ [PATH('en')]: { overrides: { settings: { adminLede: 'x' } } } });
    expect(applyAdopterOverrides(other, 'en', 'projects', stock)).toBe(stock);
    // The real loader: the eager `common` bundle and a lazy feature namespace are
    // the stock catalogs themselves, so every string is unchanged.
    expect(enResources.common).toBe(commonEn);
    expect(await loadEnNamespace('projects')).toBe(projectsEn);
  });

  it('renders the stock copy through t()', async () => {
    const t = await tFor(ADOPTER_WORDING_OVERRIDES, { en: { projects: { ...projectsEn }, settings: { ...settingsEn } } });
    expect(t('projects:listLede')).toBe('Work containers — each project owns a board, memory, and assigned workflows.');
    expect(t('settings:adminLede')).toBe('Operate, govern, and configure this workspace and its deployment.');
  });
});
