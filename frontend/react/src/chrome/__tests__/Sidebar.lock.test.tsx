/**
 * ADR 0419 R3 — nav-wide lock rendering. A LOCKED feature (toggle on, plan/bundles
 * don't entitle it) shows a lock affordance and its nav link points to the feature
 * store (upsell) instead of its own page (which 403s). Presentation-only; the R2/P3
 * backend gate is the authority. The lock is asserted by its accessible name (the
 * localized `navLocked` label), never by a class name.
 *
 * Same harness, two more Sidebar contracts: ADR 0487 — the brand link renders the
 * resolved product name as ONE wordmark (no split `sub` line); and the mobile
 * quick-access bar projects the effective Pinned group and wires More to the
 * focus-returning primary drawer.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { BoxesIcon, FileTextIcon } from '../../ui/icons/index.js';

let lockedId: string | null = 'crm';
/** The phone-bar cases (ADR 1267) need a second, drawer-only group. */
let phoneNav = false;
const LOCKED_NAME = 'Locked — unlock in the feature store';
// Chrome that fetches on mount is stubbed (no live network in this unit test).
vi.mock('../WorkspaceSwitcher.js', () => ({ WorkspaceSwitcher: () => null }));
vi.mock('../../notifications/NotificationBell.js', () => ({ NotificationBell: () => null }));
vi.mock('../../auth/SignInButton.js', () => ({ SignInButton: () => null }));

vi.mock('../navConfig/NavConfigProvider.js', () => ({
  useResolvedNav: () => ({
    workspace: phoneNav
      ? [
          { id: 'pinned', headerless: true, items: [{ to: '/crm', icon: BoxesIcon, label: 'CRM', featureId: 'crm' }] },
          { id: 'more', title: 'Workspace', items: [{ to: '/documents', icon: FileTextIcon, label: 'Documents', featureId: 'documents' }] },
        ]
      : [{ id: 'g', headerless: true, items: [{ to: '/crm', icon: BoxesIcon, label: 'CRM', featureId: 'crm' }] }],
  }),
}));
vi.mock('../../featureToggles/FeatureAccessContext.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureBadge: () => () => null,
  useFeatureLocked: () => (id?: string) => !!id && id === lockedId,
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
  }),
}));
import { Sidebar } from '../Sidebar.js';

// Mount at /crm so the group holding it is revealed (sections auto-reveal the
// group with the active route), rendering its items.
const mount = () => render(<MemoryRouter initialEntries={['/crm']}><Sidebar netOpen={false} onToggleNet={() => {}} /></MemoryRouter>);
afterEach(() => { lockedId = 'crm'; phoneNav = false; cleanup(); });

describe('Sidebar — locked feature (ADR 0419)', () => {
  it('renders the resolved product identity as one unbroken wordmark', () => {
    mount();
    const home = screen.getByRole('link', { name: 'Acme home' });
    // The whole visible text of the brand link is the product name, once.
    expect(home.textContent).toBe('Acme');
    // Logo artwork is decorative (alt=""), so it has no accessible role; read the src.
    expect(home.querySelector('img')?.getAttribute('src')).toBe('/acme-mark.svg');
  });

  it('a locked feature links to the store for THAT feature (which opens its bundle), not its own page', () => {
    mount();
    const link = within(screen.getByLabelText('Primary')).getByRole('link', { name: /CRM/i });
    // ADR 0419 §8 — the store resolves `?feature=` to the bundle that sells it
    // (BundleShopPage.test); the entry-chunk Sidebar does no lookup of its own.
    expect(link.getAttribute('href')).toBe('/marketplace/bundles?feature=crm');
    expect(within(link).getByRole('img', { name: LOCKED_NAME })).toBeTruthy(); // the lock affordance
  });

  it('an UNlocked feature links to its own page (no lock)', () => {
    lockedId = null; // nothing locked (billing off / entitled)
    mount();
    const link = within(screen.getByLabelText('Primary')).getByRole('link', { name: /CRM/i });
    expect(link.getAttribute('href')).toBe('/crm');
    expect(within(link).queryByRole('img', { name: LOCKED_NAME })).toBeNull();
  });

  it('projects effective pinned destinations into mobile quick access and keeps More wired to the full drawer', () => {
    lockedId = null;
    mount();
    const quickAccess = screen.getByRole('navigation', { name: 'Workspace quick access' });
    const link = within(quickAccess).getByRole('link', { name: 'CRM' });
    expect(link.getAttribute('href')).toBe('/crm');
    expect(link.getAttribute('aria-current')).toBe('page');
    const more = within(quickAccess).getByRole('button', { name: 'More' });
    expect(more.getAttribute('aria-controls')).toBe('app-primary-navigation');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    more.focus();
    fireEvent.click(more);
    expect(screen.getByRole('dialog', { name: 'Primary' })).toBeTruthy();
    expect(more.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(more);
  });
});

// ── Folded from Sidebar.mobileCurrent.test.tsx (test-file cap) ──
/**
 * ADR 1267 (Material 3 navigation bar) — the phone bar always shows where the
 * person is. A bar destination lights on its own page AND on every page under
 * it (a record under its collection), with `aria-current="page"`, by the same
 * rule the rail uses. When the current page belongs to a destination that only
 * the drawer lists, More lights instead; More stays unlit when a bar item is
 * current, and on a page no destination owns.
 *
 * Sabotage: make the bar compare `pathname === item.to` and the child-route case
 * fails; drop `drawerHasCurrent` from More's class and the drawer case fails.
 */
{
const bar = (path: string) => {
  render(<MemoryRouter initialEntries={[path]}><Sidebar netOpen={false} onToggleNet={() => {}} /></MemoryRouter>);
  const quick = screen.getByRole('navigation', { name: 'Workspace quick access' });
  return { crm: within(quick).getByRole('link', { name: 'CRM' }), more: within(quick).getByRole('button', { name: 'More' }) };
};

describe('phone navigation bar — the current destination (ADR 1267)', () => {
  beforeEach(() => { phoneNav = true; lockedId = null; });

  it('lights a bar destination on a page under it, and leaves More unlit', () => {
    const { crm, more } = bar('/crm/deals/42');
    expect(crm.getAttribute('aria-current')).toBe('page');
    expect(crm.classList.contains('is-active')).toBe(true);
    expect(more.classList.contains('is-active')).toBe(false);
  });

  it('lights More when the current page belongs to a drawer-only destination', () => {
    const { crm, more } = bar('/documents/abc');
    expect(crm.getAttribute('aria-current')).toBeNull();
    expect(more.classList.contains('is-active')).toBe(true);
    expect(more.getAttribute('aria-expanded')).toBe('false');
  });

  it('lights nothing on a page no destination owns', () => {
    const { crm, more } = bar('/somewhere-else');
    expect(crm.getAttribute('aria-current')).toBeNull();
    expect(more.classList.contains('is-active')).toBe(false);
  });
});
}

// ── ADR 1350 — the Sidebar by Material 3 window class ──
/**
 * Under 600px the drawer is full width (labels shown, the stored collapse
 * ignored) behind the bottom bar; 600–839px always the rail, labels visible
 * under 24px icons, the stored preference untouched; 840px and up the
 * drawer, collapsible to the rail (the toggle exists only there). Growing past 599px closes
 * an open modal drawer. matchMedia is stubbed with a width-only evaluator; the
 * CSS side of the same table is in styles/__tests__/appShellTokens.test.ts.
 *
 * Sabotage: drop `medium ||` from `railed` and the 600/839 rows fail; drop the
 * compact-window effect and the resize case keeps the dialog.
 */
{
let width = 1200;
const listeners = new Set<() => void>();
const widthMatches = (query: string): boolean => query.split(/\band\b/).map((s) => s.trim()).every((p) => {
  const m = p.match(/^\((min|max)-width:\s*(\d+)px\)$/);
  if (!m) return false;
  return m[1] === 'min' ? width >= Number(m[2]) : width <= Number(m[2]);
});
const resize = (w: number) => { width = w; act(() => { for (const l of listeners) l(); }); };

describe('Sidebar by window class (ADR 1350)', () => {
  beforeEach(() => {
    lockedId = null;
    phoneNav = true;
    vi.stubGlobal('matchMedia', (query: string) => ({
      get matches() { return widthMatches(query); },
      media: query,
      addEventListener: (_: string, l: () => void) => listeners.add(l),
      removeEventListener: (_: string, l: () => void) => listeners.delete(l),
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); listeners.clear(); localStorage.clear(); width = 1200; });

  const aside = () => screen.getByLabelText('Primary');
  const crmLabel = () => within(within(aside()).getByRole('link', { name: 'CRM' })).getByText('CRM');

  it.each([599, 600, 839, 840, 1200])('at %ipx with the drawer preferred', (w) => {
    width = w;
    localStorage.setItem('openwop.sidebar.collapsed', '0');
    mount();
    const rail = w >= 600 && w < 840;
    expect(aside().classList.contains('is-collapsed')).toBe(rail);
    expect(crmLabel().className).toBe(rail ? 'nav-rail-item-rail-label' : 'app-nav-label nav-rail-item-label');
    expect(screen.queryByRole('button', { name: 'Collapse navigation' }) !== null).toBe(w >= 840);
    // The stored preference is the person's choice for wide windows, never overwritten here.
    expect(localStorage.getItem('openwop.sidebar.collapsed')).toBe('0');
  });

  it.each([599, 600, 839, 840, 1200])('at %ipx with the rail preferred', (w) => {
    width = w;
    localStorage.setItem('openwop.sidebar.collapsed', '1');
    mount();
    // The compact drawer ignores the preference (its labels must show).
    expect(aside().classList.contains('is-collapsed')).toBe(w >= 600);
    expect(crmLabel().className).toBe(w >= 600 ? 'nav-rail-item-rail-label' : 'app-nav-label nav-rail-item-label');
    expect(screen.queryByRole('button', { name: 'Expand navigation' }) !== null).toBe(w >= 840);
  });

  it('draws destination icons at 24px in the rail, the drawer and the bar', () => {
    width = 599;
    mount();
    const quick = screen.getByRole('navigation', { name: 'Workspace quick access' });
    for (const svg of [
      within(aside()).getByRole('link', { name: 'CRM' }).querySelector('svg'),
      within(quick).getByRole('link', { name: 'CRM' }).querySelector('svg'),
      within(quick).getByRole('button', { name: 'More' }).querySelector('svg'),
    ]) expect(svg?.getAttribute('width')).toBe('24');
  });

  it('closes the modal drawer when the window grows past the compact class', () => {
    width = 599;
    mount();
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Workspace quick access' })).getByRole('button', { name: 'More' }));
    expect(screen.getByRole('dialog', { name: 'Primary' })).toBeTruthy();
    resize(700);
    expect(screen.queryByRole('dialog', { name: 'Primary' })).toBeNull();
    expect(aside().classList.contains('is-collapsed')).toBe(true);
  });
});
}
