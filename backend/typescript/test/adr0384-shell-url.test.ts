/**
 * ADR 0384 P4 — OPENWOP_SPA_SHELL_URL delivery mode (the flip's shell source).
 * The Cloud Run image does not bundle the SPA dist, so the shell is fetched
 * from Hosting's static /index.html and TTL-cached; a refresh failure serves
 * the last-good shell (stale beats broken); a non-HTML body is never cached.
 *
 * TST-BQR-7. TTL expiry is driven by faking ONLY `Date` (the refresh deadline
 * `setTimeout` stays real). Red when: every request re-fetches (TTL ignored);
 * a failed refresh drops the last-good shell; a non-2xx or a non-HTML body is
 * cached; the refresh stops sending If-None-Match, or treats a 304 as a
 * failure (asserted via the absence of `spa_shell_fetch_failed`); the
 * in-flight-refresh WEDGE bound (`SHELL_REFRESH_WEDGE_MS`, the guard that
 * holds 'a refresh that never settles…') is removed; the in-request await
 * loses its `SHELL_REFRESH_AWAIT_MS` deadline (the BOUNDED-wait case) or
 * stops awaiting (the IN-REQUEST case); the default TTL is not 60 s.
 * #5840 (between TTL refreshes the cached shell's own bundle is HEAD-checked):
 * red when a bundle that answers `text/html` does not force a refresh, the forced
 * refresh is not cache-busted (`cb=`), the check runs more often than every
 * `SHELL_BUNDLE_CHECK_MS` or a live bundle forces a refresh, an unreachable
 * bundle check forces one, or the check stops running at all.
 * ADR 1224 P1 (`spa_shell_changed`): red when a refresh to a different bundle
 * logs no line or more than one, names the wrong `reasonCode`, reports a `staleForMs`
 * that is not the time from the last bundle check that saw the old bundle live
 * to the last request served the old shell (idle time counted, or `null` read
 * as 0), or logs when the bundle did not change. Sabotage: move
 * `shellCache = body` below the log block (log before the cache is replaced) →
 * the line reads the old bundle and the bundle_gone case goes red.
 * Honest ceiling: the bounded-wait case measures a real ~1 s deadline.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { __expireShellRefreshForTests, __resetShellCacheForTests, __shellTtlMsForTests } from '../src/host/siteShell.js';

let PORT = 0; let server: http.Server;
let shellServer: http.Server; let SHELL_URL = '';
let shellBody = '<!doctype html><html><head></head><body>SHELL v1</body></html>';
let shellStatus = 200;
let shellHits = 0;
let condHits = 0;
let shellEtag: string | null = null;
/** When true the origin accepts the connection and NEVER answers — the
 *  starved-continuation shape (see the wedge tests). */
let shellHang = false;
const hung: http.ServerResponse[] = [];
/** #5840 — the bundles Hosting currently serves as JavaScript. Any other
 *  `/assets/*` path falls through the SPA rewrite: `200 text/html`. */
let liveBundles = new Set<string>();
let assetHits = 0;
let assetsDrop = false;
let lastShellPath = '';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { PORT = (server.address() as AddressInfo).port; res(); }); });
  await new Promise<void>((res) => {
    shellServer = http.createServer((req, r) => {
      if (req.url?.startsWith('/assets/')) {
        assetHits += 1;
        if (assetsDrop) { r.destroy(); return; }
        const live = liveBundles.has(req.url.split('?')[0]!);
        r.statusCode = 200;
        r.setHeader('content-type', live ? 'text/javascript' : 'text/html');
        r.end(live ? '' : '<!doctype html>');
        return;
      }
      lastShellPath = req.url ?? '';
      shellHits += 1;
      if (shellHang) { hung.push(r); return; } // never responds
      // Mirror Hosting: answer a matching If-None-Match with a bodyless 304.
      if (shellEtag && req.headers['if-none-match'] === shellEtag && shellStatus === 200) {
        condHits += 1; r.statusCode = 304; r.end(); return;
      }
      r.statusCode = shellStatus;
      r.setHeader('content-type', 'text/html');
      if (shellEtag) r.setHeader('etag', shellEtag);
      r.end(shellBody);
    });
    shellServer.listen(0, '127.0.0.1', () => { SHELL_URL = `http://127.0.0.1:${(shellServer.address() as AddressInfo).port}/index.html`; res(); });
  });
});
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  await new Promise<void>((res) => shellServer.close(() => res()));
});
/** Age every cached shell past a 1 s TTL without sleeping (fake Date only). */
function lapseTtl(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 1_100);
}

afterEach(() => {
  vi.useRealTimers();
  delete process.env.OPENWOP_SPA_SHELL_URL;
  delete process.env.OPENWOP_SPA_SHELL_TTL_S;
  __resetShellCacheForTests();
  shellStatus = 200;
  shellBody = '<!doctype html><html><head></head><body>SHELL v1</body></html>';
  shellHits = 0;
  condHits = 0;
  shellEtag = null;
  shellHang = false;
  liveBundles = new Set();
  assetHits = 0;
  assetsDrop = false;
  lastShellPath = '';
  for (const r of hung.splice(0)) { try { r.destroy(); } catch { /* already gone */ } }
});

const humanGet = (path: string): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: 'GET', path, headers: { 'user-agent': 'Mozilla/5.0 Safari' } }, (res) => {
      let raw = ''; res.on('data', (c) => (raw += c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: raw }));
    });
    req.on('error', reject); req.end();
  });

describe('ADR 0384 — shell-from-URL', () => {
  it('serves the fetched shell to humans and caches it within the TTL', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '60';
    const first = await humanGet('/p/anything');
    expect(first.status).toBe(200);
    expect(first.body).toContain('SHELL v1');
    await humanGet('/p/anything');
    expect(shellHits).toBe(1); // second request within TTL = cache hit
  });

  it('keeps serving the last-good shell when a TTL refresh fails (stale beats broken)', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '1';
    expect((await humanGet('/')).body).toContain('SHELL v1');
    shellStatus = 500; // origin breaks — and serves an HTML error page, so a
    shellBody = '<!doctype html><html><body>HOSTING 500 PAGE</body></html>'; // cached 5xx would show
    lapseTtl(); // TTL expires
    const stale = await humanGet('/'); // the refresh runs (awaited) and fails
    expect(shellHits).toBe(2);
    expect(stale.status).toBe(200); // stale serves
    expect(stale.body).toContain('SHELL v1');
    expect((await humanGet('/')).body).toContain('SHELL v1'); // last-good retained
  });

  it('first fetch failure yields an honest 404 (no last-good to fall back to)', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    shellStatus = 500;
    const res = await humanGet('/');
    expect(res.status).toBe(404);
    expect(shellHits, 'the 404 follows a real fetch, not an unconfigured shell').toBe(1);
    expect(res.body).not.toContain('SHELL v1'); // the 5xx body was not served
  });

  it('never caches a non-HTML body (error page defense)', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    shellBody = '{"hostingErrorPage":"json-not-html"}';
    const res = await humanGet('/p/x');
    expect(res.status).toBe(404); // rejected → no shell → honest 404
    expect(shellHits, 'the body was fetched and refused, not never asked for').toBe(1);
    expect(res.body).not.toContain('hostingErrorPage');
  });
});

/**
 * The TTL is the public `/` OUTAGE WINDOW, not a freshness knob (verified live
 * 2026-08-02): Hosting prunes the previous build's hashed assets, so a shell
 * cached from before a frontend deploy points at a bundle that 404s into the
 * SPA rewrite and returns `text/html`, which the browser refuses as a module.
 * These pin the two properties that keep the window small and affordable.
 */
describe('ADR 0384 — shell staleness window', () => {
  // NOTE the mock origin honours If-None-Match; the REAL Firebase Hosting does
  // NOT (measured 2026-08-03 — it answers 200+body). This asserts our client
  // SENDS a correct conditional request and handles a 304, which is what pays
  // off on a white-label host that supports it. It is NOT evidence that the
  // production window is shortened by 304s — that comes from the TTL.
  it('SENDS a conditional request and keeps the body on 304 (host-dependent benefit)', async () => {
    shellEtag = 'W/"v1"';
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '1';
    expect((await humanGet('/')).body).toContain('SHELL v1');
    expect(condHits).toBe(0); // first fetch is unconditional — nothing to validate against

    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array, ...rest: unknown[]) => {
      lines.push(String(chunk));
      return write(chunk, ...(rest as []));
    });
    try {
      lapseTtl();                                   // TTL lapses
      await humanGet('/');                          // the refresh runs in-request
      expect(condHits).toBe(1);                     // it sent If-None-Match → 304
      // A 304 is a SUCCESSFUL revalidation, not a failure that happens to keep
      // the last-good body.
      expect(lines.some((l) => l.includes('spa_shell_fetch_failed'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect((await humanGet('/')).body).toContain('SHELL v1'); // 304 kept the body
  });

  it('picks up a CHANGED shell on the next revalidation (the window closes)', async () => {
    shellEtag = 'W/"v1"';
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '1';
    expect((await humanGet('/')).body).toContain('SHELL v1');

    // A frontend deploy: new shell, new validator (and the old assets are gone).
    shellBody = '<!doctype html><html><head></head><body>SHELL v2</body></html>';
    shellEtag = 'W/"v2"';
    lapseTtl();
    expect((await humanGet('/')).body).toContain('SHELL v2'); // stale shell replaced
  });

  it('defaults to a SHORT window when unconfigured (60s, not the old 300s)', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    delete process.env.OPENWOP_SPA_SHELL_TTL_S; // exercise the default
    expect((await humanGet('/')).body).toContain('SHELL v1');
    // The default is the outage ceiling — assert it directly rather than trust
    // the comment: a 61s-old cache must be considered expired.
    expect(__shellTtlMsForTests()).toBe(60_000);
  });
});

/**
 * THE 2026-08-08 INCIDENT, as tests.
 *
 * `/` served a pruned bundle for 16+ minutes. Cloud Logging showed 10
 * `human_shell` lines and ZERO `spa_shell_fetch_failed` in the window: the
 * refresh had not FAILED, it had never SETTLED. Cloud Run sets
 * `cpu-throttling=true`, so once a response is flushed a detached continuation
 * may never resume — and the old `(expired && !shellRefreshing)` guard then
 * disabled every future refresh for the life of the instance.
 *
 * The suite could not have caught it: Node in a test always has CPU, so the
 * fire-and-forget promise settled inside the 100 ms sleep the old tests used.
 * These drive the STARVED shape directly — an origin that never answers — which
 * is the only faithful model of the production failure.
 */
describe('ADR 0384 — a starved refresh must not wedge the cache (2026-08-08)', () => {
  it('a refresh that never settles does NOT disable later refreshes', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '1';
    expect((await humanGet('/')).body).toContain('SHELL v1');

    // A frontend deploy lands, and the very next refresh is starved.
    shellBody = '<!doctype html><html><head></head><body>SHELL v2</body></html>';
    shellHang = true;
    lapseTtl();
    // This request opens a refresh that will never settle. It must still answer
    // (with the last-good shell) rather than hang on the origin.
    expect((await humanGet('/')).body).toContain('SHELL v1');

    // The origin recovers. Under the OLD guard `shellRefreshing` was still
    // non-null here, so this request took no action and `/` stayed on v1
    // forever. It must now attempt again once the wedge bound lapses.
    shellHang = false;
    __expireShellRefreshForTests();
    vi.setSystemTime(Date.now() + 1_100);
    expect((await humanGet('/')).body).toContain('SHELL v2');
  });

  it('a hung origin costs a BOUNDED wait, not a hung request', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '1';
    await humanGet('/');
    shellHang = true;
    lapseTtl();
    const t0 = performance.now();
    const res = await humanGet('/');
    const waited = performance.now() - t0;
    expect(res.body).toContain('SHELL v1');       // last-good, not a 5xx
    // Bounded by SHELL_REFRESH_AWAIT_MS (1s), NOT the 5s fetch abort.
    expect(waited).toBeLessThan(3000);
  });

  it('the refresh completes IN-REQUEST — the same response carries the new shell', async () => {
    // The other half of the fix. On a CPU-throttled host the only reliable place
    // to finish the fetch is inside a request, so a healthy origin must be
    // picked up by the request that noticed the expiry — with no sleep, which is
    // exactly what the old fire-and-forget tests had to add.
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '1';
    expect((await humanGet('/')).body).toContain('SHELL v1');
    shellBody = '<!doctype html><html><head></head><body>SHELL v2</body></html>';
    shellEtag = null;
    lapseTtl();
    expect((await humanGet('/')).body).toContain('SHELL v2');
  });

  // #5840 — a hosting release prunes the bundle the cached shell names; between TTL
  // refreshes the shell's own bundle is checked, and a gone one refreshes at once.
  const shellWith = (bundle: string, tag: string): string =>
    `<!doctype html><html><head><script type="module" crossorigin src="/assets/${bundle}"></script></head><body>${tag}</body></html>`;
  const advance = (ms: number): void => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + ms);
  };

  it('#5840 — a release that prunes the cached bundle is picked up before the TTL, cache-busted', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '60';
    shellBody = shellWith('index-OLD1.js', 'SHELL v1');
    liveBundles = new Set(['/assets/index-OLD1.js']);
    expect((await humanGet('/')).body).toContain('SHELL v1');
    // The release: new shell, the old bundle pruned (it now answers text/html).
    shellBody = shellWith('index-NEW2.js', 'SHELL v2');
    liveBundles = new Set(['/assets/index-NEW2.js']);
    advance(11_000); // past the bundle check, well inside the 60 s TTL
    const after = await humanGet('/');
    expect(after.body).toContain('SHELL v2');
    expect(lastShellPath, 'the forced refresh bypasses caches').toMatch(/[?&]cb=\d+/);
  });

  it('#5840 — a live bundle keeps the shell cached, and the check runs at most every 10 s', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '60';
    shellBody = shellWith('index-OLD1.js', 'SHELL v1');
    liveBundles = new Set(['/assets/index-OLD1.js']);
    await humanGet('/');
    advance(11_000);
    expect((await humanGet('/')).body).toContain('SHELL v1');
    expect(shellHits).toBe(1);
    expect(assetHits).toBe(1);
    await humanGet('/');
    expect(assetHits, 'a second request inside 10 s makes no HEAD').toBe(1);
  });

  it('#5840 — a bundle check that cannot reach the origin forces nothing', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '60';
    shellBody = shellWith('index-OLD1.js', 'SHELL v1');
    await humanGet('/');
    assetsDrop = true;
    advance(11_000);
    expect((await humanGet('/')).body).toContain('SHELL v1');
    expect(assetHits, 'the bundle check ran (and could not reach the origin)').toBe(1);
    expect(shellHits).toBe(1);
  });
  // ADR 1224 P1 — one `spa_shell_changed` line per release per instance.
  const captureLog = (): { lines: () => Record<string, unknown>[]; restore: () => void } => {
    const raw: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array, ...rest: unknown[]) => {
      raw.push(String(chunk));
      return write(chunk, ...(rest as []));
    });
    return {
      lines: () => raw.flatMap((c) => c.split('\n')).filter((l) => l.includes('"spa_shell_changed"')).map((l) => JSON.parse(l) as Record<string, unknown>),
      restore: () => spy.mockRestore(),
    };
  };

  it('ADR 1224 — a pruned bundle logs spa_shell_changed once, with the new bundle and how long the old shell was served after it was last seen live', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '60';
    shellBody = shellWith('index-OLD1.js', 'SHELL v1');
    liveBundles = new Set(['/assets/index-OLD1.js']);
    await humanGet('/');
    advance(11_000);
    await humanGet('/'); // the bundle check sees OLD1 answer as JavaScript
    expect(assetHits).toBe(1);
    const log = captureLog();
    try {
      shellBody = shellWith('index-NEW2.js', 'SHELL v2');
      liveBundles = new Set(['/assets/index-NEW2.js']);
      advance(4_000);
      expect((await humanGet('/')).body, 'inside 10 s: no check, the old shell is served').toContain('SHELL v1');
      advance(7_000);
      expect((await humanGet('/')).body).toContain('SHELL v2');
      await humanGet('/'); // a later request inside the window logs nothing more
      const lines = log.lines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ reasonCode: 'shell_changed_bundle_gone', bundle: '/assets/index-NEW2.js', previous: '/assets/index-OLD1.js' });
      // Only Date is faked: the old shell was last served 4 s after the check
      // that saw its bundle live, and the detecting request got the new shell.
      expect(lines[0]!.staleForMs).toBe(4_000);
    } finally {
      log.restore();
    }
  });

  it('ADR 1224 — a TTL refresh to a new bundle logs shell_changed_ttl; staleForMs is null when no check saw the old bundle', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '1';
    shellBody = shellWith('index-OLD1.js', 'SHELL v1');
    await humanGet('/');
    const log = captureLog();
    try {
      shellBody = shellWith('index-NEW2.js', 'SHELL v2');
      lapseTtl();
      expect((await humanGet('/')).body).toContain('SHELL v2');
      expect(log.lines()).toEqual([expect.objectContaining({ reasonCode: 'shell_changed_ttl', staleForMs: null, bundle: '/assets/index-NEW2.js' })]);
    } finally {
      log.restore();
    }
  });

  it('ADR 1224 — idle time is not staleness: a release during a quiet spell logs staleForMs 0', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '60';
    shellBody = shellWith('index-OLD1.js', 'SHELL v1');
    liveBundles = new Set(['/assets/index-OLD1.js']);
    await humanGet('/');
    advance(11_000);
    await humanGet('/'); // the check sees OLD1 live; this is also the last request served
    const log = captureLog();
    try {
      shellBody = shellWith('index-NEW2.js', 'SHELL v2');
      liveBundles = new Set(['/assets/index-NEW2.js']);
      advance(600_000); // ten quiet minutes; the next request refreshes and gets the new shell
      expect((await humanGet('/')).body).toContain('SHELL v2');
      expect(log.lines()).toEqual([expect.objectContaining({ reasonCode: 'shell_changed_ttl', staleForMs: 0 })]);
    } finally {
      log.restore();
    }
  });

  it('ADR 1224 — a refresh that keeps the same bundle logs nothing', async () => {
    process.env.OPENWOP_SPA_SHELL_URL = SHELL_URL;
    process.env.OPENWOP_SPA_SHELL_TTL_S = '1';
    shellBody = shellWith('index-OLD1.js', 'SHELL v1');
    await humanGet('/');
    const log = captureLog();
    try {
      shellBody = shellWith('index-OLD1.js', 'SHELL v1 copy edit');
      lapseTtl();
      expect((await humanGet('/')).body).toContain('SHELL v1 copy edit');
      expect(log.lines()).toEqual([]);
    } finally {
      log.restore();
    }
  });
});
