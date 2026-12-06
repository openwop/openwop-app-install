/**
 * ADR 0641 site shell — the phone rail (#4031, KickTodo public/first-use UX).
 * The five repeat-use destinations render in PRODUCT order (`MOBILE_PRIMARY_PATHS`,
 * not manifest order); every other site route lives in the More disclosure, which
 * moves focus into the panel, traps Tab/Shift+Tab between the toggle and the panel,
 * locks body scroll while open, and on Escape closes, restores scroll and returns
 * focus to More. More reads active when the current route lives in its panel.
 *
 * Sabotage that turns it red: reorder MOBILE_PRIMARY_PATHS; break either wrap of the
 * focus trap; skip the initial focus; leave body overflow hidden on close; drop the
 * focus return on Escape; mark More active only while open.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ComponentType } from 'react';

const Icon: ComponentType<{ size?: number }> = () => <svg aria-hidden="true" />;
const items = [
  { to: '/today', label: 'Today', icon: Icon, hint: '' },
  { to: '/plan', label: 'Plan', icon: Icon, hint: '' },
  { to: '/discover', label: 'Discover', icon: Icon, hint: '' },
  { to: '/progress', label: 'Progress', icon: Icon, hint: '' },
  { to: '/circles', label: 'Circles', icon: Icon, hint: '' },
  { to: '/leaderboard', label: 'Leaderboard', icon: Icon, hint: '' },
  { to: '/guide', label: 'Guide', icon: Icon, hint: '' },
];

vi.mock('../navConfig/NavConfigProvider.js', () => ({
  useResolvedNav: () => ({ workspace: [], admin: [], site: [{ id: 'Acme', label: 'Acme', items }] }),
}));
vi.mock('../../brand/BrandProvider.js', () => ({
  useBrand: () => ({ productName: 'Acme', logoSrc: '/mark.svg', markSrcDark: '', footerText: '' }),
}));
vi.mock('../../brand/BrandLogo.js', () => ({ BrandLogo: () => <svg aria-hidden="true" /> }));
// The shared site header and footer (ADR 1213) are covered by
// SiteShell.publicMenu.test.tsx; here the header is just the frame for the nav slot.
vi.mock('../PublicShell.js', () => ({
  SiteHeader: ({ nav }: { nav?: import('react').ReactNode }) => <div className="public-shell-header__inner">{nav}</div>,
  SiteFooter: () => null,
}));

const { SiteShell } = await import('../SiteShell.js');

// Reset the scroll lock even when a case fails mid-way, so it cannot leak.
afterEach(() => { cleanup(); document.body.style.overflow = ''; });

describe('SiteShell mobile navigation', () => {
  it('keeps the five repeat-use destinations in product order and moves the rest into More', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/today']}>
        <SiteShell><p>Page</p></SiteShell>
      </MemoryRouter>,
    );

    const primary = container.querySelector('.site-mobile-nav__primary');
    expect(primary).toBeTruthy();
    expect(Array.from(primary?.querySelectorAll('a') ?? []).map((link) => link.getAttribute('href')))
      .toEqual(['/today', '/discover', '/plan', '/progress', '/guide']);
    expect(primary?.querySelector('a[href="/today"]')?.getAttribute('aria-current')).toBe('page');

    const more = screen.getByRole('button', { name: 'More' });
    fireEvent.click(more);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(document.body.style.overflow).toBe('hidden');
    const panel = container.querySelector('.site-mobile-nav__panel');
    expect(Array.from(panel?.querySelectorAll('a') ?? []).map((link) => link.getAttribute('href')))
      .toEqual(['/circles', '/leaderboard']);
    const firstPanelLink = panel?.querySelector<HTMLElement>('a');
    // ADR 1213 D2 — the language select left this panel for the header menu.
    expect(panel?.querySelector('select')).toBeNull();
    const lastPanelLink = Array.from(panel?.querySelectorAll<HTMLElement>('a') ?? []).at(-1);
    expect(document.activeElement).toBe(firstPanelLink);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(more);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(lastPanelLink);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(more);
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(firstPanelLink);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(container.querySelector('.site-mobile-nav__panel')).toBeNull();
    expect(document.body.style.overflow).toBe('');
    expect(document.activeElement).toBe(more);
    expect(screen.getByText('Today page')).toBeTruthy();
  });

  it('marks More active when the current destination lives in its disclosure', () => {
    render(
      <MemoryRouter initialEntries={['/circles']}>
        <SiteShell><p>Page</p></SiteShell>
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'More' }).classList.contains('is-active')).toBe(true);
  });
});
