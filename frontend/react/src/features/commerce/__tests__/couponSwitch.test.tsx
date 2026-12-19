/**
 * unique-kill: frontend/react/src/features/commerce/CommercePage.tsx — a coupon switch sending the current state, off shown by colour only, or a code clash shown as a generic failure
 *
 * Campaign Studio COM-01 (part) — switch a coupon off and on from the pricing tab.
 *
 * Sabotages (each run, each red): "off" shown by colour only (no word) reds 1; the
 * button sending the current state instead of the opposite reds 1 and 2; the row
 * not updated from the answer reds 1; a 409 reported as a generic failure reds 3.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '../../../i18n/index.js';
import type * as Client from '../commerceClient.js';

const api = vi.hoisted(() => ({
  listCoupons: vi.fn<typeof Client.listCoupons>(), listPriceLists: vi.fn<typeof Client.listPriceLists>(),
  listProductsPage: vi.fn(), setCouponActive: vi.fn<typeof Client.setCouponActive>(),
}));
vi.mock('../commerceClient.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), ...api }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../../ui/toast.js', () => ({ toast: toasts }));

const { PricingTab } = await import('../CommercePage.js');
const { CommerceApiError } = await import('../commerceClient.js');

const ON: Client.Coupon = { couponId: 'cpn:1', code: 'SPRING10', type: 'percentage', value: 10, active: true };
const OFF: Client.Coupon = { couponId: 'cpn:2', code: 'OLD5', type: 'percentage', value: 5, active: false };
const rowOf = (code: string): HTMLElement => screen.getAllByTestId('coupon-row').find((r) => (r.textContent ?? '').includes(code))!;

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  toasts.success.mockReset(); toasts.error.mockReset();
  api.listPriceLists.mockResolvedValue([]);
  api.listProductsPage.mockResolvedValue({ products: [], nextCursor: null });
  api.listCoupons.mockResolvedValue([ON, OFF]);
});
afterEach(cleanup);

describe('COM-01 — coupon switch', () => {
  it('1. an active coupon is switched off, and the row then says "off" in words', async () => {
    api.setCouponActive.mockResolvedValue({ ...ON, active: false });
    render(<PricingTab orgId="o1" />);
    await screen.findByText(/SPRING10/);
    expect(rowOf('SPRING10').textContent).not.toMatch(/· off/);
    expect(rowOf('OLD5').textContent).toMatch(/· off/);
    fireEvent.click(screen.getByRole('button', { name: 'Switch off coupon SPRING10' }));
    await waitFor(() => expect(api.setCouponActive).toHaveBeenCalledWith('o1', 'cpn:1', false));
    await waitFor(() => expect(rowOf('SPRING10').textContent).toMatch(/· off/));
    expect(within(rowOf('SPRING10')).getByRole('button', { name: 'Switch on coupon SPRING10' })).toBeTruthy();
    expect(toasts.success).toHaveBeenCalledWith('SPRING10 is off. It no longer works for new orders.');
  });

  it('2. an off coupon is switched back on', async () => {
    api.setCouponActive.mockResolvedValue({ ...OFF, active: true });
    render(<PricingTab orgId="o1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on coupon OLD5' }));
    await waitFor(() => expect(api.setCouponActive).toHaveBeenCalledWith('o1', 'cpn:2', true));
    await waitFor(() => expect(rowOf('OLD5').textContent).not.toMatch(/· off/));
  });

  it('3. a code already in use says so, and the coupon stays off', async () => {
    api.setCouponActive.mockImplementation(async () => { throw new CommerceApiError('conflict', 'validation_error', { reason: 'code_in_use' }, 409); });
    render(<PricingTab orgId="o1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Switch on coupon OLD5' }));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('Another active coupon already uses the code OLD5. Switch that one off first.'));
    expect(rowOf('OLD5').textContent).toMatch(/· off/);
  });
});
