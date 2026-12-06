/**
 * RI-11 — an org's invitations go with the org (ADR 1161 `onOrgDeleted`).
 * `deleteOrg`'s refuse-while-populated guard excludes `orgs:invite*` from its
 * business-row count, so before this hook an org with pending invites was
 * deleted and its `orgs:invite` + `orgs:invite-hashidx` rows stayed behind
 * until the 30-day kvAgeOut caught them.
 *
 * Sabotage: drop the `onOrgDeleted('orgs.invitations', …)` registration and
 * both the invite and its hash-index row survive; drop the hash-index delete and
 * only the index assertion reds; drop the org filter and the other org's invite
 * vanishes.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../src/storage/sqlite/index.js';
import { DurableCollection, __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { __resetAccessStores, createOrg, deleteOrg } from '../src/host/accessControlService.js';
import { __resetOrgInvites, createInvitation, declineInvitation } from '../src/features/orgs/invitationsService.js';
import { __resetUsersStore, createUser } from '../src/features/users/usersService.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';

const dir = mkdtempSync(join(tmpdir(), 'owop-orginv-del-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
beforeEach(async () => {
  __resetHostExtPersistence();
  initHostExtPersistence(openSqliteStorage(join(dir, `d-${n++}.db`)));
  await __resetUsersStore();
  await __resetAccessStores();
  await __resetOrgInvites();
  registerToggleDefault({ id: 'orgs', label: 'Orgs', status: 'on' as const, salt: 'orgs', bucketUnit: 'tenant' as const });
  await saveConfig({ id: 'orgs', label: 'Orgs', status: 'on' as const, salt: 'orgs', bucketUnit: 'tenant' as const }, 'test');
});
afterEach(() => { __resetHostExtPersistence(); });

interface RawInvite { inviteId: string; orgId: string; tokenHash: string }
interface RawIdx { key: string; inviteId: string }

describe('RI-11 — deleteOrg removes the org\'s invitations and their hash index', () => {
  it('pending and declined invites of the deleted org go; another org\'s stay', async () => {
    const rawInvites = new DurableCollection<RawInvite>('orgs:invite', (i) => i.inviteId);
    const rawIdx = new DurableCollection<RawIdx>('orgs:invite-hashidx', (r) => r.key);
    const doomed = await createOrg({ tenantId: 't', createdBy: 'o', name: 'Doomed' });
    const kept = await createOrg({ tenantId: 't', createdBy: 'o', name: 'Kept' });
    const pending = await createInvitation({ tenantId: 't', orgId: doomed.orgId, email: 'a@x.test', role: 'viewer' });
    const declined = await createInvitation({ tenantId: 't', orgId: doomed.orgId, email: 'b@x.test', role: 'viewer' });
    const bob = await createUser({ tenantId: 't', principalId: 'password:b', source: 'password', email: 'b@x.test', emailProvenance: 'idp' as const });
    await declineInvitation(declined.token, bob);
    const other = await createInvitation({ tenantId: 't', orgId: kept.orgId, email: 'c@x.test', role: 'viewer' });

    expect((await deleteOrg(doomed.orgId)).org).toBe(true);

    const left = await rawInvites.list();
    expect(left.map((i) => i.inviteId)).toEqual([other.invite.inviteId]);
    expect(await rawIdx.get(pending.invite.tokenHash)).toBeNull();
    expect(await rawIdx.get(declined.invite.tokenHash)).toBeNull();
    expect(await rawIdx.get(other.invite.tokenHash)).not.toBeNull();
  });
});
