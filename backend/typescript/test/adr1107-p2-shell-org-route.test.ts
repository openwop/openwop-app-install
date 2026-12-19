/**
 * ADR 1107 D1 / P2 (ADR 1236 PR 6, #5788 §3) — the shell's organization is a
 * convenience, never an authority.
 *
 * The SPA now remembers a person's selected org in the browser
 * (`frontend/react/src/ui/shellOrg.ts`, `localStorage`) and hands it to every
 * org-scoped page and to adopter pages through `useShellOrg()`. A stored id is
 * client-controlled: it can be stale, copied from another browser profile, or
 * edited by hand. The P2 row's server-side witness is that such an id "changes
 * nothing server-side". This file asserts that on the route an adopter page
 * would call with it: the forms feature's org-scoped list/create pair, gated by
 * the shared `requireOrgScope` (`features/featureRoute.ts`).
 *
 * The READ half (an outsider's GET of another workspace's org answers
 * `404 not_found`) is already witnessed by
 * `test/orgscope-shared-workspace.test.ts` ("an OUTSIDER (another tenant) is
 * refused 404" and the cross-workspace case) and is not duplicated here. What
 * that file does not assert is the WRITE half and its content: a create sent
 * with a foreign org id must be refused AND must leave the owner's org exactly
 * as it was. That is this file.
 *
 * Fixture: the production path, as in `orgscope-shared-workspace.test.ts`:
 * sign in through the test login, create and switch into a real `ws:`
 * workspace, create the org through the routes. `OPENWOP_DEMO_MODE` is unset,
 * because the demo owner bypass would admit the outsider as an owner and make
 * the refusal vacuous.
 *
 * SABOTAGE that turns it red (witnessed by hand, 2026-12-09): drop the
 * org-tenant half of `assertOrgScope`'s existence check
 * (`host/accessControlService.ts`, `!org || org.tenantId !== tenantId` →
 * `!org`). Both cases go red: the foreign org is no longer reported as absent,
 * and the caller gets `403 forbidden_scope` (`workspace:write`) instead of
 * `404 not_found`, i.e. a refusal that confirms the org exists. Nothing was
 * written in that run; the scope check still stopped the write.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';

let BASE: string;
let server: http.Server;
const ENV_KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_DEMO_MODE', 'OPENWOP_AUTH_DISABLE_COOKIES'] as const;
const savedEnv = new Map<string, string | undefined>(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_DEMO_MODE;
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'forms']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  for (const [k, v] of savedEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

interface Res<T> { status: number; body: T }
interface WorkspaceBody { workspaceId: string }
interface SwitchBody { active: string }
interface OrgBody { org?: { orgId: string }; orgId?: string }
interface FormRow { formId: string; tenantId: string; title: string }
interface FormsBody { forms?: FormRow[] }
interface ErrorBody { error: string; message: string }
const ORG_NOT_FOUND: ErrorBody = { error: 'not_found', message: 'Organization not found.' };

function client() {
  let cookie = '';
  // One boundary: the parsed JSON is typed by the caller's `T` (the route's shape).
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as Headers & { getSetCookie?: () => string[] };
    const single = res.headers.get('set-cookie');
    const setCookies: string[] = typeof h.getSetCookie === 'function' ? h.getSetCookie() : single ? [single] : [];
    for (const sc of setCookies) { const m = /(__session=[^;]+)/.exec(sc); if (m) cookie = m[1]; }
    const parsed: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);
    return { status: res.status, body: parsed as T };
  };
  return { get: <T>(p: string) => call<T>('GET', p), post: <T>(p: string, b?: unknown) => call<T>('POST', p, b) };
}

let n = 0;
const FORMS = (orgId: string): string => `/host/openwop-app/forms/orgs/${encodeURIComponent(orgId)}/forms`;

async function signIn(c: ReturnType<typeof client>): Promise<void> {
  const r = await c.post('/host/openwop-app/test/login', { email: `shellorg-${Date.now()}-${n++}@acme.test` });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
}

async function sharedWorkspace(c: ReturnType<typeof client>): Promise<string> {
  const ws = await c.post<WorkspaceBody>('/host/openwop-app/workspaces', { name: `WS ${n++}` });
  expect(ws.status, JSON.stringify(ws.body)).toBe(201);
  const sw = await c.post<SwitchBody>(`/host/openwop-app/workspaces/${encodeURIComponent(ws.body.workspaceId)}/switch`);
  expect(sw.status, JSON.stringify(sw.body)).toBe(200);
  return ws.body.workspaceId;
}

async function createOrg(c: ReturnType<typeof client>): Promise<string> {
  const org = await c.post<OrgBody>('/host/openwop-app/orgs', { name: `Org ${n++}` });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  const orgId = org.body.org?.orgId ?? org.body.orgId ?? '';
  expect(orgId, 'org creation must yield an id').toBeTruthy();
  return orgId;
}

describe('ADR 1107 P2 — a stored org id the caller cannot read changes nothing server-side', () => {
  it('1. a create sent with another workspace\'s org id is refused, and the owner\'s org is unchanged', async () => {
    const owner = client();
    await signIn(owner);
    await sharedWorkspace(owner);
    const orgId = await createOrg(owner);
    const seeded = await owner.post<FormRow | { form: FormRow }>(FORMS(orgId), { title: 'Owner form', fields: [] });
    expect(seeded.status, JSON.stringify(seeded.body)).toBe(201);
    const before = await owner.get<FormsBody>(FORMS(orgId));
    expect(before.status).toBe(200);
    const beforeRows = (before.body.forms ?? []).map((f) => `${f.formId}:${f.title}`).sort();
    expect(beforeRows.length, 'the owner\'s org must hold the seeded row').toBe(1);

    // A different person, who never joined, holds `orgId` as their "stored
    // shell org" (a stale id, another profile's id, or a hand edit).
    const outsider = client();
    await signIn(outsider);
    const write = await outsider.post<ErrorBody>(FORMS(orgId), { title: 'Planted by outsider', fields: [] });
    expect(write.status, `a foreign org id must not be writable; got ${write.status} ${JSON.stringify(write.body)}`).toBe(404);
    expect(write.body).toMatchObject(ORG_NOT_FOUND);

    // Nothing landed: the owner's org reads back exactly as before.
    const after = await owner.get<FormsBody>(FORMS(orgId));
    expect(after.status).toBe(200);
    expect((after.body.forms ?? []).map((f) => `${f.formId}:${f.title}`).sort()).toEqual(beforeRows);
  });

  it('2. the same holds for a member of ANOTHER shared workspace (active-tenant check, not mere membership)', async () => {
    const a = client();
    await signIn(a);
    await sharedWorkspace(a);
    const orgInA = await createOrg(a);

    const b = client();
    await signIn(b);
    await sharedWorkspace(b);
    const orgInB = await createOrg(b);

    const write = await b.post<ErrorBody>(FORMS(orgInA), { title: 'Cross-workspace plant', fields: [] });
    expect(write.status, JSON.stringify(write.body)).toBe(404);
    expect(write.body).toMatchObject(ORG_NOT_FOUND);

    const listA = await a.get<FormsBody>(FORMS(orgInA));
    expect(listA.status).toBe(200);
    expect((listA.body.forms ?? []).map((f) => f.title)).not.toContain('Cross-workspace plant');
    // And B's own org did not absorb it either: the refusal is not a redirect.
    const listB = await b.get<FormsBody>(FORMS(orgInB));
    expect(listB.status).toBe(200);
    expect((listB.body.forms ?? []).map((f) => f.title)).not.toContain('Cross-workspace plant');
  });
});
