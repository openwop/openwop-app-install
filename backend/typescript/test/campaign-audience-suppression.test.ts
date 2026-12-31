/**
 * Suppression list + audience sync (ADR 0217 / campaign gap plan C3):
 *   - suppression CRUD + the honesty rule (system reasons aren't operator-removable)
 *     and the SUPP-1 per-tenant cap counter;
 *   - buildAudienceUpload excludes no-email / consent-refused / suppressed members and
 *     emits exactly sha256(trim+lowercase email) for the rest (raw addresses and
 *     contactIds never in the output);
 *   - adsAdapter.syncAudience DEFAULTS to require-approval (PII-adjacent): one pending
 *     approval per content while pending; approve → the upload proceeds to the platform
 *     leg (no connection in tests ⇒ no_connection — i.e. PAST the gate); 'disabled'
 *     refuses.
 * The email-send suppression subtraction (skipped:'suppressed') is covered by
 * `email-campaign-send.test.ts`, not here.
 *
 * Sabotage that turns it red: drop the lower-casing in `normalizeEmail`; lift the
 * system-reason rule in `removeSuppression`; skip the `+1` counter bump or loosen the cap
 * compare; treat 'suppressed' as clear / skip the consent check / hash a different input
 * in `buildAudienceUpload`; start `syncAudience` approved, re-mint the approval while
 * pending, or ignore the 'disabled' policy.
 * An opt-out outlives a hold: return a held row unchanged on an unsubscribe; drop the carried
 * opt-out when a new reason lands; let a manual hold replace a bounce or a complaint; delete
 * the row on a plain release; or lift the whole held row in `removeSuppressionIf`.
 * Double guard (honest ceiling): the counter DECREMENT on remove is masked by the
 * boundary scan-verify (`reconcileCount`) — a stale-high counter never refuses, by design.
 */

import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { __hostExtStorage, __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { addSuppression, isSuppressed, removeSuppression, removeSuppressionIf, suppressionCheck, listSuppressions, __clearSuppressions, type SuppressionEntry } from '../src/features/crm/suppressionService.js';
import { buildAudienceUpload } from '../src/features/campaign-connectors/audienceService.js';
import { createSegment } from '../src/features/crm/segmentsService.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { recordConsent } from '../src/features/consent/consentService.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault, registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { consentFeature } from '../src/features/consent/feature.js';
import { setGovernancePolicy } from '../src/host/governanceService.js';
import { listApprovals, resolveApproval } from '../src/host/approvalService.js';
import { makeAdsAdapter, setAdsAccountHoldersReader } from '../src/host/adsAdapter.js';

// Storage-only boot: every subject here is a host-ext DurableCollection.
let storage: Storage;
beforeAll(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  setAdsAccountHoldersReader(async () => new Set()); // what createApp's feature boot would register; nobody holds the account here
  if (consentFeature.toggleDefault) registerToggleDefault(consentFeature.toggleDefault); // what createApp's feature boot would do
});
afterAll(async () => { setAdsAccountHoldersReader(null); await storage.close(); __resetHostExtPersistence(); });

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

function storageOrThrow() {
  const s = __hostExtStorage();
  if (!s) throw new Error('host-ext storage not initialized');
  return s;
}

describe('ADR 0217 — suppression service', () => {
  const T = 'user:suppress-test';
  it('normalizes, upserts, and enforces the system-reason removal rule', async () => {
    await addSuppression(T, '  Bounce@Example.COM ', 'bounced', 'test');
    expect(await isSuppressed(T, 'bounce@example.com')).toBe(true);
    expect(await isSuppressed(T, 'BOUNCE@example.com')).toBe(true);
    expect(await isSuppressed('user:other-tenant', 'bounce@example.com')).toBe(false);

    // A system reason is NOT operator-removable…
    await expect(removeSuppression(T, 'bounce@example.com')).rejects.toThrowError(/re-opting in/);
    // …a manual one is.
    await addSuppression(T, 'hold@example.com', 'manual', 'test');
    expect(await removeSuppression(T, 'hold@example.com')).toBe(true);
    expect((await listSuppressions(T)).map((s) => s.email)).toEqual(['bounce@example.com']);
  });

  describe('an opt-out outlives a hold', () => {
    const O = 'user:optout-hold';
    const rowOf = async (address: string): Promise<SuppressionEntry | undefined> => (await listSuppressions(O)).find((s) => s.address === address);
    const email = (address: string, purpose: 'marketing' | 'transactional') => suppressionCheck(O, { channel: 'email', address, purpose });

    it('hold, then unsubscribe: both are on the row, and lifting the hold leaves the unsubscribe', async () => {
      await addSuppression(O, 'held@x.com', 'manual', 'user:admin', 'dispute');
      await addSuppression(O, 'held@x.com', 'unsubscribed', 'contact:c1', 'campaign:1');
      expect(await rowOf('held@x.com')).toMatchObject({ reason: 'manual', actor: 'user:admin', note: 'dispute', unsubscribedBy: 'contact:c1', unsubscribedNote: 'campaign:1', unsubscribedAt: expect.any(String) });
      expect(await email('held@x.com', 'transactional'), 'the hold still stops service mail').toBe('suppressed');

      expect(await removeSuppression(O, 'held@x.com')).toBe(true);
      const left = await rowOf('held@x.com');
      expect(left).toMatchObject({ reason: 'unsubscribed', actor: 'contact:c1', note: 'campaign:1' });
      expect(left?.unsubscribedAt, 'an unsubscribed row says it once').toBeUndefined();
      expect(await email('held@x.com', 'marketing')).toBe('suppressed');
      expect(await email('held@x.com', 'transactional'), 'the hold is gone').toBe('clear');
      await expect(removeSuppression(O, 'held@x.com'), 'a second release is not a way round').rejects.toThrowError(/re-opting in/);
    });

    it('unsubscribe, then hold: the date and actor of the unsubscribe survive the hold and its release', async () => {
      const no = await addSuppression(O, 'left@x.com', 'unsubscribed', 'contact:c2', 'campaign:2');
      await addSuppression(O, 'left@x.com', 'manual', 'user:admin');
      await addSuppression(O, 'left@x.com', 'manual', 'user:other', 'again');
      expect(await rowOf('left@x.com')).toMatchObject({ reason: 'manual', actor: 'user:other', unsubscribedAt: no.at, unsubscribedBy: 'contact:c2' });
      expect(await removeSuppression(O, 'left@x.com')).toBe(true);
      expect(await rowOf('left@x.com')).toMatchObject({ reason: 'unsubscribed', at: no.at, actor: 'contact:c2', note: 'campaign:2' });
    });

    it.each(['bounced', 'complaint'] as const)('a manual hold never replaces a %s row, so a plain release cannot clear it', async (reason) => {
      const address = `${reason}-kept@x.com`;
      await addSuppression(O, address, reason, 'webhook:test', 'provider');
      await addSuppression(O, address, 'manual', 'user:admin', 'mine');
      expect(await rowOf(address)).toMatchObject({ reason, actor: 'webhook:test', note: 'provider' });
      await expect(removeSuppression(O, address)).rejects.toThrowError(/re-opting in/);
    });

    it.each(['bounced', 'complaint', 'manual'] as const)('a forced release of a %s row leaves the opt-out; removing that takes a second one', async (reason) => {
      const address = `${reason}-gone@x.com`;
      const no = await addSuppression(O, address, 'unsubscribed', 'contact:c3', 'campaign:3');
      await addSuppression(O, address, reason, 'webhook:test', 'provider');
      expect(await rowOf(address)).toMatchObject({ reason, unsubscribedBy: 'contact:c3' });
      expect(await removeSuppression(O, address, { force: true, shown: reason })).toBe(true);
      // The same request again, or one from a page loaded before: the row now says something else.
      await expect(removeSuppression(O, address, { force: true, shown: reason })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'suppression_changed', current: 'unsubscribed' } });
      expect(await rowOf(address)).toMatchObject({ reason: 'unsubscribed', at: no.at, actor: 'contact:c3', note: 'campaign:3' });
      expect(await email(address, 'marketing')).toBe('suppressed');
      expect(await removeSuppression(O, address, { force: true, shown: 'unsubscribed' })).toBe(true);
      expect(await rowOf(address)).toBeUndefined();
    });

    it('a forced release checks the reason it was shown on every try, and must name one', async () => {
      const address = 'force-race@x.com';
      await addSuppression(O, address, 'bounced', 'webhook:test');
      await expect(removeSuppression(O, address, { force: true })).rejects.toMatchObject({ httpStatus: 400, details: { field: 'reason' } });
      const s = storageOrThrow();
      const cad = s.kvCompareAndDelete.bind(s);
      let raced = false;
      // Another operator's release, then the person's own unsubscribe, land after the first read.
      const spy = vi.spyOn(s, 'kvCompareAndDelete').mockImplementation(async (k, ...rest) => {
        if (!raced && k.endsWith(address)) {
          raced = true;
          await removeSuppression(O, address, { force: true, shown: 'bounced' });
          await addSuppression(O, address, 'unsubscribed', 'contact:c5');
        }
        return cad(k, ...rest);
      });
      try { await expect(removeSuppression(O, address, { force: true, shown: 'bounced' })).rejects.toMatchObject({ httpStatus: 409 }); } finally { spy.mockRestore(); }
      expect(raced).toBe(true);
      expect(await rowOf(address)).toMatchObject({ reason: 'unsubscribed', actor: 'contact:c5' });
    });

    it('a forced release of a bounce nobody opted out under deletes it', async () => {
      await addSuppression(O, 'only-bounced@x.com', 'bounced', 'webhook:test');
      expect(await removeSuppression(O, 'only-bounced@x.com', { force: true, shown: 'bounced' })).toBe(true);
      expect(await rowOf('only-bounced@x.com')).toBeUndefined();
    });

    it('a hold nobody opted out under is deleted when lifted, as before (rows without the new fields too)', async () => {
      await addSuppression(O, 'plain@x.com', 'manual', 'user:admin');
      expect(await removeSuppression(O, 'plain@x.com')).toBe(true);
      expect(await rowOf('plain@x.com')).toBeUndefined();
    });

    it('a client-scoped SMS hold keeps the STOP under it, and a START lifts the STOP but not the hold', async () => {
      const scope = { channel: 'sms' as const, senderOrgId: 'client-a' };
      const n = '+15550107001';
      await addSuppression(O, n, 'manual', 'user:admin', undefined, scope);
      await addSuppression(O, n, 'unsubscribed', 'sms:stop', 'stop:client-a', scope);
      const isStop = (r: SuppressionEntry): boolean => r.reason === 'unsubscribed' && r.actor === 'sms:stop';
      expect(await removeSuppressionIf(O, n, scope, isStop)).toBe(true);
      const row = await rowOf(n);
      expect(row).toMatchObject({ reason: 'manual', senderOrgId: 'client-a' });
      expect(row?.unsubscribedAt).toBeUndefined();
      await addSuppression(O, n, 'unsubscribed', 'sms:stop', 'stop:client-a', scope);
      expect(await removeSuppression(O, n, scope)).toBe(true);
      expect(await rowOf(n)).toMatchObject({ reason: 'unsubscribed', senderOrgId: 'client-a', channel: 'sms' });
    });

    it('an unsubscribe that lands while the hold is being lifted is not deleted with it', async () => {
      await addSuppression(O, 'race@x.com', 'manual', 'user:admin');
      const s = storageOrThrow();
      const key = `hostext:crm:suppression:${O}::race@x.com`;
      const get = s.kvGet.bind(s);
      let raced = false;
      const spy = vi.spyOn(s, 'kvGet').mockImplementation(async (k) => {
        const seen = await get(k);
        if (!raced && k === key) { raced = true; await addSuppression(O, 'race@x.com', 'unsubscribed', 'contact:c4'); }
        return seen;
      });
      try { expect(await removeSuppression(O, 'race@x.com')).toBe(true); } finally { spy.mockRestore(); }
      expect(raced).toBe(true);
      expect(await rowOf('race@x.com')).toMatchObject({ reason: 'unsubscribed', actor: 'contact:c4' });
    });
  });

  // SUPP-1 — the fast per-tenant counter enforces the cap without a per-insert
  // list scan, stays correct across add/remove, and never rejects a
  // re-suppression (not a new insert).
  it('enforces the cap via the fast counter and keeps it in sync across remove', async () => {
    const C = 'user:suppress-cap';
    await __clearSuppressions();
    process.env.OPENWOP_SUPPRESSION_MAX = '2';
    try {
      await addSuppression(C, 'a@x.com', 'manual', 'test');
      await addSuppression(C, 'b@x.com', 'manual', 'test');
      // 3rd NEW address is refused at the cap (fast counter → boundary scan-verify).
      await expect(addSuppression(C, 'c@x.com', 'manual', 'test')).rejects.toThrowError(/full/);
      // Re-suppressing an EXISTING address is not a new insert → allowed at cap.
      await addSuppression(C, 'a@x.com', 'complaint', 'test');
      expect((await listSuppressions(C)).length).toBe(2);
      // Free a slot → a new address fits again (the decrement is a fast path; the
      // boundary scan-verify reconciles a stale counter — a double guard, see header).
      expect(await removeSuppression(C, 'b@x.com')).toBe(true);
      await addSuppression(C, 'c@x.com', 'manual', 'test');
      expect(new Set((await listSuppressions(C)).map((s) => s.email))).toEqual(new Set(['a@x.com', 'c@x.com']));
    } finally {
      delete process.env.OPENWOP_SUPPRESSION_MAX;
    }
  });
});

describe('ADR 0217 — audience build (consent + suppression subtraction, hashes only)', () => {
  const T = 'user:audience-test';
  it('excludes no-email + suppressed members and never emits a raw address', async () => {
    const a = await createContact({ tenantId: T, name: 'Ada', email: 'ada@example.com', stage: 'customer' });
    const b = await createContact({ tenantId: T, name: 'Bob', email: 'bob@example.com', stage: 'customer' });
    const c = await createContact({ tenantId: T, name: 'Cy', email: '  Cy.Two@Example.COM ', stage: 'customer' });
    await createContact({ tenantId: T, name: 'NoMail', stage: 'customer' });
    await addSuppression(T, 'bob@example.com', 'unsubscribed', 'test');
    const seg = await createSegment({ tenantId: T, name: 'Customers', filters: [{ field: 'stage', op: 'eq', value: 'customer' }], createdBy: 'test' });

    const upload = await buildAudienceUpload(T, seg.segmentId);
    // Exactly sha256 of the NORMALIZED (trim + lowercase) address — never another input.
    const expected = [sha256('ada@example.com'), sha256('cy.two@example.com')].sort();
    expect([...upload.memberHashes].sort()).toEqual(expected);
    expect(upload.size).toBe(2);
    expect(upload.membersKey).toBe(sha256(JSON.stringify(expected)));
    expect(upload.excluded).toMatchObject({ noEmail: 1, suppressed: 1, consent: 0 });
    const raw = JSON.stringify(upload);
    expect(raw).not.toContain('ada@example.com');
    expect(raw).not.toContain('bob@example.com');
    expect(raw.toLowerCase()).not.toContain('cy.two@example.com');
    expect([a.contactId, b.contactId, c.contactId].some((id) => raw.includes(id))).toBe(false);
  });

  it('with consent enforcement ON, a contact who refused marketing is excluded (never hashed)', async () => {
    const TC = 'user:audience-consent-test';
    const d = getToggleDefault('consent');
    expect(d, 'the consent toggle must be declared for this case to mean anything').toBeTruthy();
    await saveConfig({ ...d!, status: 'on' }, 'test');
    try {
      const yes = await createContact({ tenantId: TC, name: 'Yes', email: 'yes@example.com', stage: 'customer' });
      const no = await createContact({ tenantId: TC, name: 'No', email: 'no@example.com', stage: 'customer' });
      await recordConsent({ tenantId: TC, subjectKey: yes.contactId, categories: { marketing: true }, source: 'test', legalBasis: 'consent' });
      await recordConsent({ tenantId: TC, subjectKey: no.contactId, categories: { marketing: false }, source: 'test', legalBasis: 'consent' });
      const seg = await createSegment({ tenantId: TC, name: 'Customers', filters: [{ field: 'stage', op: 'eq', value: 'customer' }], createdBy: 'test' });

      const upload = await buildAudienceUpload(TC, seg.segmentId);
      expect(upload.memberHashes).toEqual([sha256('yes@example.com')]);
      expect(upload.excluded).toMatchObject({ consent: 1, consentUnreadable: 0, suppressed: 0 });
    } finally {
      await saveConfig(d!, 'test');
    }
  });
});

describe('ADR 0217 — syncAudience gate (default require-approval)', () => {
  const T = 'user:audience-gate-test';
  const args = {
    platform: 'meta' as const, adAccountId: 'act_9', audienceName: 'Customers',
    memberHashes: ['a'.repeat(64)], membersKey: 'k'.repeat(64),
  };
  it('unset policy → approval required; approved → proceeds; disabled → refused', async () => {
    const adapter = makeAdsAdapter({ storage: storageOrThrow(), tenantId: T, runId: 'run-a', actingUserId: 'u1', orgId: T });

    const r1 = await adapter.syncAudience(args);
    if (r1.outcome !== 'requires_approval') throw new Error(`expected requires_approval, got ${JSON.stringify(r1)}`);
    const approvalId = r1.approvalId;
    const appr = (await listApprovals(T, 'pending')).find((a) => a.approvalId === approvalId);
    expect(appr?.kind).toBe('campaign-spend');
    expect(appr?.spendKind).toBe('audience');

    // Same content while pending → the same approval.
    const r2 = await adapter.syncAudience(args);
    expect(r2).toEqual({ outcome: 'requires_approval', approvalId });
    // COUNT, not just compare ids: exactly one pending spend approval for the tenant.
    expect((await listApprovals(T, 'pending')).filter((p) => p.kind === 'campaign-spend')).toHaveLength(1);

    await resolveApproval(approvalId, { status: 'approved' });
    const r3 = await adapter.syncAudience(args);
    expect(r3.outcome).toBe('no_connection'); // past the gate, into the platform leg

    await setGovernancePolicy(T, { actionPolicy: { 'ads.audience': 'disabled' } }, 'test');
    const r4 = await adapter.syncAudience({ ...args, audienceName: 'Other' });
    expect(r4).toEqual({ outcome: 'failed', error: 'policy_disabled' });
  });
});
