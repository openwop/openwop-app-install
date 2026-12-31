/**
 * CRM-2 — CRM registered ZERO subject erasers while eight of its collections held
 * contact PII, and the compensating control its own code cited ("a distinct
 * DSAR-by-email path (its own route/ADR)") was never built. So `eraseSubject`
 * returned `{failed: 0}`, consent wrote `reason: 'erasure_complete'`, the route
 * returned `ok: true` — and the subject's email was still sitting in
 * `cdp:contact-ident` (in the KEY), `crm:merge-event`, `crm:suppression`,
 * `crm:booking`, `crm:sign-request` and `crm:signature-record`.
 *
 * These cases assert the HONEST OUTCOME per store, not that an eraser ran. They
 * also pin the three decisions that are easy to get backwards:
 *
 *  - the contact row SURVIVES (anonymized) — deleting it would destroy the org's
 *    own deals/tasks/timeline to erase a name from them;
 *  - `crm:suppression` KEEPS the address — it is the key that honours the refusal,
 *    so purging it would make the erased person mailable again;
 *  - an email-keyed DSAR reaches CRM through the registered `SubjectKeyResolver`,
 *    resolving through the authoritative identifier index and never a heuristic
 *    match (which is what prevents over-erasure).
 *
 * SABOTAGE (wave-4 grade-tests probes, each red): keep `title` on the anonymized
 * row; skip the ident-row delete; drop the booking by-ADDRESS match; keep the
 * suppression `note`; skip the gmailsync delete; keep `typedName`; leave the
 * merge-event `absorbedIdentifiers` raw.
 *
 * HONEST CEILINGS (probed vacuous, kept as outcome witnesses, not guard witnesses):
 *  - "a blank tenant or subject erases nothing": the early `return` in
 *    `eraseCrmSubject` is a DOUBLE GUARD — with it removed, `contact.tenantId !== ''`,
 *    every `listForTenantIndexed('')` is empty and `contacts.get('')` is null, so
 *    nothing is erased anyway. The case proves the outcome, not that one line.
 *  - `resolveCrmSubjectKeys(T, 'not-an-address')`: a phone-typed lookup of a
 *    non-phone string also resolves to nothing, so the key-type gate is not
 *    observable through this arm.
 *  - B2 repair (a) (ident-derived key-set) is redundant with repair (b) (leg order)
 *    on every path below — run 1 fails before the contact row is anonymized — and
 *    the "identifier index LAST" order needs a multi-line reorder to sabotage.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { DurableCollection, __hostExtStorage, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import type { Storage } from '../src/storage/storage.js';
import {
  eraseCrmSubject, exportCrmSubject, resolveCrmSubjectKeys, ERASED_VALUE,
} from '../src/features/crm/erasure.js';
import { createContact, deleteContact, getContact, __resetCrmStore } from '../src/features/crm/contactsService.js';
import { resolveContactIdByIdentifier } from '../src/features/crm/contactIdentityService.js';
import { mergeContacts } from '../src/features/crm/crmMergeService.js';
import { deleteSubject, recordConsent, recordOwnYes, __resetConsentStore } from '../src/features/consent/consentService.js';
import { ownYesTo } from '../src/features/consent/clientChannelConsent.js';
import { listMergeEvents } from '../src/features/crm/crmMergeEventsService.js';
import {
  addSuppression, listSuppressions, isSuppressed, removeSuppression, __clearSuppressions,
} from '../src/features/crm/suppressionService.js';
import type { Booking } from '../src/features/crm/entities/bookings.js';
import type { SignRequest, SignatureRecord } from '../src/features/crm/entities/signRequests.js';

const T = 'crm-erasure-tenant';
const OTHER = 'crm-erasure-other-tenant';
let server: http.Server;

const bookings = new DurableCollection<Booking>('crm:booking', (b) => b.bookingId, undefined, (b) => b.tenantId);
const signRequests = new DurableCollection<SignRequest>('crm:sign-request', (r) => r.signRequestId, undefined, (r) => r.tenantId);
const signatureRecords = new DurableCollection<SignatureRecord>('crm:signature-record', (r) => r.recordId, undefined, (r) => r.tenantId);
// Cleared after every case so no case depends on another's leftovers (the merge
// event, the identifier index and the gmail-sync rows are not reset by any seam).
const mergeEvents = new DurableCollection<{ mergeEventId: string; tenantId: string }>('crm:merge-event', (e) => e.mergeEventId, undefined, (e) => e.tenantId);
const idents = new DurableCollection<{ key: string; tenantId: string }>('cdp:contact-ident', (r) => r.key, undefined, (r) => r.tenantId);
type GmailSyncRow = { syncId: string; tenantId: string; orgId: string; userId: string; connectionId: string; cadence: string; jobId: string; status: string; createdAt: string; updatedAt: string };
const syncs = new DurableCollection<GmailSyncRow>('crm:gmailsync', (s) => `${s.tenantId}:${s.syncId}`);

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
afterEach(async () => {
  await __resetCrmStore();
  await __clearSuppressions();
  await bookings.__clear();
  await signRequests.__clear();
  await signatureRecords.__clear();
  await mergeEvents.__clear();
  await idents.__clear();
  await syncs.__clear();
});

const EMAIL = 'erase-me@acme.test';

async function seedContact(tenantId = T, email = EMAIL): Promise<string> {
  const c = await createContact({
    tenantId, name: 'Erase Me', stage: 'customer', email, company: 'Acme Ltd',
    title: 'Head of Buying', address: '1 Example Street',
    identifiers: [{ type: 'phone', value: '+15550109999', source: 'manual' }],
  });
  return c.contactId;
}

describe('CRM-2 — the contact record itself', () => {
  it('the row SURVIVES but its identifying fields do not', async () => {
    const contactId = await seedContact();
    await eraseCrmSubject(T, contactId);

    const after = await getContact(contactId);
    expect(after, "the row anchors the org's own records — never deleted").not.toBeNull();
    expect(after!.name).toBe(ERASED_VALUE);
    expect(after!.email).toBeUndefined();
    expect(after!.address).toBeUndefined();
    expect(after!.title).toBeUndefined();
    expect(after!.identifiers, 'the identifier set is a person identifier too').toBeUndefined();
    // Relationship attributes stay — the org keeps a usable record of the deal it did.
    expect(after!.company).toBe('Acme Ltd');
    expect(after!.stage).toBe('customer');
  });

  it('the cdp:contact-ident index — whose KEY is the address — is gone', async () => {
    const contactId = await seedContact();
    expect(await resolveContactIdByIdentifier(T, 'email', EMAIL, {}), 'precondition').toBe(contactId);

    await eraseCrmSubject(T, contactId);
    expect(
      await resolveContactIdByIdentifier(T, 'email', EMAIL, {}),
      'the erased person must not stay resolvable by the address they asked to have removed',
    ).toBeNull();
    expect(await resolveContactIdByIdentifier(T, 'phone', '+15550109999', {})).toBeNull();
  });

  it("another tenant's contact with the SAME address is untouched", async () => {
    const mine = await seedContact(T);
    const theirs = await seedContact(OTHER);
    await eraseCrmSubject(T, mine);

    const other = await getContact(theirs);
    expect(other!.email, 'erasure is tenant-scoped').toBe(EMAIL);
    expect(await resolveContactIdByIdentifier(OTHER, 'email', EMAIL, {})).toBe(theirs);
  });

  it('a subject key from another identity space matches nothing (a harmless no-op)', async () => {
    const contactId = await seedContact();
    await eraseCrmSubject(T, 'user:some-app-principal');
    expect((await getContact(contactId))!.email, 'an unrelated key must not erase a contact').toBe(EMAIL);
  });

  it('a blank tenant or subject erases nothing (fail-closed — never a tenant-wide sweep)', async () => {
    const contactId = await seedContact();
    await eraseCrmSubject('', contactId);
    await eraseCrmSubject(T, '');
    expect((await getContact(contactId))!.email).toBe(EMAIL);
  });

  it('is idempotent — the contract invokes it once per linked identity key', async () => {
    const contactId = await seedContact();
    await eraseCrmSubject(T, contactId);
    const first = await getContact(contactId);
    await eraseCrmSubject(T, contactId);
    expect(await getContact(contactId)).toEqual(first);
  });
});

describe('CRM-2 — the downstream stores a "successful" erasure used to leave behind', () => {
  it('crm:merge-event no longer carries the absorbed raw email/phone', async () => {
    const survivorId = await seedContact(T, 'survivor@acme.test');
    const sourceId = await seedContact(T, EMAIL);
    await mergeContacts(T, survivorId, sourceId, 'test');

    const [ev] = await listMergeEvents(T);
    expect(
      JSON.stringify(ev!.absorbedIdentifiers),
      'precondition: the audit snapshot really does hold the raw values',
    ).toContain(EMAIL);

    await eraseCrmSubject(T, sourceId);
    const [after] = await listMergeEvents(T);
    expect(JSON.stringify(after)).not.toContain(EMAIL);
    expect(after!.mergeEventId, 'the event survives — it is the substrate an unmerge replays').toBe(ev!.mergeEventId);
  });

  it('crm:booking invitee PII is erased — including a PUBLIC booking with no contactId', async () => {
    const contactId = await seedContact();
    await bookings.put({
      bookingId: 'bk:linked', tenantId: T, orgId: 'org1', bookingLinkId: 'lnk1',
      slotStartUtcMs: 1, durationMin: 30, status: 'confirmed',
      inviteeName: 'Erase Me', inviteeEmail: EMAIL, inviteeNote: 'call me on my mobile', inviteeTimezone: 'Asia/Tokyo',
      contactId, createdAt: 'x', updatedAt: 'x',
    });
    await bookings.put({
      // The case a contactId-only match would miss: an unauthenticated public
      // booking that was never linked to a contact.
      bookingId: 'bk:public', tenantId: T, orgId: 'org1', bookingLinkId: 'lnk1',
      slotStartUtcMs: 2, durationMin: 30, status: 'confirmed',
      inviteeName: 'Erase Me', inviteeEmail: EMAIL, createdAt: 'x', updatedAt: 'x',
    });
    await bookings.put({
      bookingId: 'bk:someone-else', tenantId: T, orgId: 'org1', bookingLinkId: 'lnk1',
      slotStartUtcMs: 3, durationMin: 30, status: 'confirmed',
      inviteeName: 'Other Person', inviteeEmail: 'other@acme.test', createdAt: 'x', updatedAt: 'x',
    });

    await eraseCrmSubject(T, contactId);

    for (const id of ['bk:linked', 'bk:public']) {
      const b = await bookings.get(id);
      expect(b!.inviteeEmail, id).toBe(ERASED_VALUE);
      expect(b!.inviteeName, id).toBe(ERASED_VALUE);
      expect(b!.inviteeNote, id).toBeUndefined();
      expect(b!.inviteeTimezone, id).toBeUndefined();
      expect(b!.status, 'the slot itself is the org calendar and survives').toBe('confirmed');
    }
    const untouched = await bookings.get('bk:someone-else');
    expect(untouched!.inviteeEmail, 'another invitee must not be caught in the sweep').toBe('other@acme.test');
  });

  it('crm:sign-request signers and the crm:signature-record typedName are erased; the evidence is kept', async () => {
    const contactId = await seedContact();
    await signRequests.put({
      signRequestId: 'sr1', tenantId: T, orgId: 'org1', title: 'MSA', target: { kind: 'document', id: 'd1' },
      contentHash: 'hash-abc', provider: 'native', status: 'completed', createdBy: 'u1',
      signers: [
        { signerId: 's1', email: EMAIL, name: 'Erase Me', status: 'signed' },
        { signerId: 's2', email: 'counterparty@acme.test', name: 'Counterparty', status: 'signed' },
      ],
      createdAt: 'x', updatedAt: 'x',
    });
    await signatureRecords.put({
      recordId: 'sr1:s1', tenantId: T, signRequestId: 'sr1', signerId: 's1', signedAt: 'x',
      ipHash: 'iph', userAgentHash: 'uah', contentHashAtSign: 'hash-abc', method: 'click-to-sign',
      typedName: 'Erase Me',
    });
    await signatureRecords.put({
      recordId: 'sr1:s2', tenantId: T, signRequestId: 'sr1', signerId: 's2', signedAt: 'x',
      ipHash: 'iph', userAgentHash: 'uah', contentHashAtSign: 'hash-abc', method: 'click-to-sign',
      typedName: 'Counterparty',
    });

    await eraseCrmSubject(T, contactId);

    const sr = await signRequests.get('sr1');
    expect(sr!.signers.find((s) => s.signerId === 's1')!.email).toBe(ERASED_VALUE);
    expect(sr!.signers.find((s) => s.signerId === 's1')!.name).toBe(ERASED_VALUE);
    expect(
      sr!.signers.find((s) => s.signerId === 's2')!.email,
      "the counterparty is a different person and is not erased",
    ).toBe('counterparty@acme.test');
    expect(sr!.contentHash, 'the evidence a signature happened survives').toBe('hash-abc');

    expect((await signatureRecords.get('sr1:s1'))!.typedName).toBeUndefined();
    expect((await signatureRecords.get('sr1:s2'))!.typedName).toBe('Counterparty');
    expect((await signatureRecords.get('sr1:s1'))!.contentHashAtSign).toBe('hash-abc');
  });

  it('crm:gmailsync rows for the erased APP USER are deleted (the other identity space)', async () => {
    // The row is seeded directly rather than through `createGmailSync`, which would
    // drag in the Connections broker and the scheduler; the property under test is
    // the ERASER's reach, and a seeded row exercises exactly that.
    const { listGmailSyncs } = await import('../src/features/crm/gmailSyncService.js');
    await syncs.put({
      syncId: 'gmailsync:erase-me', tenantId: T, orgId: 'org1', userId: 'user:erased-one',
      connectionId: 'conn-1', cadence: 'daily', jobId: 'gmailsync:gmailsync:erase-me',
      status: 'active', createdAt: 'x', updatedAt: 'x',
    });
    await syncs.put({
      syncId: 'gmailsync:keep-me', tenantId: T, orgId: 'org1', userId: 'user:someone-else',
      connectionId: 'conn-2', cadence: 'daily', jobId: 'gmailsync:gmailsync:keep-me',
      status: 'active', createdAt: 'x', updatedAt: 'x',
    });

    // Precondition asserted, so an empty seed can never make the check below vacuous.
    expect(await listGmailSyncs(T, { userId: 'user:erased-one' })).toHaveLength(1);

    await eraseCrmSubject(T, 'user:erased-one');

    expect(await listGmailSyncs(T, { userId: 'user:erased-one' })).toHaveLength(0);
    expect(
      await listGmailSyncs(T, { userId: 'user:someone-else' }),
      "another user's mailbox sync must not be swept up",
    ).toHaveLength(1);
  });
});

describe('CRM-2 — suppression is RETAINED on purpose, and the reason matters', () => {
  it('the address stays suppressed after erasure — erasing a refusal must not lift it', async () => {
    const contactId = await seedContact();
    await addSuppression(T, EMAIL, 'complaint', 'webhook:test', 'marked as spam');

    await eraseCrmSubject(T, contactId);

    expect(
      await isSuppressed(T, EMAIL),
      'deleting the suppression row would make the erased person mailable again',
    ).toBe(true);
  });

  it('...but the free-text context on that row IS erased', async () => {
    const contactId = await seedContact();
    await addSuppression(T, EMAIL, 'complaint', 'user:admin@acme.test', 'said to stop emailing, per phone call with Jane');

    await eraseCrmSubject(T, contactId);

    const [row] = await listSuppressions(T);
    expect(row!.email, 'the key that does the work stays').toBe(EMAIL);
    expect(row!.note, 'the free-text context does not').toBeUndefined();
    expect(row!.actor).toBe(ERASED_VALUE);
    expect(row!.reason, 'the reason is the compliance fact, not PII').toBe('complaint');
  });

  it('a full suppression list stops an ordinary delete, saying why, but never an erasure', async () => {
    const contactId = await seedContact();
    await recordConsent({ tenantId: T, subjectKey: contactId, categories: { 'marketing.email': false }, source: 'test' });
    await addSuppression(T, 'other@acme.test', 'manual', 'user:admin');
    process.env.OPENWOP_SUPPRESSION_MAX = '1';
    try {
      await expect(deleteContact(contactId)).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'suppression_list_full' }, message: expect.stringMatching(/asked not to be contacted.*full.*Release holds/) });
      expect((await getContact(contactId))?.email, 'the contact is still there').toBe(EMAIL);

      // With the refusal still on record, and then through the whole request.
      await expect(eraseCrmSubject(T, contactId)).resolves.toBeUndefined();
      expect((await getContact(contactId))?.email).not.toBe(EMAIL);
      expect((await deleteSubject(T, contactId)).erasure.failed).toBe(0);
      expect(await resolveContactIdByIdentifier(T, 'email', EMAIL, {})).toBeNull();
    } finally { delete process.env.OPENWOP_SUPPRESSION_MAX; await __resetConsentStore(); }
  });

  it('an erasure asked for by address after the contact was deleted still redacts every row for it', async () => {
    const contactId = await seedContact();
    await addSuppression(T, EMAIL, 'unsubscribed', `contact:${contactId}`, 'asked Jane to stop');
    await addSuppression(T, EMAIL, 'bounced', 'user:admin@acme.test', 'Jane left Acme');
    await addSuppression(T, EMAIL, 'manual', 'user:admin@acme.test', 'client note', { channel: 'email', senderOrgId: 'org:client' });
    await addSuppression(T, 'other@acme.test', 'manual', 'user:admin@acme.test', 'not theirs');
    const phone = '+15550109901';
    await addSuppression(T, phone, 'unsubscribed', 'sms:stop', 'text from Jane', { channel: 'sms' });
    await deleteContact(contactId);
    expect((await exportCrmSubject(T, EMAIL)).suppressions, 'an access request by address shows them').toHaveLength(2);

    await eraseCrmSubject(T, EMAIL.toUpperCase());
    await eraseCrmSubject(T, phone);

    const rows = await listSuppressions(T);
    const theirs = rows.filter((r) => r.address !== 'other@acme.test');
    expect(theirs).toHaveLength(3);
    for (const r of theirs) {
      expect([r.actor, r.note, r.unsubscribedNote], r.key).toEqual([ERASED_VALUE, undefined, undefined]);
    }
    expect(theirs.find((r) => r.reason === 'bounced')).toMatchObject({ unsubscribedBy: ERASED_VALUE, unsubscribedAt: expect.any(String) });
    expect(await isSuppressed(T, EMAIL), 'and the address is still not contacted').toBe(true);
    expect(rows.find((r) => r.address === 'other@acme.test')).toMatchObject({ actor: 'user:admin@acme.test', note: 'not theirs' });
  });

  it('a yes kept by address is exported and erased, asked for by contact or, once that is gone, by address', async () => {
    const phone = '+15550109999';
    const yes = async (): Promise<void> => {
      await recordOwnYes({ tenantId: T, orgId: undefined, channel: 'email', address: EMAIL, source: 'form-optin:f:s' });
      await recordOwnYes({ tenantId: T, orgId: 'org:a', channel: 'sms', address: phone, source: 'sms:keyword:opt-in' });
    };
    const left = async () => [!!(await ownYesTo(T, undefined, 'email', EMAIL)), !!(await ownYesTo(T, 'org:a', 'sms', phone))];
    const contactId = await seedContact();
    await yes();
    expect((await exportCrmSubject(T, contactId)).addressOwnYes).toEqual(expect.arrayContaining([
      expect.objectContaining({ orgId: '*', subjectKey: EMAIL, channel: 'email' }), expect.objectContaining({ orgId: 'org:a', subjectKey: phone, channel: 'sms' }),
    ]));
    await eraseCrmSubject(T, contactId);
    expect(await left()).toEqual([false, false]);
    try {
      await yes();
      expect((await deleteSubject(T, EMAIL.toUpperCase())).erasure.failed).toBe(0);
      expect((await left())[0]).toBe(false);
      await expect(yes(), 'and an erased address records no new one').rejects.toMatchObject({ code: 'subject_erased' });
    } finally { await __resetConsentStore(); }
  });

  it('an opt-out kept beside a hold is redacted with it, and still stands when the hold is lifted', async () => {
    const contactId = await seedContact();
    await addSuppression(T, EMAIL, 'unsubscribed', `contact:${contactId}`, 'asked Jane to stop');
    await addSuppression(T, EMAIL, 'manual', 'user:admin@acme.test');

    await eraseCrmSubject(T, contactId);

    const [row] = await listSuppressions(T);
    expect(row).toMatchObject({ reason: 'manual', actor: ERASED_VALUE, unsubscribedBy: ERASED_VALUE, unsubscribedAt: expect.any(String) });
    expect(row!.unsubscribedNote).toBeUndefined();
    expect(await removeSuppression(T, EMAIL)).toBe(true);
    expect(await isSuppressed(T, EMAIL)).toBe(true);
  });
});

describe('CRM-2 — an email-keyed DSAR reaches CRM (the route that was promised and never built)', () => {
  it('an email subject key resolves to the contactId through the authoritative index', async () => {
    const contactId = await seedContact();
    // Census wave E: the contact's own phone number comes back too, so the number-keyed
    // stores (WhatsApp) are reached from an email DSAR. A phone key does not echo itself.
    expect(await resolveCrmSubjectKeys(T, EMAIL)).toEqual([contactId, '+15550109999']);
    expect(await resolveCrmSubjectKeys(T, '+15550109999')).toEqual([contactId]);
    expect(await resolveCrmSubjectKeys(T, contactId)).toEqual(['+15550109999']);
  });

  it('an UNKNOWN address resolves to nothing — never a heuristic match', async () => {
    // Over-erasure is the failure mode a resolver has to avoid; the contract says
    // "ONLY authoritative, store-backed same-subject keys".
    await seedContact();
    expect(await resolveCrmSubjectKeys(T, 'stranger@acme.test')).toEqual([]);
    expect(await resolveCrmSubjectKeys(T, 'not-an-address')).toEqual([]);
    expect(await resolveCrmSubjectKeys('', EMAIL)).toEqual([]);
  });

  it("an address belonging to ANOTHER tenant's contact does not resolve here", async () => {
    const theirs = await seedContact(OTHER, 'theirs@acme.test');
    expect(theirs).toBeTruthy();
    expect(await resolveCrmSubjectKeys(T, 'theirs@acme.test')).toEqual([]);
  });
});

/**
 * FOLD-IN B2 — the eraser used to DESTROY ITS OWN ADDRESS KEY-SET before the
 * address-keyed passes ran, so a RETRY after a partial failure reported success
 * over data that was still there.
 *
 * The old leg order was: derive `values` from the LIVE contact row → anonymize the
 * contact (leg 2) → THEN match bookings-by-invitee-address, sign-requests and
 * suppression on `values` (legs 4/5/6). A run that partial-failed anywhere after
 * leg 2 surfaced as `erasure_partial`. The retry then re-read an ALREADY-ANONYMIZED
 * contact, computed `values = ∅`, matched nothing, returned `failed: 0`, consent
 * wrote `erasure_complete`, and the route answered `ok: true` — with the person's
 * address still in every address-keyed store. Reported-success-over-live-PII, on a
 * compliance path.
 *
 * The cases below force a real mid-run failure at the FIRST address-keyed leg and
 * then assert the retry actually finishes the job. They discriminate the ORDER: a
 * booking with no `contactId` (a public booking) and a sign-request signer are
 * reachable ONLY through the address key-set, so under the old order run 2 finds
 * nothing at all.
 */
describe('CRM-2 / B2 — a RETRY after a partial failure must still erase', () => {
  /** Run `fn` with a storage layer that throws on any write into `nsPrefix`. */
  async function withWriteFailure(nsPrefix: string, fn: () => Promise<void>): Promise<unknown> {
    const real = __hostExtStorage()!;
    let thrown: unknown = null;
    initHostExtPersistence(new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'kvSet') {
          return async (key: string, value: string) => {
            if (key.startsWith(nsPrefix)) throw new Error(`injected storage failure on ${key}`);
            return (target as Storage).kvSet(key, value);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Storage);
    try {
      await fn();
    } catch (err) {
      thrown = err;
    } finally {
      initHostExtPersistence(real);
    }
    return thrown;
  }

  async function seedAddressKeyedRows(contactId: string): Promise<void> {
    // A PUBLIC booking — no contactId, so it is reachable ONLY by address. This is
    // the row the old order could never recover on a retry.
    await bookings.put({
      bookingId: 'bk:retry-public', tenantId: T, orgId: 'org1', bookingLinkId: 'lnk1',
      slotStartUtcMs: 7, durationMin: 30, status: 'confirmed',
      inviteeName: 'Erase Me', inviteeEmail: EMAIL, inviteeNote: 'ring my mobile',
      createdAt: 'x', updatedAt: 'x',
    });
    await signRequests.put({
      signRequestId: 'sr:retry', tenantId: T, orgId: 'org1', title: 'NDA',
      target: { kind: 'document', id: 'd9' }, contentHash: 'hash-xyz', provider: 'native',
      status: 'completed', createdBy: 'u1',
      signers: [{ signerId: 's1', email: EMAIL, name: 'Erase Me', status: 'signed' }],
      createdAt: 'x', updatedAt: 'x',
    });
    await addSuppression(T, EMAIL, 'complaint', 'user:admin@acme.test', 'asked to stop, per call with Jane');
    expect(contactId).toBeTruthy();
  }

  it('run 1 fails at the first address-keyed leg; run 2 STILL erases every address-keyed row', async () => {
    const contactId = await seedContact();
    await seedAddressKeyedRows(contactId);

    // Run 1 — the booking write throws. Under the OLD order the contact row and the
    // identifier index were already erased by the time this leg ran.
    const thrown = await withWriteFailure('hostext:crm:booking:', async () => {
      await eraseCrmSubject(T, contactId);
    });
    expect(thrown, 'precondition: run 1 must really have failed mid-erasure').toBeTruthy();

    // Run 2 — the honest retry. This is the assertion the old order could not pass.
    await eraseCrmSubject(T, contactId);

    const b = await bookings.get('bk:retry-public');
    expect(b!.inviteeEmail, 'a public booking is reachable ONLY by address — the retry must still reach it').toBe(ERASED_VALUE);
    expect(b!.inviteeName).toBe(ERASED_VALUE);
    expect(b!.inviteeNote).toBeUndefined();

    const sr = await signRequests.get('sr:retry');
    expect(sr!.signers[0]!.email, 'signers are matched by address too').toBe(ERASED_VALUE);
    expect(sr!.signers[0]!.name).toBe(ERASED_VALUE);

    const [supp] = await listSuppressions(T);
    expect(supp!.email, 'the address itself is retained on purpose — it honours the refusal').toBe(EMAIL);
    expect(supp!.actor, 'but the free-text context must be gone after the retry').toBe(ERASED_VALUE);
    expect(supp!.note).toBeUndefined();

    // And the contact + its identifier index are finished too.
    expect((await getContact(contactId))!.name).toBe(ERASED_VALUE);
    expect(await resolveContactIdByIdentifier(T, 'email', EMAIL, {})).toBeNull();
  });

  it('a run that reports COMPLETE leaves no row still matching the address', async () => {
    // The general property, stated as an invariant rather than per-store: if
    // `eraseCrmSubject` returns without throwing, nothing keyed on the subject's
    // address may still carry it. That is what "erasure_complete" is supposed to mean.
    const contactId = await seedContact();
    await seedAddressKeyedRows(contactId);

    const thrown = await withWriteFailure('hostext:crm:booking:', async () => {
      await eraseCrmSubject(T, contactId);
    });
    expect(thrown).toBeTruthy();

    await eraseCrmSubject(T, contactId); // returns normally ⇒ claims completion

    const survivors: string[] = [];
    for (const b of await bookings.list()) if (b.tenantId === T && b.inviteeEmail === EMAIL) survivors.push(`booking:${b.bookingId}`);
    for (const r of await signRequests.list()) {
      if (r.tenantId !== T) continue;
      for (const s of r.signers ?? []) if (s.email === EMAIL) survivors.push(`signer:${r.signRequestId}:${s.signerId}`);
    }
    for (const row of await listSuppressions(T)) if (row.note !== undefined || row.actor !== ERASED_VALUE) survivors.push(`suppression:${row.email}`);
    expect(survivors, 'a completed erasure must not leave the address anywhere it was matched on').toEqual([]);
  });

  it('the identifier index is the LAST thing removed, so an email-keyed retry can still find the contact', async () => {
    // `resolveCrmSubjectKeys` turns an email-shaped DSAR key back into the contactId
    // THROUGH `cdp:contact-ident`. Deleting that index first (it was leg 1) meant a
    // retry of an email-keyed erasure could not even locate the subject.
    const contactId = await seedContact();
    await seedAddressKeyedRows(contactId);

    const thrown = await withWriteFailure('hostext:crm:booking:', async () => {
      await eraseCrmSubject(T, contactId);
    });
    expect(thrown).toBeTruthy();

    expect(
      await resolveCrmSubjectKeys(T, EMAIL),
      'after a failed run the email must still resolve, or the retry has no subject to erase',
      // Census wave E: the contact's own E.164 phone rides along, so a retry still reaches phone-keyed rows.
    ).toEqual([contactId, '+15550109999']);
  });
});
