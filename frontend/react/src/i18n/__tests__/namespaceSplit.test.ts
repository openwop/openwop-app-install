/**
 * ADR 0490 — the guard for the eager/lazy `en` namespace split.
 *
 * The split is safe because of two MEASURED facts, not because of an argument.
 * If either stops holding, a feature renders raw keys for real users, so both
 * are pinned here:
 *
 *   1. No feature component uses another feature's namespace. A lazy catalog is
 *      therefore only ever needed by its own (already lazy) page.
 *   2. Every namespace rendered by NON-feature code — the shell, which paints
 *      before any route resolves — is either an area namespace (eager by the
 *      `/src/*​/i18n/en.ts` glob) or is named in `SHELL_FEATURE_NAMESPACES`.
 *
 * It also pins the two hand-maintained lists to each other: `resources.ts` and
 * `vite.config.ts` both name the shell-rendered feature namespaces, and a
 * mismatch would put a catalog in the lazy chunk while the loader thought it
 * was eager.
 *
 * NSSPLIT-BORROW-1 (wave 51) — fact 1 is FALSE at HEAD, and case 1 cannot see it:
 * `namespacesIn` reads only `useTranslation('ns')`. MEASURED 2026-10-16 (e3c2492be),
 * five cross-feature borrows in the forms it is blind to:
 *   - features/publishing/PublishingPage.tsx:60  `useTranslation(['publishing', 'cms'])`
 *   - features/publishing/PublishingPage.tsx:96  `t('cms:frontPageScope')`
 *   - features/marketplace/BundleShopPage.tsx:97 `useTranslation(['marketplace', 'billing'])`
 *   - features/cms/SectionRenderer.tsx:181-199   `i18n.t('site:heroVignette…')` (no `site` hook)
 *   - features/profiles/ProfilePage.tsx:749-752  `t('twin:toggleReadFailed…')` under `useTranslation('profiles')`
 * The array-hook forms suspend and load through `lazyNsBackend` (BundleShopPage's is the
 * BILLUX-1 fix, UX-ASSESSMENT.md:17838), and PublishingPage's `t('cms:…')` rides its own
 * array hook, so those three sites are safe and NOT pinned. A bare `t('ns:key')` /
 * `i18n.t('ns:key')` does NOT trigger a load, so the two bare sites (SectionRenderer
 * `site`, ProfilePage `twin`, :749-752) likely render raw keys. Pinned as an `it.fails`
 * below; case 1 is left exactly as it was. The fix PR for NSSPLIT-BORROW-1 flips the
 * `it.fails` to `it`.
 *
 * CORRECTED 2026-11-11 (grade-tests w106): ONE pair is left. SectionRenderer was fixed in
 * e23a6663d (2026-11-02) by binding `useTranslation(SITE_NS)` with
 * `SITE_NS = ['cms', 'site']`, a same-file constant `hookLoadedIn` could not read, so the
 * fixed file stayed in the offender list and the `it.fails` kept failing on it. The
 * scanner now resolves that form; MEASURED at 3bcc187f9 the only offender is
 * `features/profiles/ProfilePage.tsx:twin` (its `twin:` keys render in the toggle-failed
 * and loading branches, where `ProfileTwinGrantsTab`, which would load `twin`, is not
 * mounted). Fix-probe: add `'twin'` to ProfilePage's hook and the `it.fails` reds.
 *
 * CORRECTED 2026-11-19 (grade-tests w121): the pin is gone. #5775 (493157aeb8) fixed
 * the last pair by loading `['profiles', 'twin']` in ProfilePage, and flipped the
 * `it.fails` to a plain `it`, so the "Pinned as an `it.fails`" and "Fix-probe" lines
 * above describe history. NSSPLIT-BORROW-1 is now a live guard: re-binding ProfilePage
 * to `useTranslation('profiles')` turns it red. Because it now passes on an empty
 * offender list, it also asserts that its scanner SAW cross-feature bare reads before
 * the loaded-namespace filter (MEASURED 4 at 5ce02af8f6: cms/SectionRenderer:site,
 * marketplace/BundleShopPage:billing, profiles/ProfilePage:twin,
 * publishing/PublishingPage:cms, all loaded by their own hooks), so a broken scanner
 * regex cannot pass it on nothing.
 *
 * Sabotage (wave 51 probes): a cross-feature `useTranslation`, a shell file using a lazy
 * feature namespace, a second `featureToggles` user, a suspending `assistantAction`
 * hook, or a drift in any of the three shell-namespace lists each red one case. Wave 106
 * adds, for the `workforces`/`settings` case: a reader outside the area (literal or
 * constant hook), a static import of the area, and either list dropping `settings`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

const SRC = join(process.cwd(), 'src');
const FEATURES = join(SRC, 'features');

const featureDirs = (): string[] =>
  readdirSync(FEATURES).filter((d) => statSync(join(FEATURES, d)).isDirectory());

/** Every .ts/.tsx under `dir`, skipping tests and catalogs. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (entry === '__tests__' || entry === 'i18n') continue;
      out.push(...sourceFiles(p));
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      out.push(p);
    }
  }
  return out;
}

const namespacesIn = (file: string): string[] =>
  [...readFileSync(file, 'utf8').matchAll(/useTranslation\('([a-z0-9-]+)'\)/g)].map((m) => m[1]!);

/**
 * Namespaces a file LOADS through its own `useTranslation(...)` hook: the string form,
 * the array form, and a hook given a same-file constant (`const SITE_NS = ['cms', 'site']
 * as const; useTranslation(SITE_NS)`). The constant form is how `features/cms/
 * SectionRenderer.tsx` fixed its `site` borrow (e23a6663d, 2026-11-02); a scanner blind
 * to it kept that FIXED file in the NSSPLIT-BORROW-1 offender list, so fixing the one
 * real offender left could never have flipped the `it.fails` below.
 */
function hookLoadedIn(src: string): Set<string> {
  const out = new Set<string>();
  const addQuoted = (list: string): void => {
    for (const n of list.matchAll(/['"]([a-z0-9-]+)['"]/g)) out.add(n[1]!);
  };
  for (const m of src.matchAll(/useTranslation\(\s*\[([^\]]*)\]/g)) addQuoted(m[1] ?? '');
  for (const m of src.matchAll(/useTranslation\(\s*['"]([a-z0-9-]+)['"]/g)) out.add(m[1]!);
  for (const m of src.matchAll(/useTranslation\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g)) {
    const decl = src.match(new RegExp(`\\bconst\\s+${m[1]!.replace(/\$/g, '\\$')}\\s*(?::[^=]+)?=\\s*(\\[[^\\]]*\\]|['"][a-z0-9-]+['"])`));
    if (decl) addQuoted(decl[1]!);
  }
  return out;
}

/** Every namespace a source text reads in a bare `t('ns:key')` / `i18n.t('ns:key')` or an
 *  `{ ns: … }` option, loaded or not (the unfiltered half of `bareBorrowsIn`). */
function bareRefsIn(src: string): string[] {
  const out = new Set<string>();
  for (const m of src.matchAll(/\bt\(\s*['"`]([a-z0-9-]+):/g)) out.add(m[1]!);
  for (const m of src.matchAll(/\bns:\s*\[?\s*['"]([a-z0-9-]+)['"]/g)) out.add(m[1]!);
  return [...out];
}
/** Namespaces a file reads WITHOUT loading them: a bare `t('ns:key')` / `i18n.t('ns:key')`
 *  or an `{ ns: … }` option, for a namespace its own hook does not name. A bare reference
 *  does not trigger `lazyNsBackend`, so a lazy namespace read this way paints raw keys. */
function bareBorrowsIn(file: string): string[] {
  const src = readFileSync(file, 'utf8');
  const loaded = hookLoadedIn(src);
  return bareRefsIn(src).filter((ns) => !loaded.has(ns));
}

/** The shell-rendered feature namespaces, read from the module that owns them. */
const shellFeatureNamespaces = (): string[] => {
  const src = readFileSync(join(SRC, 'i18n', 'resources.ts'), 'utf8');
  // Bounded by the Set literal itself. The old end anchor (`const isLazyFeatureCatalog`)
  // no longer exists, so the slice ran to EOF and any later `'x',` line would have been
  // read as a shell namespace.
  const start = src.indexOf('const SHELL_FEATURE_NAMESPACES');
  const end = src.indexOf(']);', start);
  expect(start, 'SHELL_FEATURE_NAMESPACES declaration moved').toBeGreaterThan(-1);
  expect(end, 'SHELL_FEATURE_NAMESPACES literal is not closed').toBeGreaterThan(start);
  const block = src.slice(start, end);
  return [...block.matchAll(/^\s*'([a-z0-9-]+)',$/gm)].map((m) => m[1]!);
};

describe('ADR 0490 — the eager/lazy namespace split stays safe', () => {
  it('no feature component uses ANOTHER feature’s namespace', () => {
    const feats = new Set(featureDirs());
    const offenders: string[] = [];
    for (const feat of feats) {
      for (const file of sourceFiles(join(FEATURES, feat))) {
        for (const ns of namespacesIn(file)) {
          if (ns !== feat && feats.has(ns)) offenders.push(`${file.slice(SRC.length + 1)} uses '${ns}'`);
        }
      }
    }
    // If this fails: that namespace is lazy and will render RAW KEYS in the
    // borrowing feature. Either add it to SHELL_FEATURE_NAMESPACES (and the
    // vite list), or stop borrowing it.
    expect(offenders).toEqual([]);
  });

  // NSSPLIT-BORROW-1 — the raw-key half of case 1's claim, with a scanner that sees the
  // BARE borrow forms case 1 is blind to. Flipped from `it.fails` to `it` by #5775, which
  // fixed the last `file:ns` pair (profiles/ProfilePage:twin; cms/SectionRenderer:site
  // was fixed earlier, see the header). An array hook that LOADS the other namespace
  // is the sanctioned fix (BILLUX-1 chose it for BundleShopPage) and is not counted.
  it('no feature reads another feature namespace it does not load (NSSPLIT-BORROW-1)', () => {
    const feats = new Set(featureDirs());
    const offenders: string[] = [];
    // Anti-vacuity: cross-feature bare reads the scanner saw BEFORE the loaded filter.
    const scanned: string[] = [];
    for (const feat of feats) {
      for (const file of sourceFiles(join(FEATURES, feat))) {
        for (const ns of bareRefsIn(readFileSync(file, 'utf8'))) {
          if (ns !== feat && feats.has(ns)) scanned.push(ns);
        }
        for (const ns of bareBorrowsIn(file)) {
          const key = `${file.slice(SRC.length + 1).split(sep).join('/')}:${ns}`;
          if (ns !== feat && feats.has(ns)) offenders.push(key);
        }
      }
    }
    expect(scanned.length, 'the bare-borrow scanner matched no cross-feature read at all').toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  it('every feature namespace the SHELL renders is kept eager', () => {
    const feats = new Set(featureDirs());
    const shell = new Set(shellFeatureNamespaces());
    const areaDirs = new Set(
      readdirSync(SRC).filter((d) => {
        try { return statSync(join(SRC, d, 'i18n', 'en.ts')).isFile(); } catch { return false; }
      }),
    );
    const offenders: string[] = [];
    for (const entry of readdirSync(SRC)) {
      const p = join(SRC, entry);
      if (entry === 'features' || !statSync(p).isDirectory()) continue;
      for (const file of sourceFiles(p)) {
        for (const ns of namespacesIn(file)) {
          // A namespace that is a FEATURE dir and NOT an area catalog must be
          // named as shell-eager, or the shell paints raw keys.
          if (feats.has(ns) && !areaDirs.has(ns) && !shell.has(ns)) {
            offenders.push(`${file.slice(SRC.length + 1)} uses feature ns '${ns}'`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('ADR 0819 — the lazy AREA catalog `featureToggles` is rendered only by its lazy panel and the lazy locked line', () => {
    // It is deferred out of the eager chunk; any OTHER renderer (shell or
    // feature) would paint raw keys until the admin panel happened to load it.
    const users: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const p = join(dir, entry);
        if (statSync(p).isDirectory()) { if (entry !== '__tests__' && entry !== 'i18n') walk(p); continue; }
        if (!/\.tsx?$/.test(entry)) continue;
        // Its own matcher: `namespacesIn` matches lowercase ids only, and this one is camelCase.
        if (/useTranslation\('featureToggles'\)|['"]featureToggles:/.test(readFileSync(p, 'utf8'))) users.push(p.slice(SRC.length + 1));
      }
    };
    walk(SRC);
    expect(users.sort()).toEqual(['featureToggles/FeatureTogglePanel.tsx', 'featureToggles/LockedLine.tsx']);
    // ADR 0419 — the locked line is reached only through FeatureGate's lazy import, inside a
    // <Suspense>, so it waits for the catalog as it waits for its code. A static import
    // anywhere would paint raw keys.
    const gate = readFileSync(join(SRC, 'featureToggles', 'FeatureGate.tsx'), 'utf8');
    expect(gate).toContain("lazy(() => import('./LockedLine.js')");
    expect(gate).toMatch(/<Suspense[^\n]*><LockedLine /);
    const staticImporters: string[] = [];
    const walkImports = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const p = join(dir, entry);
        if (statSync(p).isDirectory()) { if (entry !== '__tests__') walkImports(p); continue; }
        if (/\.tsx?$/.test(entry) && /^import (?!type )[^;]*\/LockedLine\.js'/m.test(readFileSync(p, 'utf8'))) staticImporters.push(p.slice(SRC.length + 1));
      }
    };
    walkImports(SRC);
    expect(staticImporters).toEqual([]);
    const chrome = readFileSync(join(SRC, 'chrome', 'features.tsx'), 'utf8');
    expect(chrome).toContain("lazy(() => import('../featureToggles/FeatureTogglePanel.js')");
  });

  it('ADR 0862 — the lazy AREA catalog `assistantAction` is used only where it is loaded first', () => {
    // Deferred out of the eager chunk like `featureToggles`. Its renderer owns a Suspense
    // boundary; every other user either renders that renderer (ReviewCard) or loads the
    // namespace up front without suspending. Any other user would paint raw keys.
    const users: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const p = join(dir, entry);
        if (statSync(p).isDirectory()) { if (entry !== '__tests__' && entry !== 'i18n') walk(p); continue; }
        if (!/\.tsx?$/.test(entry)) continue;
        if (/useTranslation\((\[[^\]]*)?'assistantAction'|['"]assistantAction:/.test(readFileSync(p, 'utf8'))) users.push(p.slice(SRC.length + 1));
      }
    };
    walk(SRC);
    expect(users.sort()).toEqual([
      'agents/approvalsClient.ts',
      'assistantAction/AssistantActionFields.tsx',
      'chat/reviews/ReviewCard.tsx',
      // Core-shrink Wave 2 (ADR 1241): the assistant's two panels moved into its feature.
      'features/assistant/AgentHealthPanel.tsx',
      'features/assistant/RecurringTasksPanel.tsx',
      'notifications/ApprovalsInbox.tsx',
      'notifications/NeedsYouInbox.tsx',
    ]);
    // Loaded WITHOUT suspending: listing it in the main hook blanked the whole inbox page
    // while the chunk loaded.
    for (const f of ['notifications/ApprovalsInbox.tsx', 'notifications/NeedsYouInbox.tsx', 'features/assistant/RecurringTasksPanel.tsx', 'features/assistant/AgentHealthPanel.tsx']) {
      expect(readFileSync(join(SRC, f), 'utf8'), f).toMatch(/useTranslation\('assistantAction', \{ useSuspense: false \}\)/);
    }
    for (const f of ['notifications/ApprovalsInbox.tsx', 'notifications/NeedsYouInbox.tsx', 'chat/reviews/ReviewCard.tsx', 'agents/AgentDrawer.tsx']) {
      expect(readFileSync(join(SRC, f), 'utf8'), f).toMatch(/lazy\(\(\) => import\('\.\.\/(\.\.\/)?assistantAction\/AssistantActionFields\.js'\)/);
    }
  });

  it('the lazy route-only AREA catalogs `workforces` and `settings` are read only inside their lazy pages', () => {
    // Deferred out of the eager chunk for shared-chunk headroom (2026-10-26). Safe only
    // while (a) nothing outside the area reads the namespace and (b) the area is reached
    // only through route pages `chrome/features.tsx` lazy-imports — the route <Suspense>
    // then waits for the catalog exactly as it waits for the code. A shell or cross-area
    // reader would paint raw keys.
    for (const area of ['workforces', 'settings']) {
      const readers: string[] = [];
      const importers: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
          const p = join(dir, entry);
          if (statSync(p).isDirectory()) { if (entry !== '__tests__' && entry !== 'i18n') walk(p); continue; }
          if (!/\.tsx?$/.test(entry)) continue;
          const rel = p.slice(SRC.length + 1).split(sep).join('/');
          if (rel.startsWith(`${area}/`)) continue;
          const src = readFileSync(p, 'utf8');
          // `hookLoadedIn` adds the same-file-constant hook form the literal regex cannot see.
          if (new RegExp(`useTranslation\\((\\[[^\\]]*)?['"]${area}['"]|['"\`]${area}:[a-zA-Z]|ns:\\s*\\[?\\s*['"]${area}['"]`).test(src)
            || hookLoadedIn(src).has(area)) readers.push(rel);
          for (const line of src.split('\n')) {
            for (const m of line.matchAll(/['"](\.\.?\/[^'"]+)['"]/g)) {
              if (resolve(dirname(p), m[1]!).startsWith(join(SRC, area) + sep)) importers.push(`${rel}: ${line.trim()}`);
            }
          }
        }
      };
      walk(SRC);
      expect(readers, `${area} namespace read outside src/${area}/`).toEqual([]);
      // Core-shrink W4 (w4a, ADR 1241 U8): the Data health and data catalog pages are
      // route elements of the `data-health` FrontendFeature now. Its routes join FEATURES
      // through featureRoutes() and render under the same route <Suspense> as the core
      // manifest's, so that one route manifest may lazy-import them too. Named, not a glob.
      const ROUTE_MANIFESTS = ['chrome/features.tsx: ', 'features/data-health/routes.tsx: '];
      const nonLazy = importers.filter((i) => !(ROUTE_MANIFESTS.some((m) => i.startsWith(m)) && /lazy\(\(\) => import\(/.test(i)));
      expect(nonLazy, `src/${area}/ imported other than by a lazy route`).toEqual([]);
      expect(importers.length, `no lazy route for src/${area}/ found`).toBeGreaterThan(0);
    }
    // And all three lists defer the same areas.
    const res = readFileSync(join(SRC, 'i18n', 'resources.ts'), 'utf8');
    const vite = readFileSync(join(process.cwd(), 'vite.config.ts'), 'utf8');
    for (const area of ['featureToggles', 'assistantAction', 'workforces', 'settings', 'chatChannels', 'chatVoice', 'chatLibrary']) {
      expect(res, `${area} lazy loader`).toContain(`'/src/${area}/i18n/en.ts'`);
      expect(res, `${area} excluded from the eager glob`).toContain(`'!/src/${area}/i18n/en.ts'`);
      expect(vite.match(/\\\/src\\\/\(([a-zA-Z|]+)\)\\\/i18n\\\/en\\\.ts\$/)?.[1]?.split('|'), 'vite lazy-area regex').toContain(area);
    }
    // 2026-11-30 — the same areas are deferred for the lazy locales (pt-BR/fr/es):
    // the runtime partition's set and the vite locale branch must both name exactly
    // the `en` list, or a locale's catalog lands in a chunk the loader does not expect.
    const lazyAreas = ['assistantAction', 'chatChannels', 'chatLibrary', 'chatVoice', 'featureToggles', 'settings', 'workforces'];
    const set = res.match(/const LAZY_AREA_NAMESPACES[^=]*= new Set\(\[([^\]]*)\]\)/)?.[1];
    expect(set, 'LAZY_AREA_NAMESPACES declaration moved').toBeTruthy();
    expect([...set!.matchAll(/'([a-zA-Z]+)'/g)].map((m) => m[1]!).sort()).toEqual(lazyAreas);
    expect(res.match(/partitionLocaleGlobs[\s\S]{0,900}?LAZY_AREA_NAMESPACES\.has/), 'locale partition reads LAZY_AREA_NAMESPACES').toBeTruthy();
    const localeAreas = vite.match(/\\\/src\\\/\(([a-zA-Z|]+)\)\\\/i18n\\\/\(\?:pt-BR\|fr\|es\)\\\.ts\$/)?.[1]?.split('|');
    expect(localeAreas?.sort(), 'vite lazy-locale area regex').toEqual(lazyAreas);
  });

  // Walks every importer of the surface catalogs (dynamic imports included): 3–4 s alone,
  // past the 5 s default under a loaded train (load 56 on 2026-12-09, #6697 batch 1).
  it('the `chat` SURFACE catalogs are read only by their lazily-imported surface, through a suspending hook', () => {
    // 2026-12-08 — the `chat` area catalog split by surface (check-bundle-budget.mjs names this
    // step for when the eager `i18n` chunk reaches its budget). The catalogs live in
    // src/<ns>/i18n/ (so every catalog tool sees an ordinary area) while their readers stay in
    // src/chat/. Safe only while (a) exactly these files read the namespace, (b) each reads it
    // through `useTranslation(['chat', '<ns>'])`, which suspends until the catalog loads, never
    // a bare `i18n.t`, and (c) each reader is reached only from inside its surface, whose entry
    // files `chat` imports only through `lazy(() => import(...))`, so a <Suspense> boundary
    // always sits above the suspending hook.
    // Sabotage: a new reader outside the list, `useTranslation('chat')` on a reader that keeps a
    // `chatVoice:` call, or a static import of LibraryPage from ChatTab each red one assertion.
    const SURFACES: Record<string, { readers: string[]; entries: string[] }> = {
      chatChannels: {
        readers: ['ChannelBrowseDialog', 'ChannelCreateDialog', 'ChannelEmptyState', 'ChannelManageDialog', 'ChannelPresenceBar', 'ChannelRosterPanel', 'ChannelSchedulePanel', 'MemberPickers'].map((f) => `chat/conversations/${f}.tsx`),
        entries: ['ChannelBrowseDialog', 'ChannelCreateDialog', 'ChannelEmptyState', 'ChannelManageDialog', 'ChannelPresenceBar', 'ChannelRosterPanel'].map((f) => `chat/conversations/${f}.tsx`),
      },
      chatVoice: {
        readers: ['LiveVoiceController', 'RealtimeVoiceOnboarding', 'VoiceAgentPicker'].map((f) => `chat/voice/${f}.tsx`),
        entries: ['chat/voice/LiveVoiceController.tsx'],
      },
      chatLibrary: {
        readers: ['chat/artifacts/ArtifactViews.tsx', 'chat/artifacts/LibraryPage.tsx'],
        entries: ['chat/artifacts/LibraryPage.tsx'],
      },
    };
    const all: Array<{ rel: string; abs: string; src: string }> = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const p = join(dir, entry);
        if (statSync(p).isDirectory()) { if (entry !== '__tests__' && entry !== 'i18n') walk(p); continue; }
        if (!/\.tsx?$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
        all.push({ rel: p.slice(SRC.length + 1).split(sep).join('/'), abs: p, src: readFileSync(p, 'utf8') });
      }
    };
    walk(SRC);
    // Static (value) importers of a file, and whether any importer reaches it through `lazy(() => import(...))`.
    const staticImporters = (target: string): string[] => all.filter(({ abs, src }) => src.split('\n').some((line) => {
      if (/^\s*import\s+type\b/.test(line) || /\bimport\(/.test(line)) return false;
      return [...line.matchAll(/from\s+['"](\.\.?\/[^'"]+)['"]|^\s*import\s+['"](\.\.?\/[^'"]+)['"]/g)]
        .some((m) => resolve(dirname(abs), (m[1] ?? m[2])!).replace(/\.js$/, '') === join(SRC, target).replace(/\.tsx?$/, ''));
    })).map(({ rel }) => rel);
    const lazyImporters = (target: string): string[] => all.filter(({ abs, src }) =>
      [...src.matchAll(/lazy\(\s*\(\)\s*=>\s*import\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g)]
        .some((m) => resolve(dirname(abs), m[1]!).replace(/\.js$/, '') === join(SRC, target).replace(/\.tsx?$/, ''))).map(({ rel }) => rel);
    for (const [ns, { readers, entries }] of Object.entries(SURFACES)) {
      const found = all.filter(({ rel, src }) => !rel.startsWith(`${ns}/`)
        && (new RegExp(`useTranslation\\((\\[[^\\]]*)?['"]${ns}['"]|['"\`]${ns}:[a-zA-Z]|ns:\\s*\\[?\\s*['"]${ns}['"]`).test(src) || hookLoadedIn(src).has(ns)))
        .map(({ rel }) => rel).sort();
      expect(found, `${ns} read outside its surface`).toEqual([...readers].sort());
      for (const r of readers) {
        const src = all.find((f) => f.rel === r)!.src;
        expect(src, `${r} loads ${ns} through the suspending hook`).toContain(`useTranslation(['chat', '${ns}'])`);
        expect(src, `${r} reads ${ns} through a bare i18n.t`).not.toMatch(new RegExp(`i18n\\.t\\(\\s*['"\`]${ns}:`));
        expect(staticImporters(r).filter((i) => !readers.includes(i)), `${r} statically imported from outside the ${ns} surface`).toEqual([]);
      }
      // A moved key must not be addressed by its OLD qualified name: `channelErrorCopy(e, t, 'chat:manageError')`
      // passes the key as a plain string, so neither the hook check above nor check-i18n sees it, and it renders raw.
      const moved = new Set([...readFileSync(join(SRC, ns, 'i18n', 'en.ts'), 'utf8').matchAll(/^ {2}([A-Za-z0-9_]+):/gm)].map((m) => m[1]!));
      expect(moved.size, `${ns} catalog parsed`).toBeGreaterThan(0);
      const stale = all.flatMap(({ rel, src }) => [...src.matchAll(/['"`]chat:([A-Za-z0-9_]+)['"`]/g)]
        .filter((m) => moved.has(m[1]!)).map((m) => `${rel} chat:${m[1]}`));
      expect(stale, `${ns} keys still addressed as chat:<key>`).toEqual([]);
      for (const e of entries) {
        expect(staticImporters(e), `${e} is a lazy entry, never a static import`).toEqual([]);
        expect(lazyImporters(e).length, `no lazy(() => import()) of ${e}`).toBeGreaterThan(0);
      }
    }
  }, 20_000);

  it('resources.ts and vite.config.ts name the SAME shell namespaces', () => {
    // Two hand-maintained lists: a mismatch puts a catalog in the lazy chunk
    // while the loader believes it is eager (or the reverse), which is exactly
    // the kind of drift that only shows up in production.
    const vite = readFileSync(join(process.cwd(), 'vite.config.ts'), 'utf8');
    const line = vite.split('\n').find((l) => l.includes("enFeature && !["));
    expect(line, 'the vite manualChunks shell-namespace list moved').toBeTruthy();
    const inVite = [...line!.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]!);
    expect([...inVite].sort()).toEqual([...shellFeatureNamespaces()].sort());
  });

  it('the LAZY-LOCALE list matches the same shell namespaces', () => {
    // The locale follow-up applies the identical partition to pt-BR/fr/es. It
    // adds a THIRD hand-maintained copy of the shell-namespace list (the
    // lazy-feature branch in vite's manualChunks), so it is pinned to the other
    // two for the same reason: drift would put a locale's catalog in a chunk the
    // loader does not expect.
    const vite = readFileSync(join(process.cwd(), 'vite.config.ts'), 'utf8');
    const line = vite.split('\n').find((l) => l.includes('lazyFeature && !['));
    expect(line, 'the vite lazy-locale shell-namespace list moved').toBeTruthy();
    const inVite = [...line!.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]!);
    expect([...inVite].sort()).toEqual([...shellFeatureNamespaces()].sort());
  });

  it('resources.ts partitions lazy locales by the same shell set', () => {
    // The runtime partition must use SHELL_FEATURE_NAMESPACES, not a second
    // literal list that could drift from it.
    const res = readFileSync(join(SRC, 'i18n', 'resources.ts'), 'utf8');
    expect(res).toContain('function partitionLocaleGlobs');
    expect(res.match(/partitionLocaleGlobs[\s\S]{0,600}?SHELL_FEATURE_NAMESPACES\.has/))
      .toBeTruthy();
  });

  it('the check is not vacuous — it really walked the tree', () => {
    expect(featureDirs().length).toBeGreaterThan(50);
    expect(shellFeatureNamespaces().length).toBeGreaterThan(0);
    // The scanner case 1 relies on actually matches: 562 `useTranslation('ns')` hooks
    // across feature source, MEASURED 2026-10-16. A broken `namespacesIn` regex reads 0
    // and case 1 passes on nothing.
    const hooks = featureDirs().flatMap((f) => sourceFiles(join(FEATURES, f)).flatMap(namespacesIn));
    expect(hooks.length).toBeGreaterThanOrEqual(562);
  });
});
