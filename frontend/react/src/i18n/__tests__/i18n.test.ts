/**
 * The i18n runtime layer: the `format.ts` Intl wrappers (locale grouping, currency,
 * MINOR-unit currency by the currency's own decimals — money), locale negotiation
 * (`locales.ts`: base-language fallback, RTL by base language), pseudo-localization's
 * interpolation-token guard, and the ADR 0329 / ADR 0490 catalog split (only `en`
 * eager; lazy pt-BR has exact key parity with en and real translations).
 *
 * Sabotage (wave 51 probes): a bare `/100`-style fixed decimal count, dropping the
 * base-language match, RTL on the full tag, an unguarded `{{token}}`, or a pt-BR key
 * removed/untranslated each red a case. NOT witnessed by design: `resolveLocale`'s
 * exact-tag branch — every supported locale has a unique base language, so the base
 * match returns the same answer (probe w51g1-i18n-exact-branch; a redundant product
 * branch, not a test gap).
 *
 * Re-graded (grade-tests w116): bytes and the pseudo string are exact literals
 * (a padding change or a '12 kB' now reds), and the ADR 0065 i18next init must
 * print nothing to the console (a vendor notice, as i18next 25 printed unless
 * `showSupportNotice: false`, reds the last case).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import {
  formatNumber, formatCurrency, formatCurrencyMinor, formatPercent, formatList,
  formatRelativeTime, formatBytes, getFormatLocale, setFormatLocale,
} from '../format.js';
import {
  advertisedFrom, choosableFrom, DEFAULT_LOCALE, detectLocale, directionFor, LOCALE_STORAGE_KEY, offeredFrom, resolveLocale, SUPPORTED_LOCALES,
} from '../locales.js';
import { pseudoLocalize } from '../pseudo.js';
import { resourcesByLocale, NAMESPACES, loadLocaleResources, lazyLocaleNamespaces, loadLocaleNamespace } from '../resources.js';

/**
 * A locale's FULL resources = its shell chunk + its deferred feature namespaces.
 * The locale follow-up to ADR 0490 split the latter out, so a test that wants
 * cross-locale key parity has to reassemble both halves — comparing a full `en`
 * against a shell-only locale would report every deferred namespace as missing,
 * which is a fact about chunking, not about translation coverage.
 */
async function fullLocale(locale: string): Promise<Record<string, Record<string, unknown>> | null> {
  const shell = await loadLocaleResources(locale);
  if (!shell) return null;
  const out: Record<string, Record<string, unknown>> = { ...shell };
  await Promise.all(
    lazyLocaleNamespaces(locale).map(async (ns) => {
      const messages = await loadLocaleNamespace(locale, ns);
      if (messages) out[ns] = messages;
    }),
  );
  return out;
}

describe('Intl formatting layer', () => {
  beforeEach(() => setFormatLocale('en-US'));

  it('tracks the active locale', () => {
    setFormatLocale('de-DE');
    expect(getFormatLocale()).toBe('de-DE');
  });
  it('groups numbers per locale', () => {
    setFormatLocale('en-US'); expect(formatNumber(1234567)).toBe('1,234,567');
    setFormatLocale('de-DE'); expect(formatNumber(1234567)).toBe('1.234.567');
  });
  it('localizes currency while keeping the amount', () => {
    setFormatLocale('en-US'); expect(formatCurrency(1234.5, 'USD')).toBe('$1,234.50');
  });
  it('formats MINOR-unit amounts with the currency’s own decimals (not a bare /100)', () => {
    setFormatLocale('en-US');
    expect(formatCurrencyMinor(123456, 'USD')).toBe('$1,234.56'); // 2 dp
    expect(formatCurrencyMinor(123456, 'JPY')).toBe('¥123,456');  // 0 dp — /100 would be 100x wrong
    // 3-dp currency (BHD): 123456 minor = 123.456
    expect(formatCurrencyMinor(123456, 'BHD')).toBe('BHD\u00a0123.456');
  });
  it('formats percent from a 0-1 ratio', () => {
    expect(formatPercent(0.42)).toBe('42%');
  });
  it('formats bytes + lists + relative time', () => {
    expect(formatBytes(2048)).toBe('2 kB'); // exact: a regex /2 kB/ also passed '12 kB'
    expect(formatList(['A', 'B', 'C'])).toBe('A, B, and C');
    const now = new Date('2026-06-18T12:00:00Z');
    expect(formatRelativeTime(new Date('2026-06-18T11:58:00Z'), now)).toBe('2 minutes ago');
  });
});

describe('locale negotiation', () => {
  it('declares supported locales with en as source-of-truth + default', () => {
    expect(SUPPORTED_LOCALES).toContain('en');
    expect(DEFAULT_LOCALE).toBe('en');
  });
  it('resolves exact + base-language, falling back to default', () => {
    expect(resolveLocale('en-US')).toBe('en');
    // fr/es are supported (promoted 2026-06-20) → base-language match, not fallback.
    expect(resolveLocale('fr-CA')).toBe('fr');
    expect(resolveLocale('es-MX')).toBe('es');
    // A genuinely unsupported language still falls back to the default.
    expect(resolveLocale('de-DE')).toBe('en');
    expect(resolveLocale(null)).toBe('en');
  });
  it('reports RTL direction', () => {
    expect(directionFor('en')).toBe('ltr');
    expect(directionFor('ar')).toBe('rtl');
    expect(directionFor('he-IL')).toBe('rtl');
  });
});

describe('pseudo-localization', () => {
  it('accents + preserves interpolation tokens', () => {
    const out = pseudoLocalize({ greeting: 'Hello {{name}}' }) as { greeting: string };
    // Computed by hand: 'Hello' accented letter by letter, the token verbatim,
    // then ceil(14 × 0.4) = 6 padding dots for the 14-character body.
    expect(out.greeting).toBe('⟦Ĥéļļó {{name}} ······⟧');
  });
});

describe('catalogs', () => {
  // ADR 0329 — only `en` is eager; every other locale (pt-BR included) loads
  // through the lazy per-locale path, so these tests exercise that loader.
  it('the en namespace list (eager + test-preloaded) covers the catalog; pt-BR is lazy-only', () => {
    // 132 namespaces MEASURED 2026-10-16 (e3c2492be) — the floor is the truth, not 40.
    // 128 after KickTodo's four namespaces left (ADR 1031 P3).
    // CAUTION (grade-tests w116, TST-OAF-1): this counts more than the EAGER set.
    // `NAMESPACES` is the array passed to i18next as `ns`, and i18next pushes every
    // namespace that `src/test/i18n-setup.ts` preloads into that same array, so in
    // this suite it holds eager + lazy (inferred: the tree has 35 eager catalogs at
    // 63e4c73654, so 128 is reachable no other way). The eager/lazy split itself is
    // pinned by namespaceSplit.test.ts, not here.
    // Owner decision TST-OAF-1 (2026-11-18): keep this as an eager + preloaded count
    // (no new product export) and say so in the title; the floor is MEASURED below.
    // MEASURED 130 at 0ca7f76944 (a run of this case, not a file count). A namespace
    // removed on purpose lowers it in the same PR.
    expect(NAMESPACES.length).toBeGreaterThanOrEqual(130);
    expect(Object.keys(resourcesByLocale)).toEqual(['en']);
  });
  it('lazy pt-BR has exact key parity with en in every namespace (no fallback leak)', async () => {
    const en = resourcesByLocale.en;
    if (!en) throw new Error('the eager en catalog is missing');
    const pt = await fullLocale('pt-BR');
    expect(pt).not.toBeNull();
    for (const [ns, messages] of Object.entries(en)) {
      expect(Object.keys(pt![ns] ?? {}).sort(), `namespace '${ns}' parity`)
        .toEqual(Object.keys(messages).sort());
    }
  });
  it('lazy pt-BR actually translates the shared vocabulary (not copied)', async () => {
    const pt = await fullLocale('pt-BR');
    const ptCommon = pt!.common as Record<string, string>;
    expect(ptCommon.save).toBe('Salvar');
    expect(ptCommon.cancel).toBe('Cancelar');
  });
});

describe('i18next init', () => {
  // i18next 25 logged a Locize sponsorship notice on init unless told not to;
  // 26 removed it. A white-label public site must not print a third party's ad
  // in its console, so a fresh init must stay silent whatever the version.
  it('prints no vendor notice on init', async () => {
    const { createInstance } = await import('i18next');
    // i18next 25 printed the notice once per process and then set this flag, so
    // an earlier init in this file would hide it. Clear it to test a first init.
    delete (globalThis as Record<string, unknown>).__i18next_supportNoticeShown;
    const printed: string[] = [];
    const record = (...a: unknown[]): void => { printed.push(a.map(String).join(' ')); };
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(record),
      vi.spyOn(console, 'info').mockImplementation(record),
      vi.spyOn(console, 'warn').mockImplementation(record),
    ];
    try {
      await createInstance().init({ lng: 'en', resources: { en: { translation: {} } } });
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(printed.filter((line) => /locize|support/i.test(line))).toEqual([]);
  });
});

// Issue 5887 — a build may offer fewer languages than it ships (contributed by CasaVoga).
const EN = ['en'] as const;
const browser = (language: string): void => { vi.stubGlobal('navigator', { ...navigator, language }); };
afterEach(() => { vi.unstubAllGlobals(); localStorage.removeItem(LOCALE_STORAGE_KEY); });

describe('ADR 0065 — the advertised set, from the build value', () => {
  it('is every supported locale when the build sets nothing', () => {
    expect(advertisedFrom(undefined)).toEqual(SUPPORTED_LOCALES);
    expect(advertisedFrom('')).toEqual(SUPPORTED_LOCALES);
    expect(advertisedFrom(' , ')).toEqual(SUPPORTED_LOCALES);
  });
  it('narrows to the named locales, always with the default, in the supported order', () => {
    expect(advertisedFrom('en')).toEqual(['en']);
    expect(advertisedFrom('es, FR')).toEqual(['en', 'fr', 'es']);
    expect(advertisedFrom('pt-br')).toEqual(['en', 'pt-BR']);
  });
  it('ignores a name that is not a supported locale, so a typo never widens the set', () => {
    expect(advertisedFrom('english')).toEqual(['en']);
    expect(advertisedFrom('de,es')).toEqual(['en', 'es']);
  });
  it('leaves the supported set as it was: the catalogs stay loadable', () => {
    expect(SUPPORTED_LOCALES).toEqual(['en', 'pt-BR', 'fr', 'es']);
  });
});

describe('ADR 0065 — negotiation with the narrowed set', () => {
  it('a Spanish, French or Portuguese browser gets English when only English is advertised', () => {
    for (const language of ['es-ES', 'es', 'fr-FR', 'pt-BR', 'pt-PT']) {
      browser(language);
      expect(detectLocale(EN, EN), language).toBe('en');
    }
  });
  it('and gets its own language when the build advertises it', () => {
    browser('es-MX');
    expect(detectLocale(SUPPORTED_LOCALES, SUPPORTED_LOCALES)).toBe('es');
    browser('fr-CA');
    expect(detectLocale(advertisedFrom('en,fr'), advertisedFrom('en,fr'))).toBe('fr');
  });
  it('a stored choice of a locale that is no longer offered falls back to English, without an error, and is kept', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'es');
    browser('es-ES');
    expect(() => detectLocale(EN, EN)).not.toThrow();
    expect(detectLocale(EN, EN)).toBe('en');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('es');
    localStorage.setItem(LOCALE_STORAGE_KEY, 'not-a-locale');
    expect(detectLocale(EN, EN)).toBe('en');
  });
  it('resolving a choice outside the offered set gives the default', () => {
    expect(resolveLocale('es', EN)).toBe('en');
    expect(resolveLocale('fr-CA', ['en', 'fr'])).toBe('fr');
    expect(resolveLocale('es')).toBe('es');
  });
});

describe('ADR 0065 — preview still offers every supported locale', () => {
  it('lists them all under preview, and only the advertised ones without it', () => {
    expect(offeredFrom(EN, true)).toEqual(SUPPORTED_LOCALES);
    expect(offeredFrom(EN, false)).toEqual(['en']);
  });
  it('honours a reviewer\'s stored choice under preview, but the browser\'s language still does not pick an unadvertised locale', () => {
    const all = offeredFrom(EN, true);
    browser('es-ES');
    expect(detectLocale(EN, all)).toBe('en');
    localStorage.setItem(LOCALE_STORAGE_KEY, 'es');
    expect(detectLocale(EN, all)).toBe('es');
  });
});

describe('ADR 0065 — choose-only locales', () => {
  it('parses the build value: none when unset, unknown names ignored, supported order kept', () => {
    expect(choosableFrom(undefined)).toEqual([]);
    expect(choosableFrom('')).toEqual([]);
    expect(choosableFrom('es, xx, PT-br')).toEqual(['pt-BR', 'es']);
  });
  it('adds them to what a person may choose, never to what the browser picks', () => {
    const offeredNow = offeredFrom(EN, false, ['pt-BR', 'fr', 'es']);
    expect(offeredNow).toEqual(['en', 'pt-BR', 'fr', 'es']);
    browser('fr-FR');
    expect(detectLocale(EN, offeredNow)).toBe('en');
    localStorage.setItem(LOCALE_STORAGE_KEY, 'fr');
    expect(detectLocale(EN, offeredNow)).toBe('fr');
  });
});

describe('ADR 0065 — a build that advertises English only', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });
  it('hides the switcher; adding choose-only languages brings it back', async () => {
    const count = async (): Promise<number> => { vi.resetModules(); return (await import('../LanguageSwitcher.js')).localeOptionCount(); };
    vi.stubEnv('DEV', false); // dev lists every language, as `?preview=1` does
    expect(await count()).toBe(SUPPORTED_LOCALES.length);
    vi.stubEnv('VITE_OPENWOP_ADVERTISED_LOCALES', 'en');
    expect(await count()).toBe(1);
    vi.stubEnv('VITE_OPENWOP_CHOOSABLE_LOCALES', 'es,fr');
    expect(await count()).toBe(3);
  });
});
