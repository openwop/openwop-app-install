/**
 * Data A+ assessment — the commerce subject eraser redacts the person's user id
 * where it names them as the acting user (price lists, and through the same
 * loop orders, refunds, stock movements, quotes, revisions and subscriptions).
 * The rows stay.
 *
 * Red when: the erased person's id survives as a price list's `createdBy`, or
 * another person's id is touched (1); a buyer is forgotten before Stripe confirms
 * their subscription stopped, or that erasure reports success, also when the address is
 * typed with other capitals (2-5, ADR-1328 D7); "no such subscription" counts as stopped when
 * the key cannot read it either (4), or a row canceled only on our side as proof (6); the retry
 * finishes without saying what Stripe keeps (5), or that notice hides a failed store (8); a
 * person can confirm an end that Stripe did not answer 404 for, unaudited, or over a legal hold
 * (9, 10), the failed erasure does not send an admin to the operator (8b), or the retry logs
 * such a row every time (11); an erasure a legal hold refuses leaves the person charged, erases
 * or unmerges anything, cancels a doubtful or later subscription (also when two unmerged contacts list one address, or people in two clients one phone),
 * is not on record, answers a timeout wrongly, or audits a stop twice (12-18).
 */
import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setSecret } from '../src/byok/secretResolver.js';
import { confirmSubscriptionEnded, getProductSubscription, retryOwedSubscriptionErasures, __putSubscriptionForTest, type ProductSubscription } from '../src/features/commerce/subscriptions.js';
import { createContact, getContact } from '../src/features/crm/contactsService.js';
import { mergeContacts } from '../src/features/crm/crmMergeService.js';
import { createOrg } from '../src/host/accessControlService.js';
import * as stripeApi from '../src/host/stripe/stripeApi.js';
import { clearRetentionHold, RetentionHoldError, setRetentionHold } from '../src/host/retentionHold.js';
import { createPriceList, listPriceLists } from '../src/features/commerce/pricing.js';
import { eraseSubject, registerSubjectEraser } from '../src/host/subjectErasure.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { OpenwopError } from '../src/types.js';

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

describe('ADR-1328 D7 — erasing a buyer stops their charge first', () => {
  let n = 0;
  beforeEach(async () => { await setSecret('billing:stripe-key', 'sk_test_x'); });
  afterEach(async () => { vi.restoreAllMocks(); await setSecret('billing:stripe-key', ''); });

  /** A buyer in CRM with one live subscription, and another buyer beside them. */
  const seed = async () => {
    n += 1;
    const T = `t-subx-${Date.now().toString(36)}-${n}`;
    const email = `buyer-${n}@x.test`;
    const buyer = (await createContact({ tenantId: T, name: 'Ann', email })).contactId;
    const other = (await createContact({ tenantId: T, name: 'Bo', email: `other-${n}@x.test` })).contactId;
    const put = async (name: string, contactId: string, over: Partial<ProductSubscription> = {}): Promise<string> => {
      const row: ProductSubscription = {
        subscriptionId: `psub:${T}-${name}`, tenantId: T, orgId: T, productId: 'p', contactId, interval: 'monthly', unitPrice: 10, currency: 'USD',
        status: 'active', paymentMode: 'live', stripeSubscriptionId: `sub_${T}_${name}`, nextOrderAt: '2027-01-01T00:00:00.000Z',
        createdBy: 'user:seller', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...over,
      };
      await __putSubscriptionForTest(row);
      return row.subscriptionId;
    };
    const mine = await put('mine', buyer);
    const theirs = await put('theirs', other);
    return { T, email, buyer, other, mine, theirs, put, read: (id: string) => getProductSubscription(T, T, id) };
  };
  const canceled = async (_key: string, id: string) => ({ id, status: 'canceled' });
  const unknownToKey = (): OpenwopError => new OpenwopError('internal_error', "Stripe error: No such subscription: 'sub_1'", 502, { provider: 'stripe', stripeStatus: 404 });

  it('2. Stripe is asked while the row still names the buyer; then the row is canceled and forgets them', async () => {
    const s = await seed();
    const seen: Array<string | undefined> = [];
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockImplementation(async (key, id) => {
      seen.push((await s.read(s.mine))?.contactId);
      return canceled(key, id);
    });
    const result = await eraseSubject(s.T, s.email);
    expect(result.failedFeatures).not.toContain('eraseCommerce');
    expect(cancel.mock.calls).toEqual([['sk_test_x', `sub_${s.T}_mine`]]);
    expect(seen).toEqual([s.buyer]);
    const after = await s.read(s.mine);
    expect(after?.status).toBe('canceled');
    expect(after).not.toHaveProperty('contactId');
    expect(after).not.toHaveProperty('erasureOwed');
    expect(await s.read(s.theirs)).toMatchObject({ status: 'active', contactId: s.other });
  });

  it('3. Stripe refuses: the erasure is incomplete and the link stays; the SAME request, by email, then finishes it', async () => {
    const s = await seed();
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockRejectedValue(new Error('Stripe request failed: timed out.'));
    expect((await eraseSubject(s.T, s.email)).failedFeatures).toContain('eraseCommerce');
    expect(await s.read(s.mine)).toMatchObject({ status: 'active', contactId: s.buyer });

    // CRM has forgotten the address by now, so nothing maps it to the contact any more.
    // Still refused: the repeat must not report success over a running charge.
    expect((await eraseSubject(s.T, s.email)).failedFeatures).toContain('eraseCommerce');

    cancel.mockImplementation(canceled);
    expect((await eraseSubject(s.T, s.email)).failedFeatures).not.toContain('eraseCommerce');
    const after = await s.read(s.mine);
    expect(after?.status).toBe('canceled');
    expect(after).not.toHaveProperty('contactId');
  });

  it('3b. the repeat finds the row when the address is typed with other capitals', async () => {
    const s = await seed();
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockRejectedValue(new Error('Stripe request failed: timed out.'));
    const typed = s.email.toUpperCase();
    expect((await eraseSubject(s.T, typed)).failedFeatures).toContain('eraseCommerce');
    expect((await eraseSubject(s.T, s.email)).failedFeatures).toContain('eraseCommerce');
    expect((await eraseSubject(s.T, ` ${s.email.replace('buyer', 'Buyer')}`)).failedFeatures).toContain('eraseCommerce');
    cancel.mockImplementation(canceled);
    expect((await eraseSubject(s.T, s.email)).failedFeatures).not.toContain('eraseCommerce');
    expect((await s.read(s.mine))?.status).toBe('canceled');
  });

  it('4. no Stripe key, or a key for the other mode, is a refusal too', async () => {
    const s = await seed();
    await setSecret('billing:stripe-key', '');
    expect((await eraseSubject(s.T, s.buyer)).failedFeatures).toContain('eraseCommerce');
    await setSecret('billing:stripe-key', 'sk_test_x');
    // The key of another account or mode: Stripe knows the subscription under neither call,
    // and it may still be charging there.
    vi.spyOn(stripeApi, 'cancelStripeSubscription').mockRejectedValue(unknownToKey());
    const read = vi.spyOn(stripeApi, 'getStripeSubscription').mockRejectedValue(unknownToKey());
    expect((await eraseSubject(s.T, s.buyer)).failedFeatures).toContain('eraseCommerce');
    expect(await s.read(s.mine)).toMatchObject({ status: 'active', contactId: s.buyer, erasureOwed: expect.any(Array) });
    // Refused, and still running when read.
    read.mockResolvedValue({ status: 'active' });
    expect((await eraseSubject(s.T, s.buyer)).failedFeatures).toContain('eraseCommerce');
    expect((await s.read(s.mine))?.contactId).toBe(s.buyer);
    // Refused because it has already ended: that is what was asked for.
    read.mockResolvedValue({ status: 'canceled', ended_at: 1_790_000_000 });
    expect((await eraseSubject(s.T, s.buyer)).failedFeatures).not.toContain('eraseCommerce');
    expect(await s.read(s.mine)).not.toHaveProperty('contactId');
  });

  it('5. the sweep finishes an owed erasure by itself; under a legal hold it stops the charge and keeps the link', async () => {
    const s = await seed();
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockRejectedValue(new Error('Stripe request failed: timed out.'));
    await eraseSubject(s.T, s.buyer);
    cancel.mockClear();
    cancel.mockImplementation(canceled);
    await setRetentionHold(s.T, 'litigation');
    const told = () => hostExtStorage().listAudit({ actionPrefix: 'commerce.subscription.erased-customer-kept-at-stripe', tenantId: s.T });
    await retryOwedSubscriptionErasures();
    expect(await told()).toEqual([]);
    expect(await s.read(s.mine)).toMatchObject({ status: 'canceled', contactId: s.buyer, erasureOwed: expect.any(Array) });
    await clearRetentionHold(s.T);
    await retryOwedSubscriptionErasures();
    expect(cancel.mock.calls.filter(([, id]) => id === `sub_${s.T}_mine`)).toHaveLength(1);
    expect(await s.read(s.mine)).not.toHaveProperty('contactId');
    const rows = await told();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toMatchObject({ subscriptionId: s.mine, stripeSubscriptionId: `sub_${s.T}_mine`, todo: expect.stringMatching(/delete the customer in Stripe/) });
    for (const personal of [s.email, s.buyer, 'Ann']) expect(JSON.stringify(rows[0]!.payload)).not.toContain(personal);
    expect(await s.read(s.theirs)).toMatchObject({ status: 'active', contactId: s.other });
  });

  it('6. a row canceled only on our side is checked at Stripe first; one with a known end is not asked about', async () => {
    const s = await seed();
    const old = await s.put('old', s.other, { status: 'canceled' });
    const known = await s.put('known', s.other, { status: 'canceled', canceledAt: '2026-12-02T00:00:00.000Z' });
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockRejectedValue(new Error('Stripe request failed: timed out.'));
    expect((await eraseSubject(s.T, s.other)).failedFeatures).toContain('eraseCommerce');
    expect((await s.read(old))?.contactId).toBe(s.other);
    expect(await s.read(known)).not.toHaveProperty('contactId');
    expect(cancel.mock.calls.map(([, id]) => id).sort()).toEqual([`sub_${s.T}_old`, `sub_${s.T}_theirs`]);
    cancel.mockImplementation(canceled);
    expect((await eraseSubject(s.T, s.other)).failedFeatures).not.toContain('eraseCommerce');
    expect(await s.read(old)).not.toHaveProperty('contactId');
  });

  it('7. a subscription bought while Stripe answers is stopped too; the result names what Stripe keeps', async () => {
    const s = await seed();
    let late = '';
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockImplementation(async (key, id) => {
      if (!late) late = await s.put('late', s.buyer);
      return canceled(key, id);
    });
    const kept = (r: Awaited<ReturnType<typeof eraseSubject>>): unknown => r.stores.find((x) => x.store === 'eraseCommerce')?.keptOutside;
    expect(kept(await eraseSubject(s.T, s.buyer))).toBe('stripe');
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(await s.read(late)).toMatchObject({ status: 'canceled' });
    expect(await s.read(late)).not.toHaveProperty('contactId');
    expect(await s.read(late)).toHaveProperty('stripeSubscriptionId'); // how the operator finds the customer
    expect(kept(await eraseSubject(s.T, 'user:nobody'))).toBeUndefined();
  });

  it('8. what Stripe keeps is said beside a failed store, and the erasure is still failed', async () => {
    const s = await seed();
    vi.spyOn(stripeApi, 'cancelStripeSubscription').mockImplementation(canceled);
    registerSubjectEraser(async function eraseBrokenStore(tenantId: string) { if (tenantId === s.T) throw new Error('store down'); });
    const result = await eraseSubject(s.T, s.buyer);
    expect(result.failed).toBeGreaterThan(0);
    expect(result.failedFeatures).toContain('eraseBrokenStore');
    expect(result.stores).toEqual(expect.arrayContaining([
      { store: 'eraseCommerce', keptOutside: 'stripe', outcome: 'ran' },
      { store: 'eraseBrokenStore', outcome: 'failed' },
    ]));
  });

  const by = { actor: 'user:operator', reason: 'Old account closed, ended 1 May' };
  const confirmations = (T: string) => hostExtStorage().listAudit({ actionPrefix: 'commerce.subscription.end-confirmed', tenantId: T });
  /** An owed row whose Stripe account is no longer the host's. */
  const lost = async () => {
    const s = await seed();
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockRejectedValue(unknownToKey());
    const read = vi.spyOn(stripeApi, 'getStripeSubscription').mockRejectedValue(unknownToKey());
    await eraseSubject(s.T, s.buyer);
    return { ...s, cancel, read, row: () => s.read(s.mine), confirm: () => confirmSubscriptionEnded(s.T, s.T, s.mine, by) };
  };

  it('8b. the failed result says that the operator must act only when Stripe does not know the subscription', async () => {
    const s = await lost();
    const line = async () => (await eraseSubject(s.T, s.buyer)).stores.find((x) => x.store === 'eraseCommerce');
    expect(await line()).toEqual({ store: 'eraseCommerce', outcome: 'failed', needsOperator: 'stripe' });
    s.cancel.mockRejectedValue(new Error('Stripe request failed: timed out.'));
    expect(await line()).toEqual({ store: 'eraseCommerce', outcome: 'failed' });
  });

  it('9. a confirmed end finishes the erasure on the next retry; a legal hold still keeps the link', async () => {
    const s = await lost();
    expect(await s.confirm()).toEqual({ outcome: 'confirmed' });
    expect(await s.confirm()).toEqual({ outcome: 'already_confirmed' });
    const rows = await confirmations(s.T);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ principalId: 'user:operator', payload: { reason: by.reason, stripeSubscriptionId: `sub_${s.T}_mine`, at: expect.any(String), warning: expect.stringMatching(/may still be charged/) } });
    expect(await s.row()).toMatchObject({ status: 'active', contactId: s.buyer });
    await setRetentionHold(s.T, 'litigation');
    await retryOwedSubscriptionErasures();
    expect(await s.row()).toMatchObject({ status: 'canceled', contactId: s.buyer });
    expect(await s.row()).not.toHaveProperty('canceledAt'); // nobody told us when
    await clearRetentionHold(s.T);
    await retryOwedSubscriptionErasures();
    expect(await s.row()).not.toHaveProperty('contactId');
    expect(await s.row()).not.toHaveProperty('erasureOwed');
  });

  it('10. refused while Stripe is unreachable or says it runs, without a key, and when nothing is owed; never believed over Stripe', async () => {
    const s = await lost();
    const refused = async (): Promise<void> => { await expect(s.confirm()).rejects.toMatchObject({ httpStatus: 409, details: { code: 'confirmation_not_allowed' } }); };
    s.read.mockRejectedValue(new Error('Stripe request failed: timed out.'));
    await refused();
    s.read.mockRejectedValue(new OpenwopError('internal_error', 'Stripe error: bad request', 502, { stripeStatus: 400 }));
    await refused();
    s.read.mockResolvedValue({ status: 'active' });
    await refused();
    await setSecret('billing:stripe-key', '');
    await refused();
    await setSecret('billing:stripe-key', 'sk_test_x');
    await expect(confirmSubscriptionEnded(s.T, s.T, s.theirs, by)).rejects.toMatchObject({ httpStatus: 409, details: { code: 'erasure_not_owed' } });
    expect(await confirmSubscriptionEnded(s.T, 'another-org', s.mine, by)).toBeNull();
    expect(await confirmations(s.T)).toEqual([]);
    expect(await s.row()).not.toHaveProperty('endConfirmedAt');

    // Confirmed, then the old key comes back and Stripe says it runs: the charge is not taken as over.
    s.read.mockRejectedValue(unknownToKey());
    await s.confirm();
    s.read.mockResolvedValue({ status: 'active' });
    await retryOwedSubscriptionErasures();
    expect(await s.row()).toMatchObject({ status: 'active', contactId: s.buyer });
  });

  it('11. no audit entry, no confirmation; and the retry logs such a row once a day', async () => {
    const s = await lost();
    vi.spyOn(hostExtStorage(), 'appendAudit').mockRejectedValueOnce(new Error('audit down'));
    await expect(s.confirm()).rejects.toThrow('audit down');
    expect(await s.row()).not.toHaveProperty('endConfirmedAt');

    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof process.stderr.write);
    const said = (): number => lines.filter((l) => l.includes('an erasure is not finished') && l.includes(s.mine)).length;
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    try {
      await retryOwedSubscriptionErasures();
      vi.setSystemTime(t0 + 15 * 60_000);
      await retryOwedSubscriptionErasures();
      expect(said()).toBe(1);
      vi.setSystemTime(t0 + 25 * 60 * 60_000);
      await retryOwedSubscriptionErasures();
      expect(said()).toBe(2);
      // An outage is a different matter: it is said every time.
      s.cancel.mockRejectedValue(new Error('Stripe request failed: timed out.'));
      await retryOwedSubscriptionErasures();
      await retryOwedSubscriptionErasures();
      expect(said()).toBe(4);
    } finally { vi.useRealTimers(); }
  });

  // The erasure is refused by a legal hold: nothing is erased, the charge stops all the same.
  const refusedUnderHold = (T: string, key: string): Promise<unknown> =>
    eraseSubject(T, key, { actor: 'user:asker' }).then(() => { throw new Error('the erasure ran under a hold'); }, (err: unknown) => {
      if (!(err instanceof RetentionHoldError)) throw err;
      return err.charges;
    });
  const asks = (T: string) => hostExtStorage().listAudit({ actionPrefix: 'commerce.subscription.stop-asked-under-hold', tenantId: T });

  it('12. a request a hold refuses stops every charge of that person, once, and keeps every record, also after the hold', async () => {
    const s = await seed();
    const second = await s.put('second', s.buyer);
    await setRetentionHold(s.T, 'litigation');
    const marked: unknown[] = [];
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockImplementation(async (key, id) => {
      for (const row of [s.mine, second]) marked.push((await s.read(row))?.chargeStopOwedSince);
      return canceled(key, id);
    });
    expect(await refusedUnderHold(s.T, s.email)).toBe('stopped');
    expect(cancel.mock.calls.map(([, id]) => id).sort()).toEqual([`sub_${s.T}_mine`, `sub_${s.T}_second`]);
    expect(marked.slice(0, 2), 'both are owed on record before Stripe is first called').toEqual([expect.any(String), expect.any(String)]);
    for (const id of [s.mine, second]) {
      expect(await s.read(id)).toMatchObject({ status: 'canceled', contactId: s.buyer, createdBy: 'user:seller' });
      expect(await s.read(id)).not.toHaveProperty('chargeStopOwedSince');
      expect(await s.read(id)).not.toHaveProperty('erasureOwed');
    }
    expect(await getContact(s.buyer)).toMatchObject({ name: 'Ann', email: s.email });
    expect(await s.read(s.theirs)).toMatchObject({ status: 'active', contactId: s.other });
    const rows = await asks(s.T);
    expect(rows.map((r) => r.resource).sort()).toEqual([s.mine, second].sort());
    expect(rows[0]).toMatchObject({ principalId: 'user:asker', payload: { holdSince: expect.any(String), refund: 'none' } });
    for (const personal of [s.email, s.buyer, 'Ann']) expect(JSON.stringify(rows.map((r) => r.payload))).not.toContain(personal);

    expect(await refusedUnderHold(s.T, s.email), 'asked again: nothing runs any more').toBe('none');
    await clearRetentionHold(s.T);
    await retryOwedSubscriptionErasures();
    expect(cancel.mock.calls.filter(([, id]) => id.startsWith(`sub_${s.T}`))).toHaveLength(2);
    expect((await s.read(s.mine))?.contactId, 'the refused erasure is not finished behind anyone\'s back').toBe(s.buyer);
  });

  it('13. Stripe fails: the answer says so and the sweep stops the charge later, but not a subscription bought since', async () => {
    const s = await seed();
    await setRetentionHold(s.T, 'litigation');
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockRejectedValue(new Error('Stripe request failed: timed out.'));
    expect(await refusedUnderHold(s.T, s.buyer)).toBe('retrying');
    expect(await s.read(s.mine)).toMatchObject({ status: 'active', contactId: s.buyer, chargeStopOwedSince: expect.any(String) });
    const later = await s.put('later', s.buyer);
    cancel.mockClear();
    await retryOwedSubscriptionErasures();
    expect(cancel.mock.calls.filter(([, id]) => id.startsWith(`sub_${s.T}`))).toHaveLength(1);
    cancel.mockImplementation(canceled);
    await clearRetentionHold(s.T); // lifted meanwhile: the person still asked not to be charged
    await retryOwedSubscriptionErasures();
    expect(await s.read(s.mine)).toMatchObject({ status: 'canceled', contactId: s.buyer });
    expect(await s.read(s.mine)).not.toHaveProperty('chargeStopOwedSince');
    expect(await s.read(later)).toMatchObject({ status: 'active', contactId: s.buyer });
  });

  it('14. a merged address reaches only its own contact, without unmerging; one that two contacts held cancels nothing', async () => {
    const s = await seed();
    await mergeContacts(s.T, s.other, s.buyer); // the buyer is merged into the other contact
    await setRetentionHold(s.T, 'litigation');
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockImplementation(canceled);
    expect(await refusedUnderHold(s.T, s.email)).toBe('stopped');
    expect(cancel.mock.calls.map(([, id]) => id)).toEqual([`sub_${s.T}_mine`]);
    expect((await getContact(s.buyer))?.mergedInto, 'the merge is a record too').toBe(s.other);

    const phone = `+1555900${String(n).padStart(4, '0')}`;
    const both = async (name: string): Promise<string> => (await createContact({ tenantId: s.T, name, email: `${name}-${n}@x.test`, identifiers: [{ type: 'phone', value: phone, source: 'manual' }] })).contactId;
    const cy = await both('cy'); const di = await both('di');
    const cys = await s.put('cys', cy); const dis = await s.put('dis', di);
    await clearRetentionHold(s.T);
    await mergeContacts(s.T, cy, di);
    await setRetentionHold(s.T, 'litigation');
    cancel.mockClear();
    expect(await refusedUnderHold(s.T, phone)).toBe('unclear');
    expect(cancel).not.toHaveBeenCalled();
    for (const id of [cys, dis]) {
      expect((await s.read(id))?.status).toBe('active');
      expect(await s.read(id)).not.toHaveProperty('chargeStopOwedSince');
    }
  });

  it('14b. an address two unmerged contacts list cancels nothing; the contact itself, or an address that is theirs alone, does', async () => {
    const s = await seed();
    await setRetentionHold(s.T, 'litigation');
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockImplementation(canceled);
    for (const [type, value] of [['phone', `+1555800${String(n).padStart(4, '0')}`], ['email', `family-${n}@x.test`]] as const) {
      const make = async (name: string): Promise<{ id: string; sub: string }> => {
        const id = (await createContact({ tenantId: s.T, name, email: `${name}-${type}-${n}@x.test`, identifiers: [{ type, value, source: 'manual' }] })).contactId;
        return { id, sub: await s.put(`${name}-${type}`, id) };
      };
      const eve = await make('eve'); const fay = await make('fay'); // the index names fay, saved last
      expect(await refusedUnderHold(s.T, value), type).toBe('unclear');
      expect(cancel).not.toHaveBeenCalled();
      for (const c of [eve, fay]) {
        expect((await s.read(c.sub))?.status).toBe('active');
        expect(await s.read(c.sub)).not.toHaveProperty('chargeStopOwedSince');
      }
      expect(await refusedUnderHold(s.T, eve.id)).toBe('stopped');
      expect(cancel.mock.calls.map(([, id]) => id), 'not the other one, through the address they share').toEqual([`sub_${s.T}_eve-${type}`]);
      expect(await refusedUnderHold(s.T, `fay-${type}-${n}@x.test`)).toBe('stopped');
      expect((await s.read(fay.sub))?.status).toBe('canceled');
      cancel.mockClear();
    }

    // In different clients: one email is one person, one phone number may be two.
    const phone = `+1555700${String(n).padStart(4, '0')}`;
    const inClient = async (name: string, client: string, email: string): Promise<{ id: string; sub: string }> => {
      const { orgId } = await createOrg({ tenantId: s.T, createdBy: 'user:owner', name: `Client ${client}` });
      const id = (await createContact({ tenantId: s.T, orgId, name, email, identifiers: [{ type: 'phone', value: phone, source: 'manual' }] })).contactId;
      return { id, sub: await s.put(`${name}-${client}`, id) };
    };
    const gus = await inClient('gus', 'a', `gus-${n}@x.test`);
    const hal = await inClient('hal', 'b', `hal-${n}@x.test`);
    const ivyA = await inClient('ivy', 'c', `ivy-${n}@x.test`);
    const ivyB = await inClient('ivy', 'd', `ivy-${n}@x.test`);
    const asked = (): string[] => cancel.mock.calls.map(([, id]) => id).sort();
    expect(await refusedUnderHold(s.T, phone)).toBe('unclear');
    expect(asked()).toEqual([]);
    for (const c of [gus, hal, ivyA, ivyB]) expect(await s.read(c.sub)).not.toHaveProperty('chargeStopOwedSince');
    expect(await refusedUnderHold(s.T, `gus-${n}@x.test`)).toBe('stopped');
    expect(asked(), 'by email: only the person named').toEqual([`sub_${s.T}_gus-a`]);
    cancel.mockClear();
    expect(await refusedUnderHold(s.T, hal.id)).toBe('stopped');
    expect(asked(), 'by contact id: only the person named').toEqual([`sub_${s.T}_hal-b`]);
    cancel.mockClear();
    expect(await refusedUnderHold(s.T, `ivy-${n}@x.test`)).toBe('stopped');
    expect(asked(), 'one email in two clients is one person').toEqual([`sub_${s.T}_ivy-c`, `sub_${s.T}_ivy-d`]);
  });

  it('15. a demo subscription makes no Stripe call; one Stripe does not know waits for the operator, who can confirm it', async () => {
    const s = await seed();
    const demo = await s.put('demo', s.other, { paymentMode: 'demo', stripeSubscriptionId: undefined });
    await __putSubscriptionForTest({ ...(await s.read(s.theirs))!, status: 'canceled', canceledAt: '2026-12-02T00:00:00.000Z' });
    await setRetentionHold(s.T, 'litigation');
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockRejectedValue(unknownToKey());
    const read = vi.spyOn(stripeApi, 'getStripeSubscription').mockRejectedValue(unknownToKey());
    expect(await refusedUnderHold(s.T, s.other)).toBe('stopped');
    expect((await s.read(demo))?.status).toBe('canceled');
    expect(cancel).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();

    expect(await refusedUnderHold(s.T, s.buyer)).toBe('ask-operator');
    expect(await confirmSubscriptionEnded(s.T, s.T, s.mine, by)).toEqual({ outcome: 'confirmed' });
    await retryOwedSubscriptionErasures();
    expect(await s.read(s.mine)).toMatchObject({ status: 'canceled', contactId: s.buyer });
  });

  it('16. without an audit entry nothing is cancelled, and the answer says to ask again', async () => {
    const s = await seed();
    await setRetentionHold(s.T, 'litigation');
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockImplementation(canceled);
    vi.spyOn(hostExtStorage(), 'appendAudit').mockRejectedValueOnce(new Error('audit down'));
    expect(await refusedUnderHold(s.T, s.buyer)).toBe('failed');
    expect(cancel).not.toHaveBeenCalled();
    expect(await s.read(s.mine)).not.toHaveProperty('chargeStopOwedSince');
    expect(await refusedUnderHold(s.T, s.buyer)).toBe('stopped');
  });

  it('17. a timeout is `retrying` once every stop is saved, and `failed` before that', async () => {
    const s = await seed();
    await setRetentionHold(s.T, 'litigation');
    vi.stubEnv('OPENWOP_ERASER_TIMEOUT_MS', '1000');
    try {
      const never = new Promise<never>(() => {});
      vi.spyOn(hostExtStorage(), 'appendAudit').mockReturnValueOnce(never);
      expect(await refusedUnderHold(s.T, s.buyer)).toBe('failed');
      expect(await s.read(s.mine)).not.toHaveProperty('chargeStopOwedSince');
      const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockReturnValue(never);
      expect(await refusedUnderHold(s.T, s.buyer)).toBe('retrying');
      expect(await s.read(s.mine)).toMatchObject({ status: 'active', chargeStopOwedSince: expect.any(String) });
      cancel.mockImplementation(canceled);
      await retryOwedSubscriptionErasures();
      expect((await s.read(s.mine))?.status).toBe('canceled');
    } finally { vi.unstubAllEnvs(); }
  });

  it('18. an erasure after the hold settles a stop still owed; the sweep then neither asks Stripe nor records a stop', async () => {
    const s = await seed();
    await setRetentionHold(s.T, 'litigation');
    const cancel = vi.spyOn(stripeApi, 'cancelStripeSubscription').mockRejectedValue(new Error('Stripe request failed: timed out.'));
    expect(await refusedUnderHold(s.T, s.buyer)).toBe('retrying');
    await clearRetentionHold(s.T);
    cancel.mockImplementation(canceled);
    expect((await eraseSubject(s.T, s.buyer)).failed).toBe(0);
    expect(await s.read(s.mine)).toMatchObject({ status: 'canceled' });
    for (const gone of ['contactId', 'erasureOwed', 'chargeStopOwedSince']) expect(await s.read(s.mine)).not.toHaveProperty(gone);
    cancel.mockClear();
    await retryOwedSubscriptionErasures();
    expect(cancel.mock.calls.filter(([, id]) => id.startsWith(`sub_${s.T}`))).toEqual([]);
    expect(await hostExtStorage().listAudit({ actionPrefix: 'commerce.subscription.stopped-under-hold', tenantId: s.T })).toEqual([]);
  });
});
