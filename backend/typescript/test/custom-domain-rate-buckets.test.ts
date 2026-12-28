/**
 * Custom-domain rate limits are per client, not per host (ADR 0295 P3, corrected
 * by the ADR 1015 pilot, 2026-11-01).
 *
 * The incident: one scanner sent ~1,240 probe requests (`.env`, `.git-credentials`,
 * …) to a freshly certified customer domain in one minute. Every request, 404s
 * included, was charged to ONE per-host bucket, so real visitors got 429 on `/`.
 *
 *   - A path the host does not serve is charged only to the client's own "miss"
 *     bucket: a prober throttles itself and nobody else.
 *   - A served request is charged to the client's share of the host first, then
 *     to the host-wide ceiling: one IP cannot spend the host's budget, and a
 *     flood from many IPs is still capped.
 *   - The client is `host/clientIp.ts` (the trusted-proxy walk). The custom-domain
 *     load balancer is a trusted hop, so visitors behind it are told apart.
 *
 * Red on the old guard: the scanner case (B's `/` is 429) and the share case (one
 * IP's flood blocks B). Sabotage-checked in the PR: charging misses to the page
 * bucket, or dropping the per-IP share, turns those red. Re-checked in w83, plus:
 * dropping the host ceiling reddens the flood case, and not trusting the
 * configured load balancer (or caching the trust list across an LB change)
 * reddens the load-balancer case, which runs through the real guard.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { addDomain, verifyDomain, invalidateHostCache, __resetCustomDomains } from '../src/host/customDomains.js';
import { __resetCustomDomainRateLimitsForTests } from '../src/middleware/customDomain.js';

let BASE: string; let PORT = 0; let server: http.Server;
const LIMIT_ENV = [
  'OPENWOP_CUSTOM_DOMAIN_REQS_PER_MIN', 'OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN', 'OPENWOP_CUSTOM_DOMAIN_MISS_IP_REQS_PER_MIN',
  'OPENWOP_CUSTOM_DOMAIN_FILE_REQS_PER_MIN', 'OPENWOP_CUSTOM_DOMAIN_FILE_IP_REQS_PER_MIN', 'OPENWOP_CUSTOM_DOMAIN_LB_IP',
  'OPENWOP_RATELIMIT_IP_REQS_PER_MIN', 'OPENWOP_RATELIMIT_IP_READ_REQS_PER_MIN', 'OPENWOP_PAGES_HOST', 'OPENWOP_PAGES_HOST_REPORT',
  'OPENWOP_RATELIMIT_IP_SITE_CALL_REQS_PER_MIN', 'OPENWOP_RATELIMIT_IP_SITE_FILE_REQS_PER_MIN',
] as const;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const k of LIMIT_ENV) saved[k] = process.env[k];
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { PORT = (server.address() as AddressInfo).port; BASE = `http://127.0.0.1:${PORT}`; res(); }); });
  for (const id of ['users', 'custom-domains']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterEach(() => {
  for (const k of LIMIT_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  __resetCustomDomainRateLimitsForTests();
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Body { user?: { tenantId?: string }; orgId: string; pageId: string; slug: string }
function client() {
  let cookie = '';
  return async (path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text === '' ? '{}' : text) as Body };
  };
}

/** A GET on `host` as the client at `xff` (the socket peer is loopback, a
 *  trusted hop, so `clientIp` reads the forwarded chain like it does behind the
 *  load balancer). */
function get(path: string, host: string, xff: string, method = 'GET'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path, headers: { host, 'x-forwarded-for': xff } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

let seq = 0;
async function boundSite(host: string): Promise<string> {
  const post = client();
  const login = await post('/host/openwop-app/test/login', { email: `cdb-${Date.now()}-${seq++}@acme.test` });
  expect(login.status).toBe(201);
  const tenantId = login.body.user?.tenantId ?? '';
  const org = await post('/host/openwop-app/orgs', { name: 'Bucket Co' });
  const orgId = org.body.orgId;
  const page = await post(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`, { title: 'Home' });
  expect(page.status).toBe(201);
  expect((await post(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${page.body.pageId}/publish`)).status).toBe(200);
  const added = await addDomain({ tenantId, orgId, createdBy: 'u', hostname: host });
  await verifyDomain(tenantId, orgId, host, async () => [[added.verificationToken]]);
  invalidateHostCache();
  return orgId;
}

const A = '203.0.113.7';
const B = '198.51.100.20';
const PROBES = ['/.env', '/.git-credentials', '/phpinfo.php', '/wp-login.php', '/root/.netrc', '/admin', '/config.js', '/.aws/credentials'];

describe('custom-domain rate limits are per client', () => {
  it('a scanner burst from one IP leaves another IP\'s `/` at 200', async () => {
    await __resetCustomDomains();
    await boundSite('scan.acme.test');
    process.env.OPENWOP_CUSTOM_DOMAIN_REQS_PER_MIN = '5';
    process.env.OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN = '5';
    process.env.OPENWOP_CUSTOM_DOMAIN_MISS_IP_REQS_PER_MIN = '4';
    const statuses: number[] = [];
    for (let round = 0; round < 3; round++) for (const p of PROBES) statuses.push(await get(p, 'scan.acme.test', A));
    expect(statuses.slice(0, 4)).toEqual([404, 404, 404, 404]);
    expect(new Set(statuses.slice(4)), 'the prober is throttled on its own misses').toEqual(new Set([429]));
    // The probes (24 of them, against a host ceiling of 5) charged nothing to the
    // page budget: the real visitor loads the site.
    expect(await get('/', 'scan.acme.test', B)).toBe(200);
    expect(await get('/', 'scan.acme.test', B)).toBe(200);
  });

  it('one IP flooding pages exhausts only its own share', async () => {
    await __resetCustomDomains();
    await boundSite('share.acme.test');
    process.env.OPENWOP_CUSTOM_DOMAIN_REQS_PER_MIN = '20';
    process.env.OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN = '3';
    for (let i = 0; i < 3; i++) expect(await get('/', 'share.acme.test', A)).toBe(200);
    expect(await get('/', 'share.acme.test', A), 'A spent its share').toBe(429);
    expect(await get('/', 'share.acme.test', A)).toBe(429);
    expect(await get('/', 'share.acme.test', B), 'B is unaffected').toBe(200);
  });

  // A first visit asks for about ten files. Sabotage: charge them to the page budget again.
  it('the site\'s own files spend no page budget, and have one of their own', async () => {
    await __resetCustomDomains();
    const org = await boundSite('files.acme.test');
    process.env.OPENWOP_CUSTOM_DOMAIN_REQS_PER_MIN = '4';
    process.env.OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN = '2';
    process.env.OPENWOP_CUSTOM_DOMAIN_FILE_REQS_PER_MIN = '9';
    process.env.OPENWOP_CUSTOM_DOMAIN_FILE_IP_REQS_PER_MIN = '6';
    const file = `/host/openwop-app/public/${encodeURIComponent(org)}/_rt/none.css`; // the route's own 404: served, and charged
    for (let i = 0; i < 6; i++) expect(await get(file, 'files.acme.test', A)).toBe(404);
    expect(await get('/', 'files.acme.test', A), 'six files later the page still opens').toBe(200);
    expect(await get(file, 'files.acme.test', A), 'one IP has its share of files').toBe(429);
    for (let i = 0; i < 3; i++) expect(await get(file, 'files.acme.test', B)).toBe(404);
    expect(await get(file, 'files.acme.test', B), 'and the site has a ceiling').toBe(429);
    expect(await get('/', 'files.acme.test', B)).toBe(200);
  });

  // Sabotage: send the envelope to everyone.
  it('a reader over the limit gets a page in their language; a script gets the envelope', async () => {
    await __resetCustomDomains();
    const org = await boundSite('busy.acme.test');
    process.env.OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN = '1';
    const ask = (accept: string, language: string, path = '/') => new Promise<{ status: number; type: string; retry: string; text: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: PORT, path, headers: { host: 'busy.acme.test', 'x-forwarded-for': A, accept, 'accept-language': language } }, (res) => {
        let text = ''; res.setEncoding('utf8'); res.on('data', (c: string) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'] ?? '', retry: res.headers['retry-after'] ?? '', text }));
      });
      req.on('error', reject); req.end();
    });
    expect((await ask('text/html', 'en')).status).toBe(200);
    const french = await ask('text/html,*/*;q=0.8', 'fr-CA,fr;q=0.9');
    expect(french).toMatchObject({ status: 429, retry: '60' });
    expect(french.type).toMatch(/^text\/html/);
    expect(french.text).toContain('<html lang="fr">');
    expect(french.text).toContain('Patientez une minute');
    const script = await ask('application/json', 'fr');
    expect(script.status).toBe(429);
    expect(JSON.parse(script.text)).toMatchObject({ error: 'rate_limited' });

    // The app-wide read limit, which counts the site's files as well, answers a reader the same way.
    __resetCustomDomainRateLimitsForTests();
    process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = '1';
    process.env.OPENWOP_RATELIMIT_IP_READ_REQS_PER_MIN = '1';
    const spanish = await ask('text/html', 'es');
    expect(spanish).toMatchObject({ status: 429 });
    expect(Number(spanish.retry)).toBeGreaterThan(0);
    expect(spanish.text).toContain('<html lang="es">');
    // An API call under the `/api` alias has a rewritten address too, and `fetch` accepts anything: still the envelope.
    __resetCustomDomainRateLimitsForTests();
    const api = await ask('*/*', 'es', `/api/host/openwop-app/public-store/${encodeURIComponent(org)}/products`);
    expect(api.status).toBe(429);
    expect(JSON.parse(api.text)).toMatchObject({ error: 'rate_limited' });
  });

  // Sabotage: count them in the app-wide limit as well. Each visit sends several statistics
  // calls, so ten visitors behind one address spent the write budget a contact form needs.
  it('files and statistics spend none of the app-wide limit; pages and forms still do', async () => {
    await __resetCustomDomains();
    const org = encodeURIComponent(await boundSite('office.acme.test'));
    const office = '192.0.2.44';
    process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = '2';
    process.env.OPENWOP_RATELIMIT_IP_READ_REQS_PER_MIN = '2';
    for (let i = 0; i < 5; i++) {
      expect(await get(`/host/openwop-app/public-analytics/${org}/collect`, 'office.acme.test', office, 'POST'), 'a statistics call').not.toBe(429);
      expect(await get(`/host/openwop-app/public/${org}/_rt/none.css`, 'office.acme.test', office)).toBe(404);
    }
    for (let i = 0; i < 2; i++) expect(await get('/', 'office.acme.test', office, 'POST'), 'the form still goes through').not.toBe(429);
    expect(await get('/', 'office.acme.test', office, 'POST'), 'forms keep the tight limit').toBe(429);
    for (let i = 0; i < 2; i++) expect(await get('/', 'office.acme.test', office)).toBe(200);
    expect(await get('/', 'office.acme.test', office), 'and so do pages').toBe(429);
  });

  // The guard's budgets are per site, and there is no end to the number of sites.
  // Sabotage: let these requests past the app-wide limiter uncounted.
  it('one address has one ceiling for files and one for statistics over all sites', async () => {
    await __resetCustomDomains();
    process.env.OPENWOP_PAGES_HOST = 'pages.acme.test';
    process.env.OPENWOP_PAGES_HOST_REPORT = 'mailto:abuse@acme.test';
    process.env.OPENWOP_RATELIMIT_IP_SITE_CALL_REQS_PER_MIN = '4';
    process.env.OPENWOP_RATELIMIT_IP_SITE_FILE_REQS_PER_MIN = '4';
    const one = encodeURIComponent(await boundSite('one.acme.test')); const two = encodeURIComponent(await boundSite('two.acme.test'));
    const call = (org: string) => `/host/openwop-app/public-analytics/${org}/collect`;
    const file = (org: string) => `/host/openwop-app/public/${org}/_rt/none.css`;
    // Two sites on their own domains, then two workspaces of the shared pages host.
    for (const [ip, a, b] of [['192.0.2.61', 'one.acme.test', 'two.acme.test'], ['192.0.2.62', 'pages.acme.test', 'pages.acme.test']] as const) {
      for (let i = 0; i < 2; i++) {
        for (const [host, org] of [[a, one], [b, two]] as const) {
          expect(await get(call(org), host, ip, 'POST'), `a call on ${host}`).not.toBe(429);
          expect(await get(file(org), host, ip), `a file on ${host}`).toBe(404);
        }
      }
      for (const [host, org] of [[a, one], [b, two]] as const) {
        expect(await get(call(org), host, ip, 'POST'), 'the fifth call, on either site').toBe(429);
        expect(await get(file(org), host, ip), 'the fifth file').toBe(429);
      }
    }
    expect(await get('/', 'one.acme.test', '192.0.2.61', 'POST'), 'a form from that address still goes through').not.toBe(429);
    expect(await get(file(one), 'one.acme.test', '192.0.2.63'), 'another address is not touched').toBe(404);
  });

  it('the host ceiling still caps a flood spread over many IPs', async () => {
    await __resetCustomDomains();
    await boundSite('flood.acme.test');
    process.env.OPENWOP_CUSTOM_DOMAIN_REQS_PER_MIN = '5';
    process.env.OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN = '2';
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const ip = `192.0.2.${10 + i}`;
      statuses.push(await get('/', 'flood.acme.test', ip));
    }
    // Six distinct IPs, each well inside its own share of 2: the host ceiling of 5 binds.
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(await get('/', 'flood.acme.test', '192.0.2.99'), 'the host stays capped for a new IP too').toBe(429);
  });

  it('visitors behind the custom-domain load balancer are told apart', async () => {
    await __resetCustomDomains();
    await boundSite('lb.acme.test');
    const LB = '34.149.148.86';
    process.env.OPENWOP_CUSTOM_DOMAIN_REQS_PER_MIN = '50';
    process.env.OPENWOP_CUSTOM_DOMAIN_IP_REQS_PER_MIN = '1';
    process.env.OPENWOP_CUSTOM_DOMAIN_LB_IP = LB;
    // The LB appends `<client>, <lb>`; the socket peer (loopback) is a trusted hop.
    expect(await get('/', 'lb.acme.test', `${A}, ${LB}`)).toBe(200);
    expect(await get('/', 'lb.acme.test', `${A}, ${LB}`), 'A spent its own share').toBe(429);
    expect(await get('/', 'lb.acme.test', `${B}, ${LB}`), 'B behind the same LB has its own share').toBe(200);
    // A forged left-hand entry is never read: this is still A, and A is spent.
    expect(await get('/', 'lb.acme.test', `6.6.6.6, ${A}, ${LB}`)).toBe(429);
    // Unconfigured, the LB is the farthest untrusted hop: everyone shares it.
    delete process.env.OPENWOP_CUSTOM_DOMAIN_LB_IP;
    __resetCustomDomainRateLimitsForTests();
    expect(await get('/', 'lb.acme.test', `${A}, ${LB}`)).toBe(200);
    expect(await get('/', 'lb.acme.test', `${B}, ${LB}`), 'unconfigured, B shares the LB\'s spent share').toBe(429);
  });
});
