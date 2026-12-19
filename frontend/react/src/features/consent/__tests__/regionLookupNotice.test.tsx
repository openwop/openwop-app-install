/**
 * unique-kill: frontend/react/src/features/consent/ConsentPage.tsx — the region-lookup sentence swapped or shown when the server does not say, or heat maps dropped from the consent wording
 *
 * Campaign Studio PLT-10 — the consent settings page says whether the server is
 * told a visitor's country, and the visitor banner names heat maps under analytics.
 *
 * Decisions (user, 2026-12-18): the region lookup stays off, so everyone is asked,
 * and the page must say so; heat maps stay under the analytics consent, and the
 * banner must name them.
 *
 * Sabotages (each run, each red): the off and on sentences swapped reds 1 and 2;
 * the notice shown when the server does not say reds 3; the client passing an
 * unknown value through reds 3; the heat map wording removed from a locale reds 4.
 * Case 4 reads the locale tables directly: it pins the words, not the banner's render.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import '../../../i18n/index.js';
import { messages as siteEn } from '../../site/i18n/en.js';
import { messages as siteEs } from '../../site/i18n/es.js';
import { messages as siteFr } from '../../site/i18n/fr.js';
import { messages as sitePt } from '../../site/i18n/pt-BR.js';

const fetchMock = vi.fn<typeof fetch>();
let canManage = true;
vi.mock('../consentClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listDsarRequests: vi.fn(async () => []),
  listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
  getAccess: vi.fn(async () => ({ canManage })),
  listRecords: vi.fn(async () => []),
}));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => ({ enabled: true, locked: false, loading: false, status: 'on' as const, isBeta: false, variant: null, entitled: true, resolutionFailed: false }),
}));

import { ConsentPage } from '../ConsentPage.js';

const policyAnswer = (extra: Record<string, unknown>): void => {
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ policy: { tenantId: 't', regulatedRegions: ['BR'], defaultMode: 'opt-in' }, ...extra }), { status: 200, headers: { 'content-type': 'application/json' } }));
};
beforeEach(() => { fetchMock.mockReset(); canManage = true; vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('PLT-10 — region lookup notice', () => {
  it('1. off: the page says every visitor is asked, whatever the list says', async () => {
    policyAnswer({ regionLookup: 'off' });
    render(<ConsentPage />);
    const note = await screen.findByTestId('region-lookup');
    expect(note.textContent).toBe('This server is not told which country a visitor is in, so every visitor is asked to opt in, whatever this list says.');
  });

  it('2. on: the page says the regions are applied; a reader who cannot manage sees it too', async () => {
    canManage = false;
    policyAnswer({ regionLookup: 'on' });
    render(<ConsentPage />);
    const note = await screen.findByTestId('region-lookup');
    expect(note.textContent).toContain('This server is told each visitor’s country.');
  });

  it('3. a server that does not say, or says something unknown, shows no notice', async () => {
    for (const extra of [{}, { regionLookup: 'maybe' }, { regionLookup: true }]) {
      policyAnswer(extra);
      render(<ConsentPage />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await screen.findByText(/A visitor whose region is unknown is also asked/);
      expect(screen.queryByTestId('region-lookup')).toBeNull();
      cleanup(); fetchMock.mockClear();
    }
  });
});

describe('PLT-10 — the banner names heat maps under analytics', () => {
  it('4. every consent body in every locale says where people click and how far they scroll', () => {
    const words: Array<[Record<string, string>, RegExp]> = [
      [siteEn as unknown as Record<string, string>, /where people click and how far they scroll/],
      [siteEs as unknown as Record<string, string>, /dónde se hace clic y hasta dónde se desplaza/],
      [siteFr as unknown as Record<string, string>, /où les visiteurs cliquent et jusqu’où ils font défiler/],
      [sitePt as unknown as Record<string, string>, /onde as pessoas clicam e até onde rolam/],
    ];
    for (const [table, re] of words) for (const key of ['consentBody', 'consentBodyChange', 'consentBodyOptOut']) expect(table[key], key).toMatch(re);
  });
});
