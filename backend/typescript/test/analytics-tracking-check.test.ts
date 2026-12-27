/**
 * unique-kill: backend/typescript/src/features/analytics/analyticsService.ts — the tracking check counting any conversion as a form, taking the first arrival, or reading another organisation
 *
 * Campaign Studio ANL-06 — the tracking check: the last arrival of a page view, a
 * stored form submission and a paid order, per org.
 *
 * Unit cases on the pure fold, then the real app.
 *
 * Sabotage (analyticsService.ts / routes.ts), one at a time: counting ANY conversion
 * as a form reds 1 and 4; taking the first arrival in place of the last reds 2;
 * dropping the org filter reds 5; dropping the route's authz reds 6.
 *
 * ADR 1282 (Campaign Studio ANL-01) — the event list and the intake check, cases 7–11:
 * versions, conflicts and refusals in the service; the beacon counting and (strict)
 * refusing what the list does not cover; who may edit and who may turn strict on;
 * the per-day cap on counted names.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { foldTrackingCheck, recordEvent, listEvents, type TrackingCheck } from '../src/features/analytics/analyticsService.js';
import {
  MAX_NAMES_PER_DAY, OTHER_NAMES_KEY, __resetNamesSeenForTests, checkEvent, countProblem, definitionVersions, listDefinitions, problemSummary, retireDefinition, saveDefinition, setStrict,
} from '../src/features/analytics/eventDefinitions.js';
import { registerEventSchema } from '../src/features/cdp/eventSchemaService.js';

const NONE = [
  { signal: 'pageview', lastAt: null, count: 0 },
  { signal: 'form', lastAt: null, count: 0 },
  { signal: 'purchase', lastAt: null, count: 0 },
];

describe('ANL-06 — foldTrackingCheck', () => {
  it('1. nothing recorded: all three signals, none arrived; other events prove nothing', () => {
    expect(foldTrackingCheck([])).toEqual(NONE);
    expect(foldTrackingCheck([
      { type: 'event', name: 'form.submitted', ts: '2026-12-01T00:00:00.000Z' }, // not a conversion
      { type: 'conversion', name: 'signup', ts: '2026-12-01T00:00:00.000Z' },     // some other conversion
      { type: 'conversion', ts: '2026-12-01T00:00:00.000Z' },                       // unnamed
    ])).toEqual(NONE);
  });

  it('2. each signal reports its LAST arrival and how many are retained', () => {
    expect(foldTrackingCheck([
      { type: 'pageview', ts: '2026-12-03T00:00:00.000Z' },
      { type: 'pageview', ts: '2026-12-05T00:00:00.000Z' },
      { type: 'pageview', ts: '2026-12-04T00:00:00.000Z' },
      { type: 'conversion', name: 'form.submitted', ts: '2026-12-02T00:00:00.000Z' },
      { type: 'conversion', name: 'commerce.order.paid', ts: '2026-12-06T00:00:00.000Z' },
      { type: 'conversion', name: 'commerce.order.paid', ts: '2026-12-01T00:00:00.000Z' },
    ])).toEqual([
      { signal: 'pageview', lastAt: '2026-12-05T00:00:00.000Z', count: 3 },
      { signal: 'form', lastAt: '2026-12-02T00:00:00.000Z', count: 1 },
      { signal: 'purchase', lastAt: '2026-12-06T00:00:00.000Z', count: 2 },
    ]);
  });
});

let BASE: string;
let server: http.Server;
let n = 0;

function client() {
  let cookie = '';
  return async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of typeof h.getSetCookie === 'function' ? h.getSetCookie() : []) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    return { status: res.status, body: (await res.json().catch(() => undefined)) as T };
  };
}
async function ownerWithOrg(): Promise<{ call: ReturnType<typeof client>; orgId: string; tenantId: string }> {
  const call = client();
  const su = await call<{ user?: { tenantId?: string } }>('POST', '/host/openwop-app/test/login', { email: `trk-${Date.now()}-${n++}@acme.test` });
  expect(su.status).toBe(201);
  const org = await call<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status).toBe(201);
  return { call, orgId: org.body.orgId, tenantId: su.body.user?.tenantId ?? '' };
}
const check = (orgId: string): string => `/host/openwop-app/analytics/orgs/${orgId}/tracking-check`;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'analytics']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ANL-06 — the tracking check route', () => {
  it('3. a new org: nothing has arrived, and nothing was purged', async () => {
    const { call, orgId } = await ownerWithOrg();
    const r = await call<TrackingCheck>('GET', check(orgId));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ signals: NONE, retainedSince: null });
  });

  it('4. a page view from the beacon and a server-recorded form and order each show; a browser cannot fake the last two', async () => {
    const { call, orgId, tenantId } = await ownerWithOrg();
    const anon = client();
    expect((await anon('POST', `/host/openwop-app/public-analytics/${orgId}/collect`, { type: 'pageview', path: '/p', sessionKey: 's1' })).status).toBe(201);
    // The beacon refuses the server-recorded names, so this adds no form line.
    await anon('POST', `/host/openwop-app/public-analytics/${orgId}/collect`, { type: 'conversion', name: 'form.submitted', sessionKey: 's1' });
    // Some other conversion from the beacon is recorded, and is neither a form nor a purchase.
    expect((await anon('POST', `/host/openwop-app/public-analytics/${orgId}/collect`, { type: 'conversion', name: 'signup', sessionKey: 's1' })).status).toBe(201);
    let r = await call<TrackingCheck>('GET', check(orgId));
    expect(r.body.signals.map((s) => [s.signal, s.count])).toEqual([['pageview', 1], ['form', 0], ['purchase', 0]]);
    expect(r.body.signals[0]!.lastAt).toMatch(/^\d{4}-\d\d-\d\dT/);

    await recordEvent({ tenantId, orgId, raw: { type: 'conversion', name: 'form.submitted' } });
    await recordEvent({ tenantId, orgId, raw: { type: 'conversion', name: 'commerce.order.paid' } });
    r = await call<TrackingCheck>('GET', check(orgId));
    expect(r.body.signals.map((s) => [s.signal, s.count])).toEqual([['pageview', 1], ['form', 1], ['purchase', 1]]);
    for (const s of r.body.signals) expect(s.lastAt, s.signal).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('5. another org of the same workspace sees none of it', async () => {
    const { call, orgId, tenantId } = await ownerWithOrg();
    await recordEvent({ tenantId, orgId, raw: { type: 'pageview', path: '/p' } });
    const other = await call<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Second client' });
    expect(other.status).toBe(201);
    expect((await call<TrackingCheck>('GET', check(other.body.orgId))).body.signals).toEqual(NONE);
    expect((await call<TrackingCheck>('GET', check(orgId))).body.signals[0]).toMatchObject({ signal: 'pageview', count: 1 });
  });

  it('6. a signed-out caller and a stranger are refused', async () => {
    const { orgId } = await ownerWithOrg();
    expect((await client()('GET', check(orgId))).status).toBe(401);
    const stranger = await ownerWithOrg();
    const r = await stranger.call<{ signals?: unknown }>('GET', check(orgId));
    expect([403, 404]).toContain(r.status);
    expect(r.body?.signals).toBeUndefined();
  });
});

// ── ADR 1282 (ANL-01) — the event list ─────────────────────────────────────────
async function ownerWithMember(role: string): Promise<{ owner: ReturnType<typeof client>; member: ReturnType<typeof client>; orgId: string }> {
  const tenantId = `org:evdef-${Date.now()}-${n++}`;
  const owner = client();
  expect((await owner('POST', '/host/openwop-app/test/login', { email: `evo-${n++}@acme.test`, tenantId })).status).toBe(201);
  const member = client();
  const mu = await member<{ user: { userId: string } }>('POST', '/host/openwop-app/test/login', { email: `evm-${n++}@acme.test`, tenantId });
  expect(mu.status).toBe(201);
  const org = await owner<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status).toBe(201);
  const add = await owner('POST', `/host/openwop-app/test/orgs/${encodeURIComponent(org.body.orgId)}/members`, { displayName: 'M', subject: mu.body.user.userId, roles: [role] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  return { owner, member, orgId: org.body.orgId };
}
const defs = (orgId: string, suffix = ''): string => `/host/openwop-app/analytics/orgs/${orgId}/event-definitions${suffix}`;
const beacon = (orgId: string): string => `/host/openwop-app/public-analytics/${orgId}/collect`;
interface DefsView { definitions: Array<{ nameKey: string; version: number; status: string; props: unknown[] }>; strict: boolean; problems: Array<{ nameKey: string; unlisted: number; retired: number; mismatch: number; refused: number; lastMissing?: string[]; lastWrongType?: string[] }>; builtIn: Array<{ nameKey: string }>; customerData: unknown[] }

describe('ADR 1282 — the event list (ANL-01)', () => {
  it('7. versions, conflicts and refusals in the service; a check per outcome', async () => {
    const T = `t-evdef-${n++}`; const O = 'org-a';
    const v1 = await saveDefinition(T, O, { name: 'Signup', category: 'form', props: [{ name: 'plan', type: 'string', required: true }, { name: 'seats', type: 'number' }], expectedVersion: 0 }, 'u1');
    expect(v1).toMatchObject({ nameKey: 'signup', name: 'Signup', version: 1, status: 'active', props: [{ name: 'plan', type: 'string', required: true }, { name: 'seats', type: 'number', required: false }] });
    expect(v1).not.toHaveProperty('createdBy');
    // A second editor still on version 0, or a stale version, is told; nothing is written.
    await expect(saveDefinition(T, O, { name: 'signup', category: 'form', expectedVersion: 0 }, 'u2')).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'version_conflict', currentVersion: 1, expectedVersion: 0 } });
    const v2 = await saveDefinition(T, O, { name: 'Signup', category: 'form', description: 'Account created', props: [{ name: 'plan', type: 'string', required: true }], expectedVersion: 1 }, 'u1', 'signup');
    expect(v2.version).toBe(2);
    await expect(saveDefinition(T, O, { name: 'signup', category: 'form', expectedVersion: 1 }, 'u2', 'signup')).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'version_conflict', currentVersion: 2 } });
    // The path names the definition: the body cannot rename it.
    await expect(saveDefinition(T, O, { name: 'Other', category: 'form', expectedVersion: 2 }, 'u1', 'signup')).rejects.toMatchObject({ httpStatus: 400, details: { field: 'name' } });
    // Built-in names are taken.
    await expect(saveDefinition(T, O, { name: 'Form.Submitted', category: 'form', expectedVersion: 0 }, 'u1')).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'built_in', nameKey: 'form.submitted' } });
    // Bad shapes.
    for (const [input, field] of [
      [{ name: '', category: 'form', expectedVersion: 0 }, 'name'],
      [{ name: 'x'.repeat(101), category: 'form', expectedVersion: 0 }, 'name'],
      [{ name: 'a\u0007b', category: 'form', expectedVersion: 0 }, 'name'],
      [{ name: 'ok', category: 'nope', expectedVersion: 0 }, 'category'],
      [{ name: 'ok', category: 'form', expectedVersion: -1 }, 'expectedVersion'],
      [{ name: 'ok', category: 'form', expectedVersion: 0, props: [{ name: 'bad name', type: 'string' }] }, 'props'],
      [{ name: 'ok', category: 'form', expectedVersion: 0, props: [{ name: 'p', type: 'date' }] }, 'props'],
      [{ name: 'ok', category: 'form', expectedVersion: 0, props: [{ name: 'p', type: 'string' }, { name: 'p', type: 'number' }] }, 'props'],
      [{ name: 'ok', category: 'form', expectedVersion: 0, description: 'd'.repeat(501) }, 'description'],
    ] as const) {
      await expect(saveDefinition(T, O, input as never, 'u1'), JSON.stringify(input)).rejects.toMatchObject({ httpStatus: 400, details: { field } });
    }
    expect((await listDefinitions(T, O)).map((d) => [d.nameKey, d.version])).toEqual([['signup', 2]]);

    // The check: matched, mismatched, unlisted, built in; then retired.
    expect(await checkEvent(T, O, 'SIGNUP', { plan: 'pro' })).toEqual({ outcome: 'ok', strict: false });
    expect(await checkEvent(T, O, 'signup', { plan: 3 })).toEqual({ outcome: 'mismatch', strict: false, wrongType: ['plan'] });
    expect(await checkEvent(T, O, 'signup', {})).toEqual({ outcome: 'mismatch', strict: false, missing: ['plan'] });
    expect(await checkEvent(T, O, 'nope', {})).toEqual({ outcome: 'unlisted', strict: false });
    expect(await checkEvent(T, O, 'cta.clicked', undefined)).toEqual({ outcome: 'ok', strict: false });
    const v3 = await retireDefinition(T, O, 'signup', 2, 'u1');
    expect(v3).toMatchObject({ version: 3, status: 'retired', description: 'Account created' });
    await expect(retireDefinition(T, O, 'signup', 3, 'u1')).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'retired' } });
    await expect(retireDefinition(T, O, 'never', 1, 'u1')).rejects.toMatchObject({ httpStatus: 404 });
    expect(await checkEvent(T, O, 'signup', { plan: 'pro' })).toEqual({ outcome: 'retired', strict: false });
    expect((await definitionVersions(T, O, 'signup')).map((d) => [d.version, d.status])).toEqual([[3, 'retired'], [2, 'active'], [1, 'active']]);
    // Another org of the same tenant has its own (empty) list, so nothing is checked there.
    expect(await listDefinitions(T, 'org-b')).toEqual([]);
    expect(await checkEvent(T, 'org-b', 'nope', {})).toEqual({ outcome: 'ok', strict: false });
    await setStrict(T, O, true, 'u1');
    expect(await checkEvent(T, O, 'nope', {})).toEqual({ outcome: 'unlisted', strict: true });
  });

  it('8. the beacon: nothing checked before a list exists; then counted per problem; strict refuses and records nothing', async () => {
    const { call, orgId, tenantId } = await ownerWithOrg();
    const anon = client();
    expect((await anon('POST', beacon(orgId), { type: 'event', name: 'anything', sessionKey: 's' })).status).toBe(201);
    expect((await call<DefsView>('GET', defs(orgId))).body.problems).toEqual([]);

    const add = await call<{ definition: { version: number } }>('POST', defs(orgId), { name: 'Signup', category: 'form', props: [{ name: 'plan', type: 'string', required: true }] });
    expect(add.status).toBe(201);
    expect(add.body.definition.version).toBe(1);
    expect((await anon('POST', beacon(orgId), { type: 'conversion', name: 'signup', props: { plan: 'pro' }, sessionKey: 's' })).status).toBe(201);
    expect((await anon('POST', beacon(orgId), { type: 'conversion', name: 'signup', props: { plan: 7 }, sessionKey: 's' })).status).toBe(201);
    expect((await anon('POST', beacon(orgId), { type: 'event', name: 'Mystery', sessionKey: 's' })).status).toBe(201);
    expect((await anon('POST', beacon(orgId), { type: 'event', name: 'cta.clicked', sessionKey: 's' })).status).toBe(201);
    let v = (await call<DefsView>('GET', defs(orgId))).body;
    expect(v.problems.map((p) => [p.nameKey, p.unlisted, p.retired, p.mismatch, p.refused]).sort()).toEqual([['mystery', 1, 0, 0, 0], ['signup', 0, 0, 1, 0]]);
    expect(v.problems.find((p) => p.nameKey === 'signup')?.lastWrongType).toEqual(['plan']);
    expect(v.definitions.map((d) => [d.nameKey, d.version, d.status])).toEqual([['signup', 1, 'active']]);
    expect(v.builtIn.map((b) => b.nameKey)).toContain('commerce.order.paid');
    expect(v.strict).toBe(false);

    // Strict: the unlisted and the mismatched are refused with the reason, counted as refused, and not stored.
    const before = (await listEvents(tenantId, orgId, 1000)).length;
    expect((await call('PUT', `/host/openwop-app/analytics/orgs/${orgId}/event-definition-settings`, { strict: true })).status).toBe(200);
    const r1 = await anon<{ details?: { reason?: string } }>('POST', beacon(orgId), { type: 'event', name: 'Mystery', sessionKey: 's' });
    expect([r1.status, r1.body.details?.reason]).toEqual([400, 'event_unlisted']);
    const r2 = await anon<{ details?: { reason?: string; missing?: string[] } }>('POST', beacon(orgId), { type: 'conversion', name: 'signup', props: {}, sessionKey: 's' });
    expect([r2.status, r2.body.details?.reason, r2.body.details?.missing]).toEqual([400, 'event_mismatch', ['plan']]);
    expect((await anon('POST', beacon(orgId), { type: 'conversion', name: 'signup', props: { plan: 'pro' }, sessionKey: 's' })).status).toBe(201);
    expect((await anon('POST', beacon(orgId), { type: 'pageview', path: '/x', sessionKey: 's' })).status).toBe(201);
    expect((await listEvents(tenantId, orgId, 1000)).length).toBe(before + 2);
    // Retire it: now refused as retired.
    expect((await call('POST', defs(orgId, '/signup/retire'), { expectedVersion: 1 })).status).toBe(200);
    const r3 = await anon<{ details?: { reason?: string } }>('POST', beacon(orgId), { type: 'conversion', name: 'signup', props: { plan: 'pro' }, sessionKey: 's' });
    expect([r3.status, r3.body.details?.reason]).toEqual([400, 'event_retired']);
    v = (await call<DefsView>('GET', defs(orgId))).body;
    expect(v.problems.map((p) => [p.nameKey, p.unlisted, p.retired, p.mismatch, p.refused]).sort()).toEqual([['mystery', 2, 0, 0, 1], ['signup', 0, 1, 2, 2]]);
    expect(v.strict).toBe(true);
    const hist = await call<{ versions: Array<{ version: number; status: string }> }>('GET', defs(orgId, '/signup/versions'));
    expect(hist.body.versions.map((x) => [x.version, x.status])).toEqual([[2, 'retired'], [1, 'active']]);
  });

  it('9. editing needs write access, strict mode needs an admin, and the routes refuse a stale version', async () => {
    const viewer = await ownerWithMember('viewer');
    expect((await viewer.member('GET', defs(viewer.orgId))).status).toBe(200);
    expect((await viewer.member('POST', defs(viewer.orgId), { name: 'a', category: 'custom' })).status).toBe(403);
    const editor = await ownerWithMember('editor');
    expect((await editor.member('POST', defs(editor.orgId), { name: 'a', category: 'custom' })).status).toBe(201);
    expect((await editor.member('PUT', defs(editor.orgId, '/a'), { name: 'a', category: 'page', expectedVersion: 1 })).status).toBe(200);
    const stale = await editor.member<{ details?: { reason?: string; currentVersion?: number } }>('PUT', defs(editor.orgId, '/a'), { name: 'a', category: 'ad', expectedVersion: 1 });
    expect([stale.status, stale.body.details?.reason, stale.body.details?.currentVersion]).toEqual([409, 'version_conflict', 2]);
    expect((await editor.member('PUT', `/host/openwop-app/analytics/orgs/${editor.orgId}/event-definition-settings`, { strict: true })).status).toBe(403);
    expect((await editor.owner('PUT', `/host/openwop-app/analytics/orgs/${editor.orgId}/event-definition-settings`, { strict: 'yes' })).status).toBe(400);
    expect((await editor.owner<DefsView>('GET', defs(editor.orgId))).body.strict).toBe(false);
  });

  it('10. a stranger and a signed-out caller are refused; another org sees none of it; customer-data types show read-only', async () => {
    const { call, orgId, tenantId } = await ownerWithOrg();
    await registerEventSchema(tenantId, 'order.shipped', { type: 'object' });
    await registerEventSchema(tenantId, 'order.shipped', { type: 'object', required: ['orderId'] });
    expect((await call<DefsView>('GET', defs(orgId))).body.customerData).toEqual([{ eventType: 'order.shipped', version: 2 }]);
    expect((await call('POST', defs(orgId), { name: 'mine', category: 'custom' })).status).toBe(201);
    expect((await client()('GET', defs(orgId))).status).toBe(401);
    const stranger = await ownerWithOrg();
    const r = await stranger.call<{ definitions?: unknown }>('GET', defs(orgId));
    expect([403, 404]).toContain(r.status);
    expect(r.body?.definitions).toBeUndefined();
    expect([403, 404]).toContain((await stranger.call('POST', defs(orgId), { name: 'x', category: 'custom' })).status);
    expect([403, 404]).toContain((await stranger.call('PUT', `/host/openwop-app/analytics/orgs/${orgId}/event-definition-settings`, { strict: true })).status);
    const other = await call<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Second client' });
    expect((await call<DefsView>('GET', defs(other.body.orgId))).body.definitions).toEqual([]);
    expect((await call<DefsView>('GET', defs(orgId))).body.definitions.map((d) => d.nameKey)).toEqual(['mine']);
  });

  it('11. the names counted per site per day are capped; the rest share one row', async () => {
    __resetNamesSeenForTests();
    const T = `t-cap-${n++}`; const O = 'org-cap';
    const now = new Date('2026-12-20T12:00:00.000Z');
    for (let i = 0; i < MAX_NAMES_PER_DAY + 5; i++) await countProblem(T, O, `made-up-${i}`, { outcome: 'unlisted', strict: false }, false, now);
    await countProblem(T, O, 'made-up-0', { outcome: 'unlisted', strict: false }, false, now);
    const rows = await problemSummary(T, O, 30, now);
    expect(rows.length).toBe(MAX_NAMES_PER_DAY + 1);
    expect(rows.find((r) => r.nameKey === OTHER_NAMES_KEY)?.unlisted).toBe(5);
    expect(rows.find((r) => r.nameKey === 'made-up-0')?.unlisted).toBe(2);
    // A new instance (cache cleared) learns the stored names instead of reopening the cap.
    __resetNamesSeenForTests();
    await countProblem(T, O, 'one-more', { outcome: 'unlisted', strict: false }, false, now);
    expect((await problemSummary(T, O, 30, now)).find((r) => r.nameKey === OTHER_NAMES_KEY)?.unlisted).toBe(6);
  });
});
