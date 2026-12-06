/**
 * ADR 1170 P2 — the CRM subject exporter shows what the CRM eraser would reach.
 *
 * Red when: an email-keyed export misses the contact it resolves to (1); another
 * contact in the same tenant, or the same address in another tenant, appears (1);
 * a contact merged into the person is missing (2); a suppression entry for their
 * address is missing (1).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { createContact } from '../src/features/crm/contactsService.js';
import { mergeContacts } from '../src/features/crm/crmMergeService.js';
import { addSuppression } from '../src/features/crm/suppressionService.js';
import { exportSubject } from '../src/host/subjectExport.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const crmPart = (r: Awaited<ReturnType<typeof exportSubject>>): Record<string, unknown[]> | undefined =>
  r.parts.find((p) => p.exporter === 'exportCrmSubject')?.sections;

describe('ADR 1170 P2 — CRM exporter', () => {
  it('1. an email resolves to the contact; other people and other tenants stay out', async () => {
    const T = `t-crmx-${Date.now().toString(36)}`;
    const OTHER_T = `${T}-other`;
    await createContact({ tenantId: T, name: 'Pat Person', stage: 'customer', email: 'pat@acme.test' });
    await createContact({ tenantId: T, name: 'Someone Else', stage: 'lead', email: 'else@acme.test' });
    await createContact({ tenantId: OTHER_T, name: 'Pat Elsewhere', stage: 'lead', email: 'pat@acme.test' });
    await addSuppression(T, 'pat@acme.test', 'unsubscribed', 'test');
    const r = await exportSubject(T, 'pat@acme.test');
    const crm = crmPart(r);
    expect(crm?.contact).toHaveLength(1);
    const text = JSON.stringify(crm);
    expect(text).toContain('Pat Person');
    expect(text).not.toContain('Someone Else');
    expect(text).not.toContain('Pat Elsewhere');
    expect((crm?.suppressions ?? []).length).toBeGreaterThanOrEqual(1);
  });

  it('2. a contact merged into the person is included', async () => {
    const T = `t-crmm-${Date.now().toString(36)}`;
    const survivor = await createContact({ tenantId: T, name: 'Sam Survivor', stage: 'customer', email: 'sam@acme.test' });
    const source = await createContact({ tenantId: T, name: 'Sam Duplicate', stage: 'lead', email: 'sam.old@acme.test' });
    await mergeContacts(T, survivor.contactId, source.contactId);
    const crm = crmPart(await exportSubject(T, 'sam@acme.test'));
    expect(JSON.stringify(crm?.mergedContacts ?? [])).toContain(source.contactId);
  });
});
