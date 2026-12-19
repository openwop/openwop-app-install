/**
 * ADR 1243 D7 — a site that sells nothing can drop the Pricing link
 * (`VITE_BRAND_PRICING_NAV=off`), and every other install keeps it. The ON arm
 * (the default) is asserted in PublicShell.adopterNav.test.tsx; this file holds the
 * OFF arm plus the flag's parser, because the nav list is fetched once per module.
 *
 * Sabotage-witnessed: making the `/pricing` entry unconditional again (or keeping
 * `e.to === '/pricing'` in the primary list some other way) reds the OFF arm; making
 * `pricingNav()` default to off reds the parser case and the adopterNav test.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { pricingNav } from '../../brand/defaults.js';

vi.mock('../../brand/brand.js', async (orig) => {
  const real = await orig<typeof import('../../brand/brand.js')>();
  return { ...real, brand: { ...real.brand, pricingNav: false } };
});

import { PublicShell } from '../PublicShell.js';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('VITE_BRAND_PRICING_NAV (ADR 1243 D7)', () => {
  it('reads off/false/0 as off and anything else, unset included, as on', () => {
    for (const v of ['off', 'OFF', ' false ', '0']) expect(pricingNav(v), v).toBe(false);
    for (const v of [undefined, '', 'on', 'true', '1', 'yes']) expect(pricingNav(v), String(v)).toBe(true);
  });

  it('with the flag off, neither the menu nor the primary nav links to /pricing', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input).endsWith('/public/host-site/pages')) {
        return Promise.resolve(json(200, { pages: [{ slug: 'about', title: 'About Us', nav: { group: 'company', primary: true } }] }));
      }
      return Promise.resolve(json(404, { error: 'not_found' }));
    }));
    render(<MemoryRouter><PublicShell><div>body</div></PublicShell></MemoryRouter>);
    const btn = screen.getByRole('button', { name: 'Menu' });
    fireEvent.click(btn);
    const panel = document.getElementById(btn.getAttribute('aria-controls')!)!;
    expect(await within(panel).findByRole('link', { name: 'About Us' })).toBeTruthy();
    expect(within(panel).queryByRole('link', { name: 'Pricing' })).toBeNull();
    const primary = screen.getByRole('navigation', { name: 'Primary' });
    expect(within(primary).getByRole('link', { name: 'About Us' })).toBeTruthy();
    expect(within(primary).queryByRole('link', { name: 'Pricing' })).toBeNull();
    expect(document.querySelector('a[href="/pricing"]')).toBeNull();
  });
});
