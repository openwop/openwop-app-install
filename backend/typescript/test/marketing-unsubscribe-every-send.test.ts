/**
 * ADR 0848 D7, extended 2026-12-15 — every marketing send through the host email adapter
 * carries its recipient's own working opt-out, or is refused.
 *
 * Through the REAL adapter (the chain lane, as the executor builds it), the email feature's
 * real minter and guard (`createApp`), a SendGrid stub, and the REAL public unsubscribe
 * route. The full chain path (pack node → executor → adapter) is asserted in
 * `workflow-chain-campaign-journeys-execution.test.ts`.
 *
 * A message to several people is one message each, and one person's opt-out, failure or
 * retry never decides for the others.
 *
 * Red before the fix: chain mail went out as written, with no link and no header, and a
 * cc/bcc message was one body shared by everyone.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { makeEmailAdapter, type EmailSendArgs, type EmailSendResult } from '../src/host/emailAdapter.js';
import { sendGroup } from '../src/host/marketingGroupSend.js';
import { holdUnconfirmed, listUnconfirmedTags, priorSend, recordSend, releaseUnconfirmedForRetry } from '../src/host/emailSentLedger.js';
import { marketingRecipients, recipientSendKey, registerMarketingUnsubscribeMinter } from '../src/host/marketingUnsubscribe.js';
import { registerEmailUnsubscribeMinter } from '../src/features/email/marketingUnsubscribeMinter.js';
import { createSecretConnection } from '../src/features/connections/connectionsService.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { addSuppression } from '../src/features/crm/suppressionService.js';
import { getConsent } from '../src/features/consent/consentService.js';
import { emailLinkBase } from '../src/features/email/engagementService.js';
import { setEmailSender } from '../src/features/email/emailService.js';
import { registerEmailEgressGuard } from '../src/features/email/egressGuard.js';
import { __resetRecipientEgressGuardsForTests, registerRecipientEgressGuard } from '../src/host/recipientEgressGuard.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';

/** What the SMTP lane handed to nodemailer (no socket is opened). */
const { smtpSent } = vi.hoisted(() => ({ smtpSent: [] as unknown[] }));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: async (m: unknown) => { smtpSent.push(m); return { messageId: `smtp-${smtpSent.length}` }; } }) },
}));

const T = 'tunsub';
const PUBLIC = 'https://app.example.test';
const POSTAL = 'Acme Ltd, 1 Test Street, Testville, TS 00001';
const LINK = /https:\/\/app\.example\.test\/host\/openwop-app\/public-email\/u\/[\w%:~-]+/g;

interface Sent {
  personalizations: Array<{ to: Array<{ email: string }>; cc?: unknown; bcc?: unknown }>;
  content: Array<{ type: string; value: string }>;
  headers?: Record<string, string>;
}
let sent: Sent[] = [];
/** Addresses the provider refuses, to make part of a split message fail. */
const refuse = new Set<string>();
/** Runs after the stub accepts a message, before it answers. */
let onSent: ((to: string) => Promise<void>) | undefined;
/** Cut the connection instead of answering. */
let drop = false;
let attempts = 0;
let sg: http.Server;
let server: http.Server;
let BASE = '';
let storage: Storage;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
  sg = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      attempts += 1;
      if (drop) { req.socket.destroy(); return; }
      const body = JSON.parse(raw) as Sent;
      if (body.personalizations[0]!.to.some((t) => refuse.has(t.email))) { res.writeHead(500); res.end(); return; }
      sent.push(body);
      await onSent?.(toOf(body)[0]!);
      res.writeHead(202, { 'x-message-id': `sg-${sent.length}` }); res.end();
    });
  });
  await new Promise<void>((r) => sg.listen(0, '127.0.0.1', r));
  process.env.OPENWOP_SENDGRID_API_BASE = `http://127.0.0.1:${(sg.address() as AddressInfo).port}`;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); });
  await setEmailSender(T, T, { postalAddress: POSTAL }, 'u1');
  await createSecretConnection({ tenantId: T, provider: 'sendgrid', kind: 'api_key', secret: 'SG.testkey', scope: 'user', userId: 'u1' });
});
afterAll(async () => {
  delete process.env.OPENWOP_SENDGRID_API_BASE;
  delete process.env.OPENWOP_PUBLIC_BASE_URL;
  await new Promise<void>((r) => sg.close(() => r()));
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(() => { sent = []; smtpSent.length = 0; attempts = 0; drop = false; onSent = undefined; refuse.clear(); process.env.OPENWOP_PUBLIC_BASE_URL = PUBLIC; });

const adapter = (lane?: 'chain', signal?: AbortSignal) => makeEmailAdapter({ storage, tenantId: T, runId: 'run-unsub', actingUserId: 'u1', orgId: T, ...(lane ? { lane } : {}), ...(signal ? { signal } : {}) });
let seq = 0;
const msg = (to: EmailSendArgs['to'], extra: Partial<EmailSendArgs> = {}): EmailSendArgs => ({ from: 'ops@acme.test', to, subject: `s ${++seq}`, text: 'Hello', provider: 'sendgrid', ...extra });
const part = (m: Sent, type: string): string => m.content.find((c) => c.type === type)?.value ?? '';
const toOf = (m: Sent): string[] => m.personalizations.flatMap((p) => p.to.map((t) => t.email));
/** The one opt-out URL of a message: header and every body part agree on it. */
function linkOf(m: Sent): string {
  const header = /^<(.+)>$/.exec(m.headers?.['List-Unsubscribe'] ?? '')?.[1] ?? '';
  expect(header.match(LINK)).toEqual([header]);
  expect(m.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  for (const c of m.content) expect([...new Set(c.value.match(LINK) ?? [])], c.type).toEqual([header]);
  return header;
}
/** How many link rows this tenant holds (read past the feature, which exposes no count). */
const tokenStore = new DurableCollection<{ token: string; tenantId: string }>('email:engagement-token', (t) => t.token, undefined, (t) => t.tenantId);
const tokenRows = async (): Promise<number> => (await tokenStore.list()).filter((t) => t.tenantId === T).length;
const follow = (url: string): Promise<Response> => fetch(url.replace(PUBLIC, BASE), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });

describe('every marketing send carries a working opt-out', () => {
  it('text, html and both headers carry one link; following it stops the next send', async () => {
    const out = await adapter('chain').send(msg('stranger@x.test', { html: '<html><body><p>Hello</p></body></html>' }));
    expect(out.sent, out.error).toBe(true);
    expect(sent).toHaveLength(1);
    const url = linkOf(sent[0]!);
    expect(part(sent[0]!, 'text/plain')).toBe(`Hello\n\n--\nMailing address: ${POSTAL}\nUnsubscribe: ${url}`); // no preferences line: no contact to keep them on
    expect(part(sent[0]!, 'text/html')).toMatch(/<a href="https:[^"]+">[^<]+<\/a><\/p><\/body><\/html>$/);
    expect((await follow(url)).status).toBe(200);
    expect(await adapter('chain').send(msg('stranger@x.test'))).toMatchObject({ sent: false, error: 'email_recipient_suppressed' });
    expect(sent).toHaveLength(1);
  });

  it('a known contact also gets a preferences link, and the opt-out revokes their consent', async () => {
    const c = await createContact({ tenantId: T, name: 'Kay', email: 'kay@x.test', stage: 'lead' });
    expect((await adapter('chain').send(msg('kay@x.test'))).sent).toBe(true);
    expect(part(sent[0]!, 'text/plain')).toContain(`\nPreferences: ${PUBLIC}/host/openwop-app/public-email/p/`);
    expect((await follow(linkOf(sent[0]!))).status).toBe(200);
    expect((await getConsent(T, c.contactId))?.categories).toMatchObject({ marketing: false, 'marketing.email': false });
  });

  it('ADR 1256 P3: an address that is a contact in two clients gets no preferences page, and the opt-out stops every client', async () => {
    const { createOrg } = await import('../src/host/accessControlService.js');
    const orgId = (await createOrg({ tenantId: T, createdBy: T, name: 'Client A' })).orgId;
    await createContact({ tenantId: T, name: 'Lee', email: 'lee@x.test', stage: 'lead' });
    await createContact({ tenantId: T, orgId, name: 'Lee A', email: 'lee@x.test', stage: 'lead' });
    expect((await adapter('chain').send(msg('lee@x.test'))).sent).toBe(true);
    // The send names no client, so the link names no contact: no preferences page to pick from.
    expect(part(sent[0]!, 'text/plain')).not.toContain('Preferences:');
    expect((await follow(linkOf(sent[0]!))).status).toBe(200);
    expect(await adapter('chain').send(msg('lee@x.test'))).toMatchObject({ sent: false, error: 'email_recipient_suppressed' });
  });

  it('the campaign test send lane (marketing, no link supplied) gets one too', async () => {
    expect((await adapter().send(msg('tester@x.test'))).sent).toBe(true);
    linkOf(sent[0]!);
  });

  it('transactional mail is unchanged: no footer, no header, cc kept', async () => {
    expect((await adapter().send(msg('buyer@x.test', { cc: 'books@x.test', purpose: 'transactional' }))).sent).toBe(true);
    expect(sent).toHaveLength(1);
    expect(part(sent[0]!, 'text/plain')).toBe('Hello');
    expect(sent[0]!.headers).toBeUndefined();
    expect(sent[0]!.personalizations[0]!.cc).toEqual([{ email: 'books@x.test' }]);
  });
});

describe('one recipient\'s link never reaches another', () => {
  it('to, cc and bcc become one message each, with a different link each', async () => {
    const m = msg(['a1@x.test', 'A1@x.test'], { cc: 'b1@x.test', bcc: ['c1@x.test'], idempotencyKey: 'k-split' });
    expect((await adapter('chain').send(m)).sent).toBe(true);
    expect(sent.map(toOf)).toEqual([['a1@x.test'], ['b1@x.test'], ['c1@x.test']]); // the repeated address once
    for (const s of sent) { expect(s.personalizations[0]!.cc).toBeUndefined(); expect(s.personalizations[0]!.bcc).toBeUndefined(); }
    expect(new Set(sent.map(linkOf)).size).toBe(3);
    // A replay of the same node sends nothing.
    expect((await adapter('chain').send(m)).sent).toBe(true);
    expect(sent).toHaveLength(3);
    // b1 leaves; a1 is still mailed.
    expect((await follow(linkOf(sent[1]!))).status).toBe(200);
    expect(await adapter('chain').send(msg('b1@x.test'))).toMatchObject({ sent: false, error: 'email_recipient_suppressed' });
    expect((await adapter('chain').send(msg('a1@x.test'))).sent).toBe(true);
  });

  it('after a partial failure the send reports it, and a retry reaches only who was missed', async () => {
    const m = msg(['a2@x.test', 'b2@x.test', 'c2@x.test'], { idempotencyKey: 'k-partial' });
    refuse.add('b2@x.test');
    expect((await adapter('chain').send(m)).sent).toBe(false);
    expect(sent.flatMap(toOf)).toEqual(['a2@x.test', 'c2@x.test']);
    refuse.clear();
    expect((await adapter('chain').send(m)).sent).toBe(true);
    expect(sent.flatMap(toOf)).toEqual(['a2@x.test', 'c2@x.test', 'b2@x.test']);
  });

  it('a joined address string is several people, each checked and linked', async () => {
    expect(marketingRecipients({ to: 'a3@x.test, "Lee, Bo" <b3@x.test>; a3@X.test' })).toEqual(['a3@x.test', 'b3@x.test']);
    expect((await adapter('chain').send(msg('a3@x.test, Bo <b3@x.test>'))).sent).toBe(true);
    expect(sent.flatMap(toOf)).toEqual(['a3@x.test', 'b3@x.test']);
    await follow(linkOf(sent[1]!));
    // Bo has left: the next one skips Bo and still reaches a3.
    expect(await adapter('chain').send(msg('a3@x.test, Bo <b3@x.test>'))).toMatchObject({ sent: true, skipped: [{ position: 2, reason: 'email_recipient_suppressed' }] });
    expect(sent.slice(2).flatMap(toOf)).toEqual(['a3@x.test']);
  });

  it.each([
    ['an escaped quote that hides a second address', '"a \\" b" <a9@x.test>, c9@x.test', ['a9@x.test', 'c9@x.test']],
    ['a quote that never closes', '"a <a9@x.test>, c9@x.test', null],
    ['two addresses in one entry', 'a9@x.test c9@x.test', null],
    ['an address hidden in a name', 'c9@x.test <a9@x.test>', null],
    ['a group', 'team: a9@x.test;', null],
    ['a comment', 'a9@x.test (c9@x.test)', null],
    ['nobody', ' ', null],
    ['a name that is the same address', 'a9@x.test <A9@x.test>, "a8@x.test" <a8@x.test>', ['A9@x.test', 'a8@x.test']],
    ['a name with a note in parentheses', 'Pat (Sales) <a9@x.test>', ['a9@x.test']],
    ['an address inside that note', 'Pat (c9@x.test) <a9@x.test>', null],
    ['a note that never closes', 'Pat (Sales <a9@x.test>', null],
    ['two addresses in angle brackets', '<c9@x.test> <a9@x.test>', null],
    ['an entry longer than any real one', `${'n'.repeat(400)} <a9@x.test>`, null],
  ])('reads %s strictly', async (_label, to, people) => {
    expect(marketingRecipients({ to })).toEqual(people);
    if (people) return;
    expect(await adapter('chain').send(msg(to))).toEqual({ sent: false, provider: 'sendgrid', error: 'email_recipient_invalid' });
    expect(sent).toHaveLength(0);
  });
});

describe('caller text cannot hold up the server', () => {
  // Both inputs took minutes when the patterns backtracked; now they take milliseconds to a
  // second. The ceiling is wide on purpose, so a busy machine does not turn this red.
  const CEILING_MS = 20_000;
  const timed = async (run: () => unknown): Promise<number> => { const at = performance.now(); await run(); return performance.now() - at; };

  it('an address field of spaces then a bracket', async () => {
    const to = `${' '.repeat(6_000)}>`;
    expect(await timed(() => { expect(marketingRecipients({ to })).toBeNull(); })).toBeLessThan(CEILING_MS);
  }, 900_000);

  it('a body of repeated URL openings', async () => {
    const text = 'http://'.repeat(300_000);
    expect(await timed(async () => { expect((await adapter('chain').send(msg('j1@x.test', { text }))).sent).toBe(true); })).toBeLessThan(CEILING_MS);
    linkOf(sent[0]!);
  }, 900_000);
});

describe('one person\'s opt-out is theirs alone', () => {
  it('a delivered, b failed, a opts out: the retry still reaches b, and a is not asked about again', async () => {
    const m = msg(['a5@x.test', 'b5@x.test', 'c5@x.test'], { idempotencyKey: 'k-optout-retry' });
    refuse.add('b5@x.test');
    expect((await adapter('chain').send(m)).sent).toBe(false);
    expect((await follow(linkOf(sent[0]!))).status).toBe(200); // a5 leaves
    refuse.clear();
    const retry = await adapter('chain').send(m);
    expect(retry.sent, retry.error).toBe(true);
    expect(retry.skipped).toBeUndefined();
    expect(sent.flatMap(toOf)).toEqual(['a5@x.test', 'c5@x.test', 'b5@x.test']);
  });

  it('a recurring group send goes on without the person who left, until nobody is left', async () => {
    const group = ['a6@x.test', 'b6@x.test'];
    expect((await adapter('chain').send(msg(group))).sent).toBe(true);
    await follow(linkOf(sent[0]!));
    expect(await adapter('chain').send(msg(group))).toMatchObject({ sent: true, skipped: [{ position: 1, reason: 'email_recipient_suppressed' }] });
    expect(sent.flatMap(toOf)).toEqual(['a6@x.test', 'b6@x.test', 'b6@x.test']);
    await follow(linkOf(sent[1]!));
    expect(await adapter('chain').send(msg(group))).toMatchObject({ sent: false, error: 'email_recipient_suppressed' });
    expect(sent).toHaveLength(3);
  });

  it('an opt-out that lands while the group is being sent is honoured before that person\'s egress', async () => {
    onSent = async (to) => { if (to === 'a7@x.test') await addSuppression(T, 'b7@x.test', 'unsubscribed', 'test'); };
    expect(await adapter('chain').send(msg(['a7@x.test', 'b7@x.test', 'c7@x.test']))).toMatchObject({ sent: true, skipped: [{ position: 2, reason: 'email_recipient_suppressed' }] });
    expect(sent.flatMap(toOf)).toEqual(['a7@x.test', 'c7@x.test']);
  });

  it('a replayed group send still says who was skipped', async () => {
    await addSuppression(T, 'b14@x.test', 'unsubscribed', 'test');
    const m = msg(['a14@x.test', 'b14@x.test'], { idempotencyKey: 'k-replay-skips' });
    const first = await adapter('chain').send(m);
    expect(first).toMatchObject({ sent: true, skipped: [{ position: 2, reason: 'email_recipient_suppressed' }] });
    expect(await adapter('chain').send(m)).toEqual(first);
    expect(sent).toHaveLength(1);
  });

  it('a person another worker was sending to counts as delivered once that send is recorded', async () => {
    const key = `${T}:k-two-workers`;
    const inFlight = { sent: false, provider: 'sendgrid', error: 'email_send_in_flight' };
    const run = () => sendGroup({
      tenantId: T, provider: 'sendgrid', key, args: msg(['a15@x.test', 'b15@x.test']),
      plan: { pending: [{ address: 'a15@x.test', position: 1 }, { address: 'b15@x.test', position: 2 }], skipped: [], verdict: { ok: true } },
      sendOne: async (a) => (a.to === 'a15@x.test' ? inFlight : { sent: true, provider: 'sendgrid', messageId: 'mine' }),
    });
    expect(await run()).toEqual(inFlight); // the other worker has not finished
    await recordSend({ key: recipientSendKey(key, 'a15@x.test'), tenantId: T, provider: 'sendgrid', messageId: 'theirs', createdAt: new Date().toISOString() });
    expect(await run()).toMatchObject({ sent: true });
  });

  it('an unreadable suppression store refuses everyone: it is never a skip', async () => {
    __resetRecipientEgressGuardsForTests();
    registerRecipientEgressGuard('email', async ({ address }) => { if (address.startsWith('b8')) throw new Error('kv down'); return { ok: true }; });
    try {
      expect(await adapter('chain').send(msg(['a8@x.test', 'b8@x.test']))).toMatchObject({ sent: false, error: 'email_suppression_unreadable' });
      expect(sent).toHaveLength(0);
    } finally { __resetRecipientEgressGuardsForTests(); registerEmailEgressGuard(); }
  });
});

describe('the group loop stops when going on is pointless, and a retry picks up the rest', () => {
  it('on abort', async () => {
    const stop = new AbortController();
    const m = msg(['a10@x.test', 'b10@x.test'], { idempotencyKey: 'k-abort' });
    onSent = async () => { stop.abort(); };
    expect(await adapter('chain', stop.signal).send(m)).toMatchObject({ sent: false, error: 'email_send_cancelled' });
    expect(sent.flatMap(toOf)).toEqual(['a10@x.test']);
    onSent = undefined;
    expect((await adapter('chain').send(m)).sent).toBe(true);
    expect(sent.flatMap(toOf)).toEqual(['a10@x.test', 'b10@x.test']);
  });

  // Post-merge review of #7105 — the provider read the request before the connection dropped,
  // so the first person is UNCONFIRMED (never resent), not released. A retry still reaches
  // everyone after them, and the message never reports "sent" while one is unconfirmed.
  it('on a failure of the connection, after one attempt rather than one per person', async () => {
    const m = msg(['a11@x.test', 'b11@x.test', 'c11@x.test'], { idempotencyKey: 'k-drop' });
    drop = true;
    expect(await adapter('chain').send(m)).toMatchObject({ sent: false, error: 'email_unconfirmed' });
    expect(attempts).toBe(1);
    drop = false;
    expect(await adapter('chain').send(m)).toMatchObject({ sent: false, error: 'email_unconfirmed' });
    expect(sent.flatMap(toOf), 'the unconfirmed person is not sent again; the rest are reached').toEqual(['b11@x.test', 'c11@x.test']);
    expect(attempts, 'one provider call per person, ever').toBe(3);
  });

  // ADR 1266 D5 — the reconcile sweep may release an unconfirmed send ONCE. The adapter
  // then sends it again, and a second timeout leaves it unconfirmed and marked retried,
  // so the sweep holds it rather than releasing it again.
  it('a send the sweep released goes out once more; a second timeout is never released again', async () => {
    const m = msg(['a12@x.test'], { idempotencyKey: 'k-retry' });
    drop = true;
    expect(await adapter('chain').send(m)).toMatchObject({ sent: false, error: 'email_unconfirmed' });
    const row = (await listUnconfirmedTags()).find((r) => r.tenantId === T && r.key.includes('k-retry'));
    expect(row, 'the timed-out send is on the sweep\'s work list').toBeDefined();
    expect((await priorSend(row!.key))?.state).toBe('unknown');
    expect(await adapter('chain').send(m), 'never resent before the sweep decides').toMatchObject({ error: 'email_unconfirmed' });
    expect(attempts).toBe(1);

    expect(await releaseUnconfirmedForRetry(row!.key)).toBe(true);
    expect(await releaseUnconfirmedForRetry(row!.key), 'one release only').toBe(false);
    // It times out again on its retry.
    expect(await adapter('chain').send(m)).toMatchObject({ sent: false, error: 'email_unconfirmed' });
    expect(attempts, 'the retry reached the provider').toBe(2);
    const again = await priorSend(row!.key);
    expect(again).toMatchObject({ state: 'unknown', retried: true });
    expect(await releaseUnconfirmedForRetry(row!.key), 'a retried send is never released twice').toBe(false);
    expect(await holdUnconfirmed(row!.key)).toBe(true);
    drop = false;
    expect(await adapter('chain').send(m), 'a held send is not sent').toMatchObject({ error: 'email_unconfirmed' });
    expect(attempts).toBe(2);
  });

  it('but not on a rejection of one SMTP recipient, which has the same code as a lost connection', async () => {
    const tried: string[] = [];
    const run = (first: EmailSendResult) => {
      tried.length = 0;
      return sendGroup({
        tenantId: T, provider: 'smtp', key: `${T}:k-smtp-reject`, args: msg(['a13@x.test', 'b13@x.test']),
        plan: { pending: [{ address: 'a13@x.test', position: 1 }, { address: 'b13@x.test', position: 2 }], skipped: [], verdict: { ok: true } },
        sendOne: async (a) => { tried.push(String(a.to)); return tried.length === 1 ? first : { sent: true, provider: 'smtp', messageId: 'm' }; },
      });
    };
    const failed = { sent: false, provider: 'smtp', error: 'email_request_failed' };
    expect(await run({ ...failed, rejected: true })).toMatchObject(failed);
    expect(tried).toEqual(['a13@x.test', 'b13@x.test']);
    expect(await run(failed)).toMatchObject(failed);
    expect(tried).toEqual(['a13@x.test']);
  });

  it('a retry is metered for the people it sends to, not for those already delivered', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 0, 5, 12, 30) }); // mid-hour: the meter is a clock hour
    process.env.OPENWOP_EMAIL_CHAIN_RECIPIENTS_PER_HOUR = '4';
    try {
      const m = msg(['a12@x.test', 'b12@x.test', 'c12@x.test'], { idempotencyKey: 'k-meter' });
      refuse.add('c12@x.test');
      expect((await adapter('chain').send(m)).sent).toBe(false); // spends 3 of 4
      refuse.clear();
      expect(await adapter('chain').send(m)).toMatchObject({ sent: true }); // spends 1, not 3
    } finally { vi.useRealTimers(); delete process.env.OPENWOP_EMAIL_CHAIN_RECIPIENTS_PER_HOUR; }
  });
});

describe('the link is made last', () => {
  it('a send with no email connection stores no link row', async () => {
    const before = await tokenRows();
    const unconnected = makeEmailAdapter({ storage, tenantId: T, runId: 'run-unsub', actingUserId: 'nobody', orgId: T, lane: 'chain' });
    expect(await unconnected.send(msg('h1@x.test'))).toMatchObject({ sent: false, error: 'email_not_connected' });
    expect(await tokenRows()).toBe(before);
    expect((await adapter('chain').send(msg('h1@x.test'))).sent).toBe(true);
    expect(await tokenRows()).toBe(before + 1); // control: the count does see a minted link
  });

  it.each(['sendgrid', 'smtp'])('a failed mint sends nothing and holds nothing, and a retry sends (%s)', async (provider) => {
    if (provider === 'smtp') {
      await createSecretConnection({ tenantId: T, provider: 'smtp', kind: 'basic', scope: 'user', userId: 'u1', secret: JSON.stringify({ host: '127.0.0.1', port: 587, secure: false, user: 'u', pass: 'p' }) });
    }
    const m = msg(`mint-${provider}@x.test`, { provider, idempotencyKey: `k-mint-${provider}` });
    const key = `${T}:k-mint-${provider}`;
    const delivered = () => (provider === 'smtp' ? smtpSent.length : sent.length);
    let heldAtMint: unknown;
    registerMarketingUnsubscribeMinter({ hasPublicBase: () => true, postalAddress: async () => POSTAL, mint: async () => { heldAtMint = await priorSend(key); throw new Error('kv down'); } });
    try {
      expect(await adapter('chain').send(m)).toEqual({ sent: false, provider, error: 'email_unsubscribe_unavailable' });
    } finally { registerEmailUnsubscribeMinter(); }
    expect(heldAtMint).toMatchObject({ messageId: '' }); // the mint does run under a reservation
    expect(await priorSend(key)).toBeNull();
    expect(delivered()).toBe(0);
    const retry = await adapter('chain').send(m);
    expect(retry.sent, retry.error).toBe(true);
    expect(delivered()).toBe(1);
  });

  it('an http callback base does not hide an https public base', async () => {
    process.env.OPENWOP_OAUTH_CALLBACK_BASE_URL = 'http://internal.example.test/api';
    try {
      expect(emailLinkBase()).toBe(PUBLIC);
      expect((await adapter('chain').send(msg('i1@x.test'))).sent).toBe(true);
      linkOf(sent[0]!);
    } finally { delete process.env.OPENWOP_OAUTH_CALLBACK_BASE_URL; }
  });
});

describe('never a second footer', () => {
  it('a broadcast, which brings its own link, is sent as written', async () => {
    const url = `${PUBLIC}/host/openwop-app/public-email/u/tok%3Aown`;
    const text = `News\n\n--\nUnsubscribe: ${url}`;
    expect((await adapter().send(msg('d1@x.test', { text, purpose: 'marketing', listUnsubscribe: { url } }))).sent).toBe(true);
    expect(part(sent[0]!, 'text/plain')).toBe(text);
    expect(linkOf(sent[0]!)).toBe(url);
  });

  it('a link pasted from another mailing is replaced with this recipient\'s own, with no second unsubscribe line', async () => {
    const foreign = `${PUBLIC}/host/openwop-app/public-email/u/tok%3Asomeone-else`;
    expect((await adapter('chain').send(msg('e1@x.test', { text: `Hi. Leave: ${foreign}`, html: `<p>Hi. <a href="${foreign}">Leave</a></p>` }))).sent).toBe(true);
    const url = linkOf(sent[0]!);
    expect(url).not.toBe(foreign);
    // ADR 1249 D3 — the postal line is added even here; a second Unsubscribe line is not.
    expect(part(sent[0]!, 'text/plain')).toBe(`Hi. Leave: ${url}\n\n--\nMailing address: ${POSTAL}`);
    expect(part(sent[0]!, 'text/html')).toBe(`<p>Hi. <a href="${url}">Leave</a></p><p>--<br>Mailing address: ${POSTAL}</p>`);
  });
});

describe('no working link, no marketing send', () => {
  it.each([['no public base', undefined], ['a base that is not https', 'http://app.example.test']])('%s: refused with a typed error, and transactional mail still goes', async (_label, base) => {
    if (base === undefined) delete process.env.OPENWOP_PUBLIC_BASE_URL; else process.env.OPENWOP_PUBLIC_BASE_URL = base;
    const m = msg('f1@x.test', { idempotencyKey: `k-nobase-${_label}` });
    expect(await adapter('chain').send(m)).toEqual({ sent: false, provider: 'sendgrid', error: 'email_unsubscribe_base_missing' });
    expect(await adapter('chain').send(msg(['f1@x.test', 'g1@x.test']))).toMatchObject({ sent: false, error: 'email_unsubscribe_base_missing' });
    expect(sent).toHaveLength(0);
    expect((await adapter().send(msg('f1@x.test', { purpose: 'transactional' }))).sent).toBe(true);
    // The refusal held nothing: once the address is set, the same send goes.
    process.env.OPENWOP_PUBLIC_BASE_URL = PUBLIC;
    expect((await adapter('chain').send(m)).sent).toBe(true);
  });
});
