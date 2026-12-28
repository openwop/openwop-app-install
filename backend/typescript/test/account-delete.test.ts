/**
 * Account hard-delete tests (P3.6.5) — `DELETE /host/openwop-app/account`
 * (`src/routes/account.ts`), the self-service erasure of a personal tenant.
 * Tenant-isolation, BYOK and legal-hold invariants; what is ASSERTED here:
 *   - an unauthenticated caller is refused 401 `unauthenticated`;
 *   - the caller's runs and KMS-wrapped BYOK secrets are deleted and counted in
 *     the reply, and another tenant's run is untouched;
 *   - ADR 0015: the caller is cascaded out of shared workspaces, and a SOLE
 *     owner is refused 409 `conflict` (with an actionable workspace list)
 *     before anything is wiped;
 *   - CONS-4 / review F2: a LEGAL HOLD refuses 409 `legal_hold`, the hold row
 *     itself survives (the spoliation defect), and lifting it restores the lane;
 *   - KB-2 R2 (review F9): the vector-mirror outcome per backend reaches BOTH the
 *     response and the ADR 0284 `account.delete` audit row, and "a backend
 *     failed" is distinguishable from "no backend configured".
 * Two service-level invariants the route relies on also live here:
 * `deleteMember`'s atomic ≥1-owner guard under concurrency, and ADR 0003 P4
 * `rekeyMemberSubject` re-deriving the deterministic personal-owner member id.
 *
 * Sabotage that turns it red (`account.ts`): the `startsWith('user:')` refusal
 * relaxed; `deleteAllTenantData(tenantId)` aimed elsewhere; the membership
 * cascade skipped; `if (soleOwned.length > 0)` / `if (hold)` disabled; the
 * response's or the audit payload's `vectorBackendsFailed` hard-coded `[]`;
 * ADR 1170 P3: a stored data export that could not be deleted missing from the
 * reply or the audit (`storedExportsFailed`).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express, { type Express } from 'express';
import http from 'node:http';
import { createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { authMiddleware, _resetOidcVerifier } from '../src/middleware/auth.js';
import { registerPersonalTenantSessionAuthority, registerSessionAuthority } from '../src/host/sessionAuthority.js';
import { usersPersonalTenantSessionAuthority, usersSessionAuthority, usersTenantAccounts } from '../src/features/users/feature.js';
import { registerAccountRoutes } from '../src/routes/account.js';
import { registerAdminRoutes } from '../src/routes/admin.js';
import { registerTenantAccounts } from '../src/host/tenantRemoval.js';
import type { TenantRemovalPreview } from '../src/host/tenantRemovalPreview.js';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import {
  createWorkspace,
  createMember,
  listMembers,
  ensurePersonalWorkspace,
  rekeyMemberSubject,
  isWorkspaceMember,
  createGroup,
  listGroups,
} from '../src/host/accessControlService.js';
import {
  configureSecretResolver,
  setSecret,
  listSecretRefs,
  clearCache,
} from '../src/byok/secretResolver.js';
import {
  configureKmsClient,
  createLocalAesKmsClient,
  _resetKmsForTesting,
} from '../src/byok/kmsEncryption.js';
import {
  registerVectorTenantPurger,
  registeredVectorPurgeBackends,
  _resetVectorTenantPurgersForTest,
} from '../src/host/vector/vectorTenantPurge.js';
import type { Storage } from '../src/storage/storage.js';
import { __setSubjectExportBlobForTest } from '../src/host/subjectExportLink.js';
import type { HostBlobSurface } from '../src/host/inMemorySurfaces.js';
import { OpenwopError } from '../src/types.js';

function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

let appServer: http.Server;
let appPort: number;
let issuerServer: http.Server;
let issuer: string;
let privateKey: KeyObject;
let storage: Storage;

beforeAll(async () => {
  // Synthetic OIDC issuer
  const { publicKey, privateKey: priv } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  privateKey = priv;
  const kid = 'test-kid-1';
  const pubJwk = publicKey.export({ format: 'jwk' });
  const jwks = { keys: [{ ...pubJwk, kid, alg: 'RS256', use: 'sig' }] };
  const issuerApp = express();
  issuerApp.get('/.well-known/jwks.json', (_req, res) => res.json(jwks));
  issuerServer = await new Promise<http.Server>((r) => { const s = issuerApp.listen(0, '127.0.0.1', () => r(s)); });
  const issuerPort = (issuerServer.address() as { port: number }).port;
  issuer = `http://127.0.0.1:${issuerPort}`;

  process.env.OPENWOP_OIDC_ISSUER = issuer;
  process.env.OPENWOP_OIDC_AUDIENCE = 'openwop-test-aud';
  process.env.OPENWOP_OIDC_JWKS_URL = `${issuer}/.well-known/jwks.json`;
  // ADR 0621 rev. 2 — the unbound OIDC lane now consults the session authority
  // (no permissive default on the seam); this harness has host-ext persistence,
  // so register the users feature's real reads.
  registerSessionAuthority(usersSessionAuthority);
  registerPersonalTenantSessionAuthority(usersPersonalTenantSessionAuthority);
  registerTenantAccounts(usersTenantAccounts);
  _resetOidcVerifier();

  storage = await openStorage('memory://');
  initHostExtPersistence(storage); // accessControl store (workspace/member cascade)
  const dataDir = mkdtempSync(join(tmpdir(), 'openwop-acct-'));
  configureSecretResolver({ storage, dataDir });
  configureKmsClient(createLocalAesKmsClient(randomBytes(32), 'test/local-aes'));

  const app: Express = express();
  app.use(express.json());
  app.use(authMiddleware());
  registerAccountRoutes(app, { storage });
  registerAdminRoutes(app, { storage });
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof OpenwopError) {
      res.status(err.httpStatus).json({ error: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) });
      return;
    }
    res.status(500).json({ error: 'internal_error', message: err instanceof Error ? err.message : String(err) });
  });
  appServer = await new Promise<http.Server>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  appPort = (appServer.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise<void>((r) => appServer.close(() => r()));
  await new Promise<void>((r) => issuerServer.close(() => r()));
  await storage.close();
  __resetHostExtPersistence();
  _resetOidcVerifier();
  _resetKmsForTesting();
  clearCache();
  delete process.env.OPENWOP_OIDC_ISSUER;
  delete process.env.OPENWOP_OIDC_AUDIENCE;
  delete process.env.OPENWOP_OIDC_JWKS_URL;
});

/** Reproduce `tenantIdFromOidc` for a given sub against the synthetic issuer. */
async function personalTenantOfSub(sub: string): Promise<string> {
  const { createHash } = await import('node:crypto');
  const h = createHash('sha256').update(`${issuer}:${sub}`).digest('hex').slice(0, 32);
  return `user:${h}`;
}

function mintToken(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' };
  const payload = { iss: issuer, aud: 'openwop-test-aud', sub, iat: now, exp: now + 300 };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = createSign('sha256').update(signingInput).sign(privateKey);
  return `${signingInput}.${b64url(sig)}`;
}

async function callDelete(token?: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${appPort}/host/openwop-app/account`, {
    method: 'DELETE',
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

describe('P3.6.5 account hard-delete', () => {
  it('refuses unauthenticated callers', async () => {
    const res = await callDelete();
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error?: string }).error).toBe('unauthenticated');
  });

  it('hard-deletes the caller\'s data', async () => {
    const token = mintToken('firebase-uid-alice');
    const tenantId = await personalTenantOfSub('firebase-uid-alice');
    const otherTenant = 'user:00000000000000000000000000000000';
    const now = new Date().toISOString();

    // Seed: 2 runs + 1 secret for the caller, 1 run for another tenant
    await storage.insertRun({
      runId: 'r-alice-1', workflowId: 'wf', tenantId,
      status: 'completed', inputs: null, metadata: {}, configurable: {},
      createdAt: now, updatedAt: now,
    });
    await storage.insertRun({
      runId: 'r-alice-2', workflowId: 'wf', tenantId,
      status: 'failed', inputs: null, metadata: {}, configurable: {},
      createdAt: now, updatedAt: now,
    });
    await storage.insertRun({
      runId: 'r-other', workflowId: 'wf', tenantId: otherTenant,
      status: 'completed', inputs: null, metadata: {}, configurable: {},
      createdAt: now, updatedAt: now,
    });
    await setSecret('OPENAI_API_KEY', 'sk-alice', { tenantId });
    expect(await listSecretRefs({ tenantId })).toEqual(['OPENAI_API_KEY']);

    const res = await callDelete(token);
    expect(res.status).toBe(200);
    const body = await res.json() as { deleted: boolean; runs: number; secrets: number };
    expect(body.deleted).toBe(true);
    expect(body.runs).toBe(2);
    expect(body.secrets).toBe(1);

    // Caller's data is gone
    expect(await storage.getRun('r-alice-1')).toBeNull();
    expect(await storage.getRun('r-alice-2')).toBeNull();
    expect(await listSecretRefs({ tenantId })).toEqual([]);
    // Other tenant untouched
    const otherRun = await storage.getRun('r-other');
    expect(otherRun).not.toBeNull();
    expect(otherRun!.tenantId).toBe(otherTenant);
  });

  // ADR 0015 cascade: deleting an account removes the caller from every SHARED
  // workspace they belong to (their personal tenant is wiped directly).
  it('cascades the caller out of shared workspaces they are a member of', async () => {
    const sub = 'firebase-uid-carol';
    const subject = `oidc:${sub}`;
    // A shared workspace owned by SOMEONE ELSE; Carol is an editor member.
    const ws = await createWorkspace({ name: 'CarolCo', ownerSubject: 'oidc:owner-x' });
    await createMember({
      tenantId: ws.tenantId, orgId: ws.orgId, subject, displayName: 'Carol', roles: ['editor'],
    });
    expect((await listMembers(ws.tenantId, ws.orgId)).some((m) => m.subject === subject)).toBe(true);

    const res = await callDelete(mintToken(sub));
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as { membershipsRemoved: number };
    expect(body.membershipsRemoved).toBe(1);

    // Carol's membership is gone; the workspace + its other owner survive.
    const after = await listMembers(ws.tenantId, ws.orgId);
    expect(after.some((m) => m.subject === subject)).toBe(false);
    expect(after.some((m) => m.subject === 'oidc:owner-x')).toBe(true);
  });

  // ≥1-owner invariant: account deletion is refused (409) while the caller is the
  // SOLE owner of a shared workspace — and refused BEFORE anything is wiped.
  it('refuses to delete a sole owner of a shared workspace (409) and wipes nothing', async () => {
    const sub = 'firebase-uid-dave';
    const subject = `oidc:${sub}`;
    const tenantId = await personalTenantOfSub(sub);
    const ws = await createWorkspace({ name: 'DaveCo', ownerSubject: subject }); // Dave sole owner
    const now = new Date().toISOString();
    await storage.insertRun({
      runId: 'r-dave-1', workflowId: 'wf', tenantId,
      status: 'completed', inputs: null, metadata: {}, configurable: {}, createdAt: now, updatedAt: now,
    });

    const res = await callDelete(mintToken(sub));
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; details?: { workspaces?: Array<{ workspaceId: string; name: string }> } };
    expect(body.error).toBe('conflict');
    // The 409 carries an actionable {workspaceId, name} list (not bare ids).
    const blocked = body.details?.workspaces ?? [];
    expect(blocked.some((w) => w.workspaceId === ws.tenantId && w.name === 'DaveCo')).toBe(true);

    // Nothing wiped: the personal-tenant run + Dave's ownership both survive.
    expect(await storage.getRun('r-dave-1')).not.toBeNull();
    expect((await listMembers(ws.tenantId, ws.orgId)).some((m) => m.subject === subject)).toBe(true);
  });

  /**
   * CONS-4 / review F2 — the LEGAL HOLD gate on the WHOLE-TENANT lane.
   *
   * ADR 0586 D2 was titled "gates every destructive lane" and this route
   * contained ZERO hold references, while being strictly more destructive than
   * the per-subject consent lane that PR did gate.
   *
   * And it is not merely a missed lane, it is a SPOLIATION lane: `retention-
   * hold` is a `DurableCollection` with a `tenantOf`, so `purgeTenantHostExt`
   * deletes the hold's own row in the same pass. Ungated, the destruction
   * removed its own evidence — self-service, no trace. That is what the second
   * half of this test pins: the hold row must still be there afterwards.
   */
  it('refuses to delete an account under LEGAL HOLD (409) — and does not destroy the hold row itself', async () => {
    const { setRetentionHold, clearRetentionHold, getRetentionHold } = await import('../src/host/retentionHold.js');
    const sub = 'firebase-uid-held';
    const tenantId = await personalTenantOfSub(sub);
    const now = new Date().toISOString();
    await storage.insertRun({
      runId: 'r-held-1', workflowId: 'wf', tenantId,
      status: 'completed', inputs: null, metadata: {}, configurable: {}, createdAt: now, updatedAt: now,
    });
    await setRetentionHold(tenantId, 'litigation: Acme v. Foo');

    const res = await callDelete(mintToken(sub));
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; message: string; details?: { held?: boolean; reason?: string; since?: string } };
    expect(body.error).toBe('legal_hold');
    // The refusal names the cause AND the exit — a hold the operator cannot
    // see a way past is its own defect.
    expect(body.details?.held).toBe(true);
    expect(body.details?.reason).toBe('litigation: Acme v. Foo');
    expect(typeof body.details?.since).toBe('string');
    expect(body.message).toMatch(/lifted/i);

    // NOTHING was wiped — asserted before the mutation, so the account is intact.
    expect(await storage.getRun('r-held-1')).not.toBeNull();
    // THE SPOLIATION ASSERTION: the hold row survives. `purgeTenantHostExt`
    // would have deleted it in the same pass that deleted everything else, so
    // an ungated delete destroyed the only evidence the hold ever existed.
    expect(await getRetentionHold(tenantId)).not.toBeNull();

    // BOTH HALVES: lifting the hold restores the lane. A gate with no exit
    // would be a different defect wearing this one's fix.
    await clearRetentionHold(tenantId);
    const after = await callDelete(mintToken(sub));
    expect(after.status).toBe(200);
    expect(await storage.getRun('r-held-1')).toBeNull();
  });

  it('issue 7539: the removal preview counts what a delete then removes, deletes nothing, and names what blocks it', async () => {
    const { setRetentionHold, clearRetentionHold } = await import('../src/host/retentionHold.js');
    const sub = 'firebase-uid-preview';
    const tenantId = await personalTenantOfSub(sub);
    const other = await personalTenantOfSub('firebase-uid-preview-other');
    const now = new Date().toISOString();
    for (const [runId, t] of [['r-prev-1', tenantId], ['r-prev-2', tenantId], ['r-prev-other', other]] as const) {
      await storage.insertRun({ runId, workflowId: 'wf', tenantId: t, status: 'completed', inputs: null, metadata: {}, configurable: {}, createdAt: now, updatedAt: now });
    }
    await ensurePersonalWorkspace({ tenantId, ownerSubject: 'user:preview-person' });
    await setRetentionHold(tenantId, 'audit');
    process.env.OPENWOP_ADMIN_TOKEN = 'p'.repeat(32);
    const preview = async (token: string): Promise<Response> => fetch(`http://127.0.0.1:${appPort}/host/openwop-app/admin/tenants/${encodeURIComponent(tenantId)}/removal-preview`, { headers: { authorization: `Bearer ${token}` } });
    try {
      expect((await preview('x'.repeat(32))).status, 'needs the admin token').toBe(401);
      expect((await preview(mintToken(sub))).status, 'the tenant\'s own person is refused').toBe(401);
      const rowsBefore = JSON.stringify(await storage.kvList('hostext'));
      const res = await preview('p'.repeat(32));
      expect(res.status).toBe(200);
      const body = await res.json() as TenantRemovalPreview;
      expect(body).toMatchObject({ tenantId, dryRun: true, members: 1, blockers: ['legal_hold', 'active_members'] });
      expect(body.tables.find((t) => t.store === 'sql:runs'), 'this tenant\'s runs only').toEqual({ store: 'sql:runs', rows: 2 });
      expect(body.stores.map((s) => s.store)).toEqual(expect.arrayContaining(['access-members', 'retention-hold']));
      expect(body.totalRows).toBe([...body.tables, ...body.stores].reduce((n, s) => n + s.rows, 0));
      expect(body.notCounted).toEqual(expect.arrayContaining(['stored files', 'external:media-blobs']));
      expect(body.found).toBe(true);
      // A store that is not read in full and a complete answer cannot both be claimed.
      if (body.stores.some((s) => s.atLeast)) expect(body.complete).toBe(false);
      expect(JSON.stringify(await storage.kvList('hostext')), 'it writes nothing, index markers included').toBe(rowsBefore);
      expect(await (await preview('p'.repeat(32))).json(), 'nothing was deleted').toEqual(body);

      await clearRetentionHold(tenantId);
      const deleted = await callDelete(mintToken(sub));
      expect(deleted.status).toBe(200);
      const after = await (await preview('p'.repeat(32))).json() as TenantRemovalPreview;
      expect(after).toMatchObject({ blockers: [], members: 0, totalRows: 0, found: false });
      expect(await storage.getRun('r-prev-other'), 'another tenant is untouched').not.toBeNull();
    } finally { delete process.env.OPENWOP_ADMIN_TOKEN; }
  });

  it('issue 7539: a table or a member list the preview could not read is said, never counted as empty', async () => {
    const { previewTenantRemoval } = await import('../src/host/tenantRemovalPreview.js');
    const slow: Storage = Object.create(storage, { countTenantData: { value: async () => ({ rows: { runs: 2 }, unread: ['webhook_deliveries'] }) } });
    const cut = await previewTenantRemoval(slow, 'user:preview-unread');
    expect(cut.tables).toEqual([{ store: 'sql:runs', rows: 2 }, { store: 'sql:webhook_deliveries', rows: 0, atLeast: true }]);
    expect(cut.complete).toBe(false);
    // Out of budget before the member store: no members were found, and that is not "none".
    const none = await previewTenantRemoval(storage, 'user:preview-unread', { maxReads: 0 });
    expect(none).toMatchObject({ members: 0, blockers: ['members_unread'], complete: false, found: false });
    // A retry while one is running is refused, not stacked; the next one runs.
    const first = previewTenantRemoval(storage, 'user:preview-unread');
    await expect(previewTenantRemoval(storage, 'user:preview-unread')).rejects.toMatchObject({ code: 'conflict' });
    expect((await first).dryRun).toBe(true);
  });

  it('issue 7539: an operator removes a whole tenant, only once every refusal is past', async () => {
    const { setRetentionHold, clearRetentionHold } = await import('../src/host/retentionHold.js');
    const { createUser, getUser } = await import('../src/features/users/usersService.js');
    const { __drainTenantRemovals } = await import('../src/host/tenantRemoval.js');
    const { registerAccountDeletionHook, __unregisterAccountDeletionHookForTests } = await import('../src/host/accountDeletion.js');
    const audited: { action: string; outcome: string; payload?: unknown }[] = [];
    const appendAudit = vi.spyOn(storage, 'appendAudit').mockImplementation(async (row) => { audited.push(row as typeof audited[number]); });
    const firm = await createWorkspace({ name: 'Leaving firm', ownerSubject: 'user:joined-from-elsewhere' });
    const elsewhere = await createWorkspace({ name: 'Another firm', ownerSubject: 'user:other-owner' });
    const own = await createUser({ tenantId: firm.tenantId, principalId: 'saml:staff-7539', source: 'saml', email: 'staff@firm.test' });
    await createMember({ tenantId: elsewhere.tenantId, orgId: elsewhere.orgId, subject: `user:${own.userId}`, displayName: 'Staff', roles: ['viewer'] });
    const now = new Date().toISOString();
    for (const [runId, t] of [['r-firm', firm.tenantId], ['r-elsewhere', elsewhere.tenantId]] as const) {
      await storage.insertRun({ runId, workflowId: 'wf', tenantId: t, status: 'completed', inputs: null, metadata: {}, configurable: {}, createdAt: now, updatedAt: now });
    }
    const token = 'p'.repeat(32);
    process.env.OPENWOP_ADMIN_TOKEN = token;
    const url = (t: string): string => `http://127.0.0.1:${appPort}/host/openwop-app/admin/tenants/${encodeURIComponent(t)}/removal`;
    const remove = (t: string, body: Record<string, unknown>, bearer = token): Promise<Response> => fetch(url(t), { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const ask = { confirm: firm.tenantId, requestedBy: 'Sam, support' };
    const reason = async (r: Response): Promise<unknown> => { const b = await r.json() as { error: string; details?: { reason?: string } }; return [r.status, b.error === 'conflict' ? b.details?.reason : b.error]; };
    try {
      expect((await remove(firm.tenantId, { ...ask, force: true }, 'x'.repeat(32))).status).toBe(401);
      expect((await remove(firm.tenantId, { ...ask, confirm: 'ws:other' })).status, 'the id must be repeated').toBe(400);
      expect((await remove(firm.tenantId, { confirm: firm.tenantId })).status, 'someone must be named').toBe(400);
      expect((await remove('user:someone', { ...ask, confirm: 'user:someone', force: true })).status, 'a person\'s own workspace').toBe(400);
      expect(await reason(await remove('ws:mistyped', { ...ask, confirm: 'ws:mistyped' }))).toEqual([404, 'not_found']);
      expect(await reason(await remove(firm.tenantId, ask))).toEqual([409, 'active_members']);
      await setRetentionHold(firm.tenantId, 'audit');
      expect(await reason(await remove(firm.tenantId, { ...ask, force: true })), 'force never passes a legal hold').toEqual([409, 'legal_hold']);
      await clearRetentionHold(firm.tenantId);
      process.env.OPENWOP_SUPERADMIN_TENANTS = firm.tenantId;
      expect(await reason(await remove(firm.tenantId, { ...ask, force: true })), 'nor the operator\'s own tenant').toEqual([409, 'operator_tenant']);
      delete process.env.OPENWOP_SUPERADMIN_TENANTS;
      registerAccountDeletionHook({ id: 'test-billing', order: 0, beforeDelete: async () => { throw new OpenwopError('service_unavailable', 'Billing is down.', 503); } });
      expect((await remove(firm.tenantId, { ...ask, force: true })).status, 'billing could not be ended').toBe(503);
      __unregisterAccountDeletionHookForTests('test-billing');
      expect(await storage.getRun('r-firm'), 'no refusal deleted anything').not.toBeNull();
      expect((await getUser(own.userId))?.status).toBe('active');

      let letGo!: () => void;
      const wipeSql = storage.deleteAllTenantData.bind(storage);
      const held = new Promise<void>((r) => { letGo = r; });
      const slow = vi.spyOn(storage, 'deleteAllTenantData').mockImplementationOnce(async (t) => { await held; return wipeSql(t); });
      const started = await remove(firm.tenantId, { ...ask, force: true });
      expect(started.status).toBe(202);
      expect(await reason(await remove(firm.tenantId, { ...ask, force: true })), 'one at a time').toEqual([409, 'removal_running']);
      letGo();
      await __drainTenantRemovals();
      slow.mockRestore();
      expect(await (await fetch(url(firm.tenantId), { headers: { authorization: `Bearer ${token}` } })).json()).toEqual({ tenantId: firm.tenantId, state: 'none' });
      expect(await storage.getRun('r-firm')).toBeNull();
      expect(await listMembers(firm.tenantId, firm.orgId)).toEqual([]);
      expect(await getUser(own.userId), 'the firm\'s own account goes with it').toBeNull();
      expect((await listMembers(elsewhere.tenantId, elsewhere.orgId)).map((m) => m.subject), 'and leaves the other workspace').toEqual(['user:other-owner']);
      expect(await storage.getRun('r-elsewhere'), 'another tenant keeps its data').not.toBeNull();
      expect(audited.filter((a) => a.action.startsWith('tenant.remove')).slice(-2)).toMatchObject([
        { action: 'tenant.remove.start', outcome: 'success', payload: { requestedBy: 'Sam, support', force: true, members: 1 } },
        { action: 'tenant.remove.finish', outcome: 'success', payload: { requestedBy: 'Sam, support', accounts: 1, membershipsElsewhereRemoved: 1, incomplete: [] } },
      ]);
    } finally {
      delete process.env.OPENWOP_ADMIN_TOKEN; delete process.env.OPENWOP_SUPERADMIN_TENANTS;
      __unregisterAccountDeletionHookForTests('test-billing');
      appendAudit.mockRestore();
    }
  });

  it('issue 7539: a removal that broke half-way says so and can be started again', async () => {
    const { startTenantRemoval, tenantRemovalStatus, __drainTenantRemovals } = await import('../src/host/tenantRemoval.js');
    const now = new Date().toISOString();
    const tenantId = 'ws:broken-removal';
    await storage.insertRun({ runId: 'r-broken', workflowId: 'wf', tenantId, status: 'completed', inputs: null, metadata: {}, configurable: {}, createdAt: now, updatedAt: now });
    const req = { tenantId, requestedBy: 'Sam', force: false };
    const accounts = registerTenantAccounts(undefined);
    try {
      await expect(startTenantRemoval(storage, req), 'nobody can say whose accounts to end').rejects.toMatchObject({ code: 'host_capability_missing' });
    } finally { registerTenantAccounts(accounts); }
    expect(await tenantRemovalStatus(storage, tenantId)).toEqual({ tenantId, state: 'none' });
    expect(await storage.getRun('r-broken'), 'and nothing was deleted').not.toBeNull();
    const broken = vi.spyOn(storage, 'deleteAllTenantData').mockRejectedValueOnce(new Error('connection lost'));
    await startTenantRemoval(storage, req);
    await __drainTenantRemovals();
    broken.mockRestore();
    expect(await tenantRemovalStatus(storage, tenantId)).toMatchObject({ state: 'failed', lastStep: 'usage-buckets' });
    expect(await storage.getRun('r-broken')).not.toBeNull();
    await startTenantRemoval(storage, req);
    await __drainTenantRemovals();
    expect(await tenantRemovalStatus(storage, tenantId)).toEqual({ tenantId, state: 'none' });
    expect(await storage.getRun('r-broken')).toBeNull();
  });

  // Atomic ≥1-owner guard: concurrent removal of a workspace's last two owners
  // can never leave it ownerless (post-write re-check + compensating restore —
  // the race a pre-write count→delete would lose). Exercised at the service
  // layer where the race is observable without HTTP/session noise.
  it('deleteMember is atomic: concurrent last-two-owner removals keep ≥1 owner', async () => {
    const { createWorkspace, createMember, deleteMember, countOwners, listMembers } =
      await import('../src/host/accessControlService.js');
    const ws = await createWorkspace({ name: 'RaceCo', ownerSubject: 'oidc:race-a' });
    const ownerA = (await listMembers(ws.tenantId, ws.orgId)).find((m) => m.subject === 'oidc:race-a')!;
    const ownerB = await createMember({
      tenantId: ws.tenantId, orgId: ws.orgId, subject: 'oidc:race-b', displayName: 'B', roles: ['owner'],
    });
    expect(await countOwners(ws.tenantId, ws.orgId)).toBe(2);

    const results = await Promise.allSettled([deleteMember(ownerA.memberId), deleteMember(ownerB.memberId)]);
    const removed = results.filter((r) => r.status === 'fulfilled' && r.value === true).length;
    // At most one removal can win (both may lose: the post-write re-check is
    // fail-closed); every loser is a typed `conflict`, and RESTORED — the owner
    // count is exactly what the winners removed, never fewer.
    expect(removed).toBeLessThanOrEqual(1);
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(lost).toHaveLength(2 - removed);
    for (const l of lost) expect(l.reason).toMatchObject({ code: 'conflict' });
    expect(await countOwners(ws.tenantId, ws.orgId)).toBe(2 - removed);
  });

  // ADR 0003 Phase 4 subject re-key: rekeyMemberSubject moves every membership
  // from a legacy oidc:<sub> to the canonical user:<userId> — INCLUDING the
  // personal-owner member whose id deterministically encodes the subject
  // (architect Finding 3: a plain UPDATE would orphan it under the old id).
  it('rekeyMemberSubject re-keys members incl. the deterministic personal-owner id', async () => {
    const fromSubject = 'oidc:rekey-sub';
    const toSubject = 'user:rekey-uid';
    const personalTenant = 'user:rekey-personal-tenant';

    // Personal workspace → seeds the DETERMINISTIC personal-owner member.
    await ensurePersonalWorkspace({ tenantId: personalTenant, ownerSubject: fromSubject });
    const ownerBefore = (await listMembers(personalTenant, personalTenant))[0]!;
    // A group in the personal workspace that references the owner member by id —
    // exercises the group-repoint path when the deterministic id is re-derived.
    await createGroup({ tenantId: personalTenant, orgId: personalTenant, name: 'g', memberIds: [ownerBefore.memberId] });
    // A shared workspace this subject is also a member of (random member id).
    const shared = await createWorkspace({ name: 'RekeyCo', ownerSubject: 'oidc:other-owner' });
    await createMember({
      tenantId: shared.tenantId, orgId: shared.orgId, subject: fromSubject, displayName: 'R', roles: ['editor'],
    });

    // Pre: the OLD subject resolves in both workspaces.
    expect(await isWorkspaceMember(fromSubject, personalTenant)).toBe(true);
    expect(await isWorkspaceMember(fromSubject, shared.tenantId)).toBe(true);

    expect(await rekeyMemberSubject(fromSubject, toSubject)).toBe(2);

    // Post: the NEW subject resolves everywhere; the OLD subject nowhere.
    expect(await isWorkspaceMember(toSubject, personalTenant)).toBe(true);
    expect(await isWorkspaceMember(toSubject, shared.tenantId)).toBe(true);
    expect(await isWorkspaceMember(fromSubject, personalTenant)).toBe(false);
    expect(await isWorkspaceMember(fromSubject, shared.tenantId)).toBe(false);

    // The personal-owner member is single (the deterministic id was re-derived,
    // not left as an orphan under the old id → no duplicate owner).
    const personalMembers = await listMembers(personalTenant, personalTenant);
    expect(personalMembers.length).toBe(1);
    expect(personalMembers[0]!.roles.includes('owner')).toBe(true);
    expect(personalMembers[0]!.subject).toBe(toSubject);

    // The group now references the NEW owner member id (re-pointed, not dangling).
    const newOwnerId = personalMembers[0]!.memberId;
    expect(newOwnerId).not.toBe(ownerBefore.memberId); // id was re-derived
    const grp = (await listGroups(personalTenant, personalTenant))[0]!;
    expect(grp.memberIds).toContain(newOwnerId);
    expect(grp.memberIds).not.toContain(ownerBefore.memberId);
  });
});

/**
 * KB-2 R2 (review F9) — the VECTOR-MIRROR outcome at the API BOUNDARY.
 *
 * THE DEFECT THIS PINS. `purgeTenantVectors` has always named a failing backend in
 * its return value, and the route has always logged it — but the route then replied
 * `{deleted:true, …counts}` with no vector fields at all, and the ADR 0284 audit row
 * carried none either. So the PR's claim ("a backend that FAILS is named in the
 * result and logged rather than folded into the success count") was true inside the
 * process and FALSE everywhere an operator can see: the caller was told the same
 * thing whether the mirror was reclaimed or not, and the durable audit record — the
 * artifact a GDPR erasure claim actually rests on — could not tell the two apart.
 *
 * `purgeTenantVectors` is covered on its own in `kb-vector-tenant-teardown.test.ts`;
 * what is asserted HERE is the propagation, in both directions, plus the property
 * that makes the report usable at all: a FAILURE must be distinguishable from
 * NO BACKEND CONFIGURED. Both are "zero rows purged"; only one is an incomplete
 * erasure. (F3 made this signal meaningful by registering the pgvector purger only
 * when that backend is selected/configured — before it, every default deployment
 * reported a failure on every delete.)
 */
describe('KB-2 R2 — the account-delete response + audit report the vector mirror', () => {
  interface VectorReport {
    deleted: boolean;
    vectorRows: number;
    vectorBackends: string[];
    vectorBackendsFailed: string[];
    storedExportsFailed: number;
  }

  async function deleteAndRead(sub: string): Promise<{ body: VectorReport; audit: Record<string, unknown> }> {
    const res = await callDelete(mintToken(sub));
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as VectorReport;
    const tenantId = await personalTenantOfSub(sub);
    const rows = await storage.listAudit({ actionPrefix: 'account.delete' });
    const row = rows.find((r) => r.resource === tenantId);
    expect(row, 'the ADR 0284 audit row for this tenant').toBeTruthy();
    return { body, audit: row!.payload as Record<string, unknown> };
  }

  afterAll(() => { _resetVectorTenantPurgersForTest(); });

  it('NO vector backend configured — an empty backend list, zero rows, no failures', async () => {
    _resetVectorTenantPurgersForTest();
    expect(registeredVectorPurgeBackends(), 'the precondition being modelled').toEqual([]);

    const { body, audit } = await deleteAndRead('firebase-uid-vec-none');
    expect(body.deleted).toBe(true);
    expect(body.vectorBackends).toEqual([]);
    expect(body.vectorBackendsFailed).toEqual([]);
    expect(body.vectorRows).toBe(0);
    expect(audit.vectorBackends).toEqual([]);
    expect(audit.vectorBackendsFailed).toEqual([]);
    expect(audit.vectorRows).toBe(0);
    // ADR 1170 P3 — nothing stored, nothing failed: reported as 0, not left out.
    expect(body.storedExportsFailed).toBe(0);
    expect(audit.storedExportsFailed).toBe(0);
  });

  it('ADR 1170 P3 (review of #7128): a stored data export that cannot be deleted is reported in the reply AND the audit', async () => {
    _resetVectorTenantPurgersForTest();
    const sub = 'firebase-uid-export-fail';
    const tenantId = await personalTenantOfSub(sub);
    // A blob backend that lists one stored export under this tenant and refuses to delete it.
    const key = `subject-export/${encodeURIComponent(tenantId)}/0123456789abcdef/${Date.now() + 3_600_000}.AAAAAAAAAAAAAAAAAAAAAAAA.zip`;
    const failing = {
      put: async () => ({ ok: true }), get: async () => ({ found: false }), presign: async () => ({ found: false }),
      list: async ({ prefix }: { prefix?: string }) => ({ entries: key.startsWith(String(prefix ?? '')) ? [{ key, sizeBytes: 1 }] : [] }),
      delete: async () => { throw new Error('bucket unavailable'); },
    } as unknown as HostBlobSurface;
    __setSubjectExportBlobForTest(failing);
    try {
      const { body, audit } = await deleteAndRead(sub);
      // `deleted` stays true (the tenant's own rows are gone); the failure is named.
      expect(body.deleted).toBe(true);
      expect(body.storedExportsFailed).toBe(1);
      expect(audit.storedExportsFailed).toBe(1);
    } finally {
      __setSubjectExportBlobForTest(null);
    }
  });

  it('a backend that PURGES is counted in both the response and the audit payload', async () => {
    _resetVectorTenantPurgersForTest();
    registerVectorTenantPurger('probe-ok', async () => 7);

    const { body, audit } = await deleteAndRead('firebase-uid-vec-ok');
    expect(body.vectorBackends).toEqual(['probe-ok']);
    expect(body.vectorBackendsFailed).toEqual([]);
    expect(body.vectorRows).toBe(7);
    expect(audit.vectorBackends).toEqual(['probe-ok']);
    expect(audit.vectorBackendsFailed).toEqual([]);
    expect(audit.vectorRows).toBe(7);
  });

  it('a FAILING backend is named in the response AND the audit — and is distinguishable from "none configured"', async () => {
    // Its own "none configured" baseline — no dependence on an earlier case.
    _resetVectorTenantPurgersForTest();
    const noneConfigured = (await deleteAndRead('firebase-uid-vec-fail-baseline')).body;
    _resetVectorTenantPurgersForTest();
    registerVectorTenantPurger('probe-pg', async () => { throw new Error('pgvector unreachable'); });
    registerVectorTenantPurger('probe-ok', async () => 2);

    const { body, audit } = await deleteAndRead('firebase-uid-vec-fail');

    // Named, not swallowed — in the reply the operator/SPA actually sees…
    expect(body.vectorBackendsFailed).toEqual(['probe-pg']);
    expect(body.vectorBackends, 'a failing backend is not also counted as having run').toEqual(['probe-ok']);
    expect(body.vectorRows, 'the healthy backend still reports its rows').toBe(2);
    // …and in the DURABLE audit record.
    expect(audit.vectorBackendsFailed).toEqual(['probe-pg']);
    expect(audit.vectorBackends).toEqual(['probe-ok']);

    // THE DISCRIMINATOR. Both this case and "no backend configured" are a 200 with
    // `deleted:true`; row counts alone cannot separate them (a healthy host with an
    // empty mirror also purges 0 rows). `vectorBackendsFailed` is what does.
    expect(noneConfigured.deleted).toBe(body.deleted);
    expect(noneConfigured.vectorBackendsFailed, 'the two outcomes MUST NOT read alike')
      .not.toEqual(body.vectorBackendsFailed);
  });

  it('the failure is reported WITHOUT aborting the rest of the teardown', async () => {
    // A vector backend being down must not strand the tenant's own rows — the
    // reason `deleted` stays true. Seed a run, fail the mirror, assert the run is
    // still gone and the failure is still reported.
    _resetVectorTenantPurgersForTest();
    registerVectorTenantPurger('probe-pg', async () => { throw new Error('pgvector unreachable'); });
    const sub = 'firebase-uid-vec-partial';
    const tenantId = await personalTenantOfSub(sub);
    const now = new Date().toISOString();
    await storage.insertRun({
      runId: 'r-vec-partial', workflowId: 'wf', tenantId,
      status: 'completed', inputs: null, metadata: {}, configurable: {}, createdAt: now, updatedAt: now,
    });

    const { body } = await deleteAndRead(sub);
    expect(body.deleted).toBe(true);
    expect(body.vectorBackendsFailed).toEqual(['probe-pg']);
    expect(await storage.getRun('r-vec-partial'), 'the tenant\'s own rows ARE reclaimed').toBeNull();
  });
});

/**
 * Core-shrink S9 (ADR 1241 Wave 0) — the account-deletion hook seam
 * (`host/accountDeletion.ts`). This harness mounts the account route WITHOUT the
 * billing feature, i.e. it is the "build without billing" the seam must serve:
 * no hook runs, the account is deleted, and every subscription count reads 0 in
 * the reply and the audit row (what the inline call returned for a tenant with
 * no open subscription). A registered hook's counts reach both, and a hook that
 * refuses stops the delete before anything is wiped (billing's 503 shape).
 * `account-delete-billing-cancel.test.ts` covers the real billing hook end to end.
 *
 * Sabotage: drop `runAccountDeletionHooks` from `routes/account.ts` (or hard-code
 * its counts) ⇒ the "counts reach" and "refusing hook" legs go red.
 */
describe('S9 — account-deletion hooks', () => {
  async function deleteFor(sub: string): Promise<{ status: number; body: Record<string, unknown>; audit?: Record<string, unknown> }> {
    const res = await callDelete(mintToken(sub));
    const body = await res.json() as Record<string, unknown>;
    const tenantId = await personalTenantOfSub(sub);
    const row = (await storage.listAudit({ actionPrefix: 'account.delete' })).find((r) => r.resource === tenantId);
    return { status: res.status, body, ...(row ? { audit: row.payload as Record<string, unknown> } : {}) };
  }

  it('no hook registered (a build without billing): the account is deleted and reports ZERO subscriptions', async () => {
    const { registeredAccountDeletionHookIds } = await import('../src/host/accountDeletion.js');
    expect(registeredAccountDeletionHookIds(), 'the precondition being modelled').toEqual([]);
    const sub = 'firebase-uid-s9-nobilling';
    const tenantId = await personalTenantOfSub(sub);
    const now = new Date().toISOString();
    await storage.insertRun({ runId: 'r-s9-nb', workflowId: 'wf', tenantId, status: 'completed', inputs: null, metadata: {}, configurable: {}, createdAt: now, updatedAt: now });
    const { status, body, audit } = await deleteFor(sub);
    expect(status).toBe(200);
    expect(body.deleted).toBe(true);
    expect(body.stripeSubscriptionsCanceled).toBe(0);
    expect(audit).toMatchObject({ stripeSubscriptionsCanceled: 0, stripeSubscriptionsAlreadyEnded: 0, stripeSubscriptionsUnknown: 0 });
    expect(await storage.getRun('r-s9-nb')).toBeNull();
  });

  it('a registered hook\'s counts reach the reply and the audit row, summed across hooks in order', async () => {
    const { registerAccountDeletionHook, __unregisterAccountDeletionHookForTests } = await import('../src/host/accountDeletion.js');
    const ran: string[] = [];
    registerAccountDeletionHook({ id: 's9-b', order: 200, beforeDelete: async () => { ran.push('b'); return { subscriptions: { canceled: 1, alreadyEnded: 0, unknown: 1 } }; } });
    registerAccountDeletionHook({ id: 's9-a', order: 100, beforeDelete: async () => { ran.push('a'); return { subscriptions: { canceled: 2, alreadyEnded: 1, unknown: 0 } }; } });
    try {
      const { status, body, audit } = await deleteFor('firebase-uid-s9-counts');
      expect(status).toBe(200);
      expect(ran).toEqual(['a', 'b']);
      expect(body.stripeSubscriptionsCanceled).toBe(3);
      expect(audit).toMatchObject({ stripeSubscriptionsCanceled: 3, stripeSubscriptionsAlreadyEnded: 1, stripeSubscriptionsUnknown: 1 });
    } finally {
      __unregisterAccountDeletionHookForTests('s9-a');
      __unregisterAccountDeletionHookForTests('s9-b');
    }
  });

  it('a hook that refuses stops the delete with ITS error, before anything is wiped, and later hooks do not run', async () => {
    const { registerAccountDeletionHook, __unregisterAccountDeletionHookForTests } = await import('../src/host/accountDeletion.js');
    let laterRan = false;
    registerAccountDeletionHook({ id: 's9-refuse', order: 100, beforeDelete: async () => { throw new OpenwopError('service_unavailable', 'Your subscription could not be canceled at Stripe, so your account was not deleted. Try again in a few minutes.', 503, { billing: 'stripe_cancel_failed' }); } });
    registerAccountDeletionHook({ id: 's9-later', order: 200, beforeDelete: async () => { laterRan = true; } });
    const sub = 'firebase-uid-s9-refuse';
    const tenantId = await personalTenantOfSub(sub);
    const now = new Date().toISOString();
    await storage.insertRun({ runId: 'r-s9-refuse', workflowId: 'wf', tenantId, status: 'completed', inputs: null, metadata: {}, configurable: {}, createdAt: now, updatedAt: now });
    try {
      const { status, body, audit } = await deleteFor(sub);
      expect(status).toBe(503);
      expect(body).toMatchObject({ error: 'service_unavailable', details: { billing: 'stripe_cancel_failed' } });
      expect(laterRan).toBe(false);
      expect(audit, 'no account.delete audit row for a refused delete').toBeUndefined();
      expect(await storage.getRun('r-s9-refuse'), 'nothing wiped').not.toBeNull();
    } finally {
      __unregisterAccountDeletionHookForTests('s9-refuse');
      __unregisterAccountDeletionHookForTests('s9-later');
    }
    // Retry once the hook stops refusing: the delete completes.
    expect((await deleteFor(sub)).status).toBe(200);
  });
});
