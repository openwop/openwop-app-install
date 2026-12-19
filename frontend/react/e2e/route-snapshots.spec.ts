import { test, expect, type APIResponse, type Page } from '@playwright/test';
import { assertVisualRenderer, pinnedConnectOptions } from './support/visualGuard.js';
import { API } from './support/session.js';
import { serveFontsLocally } from './support/localFonts.js';
import { serveFilmLocally } from './support/localFilm.js';

// The visual specs render in the pinned image's browser when OPENWOP_E2E_PINNED_WS
// names it (ADR 0863 D9 P5). Worker-scoped, so it sits at file level.
test.use(pinnedConnectOptions());

/**
 * Critical-route visual snapshots (ADR 0510 Phase 2, DSA-031 — route half).
 *
 * PROMOTED to the merge gate 2026-08-16 (DSYS-4): the ADR 0509 bar — proven
 * deterministic across consecutive runs — was met with TWO consecutive green
 * runs in the MERGE-GATE lane's own environment (ci.sh's backend boot,
 * OPENWOP_DEMO_MODE=true — the first promotion attempt collected evidence in
 * the e2e-routes lane, whose demo-OFF boot renders DIFFERENT chat pixels:
 * one baseline set cannot serve two environments, so the spec was REMOVED
 * from the ci:full lane list and the default lane owns it alone). Before
 * that, three real nondeterminism sources were fixed rather than masked
 * (none was a maskable timestamp):
 *   1. the live font CDN (the promoted visual spec's six-flake lesson) —
 *      now served locally;
 *   2. a 5s screenshot timeout too tight for the ~3 MB builder capture —
 *      now 30s;
 *   3. the BYOK operator fineprint forking on `developer-tools`' boot-
 *      environment-dependent default and a two-fetch state join — the toggle
 *      is now pinned via the harness helper and the DOM state awaited.
 * Masks remain reserved for truly nondeterministic content (relative
 * timestamps); layout and controls are never masked — a mask cannot fix a
 * layout shift, which is what all three sources actually produced.
 */

const ROUTES: Array<{ route: string; name: string; anonymous?: boolean; boundKey?: boolean }> = [
  { route: '/', name: 'public-home', anonymous: true },
  { route: '/dashboard', name: 'dashboard' },
  { route: '/chat', name: 'chat' },
  // The gate host seeds no managed key, so `chat` above is the BYOK gate and has
  // never seen the chat itself — the 2026-10-07 welcome redesign (#4583) passed
  // this spec with zero pixel change. Binding a key reaches the welcome screen:
  // header, hierarchy, the none-installed workflow line, hint and composer. Its
  // workflow CARDS and agent PILLS stay uncovered — the pinned chain-pack fixture
  // has none of the four starter templates and the workspace no `user.*` agents;
  // covering them means growing those shared fixtures, a separate decision.
  { route: '/chat', name: 'chat-welcome', boundKey: true },
  { route: '/builder', name: 'builder' },
  { route: '/access?tab=appearance', name: 'appearance' },
];

async function login(page: Page): Promise<string> {
  const res = await page.request.post(`${API}/test/login`, { data: { email: 'route-snap@e2e.test' } });
  expect(res.status(), await res.text()).toBe(201);
  const tenantId = ((await res.json()) as { user?: { tenantId?: string } }).user?.tenantId;
  if (!tenantId) throw new Error('route-snap login returned no tenant');
  return tenantId;
}

/**
 * Pin a toggle for THIS spec's own tenant only (README trap 4; the
 * pair-canvas.spec.ts pattern) — this used to write the GLOBAL
 * `developer-tools` row and never restore it. Returns an undo for `finally`.
 */
type ToggleConfig = Record<string, unknown> & { tenantOverrides?: Record<string, unknown> };
async function pinTenantToggle(page: Page, id: string, tenantId: string): Promise<() => Promise<void>> {
  const url = `${API}/feature-toggles/admin/configs/${encodeURIComponent(id)}`;
  const write = async (status: 'on' | null): Promise<void> => {
    // The config is ONE global row holding every tenant's override, and the PUT is
    // compare-and-swap. Two workers pinning the same toggle for different tenants
    // race, and the loser gets a 409. Read again and re-apply: only this tenant's
    // key changes, so the retry cannot undo the other worker's write.
    const attempt = async (): Promise<APIResponse> => {
      const get = await page.request.get(url);
      expect(get.status(), `read toggle ${id}: ${await get.text()}`).toBe(200);
      const config = (await get.json()) as ToggleConfig;
      const overrides = { ...(config.tenantOverrides ?? {}) };
      if (status) overrides[tenantId] = { status };
      else delete overrides[tenantId];
      return page.request.put(url, { data: { ...config, id, tenantOverrides: overrides } });
    };
    let put = await attempt();
    for (let retry = 0; retry < 5 && put.status() === 409; retry += 1) put = await attempt();
    expect(put.status(), `${status ? 'pin' : 'unpin'} ${id} for ${tenantId}: ${await put.text()}`).toBe(200);
    const saved = (await put.json()) as ToggleConfig;
    if (status) expect(saved.tenantOverrides?.[tenantId]).toMatchObject({ status });
    else expect(saved.tenantOverrides?.[tenantId]).toBeUndefined();
  };
  await write('on');
  return () => write(null);
}

/** A workspace with a bound key, so `/chat` renders the chat rather than the BYOK
 *  gate. One workspace PER THEME: the welcome's first-run checklist is per-tenant
 *  state, and a shared tenant would let the light run change what dark renders.
 *  Nothing dispatches — the key only has to be stored and bound. */
async function loginWithBoundKey(page: Page, theme: string): Promise<void> {
  const res = await page.request.post(`${API}/test/login`, {
    data: { email: `route-snap-welcome-${theme}@e2e.test`, tenantId: `ws-route-snap-welcome-${theme}` },
  });
  expect(res.status(), await res.text()).toBe(201);
  const ref = 'openai:route-snap';
  const put = await page.request.post(`${API}/byok/secrets`, { data: { credentialRef: ref, value: 'sk-route-snap-0123456789abcdef' } });
  expect(put.status(), await put.text()).toBeLessThan(300);
  const bind = await page.request.put(`${API}/byok/active-config`, { data: { provider: 'openai', model: 'gpt-5.6-terra', credentialRef: ref } });
  expect(bind.status(), await bind.text()).toBeLessThan(300);
}

test.describe('critical-route visual snapshots (ci:full)', { tag: '@visual' }, () => {
  test.describe.configure({ timeout: 120_000 });
  // Baselines exist for a local browser on darwin and for the version-pinned
  // Playwright image's browser (ADR 0863 D9 P5). Any other renderer fails with the
  // remedy named, BEFORE a pixel compare that could only mislead — and never
  // silently skips (the ci.sh browser-lane rule).
  test.beforeAll(({ browser }) => assertVisualRenderer(browser, 'route snapshots', 'route-snapshots.spec.ts'));
  test.use({ viewport: { width: 1280, height: 900 } });

  for (const { route, name, anonymous, boundKey } of ROUTES) {
    for (const theme of ['light', 'dark'] as const) {
      // H100 — `/builder` is ADVISORY, and the reason is that the assertion is
      // currently FALSE, not that the page is broken.
      //
      // MEASURED 2026-08-18, four contexts, four heights:
      //
      //     committed baseline        15959
      //     single-spec run           15873
      //     full-suite harness        16164
      //     ci.sh, unrelated branch   16318
      //
      // CORRECTION, same day, after row-diffing the PNGs and checking the
      // ancestry — the original text here said "none of them the committed
      // baseline … there is no such value", and that OVERSTATED the problem.
      // THREE of the four are COMMIT DIFFERENCES, not nondeterminism:
      //
      //   15959  pre-#3333 — the `agent-knowledge` card did not exist yet
      //   16164  pre-#3348
      //   16318  post-#3348 — `a78c543e6` rewrote the knowledge chain-pack
      //          descriptions (`git log -S "CARRYING THE ANSWER TEXT"`;
      //          ancestry `9c9ca714b < a78c543e6 < 7ff4c6354`)
      //
      // Only `15873` vs `16164` is genuine: the SAME TREE rendered twice, with
      // different `csm-ops` pack text. We had been comparing renders across four
      // commits and calling the variance nondeterminism.
      //
      // The conclusion survives the correction and is if anything better
      // founded: a baseline is only meaningful against a STATED COMMIT, and
      // these were not. Re-recording now would produce a number only the
      // recording context reproduces — green for its author, red for everyone
      // else — which is exactly how we got four numbers and no shared one.
      //
      // This is the `@serial`/collab shape and takes the same remedy: it still
      // RUNS and is still REPORTED, it just does not fail the gate. Deleting or
      // skipping it would be worse — ci.sh's own words, "a quarantine that stops
      // a test executing is indistinguishable from deleting it a few months
      // later." Merging through a red gate would be worse still: the next person
      // inherits a red they are expected to know is fine, which is
      // indistinguishable from a red nobody has looked at (#3050 is the standing
      // record — five commits went through last time).
      //
      // THE OPEN QUESTION ABOVE IS ANSWERED (ADR 0626, 2026-09-02). It asked
      // whether the height tracked what had finished LOADING (H86) or the
      // ENVIRONMENT (H87). Neither survived:
      //
      //   - H86 was already fixed by #3365 — the `[data-chains-state="ready"]`
      //     wait below. (The sentence this replaces still described the pre-#3365
      //     `waitForTimeout(1500)` as the pack-list wait; the generic 1500ms
      //     settle that remained was replaced by a loading-signal wait in wave 53. A comment outliving the code it describes is how
      //     that hypothesis stayed "open" for two weeks after it was closed.)
      //   - H87 was addressed by DSYS-4's dedicated pack dir in ci.sh.
      //   - The residual variance was neither: it was REPOSITORY CONTENT. Two
      //     independent gate-condition runs on one commit were pixel-identical
      //     (A ≡ B ⇒ deterministic), while every difference ACROSS commits
      //     tracked `examples/workflow-chain-packs` — three added packs
      //     (15959→17598px), then a reworded `people-hr` description one day
      //     later (→17946px).
      //
      // So the fix was not a better wait but a smaller input: ci.sh now boots
      // this lane against the pinned fixture in `e2e/fixtures/chain-packs` with
      // the in-tree examples root dropped, so the gallery is a function of THIS
      // SPEC. Re-recording is legitimate again — but only as the last step of a
      // change that intends the pixels to move, never to clear a red.
      //
      // Still `@advisory` only because promoting it is a separate decision
      // (ADR 0626 §P2): the objection to promoting — "the baseline can be
      // invalidated by a commit that never touches /builder" — is now gone, so
      // promotion is unblocked and wants a few stability runs behind it.
      const advisory = name === 'builder' ? { tag: '@advisory' } : {};
      test(`${name} @${theme}`, advisory, async ({ page, context }) => {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        // DSYS-4 — the promoted visual spec's own lesson (six webfont
        // NetworkError flakes): never depend on the live font CDN in a
        // pixel-compared run.
        await serveFontsLocally(page);
        // ADR 0762 — the public home's film poster, same rule as the fonts.
        await serveFilmLocally(page);
        let undoToggle: (() => Promise<void>) | null = null;
        try {
          if (anonymous) await context.clearCookies();
          else if (boundKey) await loginWithBoundKey(page, theme);
          else {
            const tenantId = await login(page);
            // DSYS-4 stability evidence, runs 1-3 finding: the BYOK gate's
            // operator fineprint renders on `useFeatureAccess('developer-tools')`
            // — whose DEFAULT is `demoMode() ? 'on' : 'off'`, i.e. decided by the
            // booted backend's environment, and whose client state applies only
            // after TWO fetches join. Pixel determinism therefore needs the
            // toggle PINNED (per tenant — `pinTenantToggle`) and the
            // DOM state awaited — a mask cannot fix a layout shift, and a settle
            // timeout cannot fix a boot-environment fork.
            if (name === 'chat') undoToggle = await pinTenantToggle(page, 'developer-tools', tenantId);
          }
          // The dashboard lede picks Morning/Afternoon/Evening from
          // `new Date().getHours()`. MEASURED 2026-10-08: rendering "Good
          // morning." against the evening baseline still PASSES — the swap is
          // under the 0.001 ratio — so this never reddened the gate; it silently
          // spent the diff budget by hour of day. Pin the hour to the baseline's
          // slot (evening) so the capture does not depend on when the gate runs.
          // Only getHours moves, not Date.now, so relative timestamps are
          // unaffected.
          if (route === '/dashboard') {
            await page.addInitScript(() => { Date.prototype.getHours = function getHours() { return 20; }; });
          }
          await page.goto(route);
          if (name === 'chat') {
            await page.waitForSelector('.byok-section-fineprint--operator', { state: 'attached', timeout: 30_000 });
          }
          if (boundKey) await page.waitForSelector('.welcome-home', { timeout: 30_000 });
          await page.waitForSelector('main#main-content, main#public-main');
          // The public home passes through four skeleton stages inside
          // `main#public-main` (auth, the front-page pointer, the lazy chunk, the
          // CMS page fetch), so the shell selector above matches long before the
          // page exists. Under parallel workers on a cold boot the capture landed
          // on the placeholder (764px against the 5250px baseline). Wait for the
          // rendered page with no skeleton left in it.
          if (anonymous) {
            await page.waitForSelector('main#public-main .cms-public-page', { timeout: 30_000 });
            await page.waitForFunction(() => !document.querySelector('main#public-main .skeleton'), null, { timeout: 30_000 });
          }
          // ADR 0844 — dashboard tiles mount lazily (`LazyMount`, a 200px
          // IntersectionObserver margin), and the taller home puts the last row
          // just past that line at 1280×900. Whether it mounted then depended on
          // whether the tiles above were still short skeletons when the observer
          // ran — a race. Scroll every tile into view so all of them mount, then
          // wait for every one to finish loading: the baseline is the whole page,
          // loaded, regardless of timing.
          if (route === '/dashboard') {
            await page.waitForSelector('.dash-tile', { timeout: 30_000 });
            for (const tile of await page.locator('.dash-tile').all()) await tile.scrollIntoViewIfNeeded();
            await page.waitForFunction(() => !document.querySelector('.dash-tile .skeleton-rows, .dash-tile .skeleton'), null, { timeout: 30_000 });
            await page.evaluate(() => window.scrollTo(0, 0));
          }
          // H86 — `/builder` populates its template gallery from an unchained
          // `listChainTemplates()` promise, so the settle timeout below samples
          // whatever had rendered rather than a determinate DOM. Wait for the
          // gallery to REPORT itself loaded instead.
          //
          // WHAT THE EVIDENCE ACTUALLY IS, stated at the strength we have: ONE
          // pair. `15873` and `16164` are the same tree rendered twice, differing
          // in `csm-ops` pack text. Only `data-chains-state` is waited on because
          // it is the only population shown to vary; `data-list-state` and
          // `data-fleet-state` exist on the same element as instrumentation, and
          // the fleet one CANNOT be waited on regardless — `fleetFigures` is empty
          // both before the fetch lands and on a host with no runs, so a visual
          // proxy cannot tell "not yet" from "never".
          if (route === '/builder') {
            await page.waitForSelector('[data-chains-state="ready"]', { timeout: 30_000 });
          }
          await page.evaluate(() => document.fonts.ready);
          await page.addStyleTag({ content: '* { caret-color: transparent !important; }' });
          // Settle on SIGNALS, not a sleep (this was `waitForTimeout(1500)`): no
          // loading placeholder left in the captured region, then two animation
          // frames. `toHaveScreenshot` itself then waits for two identical frames.
          // Not networkidle — SSE/polling never idles.
          await page.waitForFunction(() => !document.querySelector(
            'main .skeleton, main .skeleton-rows, main [aria-busy="true"], main .inline-state--loading, .admin-content[role="status"]',
          ), null, { timeout: 30_000 });
          await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
          await page.evaluate((t) => {
            document.documentElement.classList.remove('theme-light', 'theme-dark');
            document.documentElement.classList.add(`theme-${t}`);
          }, theme);
          // The appearance route lives inside the shared admin shell. Its rail is
          // covered by admin-governance.spec.ts and legitimately changes when a
          // parallel feature test toggles an admin destination (for example
          // kicktodo-core adds the System operations group). Keep this route's
          // pixel contract on the page it owns instead of shared mutable chrome.
          const main = route === '/access?tab=appearance'
            ? page.locator('.admin-content').first()
            : page.locator('main#main-content, main#public-main').first();
          // No masks yet — add per PROVEN flake (relative timestamps are the
          // expected class), never preemptively broad.
          //
          // HONEST CEILING — the budget. `maxDiffPixelRatio: 0.001` is a ratio of
          // the WHOLE capture: ≈1,319 px on the 1032×1278 dashboard, ≈7,060 px on
          // the 1280×5516 public home. A COPY-level regression slips under it:
          // wave 53 changed the dashboard lede ("…work stands." → "…work stood.")
          // and both dashboard cases stayed green (probe w53g3-rs-dashboard-copy),
          // as "Good morning" vs the evening baseline did on 2026-10-08. What this
          // DOES catch is layout and token regressions (probe
          // w53g3-rs-byok-fineprint-shift: a 36px shift of the BYOK operator
          // fineprint reddened both chat cases). Copy belongs to unit tests; a
          // measured tightening of this budget is a filed grade-code row.
          await expect(main).toHaveScreenshot(`route-${name}-${theme}.png`, {
            animations: 'disabled', timeout: 30_000,
            maxDiffPixelRatio: 0.001,
          });
        } finally {
          if (undoToggle) await undoToggle();
        }
      });
    }
  }
});
