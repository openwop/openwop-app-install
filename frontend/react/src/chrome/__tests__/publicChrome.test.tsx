/**
 * Issue 6288 (ADR 0630 note of 2026-11-27) — the feature-declared public chrome slot.
 *
 * Guards four claims:
 *   1. No two declarations claim the same path. "First match wins" would pick
 *      one silently. Declarations are compared only with EACH OTHER, never
 *      with the app's own routes: claiming `/sign/…` is the point of the slot.
 *   2. A matching declaration replaces the header's contents and the footer's,
 *      and the stock menu, primary nav and wordmark are gone. The skip link,
 *      `<main>`, both page-action slots and the legal row stay.
 *   3. The legal row is the brand-resolved privacy link, plus "Privacy
 *      choices" only where the brand links it to the built-in page's choice
 *      section (ADR 1153 D7).
 *   4. With no declaration the stock chrome is unchanged (the control).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { lazy } from 'react';
import { act, render, screen, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppFooter } from '../AppFooter.js';
import { brand } from '../../brand/brand.js';
import { hydrateBrandSingleton } from '../../brand/applyBrand.js';
import { publicChromeOverlaps, resolvePublicChrome, type PublicChrome } from '../publicChrome.js';

/** The host's capability-token pages plus adopter-style paths, as probe inputs. */
const PROBES = ['/sign/tok-1', '/shared/tok-2', '/f/form-3', '/review/guest-4', '/client/acme/portal', '/', '/pricing', '/p/about', '/blog'];

const tokenPages: PublicChrome = {
  match: (p) => /^\/(sign|shared|f)\//.test(p) || p.startsWith('/review/') || p.startsWith('/client/'),
};

describe('publicChrome declarations', () => {
  it('the shipped features declare no overlapping chrome', async () => {
    const { FRONTEND_FEATURES } = await import('../../features/registry.js');
    const declared = FRONTEND_FEATURES.flatMap((f) => f.publicChrome ?? []);
    expect(publicChromeOverlaps(declared, PROBES)).toEqual([]);
  });

  it('one declaration over the token pages and adopter paths is not an overlap', () => {
    expect(publicChromeOverlaps([tokenPages], PROBES)).toEqual([]);
  });

  it('two declarations that claim the same path are reported, path by path', () => {
    const forms: PublicChrome = { match: (p) => p.startsWith('/f/') };
    expect(publicChromeOverlaps([tokenPages, forms], PROBES)).toEqual(['/f/form-3']);
  });

  it('resolves the first match, and null where nothing matches', () => {
    const second: PublicChrome = { match: (p) => p.startsWith('/sign/') };
    expect(resolvePublicChrome([tokenPages, second], '/sign/tok-1')).toBe(tokenPages);
    expect(resolvePublicChrome([second, tokenPages], '/sign/tok-1')).toBe(second);
    expect(resolvePublicChrome([tokenPages], '/pricing')).toBeNull();
  });
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const headerModule = Promise.resolve({ default: () => <p>Firm header</p> });
const footerModule = Promise.resolve({ default: () => <p>Firm footer</p> });
const declared: PublicChrome = {
  match: tokenPages.match,
  Header: lazy(() => headerModule),
  Footer: lazy(() => footerModule),
};

async function renderShell(chrome: PublicChrome | null): Promise<void> {
  vi.resetModules(); // the nav list is memoised per module graph
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    if (String(input).endsWith('/public/host-site/pages')) return Promise.resolve(json(200, { pages: [{ slug: 'about', title: 'About us', nav: { group: 'company' } }] }));
    return Promise.resolve(json(404, { error: 'not_found' }));
  }));
  const { PublicShell, PublicHeaderActions, PublicMenuActions } = await import('../PublicShell.js');
  render(
    <MemoryRouter initialEntries={['/sign/tok-1']}>
      <PublicShell chrome={chrome}>
        <div>signing page</div>
        <PublicHeaderActions><button type="button">Download</button></PublicHeaderActions>
        <PublicMenuActions><button type="button">Report</button></PublicMenuActions>
      </PublicShell>
    </MemoryRouter>,
  );
  // Await the lazy modules so a case cannot pass on a still-pending chunk.
  await act(async () => { await headerModule; await footerModule; });
}

describe('PublicShell with a declared chrome', () => {
  it('replaces the header contents and drops the menu, primary nav and wordmark', async () => {
    await renderShell(declared);
    const header = screen.getByRole('banner');
    expect(within(header).getByText('Firm header')).toBeTruthy();
    expect(within(header).queryByRole('button', { name: 'Menu' })).toBeNull();
    expect(within(header).queryByRole('navigation')).toBeNull();
    expect(header.querySelector('.public-shell-brand, a[href="/"]')).toBeNull();
    // The page still owns its actions: both slots stay mounted in the header.
    expect(within(header).getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(within(header).getByRole('button', { name: 'Report' })).toBeTruthy();
  });

  it('replaces the footer contents, keeps the legal row, and keeps the skip link and main', async () => {
    await renderShell(declared);
    const footer = screen.getByRole('contentinfo');
    expect(within(footer).getByText('Firm footer')).toBeTruthy();
    expect(within(footer).queryByRole('link', { name: 'About us' })).toBeNull();
    const legal = within(footer).getByRole('navigation', { name: 'Legal' });
    expect(within(legal).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['/privacy']);
    expect(screen.getByRole('link', { name: 'Skip to content' }).getAttribute('href')).toBe('#public-main');
    expect(within(screen.getByRole('main')).getByText('signing page')).toBeTruthy();
  });

  it('with no declaration, the stock header and footer render (the control)', async () => {
    await renderShell(null);
    const header = screen.getByRole('banner');
    expect(within(header).getByRole('button', { name: 'Menu' })).toBeTruthy();
    expect(within(header).queryByText('Firm header')).toBeNull();
    const footer = screen.getByRole('contentinfo');
    expect(await within(footer).findByRole('link', { name: 'About us' })).toBeTruthy();
    expect(within(footer).queryByRole('navigation', { name: 'Legal' })).toBeNull();
  });
});

describe('PublicLegalRow', () => {
  async function legalHrefs(props: { privacyHref?: string; consentFooter?: 'panel' | 'link' }): Promise<string[]> {
    const { PublicLegalRow } = await import('../PublicShell.js');
    render(<MemoryRouter><PublicLegalRow {...props} /></MemoryRouter>);
    return within(screen.getByRole('navigation', { name: 'Legal' })).getAllByRole('link').map((a) => a.getAttribute('href') ?? '');
  }

  it('follows a brand privacy URL', async () => {
    expect(await legalHrefs({ privacyHref: '/p/privacy-policy', consentFooter: 'panel' })).toEqual(['/p/privacy-policy']);
  });

  it('adds "Privacy choices" when the brand links the footer to the built-in page', async () => {
    expect(await legalHrefs({ privacyHref: '/privacy', consentFooter: 'link' })).toEqual(['/privacy', '/privacy#privacy-choices']);
    expect(screen.getByRole('link', { name: 'Privacy choices' })).toBeTruthy();
  });

  it('never links "Privacy choices" to a policy page that cannot change the choice', async () => {
    expect(await legalHrefs({ privacyHref: '/p/privacy-policy', consentFooter: 'link' })).toEqual(['/p/privacy-policy']);
  });
});

// ADR 1107 D4 — red when the app's footer reads the public site's line again, or shows a
// separator with nothing before it.
describe('the signed-in app footer', () => {
  it('shows the app line and never the public site line; a stored empty line clears it', () => {
    const before = { footerText: brand.footerText, appFooterText: brand.appFooterText };
    const text = () => { cleanup(); render(<MemoryRouter><AppFooter /></MemoryRouter>); return screen.getByRole('contentinfo').textContent; };
    try {
      hydrateBrandSingleton({ footerText: 'Design studio in Portland', appFooterText: '' });
      expect(text()).toBe('Privacy');
      hydrateBrandSingleton({ appFooterText: 'Harbor Lane Studio' });
      expect(text()).toBe('Harbor Lane Studio · Privacy');
      hydrateBrandSingleton({ appFooterText: '' });
      expect(text()).toBe('Privacy');
    } finally { Object.assign(brand, before); }
  });
});
