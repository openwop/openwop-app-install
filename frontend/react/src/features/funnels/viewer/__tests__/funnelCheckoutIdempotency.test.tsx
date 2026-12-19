/**
 * unique-kill: frontend/react/src/features/funnels/viewer/FunnelOfferPanel.tsx — a funnel checkout sent with no idempotency key, a new key per submit, or one key reused for a changed cart
 *
 * Campaign Studio COM-02 — a funnel checkout cannot open two orders for one cart.
 *
 * The server returns the SAME order for a repeated `Idempotency-Key`, whatever the
 * body says. So the key belongs to the cart: a retry of the same cart repeats it,
 * and a changed cart or buyer gets a new one.
 *
 * Sabotages (each run, each red): no key sent reds 1; a new key on every submit
 * reds 1; one key for the whole page (a changed cart reusing it) reds 2; the
 * in-progress refusal shown as "payment failed" reds 3; the buyer's address
 * compared case-sensitively reds 2; the busy button AND the in-flight guard both
 * removed reds 4 (either one alone keeps it green here: the test page re-renders
 * between two clicks, so the guard's own case, a second click before the re-render,
 * is not witnessed).
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { config } from '../../../../client/config.js';
import { FunnelViewerPage } from '../FunnelViewerPage.js';
import { checkoutKeyFor } from '../FunnelOfferPanel.js';

const PUBLIC = `${config.baseUrl}/host/openwop-app/public/org%3A1`;
const STORE = `${config.baseUrl}/host/openwop-app/public-store/org%3A1`;
const json = (b: unknown, status = 200): Response => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
const step = { ix: 0, stepId: 'c', kind: 'checkout', pageSlug: 'pc', offer: { productIds: ['main', 'alt'], bumpProductIds: ['bump'] }, formContext: { funnelId: 'fun:1', stepId: 'c' } };
const product = (productId: string, name: string, price: number) => json({ product: { productId, name, price, currency: 'USD' } });

let keys: string[] = [];
let checkout: () => Response | Promise<Response>;
beforeEach(() => {
  keys = [];
  checkout = () => json({ error: 'payment_failed', details: {} }, 502);
  try { window.sessionStorage.clear(); } catch { /* ignore */ }
  window.history.replaceState(null, '', '/');
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url); const method = init?.method ?? 'GET';
    if (method === 'POST' && u === `${STORE}/checkout`) { keys.push(new Headers(init?.headers).get('idempotency-key') ?? ''); return checkout(); }
    if (u === `${PUBLIC}/funnels/launch`) return json({ funnel: { slug: 'launch', name: 'Launch' }, stepCount: 2, step });
    if (u === `${PUBLIC}/pages/pc`) return json({ slug: 's', title: 'Get it', sections: [{ sectionId: 'x', type: 'richText', data: { text: 'Get it' } }], updatedAt: '', seo: {} });
    if (u === `${STORE}/products/main`) return product('main', 'Course', 100);
    if (u === `${STORE}/products/alt`) return product('alt', 'Course lite', 80);
    if (u === `${STORE}/products/bump`) return product('bump', 'Workbook', 15);
    return new Response('{}', { status: 404 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = async (): Promise<void> => {
  render(<MemoryRouter initialEntries={['/fn/org:1/launch']}><FunnelViewerPage orgId="org:1" slug="launch" /></MemoryRouter>);
  await screen.findByText('Course lite');
  fireEvent.change(screen.getByRole('textbox', { name: /Email/ }), { target: { value: 'a@b.test' } });
};
const pay = async (n: number): Promise<void> => {
  fireEvent.click(screen.getByRole('button', { name: 'Continue to payment' }));
  await waitFor(() => expect(keys).toHaveLength(n));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Continue to payment' }) as HTMLButtonElement).disabled).toBe(false));
};

describe('COM-02 — funnel checkout idempotency', () => {
  it('1. a retry of the same cart repeats one key', async () => {
    await open();
    await pay(1);
    await pay(2);
    expect(keys[0]).toMatch(/^[\w-]{8,}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it('2. a different product, add-on or buyer gets a new key, and going back to a cart does not revive its old key', async () => {
    await open();
    await pay(1);
    fireEvent.click(screen.getByRole('radio', { name: /Course lite/ }));
    await pay(2);
    fireEvent.click(screen.getByRole('checkbox', { name: /Workbook/ }));
    await pay(3);
    fireEvent.change(screen.getByRole('textbox', { name: /Email/ }), { target: { value: 'other@b.test' } });
    await pay(4);
    expect(new Set(keys).size).toBe(4);
    // The same buyer written differently is the same cart.
    fireEvent.change(screen.getByRole('textbox', { name: /Email/ }), { target: { value: '  OTHER@b.test ' } });
    await pay(5);
    expect(keys[4]).toBe(keys[3]);
  });

  it('3. "already being placed" is said as that, not as a failed payment', async () => {
    checkout = () => json({ error: 'idempotency_key_conflict', details: { code: 'order_in_progress' } }, 409);
    await open();
    await pay(1);
    expect(screen.getByText('Your order is already being placed. Wait a moment, then try again if nothing happens.')).toBeTruthy();
  });

  it('4. two clicks before the first answer send one request', async () => {
    let release: (r: Response) => void = () => {};
    checkout = () => new Promise<Response>((resolve) => { release = resolve; });
    await open();
    const button = screen.getByRole('button', { name: 'Continue to payment' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(keys.length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 30));
    expect(keys).toHaveLength(1);
    release(json({ orderId: 'o1', mode: 'demo' }, 201));
    expect(await screen.findByText(/no payment was taken/)).toBeTruthy();
  });

  it('5. checkoutKeyFor keeps a key only for the same cart', () => {
    const a = checkoutKeyFor(null, 'cart-a');
    expect(checkoutKeyFor(a, 'cart-a')).toBe(a);
    const b = checkoutKeyFor(a, 'cart-b');
    expect(b.key).not.toBe(a.key);
    expect(checkoutKeyFor(b, 'cart-a').key).not.toBe(a.key);
  });
});
