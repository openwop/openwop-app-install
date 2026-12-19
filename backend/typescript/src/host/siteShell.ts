/**
 * The platform SPA shell (ADR 0384 Phase 4, ADR 0812 P3b): the cached `index.html`
 * every human document request on the platform origin is answered with, and the
 * shared-root shell route `registerAllRoutes` mounts BEFORE every route module.
 *
 * Core-shrink S10 (ADR 1241, user decision U4): moved here, unchanged, from
 * `features/publishing/routes.ts`, because no app serves a deep-link navigation
 * without it. The publishing feature keeps the document doors (`/`, `/p/:slug`,
 * `/pricing`, `/blog`), which read CMS pages, and serves this shell through
 * {@link spaShellHtml}. ONE shell owner (this file), ONE cache per process.
 */
import { isProtocolClient, isVendorPath, v2MountedRootPrefixes } from '../middleware/protocolVersion.js';
import { readFile } from 'node:fs/promises';
import type { Express, NextFunction, Request, Response } from 'express';
import { createLogger } from '../observability/logger.js';
import { throttleLog } from '../observability/logSampler.js';

/** The SPA shell for human document requests on the platform origin (Phase 4).
 *  Two delivery modes (URL preferred — the Cloud Run image does NOT bundle
 *  `frontend/react/dist`, so a file path only works with a mounted volume):
 *    - OPENWOP_SPA_SHELL_URL — fetch the shell (Firebase Hosting's static
 *      `/index.html`; rewrites never apply to existing static files, so no
 *      loop) and cache it with a conditional TTL refresh
 *      (OPENWOP_SPA_SHELL_TTL_S, default 60 s). A refresh failure serves the
 *      last-good shell (stale beats broken).
 *
 *      **CORRECTION (2026-08-03).** This block used to claim the cache
 *      "SELF-HEALS the stale-asset-hash hazard". It heals only AFTERWARDS —
 *      during the TTL the hazard is live, and `/` is genuinely broken for
 *      anonymous visitors (Hosting prunes the old build's assets, so the
 *      cached shell points at a bundle that 404s into the SPA rewrite and
 *      comes back as `text/html`). Calling that self-healing hid a real
 *      outage; the TTL is now short and revalidation conditional so the
 *      window is ~60 s instead of ~5 min.
 *
 *      **CORRECTION (2026-08-08) — "the window is ~60 s" was ALSO false, and
 *      for a reason the TTL cannot express.** Measured in production: `/`
 *      served a pruned bundle for 16+ MINUTES, across repeated probes, and
 *      recovered only when new instances were forced. Cloud Logging for the
 *      window showed 10 `human_shell` lines and ZERO `spa_shell_fetch_failed`
 *      — the refresh had not failed, it had NEVER SETTLED.
 *
 *      Cause: the refresh was fire-and-forget, and Cloud Run runs this service
 *      with `cpu-throttling=true`, so after a response is flushed the instance
 *      gets ~no CPU and a detached continuation may never resume. The promise
 *      stayed pending, `shellRefreshing` was never cleared, and the old guard
 *      `(expired && !shellRefreshing)` then disabled EVERY later refresh for
 *      the life of that instance. One starved continuation = a permanently
 *      stale shell, with no error anywhere.
 *
 *      Fixed in two places, because either alone is insufficient:
 *        - the refresh is AWAITED (bounded by SHELL_REFRESH_AWAIT_MS) so the
 *          fetch finishes inside a request, the only place CPU is guaranteed;
 *        - an in-flight refresh older than SHELL_REFRESH_WEDGE_MS no longer
 *          blocks a new one, so a starved promise can never be permanent.
 *
 *      Why the tests missed it: Node in a test always has CPU, so the detached
 *      promise settled inside the 100 ms sleep the old cases used. They
 *      asserted a runtime the production host does not provide. The regression
 *      cases in `adr0384-shell-url.test.ts` now drive a NEVER-ANSWERING origin,
 *      which is the faithful shape.
 *
 *      NOT DONE, deliberately: validating the shell's referenced assets before
 *      caching. It does not fix this — the shell and its assets are consistent
 *      at fetch time and only go dangling when a LATER deploy prunes them — so
 *      it would add per-refresh cost and a new way to reject a good shell
 *      (against this module's "stale beats broken" posture) while leaving the
 *      actual window untouched. The window is closed by revalidating often,
 *      not by inspecting harder.
 *
 *      Note the client-side `vite:preloadError` reload in `frontend/react/src/
 *      main.tsx` does NOT cover this case and cannot: it ships inside the very
 *      entry bundle that fails to load, so it recovers stale LAZY chunks (a tab
 *      left open across a deploy) but never a dangling entry reference.
 *    - OPENWOP_SPA_SHELL_FILE — a readable file path; read once per process.
 *  Neither configured → null (the route 404s; the hosting rewrite must not be
 *  flipped without one — DEPLOY.md). */
const log = createLogger('publishing.prerender');

let shellCache: string | null | undefined;
let shellFetchedAt = 0;
let shellRefreshing: Promise<void> | null = null;
/** When the in-flight refresh STARTED — the wedge bound is measured from this. */
let shellRefreshStartedAt = 0;
/** The upstream ETag of the cached shell, for conditional revalidation. */
let shellEtag: string | null = null;
/**
 * ADR 1224 D3: when this instance last saw the cached shell's bundle answer as
 * JavaScript (a bundle check), or 0 when it has not; and when it last served
 * the cached shell to a request. `spa_shell_changed` reports
 * `lastServedAt - bundleOkAt` as `staleForMs`: the longest this instance may
 * have served a shell whose bundle was already gone. Idle time counts for
 * nothing, because no one was served then. `null` when no check saw the old
 * bundle live, so "unknown" never reads as a measured zero.
 */
let bundleOkAt = 0;
let lastServedAt = 0;

/** How long a cached shell may serve before it is revalidated.
 *
 *  DEFAULT 60s, lowered from 300s (2026-08-03) because this TTL **is** the
 *  public `/` outage window, not merely a freshness knob: Hosting PRUNES the
 *  previous build's hashed assets on deploy, so a shell cached from before a
 *  frontend deploy references a bundle that no longer exists. The request then
 *  falls through Hosting's SPA rewrite and returns `index.html` as
 *  `200 text/html`, the browser refuses it under strict MIME checking, and the
 *  SPA never boots for anonymous visitors on `/`. Verified live 2026-08-02.
 *
 *  Refreshes send `If-None-Match`. **MEASURED 2026-08-03: Firebase Hosting
 *  does NOT honour it for this file** — it answers a conditional GET with a
 *  full 200 + body (consistent with the `no-cache, no-store, must-revalidate`
 *  it serves the shell with). So on THIS host the validator buys nothing today
 *  and the window reduction comes from the shorter TTL alone; the header is
 *  kept because it is standards-correct, costs nothing, and pays off on a
 *  white-label host that does answer 304 (adopters pick their own — WHITE-LABEL.md).
 *  Do not re-justify a short TTL with "304s are cheap": at 60 s this is one
 *  ~7 KB GET per minute per instance, which is affordable on its own terms.
 *  The floor is deliberately not zero (that would make every `/` miss block on
 *  an upstream fetch). */
function shellTtlMs(): number {
  const raw = Number(process.env.OPENWOP_SPA_SHELL_TTL_S);
  return (Number.isFinite(raw) && raw > 0 ? raw : 60) * 1000;
}

async function fetchShellFromUrl(url: string, opts: { bust?: boolean } = {}): Promise<void> {
  try {
    // Conditional when we already hold a shell: Hosting answers 304 with no
    // body for the common "nothing changed" case, so refreshing often is cheap.
    // #5840 — a refresh forced because the cached bundle is gone also busts any
    // cache between here and Hosting, so it cannot be handed the same stale shell.
    const target = opts.bust ? withCacheBust(url) : url;
    const res = await fetch(target, {
      signal: AbortSignal.timeout(5000),
      ...(opts.bust
        ? { headers: { 'cache-control': 'no-cache' } }
        : shellEtag && shellCache ? { headers: { 'if-none-match': shellEtag } } : {}),
    });
    if (res.status === 304 && shellCache) {
      shellFetchedAt = Date.now(); // unchanged upstream — keep the body, restart the clock
      return;
    }
    if (!res.ok) throw new Error(`status ${res.status}`);
    const body = await res.text();
    // A shell must look like an HTML document — never cache an error page.
    if (!/<!doctype html>/i.test(body)) throw new Error('not an html document');
    const previous = typeof shellCache === 'string' ? shellBundlePath(shellCache, url) : undefined;
    shellCache = body;
    shellEtag = res.headers.get('etag');
    shellFetchedAt = Date.now();
    // ADR 1224 D3: one line per release per instance, written AFTER the cache
    // holds the new shell, so `bundle` is what this instance now serves. No
    // tenant or request data.
    const bundle = shellBundlePath(shellCache, url); // read back from the cache: what is served now
    if (previous !== undefined && bundle !== previous) {
      log.info('spa_shell_changed', {
        // `reasonCode`, not `reason`: the logger hashes `reason` as free text (ADR 0900 D2).
        reasonCode: opts.bust ? 'shell_changed_bundle_gone' : 'shell_changed_ttl',
        staleForMs: bundleOkAt > 0 ? Math.max(0, lastServedAt - bundleOkAt) : null,
        bundle: bundle ?? null,
        previous,
      });
      bundleOkAt = 0;
    }
  } catch (err) {
    log.warn('spa_shell_fetch_failed', { url, error: err instanceof Error ? err.message : String(err) });
    // Keep any last-good shell (stale beats broken); first fetch failure → null.
    if (shellCache === undefined) shellCache = null;
    shellFetchedAt = Date.now(); // back off a full TTL before retrying
  }
}

/**
 * An in-flight refresh may block a NEW one for only this long.
 *
 * INCIDENT 2026-08-08. The refresh below used to be pure fire-and-forget, and on
 * Cloud Run that means it may NEVER RUN: the service sets
 * `run.googleapis.com/cpu-throttling=true`, so once a response is flushed the
 * instance gets ~no CPU and a detached continuation simply does not resume. The
 * promise never settles, `shellRefreshing` is never cleared, and the guard
 * `(expired && !shellRefreshing)` then disables EVERY future refresh for the life
 * of that instance.
 *
 * Measured, not inferred: `/` served a pruned bundle for 16+ minutes across
 * repeated probes while Cloud Logging showed 10 `human_shell` lines and ZERO
 * `spa_shell_fetch_failed` — the fetch had not failed, it had never settled. Only
 * forcing new instances cleared it.
 *
 * The unit tests did not catch it because Node in a test has ample CPU, so the
 * detached promise always settled inside a 100 ms sleep. The test asserted a
 * runtime the production host does not provide.
 */
const SHELL_REFRESH_WEDGE_MS = 15_000;
/**
 * How long a request will WAIT for an expiry refresh before serving the stale
 * shell. This is the other half of the fix: on a CPU-throttled host the ONLY
 * reliable place to finish the fetch is inside a request, so the refresh is now
 * awaited — but bounded, so the hot path can never block on a slow origin. The
 * fetch to Hosting measures ~100 ms, well inside this.
 */
const SHELL_REFRESH_AWAIT_MS = 1_000;

/**
 * #5840 — how often a cached shell's own bundle is checked between TTL refreshes.
 *
 * MEASURED on a white-label (casavoga-prod): after a hosting release the cached
 * shell named a bundle the release had pruned, so the browser got `text/html` for
 * it and the page stayed blank. That lasted ~1 min (one TTL) on 2026-11-13 and
 * 2026-11-15, and 6+ min on one instance on 2026-11-12 with no
 * `spa_shell_fetch_failed` logged. The TTL alone bounds the window at a full TTL,
 * and only if each refresh returns the new shell. So between refreshes the
 * shell's `assets/index-*.js` is asked for with a HEAD at most this often; if it
 * no longer answers as JavaScript, the shell refreshes at once (cache-busted) and
 * `spa_shell_bundle_gone` is logged, which is the measurement the issue asked for.
 * About 6 HEADs a minute per instance; a HEAD that errors changes nothing.
 */
const SHELL_BUNDLE_CHECK_MS = 10_000;
let bundleCheckedAt = 0;

/** The shell's main bundle (`assets/index-<hash>.js`), resolved against the shell URL. */
function shellBundleUrl(shell: string, shellUrl: string): string | undefined {
  const m = /["'(]([^"'()\s]*assets\/index-[A-Za-z0-9_-]+\.js)["')]/.exec(shell);
  if (!m) return undefined;
  try { return new URL(m[1]!, shellUrl).toString(); } catch { return undefined; }
}

/** The bundle's path only (`/assets/index-<hash>.js`), for the log line. */
function shellBundlePath(shell: string, shellUrl: string): string | undefined {
  const u = shellBundleUrl(shell, shellUrl);
  return u === undefined ? undefined : new URL(u).pathname;
}

function withCacheBust(url: string): string {
  const u = new URL(url);
  u.searchParams.set('cb', String(Date.now()));
  return u.toString();
}

/** True only when the bundle positively answers as something other than JavaScript. */
async function bundleGone(bundleUrl: string): Promise<boolean> {
  try {
    const res = await fetch(bundleUrl, { method: 'HEAD', signal: AbortSignal.timeout(2000), headers: { 'cache-control': 'no-cache' } });
    const type = res.headers.get('content-type') ?? '';
    const gone = !res.ok || !/javascript/i.test(type);
    if (!gone) bundleOkAt = Date.now();
    return gone;
  } catch {
    return false; // an unreachable origin is the TTL's problem, not proof of a release
  }
}

/** Resolve when `p` settles or `ms` elapses, whichever comes first. */
function withDeadline(p: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    // `unref` so a pending deadline can never hold the process open against the
    // SIGTERM shutdown path.
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    void p.finally(() => { clearTimeout(timer); resolve(); });
  });
}

export async function spaShellHtml(): Promise<string | null> {
  const url = process.env.OPENWOP_SPA_SHELL_URL?.trim();
  if (url) {
    const now = Date.now();
    let expired = now - shellFetchedAt >= shellTtlMs();
    // #5840 — between TTL refreshes, a shell whose bundle is gone is stale now.
    let bust = false;
    if (!expired && shellCache && shellRefreshing === null && now - bundleCheckedAt >= SHELL_BUNDLE_CHECK_MS) {
      bundleCheckedAt = now;
      const bundle = shellBundleUrl(shellCache, url);
      if (bundle) {
        let gone = false;
        await withDeadline(bundleGone(bundle).then((g) => { gone = g; }), SHELL_REFRESH_AWAIT_MS);
        if (gone) {
          log.warn('spa_shell_bundle_gone', { bundle, shellAgeMs: now - shellFetchedAt });
          expired = true;
          bust = true;
        }
      }
    }
    // A refresh that has been "in flight" past the wedge bound is treated as
    // dead. Without this one starved continuation is permanent.
    const wedged = shellRefreshing !== null && now - shellRefreshStartedAt >= SHELL_REFRESH_WEDGE_MS;
    if (shellCache === undefined || (expired && (shellRefreshing === null || wedged))) {
      shellRefreshStartedAt = now;
      const refresh = fetchShellFromUrl(url, { bust }).finally(() => { shellRefreshing = null; });
      shellRefreshing = refresh;
      // First load blocks (nothing to serve yet). Later refreshes are awaited
      // too, but only up to SHELL_REFRESH_AWAIT_MS — long enough to finish
      // in-request on a throttled instance, short enough that a hung origin
      // costs one bounded wait and still serves the last-good shell.
      if (shellCache === undefined) await refresh;
      else await withDeadline(refresh, SHELL_REFRESH_AWAIT_MS);
    }
    if (shellCache) lastServedAt = Date.now();
    return shellCache ?? null;
  }
  if (shellCache !== undefined) return shellCache;
  const file = process.env.OPENWOP_SPA_SHELL_FILE?.trim();
  if (!file) { shellCache = null; return null; }
  try {
    shellCache = await readFile(file, 'utf8');
  } catch {
    log.warn('spa_shell_unreadable', { file });
    shellCache = null;
  }
  return shellCache;
}

/** Test-only: reset the shell cache between cases. */
/** Test-only: the resolved TTL, so a test can assert the DEFAULT window
 *  directly instead of trusting a comment about it. */
export function __shellTtlMsForTests(): number { return shellTtlMs(); }

/**
 * Test-only: age the in-flight refresh past the wedge bound, so a test can
 * exercise "the starved refresh no longer blocks a new one" without sleeping
 * SHELL_REFRESH_WEDGE_MS of real time.
 */
export function __expireShellRefreshForTests(): void {
  shellRefreshStartedAt = Date.now() - SHELL_REFRESH_WEDGE_MS - 1;
}

export function __resetShellCacheForTests(): void {
  shellCache = undefined;
  shellRefreshing = null;
  shellRefreshStartedAt = 0;
  shellEtag = null; // the validator must reset with the body it belongs to
  bundleOkAt = 0;
  lastServedAt = 0;
  shellFetchedAt = 0;
  shellRefreshing = null;
  bundleCheckedAt = 0;
}

/**
 * ADR 0812 P3b — the SPA shell on the shared v2 roots, mounted FIRST.
 *
 * Until the routing flip, the negotiator rewrote every protocol client's request to
 * `/v1…`, so a protocol handler could never answer a bare `/runs/<id>` and the shell
 * (registered late, in this feature) was the only thing at the bare root. The
 * rewrite is gone and protocol routes register unversioned, so WHO answers a bare
 * shared-root GET is now decided by registration order. This handler is mounted
 * before every route module, so a browser navigation gets the shell, and it passes
 * a protocol client and a vendor path straight through (`next()`). Pinned by
 * `test/adr0812-p3b-shell-vs-protocol.test.ts` (step 1), whose API leg becomes live
 * here.
 */
export function registerSharedRootShell(app: Express): void {
  const logDoc = (outcome: string): void => {
    const t = throttleLog(`publishing_doc_${outcome}`);
    if (t.emit) log.info('publishing_doc_serve', { outcome, suppressed: t.suppressed });
  };
  // ── ADR 0631 — the major-2 path space and the SPA share the origin's roots ──
  // Hosting routes every `spec/v2/path-manifest.json` root to this backend
  // (it cannot key on a request header). A request naming a major never
  // reaches here: it is passed through below (ADR 0812 P3b; until then the negotiator
  // rewrote it onto `/v1` before any router). A
  // HEADERLESS request on one of these roots is therefore either a browser
  // navigating to an SPA page (`/agents/:id`, `/runs/:id` — the two roots the
  // SPA owns; the rest render the SPA's own 404) or a client that forgot the
  // header. The client keeps today's JSON 404 (a shell would be a lie to a
  // program); the browser gets the shell this feature already serves for `/`.
  // ONE shell owner (this file), ONE root list (the negotiator's derivation).
  // `no-store` because a CDN that served one branch to the other's client
  // would break both, and the Firebase CDN has been observed stripping Vary.
  const v2Roots = v2MountedRootPrefixes();
  // ADR 0812 P3b — ONE anchored regex with NO capture groups, not `[r, r/*]`. This
  // handler now runs FIRST, and Express decodes a route's captured params during
  // MATCHING: a `/runs/*` wildcard turned a malformed escape (`/runs/x/artifacts/%E0`)
  // into a 500 before this handler could pass it on (the artifact route answers it
  // 404). With nothing captured, nothing is decoded.
  const esc = (r: string): string => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sharedRoots = new RegExp(`^(?:${v2Roots.map(esc).join('|')})(?:/.*)?$`);
  app.get(sharedRoots, async (req: Request, res: Response, next: NextFunction) => {
    try {
      // ADR 0646 — ONE predicate decides whose request this is, shared with
      // the negotiator. It used to be restated here as two lines; two copies
      // of an authorization-adjacent decision drift, and the negotiator now
      // withholds the version header on exactly the branch this serves.
      if (isProtocolClient(req)) { next(); return; }
      // ADR 0812 P3b — a request that ARRIVED on `/v1` (the served-v1 shim stripped it
      // onto this root) is never the SPA's: a versioned path names the API (ADR 0631).
      if (/^(?:\/api)?\/v1(?=\/|$)/.test(req.originalUrl)) { next(); return; }
      // ADR 0812 P3b — `/host` is a shared root, so this is mounted on `/host/*`.
      // A vendor path (`/host/<org>/…`) is never the SPA's: an asset `<img>`,
      // `embed.js`, the OAuth callback, a prerendered page. Until P3b the vendor
      // rewrite kept those away from here; a MIGRATED vendor family is no longer
      // rewritten, so the exclusion has to be explicit.
      if (isVendorPath(req.path)) { next(); return; }
      const shell = await spaShellHtml();
      if (shell === null) { next(); return; }
      res.vary('Accept');
      res.setHeader('Cache-Control', 'no-store');
      logDoc('human_shell_v2_root');
      res.type('html').send(shell);
    } catch (err) { next(err); }
  });
}
