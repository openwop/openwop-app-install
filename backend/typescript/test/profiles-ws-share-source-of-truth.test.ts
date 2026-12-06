/**
 * Data-catalog audit — `profiles:ws-share` is an INDEX; `profile.sharedWorkspaceIds`
 * is the source of truth (ADR 0888 D1). Before this fix `getLiveShare` and
 * `listLiveShares` admitted a person from the share row plus live membership alone,
 * so a row left behind by a home-tenant teardown (the profile is deleted, the
 * workspace-keyed share row is not) or by a share/unshare race kept that person
 * listed in a workspace with no current opt-in.
 *
 * Both cases were RED on `origin/main` before the read-side re-check.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { createMember, createWorkspace } from '../src/host/accessControlService.js';
import { createUser } from '../src/features/users/usersService.js';
import { __resetProfiles, getOrCreateProfile, getProfile, setWorkspaceShare } from '../src/features/profiles/profilesService.js';
import { getLiveShare, listLiveShares, putShare } from '../src/features/profiles/directory.js';

let n = 0;
beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
});

async function sharer(tag: string): Promise<{ ws: string; userId: string; tenantId: string }> {
  const ws = (await createWorkspace({ name: `ws-share-sot ${tag} ${n++}`, ownerSubject: 'oidc:ws-share-sot-founder' })).tenantId;
  const user = await createUser({ tenantId: `tenant-sot-${tag}-${n++}`, principalId: `oidc:sot-${tag}-${n++}` }, { silent: true });
  await createMember({ orgId: ws, tenantId: ws, displayName: tag, subject: user.userId, roles: ['viewer'] });
  return { ws, userId: user.userId, tenantId: user.tenantId };
}

describe('profiles:ws-share — the read re-checks the profile\'s own opt-in', () => {
  it('SOUND — a member whose profile lists the workspace is visible', async () => {
    const s = await sharer('sound');
    await setWorkspaceShare(s.tenantId, s.userId, s.ws, s.userId, true);
    expect((await getLiveShare(s.ws, s.userId))?.userId).toBe(s.userId);
    expect((await listLiveShares(s.ws)).users.map((u) => u.userId)).toEqual([s.userId]);
  });

  it('a share row whose profile does NOT list the workspace (race residue) is not visible', async () => {
    const s = await sharer('race');
    await getOrCreateProfile(s.tenantId, s.userId); // profile exists, opted in nowhere
    await putShare({ workspaceId: s.ws, userId: s.userId, memberSubject: s.userId, sharedAt: new Date().toISOString() });
    expect((await getProfile(s.tenantId, s.userId))?.sharedWorkspaceIds ?? []).not.toContain(s.ws);
    expect(await getLiveShare(s.ws, s.userId)).toBeNull();
    expect((await listLiveShares(s.ws)).users).toEqual([]);
  });

  it('a share row whose profile was deleted (home-tenant teardown) is not visible', async () => {
    const s = await sharer('teardown');
    await setWorkspaceShare(s.tenantId, s.userId, s.ws, s.userId, true);
    expect(await getLiveShare(s.ws, s.userId)).not.toBeNull();
    await __resetProfiles(); // the profile row is gone; the workspace-keyed share row is not
    expect(await getProfile(s.tenantId, s.userId)).toBeNull();
    expect(await getLiveShare(s.ws, s.userId)).toBeNull();
    expect((await listLiveShares(s.ws)).users).toEqual([]);
  });
});

describe('profiles:ws-share — home-tenant teardown removes the rows, not just hides them', () => {
  it('purgeTenantHostExt on the home tenant deletes the person\'s share rows in other workspaces', async () => {
    const { purgeTenantHostExt } = await import('../src/host/hostExtPersistence.js');
    const { __rawWorkspaceShares } = await import('../src/features/profiles/directory.js');
    const s = await sharer('purge');
    await setWorkspaceShare(s.tenantId, s.userId, s.ws, s.userId, true);
    expect((await __rawWorkspaceShares(s.ws)).map((r) => r.userId)).toEqual([s.userId]);
    await purgeTenantHostExt(s.tenantId);
    expect(await getProfile(s.tenantId, s.userId)).toBeNull();
    expect(await __rawWorkspaceShares(s.ws)).toEqual([]);
  });
});
