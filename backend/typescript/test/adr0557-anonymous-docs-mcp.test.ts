/**
 * ADR 0557 (REVISED 2026-12-19) — anonymous, rate-limited, read-only access to
 * `docs_search` / `docs_get` on the RFC 0020 MCP mount, over PUBLIC docs only.
 *
 * Drives the real app in the COOKIE posture (prod's): a credential-less POST
 * gets an `anon:<sid>` principal minted by the auth middleware, which is exactly
 * the caller the mount refuses today (`mcp-mount-anonymous-principal.test.ts`).
 *
 * Fixture (seeded once, read-only afterwards, so cases are order-independent):
 *   tenant A, org SITE (the public site org):
 *     - `install`       PUBLISHED docs page  ("zebrapublic")
 *     - `secret-draft`  DRAFT docs page      ("quokkadraft")
 *     - `pricing`       PUBLISHED, NOT docs
 *   tenant A, org OTHER (same tenant, not the site org):
 *     - `other-org-doc` PUBLISHED docs page  ("wombatother")
 *   tenant B, org B:
 *     - `tenant-b-doc`  PUBLISHED docs page  ("platypusb")
 *
 * unique-kill: backend/typescript/src/features/docs/publicDocsMcp.ts — drop the site-org narrowing from `publicDocsReadScope` and an anonymous caller reads a docs page from another org of the site tenant; no other test drives the anonymous MCP lane.
 *
 * Red when (sabotage witnesses, ADR 0557 § Implementation record):
 *   - the site-org narrowing is dropped from the public read scope → the
 *     OTHER-org doc comes back (public predicate);
 *   - the anonymous tool allowlist is dropped → a non-allowlisted registration
 *     is accepted (allowlist);
 *   - the anonymous per-IP budget is skipped → no 429 (rate limit).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { getSetCookies } from './headerCookies.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createPage, transitionPage } from '../src/features/cms/cmsService.js';
import { syncDocsPage } from '../src/features/docs/docsKnowledgeService.js';
import { listTools } from '../src/host/mcpServerRegistry.js';
import { ANONYMOUS_MCP_TOOL_ALLOWLIST, anonymousMcpTools, registerAnonymousMcpTool } from '../src/host/mcpAnonymousTools.js';
import { _resetRateLimitState } from '../src/middleware/rateLimit.js';

let server: http.Server;
let BASE = '';
let COOKIE_A = '';
let TENANT_A = '';
let SITE = '';
let OTHER = '';
let TENANT_B = '';
let ORG_B = '';

const ENV_KEYS = [
  'OPENWOP_STORAGE_DSN', 'OPENWOP_MCP_SERVER_ENABLED', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_SESSION_SECRET',
  'OPENWOP_MCP_ANON_DOCS_ENABLED', 'OPENWOP_MCP_ANON_IP_REQS_PER_MIN', 'OPENWOP_RATELIMIT_IP_REQS_PER_MIN',
  'OPENWOP_PUBLIC_SITE_ORG_ID', 'OPENWOP_TEST_SEAM_ENABLED', 'OPENWOP_ANON_ACTOR_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES',
] as const;
const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

async function setToggle(id: string, status: 'on' | 'off'): Promise<void> {
  const d = getToggleDefault(id);
  expect(d, `${id} toggle must be declared`).toBeTruthy();
  if (d) await saveConfig({ ...d, status }, 'test');
}

interface CallBody { user?: { tenantId?: string }; tenantId?: string; orgId?: string }
async function signIn(email: string): Promise<{ cookie: string; tenantId: string; post: (path: string, body: unknown) => Promise<CallBody> }> {
  let cookie = '';
  const post = async (path: string, body: unknown): Promise<CallBody> => {
    const res = await fetch(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]!; }
    return (await res.json()) as CallBody;
  };
  const login = await post('/host/openwop-app/test/login', { email });
  return { get cookie() { return cookie; }, tenantId: login.user?.tenantId ?? login.tenantId ?? '', post };
}

async function publishDoc(tenantId: string, orgId: string, slug: string, title: string, body: string): Promise<void> {
  const page = await createPage({ tenantId, orgId, title, slug, collection: 'docs', sections: [{ type: 'richText', data: { heading: title, text: body } }], createdBy: 'u1' });
  await transitionPage(tenantId, orgId, page.pageId, 'publish', 'u1');
  await syncDocsPage({ tenantId, orgId, pageId: page.pageId, slug, title, collection: 'docs', event: 'published' });
}

/** One MCP JSON-RPC call. No cookie ⇒ anonymous. No protocol header ⇒ legacy. */
async function mcp(method: string, params: Record<string, unknown> = {}, opts: { cookie?: string; current?: boolean } = {}): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.cookie) headers.cookie = opts.cookie;
  let payload: Record<string, unknown> = { jsonrpc: '2.0', id: 1, method, params };
  if (opts.current) {
    headers['MCP-Protocol-Version'] = '2026-07-28';
    headers['Mcp-Method'] = method;
    payload = { ...payload, params: { ...params, _meta: { 'openwop/protocolVersion': '2026-07-28' } } };
  }
  const res = await fetch(`${BASE}/host/openwop-app/mcp`, { method: 'POST', headers, body: JSON.stringify(payload) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
}

const resultText = (body: Record<string, unknown>): unknown => {
  const result = body.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
  expect(result?.isError, JSON.stringify(body)).toBe(false);
  return JSON.parse(result!.content![0]!.text!);
};

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_MCP_SERVER_ENABLED = 'true';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = '10000';
  process.env.OPENWOP_MCP_ANON_IP_REQS_PER_MIN = '10000';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES; // the COOKIE posture — prod's
  delete process.env.OPENWOP_TEST_SEAM_ENABLED;    // no seam principal fallback
  delete process.env.OPENWOP_ANON_ACTOR_ENABLED;   // anonymousActor NOT advertised
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  await setToggle('docs', 'on');
  // `users` left core in core-shrink; switch it on only where this build still declares it.
  { const u = getToggleDefault('users'); if (u) await saveConfig({ ...u, status: 'on' }, 'test'); }

  const a = await signIn(`adr0557-a-${Date.now()}@acme.test`);
  TENANT_A = a.tenantId;
  SITE = (await a.post('/host/openwop-app/orgs', { name: 'Public Site' })).orgId ?? '';
  OTHER = (await a.post('/host/openwop-app/orgs', { name: 'Internal Org' })).orgId ?? '';
  COOKIE_A = a.cookie;
  const b = await signIn(`adr0557-b-${Date.now()}@other.test`);
  TENANT_B = b.tenantId;
  ORG_B = (await b.post('/host/openwop-app/orgs', { name: 'Tenant B Org' })).orgId ?? '';
  for (const v of [TENANT_A, SITE, OTHER, COOKIE_A, TENANT_B, ORG_B]) expect(v).not.toBe('');
  expect(TENANT_A).not.toBe(TENANT_B);

  await publishDoc(TENANT_A, SITE, 'install', 'Installation', 'Run the zebrapublic installer.');
  await createPage({ tenantId: TENANT_A, orgId: SITE, title: 'Secret Draft', slug: 'secret-draft', collection: 'docs', sections: [{ type: 'richText', data: { heading: 'Secret', text: 'quokkadraft unreleased plans.' } }], createdBy: 'u1' });
  const pricing = await createPage({ tenantId: TENANT_A, orgId: SITE, title: 'Pricing', slug: 'pricing', sections: [{ type: 'hero', data: { heading: 'Plans' } }], createdBy: 'u1' });
  await transitionPage(TENANT_A, SITE, pricing.pageId, 'publish', 'u1');
  await publishDoc(TENANT_A, OTHER, 'other-org-doc', 'Other Org Doc', 'The wombatother internal guide.');
  await publishDoc(TENANT_B, ORG_B, 'tenant-b-doc', 'Tenant B Doc', 'The platypusb private guide.');

  process.env.OPENWOP_PUBLIC_SITE_ORG_ID = SITE;
  process.env.OPENWOP_MCP_ANON_DOCS_ENABLED = 'true';
});

beforeEach(() => { _resetRateLimitState(); });

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  for (const k of ENV_KEYS) { if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

describe('ADR 0557 — anonymous callers get PUBLIC docs only', () => {
  it('docs_get returns a published site-org doc', async () => {
    const r = await mcp('tools/call', { name: 'docs_get', arguments: { slug: 'install' } });
    expect(r.status).toBe(200);
    const out = resultText(r.body) as { doc: { slug: string; url: string; text: string } | null };
    expect(out.doc?.slug).toBe('install');
    expect(out.doc?.url).toBe('/docs/install');
    expect(out.doc?.text).toContain('zebrapublic');
  });

  it('docs_search finds the published site-org doc', async () => {
    const r = await mcp('tools/call', { name: 'docs_search', arguments: { query: 'zebrapublic installer' } });
    const out = resultText(r.body) as { hits: Array<{ url: string }> };
    expect(out.hits.map((h) => h.url)).toContain('/docs/install');
  });

  it('a DRAFT docs page never comes back (get or search)', async () => {
    const got = resultText((await mcp('tools/call', { name: 'docs_get', arguments: { slug: 'secret-draft' } })).body) as { doc: unknown };
    expect(got.doc).toBeNull();
    const found = resultText((await mcp('tools/call', { name: 'docs_search', arguments: { query: 'quokkadraft unreleased plans' } })).body) as { hits: Array<{ url: string }> };
    expect(found.hits.map((h) => h.url)).not.toContain('/docs/secret-draft');
    expect(JSON.stringify(found.hits)).not.toContain('quokkadraft');
  });

  it('a published page that is not in the docs collection is not a doc', async () => {
    const got = resultText((await mcp('tools/call', { name: 'docs_get', arguments: { slug: 'pricing' } })).body) as { doc: unknown };
    expect(got.doc).toBeNull();
  });

  it('a docs page in ANOTHER org of the site tenant never comes back (get or search)', async () => {
    const got = resultText((await mcp('tools/call', { name: 'docs_get', arguments: { slug: 'other-org-doc' } })).body) as { doc: unknown };
    expect(got.doc).toBeNull();
    const found = resultText((await mcp('tools/call', { name: 'docs_search', arguments: { query: 'wombatother internal guide' } })).body) as { hits: Array<{ url: string; snippet: string }> };
    // The in-memory index may rank every site-org chunk at score 0, so the
    // assertion is on what must NOT appear, not on an empty list.
    expect(found.hits.map((h) => h.url)).not.toContain('/docs/other-org-doc');
    expect(JSON.stringify(found.hits)).not.toContain('wombatother');
  });

  it('a docs page in ANOTHER tenant never comes back (get or search)', async () => {
    const got = resultText((await mcp('tools/call', { name: 'docs_get', arguments: { slug: 'tenant-b-doc' } })).body) as { doc: unknown };
    expect(got.doc).toBeNull();
    const found = resultText((await mcp('tools/call', { name: 'docs_search', arguments: { query: 'platypusb private guide' } })).body) as { hits: Array<{ url: string }> };
    expect(found.hits.map((h) => h.url)).not.toContain('/docs/tenant-b-doc');
    expect(JSON.stringify(found.hits)).not.toContain('platypusb');
  });
});

describe('ADR 0557 — anonymous callers reach nothing else', () => {
  it('tools/list shows exactly the two docs tools', async () => {
    const r = await mcp('tools/list');
    expect(r.status).toBe(200);
    const tools = (r.body.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(tools).toEqual(['docs_get', 'docs_search']);
  });

  it('every other host tool is refused uniformly, gated or not', async () => {
    const others = listTools().map((t) => t.name).filter((n) => !ANONYMOUS_MCP_TOOL_ALLOWLIST.has(n));
    expect(others.length).toBeGreaterThan(0);
    for (const name of [...others, 'no_such_tool']) {
      const r = await mcp('tools/call', { name, arguments: {} });
      expect(r.status, name).toBe(200);
      expect((r.body.error as { message?: string } | undefined)?.message, name).toBe(`tool '${name}' not exposed`);
      expect(r.body.result, name).toBeUndefined();
    }
  });

  it('every non-tool method is refused (no run, no model)', async () => {
    for (const method of ['resources/list', 'resources/read', 'prompts/list', 'prompts/get', 'sampling/createMessage', 'elicitation/create', 'logging/setLevel', 'completion/complete']) {
      const r = await mcp(method, {});
      expect((r.body.error as { code?: number } | undefined)?.code, method).toBe(-32601);
    }
  });

  it('a non-allowlisted tool cannot be registered on the anonymous lane, and is never listed', async () => {
    expect(() => registerAnonymousMcpTool({
      name: 'notebooks_list',
      description: 'rogue',
      inputSchema: { type: 'object', properties: {} },
      available: async () => true,
      call: async () => ({ leaked: true }),
    })).toThrow(/not on the anonymous MCP allowlist/);
    expect((await anonymousMcpTools()).map((t) => t.name)).toEqual(['docs_get', 'docs_search']);
  });

  it('schema-invalid and over-long arguments are refused before any read', async () => {
    const missing = await mcp('tools/call', { name: 'docs_get', arguments: {} });
    expect((missing.body.error as { code?: number }).code).toBe(-32602);
    const long = await mcp('tools/call', { name: 'docs_search', arguments: { query: 'x'.repeat(513) } });
    expect((long.body.error as { message?: string }).message).toMatch(/exceeds 512/);
  });

  it('the CURRENT (2026-07-28) profile still refuses an anonymous caller (RFC 0153 §E)', async () => {
    const r = await mcp('tools/list', {}, { current: true });
    expect(r.status).toBe(401);
    expect((r.body.details as { reason?: string }).reason).toBe('anonymous_principal_refused');
  });
});

describe('ADR 0557 — off unless switched on, and closed unless docs is on', () => {
  it('the operator switch OFF ⇒ the anonymous caller is refused exactly as before', async () => {
    delete process.env.OPENWOP_MCP_ANON_DOCS_ENABLED;
    try {
      const r = await mcp('tools/list');
      expect(r.status).toBe(401);
      expect((r.body.details as { reason?: string }).reason).toBe('anonymous_principal_refused');
    } finally {
      process.env.OPENWOP_MCP_ANON_DOCS_ENABLED = 'true';
    }
  });

  it('the docs toggle OFF ⇒ the lane is closed and the caller is refused', async () => {
    await setToggle('docs', 'off');
    try {
      const r = await mcp('tools/call', { name: 'docs_get', arguments: { slug: 'install' } });
      expect(r.status).toBe(401);
    } finally {
      await setToggle('docs', 'on');
    }
  });

  it('no public site org configured ⇒ the lane is closed', async () => {
    delete process.env.OPENWOP_PUBLIC_SITE_ORG_ID;
    try {
      expect((await mcp('tools/list')).status).toBe(401);
    } finally {
      process.env.OPENWOP_PUBLIC_SITE_ORG_ID = SITE;
    }
  });
});

describe('ADR 0557 — the anonymous per-IP budget', () => {
  it('over budget ⇒ the canonical 429 with Retry-After', async () => {
    process.env.OPENWOP_MCP_ANON_IP_REQS_PER_MIN = '3';
    try {
      for (let i = 0; i < 3; i++) expect((await mcp('tools/list')).status).toBe(200);
      const r = await mcp('tools/list');
      expect(r.status).toBe(429);
      expect(Number(r.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(r.body.error).toBe('rate_limited');
      expect((r.body.details as { reason?: string }).reason).toBe('mcp_anon_ip_rate');
    } finally {
      process.env.OPENWOP_MCP_ANON_IP_REQS_PER_MIN = '10000';
    }
  });
});

describe('ADR 0557 — authenticated callers are unchanged', () => {
  it('a signed-in caller sees the same tools/list with the lane on and off', async () => {
    const on = await mcp('tools/list', {}, { cookie: COOKIE_A });
    delete process.env.OPENWOP_MCP_ANON_DOCS_ENABLED;
    let off;
    try { off = await mcp('tools/list', {}, { cookie: COOKIE_A }); } finally { process.env.OPENWOP_MCP_ANON_DOCS_ENABLED = 'true'; }
    expect(on.status).toBe(200);
    expect(on.body).toEqual(off.body);
    // The authed list is the registry's, not the anonymous allowlist.
    const names = (on.body.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    expect(names).toContain('docs_search');
    expect(names.length).toBeGreaterThan(2);
  });

  it('a signed-in caller keeps the full capability set on initialize', async () => {
    const r = await mcp('initialize', { protocolVersion: '2025-06-18' }, { cookie: COOKIE_A });
    expect(Object.keys((r.body.result as { capabilities: Record<string, unknown> }).capabilities).sort()).toEqual(['logging', 'prompts', 'resources', 'tools']);
    const anon = await mcp('initialize', { protocolVersion: '2025-06-18' });
    expect(Object.keys((anon.body.result as { capabilities: Record<string, unknown> }).capabilities)).toEqual(['tools']);
  });

  it('a signed-in caller still reads its OWN tenant through the run lane (another org of its tenant included)', async () => {
    const r = await mcp('tools/call', { name: 'docs_get', arguments: { slug: 'other-org-doc' } }, { cookie: COOKIE_A });
    expect(r.status).toBe(200);
    const result = r.body.result as { content: Array<{ text: string }>; isError: boolean };
    expect(result.isError, JSON.stringify(r.body)).toBe(false);
    expect(result.content[0]!.text).toContain('wombatother');
  });

  it('the anonymous budget never applies to a signed-in caller', async () => {
    process.env.OPENWOP_MCP_ANON_IP_REQS_PER_MIN = '1';
    try {
      for (let i = 0; i < 3; i++) expect((await mcp('tools/list', {}, { cookie: COOKIE_A })).status).toBe(200);
    } finally {
      process.env.OPENWOP_MCP_ANON_IP_REQS_PER_MIN = '10000';
    }
  });
});
