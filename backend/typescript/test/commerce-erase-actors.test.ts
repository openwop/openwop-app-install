/**
 * Data A+ assessment — the commerce subject eraser redacts the person's user id
 * where it names them as the acting user (price lists, and through the same
 * loop orders, refunds, stock movements, quotes, revisions and subscriptions).
 * The rows stay.
 *
 * Red when: the erased person's id survives as a price list's `createdBy`, or
 * another person's id is touched (1).
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPriceList, listPriceLists } from '../src/features/commerce/pricing.js';
import { eraseSubject } from '../src/host/subjectErasure.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('commerce erasure — acting user ids', () => {
  it('1. the erased person is redacted as creator; the row and other creators stay', async () => {
    const T = `t-comx-${Date.now().toString(36)}`;
    await createPriceList({ tenantId: T, orgId: T, createdBy: 'user:erase-me', name: 'Mine' });
    await createPriceList({ tenantId: T, orgId: T, createdBy: 'user:keep-me', name: 'Theirs' });
    await eraseSubject(T, 'user:erase-me');
    const creators = (await listPriceLists(T, T)).map((p) => p.createdBy).sort();
    expect(creators).toEqual(['erased:subject', 'user:keep-me'].sort());
  });
});
