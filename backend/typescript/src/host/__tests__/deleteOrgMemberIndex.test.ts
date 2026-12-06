/**
 * Catalog batch 10 finding: `deleteOrg` deletes a workspace root's member rows
 * with `members.delete()` and never removed their `access-member-index` entry.
 * That index is the O(1) "yes" fast path of `isWorkspaceMember` (ADR 0684 P5),
 * which runs on every authenticated request, so a person whose workspace was
 * deleted still passed the membership check for it.
 *
 * Red when: `deleteOrg` skips `unindexWorkspaceMember` (case 1), or unindexes
 * a member of another workspace (case 2).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createOrg, deleteOrg, isWorkspaceMember } from '../accessControlService.js';
import { initHostExtPersistence } from '../hostExtPersistence.js';
import { openStorage } from '../../storage/index.js';

beforeAll(async () => { initHostExtPersistence(await openStorage('memory://')); });

describe('deleteOrg and the workspace member index', () => {
  it('1. deleting a workspace root ends its members\' membership', async () => {
    await createOrg({ tenantId: 'ws-del-1', orgId: 'ws-del-1', createdBy: 'alice', name: 'W1', ownerSubject: 'alice' });
    expect(await isWorkspaceMember('alice', 'ws-del-1')).toBe(true);
    expect((await deleteOrg('ws-del-1')).org).toBe(true);
    expect(await isWorkspaceMember('alice', 'ws-del-1')).toBe(false);
  });

  it('2. another workspace\'s membership for the same person is untouched', async () => {
    await createOrg({ tenantId: 'ws-del-2', orgId: 'ws-del-2', createdBy: 'bob', name: 'W2', ownerSubject: 'bob' });
    await createOrg({ tenantId: 'ws-keep-2', orgId: 'ws-keep-2', createdBy: 'bob', name: 'K2', ownerSubject: 'bob' });
    await deleteOrg('ws-del-2');
    expect(await isWorkspaceMember('bob', 'ws-del-2')).toBe(false);
    expect(await isWorkspaceMember('bob', 'ws-keep-2')).toBe(true);
  });
});
