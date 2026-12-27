/**
 * ADR 0815 D6 — the CONTROLLER composes the caller's own access with the lens.
 * `adr0815-owner-tier.test.tsx` injects `can` into the panel, so it cannot see the
 * controller: before this, `can` was `viewAs === null || …`, i.e. "no lens" meant
 * full access, and an admin was offered `owner` in every role picker and org
 * create in a workspace whose owners alone may do either.
 * Decision: docs/adr/0815-orgs-residual-subject-owner-tier-and-removal.md (D1a, D6).
 *
 * Before `getEffectiveAccess` resolves, own/root scopes are `null` (= unknown,
 * the server decides) and `can()` is TRUE — so a `waitFor(can(x) === true)`
 * passes on the UNLOADED state. Every case therefore settles the access read
 * explicitly (`settleAccess`) before asserting.
 *
 * Sabotage that turns it red: `can = lens(scope)` (own access ignored) reds the
 * ADMIN + NON-member cases; dropping the owner filter on `assignableRoleIds` or
 * the root-scope check in `canTenant` reds ADMIN; resolving a member basis to
 * empty scopes reds OWNER; `if (false)` on the create-refusal branch reds the last.
 * ADR 0942 D13: offering no `host:` scope, or every one, reds the custom-role cases.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, renderHook, waitFor, act, fireEvent, screen, cleanup } from '@testing-library/react';
import type { AccessRole, EffectiveAccess } from '../../client/accessClient.js';

const WS = 'ws:acme';
const access = vi.hoisted(() => {
  const value: EffectiveAccess = { roles: ['admin'], scopes: ['host:members:manage', 'host:groups:manage', 'workspace:read'], basis: 'member' };
  const roles: AccessRole[] = [];
  return { value, roles };
});
vi.mock('../../client/accessClient.js', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const stubbed = Object.fromEntries(
    Object.entries(real).map(([k, v]) => [k, typeof v === 'function' ? vi.fn(async () => []) : v]),
  );
  return {
    ...stubbed,
    listOrgs: vi.fn(async () => [{ orgId: WS, tenantId: WS, name: 'Acme', slug: 'acme', createdBy: 'x', createdAt: '', updatedAt: '' }]),
    getEffectiveAccess: vi.fn(async () => access.value),
    listRoles: vi.fn(async () => access.roles),
    listOrgRoles: vi.fn(async () => ({ roles: [], customRoles: [] })),
    setActingMember: vi.fn(),
  };
});
vi.mock('../../client/workspaceClient.js', () => ({ listMyWorkspaces: vi.fn(async () => ({ active: WS, workspaces: [] })) }));

import { CustomRolesPanel, ROLE_STARTERS } from '../CustomRolesPanel.js';
import { DELEGABLE_HOST_SCOPES, toggleStr } from '../orgsHelpers.js';
import { useOrgsController } from '../useOrgsController.js';
import * as accessClient from '../../client/accessClient.js';
import { ApiError } from '../../client/requestJson.js';

type Ctl = ReturnType<typeof useOrgsController>;

/** Mount, select the workspace org, and wait until BOTH access reads (the root
 *  lens from `loadOrgs` and the selected org's own access) have been answered. */
async function mountSelected(): Promise<{ current: Ctl }> {
  const getAccess = vi.mocked(accessClient.getEffectiveAccess);
  getAccess.mockClear();
  const { result } = renderHook(() => useOrgsController());
  await waitFor(() => expect(result.current.orgs.length).toBe(1));
  act(() => { result.current.setSelectedOrgId(WS); });
  // Root lens (loadOrgs) + own access (selection) — two reads for the same org.
  await waitFor(() => expect(getAccess).toHaveBeenCalledTimes(2));
  await act(async () => {}); // let both resolutions land in state
  return result;
}

describe('ADR 0815 D6 — the caller’s own access bounds what the page offers', () => {
  it('an ADMIN is not offered `owner`, org create, or owner-tier controls', async () => {
    access.value = { roles: ['admin'], scopes: ['host:members:manage', 'host:groups:manage', 'workspace:read'], basis: 'member' };
    const result = await mountSelected();
    expect(result.current.can('host:members:manage')).toBe(true);
    expect(result.current.assignableRoleIds).not.toContain('owner');
    expect(result.current.can('host:org:manage')).toBe(false);
    expect(result.current.canTenant('host:org:manage')).toBe(false);
  });

  it('an OWNER is offered all of it', async () => {
    access.value = { roles: ['owner'], scopes: ['host:members:manage', 'host:groups:manage', 'host:org:manage', 'workspace:read'], basis: 'member' };
    const result = await mountSelected();
    expect(result.current.can('host:org:manage')).toBe(true);
    expect(result.current.assignableRoleIds).toContain('owner');
    expect(result.current.canTenant('host:org:manage')).toBe(true);
  });

  it('a NON-member of a shared-workspace org is offered nothing (the server would refuse all of it)', async () => {
    access.value = { roles: [], scopes: [], basis: 'none' };
    const result = await mountSelected();
    expect(result.current.can('host:members:manage')).toBe(false);
    expect(result.current.canTenant('host:org:manage')).toBe(false);
  });

  it('a refused org create in a shared tenant says what to do, not a bare 403', async () => {
    access.value = { roles: ['viewer'], scopes: ['workspace:read'], basis: 'member' };
    vi.mocked(accessClient.createOrg).mockRejectedValueOnce(new ApiError({
      status: 403, statusText: 'Forbidden', url: '/orgs',
      body: { error: 'forbidden', message: 'Only an owner can create an organization here.', details: { code: 'owner_required' } },
    }));
    const { result } = renderHook(() => useOrgsController());
    await waitFor(() => expect(result.current.orgs.length).toBe(1));
    act(() => { result.current.setOrgName('Team'); });
    // A REAL React submit event (no cast): the handler is wired to a form the way
    // OrgsListPanel wires it.
    const { container } = render(<form onSubmit={(e) => { void result.current.onCreateOrg(e); }} />);
    const form = container.querySelector('form');
    if (!form) throw new Error('form did not render');
    await act(async () => { fireEvent.submit(form); });
    await waitFor(() => expect(result.current.error).toMatch(/Ask an owner of an existing organization/));
  });
});

describe('ADR 0942 D13 — the role editor offers what a custom role may carry', () => {
  afterEach(() => { cleanup(); access.roles = []; });

  /** The panel wired to the real controller, as OrgsPage wires it. */
  function RoleEditor(): JSX.Element {
    const c = useOrgsController();
    return (
      <>
        <button type="button" onClick={() => c.setSelectedOrgId(WS)}>select org</button>
        <CustomRolesPanel
          customRoles={c.customRoles} roleName={c.roleName} setRoleName={c.setRoleName}
          roleScopes={c.roleScopes} setRoleScopes={c.setRoleScopes} assignableScopes={c.assignableScopes}
          onCreateRole={(e) => { void c.onCreateRole(e); }} onDeleteRole={() => {}} can={c.can} toggleStr={toggleStr}
        />
      </>
    );
  }

  async function openEditor(): Promise<void> {
    access.value = { roles: ['owner'], scopes: ['host:roles:manage', 'host:org:manage', 'workspace:read'], basis: 'member' };
    access.roles = [{
      id: 'owner', name: 'Owner', description: '', builtIn: true,
      scopes: [
        'runs:read', 'workspace:read', 'workspace:write', 'approvals:respond', ...DELEGABLE_HOST_SCOPES,
        'host:org:manage', 'host:members:manage', 'host:roles:manage', 'host:billing:manage',
      ],
    }];
    vi.mocked(accessClient.createCustomRole).mockClear();
    render(<RoleEditor />);
    await waitFor(() => expect(vi.mocked(accessClient.listOrgs)).toHaveBeenCalled());
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'select org' }));
    await screen.findByRole('checkbox', { name: /runs:read/ });
    await act(async () => {});
  }

  async function savedScopes(): Promise<string[]> {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create role' })); });
    const { calls } = vi.mocked(accessClient.createCustomRole).mock;
    expect(calls).toHaveLength(1);
    return [...calls[0]![1].scopes].sort();
  }

  it.each([
    ['Publisher', 'host:content:publish'],
    ['Spender', 'host:ads:spend'],
    ['Reviewer', 'host:content:publish'],
  ])('%s saves its main right and what Reviews needs', async (label, right) => {
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: label }));
    const saved = await savedScopes();
    expect(saved).toContain(right);
    expect(saved).toContain('runs:read');
  });

  it('a reviewer decides and comments, and cannot change a page', () => {
    const { scopes } = ROLE_STARTERS.find((s) => s.id === 'reviewer')!;
    expect(scopes).toContain('host:comments:write');
    expect(scopes).not.toContain('workspace:write');
  });

  it('every starting point that can decide something can also open it', () => {
    const decides = ['approvals:respond', 'host:content:publish', 'host:ads:spend'];
    const deciding = ROLE_STARTERS.filter((s) => s.scopes.some((x) => decides.includes(x)));
    expect(deciding.length).toBeGreaterThan(0);
    expect(deciding.filter((s) => !s.scopes.includes('runs:read'))).toEqual([]);
  });

  it('the three delegable rights can be ticked by hand, in plain words', async () => {
    await openEditor();
    fireEvent.change(screen.getByRole('textbox', { name: 'New custom role name' }), { target: { value: 'Mixed' } });
    for (const name of [/^Comment and annotate/, /^Publish pages/, /^Approve ad spend/]) {
      fireEvent.click(screen.getByRole('checkbox', { name }));
    }
    expect(await savedScopes()).toEqual(['host:ads:spend', 'host:comments:write', 'host:content:publish']);
  });

  it('a management scope is never offered', async () => {
    await openEditor();
    expect(screen.queryByRole('checkbox', { name: /host:members:manage/ })).toBeNull();
    expect(screen.getAllByRole('checkbox', { name: /host:/ })).toHaveLength(4);
  });

  it('the list is the server\'s list', () => {
    const source = readFileSync(join(process.cwd(), '../../backend/typescript/src/host/accessControlService.ts'), 'utf8');
    const list = /export const DELEGABLE_HOST_SCOPES = \[([^\]]*)\] as const;/.exec(source)?.[1] ?? '';
    const server = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(server.length).toBeGreaterThan(0);
    expect([...DELEGABLE_HOST_SCOPES].sort()).toEqual(server.sort());
  });
});
