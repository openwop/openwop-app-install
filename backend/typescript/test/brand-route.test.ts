/**
 * Brand & Guardrails (ADR 0155) — ROUTE harness. Boots the real app and drives
 * the feature over HTTP:
 *   - toggle gating (404 when `brand` is off)
 *   - create / list / get / update / delete a brand (org-scoped)
 *   - input sanitization (formality clamp, channel-rule allowlist)
 *   - IDOR: a co-tenant member without workspace:read in the brand's org gets 404
 *   - governance authority: lockLevel 'full' blocks a non-admin editor (403)
 *
 * TST-BBR-3 (w66 g4, sabotage-witnessed). Authz cases use a SAME-tenant caller
 * (an `org:` tenant with an owner, an org editor and a non-member), because a
 * cross-tenant stranger is refused by the tenant lookup before any org check
 * runs. Red when: `loadBrandScoped` drops the org-read check; the 'full' lock
 * lets a non-admin edit or delete; the governance-change bar is skipped for a
 * non-admin, non-creator editor; `governanceChanged` stops sorting editors; the
 * route audits 'editor' instead of the signed-in user; the formality clamp or
 * the channel allowlist is removed; a blank name is accepted.
 *
 * DOUBLE GUARD (recorded): the BR-SP-5 stale-token 409 is enforced by the route
 * (`routes.ts`, before the governance checks) AND again by `updateBrand`
 * (`brandService.ts`). The copies are in different files, so no single-edit
 * probe can remove both; removing either one alone stays green here.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { governanceChanged } from '../src/features/brand/routes.js';
import type { BrandAuditRow } from '../src/features/brand/brandService.js';
import {
  DEFAULT_GOVERNANCE, EMPTY_KEY_PHRASES, EMPTY_POSITIONING, EMPTY_VOICE_PROFILE, type Brand,
} from '../src/features/brand/types.js';

let BASE: string;
let server: http.Server;
let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** The error envelope (`middleware/errorEnvelope.ts`): code in `error`. */
interface ErrorBody { error?: string; message?: string }
interface Res<T> { status: number; body: T & ErrorBody }
interface Client {
  get: <T = unknown>(p: string) => Promise<Res<T>>;
  post: <T = unknown>(p: string, b?: unknown) => Promise<Res<T>>;
  patch: <T = unknown>(p: string, b?: unknown) => Promise<Res<T>>;
  del: <T = unknown>(p: string) => Promise<Res<T>>;
}
interface BrandBody { brand: Brand }
function client(): Client {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const text = await res.text(); // wire JSON (a 204 has no body → {})
    const out: T & ErrorBody = text ? JSON.parse(text) : {};
    return { status: res.status, body: out };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p) };
}

const uniqEmail = (who: string): string => `${who}-${Date.now()}-${n++}@acme.test`;
async function signup(c: Client, opts: { tenantId?: string } = {}): Promise<{ userId: string }> {
  const r = await c.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: uniqEmail('brand'), ...(opts.tenantId ? { tenantId: opts.tenantId } : {}) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.user;
}
async function ownerWithOrg(): Promise<{ owner: Client; userId: string; orgId: string }> {
  const owner = client();
  const u = await signup(owner);
  const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  return { owner, userId: u.userId, orgId: org.body.orgId };
}

/** An agency-shaped `org:` tenant: the owner (org admin) created ONE org in it. */
async function orgTenant(): Promise<{ tenantId: string; owner: Client; orgId: string }> {
  const tenantId = `org:brand-route-${Date.now()}-${n++}`;
  const owner = client();
  await signup(owner, { tenantId });
  const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  return { tenantId, owner, orgId: org.body.orgId };
}
/** A second user in the SAME tenant who is in no org (zero scopes there). */
async function nonMemberOf(tenantId: string): Promise<Client> {
  const c = client();
  await signup(c, { tenantId });
  return c;
}
/** A same-tenant user added to the org as an EDITOR (workspace:write, not an admin). */
async function editorOf(t: { tenantId: string; owner: Client; orgId: string }): Promise<Client> {
  const c = client();
  const u = await signup(c, { tenantId: t.tenantId });
  const add = await t.owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(t.orgId)}/members`, { displayName: 'Ed', subject: u.userId, roles: ['editor'] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  return c;
}

const B = '/host/openwop-app/brand/brands';

describe('brand — always-on (ADR 0170: no feature-toggle gate)', () => {
  it('an authenticated member reaches the routes with no toggle enabled', async () => {
    const c = client();
    await signup(c);
    // graduated to core: no toggle to flip — the route is reachable (200), and
    // RBAC (not a feature gate) is what bounds access (covered below).
    const r = await c.get<{ brands: Brand[] }>(B);
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.brands)).toBe(true);
  });
});

describe('brand — CRUD + sanitization', () => {
  it('creates, lists, and gets a brand; clamps formality + filters channel rules', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const r = await owner.post<BrandBody>(B, {
      orgId,
      name: 'FlashPick',
      voiceProfile: { voice: 'confident, not arrogant', formalityLevel: 99 },
      keyPhrases: { bannedPhrases: ['cheap', 'revolutionary'] },
      channelVoiceRules: [
        { channel: 'landing_page', tone: 'direct', maxLength: 600 },
        { channel: 'not_a_channel', tone: 'nope' },
      ],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.brand.name).toBe('FlashPick');
    expect(r.body.brand.voiceProfile.formalityLevel).toBe(3); // clamped (99 → default)
    expect(r.body.brand.channelVoiceRules).toHaveLength(1); // bad channel dropped
    expect(r.body.brand.channelVoiceRules[0].channel).toBe('landing_page');
    expect(r.body.brand.keyPhrases.bannedPhrases).toEqual(['cheap', 'revolutionary']);

    const list = await owner.get<{ brands: Brand[] }>(`${B}?orgId=${orgId}`);
    expect(list.status).toBe(200);
    expect(list.body.brands.map((b) => b.id)).toContain(r.body.brand.id);

    const got = await owner.get<BrandBody>(`${B}/${r.body.brand.id}`);
    expect(got.status).toBe(200);
    expect(got.body.brand.name).toBe('FlashPick');
  });

  it('requires a name on create', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const r = await owner.post(B, { orgId, name: '   ' });
    expect([r.status, r.body.error, r.body.message]).toEqual([400, 'validation_error', 'A brand name is required.']);
  });

  it('updates and deletes a brand', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const created = await owner.post<BrandBody>(B, { orgId, name: 'Acme Voice' });
    const id = created.body.brand.id;
    const patched = await owner.patch<BrandBody>(`${B}/${id}`, { description: 'updated', voiceProfile: { voice: 'warm', formalityLevel: 2 } });
    expect(patched.status).toBe(200);
    expect(patched.body.brand.description).toBe('updated');
    expect(patched.body.brand.voiceProfile.formalityLevel).toBe(2);
    const del = await owner.del(`${B}/${id}`);
    expect(del.status).toBe(200);
    expect((await owner.get(`${B}/${id}`)).status).toBe(404);
  });

  it('exposes the static channel vocabulary', async () => {
    const { owner } = await ownerWithOrg();
    const r = await owner.get<{ channels: string[] }>('/host/openwop-app/brand/channels');
    expect(r.status).toBe(200);
    expect(r.body.channels).toContain('landing_page');
    expect(r.body.channels).toContain('social_posts');
  });
});

describe('brand — isolation + governance', () => {
  it('a member without read in the brand org gets a uniform 404 (no existence leak)', async () => {
    const t = await orgTenant();
    const created = await t.owner.post<BrandBody>(B, { orgId: t.orgId, name: 'Secret Brand' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.brand.id;
    // SAME tenant, so the tenant lookup finds the brand: only the org-read check
    // in `loadBrandScoped` stands between this caller and the row.
    const nonMember = await nonMemberOf(t.tenantId);
    const read = await nonMember.get(`${B}/${id}`);
    expect([read.status, read.body.error]).toEqual([404, 'not_found']);
    const write = await nonMember.patch(`${B}/${id}`, { name: 'hijack' });
    expect([write.status, write.body.error]).toEqual([404, 'not_found']);
    expect((await t.owner.get<BrandBody>(`${B}/${id}`)).body.brand.name).toBe('Secret Brand');
  });

  it("lockLevel 'full' blocks editing for a non-admin and 404s a cross-tenant id", async () => {
    const t = await orgTenant();
    const { owner } = t;
    const created = await owner.post<BrandBody>(B, { orgId: t.orgId, name: 'Locked Brand', governance: { lockLevel: 'full' } });
    expect(created.body.brand.governance.lockLevel).toBe('full');
    const id = created.body.brand.id;
    // The owner is the org admin → may still edit a fully-locked brand.
    const adminEdit = await owner.patch(`${B}/${id}`, { description: 'admin can' });
    expect(adminEdit.status, JSON.stringify(adminEdit.body)).toBe(200);
    // An org EDITOR has workspace:write, so only the lock refuses them.
    const editor = await editorOf(t);
    const locked = 'This brand is locked — only an org admin may edit it.';
    const edit = await editor.patch(`${B}/${id}`, { description: 'editor cannot' });
    expect([edit.status, edit.body.error, edit.body.message]).toEqual([403, 'forbidden_scope', locked]);
    const del = await editor.del(`${B}/${id}`);
    expect([del.status, del.body.error, del.body.message]).toEqual([403, 'forbidden_scope', locked]);
    expect((await owner.get<BrandBody>(`${B}/${id}`)).body.brand.description).toBe('admin can');
    // A foreign tenant id is simply not found.
    const stranger = client();
    await signup(stranger);
    expect((await stranger.del(`${B}/${id}`)).status).toBe(404);
  });
});

describe('R2 BR-SP-4 — governance-field changes carry their own bar', () => {
  it('the creator may set the INITIAL lock; preserving governance on a content edit needs no admin', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const created = await owner.post<BrandBody>(B, { orgId, name: 'SelfGov' });
    const id = created.body.brand.id;
    // Creator sets the initial lock (round-1 self-governance flow).
    const locked = await owner.patch<BrandBody>(`${B}/${id}`, { governance: { lockLevel: 'partial' } });
    expect(locked.status, JSON.stringify(locked.body)).toBe(200);
    // A content edit that ECHOES the current governance unchanged (what the
    // R2 merge-preserving editor sends) does not trip the governance gate.
    const echo = await owner.patch(`${B}/${id}`, { description: 'new copy', governance: { ...locked.body.brand.governance } });
    expect(echo.status, JSON.stringify(echo.body)).toBe(200);

    // The bar itself: an org EDITOR (workspace:write, not the creator, not an
    // admin) cannot lock an UNLOCKED brand — the 'none' lock passes the base
    // gate, so only the governance-change bar refuses.
    const t = await orgTenant();
    const open = await t.owner.post<BrandBody>(B, { orgId: t.orgId, name: 'Unlocked' });
    const editor = await editorOf(t);
    const grab = await editor.patch(`${B}/${open.body.brand.id}`, { governance: { lockLevel: 'full' } });
    expect([grab.status, grab.body.error, grab.body.message]).toEqual([403, 'forbidden_scope', "Changing a brand's governance (lock, editors, approval, compliance) requires an org admin."]);
    expect((await t.owner.get<BrandBody>(`${B}/${open.body.brand.id}`)).body.brand.governance.lockLevel).toBe('none');
  });

  it('governanceChanged discriminates: echoes are NOT changes; lock/editors/approval/compliance edits ARE', async () => {
    const base: Brand = {
      id: 'b1', tenantId: 't1', orgId: 'o1', name: 'Gov', description: '', status: 'active',
      voiceProfile: { ...EMPTY_VOICE_PROFILE }, positioning: { ...EMPTY_POSITIONING }, keyPhrases: { ...EMPTY_KEY_PHRASES },
      channelVoiceRules: [],
      governance: { ...DEFAULT_GOVERNANCE, lockLevel: 'partial', allowedEditors: ['u1', 'u2'], requireApproval: true, compliance: { blockPublish: 'critical' } },
      createdBy: 'u1', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    // Echo (what the merge-preserving editor sends) — order-insensitive.
    expect(governanceChanged(base, { governance: { lockLevel: 'partial', allowedEditors: ['u2', 'u1'], requireApproval: true, compliance: { blockPublish: 'critical' as const } } })).toBe(false);
    expect(governanceChanged(base, {})).toBe(false);
    // Each governed field flips the gate on.
    expect(governanceChanged(base, { governance: { lockLevel: 'none', allowedEditors: ['u1', 'u2'], requireApproval: true, compliance: { blockPublish: 'critical' } } })).toBe(true);
    expect(governanceChanged(base, { governance: { lockLevel: 'partial', allowedEditors: ['u1'], requireApproval: true, compliance: { blockPublish: 'critical' } } })).toBe(true);
    // The REVIEW-CAUGHT BYPASS: absent fields sanitize to DEFAULTS (editors
    // stripped, approval off, compliance dropped, lock 'none') — the old raw
    // field-presence diff called these "unchanged". They are wipes; they trip.
    expect(governanceChanged(base, { governance: { lockLevel: 'partial' } })).toBe(true);
    expect(governanceChanged(base, { governance: {} })).toBe(true);
    expect(governanceChanged(base, { governance: null })).toBe(true); // garbage sanitizes to defaults — a change, not a 500
  });
});

describe('R2 BR-SP-5 — optimistic concurrency', () => {
  it('a stale expectedUpdatedAt is a 409, never a silent clobber; a fresh one saves', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const created = await owner.post<BrandBody>(B, { orgId, name: 'CasBrand' });
    const id = created.body.brand.id;
    const v1 = created.body.brand.updatedAt;
    // A concurrent edit moves updatedAt.
    const second = await owner.patch<BrandBody>(`${B}/${id}`, { description: 'edit B' });
    expect(second.status).toBe(200);
    // The stale editor (still holding v1) must get a conflict.
    const stale = await owner.patch(`${B}/${id}`, { description: 'edit A', expectedUpdatedAt: v1 });
    expect([stale.status, stale.body.error], JSON.stringify(stale.body)).toEqual([409, 'conflict']);
    expect((await owner.get<BrandBody>(`${B}/${id}`)).body.brand.description).toBe('edit B'); // not clobbered
    // And the fresh token saves.
    const fresh = await owner.patch(`${B}/${id}`, { description: 'edit A2', expectedUpdatedAt: second.body.brand.updatedAt });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
  });

  it('R2 BR-SP-1 — a rename-only save PRESERVES governance + agent-authored voice fields (route-level)', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const created = await owner.post<BrandBody>(B, {
      orgId, name: 'MergeBrand',
      voiceProfile: { voice: 'warm', samplePhrases: ['hello there'] },
      governance: { lockLevel: 'partial', allowedEditors: ['user:listed'], requireApproval: true },
    });
    const id = created.body.brand.id;
    // What the R2 merge-preserving editor sends for a rename: full facets
    // spread from the loaded brand with only edited keys overridden.
    const b = created.body.brand;
    const renamed = await owner.patch<BrandBody>(`${B}/${id}`, {
      name: 'MergeBrand v2',
      voiceProfile: { ...b.voiceProfile, voice: 'warm' },
      governance: { ...b.governance },
      expectedUpdatedAt: b.updatedAt,
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.brand.voiceProfile.samplePhrases).toEqual(['hello there']);
    expect(renamed.body.brand.governance.allowedEditors).toEqual(['user:listed']);
    expect(renamed.body.brand.governance.requireApproval).toBe(true);
  });
});

describe('brand — guardrail audit trail (ADR 0354 P5 / BRAND-CODE-3)', () => {
  it('a PATCH through the route audits the SIGNED-IN user as actor, never the "editor" default', async () => {
    const { owner, userId, orgId } = await ownerWithOrg();
    const created = await owner.post<BrandBody>(B, { orgId, name: 'Audited Brand' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.brand.id;

    // Edit a guardrail-relevant field over HTTP (keyPhrases is an AUDIT_FIELD).
    const patched = await owner.patch(`${B}/${id}`, { keyPhrases: { bannedPhrases: ['synergy'] } });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);

    const audit = await owner.get<{ audit: BrandAuditRow[] }>(`${B}/${id}/audit`);
    expect(audit.status, JSON.stringify(audit.body)).toBe(200);
    const rows = audit.body.audit;
    expect(rows.length).toBeGreaterThan(0);
    // Newest-first: the newest row records the signed-in user as actor.
    expect(rows[0].actor).toBe(userId);
    // …and the PATCH's guardrail diff row (keyPhrases) carries that user too.
    const patchRow = rows.find((r) => r.changes.some((c) => c.field === 'keyPhrases'));
    expect(patchRow, JSON.stringify(rows)).toBeTruthy();
    expect(patchRow!.actor).toBe(userId);
    // BRAND-CODE-3 regression pin: no route-driven row falls back to 'editor'.
    for (const r of rows) expect(r.actor).not.toBe('editor');
  });
});

// Campaign Studio BRD-05 — check a piece of text against a brand over HTTP. Sabotage
// (each reds a case here): the parent brand's bans left out; the channel ignored; a
// reader in another org answered; an unknown channel or an empty or oversized text
// accepted; the check writing an audit row or changing the brand.
describe('BRD-05 — POST brands/:brandId/check', () => {
  interface CheckBody {
    report: { deterministicScore: number; passesThreshold: boolean; hasBannedPhrase: boolean; issues: Array<{ rule?: string; phrase?: string; spans?: Array<{ start: number; end: number }> }> };
    checked: { channel: string | null; channelRule: boolean; inheritedBanned: number };
  }

  it("scores the text over the brand's rules and its parent's bans, per channel, and changes nothing", async () => {
    const { owner, orgId } = await ownerWithOrg();
    const parent = (await owner.post<BrandBody>(B, { orgId, name: 'House', keyPhrases: { bannedPhrases: ['guaranteed'] } })).body.brand;
    const child = (await owner.post<BrandBody>(B, {
      orgId, name: 'FlashPick', parentBrandId: parent.id,
      voiceProfile: { avoidPhrases: ['synergy'] }, keyPhrases: { bannedPhrases: ['cheap'] },
      channelVoiceRules: [{ channel: 'social_posts', tone: 'short', maxLength: 20 }],
    })).body.brand;
    expect(child.parentBrandId).toBe(parent.id);
    const before = (await owner.get<BrandBody>(`${B}/${child.id}`)).body.brand;
    const audit = async (): Promise<number> => (await owner.get<{ audit: unknown[] }>(`${B}/${child.id}/audit`)).body.audit.length;
    const rowsBefore = await audit();

    const text = 'Cheap synergy, guaranteed.';
    const plain = await owner.post<CheckBody>(`${B}/${child.id}/check`, { content: text });
    expect(plain.status, JSON.stringify(plain.body)).toBe(200);
    expect(plain.body.report.issues.map((i) => [i.rule, i.phrase, (i.spans ?? []).map((s) => text.slice(s.start, s.end))])).toEqual([
      ['banned', 'cheap', ['Cheap']],
      ['banned-inherited', 'guaranteed', ['guaranteed']],
      ['avoid', 'synergy', ['synergy']],
    ]);
    expect(plain.body.report).toMatchObject({ hasBannedPhrase: true, passesThreshold: false });
    expect(plain.body.report.deterministicScore).toBeLessThanOrEqual(30);
    expect(plain.body.checked).toEqual({ channel: null, channelRule: false, inheritedBanned: 1 });

    // With the channel, its length limit applies; a channel with no rule says so.
    const social = await owner.post<CheckBody>(`${B}/${child.id}/check`, { content: text, channel: 'social_posts' });
    expect(social.body.report.issues.map((i) => i.rule)).toEqual(['banned', 'banned-inherited', 'avoid', 'length']);
    expect(social.body.checked).toEqual({ channel: 'social_posts', channelRule: true, inheritedBanned: 1 });
    expect((await owner.post<CheckBody>(`${B}/${child.id}/check`, { content: text, channel: 'landing_page' })).body.checked).toEqual({ channel: 'landing_page', channelRule: false, inheritedBanned: 1 });

    // Clean text passes with nothing to mark.
    const clean = await owner.post<CheckBody>(`${B}/${child.id}/check`, { content: 'Pick faster.' });
    expect(clean.body.report).toMatchObject({ deterministicScore: 100, passesThreshold: true, hasBannedPhrase: false, issues: [] });

    // A read: the brand and its audit trail are as they were.
    expect((await owner.get<BrandBody>(`${B}/${child.id}`)).body.brand).toEqual(before);
    expect(await audit()).toBe(rowsBefore);
  });

  it.each([
    [{}, 'content'],
    [{ content: '   ' }, 'content'],
    [{ content: 42 }, 'content'],
    [{ content: 'x'.repeat(20_001) }, 'content'],
    [{ content: 'ok', channel: 'billboard' }, 'channel'],
    [{ content: 'ok', channel: 7 }, 'channel'],
  ])('%j is a typed 400 naming %s', async (body, field) => {
    const { owner, orgId } = await ownerWithOrg();
    const id = (await owner.post<BrandBody>(B, { orgId, name: 'FlashPick' })).body.brand.id;
    const r = await owner.post<{ details?: { field?: string } }>(`${B}/${id}/check`, body);
    expect([r.status, r.body.error, r.body.details?.field]).toEqual([400, 'validation_error', field]);
  });

  it('text at the size limit is read; a member with no read in the brand org, and a signed-out caller, get nothing', async () => {
    const t = await orgTenant();
    const id = (await t.owner.post<BrandBody>(B, { orgId: t.orgId, name: 'Secret Brand', keyPhrases: { bannedPhrases: ['cheap'] } })).body.brand.id;
    expect((await t.owner.post(`${B}/${id}/check`, { content: 'x'.repeat(20_000) })).status).toBe(200);
    const nonMember = await nonMemberOf(t.tenantId);
    const refused = await nonMember.post<{ report?: unknown }>(`${B}/${id}/check`, { content: 'cheap' });
    expect([refused.status, refused.body.error, refused.body.report]).toEqual([404, 'not_found', undefined]);
    const missing = await t.owner.post(`${B}/brand:nope/check`, { content: 'cheap' });
    expect([missing.status, missing.body.error]).toEqual([404, 'not_found']);
    // Signed out: the same answer as a stranger, so the id is not confirmed to exist.
    const anon = await client().post<{ report?: unknown }>(`${B}/${id}/check`, { content: 'cheap' });
    expect([anon.status, anon.body.report]).toEqual([404, undefined]);
  });
});

