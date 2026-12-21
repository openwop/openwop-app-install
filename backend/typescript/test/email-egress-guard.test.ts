/**
 * ADR 0655 D1 / D8 — the recipient egress guard seam and the send spine.
 *
 * Born-red on the pre-ADR adapter: it consulted nothing, so a suppressed or erased
 * address was mailed by every chain send, and a ledger RESERVATION (empty messageId)
 * read as a delivered send. Three groups:
 *   1. the seam's own posture (no guard ⇒ marketing refused, transactional proceeds);
 *   2. the email feature's registered guard through the REAL adapter and a real
 *      SendGrid mock — suppression, erasure tombstone, consent, and the clean path;
 *   3. D8 — a reservation is in-flight, not sent; a stale one is released.
 * Plus the review-B1 ratchet: `sendViaSmtp` has exactly ONE importer.
 *
 * Sabotage-witnessed (w9 grade-tests): the no-guard marketing refusal, a throwing
 * guard mapped to a refusal, the refused-address COUNT, the suppression / erasure /
 * consent legs of the email guard, the adapter consulting the guard at all, a refusal
 * taking a ledger reservation, a fresh reservation reading as sent, and a stale one not
 * being released each turn a case red.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { makeEmailAdapter, __providerBodyForTest, settleSmtpReservation } from '../src/host/emailAdapter.js';
import { __resetConnectionsStore, createSecretConnection } from '../src/features/connections/connectionsService.js';
import { setEmailSender } from '../src/features/email/emailService.js';
import { __resetRecipientEgressGuardsForTests, __registerPermissiveEgressGuardForTests, consultRecipientEgressGuard } from '../src/host/recipientEgressGuard.js';
import { registerEmailEgressGuard } from '../src/features/email/egressGuard.js';
import { addSuppression, removeSuppression } from '../src/features/crm/suppressionService.js';
import { deleteSubject, mergeConsentCategories, fullMarketingOptOut } from '../src/features/consent/consentService.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { createOrg } from '../src/host/accessControlService.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { reserveSend, priorSend, releaseSend, recordSend, sendTag, sweepExpiredEmailSent, markSendUnconfirmed } from '../src/host/emailSentLedger.js';

const T = 'tguard';

describe('ADR 0655 — recipient egress guard', () => {
  let sg: http.Server;
  let storage: Storage;
  let calls = 0;
  let hang = false;
  let fail500 = false;
  let reset = false;
  const bodies: string[] = [];

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
    process.env.OPENWOP_PUBLIC_BASE_URL = 'https://app.example.test'; // every marketing send carries an opt-out link on it
    const app = await createApp({ port: 18949, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    storage = app.locals.storage;
    await __resetConnectionsStore();
    sg = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        calls += 1; bodies.push(raw);
        if (hang) return; // ADR 1266 — the provider took it and never answered
        if (reset) { req.socket.destroy(); return; } // #7105 review — it took the request, then the connection dropped
        if (fail500) { res.writeHead(500); res.end(); return; }
        res.writeHead(202, { 'x-message-id': `sg-${calls}` }); res.end();
      });
    });
    await new Promise<void>((r) => sg.listen(0, '127.0.0.1', r));
    process.env.OPENWOP_SENDGRID_API_BASE = `http://127.0.0.1:${(sg.address() as AddressInfo).port}`;
    await setEmailSender(T, T, { postalAddress: 'Acme Ltd, 1 Test Street, Testville, TS 00001' }, 'u1'); // ADR 1249 — marketing email needs one
    await createSecretConnection({ tenantId: T, provider: 'sendgrid', kind: 'api_key', secret: 'SG.testkey', scope: 'user', userId: 'u1' });
    await storage.insertRun({ runId: 'run-guard', workflowId: 'w', tenantId: T, status: 'pending', inputs: null, metadata: {}, configurable: {}, createdAt: 'x', updatedAt: 'x' });
  });
  afterAll(async () => {
    delete process.env.OPENWOP_SENDGRID_API_BASE;
    delete process.env.OPENWOP_PUBLIC_BASE_URL;
    await new Promise<void>((r) => sg.close(() => r()));
  });
  beforeEach(() => { calls = 0; __resetRecipientEgressGuardsForTests(); registerEmailEgressGuard(); });

  const adapter = () => makeEmailAdapter({ storage, tenantId: T, runId: 'run-guard', actingUserId: 'u1', orgId: T });
  // A distinct subject per message keeps the derived ledger keys distinct (deterministic, no random).
  let seq = 0;
  const msg = (to: string, extra: Record<string, unknown> = {}) => ({ from: 'ops@acme.test', to, subject: `hi ${++seq}`, text: 'body', provider: 'sendgrid', ...extra });

  describe('1. the seam posture (review B3)', () => {
    it('no guard registered: a MARKETING send is refused, a TRANSACTIONAL one proceeds', async () => {
      __resetRecipientEgressGuardsForTests();
      const refused = await consultRecipientEgressGuard({ channel: 'email', tenantId: T, addresses: ['a@x.test'], purpose: 'marketing' });
      expect(refused).toEqual({ ok: false, code: 'email_egress_guard_missing', refused: 1 });
      const ok = await consultRecipientEgressGuard({ channel: 'email', tenantId: T, addresses: ['a@x.test'], purpose: 'transactional' });
      expect(ok).toEqual({ ok: true });
      // …and through the adapter: the refusal reaches the caller as a typed error, no provider call.
      const out = await adapter().send(msg('a@x.test'));
      expect(out).toMatchObject({ sent: false, error: 'email_egress_guard_missing' });
      expect(calls).toBe(0);
    });

    it('a guard that THROWS refuses (never a permission to send); the fold is all-or-nothing with a count', async () => {
      __resetRecipientEgressGuardsForTests();
      __registerPermissiveEgressGuardForTests('email');
      expect(await consultRecipientEgressGuard({ channel: 'email', tenantId: T, addresses: ['a@x.test', 'b@x.test'], purpose: 'marketing' })).toEqual({ ok: true });
      const { registerRecipientEgressGuard } = await import('../src/host/recipientEgressGuard.js');
      registerRecipientEgressGuard('email', async ({ address }) => { if (address.startsWith('b')) throw new Error('kv down'); return { ok: true }; });
      expect(await consultRecipientEgressGuard({ channel: 'email', tenantId: T, addresses: ['a@x.test', 'b@x.test', 'b2@x.test'], purpose: 'marketing' }))
        .toEqual({ ok: false, code: 'email_suppression_unreadable', refused: 2 });
    });
  });

  describe('2. the email feature guard through the REAL adapter', () => {
    it('a clean address is sent (positive control)', async () => {
      const out = await adapter().send(msg('clean@x.test'));
      expect(out.sent).toBe(true);
      expect(calls).toBe(1);
    });

    it('a SUPPRESSED address is refused for marketing AND transactional (bounce/complaint apply to every purpose), no provider call', async () => {
      await addSuppression(T, 'gone@x.test', 'manual', 'test', 'test'); // 'manual' so the finally can lift it; kind is irrelevant to the guard
      try {
        expect(await adapter().send(msg('Gone@X.test'))).toMatchObject({ sent: false, error: 'email_recipient_suppressed' });
        expect(await adapter().send(msg('gone@x.test', { purpose: 'transactional' }))).toMatchObject({ sent: false, error: 'email_recipient_suppressed' });
        // A transactional message is ONE provider message, so one suppressed cc refuses it whole.
        // (A marketing one is a message per person: `marketing-unsubscribe-every-send.test.ts`.)
        expect(await adapter().send(msg('clean2@x.test', { cc: 'gone@x.test', purpose: 'transactional' }))).toMatchObject({ sent: false, error: 'email_recipient_suppressed' });
        expect(calls).toBe(0);
        // (that a refusal holds no ledger reservation is the dedicated case below)
      } finally { await removeSuppression(T, 'gone@x.test'); }
    });

    it('an ERASED address (real deleteSubject tombstone, raw and folded forms) is refused', async () => {
      await deleteSubject(T, 'Erased@X.test');
      expect(await adapter().send(msg('erased@x.test'))).toMatchObject({ sent: false, error: 'email_recipient_erased' });
      expect(await adapter().send(msg('Erased@X.test', { purpose: 'transactional' }))).toMatchObject({ sent: false, error: 'email_recipient_erased' });
      expect(calls).toBe(0);
    });

    it('a contact who opted OUT of marketing email is refused for marketing; a transactional send still goes', async () => {
      const toggle = getToggleDefault('consent')!;
      await saveConfig({ ...toggle, status: 'on' }, 'test'); // consent OFF is permissive by design
      try {
        const c = await createContact({ tenantId: T, name: 'NC', email: 'nc@x.test', stage: 'lead' });
        await mergeConsentCategories({ tenantId: T, subjectKey: c.contactId, categories: fullMarketingOptOut(), source: 'test' });
        expect(await adapter().send(msg('nc@x.test'))).toMatchObject({ sent: false, error: 'email_recipient_no_consent' });
        expect(calls).toBe(0);
        expect((await adapter().send(msg('nc@x.test', { purpose: 'transactional' }))).sent, 'the consent leg is marketing-only').toBe(true);
        expect(calls).toBe(1);
      } finally { await saveConfig(toggle, 'test'); }
    });

    it('ADR 1256 P3: one address held by contacts in several clients — a marketing send needs every one of them to allow it', async () => {
      const toggle = getToggleDefault('consent')!;
      await saveConfig({ ...toggle, status: 'on' }, 'test');
      try {
        const orgId = (await createOrg({ tenantId: T, createdBy: T, name: 'Client A' })).orgId;
        const none = await createContact({ tenantId: T, name: 'Pat', email: 'pat@x.test', stage: 'lead' });
        const inA = await createContact({ tenantId: T, orgId, name: 'Pat A', email: 'pat@x.test', stage: 'lead' });
        // An opt-in on the not-assigned contact alone is not enough while client A's has none.
        await mergeConsentCategories({ tenantId: T, subjectKey: none.contactId, categories: { 'marketing.email': true }, source: 'test' });
        expect(await adapter().send(msg('pat@x.test'))).toMatchObject({ sent: false, error: 'email_recipient_no_consent' });
        await mergeConsentCategories({ tenantId: T, subjectKey: inA.contactId, categories: { 'marketing.email': true }, source: 'test' });
        expect((await adapter().send(msg('pat@x.test'))).sent, 'both allow it').toBe(true);
        expect(calls).toBe(1);
        // The person said no to client A: the send names no client yet (P5), so it does not go.
        await mergeConsentCategories({ tenantId: T, subjectKey: inA.contactId, categories: fullMarketingOptOut(), source: 'test' });
        expect(await adapter().send(msg('Pat@X.test'))).toMatchObject({ sent: false, error: 'email_recipient_no_consent' });
        expect(calls).toBe(1);
      } finally { await saveConfig(toggle, 'test'); }
    });

    it('a refusal never holds a ledger reservation (a later clean retry of the same key sends)', async () => {
      await addSuppression(T, 'later@x.test', 'manual', 'test', 'test');
      const m = msg('later@x.test', { idempotencyKey: 'k-later' });
      try { expect((await adapter().send(m)).sent).toBe(false); expect(await priorSend(`${T}:k-later`)).toBeNull(); }
      finally { await removeSuppression(T, 'later@x.test'); }
      expect((await adapter().send(m)).sent).toBe(true);
      expect(calls).toBe(1);
    });
  });

  describe('3. D8 — a reservation is in-flight, not sent', () => {
    it('a FRESH reservation answers email_send_in_flight and never reaches the provider', async () => {
      const key = `${T}:k-inflight`;
      expect(await reserveSend({ key, tenantId: T, provider: 'sendgrid', messageId: '', createdAt: new Date().toISOString() })).toBe('reserved');
      try {
        const out = await adapter().send(msg('inflight@x.test', { idempotencyKey: 'k-inflight' }));
        expect(out).toMatchObject({ sent: false, error: 'email_send_in_flight' });
        expect(calls).toBe(0);
      } finally { await releaseSend(key); }
    });

    it('a STALE reservation (a crashed send) is released and the retry reaches the provider', async () => {
      const key = `${T}:k-stale`;
      const old = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      expect(await reserveSend({ key, tenantId: T, provider: 'sendgrid', messageId: '', createdAt: old })).toBe('reserved');
      const out = await adapter().send(msg('stale@x.test', { idempotencyKey: 'k-stale' }));
      expect(out.sent).toBe(true);
      expect(calls).toBe(1);
      expect((await priorSend(key))?.messageId).toBe('sg-1');
    });
  });

  describe('4. ADR 1266 — a timed-out send is unconfirmed, never resent', () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    beforeEach(() => { hang = false; fail500 = false; reset = false; bodies.length = 0; vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(300)); });
    afterEach(() => { hang = false; vi.restoreAllMocks(); });

    it('a provider that took the request and never answered leaves an `unknown` row carrying the tag it was sent', async () => {
      hang = true;
      const out = await adapter().send(msg('slow@x.test', { idempotencyKey: 'k-slow' }));
      expect(out).toMatchObject({ sent: false, error: 'email_unconfirmed' });
      expect(calls).toBe(1);
      const row = await priorSend(`${T}:k-slow`);
      expect(row).toMatchObject({ state: 'unknown', messageId: '', tag: sendTag(`${T}:k-slow`) });
      expect(Date.parse(row!.unknownAt!)).toBeGreaterThan(0);
      // D1: the provider saw only the digest, in custom_args, never the tenant or key.
      const sent = JSON.parse(bodies[0]!) as { custom_args?: { owp_send?: string } };
      expect(sent.custom_args?.owp_send).toBe(row!.tag);
      expect(bodies[0]).not.toContain('k-slow');
    });

    it('a retry of an unconfirmed send never reaches the provider, even long after (not a stale reservation)', async () => {
      const key = `${T}:k-unk-old`;
      const old = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
      await recordSend({ key, tenantId: T, provider: 'sendgrid', messageId: '', createdAt: old, state: 'unknown', unknownAt: old, tag: sendTag(key) });
      const out = await adapter().send(msg('old@x.test', { idempotencyKey: 'k-unk-old' }));
      expect(out).toMatchObject({ sent: false, error: 'email_unconfirmed' });
      expect(calls).toBe(0);
      expect((await priorSend(key))?.state).toBe('unknown');
    });

    it('a provider that answers an error still releases, so a retry sends (only a timeout is unconfirmed)', async () => {
      fail500 = true;
      const first = await adapter().send(msg('err@x.test', { idempotencyKey: 'k-500' }));
      expect(first.sent).toBe(false);
      expect(first.error).not.toBe('email_unconfirmed');
      expect(await priorSend(`${T}:k-500`)).toBeNull();
      fail500 = false;
      expect((await adapter().send(msg('err@x.test', { idempotencyKey: 'k-500' }))).sent).toBe(true);
    });

    it('the ledger sweep keeps an unconfirmed row past the retention TTL, and deletes an accepted one', async () => {
      const ancient = new Date(Date.now() - 400 * 24 * 3600 * 1000).toISOString();
      await recordSend({ key: `${T}:k-sw-u`, tenantId: T, provider: 'sendgrid', messageId: '', createdAt: ancient, state: 'unknown', unknownAt: ancient });
      await recordSend({ key: `${T}:k-sw-s`, tenantId: T, provider: 'sendgrid', messageId: 'sg-x', createdAt: ancient });
      await sweepExpiredEmailSent();
      expect((await priorSend(`${T}:k-sw-u`))?.state).toBe('unknown');
      expect(await priorSend(`${T}:k-sw-s`)).toBeNull();
    });

    it('a request that never reached the provider (connection refused) releases, so a retry sends', async () => {
      const closed = http.createServer();
      await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
      const deadPort = (closed.address() as AddressInfo).port;
      await new Promise<void>((r) => closed.close(() => r()));
      const live = process.env.OPENWOP_SENDGRID_API_BASE;
      process.env.OPENWOP_SENDGRID_API_BASE = `http://127.0.0.1:${deadPort}`;
      try {
        const out = await adapter().send(msg('refused@x.test', { idempotencyKey: 'k-refused' }));
        expect(out).toMatchObject({ sent: false, error: 'email_request_failed' });
        expect(await priorSend(`${T}:k-refused`), 'not unconfirmed: nothing reached the provider').toBeNull();
      } finally { process.env.OPENWOP_SENDGRID_API_BASE = live; }
      expect((await adapter().send(msg('refused@x.test', { idempotencyKey: 'k-refused' }))).sent).toBe(true);
    });

    // Post-merge review of #7105 — only a failed DIAL releases (`connectFailed`). A connection
    // that drops after the provider read the request may follow an accepted send.
    it('a connection that drops after the provider read the request is unconfirmed and never resent', async () => {
      reset = true;
      try {
        const out = await adapter().send(msg('reset@x.test', { idempotencyKey: 'k-reset' }));
        expect(out).toMatchObject({ sent: false, error: 'email_unconfirmed' });
        expect(calls, 'the provider read the request').toBe(1);
        expect((await priorSend(`${T}:k-reset`))?.state, 'kept as unknown, not released').toBe('unknown');
      } finally { reset = false; }
      expect(await adapter().send(msg('reset@x.test', { idempotencyKey: 'k-reset' }))).toMatchObject({ sent: false, error: 'email_unconfirmed' });
      expect(calls, 'the retry never reaches the provider').toBe(1);
    });

    // Post-merge review of #7105 — a provider event settled an unknown send as BOUNCED. The
    // row now carries a message id, and it used to read as a delivery.
    it('a send a provider event settled as bounced reads as bounced: not sent, not released, not resent', async () => {
      const key = `${T}:k-bounced`;
      const at = new Date(Date.now() - 60_000).toISOString();
      await recordSend({ key, tenantId: T, provider: 'sendgrid', messageId: 'event:sendgrid', createdAt: at, tag: sendTag(key), settledBy: 'provider_event', settledAs: 'bounced' });
      expect(await adapter().send(msg('bounce@x.test', { idempotencyKey: 'k-bounced' }))).toMatchObject({ sent: false, error: 'email_bounced' });
      expect(calls).toBe(0);
      expect((await priorSend(key))?.settledAs, 'the settled row is kept').toBe('bounced');
      // A settled delivery still reads as sent (positive control).
      await recordSend({ key: `${T}:k-settled-sent`, tenantId: T, provider: 'sendgrid', messageId: 'event:sendgrid', createdAt: at, settledBy: 'provider_event', settledAs: 'sent' });
      expect((await adapter().send(msg('ok@x.test', { idempotencyKey: 'k-settled-sent' }))).sent).toBe(true);
    });

    it('marking a send unconfirmed never touches one the provider accepted, or one already unconfirmed', async () => {
      const key = `${T}:k-accepted`;
      await recordSend({ key, tenantId: T, provider: 'sendgrid', messageId: 'sg-ok', createdAt: new Date().toISOString() });
      expect(await markSendUnconfirmed(key)).toBe(false);
      expect(await priorSend(key)).toMatchObject({ messageId: 'sg-ok' });
      expect((await priorSend(key))?.state).toBeUndefined();
      const unk = `${T}:k-already`;
      const at = new Date(Date.now() - 60_000).toISOString();
      await recordSend({ key: unk, tenantId: T, provider: 'sendgrid', messageId: '', createdAt: at, state: 'unknown', unknownAt: at });
      expect(await markSendUnconfirmed(unk)).toBe(false);
      expect((await priorSend(unk))?.unknownAt, 'the first unconfirmed time is kept').toBe(at);
    });

    it('SMTP: a socket timeout leaves the reservation unconfirmed; any other failure releases it; a send keeps it', async () => {
      const reserve = async (k: string) => { expect(await reserveSend({ key: k, tenantId: T, provider: 'smtp', messageId: '', createdAt: new Date().toISOString() })).toBe('reserved'); };
      await reserve(`${T}:k-smtp-u`);
      await settleSmtpReservation(`${T}:k-smtp-u`, { sent: false, error: 'email_unconfirmed' });
      expect((await priorSend(`${T}:k-smtp-u`))?.state).toBe('unknown');
      await reserve(`${T}:k-smtp-f`);
      await settleSmtpReservation(`${T}:k-smtp-f`, { sent: false, error: 'email_request_failed' });
      expect(await priorSend(`${T}:k-smtp-f`)).toBeNull();
      await reserve(`${T}:k-smtp-s`);
      await settleSmtpReservation(`${T}:k-smtp-s`, { sent: true });
      expect(await priorSend(`${T}:k-smtp-s`)).not.toBeNull();
    });

    it('Postmark carries the tag as Metadata', async () => {
      const body = JSON.parse(__providerBodyForTest('postmark', { from: 'a@x.test', to: 'b@x.test', subject: 's', text: 't' }, 'marketing', 'abc123')) as { Metadata?: Record<string, string> };
      expect(body.Metadata).toEqual({ owp_send: 'abc123' });
      expect(JSON.parse(__providerBodyForTest('postmark', { from: 'a@x.test', to: 'b@x.test', subject: 's', text: 't' })).Metadata).toBeUndefined();
    });
  });

  it('review B1 ratchet — `sendViaSmtp` has exactly ONE importer (the adapter); a second is a fourth egress path', () => {
    const root = join(process.cwd(), 'src');
    const importers: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('smtpSend.ts') && /from '\.{1,2}\/(?:host\/)?smtpSend\.js'/.test(readFileSync(p, 'utf-8'))) importers.push(p.slice(root.length + 1));
      }
    };
    walk(root);
    expect(importers.sort()).toEqual(['host/emailAdapter.ts']);
    // ADR 1266 D2 — and that one importer settles the ledger from every SMTP outcome
    // (a source check: no test can drive a live SMTP socket timeout cheaply).
    const adapterSrc = readFileSync(join(root, 'host/emailAdapter.ts'), 'utf-8');
    expect(adapterSrc).toMatch(/const out = await sendViaSmtp\([^)]*\);\s*await settleSmtpReservation\(key, out\);/);
  });
});
