import { createElement } from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { chromeFor, isAdminPath, featureFor, navItemIsActive, navGroups, WORKSPACE_NAV, ADMIN_NAV_GROUPS, NAV, GROUP_ORDER, FEATURES, HOST_GROUP_ORDER, withFeatureNavGroups, type NavItem } from '../features.js';
import { featureNavGroups } from '../../features/registry.js';
import type { FeatureRoute } from '../featureTypes.js';
import { navLabel } from '../navText.js';
import { WORKSPACE_SETTINGS } from '../../features/settings-shell/workspaceSettings.js';
import { WorkspacePanel } from '../../features/settings-shell/WorkspacePanel.js';
import type { EffectiveAccess } from '../../client/accessClient.js';
import { NavConfigProvider, useOpenableNav, useResolvedNav } from '../navConfig/NavConfigProvider.js';
import { ADOPTER_MENU_LAYER } from '../navConfig/adopterMenu.js';
import type { MenuConfigBundle } from '../navConfig/types.js';

const caller = vi.hoisted(() => ({
  access: { roles: [], scopes: [], basis: 'none' } as EffectiveAccess,
  resolved: true,
  failed: false,
  off: [] as string[],
  locked: [] as string[],
  retry: vi.fn(),
  reload: vi.fn(),
  menu: { tenant: { items: {}, headers: [] }, user: { items: {}, headers: [] } } as MenuConfigBundle,
}));
vi.mock('../navConfig/menuConfigClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../navConfig/menuConfigClient.js')>()),
  getMenuConfig: () => Promise.resolve(caller.menu),
}));
vi.mock('../../client/useEffectiveAccess.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../client/useEffectiveAccess.js')>()),
  useEffectiveAccessState: () => ({ access: caller.access, resolved: caller.resolved, failed: caller.failed, retry: caller.retry }),
}));
vi.mock('../../featureToggles/FeatureAccessContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../featureToggles/FeatureAccessContext.js')>()),
  useAllFeatureAccess: () => ({ byId: {}, allowedFeatures: '*', loading: false, resolutionFailed: false, offline: false, reload: caller.reload }),
  useFeatureVisible: () => (id?: string) => !id || !caller.off.includes(id),
  useFeatureLocked: () => (id?: string) => !!id && caller.locked.includes(id),
}));

/**
 * The feature manifest is the single source of truth for routes, the
 * workspace/admin tier split, chrome, and nav-active state (frontend
 * enterprise-review Batch J). These cover the pure derivations so a manifest
 * edit that breaks routing/tiering is caught: path → feature resolution with
 * react-router specificity, ADR 0487 (`/` vs `/dashboard`), `navItemIsActive`
 * (end / prefix / notUnder / ADR 0139 activeFor aliases), and the ONE
 * grouping/ordering primitive `navGroups` (ADR 0139).
 */
const icon = (): null => null;
const item = (over: Partial<NavItem> & { to: string }): NavItem => ({ group: 'Workspace', label: over.to, icon, hint: '', ...over });
const route = (path: string, group: string, order?: number): FeatureRoute => ({
  path, element: createElement('div'), tier: 'workspace', archetype: 'standard-index',
  nav: { group, label: path, icon, hint: '', ...(order !== undefined ? { order } : {}) },
});
describe('feature manifest routing', () => {
  it('every parentPath resolves to a distinct visible destination in the same shell tier', () => {
    const byPath = new Map(FEATURES.map((feature) => [feature.path, feature]));
    const children = FEATURES.filter((feature) => feature.parentPath);
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) {
      const parent = byPath.get(child.parentPath!);
      expect(child.parentPath).not.toBe(child.path);
      expect(parent?.tier, `${child.path} parent must share its shell tier`).toBe(child.tier);
      expect(parent?.nav, `${child.path} parent must be a visible destination`).toBeTruthy();
    }
    expect(byPath.get('/operations/webhooks')?.parentPath).toBe('/operations');
    expect(byPath.get('/campaign-studio/campaigns/:campaignId')?.parentPath).toBe('/campaigns');
  });
  it('maps "/dashboard" to the Dashboard, "/" to the app-shell RootRedirect, "/chat" to chat (ADR 0487)', () => {
    // § Correction (2026-07-25, ADR 0487): '/' is the public marketing home; the
    // Dashboard owns '/dashboard'. The app-shell '/' route is RootRedirect (a
    // signed-in visitor → /dashboard; legacy '/?conversation=' → /chat).
    expect(featureFor('/dashboard')?.path).toBe('/dashboard');
    expect(chromeFor('/dashboard')).not.toBe('chat'); // dashboard renders in default chrome
    expect(isAdminPath('/dashboard')).toBe(false);
    // '/' still resolves to a (non-admin, non-chat) feature route — RootRedirect.
    expect(featureFor('/')?.path).toBe('/');
    expect(isAdminPath('/')).toBe(false);
    expect(featureFor('/chat')?.path).toBe('/chat');
    expect(chromeFor('/chat')).toBe('chat');
    expect(isAdminPath('/chat')).toBe(false);
  });

  // ADR 1377 item 8. Sabotage: add a /cms screen, or take the declaration off one.
  it('every admin screen of the website says which right opens it; nothing else opens without an admin role', () => {
    const admin = FEATURES.filter((f) => f.tier === 'admin');
    const website = admin.filter((f) => f.path === '/cms' || f.path.startsWith('/cms/'));
    expect(website.length).toBeGreaterThanOrEqual(9);
    expect(website.filter((f) => f.opensFor === undefined).map((f) => f.path), 'declare opensFor, or admin-only').toEqual([]);
    // What the read route of each asks for. One that asks for more is named here, with its right.
    expect(website.filter((f) => f.opensFor !== 'workspace:read').map((f) => f.path)).toEqual([]);
    expect(website.map((f) => f.path)).toEqual(expect.arrayContaining(['/cms/redirects', '/cms/redirects/:routeOrgId', '/cms/visitors/:routeOrgId/:pageId']));
    expect(admin.filter((f) => f.opensFor !== undefined && !website.includes(f)).map((f) => f.path)).toEqual([]);
  });

  it('classifies /runs as an admin-tier route', () => {
    expect(featureFor('/runs')?.path).toBe('/runs');
    expect(isAdminPath('/runs')).toBe(true);
  });

  it('returns null + default chrome for an unknown path', () => {
    expect(featureFor('/totally-unknown-xyz')).toBeNull();
    expect(chromeFor('/totally-unknown-xyz')).toBe('default');
    expect(isAdminPath('/totally-unknown-xyz')).toBe(false);
  });

  it('uses react-router specificity (static beats param)', () => {
    // A deep run path resolves to the run-detail feature, not a broader one.
    expect(featureFor('/runs/run-123')?.path).toBe('/runs/:runId');
    // `/agents/:agentId` (workspace) is declared BEFORE `/agents/templates`
    // (admin), so a first-match-in-manifest resolver would pick the param route.
    expect(featureFor('/agents/templates')?.path).toBe('/agents/templates');
    expect(isAdminPath('/agents/templates')).toBe(true);
    expect(featureFor('/agents/agent-123')?.path).toBe('/agents/:agentId');
  });
});

describe('navItemIsActive', () => {
  it('exact match when end is set', () => {
    expect(navItemIsActive(item({ to: '/', end: true }), '/')).toBe(true);
    expect(navItemIsActive(item({ to: '/', end: true }), '/runs')).toBe(false);
  });

  it('prefix match when end is unset', () => {
    expect(navItemIsActive(item({ to: '/agents' }), '/agents/abc')).toBe(true);
    expect(navItemIsActive(item({ to: '/agents' }), '/agentsx')).toBe(false);
  });

  it('respects notUnder exclusions', () => {
    expect(navItemIsActive(item({ to: '/agents', notUnder: ['/agents/new'] }), '/agents/new')).toBe(false);
  });

  it('treats direct hub-child URLs as aliases of the visible hub destination', () => {
    const hub = item({ to: '/access', activeFor: ['/keys', '/connections'] });
    expect(navItemIsActive(hub, '/keys')).toBe(true);
    expect(navItemIsActive(hub, '/connections/oauth')).toBe(true);
    expect(navItemIsActive(hub, '/models')).toBe(false);
  });
});

describe('nav registry — category + position ordering', () => {
  const labels = (groupLabel: string): string[] =>
    WORKSPACE_NAV.find((g) => g.label === groupLabel)?.items.map((i) => navLabel(i)) ?? [];

  it('groups are ordered by GROUP_ORDER (Pinned before Workspace before CRM)', () => {
    // The manifest happens to DECLARE these groups in rank order, so the live
    // rail alone cannot show the sort (w35: removing it stayed green). Declare
    // them out of order, plus an unknown group, and read back literal order.
    const synthetic = navGroups([route('/x', 'CRM'), route('/u', 'Not a category'), route('/w', 'Workspace'), route('/p', 'Pinned')]);
    expect(synthetic.map((g) => g.id)).toEqual(['Pinned', 'Workspace', 'CRM', 'Not a category']);
    const order = WORKSPACE_NAV.map((g) => g.label);
    expect(order.indexOf('Pinned')).toBeLessThan(order.indexOf('Workspace'));
    expect(order.indexOf('Workspace')).toBeLessThan(order.indexOf('CRM'));
    // every workspace group is a known category
    for (const g of WORKSPACE_NAV) expect(GROUP_ORDER).toContain(g.label);
  });

  it('the pinned top cluster is header-less: Dashboard · Chat · Inbox · Agents, in that order', () => {
    // § Correction (2026-07-16, user request): Dashboard graduated to the
    // signed-in home ('/') and leads the pinned cluster; Chat lives at /chat.
    const pinned = WORKSPACE_NAV.find((g) => g.label === 'Pinned');
    expect(pinned?.headerless).toBe(true);
    expect(pinned?.items.map((i) => navLabel(i))).toEqual(['Dashboard', 'Chat', 'Inbox', 'Agents']);
    // and they left the labelled Workspace section
    expect(labels('Workspace')).not.toContain('Chat');
  });

  it('strategy / prioritization / projects / advisory items live under the Planning group, in that order, after Workspace', () => {
    // Planning holds these four, ordered Strategy → Priority Matrix → Projects → Board of Advisors.
    expect(labels('Planning')).toEqual(['Strategy', 'Priority Matrix', 'Projects', 'Board of Advisors']);
    // Projects + Strategy are not left behind in the Workspace section.
    expect(labels('Workspace')).not.toContain('Projects');
    expect(labels('Workspace')).not.toContain('Strategy');
    const order = WORKSPACE_NAV.map((g) => g.label);
    expect(order.indexOf('Workspace')).toBeLessThan(order.indexOf('Planning'));
    expect(order.indexOf('Planning')).toBeLessThan(order.indexOf('Marketing'));
  });

  it('items sort by nav.order ascending within a group', () => {
    const pinned = labels('Pinned');
    // Chat(10) · Inbox(15) · Agents(20) are the explicitly-ordered pinned items.
    expect(pinned.indexOf('Chat')).toBeLessThan(pinned.indexOf('Inbox'));
    expect(pinned.indexOf('Inbox')).toBeLessThan(pinned.indexOf('Agents'));
  });

  it('Boards live in the admin tier, not the workspace rail (2026-06-17 move)', () => {
    expect(isAdminPath('/boards')).toBe(true);
    expect(labels('Workspace')).not.toContain('Boards');
  });

  it('ADR 1309 D1: the Knowledge Base is a workspace page under its old group label, so an editor opens a citation link', () => {
    expect(isAdminPath('/kb')).toBe(false);
    const group = WORKSPACE_NAV.find((g) => g.items.some((item) => item.to === '/kb'));
    expect(group?.id).toBe('Data & knowledge');
    expect(ADMIN_NAV_GROUPS.some((g) => g.items.some((item) => item.to === '/kb'))).toBe(false);
  });

  it('feature items slot into their declared group (CRM→CRM, Sales/Commerce carved out, Documents→Workspace)', () => {
    // NAV includes feature-gated items regardless of resolved enablement (the
    // catalog; the Sidebar/⌘K filter visibility separately). The revenue domain
    // was carved out of the overloaded generic 'Workspace' group into 'CRM'
    // (customer core), 'Sales' (field/rep sales), and 'Commerce' (store +
    // merchandising) sections.
    const ws = NAV.find((g) => g.label === 'Workspace')?.items.map((i) => navLabel(i)) ?? [];
    expect(ws).not.toContain('CRM');
    expect(ws).not.toContain('Funnels');
    // The 'Workspace' label now fronts the authoring section (formerly "Create"):
    // Workflows · Forms · Documents · Comments. Chat/Inbox/Agents moved to 'Pinned'.
    expect(ws).toEqual(expect.arrayContaining(['Workflows', 'Forms', 'Documents', 'Comments']));
    // Tutorials is in the main menu (2026-12-26), not the admin one: every learner
    // must be able to find it, and only admins see the admin menu.
    expect(ws).toContain('Tutorials');
    expect(ws).not.toContain('Chat');
    const crm = NAV.find((g) => g.label === 'CRM')?.items.map((i) => navLabel(i)) ?? [];
    expect(crm).toContain('CRM');
    expect(crm).not.toContain('Commerce'); // commerce graduated to the Commerce section
    // The field-sales cluster moved to the new 'Sales' group.
    const sales = NAV.find((g) => g.label === 'Sales')?.items.map((i) => navLabel(i)) ?? [];
    expect(sales).toContain('Territories');
    // The store + merchandising cluster moved to the new 'Commerce' group.
    const commerce = NAV.find((g) => g.label === 'Commerce')?.items.map((i) => navLabel(i)) ?? [];
    expect(commerce).toContain('Commerce');
    // Funnels joined the Marketing section (was mis-filed under Workspace).
    const marketing = NAV.find((g) => g.label === 'Marketing')?.items.map((i) => navLabel(i)) ?? [];
    expect(marketing).toContain('Funnels');
    // Documents sits with the authoring surfaces in the Workspace section (it was
    // re-homed Studio -> the authoring group 2026-07-06), not the media cluster.
    expect(ws).toContain('Documents');
    const studio = NAV.find((g) => g.label === 'Studio')?.items.map((i) => navLabel(i)) ?? [];
    expect(studio).not.toContain('Documents');
    // CMS moved to the 'Content' group in the 2026-06-04 IA rename (alongside
    // Media / Publishing / Sharing), so it lands there rather than in Workspace.
    const content = NAV.find((g) => g.label === 'Content')?.items.map((i) => navLabel(i)) ?? [];
    expect(content).toContain('CMS');
  });

  it('an order-less item sorts after ordered ones (append-at-end preserved)', () => {
    // Unconditional: a synthetic group with ordered + order-less items in
    // declaration order b(2), a(none), c(1), d(none) — order-less keep their
    // declaration order, after every ordered item.
    const [g] = navGroups([route('/b', 'Workspace', 2), route('/a', 'Workspace'), route('/c', 'Workspace', 1), route('/d', 'Workspace')]);
    expect(g?.items.map((i) => i.to)).toEqual(['/c', '/b', '/a', '/d']);
  });
});

describe('admin information architecture', () => {
  const groupFor = (path: string): string | undefined =>
    ADMIN_NAV_GROUPS.find((group) => group.items.some((item) => item.to === path))?.id;

  it('uses job- and authority-based default groups instead of the legacy catch-alls', () => {
    expect(groupFor('/operations')).toBe('System operations');
    expect(groupFor('/runs')).toBe('Operations');
    expect(groupFor('/models')).toBe('AI & automation');
    expect(groupFor('/audit-log')).toBe('Governance & security');
    expect(groupFor('/access')).toBe('Access & data');
    expect(groupFor('/billing')).toBe('Billing & commerce');
    expect(groupFor('/metrics')).toBe('Analytics & usage');
    expect(groupFor('/appearance')).toBe('Deployment & customization');
    expect(groupFor('/cli')).toBe('Developer');
    expect(groupFor('/walkthroughs')).toBe('Learning & support');
    expect(groupFor('/tutorials'), 'tutorials moved to the main menu').toBeUndefined();
    expect(ADMIN_NAV_GROUPS.map((group) => group.id)).not.toContain('Platform');
    expect(ADMIN_NAV_GROUPS.map((group) => group.id)).not.toContain('Business');
  });

  it('keeps every default admin category in the shared ordering registry', () => {
    for (const group of ADMIN_NAV_GROUPS) expect(GROUP_ORDER).toContain(group.id);
  });
});

// ADR 1031 P2 — `FrontendFeature.navGroups`. The splice runs in the entry chunk, so
// it refuses nothing at runtime; these cases are the refusal (ADR 0916 D3 posture).
describe('feature nav groups (ADR 1031 P2)', () => {
  it('every shipped group anchors on a known group and introduces a NEW label', () => {
    for (const g of featureNavGroups()) {
      expect(HOST_GROUP_ORDER, `${g.label}: anchor '${g.after}' must be a host group`).toContain(g.after);
      expect(HOST_GROUP_ORDER, `${g.label} is already a host group`).not.toContain(g.label);
      expect(GROUP_ORDER.indexOf(g.label), `${g.label} sits right after ${g.after}`).toBe(GROUP_ORDER.indexOf(g.after) + 1);
    }
  });

  it('splices after the anchor, and skips an unknown anchor or a duplicate label', () => {
    expect(withFeatureNavGroups(['A', 'B'], [{ label: 'X', after: 'A' }])).toEqual(['A', 'X', 'B']);
    expect(withFeatureNavGroups(['A', 'B'], [{ label: 'X', after: 'Nope' }, { label: 'B', after: 'A' }])).toEqual(['A', 'B']);
  });
});

/**
 * ADR 0396, addition 2026-12-22: the workspace-settings index reads this manifest.
 * Red when: a listed page is not a registered route; the menu/console filter is
 * skipped (a member is offered admin pages); the console half of it is dropped (an
 * admin loses `/orgs`, `/connections` and `/campaign-ops`, which have no menu
 * entry); a page hidden in Menu settings leaves the list; a page locked by plan
 * links to itself; a failed access read shows a
 * short list with no notice.
 */
// Its own object: the loader's empty layer IS the resolver's default, so editing that one would pass whatever the hook does.
vi.mock('../navConfig/adopterMenu.js', () => ({ ADOPTER_MENU_LAYER: { items: {}, headers: [] } }));

describe('workspace settings index (ADR 0396)', () => {
  const show = (over: Partial<typeof caller> = {}): string[] => {
    Object.assign(caller, { access: { roles: [], scopes: [], basis: 'member' }, resolved: true, failed: false, off: [], locked: [] }, over);
    render(createElement(MemoryRouter, null, createElement(WorkspacePanel)));
    return screen.queryAllByRole('link').map((a) => a.getAttribute('href') ?? '');
  };
  const headings = (): (string | null)[] => screen.queryAllByRole('heading', { level: 3 }).map((h) => h.textContent);
  const superadmin: EffectiveAccess = { roles: [], scopes: [], basis: 'tenant-owner', superadmin: true };
  const listed = WORKSPACE_SETTINGS.flatMap((s) => s.links.map((l) => l.to));
  afterEach(cleanup);

  it('every listed page is a registered route, listed once', () => {
    expect(listed.length).toBeGreaterThan(0);
    for (const to of listed) expect(featureFor(to)?.path, `${to} is not a route`).toBe(to);
    expect(new Set(listed).size).toBe(listed.length);
  });

  it('a superadmin sees all four headings and every page, including the ones with no menu entry', () => {
    expect(show({ access: superadmin })).toEqual(listed);
    expect(headings()).toEqual(['People and access', 'Clients and brand', 'Channels and connections', 'Plan, privacy and records']);
  });

  it('a workspace admin is not offered the superadmin pages', () => {
    const hrefs = show({ access: { roles: ['admin'], scopes: [], basis: 'member' } });
    expect(hrefs).toEqual(listed.filter((to) => to !== '/feature-toggles' && to !== '/audit-log'));
  });

  // ADR 1236 O2. Red when `useNavGates` passes the declared FEATURES.
  it('a page the adopter keeps for operators is not offered to a workspace admin', () => {
    ADOPTER_MENU_LAYER.items['/consent'] = { superadminOnly: true };
    try {
      expect(show({ access: { roles: ['admin'], scopes: [], basis: 'member' } })).not.toContain('/consent');
      cleanup();
      expect(show({ access: superadmin })).toContain('/consent');
    } finally { delete ADOPTER_MENU_LAYER.items['/consent']; }
  });

  it('a member sees only the pages they can open', () => {
    expect(show()).toEqual(['/access/api-keys', '/campaign-ops', '/brand', '/email', '/consent']);
  });

  it('a page whose feature is off is not listed, and an empty heading goes with it', () => {
    expect(show({ off: ['email', 'consent'] })).toEqual(['/access/api-keys', '/campaign-ops', '/brand']);
    expect(headings()).toEqual(['People and access', 'Clients and brand']);
  });

  it('a page hidden in Menu settings is still listed, and hiding opens nothing', async () => {
    const hidden = { items: Object.fromEntries(listed.map((to) => [to, { hidden: true }])), headers: [] };
    const none = { items: {}, headers: [] };
    const Menu = (): JSX.Element => {
      const { workspace, admin } = useResolvedNav();
      return createElement('output', null, [...workspace, ...admin].flatMap((g) => g.items.map((i) => i.to)).join(' '));
    };
    const showHidden = async (over: Partial<typeof caller>): Promise<string[]> => {
      cleanup();
      Object.assign(caller, { access: { roles: [], scopes: [], basis: 'member' }, resolved: true, failed: false, off: [], locked: [] }, over);
      render(createElement(MemoryRouter, null, createElement(NavConfigProvider, null, createElement(Menu), createElement(WorkspacePanel))));
      // The stored menu has loaded once the menu itself no longer offers these pages.
      await waitFor(() => {
        const menu = (screen.getByRole('status').textContent ?? '').split(' ');
        expect(menu.length).toBeGreaterThan(1);
        expect(menu.filter((to) => listed.includes(to))).toEqual([]);
      });
      return screen.queryAllByRole('link').map((a) => a.getAttribute('href') ?? '');
    };
    for (const menu of [{ tenant: hidden, user: none }, { tenant: none, user: hidden }]) {
      expect(await showHidden({ access: superadmin, menu })).toEqual(listed);
      expect(await showHidden({ menu, off: ['email'] })).toEqual(['/access/api-keys', '/campaign-ops', '/brand', '/consent']);
    }
  });

  it('a page locked by plan shows its lock and links to the store, not to the page', () => {
    const hrefs = show({ locked: ['email'] });
    expect(hrefs).not.toContain('/email');
    expect(screen.getByRole('link', { name: /Not in your plan/ }).getAttribute('href')).toBe('/marketplace/bundles?feature=email');
  });

  it('a console locked by plan hides none of the entries it replaces, in the menu and in what can be opened', () => {
    const replaced = ['/campaign-ops', '/campaign-playbooks'];
    const offered = (useNav: typeof useOpenableNav, locked: string[]): string[] => {
      cleanup();
      Object.assign(caller, { access: superadmin, resolved: true, failed: false, off: [], locked });
      const Probe = (): JSX.Element => {
        const { workspace, admin } = useNav();
        return createElement('output', null, [...workspace, ...admin].flatMap((g) => g.items.map((i) => i.to)).join(' '));
      };
      render(createElement(Probe));
      return (screen.getByRole('status').textContent ?? '').split(' ').filter((to) => replaced.includes(to)).sort();
    };
    for (const useNav of [useResolvedNav, useOpenableNav]) {
      expect(offered(useNav, []), `${useNav.name}: the open console replaces them`).toEqual([]);
      expect(offered(useNav, ['campaigns']), `${useNav.name}: the locked console does not`).toEqual(replaced);
    }
  });

  it('waits for the access read, and says so when it failed', () => {
    expect(show({ resolved: false })).toEqual([]);
    expect(screen.getByText('Loading…')).toBeTruthy();
    cleanup();
    show({ failed: true, access: { roles: [], scopes: [], basis: 'none' } });
    expect(screen.getByText(/some pages may be missing/)).toBeTruthy();
    caller.retry.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(caller.retry).toHaveBeenCalledTimes(1);
  });
});
