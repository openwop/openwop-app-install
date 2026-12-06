/**
 * ADR 1170 P2 — the email subject exporter mirrors the email eraser.
 *
 * Red when: an address's soft-bounce counter is missing from that person's
 * export, or another address's appears (1).
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { __seedSoftBounceForTest } from '../src/features/email/bounceWebhooks.js';
import { exportSubject } from '../src/host/subjectExport.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ADR 1170 P2 — email exporter', () => {
  it('1. the address gets its own bounce counter, not another one', async () => {
    const T = `t-emx-${Date.now().toString(36)}`;
    await __seedSoftBounceForTest(T, 'mine@acme.test', 2);
    await __seedSoftBounceForTest(T, 'theirs@acme.test', 4);
    const part = (await exportSubject(T, 'mine@acme.test')).parts.find((p) => p.exporter === 'exportEmailSubject');
    expect(part?.ok).toBe(true);
    expect(part?.sections.softBounces).toHaveLength(1);
    expect(JSON.stringify(part?.sections)).not.toContain('theirs@');
  });
});
