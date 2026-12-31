/**
 * ADR 1193 D4 — the signed-in Sidebar prefers the WORKSPACE's own logo.
 *
 * Same harness as Sidebar.lock.test.tsx (fetching chrome stubbed), with a signed-in
 * account present and the workspace-identity client mocked. The real
 * `useWorkspaceIdentity` hook runs, so the cases cover the read gate and the
 * overlay (`withWorkspaceLogo`) together.
 *
 * Sabotage map:
 *  - Sidebar renders `useBrand()` directly (the overlay dropped) → "the workspace
 *    lockup is preferred" (the app lockup shows).
 *  - `withWorkspaceLogo` keeps the app lockup when the workspace has only a mark →
 *    "a mark-only workspace shows its mark and its name".
 *  - the overlay applies a null identity (e.g. blanks the slots) → "null keeps the
 *    app lockup".
 *  - the hook reads before sign-in → "no read before an account is present"
 *    (the client is called).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { BoxesIcon } from '../../ui/icons/index.js';
import type { WorkspaceIdentityRead } from '../../brand/workspaceIdentityClient.js';

vi.mock('../WorkspaceSwitcher.js', () => ({ WorkspaceSwitcher: () => null }));
vi.mock('../../notifications/NotificationBell.js', () => ({ NotificationBell: () => null }));
vi.mock('../../auth/SignInButton.js', () => ({ SignInButton: () => null }));

let present: boolean | null = true;
vi.mock('../../auth/accountPresence.js', () => ({
  useAccountPresence: () => present,
  publishAccountPresence: () => {},
}));

const getWorkspaceIdentity = vi.fn<() => Promise<WorkspaceIdentityRead>>();
vi.mock('../../brand/workspaceIdentityClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../brand/workspaceIdentityClient.js')>()),
  getWorkspaceIdentity: () => getWorkspaceIdentity(),
}));

vi.mock('../navConfig/NavConfigProvider.js', () => ({
  useResolvedNav: () => ({
    workspace: [{ id: 'g', headerless: true, items: [{ to: '/crm', icon: BoxesIcon, label: 'CRM', featureId: 'crm' }] }],
  }),
}));
vi.mock('../../featureToggles/FeatureAccessContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureBadge: () => () => null,
  useFeatureLocked: () => () => false,
  useFeatureAccess: () => ({ status: 'off' as const, enabled: false, isBeta: false, variant: null, entitled: true, locked: false, loading: false, resolutionFailed: false }),
}));
vi.mock('../../client/useEffectiveAccess.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../client/useEffectiveAccess.js')>()),
  useEffectiveAccess: () => ({ roles: [], scopes: [], basis: 'none' }),
}));
vi.mock('../../brand/BrandProvider.js', () => ({
  useBrand: () => ({
    productName: 'Acme',
    instanceName: 'Acme',
    markSrc: '/acme-mark.svg',
    markSrcDark: '',
    lockupSrc: '/acme-lockup.svg',
    lockupSrcDark: '',
  }),
}));

const home = vi.hoisted(() => ({ href: '/dashboard' }));
vi.mock('../appHome.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../appHome.js')>()), appHomeHref: () => home.href }));

import { Sidebar } from '../Sidebar.js';
import { __resetWorkspaceIdentityForTests } from '../../brand/useWorkspaceIdentity.js';

const mount = () => render(<MemoryRouter initialEntries={['/crm']}><Sidebar netOpen={false} onToggleNet={() => {}} /></MemoryRouter>);
/** Logo artwork is decorative (alt=""), so read the srcs off the brand link. */
const brandSrcs = (home: HTMLElement): string[] => [...home.querySelectorAll('img')].map((i) => i.getAttribute('src') ?? '');

afterEach(() => {
  cleanup();
  getWorkspaceIdentity.mockReset();
  __resetWorkspaceIdentityForTests();
  present = true;
});

describe('Sidebar — workspace logo (ADR 1193 D4)', () => {
  it('the workspace lockup is preferred when the workspace has one', async () => {
    getWorkspaceIdentity.mockResolvedValue({
      brandId: 'b1',
      identity: { productName: 'Studio Firm', logo: { markSrc: '/firm-mark.png', lockupSrc: '/firm-lockup.png', lockupSrcDark: '/firm-lockup-dark.png' } },
    });
    mount();
    const home = await screen.findByRole('link', { name: 'Studio Firm home' });
    const srcs = brandSrcs(home);
    expect(srcs).toContain('/firm-lockup.png');
    expect(srcs).toContain('/firm-lockup-dark.png');
    expect(srcs).toContain('/firm-mark.png'); // the compact rail
    expect(srcs).not.toContain('/acme-lockup.svg');
    expect(srcs).not.toContain('/acme-mark.svg');
  });

  it('a mark-only workspace shows its mark and its name, never the app lockup', async () => {
    getWorkspaceIdentity.mockResolvedValue({ brandId: 'b2', identity: { productName: 'Mark Only', logo: { markSrc: '/mo-mark.png' } } });
    mount();
    const home = await screen.findByRole('link', { name: 'Mark Only home' });
    expect(brandSrcs(home)).not.toContain('/acme-lockup.svg');
    expect(brandSrcs(home)).toContain('/mo-mark.png');
    expect(home.textContent).toContain('Mark Only');
  });

  it('null keeps the app lockup', async () => {
    getWorkspaceIdentity.mockResolvedValue({ brandId: null, identity: null });
    mount();
    await vi.waitFor(() => expect(getWorkspaceIdentity).toHaveBeenCalledTimes(1));
    const home = screen.getByRole('link', { name: 'Acme home' });
    expect(brandSrcs(home)).toContain('/acme-lockup.svg');
    expect(brandSrcs(home)).toContain('/acme-mark.svg');
  });

  it('no read before an account is present (pre-login chrome keeps the app brand)', async () => {
    present = null;
    getWorkspaceIdentity.mockResolvedValue({ brandId: 'b1', identity: { logo: { lockupSrc: '/firm-lockup.png' } } });
    mount();
    const home = screen.getByRole('link', { name: 'Acme home' });
    expect(brandSrcs(home)).toContain('/acme-lockup.svg');
    expect(getWorkspaceIdentity).not.toHaveBeenCalled();
  });
});

// ADR 1236 N4 — red when the logo's address is written out again.
it.each(['/dashboard', '/open-app'])('the logo goes to the app home (%s)', async (href) => {
  getWorkspaceIdentity.mockResolvedValue({ identity: null } as unknown as WorkspaceIdentityRead);
  home.href = href;
  const { container } = mount();
  expect(container.querySelector('a.app-sidebar-brand')?.getAttribute('href')).toBe(href);
  home.href = '/dashboard';
});
