import { defineConfig, devices } from '@playwright/test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { snapshotPathTemplate } from './e2e/snapshotPaths';

// An adopter's own baselines in e2e/brand-snapshots/ replace upstream's (see snapshotPaths.ts).
// Playwright's loader gives this module a `file:` URL, but vitest's jsdom environment does not
// (e2eLaneWiring.test.ts imports this config). Calling fileURLToPath on that throws when the
// config loads, so fall back to the frontend dir, which is the cwd for both Playwright and vitest.
const E2E_URL = new URL('./e2e', import.meta.url);
const E2E_DIR = E2E_URL.protocol === 'file:' ? fileURLToPath(E2E_URL) : resolve(process.cwd(), 'e2e');
const SNAPSHOT_PATH_TEMPLATE = snapshotPathTemplate(E2E_DIR);
const E2E_IGNORE = (process.env.OPENWOP_E2E_IGNORE ?? '').split(',').map((f) => f.trim()).filter(Boolean).map((f) => `**/${f}`);

/**
 * PER-WORKTREE PORT. Several checkouts of this repo run side by side, and a
 * fixed :5173 means they contend for one dev server — which, with server reuse
 * on, meant a suite could bind to ANOTHER worktree's app and pass without ever
 * executing your code. Set OPENWOP_E2E_PORT to give a worktree its own.
 */
const E2E_PORT = Number(process.env.OPENWOP_E2E_PORT ?? '5173');
const E2E_ORIGIN = `http://localhost:${E2E_PORT}`;

/**
 * Playwright e2e config (GAP-ANALYSIS E16). Boots the Vite dev server and runs
 * the smoke specs in e2e/. NOTE: requires browsers once via
 * `npx playwright install chromium`, and a backend on :8080 (or
 * OPENWOP_DEV_PROXY_TARGET) for the data-dependent specs. Kept out of the
 * default `npm test` (vitest) — run with `npm run test:e2e`.
 */
export default defineConfig({
  // Grade-trio finding 3: with the default `updateSnapshots: 'missing'`, a
  // machine with no baseline for its platform (a Linux adopter — the
  // committed set is -darwin) WRITES fresh baselines on the first failing
  // run, and the second run goes green against them: the visual gate
  // self-certifies whatever that box rendered. 'none' makes a missing
  // baseline fail identically on every run instead.
  updateSnapshots: 'none',
  testDir: './e2e',
  // ADR 1210 D1: the gate holds the visual specs out of a run whose pinned browser is
  // not running (scripts/ci.sh names them here) and fails once, by name, instead of
  // failing every screenshot with "snapshot doesn't exist".
  ...(E2E_IGNORE.length ? { testIgnore: E2E_IGNORE } : {}),
  ...(SNAPSHOT_PATH_TEMPLATE ? { snapshotPathTemplate: SNAPSHOT_PATH_TEMPLATE } : {}),
  fullyParallel: true,
  // Release slots budget the entire process tree, including Chromium. Leave
  // Playwright's default width intact unless the operator supplies a cap.
  workers: process.env.OPENWOP_E2E_WORKERS ? Number(process.env.OPENWOP_E2E_WORKERS) : undefined,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: 'list',
  use: {
    baseURL: E2E_ORIGIN,
    trace: 'on-first-retry',
    // E2E-ORDER-1 — the Google Fonts CDN never reaches a browser in this lane.
    // `index.html` loads a RENDER-BLOCKING stylesheet from fonts.googleapis.com,
    // so a request that HANGS (not one that fails) holds first paint and the
    // `load` event for as long as it hangs. MEASURED 2026-10-18: with that one
    // request stalled 45 s, `page.goto('/boards')` never reached "load" in 30 s
    // and `main#main-content` became visible only at 45.4 s — the exact shape of
    // the gate's "page never renders" reds (smoke /boards, viewport /agents and
    // /inbox, keyboard Ctrl+K), each on a different spec. `localFonts.ts` fixed
    // this in 2026-08 for the two visual specs only; the other ~25 still fetched
    // the CDN on every page load. A resolver rule covers every context,
    // `browser.newContext()` ones included: the hosts fail INSTANTLY
    // (ERR_NAME_NOT_RESOLVED), the stylesheet errors and render proceeds on the
    // fallback stack. `page.route` intercepts BEFORE resolution, so a spec that
    // calls `serveFontsLocally(page)` still gets the vendored faces (measured:
    // 8 faces loaded under this rule).
    launchOptions: {
      args: ['--host-resolver-rules=MAP fonts.googleapis.com ~NOTFOUND, MAP fonts.gstatic.com ~NOTFOUND'],
    },
    // ADR 0375 — '/' shows the MARKETING front page to a first-time anonymous
    // visitor when a backend is reachable (the runtime pointer resolves
    // enabled). The e2e specs exercise the APP shell, so every default context
    // starts with the product's own "this browser has entered the app" marker —
    // exactly what a real browser has after any demo entry or deep link.
    // (Specs that create their own contexts via browser.newContext() don't
    // inherit this; they log in, which also keeps '/' in-app.)
    storageState: {
      cookies: [],
      origins: [
        {
          origin: E2E_ORIGIN,
          localStorage: [{ name: 'openwop:app-entered', value: '1' }],
        },
      ],
    },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npm run dev -- --port ${E2E_PORT} --strictPort`,
    url: E2E_ORIGIN,
    // REUSE IS OFF BY DEFAULT, and this is not a performance oversight.
    //
    // With `reuseExistingServer: !CI`, a run in ANY worktree silently binds to
    // whatever already holds :5173 — which, with several parallel checkouts, is
    // routinely a DIFFERENT COPY OF THE APP. That is not a flake; it is a green
    // suite that never executed your code. It was caught by sabotage: deleting
    // `<GlobalLiveRegion/>` from the shell left all three specs passing, because
    // they were testing another worktree's server.
    //
    // A test that cannot fail when you break the thing it tests is worse than no
    // test, so correctness wins over the seconds reuse saves. Opt back in
    // explicitly with OPENWOP_E2E_REUSE_SERVER=1 when you know the server is
    // yours (e.g. iterating on one spec against your own `npm run dev`).
    reuseExistingServer: process.env.OPENWOP_E2E_REUSE_SERVER === '1',
    timeout: 120_000,
    // The e2e session is a COOKIE session (test/login mints `__session`), but the
    // client's default authMode is 'bearer', where `fetchOpts` attaches no
    // `credentials` — every page-side API fetch was silently anonymous (collab's
    // org list came back empty; only demo-mode anon-owner grants masked it
    // elsewhere). Cookie mode makes the page fetches carry the session, matching
    // the deployed cookie posture.
    env: { VITE_OPENWOP_AUTH_MODE: 'cookie' },
  },
});
