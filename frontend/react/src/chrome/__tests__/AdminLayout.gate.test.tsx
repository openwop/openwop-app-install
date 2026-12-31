/**
 * ADR 0203 — admin-tier page enforcement (ADM-8). Pins the three gate states
 * of <AdminLayout>: unresolved access → quiet loading (no deny flash);
 * resolved non-admin → the honest "Administrator access required" StateCard;
 * resolved admin → the normal admin shell (rail + outlet). Presentation-only;
 * the backend 403s remain the authority.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { AdminLayout } from '../AdminLayout.js';
import type { EffectiveAccess } from '../../client/accessClient.js';

const state: { access: EffectiveAccess; resolved: boolean; failed: boolean } = {
  access: { roles: [], scopes: [], basis: 'none' },
  resolved: true,
  failed: false,
};

vi.mock('../../client/useEffectiveAccess.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../client/useEffectiveAccess.js')>();
  return { ...real, useEffectiveAccessState: () => state };
});
vi.mock('../navConfig/NavConfigProvider.js', () => ({
  useNavConfig: () => ({ reload: () => {}, loading: false }),
  useResolvedNav: () => ({ admin: [], workspace: [], site: [], degraded: false }),
}));
vi.mock('../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureBadge: () => () => null,
  useFeatureLocked: () => () => false,
}));

function mount(at = '/orgs') {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route element={<AdminLayout />}>
          {['/orgs', '/domains', '/analytics', '/cms', '/cms/styles', '/cms/releases/:org'].map((path) => <Route key={path} path={path} element={<div>ORG PAGE BODY</div>} />)}
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  state.access = { roles: [], scopes: [], basis: 'none' };
  state.resolved = true;
  state.failed = false;
});
afterEach(cleanup);

describe('AdminLayout gate (ADR 0203 / ADM-8)', () => {
  it('resolved non-admin → honest deny card, page body NOT rendered', () => {
    mount();
    expect(screen.getByText('Administrator access required')).toBeTruthy();
    expect(screen.queryByText('ORG PAGE BODY')).toBeNull();
  });

  it('resolved admin (built-in role) → renders the admin shell + page', () => {
    state.access = { roles: ['admin'], scopes: [], basis: 'member' };
    mount();
    expect(screen.getByText('ORG PAGE BODY')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Admin sections' })).toBeTruthy();
    expect(screen.queryByText('Administrator access required')).toBeNull();
  });

  it('custom role holding a host:*:manage scope counts as admin', () => {
    state.access = { roles: ['ops-custom'], scopes: ['host:members:manage'], basis: 'member' };
    mount();
    expect(screen.getByText('ORG PAGE BODY')).toBeTruthy();
  });

  it('unresolved → quiet loading, neither deny nor page (no deny flash)', () => {
    state.resolved = false;
    mount();
    // The quiet loading state is itself rendered (a status region), not a blank.
    expect(screen.getByRole('status', { name: 'Loading…' })).toBeTruthy();
    expect(screen.queryByText('Administrator access required')).toBeNull();
    expect(screen.queryByText('ORG PAGE BODY')).toBeNull();
  });

  // ADR 1377 item 8. Sabotage: drop `opensFor` from /cms; let the right open every admin page;
  // ask only the workspace-wide rights; put the deny card before the failed read.
  it('a website right in one organization opens the website screens, without the admin rail, and no other admin page', () => {
    state.access = { roles: [], scopes: [], basis: 'member', orgs: [{ orgId: 'o2', scopes: ['workspace:read', 'workspace:write'] }] };
    for (const [at, opens] of [['/cms', true], ['/cms/styles', true], ['/cms/releases/o2', true], ['/domains', false], ['/orgs', false], ['/analytics', false]] as const) {
      const { unmount } = mount(at);
      expect([at, screen.queryByText('ORG PAGE BODY') !== null, screen.queryByText('Administrator access required') !== null]).toEqual([at, opens, !opens]);
      expect(screen.queryByRole('navigation', { name: 'Admin sections' })).toBeNull();
      unmount();
    }
    // Rights that do not read the website open nothing, and neither does none.
    for (const orgs of [[{ orgId: 'o2', scopes: ['runs:read'] }], []]) {
      state.access = { roles: [], scopes: [], basis: 'member', orgs };
      const { unmount } = mount('/cms');
      expect(screen.queryByText('ORG PAGE BODY')).toBeNull();
      unmount();
    }
    state.failed = true;
    mount('/cms');
    expect(screen.queryByText('Administrator access required'), 'a failed read is not an answer').toBeNull();
    expect(screen.getByRole('button', { name: /again|retry/i })).toBeTruthy();
  });

  // Issue 5890 — a state with no rail must not sit in the rail's 232px column.
  it('the deny and loading states take the full-width column; the normal shell keeps its rail column', () => {
    const css = readFileSync(join(process.cwd(), 'src/styles/chrome/admin.css'), 'utf8');
    expect(css).toMatch(/\.admin-shell--bare\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);\s*\}/);
    const { container, unmount } = mount();
    expect(container.querySelector('.admin-shell')?.classList.contains('admin-shell--bare'), 'deny').toBe(true);
    unmount();
    state.resolved = false;
    const loading = mount();
    expect(loading.container.querySelector('.admin-shell')?.classList.contains('admin-shell--bare'), 'loading').toBe(true);
    loading.unmount();
    state.resolved = true;
    state.access = { roles: ['admin'], scopes: [], basis: 'member' };
    const admin = mount();
    expect(admin.container.querySelector('.admin-shell')?.classList.contains('admin-shell--bare'), 'the rail layout').toBe(false);
  });
});
