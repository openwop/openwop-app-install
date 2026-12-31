/**
 * INT-1 (docs/steward/CODEBASE-ASSESSMENT.md): web-research egress is run-controllable, so
 * fetchOne / searchLive MUST refuse loopback / link-local / cloud-metadata
 * targets (SSRF) when private egress is not explicitly allowed — closing the
 * one path that previously bypassed the host's pinned-resolution egress guard.
 *
 * TWO GUARDS sit on each fetch in `host/webResearchSurface.ts`: a hostname
 * PRECHECK (`isDeniedWebhookHost`, a clear `webhook egress denied: …` error before any
 * socket) and the pinned-resolution DISPATCHER (re-resolves
 * at connect time and on every redirect). Only the precheck is visible here: `fetchOne`
 * records `err.message`, and a dispatcher denial surfaces as undici's generic
 * `fetch failed` — the same text as an ordinary ECONNREFUSED. So these cases assert
 * the PRECHECK's own message (round-1 probe 8fw4g1-ssrf-precheck: witnessed). The
 * dispatcher of a page fetch is witnessed by the listener case below, which counts
 * connections; the search call's by the webhook egress tests.
 *
 * undici's `fetch` is wrapped (pass-through) so the searchLive case can assert the
 * request was NEVER made — `search()` falls back to the demo engine on ANY failure, so
 * `engine === 'demo'` alone could not tell a refusal from a network error
 * (8fw4g1-ssrf-search was vacuous, and slow, in round 1).
 */
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net, { type AddressInfo } from 'node:net';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { fetch as undiciFetch } from 'undici';
import { createWebResearchSurface } from '../src/host/webResearchSurface.js';
import { guardedEgressFetch } from '../src/host/webhookEgressGuard.js';
import { checkAddress, readPublicResource, readSourcePage, robotsAllow, robotsRulesFor } from '../src/features/cms/pageImportRead.js';

const METADATA_HOST = '169.254.169.254';
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    // Pass-through, except a metadata-host request is refused instantly: under sabotage
    // the probe must go red fast, never wait out a connect timeout to a link-local IP.
    fetch: vi.fn((input: Parameters<typeof actual.fetch>[0], init?: Parameters<typeof actual.fetch>[1]) =>
      String(input).includes('169.254.169.254')
        ? Promise.reject(new Error('test double: metadata host must never be fetched'))
        : actual.fetch(input, init)),
  };
});
const fetchSpy = vi.mocked(undiciFetch);

const scope = { tenantId: 'tenant-ssrf-test' };
const fetchedUrls = (): string[] => fetchSpy.mock.calls.map(([u]) => String(u));

afterEach(() => {
  delete process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE;
  delete process.env.OPENWOP_WEBHOOK_ALLOW_ORIGINS;
  delete process.env.OPENWOP_WEBSEARCH_API_KEY;
  delete process.env.OPENWOP_WEBSEARCH_BASE_URL;
  fetchSpy.mockClear();
});

describe('web-research SSRF guard', () => {
  it('fetchBatch denies loopback + cloud-metadata URLs (no private egress)', async () => {
    delete process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE;
    const surface = createWebResearchSurface(scope);
    const { pages } = await surface.fetchBatch({
      urls: [
        'http://127.0.0.1:9/',
        `http://${METADATA_HOST}/latest/meta-data/`,
        'http://localhost/admin',
      ],
      perRequestTimeoutMs: 1500,
    });
    expect(pages).toHaveLength(3);
    for (const p of pages) {
      // fetchOne catches the egress denial and surfaces it as a failed page — by the
      // PRECHECK's own message, not merely "some error".
      expect(p.status).toBe(0);
      expect(p.error ?? '').toContain('webhook egress denied: ');
    }
    expect(fetchedUrls(), 'no denied URL reached the network layer').toEqual([]);
  });

  it('fetchBatch refuses non-http(s) schemes', async () => {
    const surface = createWebResearchSurface(scope);
    const { pages } = await surface.fetchBatch({ urls: ['file:///etc/passwd'] });
    expect(pages[0]!.status).toBe(0);
    expect(pages[0]!.error).toBe("web-research: refusing non-http(s) URL scheme 'file:'");
    expect(fetchedUrls()).toEqual([]);
  });

  it('searchLive refuses a loopback OPENWOP_WEBSEARCH_BASE_URL', async () => {
    // A live search key routes to searchLive; point the base at metadata.
    process.env.OPENWOP_WEBSEARCH_API_KEY = 'k-live';
    process.env.OPENWOP_WEBSEARCH_BASE_URL = `http://${METADATA_HOST}/search`;
    const surface = createWebResearchSurface(scope);
    // searchLive throws on egress denial; search() catches and falls back to
    // the honest demo result rather than hitting the internal address.
    const res = await surface.search({ query: 'anything' });
    expect(res.engine).toBe('demo');
    // The refusal itself: the metadata host was never requested.
    expect(fetchedUrls().filter((u) => u.includes(METADATA_HOST))).toEqual([]);
  });

  it('the private-network setting opens the operator\'s search address, and no page address', async () => {
    process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
    process.env.OPENWOP_WEBSEARCH_API_KEY = 'k-live';
    process.env.OPENWOP_WEBSEARCH_BASE_URL = 'http://127.0.0.1:9/search'; // port 9 is closed
    const surface = createWebResearchSurface(scope);
    const { pages } = await surface.fetchBatch({ urls: ['http://127.0.0.1:9/'], perRequestTimeoutMs: 1500 });
    expect([pages[0]!.status, pages[0]!.error]).toEqual([0, 'webhook egress denied: 127.0.0.1 resolved to 127.0.0.1 (loopback / link-local / private range; RFC 0093 §A.1)']);
    expect(fetchedUrls(), 'the page was never requested').toEqual([]);
    await surface.search({ query: 'anything' });
    expect(fetchedUrls().map((u) => new URL(u).pathname), 'the search was').toEqual(['/search']);
  });

  it('a page on the public web may be plain http', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('<title>Plain</title>', { headers: { 'content-type': 'text/html' } }) as unknown as Awaited<ReturnType<typeof undiciFetch>>);
    const { pages } = await createWebResearchSurface(scope).fetchBatch({ urls: ['http://site.example/a'] });
    expect([pages[0]!.status, pages[0]!.title]).toEqual([200, 'Plain']);
  });
});

/**
 * ADR-1320 D2 — the page import's reader. The real guard runs; only the socket is a double.
 * Sabotage: `redirect: 'follow'` in `readPublicResource` reds the first case; dropping
 * `checkAddress` on the redirect target reds it too (the denied URL is then requested or
 * refused by a different reason).
 */
describe('page import reader (ADR-1320)', () => {
  const answer = (routes: Record<string, () => Response>): void => {
    fetchSpy.mockImplementation((async (input: unknown) => {
      const make = routes[String(input)];
      if (!make) throw new Error(`test double: nothing at ${String(input)}`);
      return make();
    }) as unknown as typeof undiciFetch);
  };
  const html = (): Response => new Response('<h1>Hi</h1>', { headers: { 'content-type': 'text/html' } });
  const none = (): Response => new Response('', { status: 404 });
  const to = (location: string) => (): Response => new Response(null, { status: 302, headers: { location } });
  const reasonOf = async (url: string): Promise<unknown> => readSourcePage(url).then(() => 'read', (e: { details?: { reason?: unknown } }) => e.details?.reason);

  it('refuses a redirect to a private address without requesting it, and follows redirects by hand', async () => {
    answer({ 'https://site.example/robots.txt': none, 'https://site.example/a': to(`https://${METADATA_HOST}/latest/`) });
    expect(await reasonOf('https://site.example/a')).toBe('address_not_allowed');
    expect(fetchedUrls()).toEqual(['https://site.example/robots.txt', 'https://site.example/a']);
    for (const [, init] of fetchSpy.mock.calls) expect(init?.redirect).toBe('manual');
  });

  it('refuses private, http and credential addresses even with the webhook dev switch on', async () => {
    process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
    answer({});
    expect(await reasonOf('https://127.0.0.1/')).toBe('address_not_allowed');
    expect(await reasonOf('http://site.example/')).toBe('https_only');
    expect(await reasonOf('https://me:pw@site.example/')).toBe('credentials_in_address');
    expect(fetchedUrls()).toEqual([]);
  });

  // The string checks cannot see where a NAME leads; only the connection can. A real
  // listener counts the connections, and the plain guarded fetch is the control: with
  // either setting it does connect, so a zero below means the reader refused.
  it.each([
    ['OPENWOP_WEBHOOK_ALLOW_PRIVATE', () => 'true'],
    ['OPENWOP_WEBHOOK_ALLOW_ORIGINS', (origin: string) => origin],
  ])('never connects to a name that resolves to a private address, with %s set', async (setting, valueFor) => {
    const actual = await vi.importActual<typeof import('undici')>('undici');
    fetchSpy.mockImplementation(actual.fetch);
    let connections = 0;
    const listener = net.createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((done) => { listener.listen(0, '127.0.0.1', () => done()); });
    const resolve = dns.lookup as unknown as (host: string, options: dns.LookupOptions, done: unknown) => void;
    const spy = vi.spyOn(dns, 'lookup').mockImplementation(((host: string, options: dns.LookupOptions, done: (err: null, address: string | dns.LookupAddress[], family?: number) => void) => {
      if (host !== 'intranet.example') return resolve(host, options, done);
      return options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4);
    }) as unknown as typeof dns.lookup);
    syncBuiltinESMExports();
    try {
      const origin = `https://intranet.example:${(listener.address() as AddressInfo).port}`;
      process.env[setting] = valueFor(origin);
      await expect(guardedEgressFetch(`${origin}/`)).rejects.toThrow();
      expect(connections, 'control: the setting opens this name to the plain guarded fetch').toBeGreaterThan(0);
      connections = 0;
      expect(await reasonOf(`${origin}/`)).toBe('robots_unreachable');
      const picture = readPublicResource(checkAddress(`${origin}/a.png`), { accept: 'image/png', maxBytes: 1_000, signal: AbortSignal.timeout(5_000) });
      await expect(picture).rejects.toMatchObject({ details: { reason: 'unreachable' } });
      expect(connections, 'the reader opened no connection').toBe(0);
      const { pages } = await createWebResearchSurface(scope).fetchBatch({ urls: [`${origin}/`], perRequestTimeoutMs: 5_000 });
      expect(pages.map((p) => p.status)).toEqual([0]);
      expect(connections, 'web research opened no connection').toBe(0);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
      await new Promise<void>((done) => { listener.close(() => done()); });
    }
  });

  it('follows three redirects and refuses the fourth', async () => {
    const chain = { 'https://site.example/robots.txt': none, 'https://site.example/1': to('/2'), 'https://site.example/2': to('/3'), 'https://site.example/3': to('/4') };
    answer({ ...chain, 'https://site.example/4': html });
    expect((await readSourcePage('https://site.example/1')).url.href).toBe('https://site.example/4');
    answer({ ...chain, 'https://site.example/4': to('/5'), 'https://site.example/5': html });
    expect(await reasonOf('https://site.example/1')).toBe('too_many_redirects');
  });

  it('honours robots.txt on every site it reaches, and leaves a site alone when it cannot be read', async () => {
    const no = (): Response => new Response('User-agent: *\nDisallow: /private');
    answer({ 'https://site.example/robots.txt': none, 'https://site.example/a': to('https://other.example/private/x'), 'https://other.example/robots.txt': no });
    expect(await reasonOf('https://site.example/a')).toBe('robots_disallowed');
    expect(fetchedUrls()).not.toContain('https://other.example/private/x');
    answer({ 'https://site.example/robots.txt': () => new Response('', { status: 503 }), 'https://site.example/a': html });
    expect(await reasonOf('https://site.example/a')).toBe('robots_unreachable');
  });

  it('reads robots rules: our own group first, the longest match wins, a tie allows', () => {
    const rules = robotsRulesFor('User-agent: *\nDisallow: /\n\nUser-agent: OpenWOP-PageImport\nDisallow: /a\nAllow: /a/ok\nDisallow: /*.pdf$');
    const allowed = (path: string): boolean => robotsAllow(rules, new URL(path, 'https://x.example'));
    expect(['/', '/a/no', '/a/ok/1', '/f.pdf', '/f.pdf.html'].map(allowed)).toEqual([true, false, true, false, true]);
  });

  it('refuses a page over the size limit and one that is not HTML', async () => {
    answer({ 'https://site.example/robots.txt': none, 'https://site.example/big': () => new Response('x'.repeat(3_000_001), { headers: { 'content-type': 'text/html' } }), 'https://site.example/pdf': () => new Response('%PDF-', { headers: { 'content-type': 'application/pdf' } }) });
    expect(await reasonOf('https://site.example/big')).toBe('too_large');
    expect(await reasonOf('https://site.example/pdf')).toBe('not_a_web_page');
  });
});
