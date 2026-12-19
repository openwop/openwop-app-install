/**
 * Shared-chunk headroom (2026-10-26) — the `workforces` and `settings` AREA catalogs
 * left the eager `en` bundle and now load through the ADR 0490 namespace backend.
 *
 * The suite's setup preloads every lazy namespace (src/test/i18n-setup.ts), so a copy
 * assertion in a page test cannot show the lazy path works. This file drops the
 * preloaded bundle and proves through `t()` that the real backend delivers the copy.
 * (The eager exclusion itself is pinned by namespaceSplit.test.ts and measured by the
 * bundle budget; the runtime namespace lists cannot show it, because i18next adds
 * every loaded namespace to them.)
 *
 * Sabotage: dropping either glob from the lazy loader list in resources.ts reds the
 * matching case (the backend then resolves empty and the raw key comes back).
 */
import { describe, it, expect } from 'vitest';
import i18n from '../index.js';
import { LAZY_EN_NAMESPACES, isLazyLocaleNamespace, lazyLocaleNamespaces, loadLocaleResources } from '../resources.js';

const CASES = [
  { ns: 'workforces', key: 'galleryTitle', copy: 'Your AI workforces' },
  { ns: 'settings', key: 'auditRetry', copy: 'Try again' },
  // 2026-12-08 — the `chat` area catalog split by surface (namespaceSplit.test.ts pins the readers).
  { ns: 'chatChannels', key: 'createChannelTitle', copy: 'New channel' },
  { ns: 'chatVoice', key: 'voiceRtOnbGetKey', copy: 'Get a key' },
  { ns: 'chatLibrary', key: 'libraryEyebrow', copy: 'LIBRARY' },
] as const;

describe('lazy route-only area catalogs', () => {
  for (const { ns, key, copy } of CASES) {
    it(`\`${ns}\` is deferred and its copy arrives through the namespace backend`, async () => {
      expect(LAZY_EN_NAMESPACES).toContain(ns);

      i18n.removeResourceBundle('en', ns);
      expect(i18n.t(`${ns}:${key}`, { lng: 'en' })).toBe(key);

      await i18n.reloadResources('en', [ns]);
      expect(i18n.t(`${ns}:${key}`, { lng: 'en' })).toBe(copy);
    });
  }
});

// 2026-11-30 — the same areas are deferred for the lazy LOCALES (they had kept
// `i18n-fr` at the 150 kB chunk ceiling). The shell load must no longer carry them,
// and the namespace backend must deliver them, or a French settings page paints English.
// Sabotage: dropping an area from LAZY_AREA_NAMESPACES puts it back in the shell load
// (first assertion reds); routing it to neither partition reds the copy assertion.
const LOCALE_CASES = [
  { ns: 'workforces', key: 'galleryTitle', copy: 'Vos effectifs d’IA' },
  { ns: 'settings', key: 'auditRetry', copy: 'Réessayer' },
  { ns: 'chatChannels', key: 'createChannelTitle', copy: 'Nouveau canal' },
  { ns: 'chatVoice', key: 'voiceRtOnbGetKey', copy: 'Obtenir une clé' },
  { ns: 'chatLibrary', key: 'libraryEyebrow', copy: 'BIBLIOTHÈQUE' },
] as const;

describe('lazy route-only area catalogs — lazy locales', () => {
  for (const { ns, key, copy } of LOCALE_CASES) {
    it(`fr \`${ns}\` leaves the locale shell load and arrives through the namespace backend`, async () => {
      expect(isLazyLocaleNamespace('fr', ns)).toBe(true);
      expect(lazyLocaleNamespaces('fr')).toContain(ns);
      const shell = await loadLocaleResources('fr');
      expect(shell?.[ns]).toBeUndefined();
      expect(shell?.common, 'the shell load still carries the shell').toBeTruthy();

      i18n.removeResourceBundle('fr', ns);
      await i18n.reloadResources('fr', [ns]);
      expect(i18n.t(`${ns}:${key}`, { lng: 'fr' })).toBe(copy);
    });
  }
});
