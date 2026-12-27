/**
 * The booking emails: their copy (ADR 0905 P3, four product locales) and their delivery.
 *
 * Delivery runs the real claim / reschedule / cancel through the transactional seam, the
 * email feature's own transport and a fake SendGrid. Until 2026-12-22 every one of these
 * emails went to a console stub that delivers nothing.
 *
 * Sabotage-witnessed: see the PR; each case names what turns it red.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createOrg } from '../src/host/accessControlService.js';
import { emailAttachmentProblem, EMAIL_ATTACHMENT_MAX_BYTES } from '../src/host/emailAttachments.js';
import { __providerBodyForTest, makeEmailAdapter, type EmailSendArgs } from '../src/host/emailAdapter.js';
import { __resetConnectionsStore, createSecretConnection } from '../src/features/connections/connectionsService.js';
import { deleteSubject } from '../src/features/consent/consentService.js';
import { setSenderAddress } from '../src/features/email/emailService.js';
import { createBookingLink, type BookingLink } from '../src/features/crm/entities/bookingLinks.js';
import { cancelBooking, claimSlot, rescheduleBooking, type ClaimOutput } from '../src/features/crm/bookingService.js';
import { renderTransactional, sendTransactionalEmail, TRANSACTIONAL_LOCALES } from '../src/host/transactionalEmail.js';
import { BOOKING_CONFIRMED_KIND, BOOKING_CANCELLED_KIND, registerBookingTransactionalTemplates } from '../src/features/crm/bookingTemplates.js';

registerBookingTransactionalTemplates();
const confirmed = { title: 'Intro call', startUtcMs: Date.UTC(2026, 10, 1, 15), timeZone: 'America/New_York', videoLink: 'https://meet.example/x', manageUrl: 'https://app.example/m/t' };
const lead: Record<string, string> = {
  en: 'Your booking for "Intro call" is confirmed.', es: 'Tu reserva de «Intro call» está confirmada.',
  fr: 'Votre réservation pour « Intro call » est confirmée.', 'pt-BR': 'Sua reserva de "Intro call" está confirmada.',
};

describe('crm.booking-confirmed / crm.booking-cancelled — four locales', () => {
  for (const locale of TRANSACTIONAL_LOCALES) {
    it(locale, () => {
      expect(renderTransactional(BOOKING_CONFIRMED_KIND, confirmed, { locale }).text.split('\n')[0]).toBe(lead[locale]);
    });
  }
  it('the english copy, with the time in the given zone and the zone named', () => {
    const at = { startUtcMs: Date.UTC(2026, 10, 1, 15), timeZone: 'UTC' };
    const old = { previousStartUtcMs: at.startUtcMs, timeZone: 'Asia/Tokyo' };
    expect(renderTransactional(BOOKING_CONFIRMED_KIND, confirmed, { locale: 'en' })).toMatchObject({
      subject: 'Confirmed: Intro call',
      text: ['Your booking for "Intro call" is confirmed.', 'When: Sunday, November 1, 2026 at 10:00 AM Eastern Standard Time', 'Join: https://meet.example/x', 'Reschedule or cancel: https://app.example/m/t'].join('\n'),
    });
    expect(renderTransactional(BOOKING_CONFIRMED_KIND, { title: 'T', ...at }, { locale: 'en' }).text)
      .toBe(['Your booking for "T" is confirmed.', 'When: Sunday, November 1, 2026 at 3:00 PM Coordinated Universal Time'].join('\n'));
    expect(renderTransactional(BOOKING_CANCELLED_KIND, { title: 'T', rescheduled: false, ...old }, { locale: 'en' }))
      .toMatchObject({ subject: 'Cancelled: T', text: 'Your booking for "T" has been cancelled.' });
    const moved = renderTransactional(BOOKING_CANCELLED_KIND, { title: 'T', rescheduled: true, ...old }, { locale: 'en' });
    expect(moved.subject).toBe('Rescheduled: T');
    expect(moved.text).toContain('(Monday, November 2, 2026 at 12:00 AM Japan Standard Time)');
  });
});

describe('booking emails leave the host', () => {
  const T = 't-booking-mail';
  const HOST = 'user:host-1';
  const DAY = 86_400_000;
  /** 10:00 UTC, three days out. */
  const SLOT = (Math.floor(Date.now() / DAY) + 3) * DAY + 10 * 3_600_000;
  const HOUR = 3_600_000;
  interface SgBody { from: { email: string }; subject: string; personalizations: Array<{ to: Array<{ email: string }> }>; content: Array<{ value: string }>; attachments?: Array<{ content: string; type: string; filename: string }> }
  let storage: Storage;
  let app: http.Server;
  let base = '';
  let sg: http.Server;
  let sent: SgBody[] = [];
  let sgStatus = 202;
  const saved = { base: process.env.OPENWOP_PUBLIC_BASE_URL, sg: process.env.OPENWOP_SENDGRID_API_BASE, priv: process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE };
  const restore = (k: string, v: string | undefined): void => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
    const created = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    storage = created.locals.storage as Storage;
    app = created.listen(0, '127.0.0.1');
    await new Promise<void>((r) => app.once('listening', () => r()));
    base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const crm = getToggleDefault('crm');
    if (crm) await saveConfig({ ...crm, status: 'on' }, 'test');
    await __resetConnectionsStore();
    sg = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        if (sgStatus === 202) sent.push(JSON.parse(raw) as SgBody);
        res.writeHead(sgStatus, { 'x-message-id': `sg-${sent.length}` });
        res.end();
      });
    });
    await new Promise<void>((r) => sg.listen(0, '127.0.0.1', () => r()));
    process.env.OPENWOP_SENDGRID_API_BASE = `http://127.0.0.1:${(sg.address() as AddressInfo).port}`;
    await createSecretConnection({ tenantId: T, provider: 'sendgrid', kind: 'api_key', secret: 'SG.booking', scope: 'user', userId: HOST });
  });
  beforeEach(() => { sent = []; sgStatus = 202; process.env.OPENWOP_PUBLIC_BASE_URL = 'https://app.hart.test'; });
  afterAll(async () => {
    restore('OPENWOP_PUBLIC_BASE_URL', saved.base); restore('OPENWOP_SENDGRID_API_BASE', saved.sg); restore('OPENWOP_WEBHOOK_ALLOW_PRIVATE', saved.priv);
    await new Promise<void>((r) => sg.close(() => r()));
    await new Promise<void>((r) => app.close(() => r()));
  });

  /** A published link whose org can send, unless `sender` is false. */
  async function bookable(opts: { sender?: boolean; ownerUserId?: string; timezone?: string } = {}): Promise<BookingLink> {
    const org = await createOrg({ tenantId: T, createdBy: HOST, name: 'Hart' });
    if (opts.sender !== false) await setSenderAddress(T, org.orgId, 'notices@hart.test', HOST);
    return createBookingLink({
      tenantId: T, orgId: org.orgId, ownerUserId: opts.ownerUserId ?? HOST, title: 'Intro call', status: 'published', timezone: opts.timezone ?? 'UTC',
      weeklyHours: Array.from({ length: 7 }, (_, day) => ({ day, start: '00:00', end: '23:00' })), durations: [30], createdBy: HOST,
    });
  }
  const book = (link: BookingLink, slot: number, email: string, idempotencyKey?: string): Promise<ClaimOutput> =>
    claimSlot(link, { slotStartUtcMs: slot, durationMin: 30, inviteeName: 'Ana', inviteeEmail: email, ...(idempotencyKey ? { idempotencyKey } : {}), baseUrl: 'https://page.test', nowMs: Date.now() });
  const icsOf = (m: SgBody | undefined): string => Buffer.from(m?.attachments?.[0]?.content ?? '', 'base64').toString('utf8');
  const toOf = (m: SgBody | undefined): string | undefined => m?.personalizations[0]?.to[0]?.email;
  const textOf = (m: SgBody | undefined): string => m?.content[0]?.value ?? '';

  it('a public claim mails one confirmation with the calendar file, says so, and a retry mails nothing', async () => {
    const link = await bookable();
    const post = async (): Promise<{ status: number; body: { confirmationEmailed?: boolean; manageUrl?: string } }> => {
      const res = await fetch(`${base}/host/openwop-app/public-book/${link.slug}/claim`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'one-visit' },
        body: JSON.stringify({ slotStartUtcMs: SLOT, durationMin: 30, inviteeName: 'Ana', inviteeEmail: 'ana@client.test' }),
      });
      return { status: res.status, body: await res.json() as { confirmationEmailed?: boolean; manageUrl?: string } };
    };
    const first = await post();
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.confirmationEmailed).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.from.email).toBe('notices@hart.test');
    expect(toOf(sent[0])).toBe('ana@client.test');
    expect(sent[0]?.subject).toBe('Confirmed: Intro call');
    expect(textOf(sent[0])).toContain(first.body.manageUrl ?? 'no manage link in the response');
    expect(sent[0]?.attachments).toMatchObject([{ filename: 'invite.ics', type: 'text/calendar' }]);
    expect(icsOf(sent[0])).toContain('METHOD:REQUEST');

    const retry = await post();
    expect(retry.status).toBe(200);
    expect(retry.body.confirmationEmailed, 'it did go out, on the first attempt').toBe(true);
    expect(sent, 'the retry mailed nobody').toHaveLength(1);
  });

  it('a send the provider refuses is reported, the booking stands, and a retry of the claim mails it', async () => {
    const link = await bookable();
    sgStatus = 500;
    const failed = await book(link, SLOT + HOUR, 'bea@client.test', 'refused');
    expect(failed.booking.status).toBe('confirmed');
    expect(failed.confirmationEmailed, 'a transport exists, but nothing was accepted').toBe(false);
    sgStatus = 202;
    const retry = await book(link, SLOT + HOUR, 'bea@client.test', 'refused');
    expect(retry).toMatchObject({ replayed: true, confirmationEmailed: true });
    expect(sent.map(toOf)).toEqual(['bea@client.test']);
  });

  it('no sender address, no connection, an erased visitor, or an address that is not one address: booked, not mailed, and said so', async () => {
    const noSender = await bookable({ sender: false });
    expect((await book(noSender, SLOT + 2 * HOUR, 'c1@client.test')).confirmationEmailed).toBe(false);
    const noConnection = await bookable({ ownerUserId: 'user:not-connected' });
    expect((await book(noConnection, SLOT + 2 * HOUR, 'c2@client.test')).confirmationEmailed).toBe(false);
    const link = await bookable();
    await deleteSubject(T, 'gone@client.test');
    expect((await book(link, SLOT + 3 * HOUR, 'gone@client.test')).confirmationEmailed).toBe(false);
    expect((await book(link, SLOT + 4 * HOUR, 'x,<gone@client.test>')).confirmationEmailed).toBe(false);
    expect(sent).toHaveLength(0);
    // Positive control: the same link does mail someone else.
    expect((await book(link, SLOT + 5 * HOUR, 'c3@client.test')).confirmationEmailed).toBe(true);
  });

  it('without a configured public origin the email carries no manage link: request headers never choose it', async () => {
    delete process.env.OPENWOP_PUBLIC_BASE_URL;
    const link = await bookable();
    const res = await fetch(`${base}/host/openwop-app/public-book/${link.slug}/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-host': 'evil.test' },
      body: JSON.stringify({ slotStartUtcMs: SLOT + 6 * HOUR, durationMin: 30, inviteeName: 'V', inviteeEmail: 'victim@client.test' }),
    });
    expect(res.status).toBe(201);
    expect(sent).toHaveLength(1);
    expect(textOf(sent[0])).toContain('is confirmed');
    expect(JSON.stringify(sent[0])).not.toContain('evil.test');
    expect(textOf(sent[0])).not.toContain('/book/manage/');
  });

  it('a move mails the new time and withdraws the old one; a cancellation is mailed; the freed time mails its next visitor', async () => {
    const link = await bookable();
    const from = SLOT + 7 * HOUR;
    const to = SLOT + 8 * HOUR;
    const { booking } = await book(link, from, 'dan@client.test');
    sent = [];
    const moved = await rescheduleBooking(booking.bookingId, to, 'https://page.test', Date.now());
    expect(moved?.confirmationEmailed).toBe(true);
    expect(sent.map((m) => m.subject)).toEqual(['Confirmed: Intro call', 'Rescheduled: Intro call']);
    expect(icsOf(sent[1])).toContain('METHOD:CANCEL');
    expect(icsOf(sent[1])).toContain(`UID:${booking.bookingId}`.slice(0, 60));

    sent = [];
    await cancelBooking(moved!.booking.bookingId, Date.now());
    await cancelBooking(moved!.booking.bookingId, Date.now());
    expect(sent.map((m) => m.subject)).toEqual(['Cancelled: Intro call']);
    expect(icsOf(sent[0])).toContain('METHOD:CANCEL');

    // The booking id is the slot, so this visitor's booking carries the id already mailed above.
    sent = [];
    const next = await book(link, to, 'eve@client.test');
    expect(next.booking.bookingId).toBe(moved!.booking.bookingId);
    expect(next.confirmationEmailed).toBe(true);
    expect(sent.map(toOf)).toEqual(['eve@client.test']);
  });

  /** A public call from its own client address, so one test's calls never spend another's. */
  const pub = async (path: string, ip: string, body: Record<string, unknown>): Promise<{ status: number; body: { confirmationEmailed?: boolean; manageUrl?: string } }> => {
    const res = await fetch(`${base}/host/openwop-app/public-book/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as { confirmationEmailed?: boolean; manageUrl?: string } };
  };
  const form = (slot: number, email: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({ slotStartUtcMs: slot, durationMin: 30, inviteeName: 'Ana', inviteeEmail: email, ...more });

  it('the times are in the visitor\'s zone, kept through a move, or in the booking link\'s zone when none was sent', async () => {
    const link = await bookable({ timezone: 'America/New_York' });
    const slot = SLOT + DAY + 5 * HOUR; // its own day: every link here is one host's calendar
    const first = await pub(`${link.slug}/claim`, '203.0.113.1', form(slot, 'kei@client.test', { inviteeTimezone: 'Asia/Tokyo' }));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(textOf(sent[0])).toMatch(/When: .* 12:00 AM Japan Standard Time/);
    const token = first.body.manageUrl?.split('/').pop() ?? '';
    expect((await pub(`manage/${token}/reschedule`, '203.0.113.1', { slotStartUtcMs: slot + HOUR })).status).toBe(200);
    expect(textOf(sent[1])).toMatch(/When: .* 1:00 AM Japan Standard Time/);
    expect(textOf(sent[2])).toMatch(/previous time \(.* 12:00 AM Japan Standard Time\)/);
    // Neither a missing zone nor one that is not a zone loses the booking.
    expect((await pub(`${link.slug}/claim`, '203.0.113.1', form(slot + 2 * HOUR, 'l1@client.test'))).status).toBe(201);
    expect((await pub(`${link.slug}/claim`, '203.0.113.1', form(slot + 3 * HOUR, 'l2@client.test', { inviteeTimezone: 'Mars/Olympus' }))).status).toBe(201);
    expect(sent.slice(3).map(textOf)).toEqual([expect.stringMatching(/When: .* Eastern (Standard|Daylight) Time/), expect.stringMatching(/When: .* Eastern (Standard|Daylight) Time/)]);
  });

  it('booking and cancelling over and over stops mailing the address, and the booking still stands', async () => {
    const link = await bookable();
    const slot = SLOT + 2 * DAY;
    for (let i = 0; i < 4; i += 1) {
      const out = await book(link, slot, i % 2 ? 'Flood+x@client.test' : 'flood@client.test');
      expect(out.confirmationEmailed).toBe(true);
      await cancelBooking(out.booking.bookingId, Date.now());
    }
    expect(sent).toHaveLength(8);
    const over = await book(link, slot, 'flood+new@client.test');
    expect(over.booking.status).toBe('confirmed');
    expect(over.confirmationEmailed, 'over the limit, and said so').toBe(false);
    expect(sent).toHaveLength(8);
    expect((await book(link, slot + HOUR, 'someone-else@client.test')).confirmationEmailed).toBe(true);
  });

  it('retrying a booking whose email went out uses none of the address limit and always says it was mailed', async () => {
    const link = await bookable();
    const slot = SLOT + 2 * DAY + 3 * HOUR;
    for (let i = 0; i < 10; i += 1) expect((await book(link, slot, 'retry@client.test', 'again')).confirmationEmailed, `attempt ${i + 1}`).toBe(true);
    expect((await book(link, slot + HOUR, 'retry@client.test')).confirmationEmailed).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it('requests that get no time do not use up the booking page for real visitors', async () => {
    const cap = process.env.OPENWOP_CRM_BOOKING_DAILY_CAP;
    process.env.OPENWOP_CRM_BOOKING_DAILY_CAP = '2'; // the page takes 6 bookings and moves a day
    try {
      const link = await bookable();
      const slot = SLOT + 5 * DAY;
      const mine = await pub(`${link.slug}/claim`, '203.0.113.20', form(slot, 'o1@client.test'));
      expect(mine.status, JSON.stringify(mine.body)).toBe(201);
      const token = mine.body.manageUrl?.split('/').pop() ?? '';
      for (let i = 0; i < 4; i += 1) {
        expect((await pub(`${link.slug}/claim`, '203.0.113.20', form(slot + HOUR, 'not-an-address'))).status).toBe(400);
        expect((await pub(`${link.slug}/claim`, '203.0.113.20', { ...form(slot + HOUR, 'x@client.test'), durationMin: 45 })).status).toBe(400);
        expect((await pub(`${link.slug}/claim`, '203.0.113.20', form(slot, 'x@client.test'))).status, 'a taken time').toBe(409);
        expect((await pub(`manage/${token}/reschedule`, '203.0.113.20', { slotStartUtcMs: slot + HOUR + 60_000 })).status, 'a time not offered').toBe(409);
      }
      expect((await pub(`${link.slug}/claim`, '203.0.113.21', form(slot + HOUR, 'o2@client.test'))).status).toBe(201);
    } finally { restore('OPENWOP_CRM_BOOKING_DAILY_CAP', cap); }
  });

  it('one visitor address is refused after 30 calls, across booking, moving and cancelling; another is not', async () => {
    const link = await bookable();
    const paths = [`${link.slug}/claim`, 'manage/nope/cancel', 'manage/nope/reschedule'];
    for (let i = 0; i < 30; i += 1) expect((await pub(paths[i % 3]!, '203.0.113.2', {})).status).not.toBe(429);
    for (const p of paths) expect((await pub(p, '203.0.113.2', {})).status, p).toBe(429);
    expect((await pub(`${link.slug}/claim`, '203.0.113.3', form(SLOT + 3 * DAY, 'm@client.test'))).status).toBe(201);
  });

  it('one link takes three times its daily cap in bookings and moves, cancelled ones included; cancelling still works', async () => {
    const cap = process.env.OPENWOP_CRM_BOOKING_DAILY_CAP;
    process.env.OPENWOP_CRM_BOOKING_DAILY_CAP = '2'; // 6 bookings and moves; at most one stands here, so the cap itself never bites
    try {
      const link = await bookable();
      const slot = SLOT + 4 * DAY;
      const tokenOf = (r: { body: { manageUrl?: string } }): string => r.body.manageUrl?.split('/').pop() ?? '';
      for (let i = 0; i < 4; i += 1) {
        const r = await pub(`${link.slug}/claim`, `203.0.113.${10 + i}`, form(slot, `n${i}@client.test`));
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        expect((await pub(`manage/${tokenOf(r)}/cancel`, `203.0.113.${10 + i}`, {})).status).toBe(200);
      }
      const last = await pub(`${link.slug}/claim`, '203.0.113.15', form(slot, 'n5@client.test'));
      expect(last.status).toBe(201);
      const moved = await pub(`manage/${tokenOf(last)}/reschedule`, '203.0.113.15', { slotStartUtcMs: slot + HOUR });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect((await pub(`manage/${tokenOf(moved)}/reschedule`, '203.0.113.15', { slotStartUtcMs: slot + 2 * HOUR })).status).toBe(429);
      expect((await pub(`manage/${tokenOf(moved)}/cancel`, '203.0.113.15', {})).status).toBe(200);
      expect((await pub(`${link.slug}/claim`, '203.0.113.16', form(slot, 'n6@client.test'))).status).toBe(429);
    } finally { restore('OPENWOP_CRM_BOOKING_DAILY_CAP', cap); }
  });

  it('only one small calendar file may be attached, at the seam and at the adapter, on a transactional host send', async () => {
    const ics = { filename: 'invite.ics', content: 'BEGIN:VCALENDAR', contentType: 'text/calendar' as const };
    expect(emailAttachmentProblem([ics])).toBeNull();
    const bad: Array<[unknown, string]> = [
      ['x', 'not_a_list'], [[ics, ics], 'too_many'], [[null], 'malformed'], [[{ ...ics, contentType: 'text/html' }], 'type_not_allowed'],
      [[{ ...ics, filename: 'a\r\nBcc: x' }], 'filename_invalid'], [[{ ...ics, filename: '../x' }], 'filename_invalid'],
      [[{ ...ics, content: 'é'.repeat(EMAIL_ATTACHMENT_MAX_BYTES / 2 + 1) }], 'too_large'],
    ];
    for (const [value, problem] of bad) expect(emailAttachmentProblem(value)).toBe(problem);

    const link = await bookable();
    const context = { tenantId: T, orgId: link.orgId, actingUserId: HOST };
    expect(await sendTransactionalEmail({ to: 'f@client.test', subject: 's', text: 't', context, attachments: [ics, ics] })).toEqual({ sent: false, reason: 'invalid_attachment' });
    const args: EmailSendArgs = { from: 'notices@hart.test', to: 'f@client.test', subject: 's', text: 't', provider: 'sendgrid', purpose: 'transactional', attachments: [ics] };
    const refused = { sent: false, error: 'email_attachment_invalid' };
    expect(await makeEmailAdapter({ storage, runId: 'r', ...context }).send({ ...args, attachments: [ics, ics] })).toMatchObject(refused);
    expect(await makeEmailAdapter({ storage, runId: 'r', ...context }).send({ ...args, purpose: 'marketing' })).toMatchObject(refused);
    expect(await makeEmailAdapter({ storage, runId: 'r', ...context, lane: 'chain' }).send(args)).toMatchObject(refused);
    expect(sent).toHaveLength(0);
    expect(JSON.parse(__providerBodyForTest('postmark', args, 'transactional'))).toMatchObject({
      Attachments: [{ Name: 'invite.ics', Content: Buffer.from(ics.content).toString('base64'), ContentType: 'text/calendar' }],
    });
  });
});
