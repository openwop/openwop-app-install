/**
 * ADR 1170 P2 — the commerce subject exporter returns the person's carts (and,
 * by the same rules, orders and saved payment methods), never another
 * person's, and never the Stripe ids of a saved payment method.
 *
 * Red when: the person's cart is missing, or another user's cart appears (1).
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProduct, setCartItem } from '../src/features/commerce/commerceService.js';
import { exportSubject } from '../src/host/subjectExport.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ADR 1170 P2 — commerce exporter', () => {
  it('1. the person gets their cart; another user does not appear', async () => {
    const T = `t-comexp-${Date.now().toString(36)}`;
    const p = await createProduct({ tenantId: T, orgId: T, createdBy: 'user:seller', type: 'physical', name: 'Mug', price: 1200 });
    await setCartItem(T, T, 'user:buyer-a', p.productId, 2);
    await setCartItem(T, T, 'user:buyer-b', p.productId, 1);
    const r = await exportSubject(T, 'user:buyer-a');
    const part = r.parts.find((x) => x.exporter === 'exportCommerceSubject');
    expect(part?.ok).toBe(true);
    expect(part?.sections.carts).toHaveLength(1);
    expect(JSON.stringify(part?.sections)).not.toContain('buyer-b');
  });
});
