/**
 * Data A+ assessment (catalog batch 5 gaps) — campaign erasers redact the
 * member named as the editor or actor; the rows stay.
 *
 * Red when: an erased member's id survives as a send policy's `updatedBy` (1),
 * or another member's id is touched (1).
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setSendPolicy } from '../src/features/campaign-journeys/sendPolicy.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('campaign erasure — acting members', () => {
  it('1. a send policy editor is redacted; another editor is not', async () => {
    const T = `t-campx-${Date.now().toString(36)}`;
    await setSendPolicy({ tenantId: T, orgId: `${T}-a`, updatedBy: 'user:erase-me' });
    await setSendPolicy({ tenantId: T, orgId: `${T}-b`, updatedBy: 'user:keep-me' });
    await eraseSubject(T, 'user:erase-me');
    const rows = (await hostExtStorage().kvList('hostext:campaign-journeys:send-policy:'))
      .map((r) => JSON.parse(r.value) as { tenantId: string; updatedBy: string })
      .filter((r) => r.tenantId === T)
      .map((r) => r.updatedBy)
      .sort();
    expect(rows).toEqual([ERASED_USER_REF, 'user:keep-me'].sort());
  });
});
