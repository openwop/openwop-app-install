/**
 * Core-shrink Wave 1 (ADR 1241, user decision Q16) — org invitations reach email
 * through the host mail port (`host/orgMailPort.ts`), never by importing the
 * `email` feature. Guards the three claims that make the move safe:
 *
 *   1. WITH email composed (the default build), the port answers exactly what the
 *      old direct read answered: the org's own sender, keyed by (tenant, org), so
 *      a second tenant with the same org id never sees it.
 *   2. WITHOUT a port (a build that leaves `email` out), the port is total and
 *      honest: no sender. An invite whose token is not echoed is refused with
 *      `422 undeliverable / no_sender` and NO row is kept; an echoed one mints and
 *      reports `skipped / no_sender`. Nothing claims a mail went out. This holds
 *      even when the email store has a sender row, so the port, not the store, is
 *      what orgs reads.
 *   3. A registered transport is opened for the inviting (tenant, org, user), and
 *      gets the invite once, under the per-invite idempotency key.
 *   And statically: no module under `src/features/orgs/` imports `features/email`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { __resetUsersStore } from '../src/features/users/usersService.js';
import { __resetAccessStores, createOrg } from '../src/host/accessControlService.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { __swapOrgMailPortForTest, orgSenderAddress, type OrgMailMessage, type OpenOrgMailInput, type OrgMailPort } from '../src/host/orgMailPort.js';
import { __resetOrgInvites, createInvitationAndDeliver, listInvitations } from '../src/features/orgs/invitationsService.js';
import { deliverInviteEmail } from '../src/features/orgs/inviteDelivery.js';
import { registerOrgsTransactionalTemplates } from '../src/features/orgs/inviteTemplates.js';
// Loading the email feature's service module is what registers the real port.
import { setSenderAddress } from '../src/features/email/emailService.js';
import type { Storage } from '../src/storage/storage.js';
import { OpenwopError } from '../src/types.js';

const dir = mkdtempSync(join(tmpdir(), 'owop-orgmail-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
let storage: Storage;
beforeEach(async () => {
  __resetHostExtPersistence();
  storage = openSqliteStorage(join(dir, `m-${n++}.db`));
  initHostExtPersistence(storage);
  await __resetUsersStore();
  await __resetAccessStores();
  await __resetOrgInvites();
  registerToggleDefault({ id: 'orgs', label: 'Orgs', status: 'on' as const, salt: 'orgs', bucketUnit: 'tenant' as const });
  await saveConfig({ id: 'orgs', label: 'Orgs', status: 'on' as const, salt: 'orgs', bucketUnit: 'tenant' as const }, 'test');
  registerOrgsTransactionalTemplates();
});
afterEach(() => { __resetHostExtPersistence(); });

/** Run `fn` with `next` as the registered port, restoring the real one after. */
async function withPort<T>(next: OrgMailPort | null, fn: () => Promise<T>): Promise<T> {
  const prev = __swapOrgMailPortForTest(next);
  try { return await fn(); } finally { __swapOrgMailPortForTest(prev); }
}

const baseInput = (orgId: string, tokenEchoed: boolean) => ({
  storage, tenantId: 't1', orgId, email: 'bob@acme.test', role: 'editor',
  actingUserId: 'inviter-1', baseUrl: 'https://app.example.test', tokenEchoed,
});

describe('org invitations read email through the host mail port (ADR 1241 Q16)', () => {
  it('with the email feature composed, the port returns the org sender for that tenant only', async () => {
    const org = await createOrg({ tenantId: 't1', createdBy: 'owner', name: 'Acme' });
    expect(await orgSenderAddress('t1', org.orgId)).toBeUndefined();
    await setSenderAddress('t1', org.orgId, 'ops@acme.test', 'owner');
    expect(await orgSenderAddress('t1', org.orgId)).toBe('ops@acme.test');
    // Same org id under another tenant: the settings row is keyed by (tenant, org).
    expect(await orgSenderAddress('t2', org.orgId)).toBeUndefined();
    await setSenderAddress('t1', org.orgId, '', 'owner');
    expect(await orgSenderAddress('t1', org.orgId)).toBeUndefined();
  });

  it('with no mail port, a non-echoed invite is refused before mint (422 undeliverable / no_sender) and keeps no row', async () => {
    const org = await createOrg({ tenantId: 't1', createdBy: 'owner', name: 'Acme' });
    // A sender row exists in the email store, but a build without email has no port to read it through.
    await setSenderAddress('t1', org.orgId, 'ops@acme.test', 'owner');
    const err = await withPort(null, () => createInvitationAndDeliver(baseInput(org.orgId, false)).then(() => null, (e: unknown) => e));
    expect(err).toBeInstanceOf(OpenwopError);
    expect((err as OpenwopError).httpStatus).toBe(422);
    expect((err as OpenwopError).details).toMatchObject({ reason: 'undeliverable', cause: 'no_sender' });
    expect(await listInvitations('t1', org.orgId)).toEqual([]);
  });

  it('with no mail port, an echoed invite mints and reports skipped / no_sender (copy-link UX)', async () => {
    const org = await createOrg({ tenantId: 't1', createdBy: 'owner', name: 'Acme' });
    await setSenderAddress('t1', org.orgId, 'ops@acme.test', 'owner');
    const out = await withPort(null, () => createInvitationAndDeliver(baseInput(org.orgId, true)));
    expect(out.delivery).toEqual({ outcome: 'skipped', reason: 'no_sender' });
    expect((await listInvitations('t1', org.orgId)).map((i) => i.inviteId)).toEqual([out.invite.inviteId]);
  });

  it('a registered transport is opened for the inviting tenant, org and user, and sends the invite once', async () => {
    const org = await createOrg({ tenantId: 't1', createdBy: 'owner', name: 'Acme' });
    const asked: Array<[string, string]> = [];
    const opened: OpenOrgMailInput[] = [];
    const sent: OrgMailMessage[] = [];
    const fake: OrgMailPort = {
      senderAddress: async (tenantId, orgId) => { asked.push([tenantId, orgId]); return 'ops@acme.test'; },
      openTransactional: async (input) => { opened.push(input); return { send: async (m) => { sent.push(m); } }; },
    };
    const out = await withPort(fake, () => createInvitationAndDeliver(baseInput(org.orgId, false)));
    expect(out.delivery).toEqual({ outcome: 'sent' });
    expect(asked.length).toBeGreaterThan(0);
    for (const a of asked) expect(a).toEqual(['t1', org.orgId]);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ tenantId: 't1', orgId: org.orgId, actingUserId: 'inviter-1' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ from: 'ops@acme.test', to: 'bob@acme.test', idempotencyKey: `org-invite:${out.invite.inviteId}` });
    expect(sent[0]!.body).toContain(`https://app.example.test/invitations/accept?token=${encodeURIComponent(out.token)}`);
  });

  it('a transport that cannot open (no connection) fails soft to skipped / no_connection', async () => {
    const org = await createOrg({ tenantId: 't1', createdBy: 'owner', name: 'Acme' });
    const fake: OrgMailPort = {
      senderAddress: async () => 'ops@acme.test',
      openTransactional: async () => { throw new OpenwopError('credential_required', 'connect one', 409); },
    };
    const out = await withPort(fake, () => createInvitationAndDeliver(baseInput(org.orgId, true)));
    expect(out.delivery).toEqual({ outcome: 'skipped', reason: 'no_connection' });
    // And without an acting user nothing is opened at all.
    const [invite] = await listInvitations('t1', org.orgId);
    expect(await withPort(fake, () => deliverInviteEmail({ storage, tenantId: 't1', actingUserId: undefined, invite: invite!, token: out.token, baseUrl: 'https://x.test' })))
      .toEqual({ outcome: 'skipped', reason: 'no_connection' });
  });

  it('no module of the orgs feature imports the email feature (the edge the port replaced)', () => {
    const orgsDir = join(import.meta.dirname, '../src/features/orgs');
    const files = readdirSync(orgsDir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(4); // non-vacuity: the feature's modules were read
    const offenders = files.filter((f) => /from\s+['"]\.\.\/email\//.test(readFileSync(join(orgsDir, f), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
