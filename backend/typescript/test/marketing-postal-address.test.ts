/**
 * ADR 1249 — every marketing email names the sending org's postal address, or is not sent.
 *
 * The real adapter and the real broadcast, with the email feature's own minter (`createApp`) and a
 * SendGrid stub. Red without it: a campaign and a workflow email both go out with no address.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { makeEmailAdapter } from '../src/host/emailAdapter.js';
import { createSecretConnection } from '../src/features/connections/connectionsService.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import {
  createCampaign, createTemplate, getCampaign, getEmailSettings, listSends, normalizePostalAddress, postalAddressForSender,
  sendCampaign, setEmailApprovers, setEmailSender, type EmailMessage,
} from '../src/features/email/emailService.js';

const A = 'Acme Ltd, 1 Test Street, Testville, TS 00001';
const B = 'Beta GmbH, 2 Other Road, Elsewhere, EL 00002';
let sent: Array<{ content: Array<{ type: string; value: string }> }> = [];
let sg: http.Server;
let storage: Storage;
let n = 0;
const tenant = (): string => `tpostal-${++n}`;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
  process.env.OPENWOP_PUBLIC_BASE_URL = 'https://app.example.test';
  sg = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => { sent.push(JSON.parse(raw) as (typeof sent)[number]); res.writeHead(202, { 'x-message-id': `sg-${sent.length}` }); res.end(); });
  });
  await new Promise<void>((r) => sg.listen(0, '127.0.0.1', r));
  process.env.OPENWOP_SENDGRID_API_BASE = `http://127.0.0.1:${(sg.address() as AddressInfo).port}`;
  storage = (await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false })).locals.storage as Storage;
});
afterAll(async () => {
  delete process.env.OPENWOP_SENDGRID_API_BASE; delete process.env.OPENWOP_PUBLIC_BASE_URL; delete process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE;
  await new Promise<void>((r) => sg.close(() => r()));
});
beforeEach(() => { sent = []; });

async function send(t: string, over: Record<string, unknown> = {}, orgId = t) {
  await createSecretConnection({ tenantId: t, provider: 'sendgrid', kind: 'api_key', secret: 'SG.k', scope: 'user', userId: 'u1' });
  return makeEmailAdapter({ storage, tenantId: t, runId: 'run-postal', actingUserId: 'u1', orgId, lane: 'chain' })
    .send({ from: 'news@acme.test', to: 'kay@x.test', subject: `s ${++n}`, text: 'Hello', provider: 'sendgrid', ...over });
}
const parts = (): string[] => sent.flatMap((m) => m.content.map((c) => c.value));

describe('a workflow email', () => {
  it('is refused when no address is set, and nothing reaches the provider', async () => {
    const t = tenant();
    await setEmailSender(t, t, { senderAddress: 'news@acme.test' }, 'u1');
    expect(await send(t)).toMatchObject({ sent: false, error: 'email_postal_address_missing' });
    expect(sent).toEqual([]);
  });

  it('shows the address in the text and the HTML, escaped, and in every copy of a group send', async () => {
    const t = tenant();
    await setEmailSender(t, t, { senderAddress: 'news@acme.test', postalAddress: 'Salt & Co, #200 1 Test Street, Testville' }, 'u1');
    expect((await send(t, { to: ['a@x.test', 'b@x.test'], html: '<html><body><p>Hi</p></body></html>' })).sent).toBe(true);
    expect(sent).toHaveLength(2);
    for (const m of sent) {
      expect(m.content.find((c) => c.type === 'text/plain')!.value).toContain('\n--\nMailing address: Salt & Co, #200 1 Test Street, Testville\nUnsubscribe: https://');
      expect(m.content.find((c) => c.type === 'text/html')!.value).toContain('Mailing address: Salt &amp; Co, #200 1 Test Street, Testville<br>Unsubscribe:');
    }
  });

  it('still shows it when the author pasted an opt-out link of their own', async () => {
    const t = tenant();
    await setEmailSender(t, t, { senderAddress: 'news@acme.test', postalAddress: A }, 'u1');
    expect((await send(t, { text: 'Bye: https://app.example.test/host/openwop-app/public-email/u/old-token' })).sent).toBe(true);
    expect(parts()[0]).toContain(`Mailing address: ${A}`);
    expect(parts()[0]!.match(/public-email\/u\//g)).toHaveLength(1);
  });

  it('transactional mail needs no address and shows none', async () => {
    const t = tenant();
    await createSecretConnection({ tenantId: t, provider: 'sendgrid', kind: 'api_key', secret: 'SG.k', scope: 'user', userId: 'u1' });
    const out = await makeEmailAdapter({ storage, tenantId: t, runId: 'r', actingUserId: 'u1', orgId: t })
      .send({ from: 'a@acme.test', to: 'kay@x.test', subject: 'Receipt', text: 'Paid', provider: 'sendgrid', purpose: 'transactional' });
    expect(out.sent, out.error).toBe(true);
    expect(parts()).toEqual(['Paid']);
  });
});

describe('a campaign', () => {
  const campaign = async (t: string, format: 'text' | 'markdown' = 'text') => {
    await createContact({ tenantId: t, name: 'Kay', email: 'kay@x.test', stage: 'lead' });
    const tpl = await createTemplate({ tenantId: t, orgId: t, name: 'T', subject: 'S', body: 'Hello', format, createdBy: 'u1' });
    return createCampaign({ tenantId: t, orgId: t, templateId: tpl.templateId, createdBy: 'u1' });
  };

  it('is refused before anyone is contacted, and stays a draft', async () => {
    const t = tenant();
    await setEmailSender(t, t, { senderAddress: 'news@acme.test' }, 'u1');
    const c = await campaign(t);
    const got: EmailMessage[] = [];
    await expect(sendCampaign(t, t, c.campaignId, { provider: { id: 'cap', send: async (m) => { got.push(m); } } }))
      .rejects.toMatchObject({ code: 'capability_not_provided', details: { field: 'postalAddress' } });
    expect(got).toEqual([]);
    expect(await listSends(t, c.campaignId)).toEqual([]);
    expect((await getCampaign(t, t, c.campaignId))?.status).toBe('draft');
  });

  it.each(['text', 'markdown'] as const)('shows the address in both parts of a %s template, and keeps it out of the stored links', async (format) => {
    const t = tenant();
    await setEmailSender(t, t, { senderAddress: 'news@acme.test', postalAddress: '#200 1 Test Street, Testville' }, 'u1');
    const c = await campaign(t, format);
    const got: EmailMessage[] = [];
    expect((await sendCampaign(t, t, c.campaignId, { provider: { id: 'cap', send: async (m) => { got.push(m); } } }))?.stats).toMatchObject({ sent: 1 });
    expect(got[0]!.body).toContain('\n--\nMailing address: #200 1 Test Street, Testville\nUnsubscribe: ');
    expect(got[0]!.html).toContain('Mailing address: #200 1 Test Street, Testville<br>');
    const tokens = (await new DurableCollection<{ token: string; tenantId: string }>('email:engagement-token', (r) => r.token, undefined, (r) => r.tenantId).list()).filter((r) => r.tenantId === t);
    expect(tokens.length).toBeGreaterThan(0);
    expect(JSON.stringify(tokens)).not.toContain('Test Street');
  });
});

describe('whose address it is', () => {
  it('follows the org that owns the sender, and is never guessed between two', async () => {
    const t = tenant();
    await setEmailSender(t, t, { senderAddress: 'root@acme.test', postalAddress: A }, 'u1');
    await setEmailSender(t, 'client', { senderAddress: 'news@beta.test', postalAddress: B }, 'u1');
    await setEmailSender(t, 'bare', { senderAddress: 'bare@beta.test' }, 'u1');
    expect(await postalAddressForSender(t, 'News@Beta.test', t)).toBe(B);
    expect(await postalAddressForSender(t, 'root@acme.test', 'client')).toBe(A);
    // The client's own sender has no address: the agency's is not used for it.
    expect(await postalAddressForSender(t, 'bare@beta.test', 'bare')).toBeNull();
    // Two orgs, one sender, two addresses: the sending org's, otherwise none.
    await setEmailSender(t, 'twin', { senderAddress: 'news@beta.test', postalAddress: A }, 'u1');
    expect(await postalAddressForSender(t, 'news@beta.test', 'twin')).toBe(A);
    expect(await postalAddressForSender(t, 'news@beta.test', t)).toBeNull();
    // Another tenant's settings are never read.
    expect(await postalAddressForSender(tenant(), 'root@acme.test')).toBeNull();
  });

  it('survives a sender change and an approver change; an empty value unsets it', async () => {
    const t = tenant();
    await setEmailSender(t, t, { senderAddress: 'news@acme.test', postalAddress: A }, 'u1');
    await setEmailSender(t, t, { senderAddress: 'hello@acme.test' }, 'u1');
    await setEmailApprovers(t, t, { roleRefs: ['r1'], groupRefs: [] }, 'u1');
    expect(await getEmailSettings(t, t)).toMatchObject({ senderAddress: 'hello@acme.test', postalAddress: A, approverRoleRefs: ['r1'] });
    await setEmailSender(t, t, { postalAddress: ' ' }, 'u1');
    expect(await getEmailSettings(t, t)).toMatchObject({ senderAddress: 'hello@acme.test', approverRoleRefs: ['r1'] });
    expect((await getEmailSettings(t, t))?.postalAddress).toBeUndefined();
  });
});

describe('what counts as an address', () => {
  it('typed lines become one line', () => {
    expect(normalizePostalAddress(' Acme Ltd,\r\n 1  Test Street \n\nTestville ')).toBe('Acme Ltd, 1 Test Street, Testville');
    expect(normalizePostalAddress(' \n ')).toBe('');
  });
  it.each(['short', '1234567890123', 'See https://acme.test/where-we-are', 'Acme <b>1 Test Street</b>', 'Acme *1* Test Street', `Acme 1 Test Street\u0000`, 'x'.repeat(301)])('refuses %j', (raw) => {
    expect(() => normalizePostalAddress(raw)).toThrow(/postalAddress/);
  });
});
