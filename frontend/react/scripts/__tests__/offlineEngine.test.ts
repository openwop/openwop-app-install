/**
 * ADR 0873 P2 — the offline engine, with nothing declaring yet.
 *
 * Three layers:
 *   1. the build-time checks (D1 shape, D4 derivation and refusals, D9 start_url);
 *   2. the D6 precache derivation from a fixture Rollup bundle (graphs, budget,
 *      version);
 *   3. the generated worker RUN against a simulated service-worker global (fake
 *      CacheStorage, fetch and events), for D3/D11 (empty table) and D4–D7.
 *
 * DOUBLE GUARDS, named so a green probe is not misread: the engine refuses a
 * never-cache navigation/subresource EVEN THOUGH `checkOfflineTable` already refuses
 * such a table at build time. `buildOfflineTable` does not validate, so the engine
 * cases below feed it build-refused tables directly to reach the engine's own copy.
 * Sabotage (wave 51 probes): any of the D4 guards in sw/offline-engine.js, the
 * sub-path half of `isDeclaredNavigation`, the swr HTML filter / refresh / trim, and
 * every build check in gen-service-worker.mjs reds at least one case here.
 * One build-side double guard: `checkOfflineShape` refuses a `'/'` navigation by
 * `p === '/'` AND by `p.endsWith('/')`, so dropping the first alone stays green (probe
 * w51g1-oe-shape-root-dbl); the shared `endsWith` arm is probed (w51g1-oe-shape-root).
 *
 * Later layers (wave 107 probes): OFF-PROD-1 — hand the precache's unread Response to
 * the store instead of reading its body, and the HTTP/2-window case reports "hung"
 * inside its own 1 s bound (not the test timeout). ADR 0873 D13 — the legacy purge's
 * empty-config skip, its parse (trim, dedupe, sort, both refusals), its exact-name vs
 * prefix match, the claim-before-navigate order, the "nothing deleted → nobody
 * reloaded" early return, and its inclusion beside the engine each red a case below.
 * ADR 1031 — the adopter-feature `routes.tsx` requirement in findOfflineDeclarationFiles.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FeatureOffline } from '../../src/sw/offlineTypes.js';
import {
  OFFLINE_CACHE_PREFIX,
  SHELL_URL,
  buildOfflineTable,
  checkOfflineShape,
  checkOfflineTable,
  computePrecache,
  deriveNeverCache,
  findOfflineDeclarationFiles,
  firebaseGlobToRegExpSource,
  generateServiceWorker,
  parseLegacyCachePurge,
  prepareOfflineBuild,
  type BundleItem,
  type OfflineTable,
} from '../gen-service-worker.mjs';
import { OFFLINE_CACHE_PREFIX as PAGE_PREFIX } from '../../src/sw/offlineCaches.js';

const FRONTEND = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = join(FRONTEND, '..', '..');
const REAL_FIREBASE = JSON.parse(readFileSync(join(REPO, 'firebase.json'), 'utf8')) as unknown;

const FIXTURE_HOSTING = {
  hosting: [{
    target: 'app',
    rewrites: [
      { source: '/api/**', run: { serviceId: 'be' } },
      { source: '/', run: { serviceId: 'be' } },
      { source: '/runs', run: { serviceId: 'be' } },
      { source: '/runs/**', run: { serviceId: 'be' } },
      { source: '**', destination: '/app-shell.html' },
    ],
  }, { target: 'other', rewrites: [{ source: '/books/**', run: { serviceId: 'x' } }] }],
};
const NEVER = deriveNeverCache(FIXTURE_HOSTING, 'app');

// ---------------------------------------------------------------------------
describe('ADR 0873 D4 — the never-cache set is derived from the hosting config', () => {
  it('takes every run rewrite of the target, and nothing from other targets or destinations', () => {
    expect(NEVER.map((r) => r.glob)).toEqual(['/api/**', '/', '/runs', '/runs/**']);
  });

  it('from the real firebase.json: every Cloud Run rewrite, including /', () => {
    const real = deriveNeverCache(REAL_FIREBASE, 'app');
    // Exactly the `run` rewrites of the `app` block, read independently of the
    // deriver (a floor let a dropped rewrite through: 37 asserted, 43 measured).
    // `hosting` is one block or an array of blocks (it is one block today).
    type HostingBlock = { target?: string; rewrites?: { source?: unknown; run?: unknown }[] };
    const hosting = (JSON.parse(readFileSync(join(REPO, 'firebase.json'), 'utf8')) as { hosting: HostingBlock | HostingBlock[] }).hosting;
    const appBlock = (Array.isArray(hosting) ? hosting : [hosting]).find((b) => b.target === 'app');
    expect(appBlock, 'firebase.json has an app hosting block').toBeDefined();
    const runSources = (appBlock?.rewrites ?? []).filter((r) => r.run !== undefined && typeof r.source === 'string').map((r) => r.source);
    expect(runSources.length).toBeGreaterThan(0);
    expect(real.map((r) => r.glob)).toEqual(runSources);
    expect(real.map((r) => r.glob)).toEqual(expect.arrayContaining(['/', '/api/**', '/v1/**', '/.well-known/**', '/runs/**']));
    expect(real.map((r) => r.glob)).not.toContain('**');
  });

  it('refuses a missing target rather than deriving an empty set', () => {
    expect(() => deriveNeverCache(FIXTURE_HOSTING, 'nope')).toThrow(/not found/);
  });

  it('compiles Firebase globs', () => {
    const re = (g: string) => new RegExp(firebaseGlobToRegExpSource(g));
    expect(re('/api/**').test('/api/v1/x')).toBe(true);
    expect(re('/api/**').test('/api')).toBe(false);
    expect(re('/').test('/')).toBe(true);
    expect(re('/').test('/x')).toBe(false);
    expect(re('/a/*').test('/a/b/c')).toBe(false);
    expect(re('/@(sw|sw-push).js').test('/sw-push.js')).toBe(true);
    expect(re('/runs:bulk-cancel').test('/runs:bulk-cancel')).toBe(true);
    expect(re('/x.json').test('/xxjson')).toBe(false);
  });
});

describe('ADR 0873 D1 — the declaration shape is checked strictly', () => {
  it('accepts a full, valid declaration', () => {
    expect(checkOfflineShape('books', {
      navigations: ['/books'], precache: ['/bookai/mark.svg'],
      runtime: [{ match: '/bookai/fonts/**', strategy: 'swr', maxEntries: 20 }], entitlement: 'last-known',
      onlineOnly: ['../../chat/EmbeddedChatPanel.tsx', './Heavy.ts'],
    })).toEqual([]);
  });

  it.each([
    [{ navigations: [] }, 'non-empty'],
    [{ navigations: ['/'] }, 'literal path'],
    [{ navigations: ['/books/:id'] }, 'literal path'],
    [{ navigations: ['/books/'] }, 'literal path'],
    [{ navigations: ['/books'], precache: ['/fonts/*.woff2'] }, 'globs are not allowed'],
    [{ navigations: ['/books'], precache: ['/sw.js'] }, 'generated or derived'],
    [{ navigations: ['/books'], runtime: [{ match: '/assets/**', strategy: 'swr', maxEntries: 5 }] }, 'already owns'],
    [{ navigations: ['/books'], runtime: [{ match: '/x/**', strategy: 'cache-first', maxEntries: 5 }] }, 'strategy'],
    [{ navigations: ['/books'], runtime: [{ match: '/x/**', strategy: 'swr', maxEntries: 0 }] }, 'maxEntries'],
    [{ navigations: ['/books'], entitlement: 'always' }, 'entitlement'],
    [{ navigations: ['/books'], fetch: () => null }, 'unknown key'],
    [{ navigations: ['/books'], onlineOnly: [] }, 'non-empty'],
    [{ navigations: ['/books'], onlineOnly: 'chat/Panel.tsx' }, 'non-empty array'],
    [{ navigations: ['/books'], onlineOnly: ['chat/Panel.tsx'] }, 'relative to offline.ts'],
    [{ navigations: ['/books'], onlineOnly: ['/abs/chat/Panel.tsx'] }, 'relative to offline.ts'],
    [{ navigations: ['/books'], onlineOnly: ['../../chat/Panel.js?x'] }, 'relative to offline.ts'],
    [{ navigations: ['/books'], onlineOnly: ['../../chat/Panel'] }, 'with its extension'],
    [{ navigations: ['/books'], onlineOnly: ['../../chat/*.tsx'] }, 'relative to offline.ts'],
    [{ navigations: ['/books'], onlineOnly: ['./A.tsx', './A.tsx'] }, 'listed twice'],
    [{ navigations: ['/books'], queue: [{ method: 'POST', route: '/host/openwop-app/books/:id/counts' }] }, 'queue needs entitlement'],
    [{ navigations: ['/books'], entitlement: 'last-known', queue: [] }, 'non-empty array'],
    [{ navigations: ['/books'], entitlement: 'last-known', queue: [{ method: 'DELETE', route: '/host/openwop-app/books/:id' }] }, 'must be POST, PUT or PATCH'],
    [{ navigations: ['/books'], entitlement: 'last-known', queue: [{ method: 'POST', route: '/runs' }] }, 'must be a server route'],
  ])('refuses %j', (offline, message) => {
    expect(checkOfflineShape('f', offline).join('\n')).toContain(message);
  });
});

describe('ADR 0873 D4/D9 — the build refuses a table that touches Cloud Run or cannot launch', () => {
  const ok = { id: 'books', dir: '/x', offline: { navigations: ['/books'] } };
  const check = (offline: FeatureOffline, startUrl = '/books') => checkOfflineTable({ features: [{ ...ok, offline }], neverCache: NEVER, startUrl });

  it('accepts a navigation clear of every rewrite with a launchable start_url', () => {
    expect(check({ navigations: ['/books'] })).toEqual([]);
  });

  it('refuses a navigation that IS a rewrite, or contains one below it', () => {
    expect(check({ navigations: ['/runs'] }, '/runs').join()).toContain('navigation /runs intersects');
    expect(check({ navigations: ['/books', '/runs/abc'] }).join()).toContain('navigation /runs/abc intersects');
    expect(check({ navigations: ['/api'] }).join()).toContain('navigation /api intersects');
  });

  it('refuses a runtime match or a precache path that overlaps a rewrite', () => {
    expect(check({ navigations: ['/books'], runtime: [{ match: '/api/**', strategy: 'swr', maxEntries: 5 }] }).join()).toContain('runtime match /api/** intersects');
    expect(check({ navigations: ['/books'], runtime: [{ match: '/**', strategy: 'swr', maxEntries: 5 }] }).join()).toContain('intersects');
    expect(check({ navigations: ['/books'], precache: ['/api/x.json'] }).join()).toContain('precache /api/x.json');
  });

  it('refuses a runtime match that covers a declared navigation', () => {
    expect(check({ navigations: ['/books'], runtime: [{ match: '/book*', strategy: 'swr', maxEntries: 5 }] }).join()).toContain('covers a declared navigation');
  });

  it('D9: refuses start_url "/" (a Cloud Run document) and one that is not declared', () => {
    expect(check({ navigations: ['/books'] }, '/').join()).toContain('start_url / is a Cloud Run rewrite');
    expect(check({ navigations: ['/books'] }, '/crm').join()).toContain('start_url /crm is not a declared offline navigation');
    expect(check({ navigations: ['/books'] }, '/books/shelf?x=1')).toEqual([]);
  });
});

describe('ADR 0873 — prepareOfflineBuild reads only what the composed registry reaches', () => {
  function fixtureRepo(withHosting: boolean) {
    const root = mkdtempSync(join(tmpdir(), 'owp-swprep-'));
    const features = join(root, 'src', 'features');
    for (const d of ['books', 'crm']) mkdirSync(join(features, d), { recursive: true });
    writeFileSync(join(features, 'books', 'offline.ts'), '');
    writeFileSync(join(features, 'crm', 'offline.ts'), '');
    if (withHosting) writeFileSync(join(root, 'firebase.json'), JSON.stringify(FIXTURE_HOSTING));
    return { root, registryPath: join(features, 'registry.ts') };
  }
  const declarations: Record<string, unknown> = {
    books: { navigations: ['/books'] },
    crm: { navigations: ['/crm'] },
  };
  const importModule = async (file: string) => ({ offline: declarations[file.split('/').at(-2)!] });

  it('a registry that composes no declaring feature yields an empty table and reads no hosting config', async () => {
    const { registryPath } = fixtureRepo(false);
    const out = await prepareOfflineBuild({
      registrySource: "import { usersFeature } from './users/routes.js';\n", registryPath, importModule, hostingConfigPath: '/nonexistent.json',
    });
    expect(out).toEqual({ features: [], neverCache: [] });
  });

  it('only composed features contribute (a distribution that drops crm drops its rules)', async () => {
    const { root, registryPath } = fixtureRepo(true);
    const out = await prepareOfflineBuild({
      registrySource: "import { booksFeature } from './books/routes.js';\n", registryPath, importModule,
      hostingConfigPath: join(root, 'firebase.json'), startUrl: '/books',
    });
    expect(out.features.map((f) => f.id)).toEqual(['books']);
    expect(out.neverCache.length).toBe(4);
  });

  it('fails the build when the hosting config cannot be read and the table is non-empty', async () => {
    const { registryPath } = fixtureRepo(false);
    await expect(prepareOfflineBuild({
      registrySource: "import { booksFeature } from './books/routes.js';\n", registryPath, importModule,
      hostingConfigPath: '/nonexistent/firebase.json', startUrl: '/books',
    })).rejects.toThrow(/cannot read the D4 hosting config/);
  });

  it('onlineOnly: a path that exists beside the declaration passes; a missing one fails the build by name', async () => {
    const { root, registryPath } = fixtureRepo(true);
    mkdirSync(join(root, 'src', 'chat'), { recursive: true });
    writeFileSync(join(root, 'src', 'chat', 'Panel.tsx'), '');
    const withOnlineOnly = (onlineOnly: string[]) => prepareOfflineBuild({
      registrySource: "import { booksFeature } from './books/routes.js';\n", registryPath,
      importModule: async () => ({ offline: { navigations: ['/books'], onlineOnly } }),
      hostingConfigPath: join(root, 'firebase.json'), startUrl: '/books',
    });
    const ok = await withOnlineOnly(['../../chat/Panel.tsx']);
    expect(ok.features[0]!.offline.onlineOnly).toEqual(['../../chat/Panel.tsx']);
    await expect(withOnlineOnly(['../../chat/Panel.tsx', '../../chat/Gone.tsx']))
      .rejects.toThrow(/books: onlineOnly \.\.\/\.\.\/chat\/Gone\.tsx does not exist/);
  });

  it('queue: a route the server marks replay-safe passes; an unmarked one, or one only in a comment, fails by name', async () => {
    const { root, registryPath } = fixtureRepo(true);
    const backendSrc = join(root, 'server');
    mkdirSync(join(backendSrc, 'features'), { recursive: true });
    writeFileSync(join(backendSrc, 'features', 'books.ts'), "/* replaySafe('POST /host/openwop-app/books/drafts', … */\n  // replaySafe('POST /host/openwop-app/books/drafts', …\nawait replaySafe('POST /host/openwop-app/books/:id/counts', storage, req, res, work);\n");
    const withQueue = (route: string, src: string | undefined = backendSrc) => prepareOfflineBuild({
      registrySource: "import { booksFeature } from './books/routes.js';\n", registryPath,
      importModule: async () => ({ offline: { navigations: ['/books'], entitlement: 'last-known', queue: [{ method: 'POST', route }] } }),
      hostingConfigPath: join(root, 'firebase.json'), startUrl: '/books', ...(src ? { backendSrc: src } : {}),
    });
    expect((await withQueue('/host/openwop-app/books/:id/counts')).features).toHaveLength(1);
    await expect(withQueue('/host/openwop-app/books/drafts')).rejects.toThrow(/books: queue POST \/host\/openwop-app\/books\/drafts is not a replay-safe route/);
    await expect(withQueue('/host/openwop-app/books/:id/counts', join(root, 'gone'))).rejects.toThrow(/not a replay-safe route/);
  });

  it('fails the build on the default start_url "/" once anything declares', async () => {
    const { root, registryPath } = fixtureRepo(true);
    await expect(prepareOfflineBuild({
      registrySource: "import { booksFeature } from './books/routes.js';\n", registryPath, importModule,
      hostingConfigPath: join(root, 'firebase.json'),
    })).rejects.toThrow(/start_url \/ is a Cloud Run rewrite/);
  });
});

// ---------------------------------------------------------------------------
function chunk(fileName: string, opts: Partial<BundleItem> = {}): BundleItem {
  return { type: 'chunk', fileName, code: `/*${fileName}*/`, isEntry: false, imports: [], dynamicImports: [], moduleIds: [], viteMetadata: { importedCss: new Set(), importedAssets: new Set() }, ...opts };
}
function fixtureBundle(): Record<string, BundleItem> {
  const b: Record<string, BundleItem> = {
    'index.html': { type: 'asset', fileName: 'index.html', source: '<html>shell</html>' },
    'assets/index-A.js': chunk('assets/index-A.js', {
      isEntry: true, imports: ['assets/vendor-B.js'], dynamicImports: ['assets/Books-C.js', 'assets/Crm-X.js'],
      moduleIds: ['/app/src/main.tsx', '/app/src/features/books/routes.tsx'],
      viteMetadata: { importedCss: new Set(['assets/index-A.css']), importedAssets: new Set() },
    }),
    'assets/vendor-B.js': chunk('assets/vendor-B.js'),
    'assets/index-A.css': { type: 'asset', fileName: 'assets/index-A.css', source: 'body{}' },
    'assets/Books-C.js': chunk('assets/Books-C.js', {
      moduleIds: ['/app/src/features/books/BooksPage.tsx'], imports: ['assets/vendor-B.js', 'assets/shared-D.js'],
      dynamicImports: ['assets/Editor-E.js'],
      viteMetadata: { importedCss: new Set(['assets/Books-C.css']), importedAssets: new Set() },
    }),
    'assets/Books-C.css': { type: 'asset', fileName: 'assets/Books-C.css', source: '.b{}' },
    'assets/shared-D.js': chunk('assets/shared-D.js'),
    'assets/Editor-E.js': chunk('assets/Editor-E.js', { moduleIds: ['/app/src/editor/Editor.tsx'] }),
    'assets/Crm-X.js': chunk('assets/Crm-X.js', { moduleIds: ['/app/src/features/crm/CrmPage.tsx'] }),
  };
  return b;
}
const BOOKS = { id: 'books', dir: '/app/src/features/books', offline: { navigations: ['/books'], precache: ['/bookai/mark.svg'] } };
const readPublicFile = (p: string) => (p === '/bookai/mark.svg' ? new TextEncoder().encode('<svg/>') : null);

describe('ADR 0873 D6 — the precache is the shell plus each feature\'s full chunk graph', () => {
  it('shell = index.html + the entry STATIC graph; feature = its chunks closed over static AND dynamic imports', () => {
    const r = computePrecache({ bundle: fixtureBundle(), features: [BOOKS], readPublicFile });
    expect(r.errors).toEqual([]);
    expect(r.precache).toEqual([
      SHELL_URL,
      '/assets/Books-C.css', '/assets/Books-C.js', '/assets/Editor-E.js',
      '/assets/index-A.css', '/assets/index-A.js', '/assets/shared-D.js', '/assets/vendor-B.js',
      '/bookai/mark.svg',
    ]);
    // Another feature's lazy chunk, reachable only through the ENTRY's dynamic
    // imports, is not pulled in: the closure never expands from the shell.
    expect(r.precache).not.toContain('/assets/Crm-X.js');
    expect(r.sizes).toEqual([expect.objectContaining({ id: 'books', chunks: 4 })]);
  });

  it('fails over the gzip budget', () => {
    const r = computePrecache({ bundle: fixtureBundle(), features: [BOOKS], readPublicFile, budgetKb: 0.01 });
    expect(r.errors.join()).toContain('over the 0.01 kB budget');
  });

  it('fails when a precache extra is neither build output nor a public file', () => {
    const r = computePrecache({ bundle: fixtureBundle(), features: [{ ...BOOKS, offline: { navigations: ['/books'], precache: ['/missing.svg'] } }], readPublicFile });
    expect(r.errors.join()).toContain('/missing.svg is neither');
  });

  it('the version changes with the shell\'s CONTENT, not only with file names', () => {
    const a = computePrecache({ bundle: fixtureBundle(), features: [BOOKS], readPublicFile }).version;
    const changed = fixtureBundle();
    changed['index.html'] = { type: 'asset', fileName: 'index.html', source: '<html>rebranded</html>' };
    expect(computePrecache({ bundle: changed, features: [BOOKS], readPublicFile }).version).not.toBe(a);
    expect(computePrecache({ bundle: fixtureBundle(), features: [BOOKS], readPublicFile }).version).toBe(a);
  });
});

describe('ADR 0873 D6 — onlineOnly keeps a lazy chunk that needs the network out of the precache', () => {
  // Books-C lazily imports the editor (must open offline) and a chat panel (needs
  // the network anyway). The panel statically imports its own runtime and lazily
  // a picker; both are reachable only through the panel.
  function chatBundle(): Record<string, BundleItem> {
    const b = fixtureBundle();
    b['assets/Books-C.js']!.dynamicImports = ['assets/Editor-E.js', 'assets/Chat-P.js'];
    b['assets/Chat-P.js'] = chunk('assets/Chat-P.js', {
      moduleIds: ['/app/src/chat/Panel.tsx?v=1', '/app/src/chat/feed.ts'],
      imports: ['assets/vendor-B.js', 'assets/shared-D.js', 'assets/chatRuntime-R.js'], dynamicImports: ['assets/Picker-Q.js'],
      viteMetadata: { importedCss: new Set(['assets/Chat-P.css']), importedAssets: new Set() },
    });
    b['assets/Chat-P.css'] = { type: 'asset', fileName: 'assets/Chat-P.css', source: '.c{}' };
    b['assets/chatRuntime-R.js'] = chunk('assets/chatRuntime-R.js', {
      // Poorly compressible, so the gzip sizes differ by whole kB, not by rounding.
      code: Array.from({ length: 3000 }, (_, i) => ((i * 2654435761) >>> 0).toString(36)).join(''),
    });
    b['assets/Picker-Q.js'] = chunk('assets/Picker-Q.js');
    return b;
  }
  const withOnlineOnly = (onlineOnly: string[]) => ({ ...BOOKS, offline: { ...BOOKS.offline, onlineOnly } });
  const CHAT = ['/assets/Chat-P.css', '/assets/Chat-P.js', '/assets/Picker-Q.js', '/assets/chatRuntime-R.js'];

  it('without the mark the whole chat graph is precached (the cost being removed)', () => {
    const r = computePrecache({ bundle: chatBundle(), features: [BOOKS], readPublicFile });
    expect(r.errors).toEqual([]);
    for (const f of CHAT) expect(r.precache).toContain(f);
    expect(r.sizes[0]).toMatchObject({ chunks: 8, onlineOnlyChunks: 0 });
  });

  it('with the mark the chunk and what only it reaches are left out; the other lazy import and shared chunks stay', () => {
    const r = computePrecache({ bundle: chatBundle(), features: [withOnlineOnly(['../../chat/Panel.tsx'])], readPublicFile });
    expect(r.errors).toEqual([]);
    expect(r.precache).toEqual([
      SHELL_URL,
      '/assets/Books-C.css', '/assets/Books-C.js', '/assets/Editor-E.js',
      '/assets/index-A.css', '/assets/index-A.js', '/assets/shared-D.js', '/assets/vendor-B.js',
      '/bookai/mark.svg',
    ]);
    expect(r.sizes[0]).toMatchObject({ chunks: 4, onlineOnlyChunks: 1 });
  });

  it('the budget counts the reduced closure, and the version follows it', () => {
    const full = computePrecache({ bundle: chatBundle(), features: [BOOKS], readPublicFile });
    const cut = computePrecache({ bundle: chatBundle(), features: [withOnlineOnly(['../../chat/Panel.tsx'])], readPublicFile });
    expect(cut.sizes[0]!.gzipKb).toBeLessThan(full.sizes[0]!.gzipKb);
    const between = (cut.sizes[0]!.gzipKb + full.sizes[0]!.gzipKb) / 2;
    expect(computePrecache({ bundle: chatBundle(), features: [BOOKS], readPublicFile, budgetKb: between }).errors.join()).toContain('over the');
    expect(computePrecache({ bundle: chatBundle(), features: [withOnlineOnly(['../../chat/Panel.tsx'])], readPublicFile, budgetKb: between }).errors).toEqual([]);
    expect(cut.version).not.toBe(full.version);
  });

  it('a mark applies only to the feature that declares it', () => {
    const b = chatBundle();
    b['assets/Crm-X.js']!.dynamicImports = ['assets/Chat-P.js'];
    const crm = { id: 'crm', dir: '/app/src/features/crm', offline: { navigations: ['/crm'] } };
    const r = computePrecache({ bundle: b, features: [withOnlineOnly(['../../chat/Panel.tsx']), crm], readPublicFile });
    expect(r.errors).toEqual([]);
    for (const f of CHAT) expect(r.precache).toContain(f);
    expect(r.sizes.map((s) => [s.id, s.onlineOnlyChunks])).toEqual([['books', 1], ['crm', 0]]);
  });

  it('refuses a marked module that no chunk holds', () => {
    const r = computePrecache({ bundle: chatBundle(), features: [withOnlineOnly(['../../chat/Missing.tsx'])], readPublicFile });
    expect(r.errors.join()).toContain('books: onlineOnly ../../chat/Missing.tsx is not in the build output');
  });

  it('refuses a marked module that a static import still reaches', () => {
    const b = chatBundle();
    b['assets/Books-C.js']!.imports = [...b['assets/Books-C.js']!.imports!, 'assets/Chat-P.js'];
    const r = computePrecache({ bundle: b, features: [withOnlineOnly(['../../chat/Panel.tsx'])], readPublicFile });
    expect(r.errors.join()).toContain('onlineOnly ../../chat/Panel.tsx is still needed offline: its chunk assets/Chat-P.js');
  });

  it('refuses a marked module that shares a chunk with the feature\'s own modules', () => {
    const b = chatBundle();
    b['assets/Chat-P.js']!.moduleIds = [...b['assets/Chat-P.js']!.moduleIds!, '/app/src/features/books/Guide.tsx'];
    const r = computePrecache({ bundle: b, features: [withOnlineOnly(['../../chat/Panel.tsx'])], readPublicFile });
    expect(r.errors.join()).toContain('still needed offline');
  });

  it('refuses a marked module that is in the shell', () => {
    const r = computePrecache({ bundle: chatBundle(), features: [withOnlineOnly(['../../main.tsx'])], readPublicFile });
    expect(r.errors.join()).toContain('onlineOnly ../../main.tsx is in the shell (assets/index-A.js)');
  });
});

describe('ADR 0873 D5/D8 pins', () => {
  it('the shell URL is the name prepare-hosting-shell.cjs deploys index.html as', () => {
    expect(SHELL_URL).toBe('/app-shell.html');
    const predeploy = readFileSync(join(FRONTEND, 'scripts', 'prepare-hosting-shell.cjs'), 'utf8');
    expect(predeploy).toMatch(/join\(dist, 'app-shell\.html'\)/);
  });

  it('the page-side sign-out purge uses the worker\'s cache prefix', () => {
    expect(PAGE_PREFIX).toBe(OFFLINE_CACHE_PREFIX);
  });
});

// ---------------------------------------------------------------------------
// A simulated service-worker global. Request/Response/Headers are Node's own.
// ---------------------------------------------------------------------------
const ORIGIN = 'https://app.test';

class FakeCache {
  store = new Map<string, Response>();
  private key(req: RequestInfo | URL): string { return new URL(typeof req === 'string' ? req : req instanceof URL ? req.href : req.url, ORIGIN).href; }
  async match(req: RequestInfo | URL) { const r = this.store.get(this.key(req)); return r ? r.clone() : undefined; }
  async put(req: RequestInfo | URL, res: Response) { this.store.set(this.key(req), res.clone()); }
  async delete(req: RequestInfo | URL) { return this.store.delete(this.key(req)); }
  async keys() { return [...this.store.keys()].map((u) => new Request(u)); }
}
class FakeCacheStorage {
  caches = new Map<string, FakeCache>();
  async open(name: string) { if (!this.caches.has(name)) this.caches.set(name, new FakeCache()); return this.caches.get(name)!; }
  async keys() { return [...this.caches.keys()]; }
  async delete(name: string) { return this.caches.delete(name); }
  async has(name: string) { return this.caches.has(name); }
}

type Network = (req: Request) => Promise<Response>;

/** The worker's `Request`: relative URLs resolve against the worker's origin, as in a browser. */
class WorkerRequest extends Request {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    super(typeof input === 'string' ? new URL(input, ORIGIN) : input, init);
  }
}

function bootWorker(source: string, network: Network, caches = new FakeCacheStorage()) {
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const preload = { enabled: null as boolean | null };
  const self = {
    location: new URL(ORIGIN),
    addEventListener: (type: string, fn: (e: unknown) => void) => { (listeners[type] ??= []).push(fn); },
    skipWaiting: () => undefined,
    clients: { claim: async () => undefined, matchAll: async () => [], openWindow: async () => undefined },
    registration: {
      navigationPreload: { enable: async () => { preload.enabled = true; }, disable: async () => { preload.enabled = false; } },
      showNotification: async () => undefined,
    },
  };
  const fetchFn = (input: RequestInfo | URL) => network(input instanceof Request ? input : new Request(new URL(String(input), ORIGIN)));
  const quiet = { ...console, warn: () => undefined };
  new Function('self', 'caches', 'fetch', 'console', 'Request', source)(self, caches, fetchFn, quiet, WorkerRequest);

  async function lifecycle(type: 'install' | 'activate') {
    const waits: Promise<unknown>[] = [];
    for (const fn of listeners[type] ?? []) fn({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  }
  /** Dispatch a fetch; resolves to the response, `undefined` when not handled, or rejects as the page would see. */
  async function dispatch(url: string, init: { mode?: RequestMode; method?: string; preload?: Promise<Response | undefined> } = {}) {
    const request = new Request(new URL(url, ORIGIN), { method: init.method ?? 'GET' });
    Object.defineProperty(request, 'mode', { value: init.mode ?? 'cors' });
    let responded: Promise<Response> | undefined;
    const waits: Promise<unknown>[] = [];
    for (const fn of listeners.fetch ?? []) {
      fn({ request, preloadResponse: init.preload ?? Promise.resolve(undefined), respondWith: (p: Promise<Response>) => { responded = p; }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    }
    if (!responded) return undefined;
    const out = await responded;
    await Promise.all(waits);
    return out;
  }
  return { listeners, caches, preload, lifecycle, dispatch };
}

function tableFor(version: string, precache = [SHELL_URL, '/assets/index-A.js', '/assets/Books-C.js', '/bookai/mark.svg']): OfflineTable {
  return buildOfflineTable({
    features: [{ id: 'books', dir: '/x', offline: { navigations: ['/books'], runtime: [{ match: '/bookai/fonts/**', strategy: 'swr', maxEntries: 2 }] } }],
    neverCache: NEVER, precache, version,
  });
}

/** A static site: every known file 200 with its type; anything else is the ** rewrite (200 text/html). */
function site(files: Record<string, string>, log: string[] = []): Network {
  return async (req) => {
    const path = new URL(req.url).pathname;
    log.push(path);
    if (path in files) {
      const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.html') ? 'text/html' : 'image/svg+xml';
      return new Response(files[path], { headers: { 'content-type': type } });
    }
    return new Response('<html>rewrite</html>', { headers: { 'content-type': 'text/html' } });
  };
}
const offline: Network = async () => { throw new TypeError('Failed to fetch'); };
const FILES = { [SHELL_URL]: '<html>shell v1</html>', '/assets/index-A.js': 'a1', '/assets/Books-C.js': 'c1', '/bookai/mark.svg': '<svg/>' };

describe('ADR 0873 D3/D11 — the empty-table worker', () => {
  it('has no fetch listener, and its activate deletes every offline cache and disables preload', async () => {
    const w = bootWorker(generateServiceWorker(), site(FILES));
    expect(w.listeners.fetch).toBeUndefined();
    await w.caches.open(`${OFFLINE_CACHE_PREFIX}shell-old`);
    await w.caches.open(`${OFFLINE_CACHE_PREFIX}meta`);
    await w.caches.open('someone-elses-cache');
    await w.lifecycle('activate');
    expect(await w.caches.keys()).toEqual(['someone-elses-cache']);
    expect(w.preload.enabled).toBe(false);
  });

  it('a table with no navigations is the empty-table worker', () => {
    const src = generateServiceWorker({ ...tableFor('v1'), navigations: [] });
    expect(src).toBe(generateServiceWorker());
  });
});

describe('ADR 0873 D4–D7 — the engine, run against a simulated worker', () => {
  async function installedWith(table: OfflineTable, files = FILES) {
    const net: { current: Network } = { current: site(files) };
    const w = bootWorker(generateServiceWorker(table), (r) => net.current(r));
    await w.lifecycle('install');
    await w.lifecycle('activate');
    return { w, net };
  }
  async function installed(version = 'v1', files = FILES) {
    return installedWith(tableFor(version, Object.keys(files)), files);
  }

  it('install precaches the whole version and activate enables navigation preload', async () => {
    const { w } = await installed();
    const shell = w.caches.caches.get(`${OFFLINE_CACHE_PREFIX}shell-v1`)!;
    expect([...shell.store.keys()].map((u) => new URL(u).pathname).sort()).toEqual(Object.keys(FILES).sort());
    expect(w.preload.enabled).toBe(true);
  });

  // OFF-PROD-1 (Book AI P39, bookai-ea): over a real CDN every precache request
  // shares one HTTP/2 connection, and an UNREAD body holds its share of the
  // connection's flow-control window. Holding every Response unread until all of
  // them arrived filled the window, so the rest never arrived and install hung
  // (bookai-prod: 119 requested, 6 answered). This network releases a response
  // only while fewer than WINDOW bodies are unread, as that connection did.
  it('install completes when the network delivers a response only after earlier bodies are read (HTTP/2 window)', async () => {
    const WINDOW = 2;
    const files: Record<string, string> = { ...FILES };
    for (let i = 0; i < 6; i += 1) files[`/assets/chunk-${i}.js`] = `c${i}`;
    let unread = 0;
    const waiting: (() => void)[] = [];
    // A granted slot counts as unread at once, before its response is built.
    const release = () => { while (unread < WINDOW && waiting.length) { unread += 1; waiting.shift()!(); } };
    const inner = site(files);
    const windowed: Network = async (req) => {
      await new Promise<void>((go) => { waiting.push(go); release(); });
      const origin = await inner(req);
      const type = origin.headers.get('content-type') ?? 'text/plain';
      const text = await origin.text();
      let done = false;
      const body = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(text));
          ctrl.close();
          if (!done) { done = true; unread -= 1; release(); }
        },
      }, { highWaterMark: 0 });
      return new Response(body, { headers: { 'content-type': type } });
    };
    const w = bootWorker(generateServiceWorker(tableFor('v1', Object.keys(files))), windowed);
    const outcome = await Promise.race([
      w.lifecycle('install').then(() => 'installed'),
      new Promise((done) => setTimeout(() => done('hung'), 1_000)),
    ]);
    expect(outcome, 'install must not wait on bodies it has not read').toBe('installed');
    const shell = w.caches.caches.get(`${OFFLINE_CACHE_PREFIX}shell-v1`)!;
    expect([...shell.store.keys()].map((u) => new URL(u).pathname).sort()).toEqual(Object.keys(files).sort());
    expect(await (await shell.match('/assets/chunk-5.js'))!.text(), 'the stored body is the real one').toBe('c5');
  });

  it('install is atomic: a script answered with HTML (the ** rewrite) stores NOTHING', async () => {
    const files: Record<string, string> = { ...FILES };
    const net = site(files);
    const w = bootWorker(generateServiceWorker(tableFor('v1', [...Object.keys(FILES), '/assets/pruned-Z.js'])), net);
    await w.lifecycle('install');
    expect(await w.caches.has(`${OFFLINE_CACHE_PREFIX}shell-v1`)).toBe(false);
  });

  it('D5: a declared navigation is network-first, using the preload response', async () => {
    const { w } = await installed();
    const res = await w.dispatch('/books/shelf', { mode: 'navigate', preload: Promise.resolve(new Response('<html>fresh</html>')) });
    expect(await res!.text()).toBe('<html>fresh</html>');
  });

  it('D5: an HTTP error passes through; the shell is served ONLY when the network fails', async () => {
    const { w, net } = await installed();
    net.current = async () => new Response('down', { status: 503 });
    expect((await w.dispatch('/books', { mode: 'navigate' }))!.status).toBe(503);
    net.current = offline;
    expect(await (await w.dispatch('/books', { mode: 'navigate' }))!.text()).toBe('<html>shell v1</html>');
    // "Covers itself and everything below it": a SUB-path gets the shell too.
    expect(await (await w.dispatch('/books/shelf', { mode: 'navigate' }))!.text()).toBe('<html>shell v1</html>');
  });

  it('D4: an undeclared navigation, "/" and a Cloud Run route fail exactly as the network does', async () => {
    const { w, net } = await installed();
    net.current = offline;
    await expect(w.dispatch('/crm', { mode: 'navigate' })).rejects.toThrow('Failed to fetch');
    await expect(w.dispatch('/', { mode: 'navigate' })).rejects.toThrow('Failed to fetch');
    await expect(w.dispatch('/runs/r1', { mode: 'navigate' })).rejects.toThrow('Failed to fetch');
    // The ENGINE's own never-cache check: a table that DECLARES `/runs` (refused by
    // the build check — a double guard) still never serves the shell for it.
    const declaresRewrite = buildOfflineTable({
      features: [{ id: 'runs', dir: '/x', offline: { navigations: ['/runs'] } }],
      neverCache: NEVER, precache: Object.keys(FILES), version: 'nc',
    });
    expect(declaresRewrite.navigations).toEqual(['/runs']);
    const { w: w2, net: net2 } = await installedWith(declaresRewrite);
    net2.current = offline;
    await expect(w2.dispatch('/runs/r1', { mode: 'navigate' })).rejects.toThrow('Failed to fetch');
  });

  it('D4: never-cache, cross-origin and non-GET requests are not handled at all', async () => {
    const { w } = await installed();
    expect(await w.dispatch('/api/v1/runs')).toBeUndefined();
    expect(await w.dispatch('https://openwop-app-backend.run.app/events')).toBeUndefined();
    // A cross-origin ASSET path: same-origin, this would be served cache-first.
    expect(await w.dispatch('https://cdn.example/assets/index-A.js')).toBeUndefined();
    expect(await w.dispatch('/assets/index-A.js', { method: 'POST' })).toBeUndefined();
    expect(await w.dispatch('/unknown.json')).toBeUndefined();
    // The ENGINE's own subresource never-cache check: a runtime rule over `/api/**`
    // (refused by the build check — a double guard) still leaves `/api` alone,
    // while the same table's other rule is live (positive control).
    const coversApi = buildOfflineTable({
      features: [{ id: 'books', dir: '/x', offline: { navigations: ['/books'], runtime: [
        { match: '/api/**', strategy: 'swr', maxEntries: 5 },
        { match: '/bookai/fonts/**', strategy: 'swr', maxEntries: 5 },
      ] } }],
      neverCache: NEVER, precache: Object.keys(FILES), version: 'api',
    });
    const { w: w2 } = await installedWith(coversApi);
    expect(await w2.dispatch('/api/v1/runs')).toBeUndefined();
    expect(await w2.dispatch('/bookai/fonts/a.woff2')).toBeDefined();
  });

  it('D6: a hashed asset is served from cache, and a miss goes to the network unchanged', async () => {
    const { w, net } = await installed();
    net.current = offline;
    expect(await (await w.dispatch('/assets/Books-C.js'))!.text()).toBe('c1');
    await expect(w.dispatch('/assets/never-seen.js')).rejects.toThrow('Failed to fetch');
  });

  it('D6: after a deploy, the PREVIOUS version still serves an old tab\'s chunks; the one before is purged', async () => {
    const caches = new FakeCacheStorage();
    const run = async (version: string, files: Record<string, string>) => {
      const w = bootWorker(generateServiceWorker(tableFor(version, Object.keys(files))), site(files), caches);
      await w.lifecycle('install');
      await w.lifecycle('activate');
      return w;
    };
    const shells = async () => (await caches.keys()).filter((n) => n.includes('shell-')).sort();
    await run('v1', FILES);
    const w2 = await run('v2', { [SHELL_URL]: '<html>v2</html>', '/assets/index-B.js': 'b2' });
    expect(await shells()).toEqual([`${OFFLINE_CACHE_PREFIX}shell-v1`, `${OFFLINE_CACHE_PREFIX}shell-v2`]);
    expect(await (await w2.dispatch('/assets/index-A.js'))!.text()).toBe('a1');
    await run('v3', { [SHELL_URL]: '<html>v3</html>', '/assets/index-C.js': 'c3' });
    expect(await shells()).toEqual([`${OFFLINE_CACHE_PREFIX}shell-v2`, `${OFFLINE_CACHE_PREFIX}shell-v3`]);
  });

  it('D6: a precache extra is network-first with the precached copy as the offline fallback', async () => {
    const { w, net } = await installed();
    net.current = async () => new Response('<svg>new</svg>', { headers: { 'content-type': 'image/svg+xml' } });
    expect(await (await w.dispatch('/bookai/mark.svg'))!.text()).toBe('<svg>new</svg>');
    net.current = offline;
    expect(await (await w.dispatch('/bookai/mark.svg'))!.text()).toBe('<svg/>');
  });

  it('runtime swr: serves the cached copy, refreshes it, never stores HTML, and trims to maxEntries', async () => {
    const { w, net } = await installed();
    let n = 0;
    net.current = async (req) => {
      n += 1;
      if (new URL(req.url).pathname.endsWith('missing.woff2')) return new Response('<html/>', { headers: { 'content-type': 'text/html' } });
      return new Response(`font${n}`, { headers: { 'content-type': 'font/woff2' } });
    };
    expect(await (await w.dispatch('/bookai/fonts/a.woff2'))!.text()).toBe('font1');
    expect(await (await w.dispatch('/bookai/fonts/a.woff2'))!.text()).toBe('font1'); // cached, refreshed behind
    // The refresh LANDED: the next read serves the copy fetched behind the last one.
    expect(await (await w.dispatch('/bookai/fonts/a.woff2'))!.text()).toBe('font2');
    const runtime = w.caches.caches.get(`${OFFLINE_CACHE_PREFIX}runtime-v1`)!;
    const paths = () => [...runtime.store.keys()].map((u) => new URL(u).pathname);
    await w.dispatch('/bookai/fonts/missing.woff2');
    // Read BEFORE the trim runs again: with maxEntries 2 a stored HTML entry would
    // otherwise be evicted by b/c and the filter would never be observed.
    expect(paths()).not.toContain('/bookai/fonts/missing.woff2');
    await w.dispatch('/bookai/fonts/b.woff2');
    await w.dispatch('/bookai/fonts/c.woff2');
    expect(paths()).toEqual(['/bookai/fonts/b.woff2', '/bookai/fonts/c.woff2']);
  });
});

// ---------------------------------------------------------------------------
describe('ADR 0873 D13 — VITE_SW_LEGACY_CACHE_PURGE, the caches a previous worker left', () => {
  // What MyndHyve's Workbox worker (vite-plugin-pwa) left at its origin.
  const MYNDHYVE = 'workbox-*,js-chunks-v4,google-fonts-stylesheets,google-fonts-webfonts,firebase-api,images';

  /** Boot a worker with open window clients; records each claim() and navigate() in order. */
  function bootWithWindows(source: string, caches: FakeCacheStorage, urls: string[]) {
    const listeners: Record<string, ((e: unknown) => void)[]> = {};
    const navigated: string[] = [];
    const events: string[] = [];
    const windows = urls.map((url) => ({ url, navigate: async (to: string) => { navigated.push(to); events.push(`navigate ${to}`); return undefined; } }));
    const self = {
      location: new URL(ORIGIN),
      addEventListener: (type: string, fn: (e: unknown) => void) => { (listeners[type] ??= []).push(fn); },
      skipWaiting: () => undefined,
      clients: {
        claim: async () => { events.push('claim'); },
        // ClientQueryOptions.type defaults to 'window', as in a browser.
        matchAll: async (opts?: { type?: string }) => ((opts?.type ?? 'window') === 'window' ? windows : []),
        openWindow: async () => undefined,
      },
      registration: { navigationPreload: { enable: async () => undefined, disable: async () => undefined }, showNotification: async () => undefined },
    };
    new Function('self', 'caches', 'fetch', 'console', 'Request', source)(self, caches, site(FILES), console, WorkerRequest);
    async function activate() {
      const waits: Promise<unknown>[] = [];
      for (const fn of listeners.activate ?? []) fn({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
      await Promise.all(waits);
    }
    return { navigated, activate, events: () => [...events] };
  }

  it('unset or blank adds nothing: the worker text is byte-identical for every existing adopter', () => {
    expect(parseLegacyCachePurge(undefined)).toEqual({ names: [], prefixes: [] });
    expect(parseLegacyCachePurge(' , ')).toEqual({ names: [], prefixes: [] });
    expect(generateServiceWorker(null, { legacyCachePurge: parseLegacyCachePurge('') })).toBe(generateServiceWorker());
    expect(generateServiceWorker(tableFor('v1'), { legacyCachePurge: parseLegacyCachePurge(undefined) })).toBe(generateServiceWorker(tableFor('v1')));
    expect(generateServiceWorker()).not.toContain('LEGACY_CACHE_PURGE');
  });

  it('parses names and trailing-* prefixes, trimmed, deduplicated and sorted', () => {
    expect(parseLegacyCachePurge(` ${MYNDHYVE},images `)).toEqual({
      names: ['firebase-api', 'google-fonts-stylesheets', 'google-fonts-webfonts', 'images', 'js-chunks-v4'],
      prefixes: ['workbox-'],
    });
  });

  it.each([
    ['*', 'only a trailing *'],
    ['work*box', 'only a trailing *'],
    ['openwop-offline-shell-v1', 'own'],
    ['openwop-*', 'own'],
    ['o*', 'own'],
  ])('refuses %j', (value, message) => {
    expect(() => parseLegacyCachePurge(value)).toThrow(message);
  });

  it('deletes exactly the legacy caches, then reloads every open tab once', async () => {
    const caches = new FakeCacheStorage();
    for (const name of ['workbox-precache-v2-https://myndhyve.ai/', 'js-chunks-v4', 'images', 'images-v2', `${OFFLINE_CACHE_PREFIX}meta`, 'someone-elses-cache']) await caches.open(name);
    const source = generateServiceWorker(null, { legacyCachePurge: parseLegacyCachePurge(MYNDHYVE) });
    const w = bootWithWindows(source, caches, [`${ORIGIN}/`, `${ORIGIN}/dashboard?x=1`]);
    await w.activate();
    // The D11 purge still removes the worker's own offline caches; D13 removes the legacy ones; nothing else.
    expect((await caches.keys()).sort()).toEqual(['images-v2', 'someone-elses-cache']);
    expect(w.navigated).toEqual([`${ORIGIN}/`, `${ORIGIN}/dashboard?x=1`]);
    // The push handlers' own claim (sync, at dispatch), then D13 claims the tabs
    // BEFORE it navigates them: navigate() rejects on a client this worker does not control.
    expect(w.events()).toEqual(['claim', 'claim', `navigate ${ORIGIN}/`, `navigate ${ORIGIN}/dashboard?x=1`]);

    // A second activation (the next deploy) finds nothing and reloads nobody.
    const again = bootWithWindows(source, caches, [`${ORIGIN}/`]);
    await again.activate();
    expect(again.navigated).toEqual([]);
  });

  it('a browser that never ran the old app is never reloaded', async () => {
    const caches = new FakeCacheStorage();
    await caches.open('someone-elses-cache');
    const w = bootWithWindows(generateServiceWorker(null, { legacyCachePurge: parseLegacyCachePurge(MYNDHYVE) }), caches, [`${ORIGIN}/`]);
    await w.activate();
    expect(w.navigated).toEqual([]);
    expect(await caches.keys()).toEqual(['someone-elses-cache']);
  });

  it('runs beside the offline engine without touching its caches', async () => {
    const caches = new FakeCacheStorage();
    await caches.open('js-chunks-v4');
    const source = generateServiceWorker(tableFor('v1'), { legacyCachePurge: parseLegacyCachePurge(MYNDHYVE) });
    const w = bootWorker(source, site(FILES), caches);
    await w.lifecycle('install');
    await w.lifecycle('activate');
    const names = await caches.keys();
    expect(names).not.toContain('js-chunks-v4');
    expect(names.some((n) => n.startsWith(`${OFFLINE_CACHE_PREFIX}shell-v1`))).toBe(true);
  });
});

describe('ADR 1031 — offline declarations from adopter features', () => {
  it('reads src/adopter/features/<id>/offline.ts beside a routes.tsx, keyed by directory; ignores a dir without routes.tsx', () => {
    const root = mkdtempSync(join(tmpdir(), 'owp-swadopter-'));
    const registry = join(root, 'src', 'features', 'registry.ts');
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, '');
    for (const [dir, files] of [['with-routes', ['routes.tsx', 'offline.ts']], ['no-routes', ['offline.ts']]] as const) {
      mkdirSync(join(root, 'src', 'adopter', 'features', dir), { recursive: true });
      for (const f of files) writeFileSync(join(root, 'src', 'adopter', 'features', dir, f), '');
    }
    expect(findOfflineDeclarationFiles('', registry).map((f) => f.id)).toEqual(['with-routes']);
  });
});
