/**
 * unique-kill: backend/typescript/src/features/commerce/commerceService.ts — a coupon switched off but still redeemable, another organisation coupon switched, or two live coupons sharing a code
 *
 * Campaign Studio COM-01 (part) — a coupon can be switched off and back on.
 *
 * Sabotages (each run, each red): switching off leaving the coupon active reds 1;
 * another org's coupon switched reds 3; the same-code guard on switch-on removed
 * reds 2. Case 1 also re-reads the earlier order and requires it unchanged; no
 * break was run for that, since nothing in the switch touches orders.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { __resetCommerce, createCoupon, createOrder, createProduct, getOrder, listCoupons, setCouponActive } from '../src/features/commerce/commerceService.js';

const T = 't-cpn';
const ORG = 'org-a';
const BY = 'user-1';

beforeAll(async () => { initHostExtPersistence(await openStorage('memory://')); });
beforeEach(async () => { await __resetCommerce(); });

const product = () => createProduct({ tenantId: T, orgId: ORG, createdBy: BY, type: 'digital', name: 'Guide', price: 100, currency: 'USD' });
const order = async (productId: string, couponCode?: string) => createOrder({ tenantId: T, orgId: ORG, createdBy: BY, ...(couponCode ? { couponCode } : {}), lines: [{ productId, quantity: 1 }] });

describe('COM-01 — switch a coupon off and on', () => {
  it('1. off: the code stops working for new orders; an order already placed keeps its discount', async () => {
    const p = await product();
    const c = await createCoupon({ tenantId: T, orgId: ORG, code: 'spring10', type: 'percentage', value: 10, actor: BY });
    const before = await order(p.productId, 'SPRING10');
    expect(before).toMatchObject({ discount: 10, total: 90, couponCode: 'SPRING10' });

    const off = await setCouponActive({ tenantId: T, orgId: ORG, couponId: c.couponId, active: false, actor: BY });
    expect(off).toMatchObject({ couponId: c.couponId, code: 'SPRING10', active: false, value: 10 });
    await expect(order(p.productId, 'SPRING10')).rejects.toMatchObject({ httpStatus: 400, details: { field: 'couponCode' } });
    expect(await getOrder(T, ORG, before.orderId)).toMatchObject({ discount: 10, total: 90, couponCode: 'SPRING10' });
    // Still listed, so the code on the earlier order can be explained.
    expect((await listCoupons(T, ORG)).map((x) => [x.code, x.active])).toEqual([['SPRING10', false]]);

    const on = await setCouponActive({ tenantId: T, orgId: ORG, couponId: c.couponId, active: true, actor: BY });
    expect(on?.active).toBe(true);
    expect(await order(p.productId, 'spring10')).toMatchObject({ discount: 10, total: 90 });
  });

  it('2. switching on is refused while another active coupon holds the same code', async () => {
    const old = await createCoupon({ tenantId: T, orgId: ORG, code: 'VIP', type: 'percentage', value: 50, actor: BY });
    await setCouponActive({ tenantId: T, orgId: ORG, couponId: old.couponId, active: false });
    const fresh = await createCoupon({ tenantId: T, orgId: ORG, code: 'VIP', type: 'percentage', value: 5, actor: BY });
    await expect(setCouponActive({ tenantId: T, orgId: ORG, couponId: old.couponId, active: true })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'code_in_use' } });
    expect((await listCoupons(T, ORG)).find((x) => x.couponId === old.couponId)?.active).toBe(false);
    // Once the newer one is off, the older one may come back.
    await setCouponActive({ tenantId: T, orgId: ORG, couponId: fresh.couponId, active: false });
    expect((await setCouponActive({ tenantId: T, orgId: ORG, couponId: old.couponId, active: true }))?.active).toBe(true);
  });

  it('3. another org or tenant cannot switch it; an unknown id is null; a repeat is a no-op', async () => {
    const c = await createCoupon({ tenantId: T, orgId: ORG, code: 'MINE', type: 'percentage', value: 10, actor: BY });
    expect(await setCouponActive({ tenantId: T, orgId: 'org-b', couponId: c.couponId, active: false })).toBeNull();
    expect(await setCouponActive({ tenantId: 't-other', orgId: ORG, couponId: c.couponId, active: false })).toBeNull();
    expect(await setCouponActive({ tenantId: T, orgId: ORG, couponId: 'cpn:nope', active: false })).toBeNull();
    expect((await listCoupons(T, ORG))[0]!.active).toBe(true);
    expect((await setCouponActive({ tenantId: T, orgId: ORG, couponId: c.couponId, active: true }))?.active).toBe(true);
  });
});
