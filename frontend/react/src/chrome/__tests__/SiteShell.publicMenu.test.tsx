/**
 * ADR 1213 D1 + D3 — the site tier renders the SAME header and footer as the
 * public shell. (Before: `SiteShell` drew its own header with the theme toggle
 * and language select loose in the bar, no grouped menu unless
 * `VITE_BRAND_SITE_PUBLIC_MENU` added one without its utilities row, and no
 * footer.)
 *
 * Claims:
 *  1. Grouped site: the header carries the grouped (mega) menu first in its
 *     actions, the menu's closing row holds theme and language, and NEITHER
 *     appears anywhere else on the page. The product strip is the nav slot and
 *     marks the current page. The grouped footer renders. The only reads are the
 *     public, session-free nav endpoints.
 *  2. Ungrouped site: the plain menu still renders, with its utilities row, so
 *     theme and language keep their one home.
 *  3. Signed-out visitor: the shell, the menu and sign-in render.
 *  4. Same header as `PublicShell`: both mount `.public-shell-header__inner`
 *     with the same action order (menu, page actions, sign-in).
 *  5. The retired build key stays a KNOWN variable, so a build that still sets
 *     it (or copies `.env.production.example`) is not refused.
 *
 * Sabotage that turns it red: theme or language put back in the site bar (1);
 * the utilities row made optional again (1, 2); the footer dropped from
 * `SiteShell` (1); the key removed from the brand registry (5).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ComponentType } from 'react';
import { KNOWN_BRAND_ENV_VARS } from '../../brand/defaults.js';

const Icon: ComponentType<{ size?: number }> = () => <svg aria-hidden="true" />;
const items = [{ to: '/app/projects', label: 'Projects', icon: Icon, hint: '' }];

const authState = vi.hoisted(() => ({ signedIn: true }));
vi.mock('../navConfig/NavConfigProvider.js', () => ({
  useResolvedNav: () => ({ workspace: [], admin: [], site: [{ id: 'Acme', label: 'Acme', items }] }),
}));
vi.mock('../../brand/BrandProvider.js', () => ({
  useBrand: () => ({ productName: 'Acme', logoSrc: '/mark.svg', markSrcDark: '', footerText: '' }),
}));
vi.mock('../../brand/BrandLogo.js', () => ({ BrandLogo: () => <svg aria-hidden="true" /> }));
vi.mock('../../auth/SignInButton.js', () => ({
  SignInButton: () => <button type="button">{authState.signedIn ? 'Account' : 'Sign in'}</button>,
}));
vi.mock('../../ui/ThemeToggle.js', () => ({ ThemeToggle: () => <button type="button">Theme</button> }));
vi.mock('../../i18n/LanguageSwitcher.js', () => ({ LanguageSwitcher: () => <select aria-label="Language" /> }));

const GROUPED = [
  { slug: 'for-agencies', title: 'For agencies', nav: { group: 'audience', label: 'Agencies', order: 10 } },
  { slug: 'about', title: 'About us', nav: { group: 'company', label: 'About', order: 10 } },
  { slug: 'terms', title: 'Terms', nav: { group: 'legal', label: 'Terms', order: 10 } },
];
const UNGROUPED = [{ slug: 'about', title: 'About us' }];

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Answer the public nav reads only; record every URL asked for. */
function stubPublicNav(pages: unknown[]): string[] {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    const u = String(input);
    urls.push(u);
    if (u.endsWith('/public/host-site/pages')) return Promise.resolve(json(200, { pages }));
    if (u.includes('/public/host-site/blog')) return Promise.resolve(json(200, { posts: [] }));
    return Promise.resolve(json(404, { error: 'not_found' }));
  }));
  return urls;
}

/** Fresh modules per case: the nav reads are cached once per page load. */
async function mount(shell: 'site' | 'public' | 'fill' = 'site'): Promise<HTMLElement> {
  vi.resetModules();
  const { SiteShell } = await import('../SiteShell.js');
  const { PublicShell } = await import('../PublicShell.js');
  const { container } = render(
    <MemoryRouter initialEntries={['/app/projects']}>
      {shell === 'public' ? <PublicShell><p>Desk</p></PublicShell> : <SiteShell fill={shell === 'fill'}><p>Desk</p></SiteShell>}
    </MemoryRouter>,
  );
  for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return container;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); authState.signedIn = true; });

describe('SiteShell renders the one site header and footer (ADR 1213)', () => {
  it('grouped: the mega menu leads, theme and language live only in its closing row, the strip is the nav, the footer renders', async () => {
    const urls = stubPublicNav(GROUPED);
    const container = await mount();
    const btn = await screen.findByRole('button', { name: 'Menu' });
    const actions = container.querySelector('.public-shell-actions')!;
    // The menu renders at once; it turns grouped (mega) when the nav read lands.
    await waitFor(() => expect(actions.firstElementChild?.classList.contains('public-menu--mega')).toBe(true));
    fireEvent.click(btn);
    const panel = document.getElementById(btn.getAttribute('aria-controls')!)!;
    expect(Array.from(panel.querySelectorAll('.public-menu__heading')).map((h) => h.textContent)).toEqual(['Product', 'Who it’s for', 'Company']); // Legal (Terms) stays out of the menu
    const utilities = panel.querySelector('.public-menu__utilities') as HTMLElement;
    expect(within(utilities).getByRole('button', { name: 'Theme' })).toBeTruthy();
    expect(within(utilities).getByRole('combobox', { name: 'Language' })).toBeTruthy();
    // One home: no second theme toggle or language select anywhere on the page.
    expect(screen.getAllByRole('button', { name: 'Theme' })).toHaveLength(1);
    expect(screen.getAllByRole('combobox', { name: 'Language' })).toHaveLength(1);
    // The product strip fills the nav slot and marks where you are.
    const strip = container.querySelector('.site-nav--desktop') as HTMLElement;
    expect(within(strip).getByRole('link', { name: 'Projects' }).getAttribute('aria-current')).toBe('page');
    // The grouped footer, Legal column included.
    const footer = container.querySelector('footer.app-footer--grouped') as HTMLElement;
    expect(footer).toBeTruthy();
    expect(within(footer).getByRole('link', { name: 'Terms' })).toBeTruthy();
    // Only session-free reads: the public nav, and the capabilities document the
    // header's demo-chrome probe reads (cached app-wide).
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((u) => !(/\/host\/openwop-app\/public\/host-site\//.test(u) || /\/\.well-known\/openwop/.test(u)))).toEqual([]);
    expect(urls.some((u) => u.endsWith('/public/host-site/pages'))).toBe(true);
  });

  it('ungrouped: the plain menu still renders, with theme and language in it', async () => {
    stubPublicNav(UNGROUPED);
    const container = await mount();
    const btn = await screen.findByRole('button', { name: 'Menu' });
    expect(container.querySelector('.public-menu--mega')).toBeNull();
    fireEvent.click(btn);
    const panel = document.getElementById(btn.getAttribute('aria-controls')!)!;
    expect(within(panel).getByRole('button', { name: 'Theme' })).toBeTruthy();
    expect(within(panel).getByRole('combobox', { name: 'Language' })).toBeTruthy();
  });

  it('signed-out visitor: the shell, the menu and sign-in render', async () => {
    authState.signedIn = false;
    stubPublicNav(GROUPED);
    const container = await mount();
    expect(screen.getByText('Desk')).toBeTruthy();
    expect(within(container.querySelector<HTMLElement>('.public-shell-header .public-shell-signin')!).getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Menu' })).toBeTruthy();
  });

  it('is the same header as PublicShell: same inner frame, same action order', async () => {
    const order = (c: HTMLElement): string[] => Array.from(c.querySelector('.public-shell-header__inner .public-shell-actions')!.children)
      .map((el) => el.className.split(' ')[0]!);
    stubPublicNav(GROUPED);
    const site = order(await mount('site'));
    cleanup();
    stubPublicNav(GROUPED);
    const pub = order(await mount('public'));
    expect(site).toEqual(pub);
    expect(site).toContain('public-menu');
    expect(site[site.length - 1]).toBe('public-shell-signin');
  });
});

describe('a full-height site route (ADR 1213 D4)', () => {
  it('fill: the shell is the viewport frame, the header stays, and no footer renders', async () => {
    stubPublicNav(GROUPED);
    const container = await mount('fill');
    expect(container.querySelector('.site-shell')?.classList.contains('site-shell--fill')).toBe(true);
    expect(await screen.findByRole('button', { name: 'Menu' })).toBeTruthy();
    expect(container.querySelector('footer')).toBeNull();
  });
});

describe('the retired VITE_BRAND_SITE_PUBLIC_MENU stays a known variable', () => {
  it('a build that still sets it is not refused (vite.config aborts on unknown VITE_BRAND_* names)', () => {
    expect(KNOWN_BRAND_ENV_VARS).toContain('VITE_BRAND_SITE_PUBLIC_MENU');
  });
});
