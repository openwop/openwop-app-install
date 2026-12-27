/**
 * The storefront checkout says which visit bought (visitor key, campaign tags), so a
 * paid order can be credited, and says nothing when the visitor has not allowed
 * analytics. Red when the checkout body drops the source, sends it without consent, or
 * the store stops offering the choice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o?.name ? `${k}:${String(o.name)}` : k) }) }));
vi.mock('../../../i18n/useFormat.js', () => ({ useFormat: () => ({ date: (d: string) => d, currency: (n: number) => String(n) }) }));

// BEH-01 (ADR 1288) — which page key the page measures under, read through the hook.
const heatCalls = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('../../site/usePublicHeat.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePublicHeat: (...a: unknown[]) => { heatCalls.calls.push(a); },
}));

import { StorefrontPage } from '../StorefrontPage.js';
import { __resetVisitorConsentForTests, loadPosture, recordChoice } from '../../site/visitorConsent.js';
import { __resetVisitorSignalForTests } from '../../site/visitorSignal.js';

const ORG = 'org-src';
const PRODUCT = { productId: 'prod:a', type: 'digital', name: 'Guide', price: 20, currency: 'USD', imageAssetTokens: [], variants: [], categories: [], tags: [] };
let sent: Record<string, unknown> | null = null;

function stub(): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const json = (b: unknown, status = 200): Response => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/posture')) return json({ regime: 'opt-in' });
    if (url.includes('/public-consent/')) return json({ ok: true, subjectToken: 'tok-1' }, 201);
    if (url.endsWith('/checkout')) { sent = JSON.parse(String(init?.body)) as Record<string, unknown>; return json({ orderId: 'ord:1', mode: 'demo', charge: 20, currency: 'USD' }, 201); }
    return json({ products: [PRODUCT], store: { name: 'Shop' } });
  }));
}
async function buy(): Promise<Record<string, unknown>> {
  fireEvent.click(await screen.findByRole('button', { name: 'addOne:Guide' }));
  fireEvent.click(screen.getByRole('button', { name: 'checkout' }));
  fireEvent.change(screen.getByLabelText(/fieldEmail/), { target: { value: 'a@b.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'placeOrder' }));
  await waitFor(() => expect(sent).not.toBeNull());
  return sent!;
}

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); sent = null;
  __resetVisitorConsentForTests(); __resetVisitorSignalForTests(); stub();
  window.history.replaceState(null, '', `/store/${ORG}?utm_source=news&utm_campaign=aug`);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('storefront checkout source', () => {
  it('sends the visitor key, token and campaign once the visitor accepts', async () => {
    render(<StorefrontPage orgId={ORG} />);
    await act(async () => { await loadPosture(ORG); });
    expect(await screen.findByRole('region'), 'the store offers the choice').toBeTruthy();
    await act(async () => { await recordChoice(ORG, true); });
    expect(await buy()).toMatchObject({
      visitorKey: expect.stringMatching(/^vk-/), consentToken: 'tok-1', utm: { source: 'news', campaign: 'aug' },
    });
  });

  it('sends no key and no source without consent, and the order still goes through', async () => {
    render(<StorefrontPage orgId={ORG} />);
    await act(async () => { await loadPosture(ORG); });
    const body = await buy();
    expect(body.lines).toEqual([{ productId: 'prod:a', quantity: 1 }]);
    for (const k of ['visitorKey', 'consentToken', 'utm', 'referrer']) expect(body).not.toHaveProperty(k);
  });
});

describe('BEH-01 — the store measures its clicks', () => {
  it('under `/store` once its products have loaded', async () => {
    heatCalls.calls.length = 0;
    render(<StorefrontPage orgId={ORG} />);
    expect(heatCalls.calls[0]).toEqual([ORG, null]);
    await screen.findByRole('button', { name: 'addOne:Guide' });
    expect(heatCalls.calls.at(-1)).toEqual([ORG, '/store']);
  });
});

