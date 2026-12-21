/**
 * ADR 1245 — a DSAR for an address that reached a contact ONLY through a merge
 * unmerges first and erases only the merged-away contact.
 *
 * Before: after `mergeContacts(A, B)`, B's address `b` resolves to A (ADR 1024 D5.2),
 * so an erasure filed for `b` (a spouse, an assistant) anonymized A, the client's
 * whole record. Every case goes through the REAL `eraseSubject` fan-out (resolvers,
 * hop 2, every registered eraser) after a REAL `mergeContacts`.
 *
 * Red when (sabotage-witnessed in the PR): `unmergeAddressForErasure` stops
 * unmerging (returns 0 at once) — the merged-address case then anonymizes A.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { eraseSubject, resolveLinkedSubjectKeys } from '../src/host/subjectErasure.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { withTenantOpLock } from '../src/host/tenantOpLock.js';
import { addContactIdentifier, createContact, getContact } from '../src/features/crm/contactsService.js';
import { mergeContacts } from '../src/features/crm/crmMergeService.js';
import { listMergeEvents, type MergeEvent } from '../src/features/crm/crmMergeEventsService.js';
import { resolveContactIdByIdentifier } from '../src/features/crm/contactIdentityService.js';
import { CrmAmbiguousAddressError, ERASED_VALUE, eraseCrmSubject, exportCrmSubject, unmergeAddressForErasure } from '../src/features/crm/erasure.js';
import { createOrg } from '../src/host/accessControlService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { registerSubjectEraser } from '../src/host/subjectErasure.js';
import { exportSubject } from '../src/host/subjectExport.js';
import { createUser } from '../src/features/users/usersService.js';
import { addSuppression, listSuppressions } from '../src/features/crm/suppressionService.js';

/** Every key every eraser is handed (a recording eraser; erases nothing). */
const recorded: { tenantId: string; key: string }[] = [];
async function adr1245KeyRecorder(tenantId: string, key: string): Promise<void> { recorded.push({ tenantId, key }); }

let n = 0;
const tenant = (): string => `tenant-1245-${++n}`;
async function person(t: string, name: string): Promise<string> {
  const lower = name.toLowerCase();
  return (await createContact({ tenantId: t, name, email: `${lower}@${t}.test`, address: `${name} Street 1` })).contactId;
}
const mail = (t: string, name: string): string => `${name.toLowerCase()}@${t}.test`;

beforeAll(async () => {
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  registerSubjectEraser(adr1245KeyRecorder);
}, 120_000);

describe('ADR 1245 D1/D2 — an address merged into the client erases only its own contact', () => {
  it('unmerges B, erases B, and leaves A (the client) intact', async () => {
    const t = tenant();
    const client = await person(t, 'Ann');
    const spouse = await person(t, 'Bob');
    await mergeContacts(t, client, spouse);
    // Positive control: before the fix, this is the resolution that wiped the client.
    expect(await resolveContactIdByIdentifier(t, 'email', mail(t, 'Bob'), {})).toBe(client);

    const out = await eraseSubject(t, mail(t, 'Bob'));
    expect(out.failed, JSON.stringify(out)).toBe(0);

    const a = (await getContact(client))!;
    expect(a.name, 'the client is not erased').toBe('Ann');
    expect(a.email).toBe(mail(t, 'Ann'));
    expect(a.address).toBe('Ann Street 1');
    expect(a.mergedInto).toBeUndefined();

    const b = (await getContact(spouse))!;
    expect(b.mergedInto, 'the merge was reversed first').toBeUndefined();
    expect(b.name, 'the requester is erased').toBe(ERASED_VALUE);
    expect(b.email).toBeUndefined();
    expect(b.address).toBeUndefined();

    const ev = (await listMergeEvents(t)).find((e) => e.sourceId === spouse)!;
    expect(ev.unmergedAt, 'the merge event was consumed by the unmerge').toBeTruthy();
    expect(await resolveContactIdByIdentifier(t, 'email', mail(t, 'Bob'), {}), 'the address resolves to nobody now').toBeNull();
    expect(await resolveContactIdByIdentifier(t, 'email', mail(t, 'Ann'), {}), "the client's own address still resolves to the client").toBe(client);
  });

  it('a multi-hop chain (C into B, then B into A): erasing c restores B and C and erases only C', async () => {
    const t = tenant();
    const a = await person(t, 'Ann');
    const b = await person(t, 'Bob');
    const c = await person(t, 'Cyd');
    await mergeContacts(t, b, c);
    await mergeContacts(t, a, b);
    expect(await resolveContactIdByIdentifier(t, 'email', mail(t, 'Cyd'), {})).toBe(a);

    const out = await eraseSubject(t, mail(t, 'Cyd'));
    expect(out.failed, JSON.stringify(out)).toBe(0);
    expect((await getContact(a))!.name).toBe('Ann');
    const bRow = (await getContact(b))!;
    expect(bRow.name, 'B is restored, not erased').toBe('Bob');
    expect(bRow.mergedInto).toBeUndefined();
    const cRow = (await getContact(c))!;
    expect(cRow.mergedInto).toBeUndefined();
    expect(cRow.name).toBe(ERASED_VALUE);
  });

  it('is idempotent: a re-run unmerges nothing more and erases nothing more', async () => {
    const t = tenant();
    const client = await person(t, 'Ann');
    const spouse = await person(t, 'Bob');
    await mergeContacts(t, client, spouse);
    expect((await eraseSubject(t, mail(t, 'Bob'))).failed).toBe(0);
    const afterFirst = await listMergeEvents(t);

    const again = await eraseSubject(t, mail(t, 'Bob'));
    expect(again.failed, JSON.stringify(again)).toBe(0);
    expect(await listMergeEvents(t)).toEqual(afterFirst);
    expect((await getContact(client))!.name).toBe('Ann');
    expect((await getContact(spouse))!.name).toBe(ERASED_VALUE);
  });
});

describe('ADR 1245 — what stays as it was', () => {
  it("an erasure by the client's OWN address still erases the client and its merged-away contact", async () => {
    const t = tenant();
    const client = await person(t, 'Ann');
    const spouse = await person(t, 'Bob');
    await mergeContacts(t, client, spouse);

    const out = await eraseSubject(t, mail(t, 'Ann'));
    expect(out.failed, JSON.stringify(out)).toBe(0);
    expect((await getContact(client))!.name).toBe(ERASED_VALUE);
    const b = (await getContact(spouse))!;
    expect(b.name).toBe(ERASED_VALUE);
    expect(b.mergedInto, 'no unmerge on the survivor\'s own address').toBe(client);
    expect((await listMergeEvents(t)).find((e) => e.sourceId === spouse)!.unmergedAt).toBeUndefined();
  });

  it('an address that was never merged erases its contact and nobody else', async () => {
    const t = tenant();
    const alone = await person(t, 'Dee');
    const other = await person(t, 'Eve');
    const out = await eraseSubject(t, mail(t, 'Dee'));
    expect(out.failed, JSON.stringify(out)).toBe(0);
    expect((await getContact(alone))!.name).toBe(ERASED_VALUE);
    expect((await getContact(other))!.name).toBe('Eve');
    expect(await listMergeEvents(t)).toEqual([]);
  });
});

describe('ADR 1245 D3 — a refused unmerge erases nothing in CRM (user decision 2026-12-14)', () => {
  it('reports the erasure incomplete, leaves A intact and the merge replayable, and a retry then succeeds', async () => {
    const t = tenant();
    const client = await person(t, 'Ann');
    const spouse = await person(t, 'Bob');
    await mergeContacts(t, client, spouse);

    // Another merge holds the workspace merge lock, so the unmerge is refused (409).
    const held = await withTenantOpLock(hostExtStorage(), `crm-merge:${t}`, 60_000, () => eraseSubject(t, mail(t, 'Bob')));
    expect(held.held).toBe(true);
    const out = (held as { held: true; value: Awaited<ReturnType<typeof eraseSubject>> }).value;
    expect(out.failed, 'the refusal is reported, never a clean erasure').toBeGreaterThan(0);
    expect(out.failedFeatures).toContain('eraseCrmSubject');

    expect((await getContact(client))!.name, 'the client is never erased on the spouse\'s request').toBe('Ann');
    const b = (await getContact(spouse))!;
    expect(b.mergedInto, 'still merged').toBe(client);
    expect(b.name, 'nothing of B was erased by CRM either').toBe('Bob');
    const ev = (await listMergeEvents(t)).find((e) => e.sourceId === spouse)!;
    expect(ev.unmergedAt).toBeUndefined();
    expect(ev.absorbedIdentifiers.map((i) => i.value), 'the merge record still names the address, so a retry can find it').toContain(mail(t, 'Bob'));

    const retry = await eraseSubject(t, mail(t, 'Bob'));
    expect(retry.failed, JSON.stringify(retry)).toBe(0);
    expect((await getContact(client))!.name).toBe('Ann');
    expect((await getContact(spouse))!.name).toBe(ERASED_VALUE);
  });
});

describe('ADR 1245 D5 — an address BOTH contacts held is ambiguous: CRM erases nothing and says so (user decision 2026-12-14)', () => {
  const phone = (n: number): string => `+1555000${String(n).padStart(4, '0')}`;
  async function withPhone(t: string, name: string, phones: string[]): Promise<string> {
    const lower = name.toLowerCase();
    return (await createContact({
      tenantId: t, name, email: `${lower}@${t}.test`, address: `${name} Street 1`,
      identifiers: phones.map((value) => ({ type: 'phone', value, source: 'manual' })),
    })).contactId;
  }

  it('records which absorbed identifiers the survivor already held', async () => {
    const t = tenant();
    const shared = phone(n * 10 + 1);
    const onlyB = phone(n * 10 + 2);
    const client = await withPhone(t, 'Ann', [shared]);
    const spouse = await withPhone(t, 'Bob', [shared, onlyB]);
    await mergeContacts(t, client, spouse);
    const ev = (await listMergeEvents(t)).find((e) => e.sourceId === spouse)!;
    expect(ev.survivorHeldIdentifiers?.map((i) => i.value)).toEqual([shared]);
    expect(ev.absorbedIdentifiers.map((i) => i.value)).toEqual(expect.arrayContaining([shared, onlyB]));
  });

  it('a shared phone: the DSAR is incomplete, nothing is unmerged, and the client is NOT left holding the requester\'s data under a clean report', async () => {
    const t = tenant();
    const shared = phone(n * 10 + 3);
    const client = await withPhone(t, 'Ann', [shared]);
    const spouse = await withPhone(t, 'Bob', [shared]);
    await mergeContacts(t, client, spouse);

    const out = await eraseSubject(t, shared);
    expect(out.failed, 'never reported clean').toBeGreaterThan(0);
    expect(out.failedFeatures).toContain('eraseCrmSubject');
    // Nothing was reversed or erased in CRM: a person decides whose record it is.
    expect((await getContact(client))!.name).toBe('Ann');
    expect((await getContact(spouse))!.mergedInto).toBe(client);
    expect((await listMergeEvents(t)).find((e) => e.sourceId === spouse)!.unmergedAt).toBeUndefined();
    expect(await resolveContactIdByIdentifier(t, 'phone', shared, {}), 'the client keeps its own phone').toBe(client);
  });

  it('a phone only B held still unmerges and erases only B', async () => {
    const t = tenant();
    const onlyB = phone(n * 10 + 4);
    const client = await withPhone(t, 'Ann', []);
    const spouse = await withPhone(t, 'Bob', [onlyB]);
    await mergeContacts(t, client, spouse);

    const out = await eraseSubject(t, onlyB);
    expect(out.failed, JSON.stringify(out)).toBe(0);
    expect((await getContact(client))!.name).toBe('Ann');
    const b = (await getContact(spouse))!;
    expect(b.mergedInto).toBeUndefined();
    expect(b.name).toBe(ERASED_VALUE);
  });

  it('a phone both held and an erasure by B\'s OWN email: B is erased, the client keeps its phone and its phone-keyed data', async () => {
    const t = tenant();
    const shared = phone(n * 10 + 9);
    const client = await withPhone(t, 'Ann', [shared]);
    const spouse = await withPhone(t, 'Bob', [shared]);
    await mergeContacts(t, client, spouse);

    const { keys } = await resolveLinkedSubjectKeys(t, mail(t, 'Bob'));
    expect(keys.has(shared), 'read only: the shared phone is not a key of the spouse\'s request').toBe(false);

    // Review of #6817 (fourth block): prove no phone-keyed eraser is handed the
    // client's phone — record every key every eraser receives.
    recorded.length = 0;
    const out = await eraseSubject(t, mail(t, 'Bob'));
    expect(out.failed, JSON.stringify(out)).toBe(0);
    expect(recorded.filter((r) => r.tenantId === t).map((r) => r.key), 'the client\'s phone is never an erasure key').not.toContain(shared);
    expect(recorded.filter((r) => r.tenantId === t).map((r) => r.key), 'the spouse is').toContain(spouse);
    const a = (await getContact(client))!;
    expect(a.name).toBe('Ann');
    expect(a.identifiers?.map((i) => i.value), 'the unmerge leaves the client its own phone').toContain(shared);
    expect(await resolveContactIdByIdentifier(t, 'phone', shared, {}), 'and the phone still resolves to the client').toBe(client);
    const b = (await getContact(spouse))!;
    expect(b.mergedInto).toBeUndefined();
    expect(b.name).toBe(ERASED_VALUE);
  });

  it('a merge recorded before D5 with no phones: B\'s own email is still B\'s (the CasaVoga case)', async () => {
    const t = tenant();
    const client = await person(t, 'Ann');
    const spouse = await person(t, 'Bob');
    await mergeContacts(t, client, spouse);
    const raw = new DurableCollection<MergeEvent>('crm:merge-event', (e) => e.mergeEventId, undefined, (e) => e.tenantId);
    const ev = (await listMergeEvents(t)).find((e) => e.sourceId === spouse)!;
    const { survivorHeldIdentifiers: _drop, ...legacy } = ev;
    await raw.put(legacy);

    const out = await eraseSubject(t, mail(t, 'Bob'));
    expect(out.failed, JSON.stringify(out)).toBe(0);
    expect((await getContact(client))!.name).toBe('Ann');
    expect((await getContact(spouse))!.name).toBe(ERASED_VALUE);
  });

  it('a merge recorded before D5 (no shared-identifier record): an absorbed phone makes ANY erasure through it ambiguous', async () => {
    const t = tenant();
    const onlyB = phone(n * 10 + 5);
    const client = await withPhone(t, 'Ann', []);
    const spouse = await withPhone(t, 'Bob', [onlyB]);
    await mergeContacts(t, client, spouse);
    // Rewrite the event as an older one: the record of shared identifiers is absent.
    const raw = new DurableCollection<MergeEvent>('crm:merge-event', (e) => e.mergeEventId, undefined, (e) => e.tenantId);
    const ev = (await listMergeEvents(t)).find((e) => e.sourceId === spouse)!;
    const { survivorHeldIdentifiers: _drop, ...legacy } = ev;
    await raw.put(legacy);

    const byPhone = await eraseSubject(t, onlyB);
    expect(byPhone.failed, 'sharing unknown: never treated as B\'s alone').toBeGreaterThan(0);
    expect((await getContact(spouse))!.mergedInto, 'nothing unmerged').toBe(client);
    expect((await getContact(client))!.name).toBe('Ann');

    // Review of #6817 (third block): unmerging this event would take the phone back
    // from the client without knowing whether the client held it too.
    const byEmail = await eraseSubject(t, mail(t, 'Bob'));
    expect(byEmail.failed, 'an unmerge that may strip the client\'s own phone is refused').toBeGreaterThan(0);
    expect((await getContact(spouse))!.mergedInto).toBe(client);
    expect((await getContact(client))!.name).toBe('Ann');
  });

  it('a shared address deeper in a chain refuses before the outer unmerge writes anything', async () => {
    const t = tenant();
    const shared = phone(n * 10 + 6);
    const a = await withPhone(t, 'Ann', []);
    const b = await withPhone(t, 'Bob', [shared]);
    const c = await withPhone(t, 'Cyd', [shared]);
    await mergeContacts(t, b, c); // B and C shared the phone
    await mergeContacts(t, a, b); // then B (with the phone) into A
    const out = await eraseSubject(t, shared);
    expect(out.failed).toBeGreaterThan(0);
    expect((await getContact(b))!.mergedInto, 'the outer merge was not reversed').toBe(a);
    expect((await listMergeEvents(t)).every((e) => !e.unmergedAt)).toBe(true);
  });

  // Review of #6817 (second block): identifiers accept type 'email', so a contact can
  // hold an address as an email IDENTIFIER without it being its primary email.
  it('a filled-in email the survivor already held as an email identifier is shared, not the source\'s', async () => {
    const t = tenant();
    const x = `shared-${n}@${t}.test`;
    // The order a real workspace reaches this in: B exists with primary x, then x is
    // added to the client as an email identifier (the identifiers route's service
    // function does not refuse an address another contact holds).
    const spouse = (await createContact({ tenantId: t, name: 'Bob', email: x, address: 'Bob Street 1' })).contactId;
    const client = (await createContact({ tenantId: t, name: 'Ann', address: 'Ann Street 1' })).contactId;
    await addContactIdentifier(client, t, { type: 'email', value: x, source: 'manual' });
    await mergeContacts(t, client, spouse); // fills the client's blank primary email with x
    const ev = (await listMergeEvents(t)).find((e) => e.sourceId === spouse)!;
    expect(ev.filledFields.email).toBe(x);
    expect(ev.survivorHeldIdentifiers?.map((i) => i.value)).toContain(x);

    const out = await eraseSubject(t, x);
    expect(out.failed, 'never a clean report with the client keeping the address').toBeGreaterThan(0);
    expect(out.failedFeatures).toContain('eraseCrmSubject');
    expect((await getContact(client))!.name).toBe('Ann');
    expect((await getContact(spouse))!.mergedInto, 'nothing unmerged').toBe(client);
  });

  it('a pre-D5 event: an absorbed email the survivor held as its own identifier is ambiguous', async () => {
    const t = tenant();
    const x = `second-${n}@${t}.test`;
    const spouse = (await createContact({ tenantId: t, name: 'Bob', email: x, address: 'Bob Street 1' })).contactId;
    const client = (await createContact({ tenantId: t, name: 'Ann', email: mail(t, 'Ann'), address: 'Ann Street 1' })).contactId;
    await addContactIdentifier(client, t, { type: 'email', value: x, source: 'manual' });
    await mergeContacts(t, client, spouse); // x absorbed (differs from the client's primary)
    const raw = new DurableCollection<MergeEvent>('crm:merge-event', (e) => e.mergeEventId, undefined, (e) => e.tenantId);
    const ev = (await listMergeEvents(t)).find((e) => e.sourceId === spouse)!;
    expect(ev.absorbedIdentifiers.map((i) => i.value)).toContain(x);
    const { survivorHeldIdentifiers: _drop, ...legacy } = ev;
    await raw.put(legacy);

    const out = await eraseSubject(t, x);
    expect(out.failed).toBeGreaterThan(0);
    expect((await getContact(client))!.name).toBe('Ann');
    expect((await getContact(spouse))!.mergedInto).toBe(client);
  });

  it('two merges into one contact that each brought the same phone are ambiguous', async () => {
    const t = tenant();
    const p = phone(n * 10 + 8);
    const a = await withPhone(t, 'Ann', []);
    const b = await withPhone(t, 'Bob', [p]);
    const c = await withPhone(t, 'Cyd', [p]);
    await mergeContacts(t, a, b);
    await mergeContacts(t, a, c);
    const out = await eraseSubject(t, p);
    expect(out.failed).toBeGreaterThan(0);
    expect((await listMergeEvents(t)).every((e) => !e.unmergedAt)).toBe(true);
    expect((await getContact(a))!.name).toBe('Ann');
  });

  // Review of #6817 (fifth block, measured): the seam re-resolves every DERIVED key,
  // and the client's own shared phone (derived from the client's resolution) hit the
  // ambiguity refusal, turning the client's own clean erasure into erasure_partial.
  for (const by of ['own email', 'contact id'] as const) {
    it(`what stays as it was, with a shared phone: erasing the client by its ${by} is clean`, async () => {
      const t = tenant();
      const shared = phone(n * 10 + (by === 'own email' ? 1 : 2) + 100);
      const client = await withPhone(t, 'Ann', [shared]);
      const spouse = await withPhone(t, 'Bob', [shared]);
      await mergeContacts(t, client, spouse);

      const out = await eraseSubject(t, by === 'own email' ? mail(t, 'Ann') : client);
      expect(out.failed, JSON.stringify(out)).toBe(0);
      expect((await getContact(client))!.name).toBe(ERASED_VALUE);
      expect((await getContact(spouse))!.name).toBe(ERASED_VALUE);
      expect((await getContact(spouse))!.mergedInto, 'no unmerge on the client\'s own request').toBe(client);
    });
  }

  it('what stays as it was, with a shared phone: the client\'s access export by its own email is complete', async () => {
    const t = tenant();
    const shared = phone(n * 10 + 103);
    const client = await withPhone(t, 'Ann', [shared]);
    const spouse = await withPhone(t, 'Bob', [shared]);
    await mergeContacts(t, client, spouse);
    const out = await exportSubject(t, mail(t, 'Ann'));
    expect(out.failed, JSON.stringify(out.failedExporters)).toBe(0);
  });

  // Review of #6817 (sixth block): an erasure by USER ID reaches CRM through the
  // users feature's resolver (user id -> email). That email is CRM's first sight of
  // the person, not a key CRM derived, so it must get the full ADR 1245 treatment.
  it('an erasure by user id whose email reached the client through a merge erases only the spouse', async () => {
    const t = tenant();
    const client = await person(t, 'Ann');
    const spouse = await person(t, 'Bob');
    await mergeContacts(t, client, spouse);
    const { userId } = await createUser({ tenantId: t, principalId: `oidc:1245-${n}-bob`, email: mail(t, 'Bob') });

    const out = await eraseSubject(t, userId);
    expect(out.failed, JSON.stringify(out)).toBe(0);
    expect((await getContact(client))!.name, 'the client is never erased on the spouse\'s request').toBe('Ann');
    const b = (await getContact(spouse))!;
    expect(b.mergedInto).toBeUndefined();
    expect(b.name).toBe(ERASED_VALUE);
  });

  it('an access export by user id whose email reached the client through a merge never returns the client', async () => {
    const t = tenant();
    const client = await person(t, 'Ann');
    const spouse = await person(t, 'Bob');
    await mergeContacts(t, client, spouse);
    const { userId } = await createUser({ tenantId: t, principalId: `oidc:1245-${n}-bob`, email: mail(t, 'Bob') });
    const out = await exportSubject(t, userId);
    expect(JSON.stringify(out)).not.toContain('Ann Street 1');
    expect((await getContact(spouse))!.mergedInto, 'an export is read only').toBe(client);
  });

  it('an erasure by user id on an address both contacts held reports erasure_partial', async () => {
    const t = tenant();
    const x = `shared-user-${n}@${t}.test`;
    const spouse = (await createContact({ tenantId: t, name: 'Bob', email: x, address: 'Bob Street 1' })).contactId;
    const client = (await createContact({ tenantId: t, name: 'Ann', address: 'Ann Street 1' })).contactId;
    await addContactIdentifier(client, t, { type: 'email', value: x, source: 'manual' });
    await mergeContacts(t, client, spouse);
    const { userId } = await createUser({ tenantId: t, principalId: `oidc:1245-${n}-x`, email: x });

    const out = await eraseSubject(t, userId);
    expect(out.failed).toBeGreaterThan(0);
    expect((await getContact(client))!.name).toBe('Ann');
    expect((await getContact(spouse))!.mergedInto).toBe(client);
  });

  // Review of #6817 (seventh block, measured): the full export ALSO asks CRM for the
  // spouse's contact id, where the address walk does not run.
  it('the full access export by the spouse\'s email never carries the client\'s row on the phone both held', async () => {
    const t = tenant();
    const shared = phone(n * 10 + 104);
    const client = await withPhone(t, 'Ann', [shared]);
    const spouse = await withPhone(t, 'Bob', [shared]);
    await mergeContacts(t, client, spouse);
    await addSuppression(t, shared, 'complaint', 'user:admin', 'ANN-PRIVATE-NOTE', { channel: 'sms' });

    const out = await exportSubject(t, mail(t, 'Bob'));
    expect(out.failed, JSON.stringify(out.failedExporters)).toBe(0);
    const text = JSON.stringify(out);
    expect(text, 'the client\'s note on the shared number').not.toContain('ANN-PRIVATE-NOTE');
    expect(text, 'nor the client\'s record').not.toContain('Ann Street 1');
    expect(text, 'the spouse\'s own record is there').toContain('Bob Street 1');
  });

  // Review of #6817 (eighth block, measured): one level down. C (with q) into B, then
  // B into A, which already held q: the export also asks CRM for C by contact id.
  it('the full export by the spouse\'s email never carries the client\'s row on a phone shared with a contact merged into the spouse', async () => {
    const t = tenant();
    const q = phone(n * 10 + 105);
    const client = await withPhone(t, 'Ann', [q]);
    const spouse = await withPhone(t, 'Bob', []);
    const third = await withPhone(t, 'Cyd', [q]);
    await mergeContacts(t, spouse, third); // C (with q) into B
    await mergeContacts(t, client, spouse); // B (now with q) into A, which held q first
    await addSuppression(t, q, 'complaint', 'user:admin', 'ANN-PRIVATE-NOTE-2', { channel: 'sms' });

    const out = await exportSubject(t, mail(t, 'Bob'));
    expect(out.failed, JSON.stringify(out.failedExporters)).toBe(0);
    const text = JSON.stringify(out);
    expect(text).not.toContain('ANN-PRIVATE-NOTE-2');
    expect(text).not.toContain('Ann Street 1');
    expect(text).toContain('Bob Street 1');
  });

  it('a never-merged contact whose email another contact also holds is still erased in full (no silent skip)', async () => {
    const t = tenant();
    const x = mail(t, 'Xan');
    const owner = (await createContact({ tenantId: t, name: 'Xan', email: x, address: 'Xan Street 1' })).contactId;
    const other = (await createContact({ tenantId: t, name: 'Yul', address: 'Yul Street 1' })).contactId;
    await addContactIdentifier(other, t, { type: 'email', value: x, source: 'manual' }); // the index now points x at Yul
    await addSuppression(t, x, 'complaint', 'user:admin', 'said to stop, per phone call');

    await eraseCrmSubject(t, owner);
    expect((await getContact(owner))!.name).toBe(ERASED_VALUE);
    const row = (await listSuppressions(t)).find((s) => s.email === x)!;
    expect(row.note, 'the owner\'s own primary email is never left out of its erasure').toBeUndefined();
    expect((await getContact(other))!.name, 'and nobody else is erased').toBe('Yul');
  });

  it('the access export by a shared phone reports itself incomplete instead of returning either record', async () => {
    const t = tenant();
    const shared = phone(n * 10 + 7);
    const client = await withPhone(t, 'Ann', [shared]);
    const spouse = await withPhone(t, 'Bob', [shared]);
    await mergeContacts(t, client, spouse);
    await expect(exportCrmSubject(t, shared)).rejects.toBeInstanceOf(CrmAmbiguousAddressError);
    expect((await getContact(spouse))!.mergedInto, 'an export is read only').toBe(client);
  });
});

// ADR 1256 P3 — one address is one contact PER CLIENT, and a merge never crosses clients,
// so the same person can have a merge chain in each. An erasure is the person's across the
// workspace (D6): every client's chain is walked and unmerged, never only the first.
describe('ADR 1256 P3 — the same address in two clients, each with its own merge', () => {
  async function twoClients(): Promise<{ t: string; email: string; a: { client: string; spouse: string }; b: { client: string; spouse: string } }> {
    const t = tenant();
    const orgA = (await createOrg({ tenantId: t, createdBy: t, name: 'Alpha' })).orgId;
    const orgB = (await createOrg({ tenantId: t, createdBy: t, name: 'Bravo' })).orgId;
    const email = mail(t, 'Bob');
    const pair = async (orgId: string, tag: string): Promise<{ client: string; spouse: string }> => {
      const client = (await createContact({ tenantId: t, orgId, name: `Ann ${tag}`, email: mail(t, `Ann${tag}`), address: `Ann ${tag} Street` })).contactId;
      const spouse = (await createContact({ tenantId: t, orgId, name: `Bob ${tag}`, email, address: `Bob ${tag} Street` })).contactId;
      await mergeContacts(t, client, spouse);
      expect(await resolveContactIdByIdentifier(t, 'email', email, { orgId }), `precondition: ${tag}'s client holds the address`).toBe(client);
      return { client, spouse };
    };
    return { t, email, a: await pair(orgA, 'A'), b: await pair(orgB, 'B') };
  }

  it('the access export resolves to both spouses and to neither client, and unmerges nothing', async () => {
    const { t, email, a, b } = await twoClients();
    const { keys } = await resolveLinkedSubjectKeys(t, email);
    expect(keys.has(a.spouse) && keys.has(b.spouse), 'every client\'s copy of the person').toBe(true);
    expect(keys.has(a.client) || keys.has(b.client), 'never a client the address was merged into').toBe(false);
    expect((await getContact(b.spouse))!.mergedInto, 'an export is read only').toBe(b.client);
  });

  it('an erasure unmerges BOTH chains first, erases both spouses, and leaves both clients intact', async () => {
    const { t, email, a, b } = await twoClients();
    const out = await eraseSubject(t, email);
    expect(out.failed, JSON.stringify(out)).toBe(0);
    for (const { client, spouse } of [a, b]) {
      const c = (await getContact(client))!;
      expect([c.name.startsWith('Ann'), c.mergedInto], 'the client is not erased').toEqual([true, undefined]);
      const s = (await getContact(spouse))!;
      expect([s.mergedInto, s.name, s.email], 'the spouse was unmerged, then erased').toEqual([undefined, ERASED_VALUE, undefined]);
    }
    expect(await unmergeAddressForErasure(t, email), 'nothing left to unmerge').toBe(0);
  });

  it('a number two clients hold: erasing it reaches both clients\' contacts', async () => {
    const t = tenant();
    const orgA = (await createOrg({ tenantId: t, createdBy: t, name: 'Alpha' })).orgId;
    const orgB = (await createOrg({ tenantId: t, createdBy: t, name: 'Bravo' })).orgId;
    const phone = `+1555910${String(n).padStart(4, '0')}`;
    const inA = (await createContact({ tenantId: t, orgId: orgA, name: 'Phil A', phone })).contactId;
    const inB = (await createContact({ tenantId: t, orgId: orgB, name: 'Phil B', phone })).contactId;
    const out = await eraseSubject(t, phone);
    expect(out.failed, JSON.stringify(out)).toBe(0);
    for (const id of [inA, inB]) expect((await getContact(id))!.name, id).toBe(ERASED_VALUE);
  });

  it('a client contact\'s own number is one of the keys a request by its email reaches', async () => {
    const t = tenant();
    const orgA = (await createOrg({ tenantId: t, createdBy: t, name: 'Alpha' })).orgId;
    const phone = `+1555920${String(n).padStart(4, '0')}`;
    const email = mail(t, 'Pat');
    const id = (await createContact({ tenantId: t, orgId: orgA, name: 'Pat A', email, phone })).contactId;
    const { keys } = await resolveLinkedSubjectKeys(t, email);
    expect(keys.has(id)).toBe(true);
    expect(keys.has(phone), 'the number is indexed to this contact in ITS client').toBe(true);
  });

  it('a client\'s claim on one of the subject\'s addresses, left by a contact that is gone, is removed', async () => {
    const t = tenant();
    const orgA = (await createOrg({ tenantId: t, createdBy: t, name: 'Alpha' })).orgId;
    const email = mail(t, 'Gail');
    const other = mail(t, 'Gail.work');
    const id = (await createContact({ tenantId: t, orgId: orgA, name: 'Gail A', email })).contactId;
    await addContactIdentifier(id, t, { type: 'email', value: other, source: 'manual' });
    // The second address's claim in client A, held by a contact row that no longer exists.
    const claims = new DurableCollection<{ claimId: string; tenantId: string; contactId: string; orgId?: string; claimedAt?: string }>('crm:contactkeyclaim', (c) => c.claimId, undefined, (c) => c.tenantId);
    const claimId = `${t}::email::${other}::org::${orgA}`;
    await claims.put({ claimId, tenantId: t, contactId: 'contact-that-is-gone', orgId: orgA, claimedAt: '2026-01-01T00:00:00.000Z' });
    const out = await eraseSubject(t, email);
    expect(out.failed, JSON.stringify(out)).toBe(0);
    expect((await getContact(id))!.name).toBe(ERASED_VALUE);
    expect(await claims.get(claimId), 'the claim key holds the address').toBeNull();
  });
});

describe('ADR 1245 D4 — the access export by a merged address never returns the client', () => {
  it('exports the merged-away contact, resolves no key to the client, and unmerges nothing', async () => {
    const t = tenant();
    const client = await person(t, 'Ann');
    const spouse = await person(t, 'Bob');
    await mergeContacts(t, client, spouse);

    const { keys } = await resolveLinkedSubjectKeys(t, mail(t, 'Bob'));
    expect(keys.has(client), 'the client is not a key of the spouse\'s request').toBe(false);
    expect(keys.has(spouse)).toBe(true);

    const sections = await exportCrmSubject(t, mail(t, 'Bob'));
    const exported = sections.contact as { contactId: string }[];
    expect(exported.map((c) => c.contactId)).toEqual([spouse]);
    expect(JSON.stringify(sections)).not.toContain('Ann Street 1');

    expect((await getContact(spouse))!.mergedInto, 'an export is read only').toBe(client);
    expect((await listMergeEvents(t))[0]!.unmergedAt).toBeUndefined();
  });
});

// Correction 2026-12-17: ADR 0464 §10 finds a contact by its own row when the index has no
// live contact for an email. That row can be a SURVIVOR's, so it goes through the same walk.
describe('ADR 1245 with ADR 0464 §10: an address a merge brought, with no index entry', () => {
  /** The entry a process that died before its index write never made. */
  async function dropIndexEntry(t: string, email: string): Promise<void> {
    await new DurableCollection<{ key: string; tenantId: string }>('cdp:contact-ident', (r) => r.key, undefined, (r) => r.tenantId).delete(`${t}::email::${email}`);
    expect(await resolveContactIdByIdentifier(t, 'email', email, {}), 'unindexed, or this proves nothing').toBeNull();
  }
  async function merged(): Promise<{ t: string; client: string; spouse: string; phone: string; x: string }> {
    const t = tenant();
    const phone = `+1555900${String(n).padStart(4, '0')}`;
    const client = await person(t, 'Ann');
    const spouse = (await createContact({ tenantId: t, name: 'Bob', email: mail(t, 'Bob'), address: 'Bob Street 1', phone })).contactId;
    await mergeContacts(t, client, spouse);
    await dropIndexEntry(t, mail(t, 'Bob'));
    return { t, client, spouse, phone, x: mail(t, 'Bob') };
  }

  it('erases only the merged-away contact, hands on its own phone, and a second run changes nothing', async () => {
    const { t, client, spouse, phone, x } = await merged();
    recorded.length = 0;
    for (const run of ['first', 'second']) {
      const out = await eraseSubject(t, x);
      expect(out.failed, `${run}: ${JSON.stringify(out)}`).toBe(0);
      const a = (await getContact(client))!;
      expect([a.name, a.email, a.address, a.mergedInto], run).toEqual(['Ann', mail(t, 'Ann'), 'Ann Street 1', undefined]);
      const b = (await getContact(spouse))!;
      expect([b.name, b.email, b.mergedInto], run).toEqual([ERASED_VALUE, undefined, undefined]);
    }
    const keys = recorded.filter((r) => r.tenantId === t).map((r) => r.key);
    expect(keys).toEqual(expect.arrayContaining([spouse, phone]));
    expect(keys, 'no eraser of any feature is handed the client').not.toContain(client);
    expect(await resolveContactIdByIdentifier(t, 'email', mail(t, 'Ann'), {})).toBe(client);
  });

  it('walks a chain of merges to its end', async () => {
    const t = tenant();
    const a = await person(t, 'Ann');
    const b = await person(t, 'Bob');
    const c = await person(t, 'Cyd');
    await mergeContacts(t, b, c);
    await mergeContacts(t, a, b);
    await dropIndexEntry(t, mail(t, 'Cyd'));
    const out = await eraseSubject(t, mail(t, 'Cyd'));
    expect(out.failed, JSON.stringify(out)).toBe(0);
    expect([(await getContact(a))!.name, (await getContact(b))!.name, (await getContact(c))!.name]).toEqual(['Ann', 'Bob', ERASED_VALUE]);
  });

  it('an address both contacts held erases nothing and says so', async () => {
    const t = tenant();
    const x = mail(t, 'Bob');
    const spouse = await person(t, 'Bob');
    const client = await person(t, 'Ann');
    await addContactIdentifier(client, t, { type: 'email', value: x, source: 'manual' });
    await mergeContacts(t, client, spouse);
    await dropIndexEntry(t, x);

    await expect(eraseCrmSubject(t, x)).rejects.toBeInstanceOf(CrmAmbiguousAddressError);
    const out = await eraseSubject(t, x);
    expect(out.failedFeatures).toContain('eraseCrmSubject');
    expect((await getContact(client))!.name).toBe('Ann');
    const b = (await getContact(spouse))!;
    expect([b.name, b.mergedInto]).toEqual(['Bob', client]);
  });

  it('an address one contact got by a merge and another live contact also holds erases nothing and says so', async () => {
    const { t, client, spouse, x } = await merged();
    const third = await person(t, 'Cyd');
    await addContactIdentifier(third, t, { type: 'email', value: x, source: 'manual' });
    await dropIndexEntry(t, x);

    await expect(eraseCrmSubject(t, x)).rejects.toBeInstanceOf(CrmAmbiguousAddressError);
    await expect(exportCrmSubject(t, x)).rejects.toBeInstanceOf(CrmAmbiguousAddressError);
    const out = await eraseSubject(t, x);
    expect(out.failedFeatures).toContain('eraseCrmSubject');
    expect([(await getContact(client))!.name, (await getContact(third))!.name, (await getContact(spouse))!.name]).toEqual(['Ann', 'Cyd', 'Bob']);
    expect((await getContact(spouse))!.mergedInto, 'nothing unmerged').toBe(client);
  });

  it('the access export returns the merged-away contact and never the client', async () => {
    const { t, client, spouse, x } = await merged();
    const { keys } = await resolveLinkedSubjectKeys(t, x);
    expect([keys.has(spouse), keys.has(client)]).toEqual([true, false]);
    const own = (await exportCrmSubject(t, x)).contact as { contactId: string }[];
    expect(own.map((c) => c.contactId)).toEqual([spouse]);
    const out = await exportSubject(t, x);
    expect(out.failed, JSON.stringify(out.failedExporters)).toBe(0);
    expect(JSON.stringify(out)).toContain('Bob Street 1');
    expect(JSON.stringify(out)).not.toContain('Ann Street 1');
    expect((await getContact(spouse))!.mergedInto, 'an export is read only').toBe(client);
  });
});
