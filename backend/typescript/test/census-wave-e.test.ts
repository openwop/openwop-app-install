/**
 * ADR 0464 §9, census wave E (user decisions 2026-11-26).
 *
 * Twenty stores left the census baseline. Fifteen were already reached by their
 * feature's eraser and only gained a declaration. This file pins the parts that
 * are new behaviour:
 *  - five stores kept a workspace member's id that nothing erased. The member's
 *    erasure now replaces it with the erased marker and keeps the row;
 *  - an erased external approver's approval links are dropped, and their id on
 *    the decisions they made is replaced;
 *  - a DSAR filed by a contact's EMAIL now reaches the WhatsApp rows keyed by that
 *    contact's phone number (the CRM resolver returns the contact's numbers).
 * Every case runs through the real `eraseSubject` fan-out of a booted app, so the
 * eraser registration is pinned along with the eraser.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { DurableCollection, hostExtStorage } from '../src/host/hostExtPersistence.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { ERASED, ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';
import { createContact, getContact, getContactForCas } from '../src/features/crm/contactsService.js';
import { mergeContacts, unmergeContacts } from '../src/features/crm/crmMergeService.js';
import { listMergeEvents } from '../src/features/crm/crmMergeEventsService.js';
import { createDeal, getDeal } from '../src/features/crm/entities/deals.js';
import { clearRetentionHold, RetentionHoldError, setRetentionHold } from '../src/host/retentionHold.js';
import { resolveContactIdByIdentifier } from '../src/features/crm/contactIdentityService.js';
import { exportCrmTaskAssignees, resolveCrmSubjectKeys } from '../src/features/crm/erasure.js';
import { recordInboundMessage, getConversation } from '../src/features/whatsapp/whatsappService.js';
import { recordNoTrainAttestation, getAttestation } from '../src/features/whatsapp/compliance.js';
import { eraseCollaboratorRows } from '../src/features/campaign-ops/erasure.js';
import type { ExternalCollaborator } from '../src/host/externalCollaborators.js';
import { appendDecision, listGateDecisions } from '../src/host/reviewDecisionLedger.js';
import { writerOf } from '../src/features/campaign-ops/approval.js';
import type { PendingApproval } from '../src/host/approvalService.js';
import { saveRoutingPolicy, latestRoutingPolicy } from '../src/features/crm/leadIntel/routingPolicy.js';
import { __pmStoresForErasure } from '../src/features/priority-matrix/priorityMatrixService.js';
import { __scoreChangesForErasure } from '../src/features/priority-matrix/scoreHistory.js';
import { __intakeStoresForErasure } from '../src/features/priority-matrix/intake.js';

let n = 0;
const tenant = (): string => `tenant-wave-e-${++n}`;
const SUBJECT = 'u-wave-e-subject';
const OTHER = 'u-wave-e-other';
const now = (): string => new Date().toISOString();

// Raw views of the stores, with each collection's own key function.
type Row = { tenantId: string } & Record<string, unknown>;
const view = (ns: string, key: (r: Row) => string): DurableCollection<Row> => new DurableCollection<Row>(ns, key, undefined, (r) => r.tenantId);
const mergeEvents = view('crm:company-merge-event', (r) => r.mergeEventId as string);
const senderStates = view('crm:sender-state', (r) => r.key as string);
const smsSenders = view('crm:sms-sender', (r) => r.key as string);
const stageHistory = view('crm:stagehistory', (r) => r.historyId as string);
const approvalLinks = view('campaign-ops:approval-link', (r) => `${r.tenantId}::${r.orgId}::${r.changeSetId}::${r.approverId}`);
const clientDecisions = view('campaign-ops:client-decision', (r) => `${r.tenantId}::${r.approvalId}`);
// The host approval store and its tenant/status index, as the service writes them.
const hostApprovals = new DurableCollection<Row>('approval', (r) => r.approvalId as string);
const hostApprovalIx = new DurableCollection<{ ixId: string; approvalId: string }>('approval:by-tenant-status', (r) => r.ixId);

beforeAll(async () => {
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 120_000);

describe('a member id on a workspace record is replaced, and the record kept', () => {
  it('company merge, sender resume, SMS binding, stage move and the WhatsApp attestation', async () => {
    const t = tenant();
    for (const [id, actor] of [['m1', SUBJECT], ['m2', OTHER]] as const) {
      await mergeEvents.put({ mergeEventId: `cmerge:${t}:${id}`, tenantId: t, orgId: t, survivorId: 'co-a', sourceId: 'co-b', filledFields: {}, absorbedTags: [], absorbedCustomFields: {}, refIds: {}, actor, mergedAt: now() });
      await stageHistory.put({ historyId: `dsh:${t}:${id}`, tenantId: t, orgId: t, dealId: `deal-${id}`, pipelineId: 'p', fromStageId: null, toStageId: 's1', actor, at: now() });
    }
    await senderStates.put({ key: `${t}::${t}`, tenantId: t, orgId: t, paused: false, resumedAt: now(), resumedBy: SUBJECT });
    await smsSenders.put({ key: `${t}::+15550001111`, tenantId: t, number: '+15550001111', connectionId: 'conn-1', boundBy: SUBJECT, boundAt: now() });
    await recordNoTrainAttestation(t, SUBJECT);

    const out = await eraseSubject(t, SUBJECT);
    expect(out.failed, JSON.stringify(out)).toBe(0);

    expect(await mergeEvents.get(`cmerge:${t}:m1`)).toMatchObject({ actor: ERASED_USER_REF, survivorId: 'co-a' });
    expect(await mergeEvents.get(`cmerge:${t}:m2`), 'another member is untouched').toMatchObject({ actor: OTHER });
    expect(await stageHistory.get(`dsh:${t}:m1`)).toMatchObject({ actor: ERASED_USER_REF, toStageId: 's1' });
    expect(await stageHistory.get(`dsh:${t}:m2`)).toMatchObject({ actor: OTHER });
    expect(await senderStates.get(`${t}::${t}`)).toMatchObject({ resumedBy: ERASED_USER_REF, paused: false });
    expect(await smsSenders.get(`${t}::+15550001111`), 'the binding keeps sending').toMatchObject({ boundBy: ERASED_USER_REF, connectionId: 'conn-1' });
    expect(await getAttestation(t), 'the attestation still gates dispatch').toMatchObject({ attestedBy: ERASED_USER_REF });
  });

  it('a row of another tenant that names the same id is untouched', async () => {
    const t = tenant();
    const elsewhere = tenant();
    await stageHistory.put({ historyId: `dsh:${elsewhere}:x`, tenantId: elsewhere, orgId: elsewhere, dealId: 'd', pipelineId: 'p', fromStageId: null, toStageId: 's1', actor: SUBJECT, at: now() });
    await eraseSubject(t, SUBJECT);
    expect(await stageHistory.get(`dsh:${elsewhere}:x`)).toMatchObject({ actor: SUBJECT });
  });

  // ADR 0464 §11 — the OWNER of a contact and a deal, and the owner a merge filled in.
  const owned = async (t: string, owner: string, name: string) => {
    const contact = await createContact({ tenantId: t, name, email: `${name.toLowerCase()}@owned.test`, stage: 'lead', owner });
    const deal = await createDeal({ tenantId: t, orgId: t, title: `${name} deal`, amount: 5000, owner, createdBy: 'user:rep', validateCompany: async () => true, validateContact: async () => true });
    return { contact, deal };
  };

  it('contacts and deals an erased member owned are kept with no owner; other owners and other tenants are untouched', async () => {
    const t = tenant();
    const elsewhere = tenant();
    const mine = await owned(t, SUBJECT, 'Mine');
    const scoped = await owned(t, `user:${SUBJECT}`, 'Scoped');
    const theirs = await owned(t, OTHER, 'Theirs');
    const foreign = await owned(elsewhere, SUBJECT, 'Foreign');
    // The access export shows what the erasure reaches, and no other person's details.
    const exported = await exportCrmTaskAssignees(t, SUBJECT);
    expect(exported.crmContactsOwned).toHaveLength(2);
    expect(exported.crmContactsOwned).toContainEqual({ contactId: 'other-participant', createdAt: mine.contact.createdAt });
    expect((exported.crmDealsOwned as Array<{ dealId: string }>).map((d) => d.dealId).sort()).toEqual([mine.deal.dealId, scoped.deal.dealId].sort());
    expect(JSON.stringify(exported)).not.toMatch(/Mine|Theirs|owned\.test/);

    const out = await eraseSubject(t, SUBJECT);
    expect(out.failed, JSON.stringify(out)).toBe(0);

    for (const { contact, deal } of [mine, scoped]) {
      const c = await getContact(contact.contactId);
      expect(c).toMatchObject({ name: contact.name, stage: 'lead', updatedAt: contact.updatedAt }); // not engagement
      expect(c).not.toHaveProperty('owner');
      const d = await getDeal(t, t, deal.dealId);
      expect(d).toMatchObject({ title: deal.title, amount: 5000, updatedAt: deal.updatedAt });
      expect(d).not.toHaveProperty('owner');
    }
    expect((await getContact(theirs.contact.contactId))?.owner).toBe(OTHER);
    expect((await getDeal(t, t, theirs.deal.dealId))?.owner).toBe(OTHER);
    expect((await getContact(foreign.contact.contactId))?.owner).toBe(SUBJECT);
    expect((await getDeal(elsewhere, elsewhere, foreign.deal.dealId))?.owner).toBe(SUBJECT);
  });

  it('a merged-away contact and the merge record lose the owner too, so an unmerge does not bring them back', async () => {
    const t = tenant();
    const survivor = await createContact({ tenantId: t, name: 'Survivor', email: 'survivor@owned.test', stage: 'lead' });
    const source = await createContact({ tenantId: t, name: 'Source', email: 'source@owned.test', stage: 'lead', owner: SUBJECT });
    await mergeContacts(t, survivor.contactId, source.contactId, OTHER);
    expect((await getContact(survivor.contactId))?.owner, 'precondition: the merge filled the owner').toBe(SUBJECT);
    expect((await listMergeEvents(t))[0]?.filledFields.owner, 'precondition').toBe(SUBJECT);

    const out = await eraseSubject(t, SUBJECT);
    expect(out.failed, JSON.stringify(out)).toBe(0);
    const [event] = await listMergeEvents(t);
    expect(event).toMatchObject({ actor: OTHER, filledFields: { owner: ERASED_USER_REF } });
    expect(await getContactForCas(source.contactId)).not.toHaveProperty('owner');

    await unmergeContacts(t, event!.mergeEventId, { actor: OTHER });
    for (const id of [survivor.contactId, source.contactId]) expect((await getContact(id))?.owner).toBeUndefined();
  });

  it('a merge that read the owner before they were erased does not bring them back', async () => {
    const t = tenant();
    const survivor = await createContact({ tenantId: t, name: 'Survivor', email: 'survivor2@owned.test', stage: 'lead' });
    const source = await createContact({ tenantId: t, name: 'Source', email: 'source2@owned.test', stage: 'lead', owner: SUBJECT });
    // A merge holds a fenced lock, so its writes go through `kvFenced` (ADR 1223 D3).
    const storage = hostExtStorage();
    if (!storage.kvFenced) throw new Error('this storage has no fenced write');
    const fenced = storage.kvFenced.bind(storage);
    let raced = 0; let wrote = false;
    const spy = vi.spyOn(storage as Required<Pick<typeof storage, 'kvFenced'>>, 'kvFenced').mockImplementation(async (fence, op) => {
      const fillsOwner = op.kind === 'cas' && op.key === `hostext:crm:contact:${survivor.contactId}` && JSON.parse(op.next).owner === SUBJECT;
      if (fillsOwner && raced === 0) { raced += 1; expect((await eraseSubject(t, SUBJECT)).failed).toBe(0); }
      const out = await fenced(fence, op);
      if (fillsOwner && !out.fenced && typeof out.result !== 'boolean' && out.result.swapped) wrote = true;
      return out;
    });
    let merged: Awaited<ReturnType<typeof mergeContacts>>;
    try { merged = await mergeContacts(t, survivor.contactId, source.contactId, OTHER); } finally { spy.mockRestore(); }
    expect({ raced, wrote }, 'the race happened').toEqual({ raced: 1, wrote: true });
    expect(merged.owner).toBeUndefined();
    expect(await getContactForCas(survivor.contactId)).not.toHaveProperty('owner');
    expect(await getContactForCas(source.contactId)).toMatchObject({ mergedInto: survivor.contactId });
    expect((await listMergeEvents(t))[0]?.filledFields.owner).toBe(ERASED_USER_REF);
  });

  it('one contact and one deal that cannot be written do not keep the owner on the others; the erasure fails and a retry finishes', async () => {
    const t = tenant();
    const all = [await owned(t, SUBJECT, 'One'), await owned(t, SUBJECT, 'Two'), await owned(t, SUBJECT, 'Three')];
    const left = async () => ({
      contacts: (await Promise.all(all.map((x) => getContact(x.contact.contactId)))).filter((c) => c?.owner === SUBJECT).length,
      deals: (await Promise.all(all.map((x) => getDeal(t, t, x.deal.dealId)))).filter((d) => d?.owner === SUBJECT).length,
    });
    expect(await left()).toEqual({ contacts: 3, deals: 3 });
    const storage = hostExtStorage(); const cas = storage.kvCompareAndSwap.bind(storage);
    const mark = `"owner":"${SUBJECT}"`;
    const bad: { contact?: string; deal?: string } = {};
    const spy = vi.spyOn(storage, 'kvCompareAndSwap').mockImplementation(async (key, expected, next) => {
      if (expected?.includes(mark) && !next.includes(mark)) {
        const kind = key.startsWith('hostext:crm:contact:') ? 'contact' : 'deal';
        bad[kind] ??= key; // the first one tried, so the others come after it
        if (bad[kind] === key) throw new Error('row cannot be written');
      }
      return cas(key, expected, next);
    });
    try { expect((await eraseSubject(t, SUBJECT)).failed).toBeGreaterThan(0); } finally { spy.mockRestore(); }
    expect(await left()).toEqual({ contacts: 1, deals: 1 });
    expect((await eraseSubject(t, SUBJECT)).failed).toBe(0);
    expect(await left()).toEqual({ contacts: 0, deals: 0 });
  });

  it('under a legal hold the erasure is refused and the owner stays; after the hold is lifted it goes', async () => {
    const t = tenant();
    const { contact, deal } = await owned(t, SUBJECT, 'Held');
    await setRetentionHold(t, 'litigation');
    try { await expect(eraseSubject(t, SUBJECT)).rejects.toBeInstanceOf(RetentionHoldError); } finally { await clearRetentionHold(t); }
    expect((await getContact(contact.contactId))?.owner).toBe(SUBJECT);
    expect((await getDeal(t, t, deal.dealId))?.owner).toBe(SUBJECT);
    await eraseSubject(t, SUBJECT);
    expect((await getContact(contact.contactId))?.owner).toBeUndefined();
    expect((await getDeal(t, t, deal.dealId))?.owner).toBeUndefined();
  });
});

describe('an erased external approver', () => {
  it('loses their approval links; the decisions they made are kept with the id replaced', async () => {
    const t = tenant();
    const c = { tenantId: t, orgId: 'org-client', collaboratorId: 'collab-erased' } as ExternalCollaborator;
    await approvalLinks.put({ tenantId: t, orgId: 'org-client', changeSetId: 'cs-1', approverId: 'collab-erased', sentBy: OTHER, sentAt: now() });
    await approvalLinks.put({ tenantId: t, orgId: 'org-client', changeSetId: 'cs-1', approverId: 'collab-kept', sentBy: OTHER, sentAt: now() });
    await clientDecisions.put({ tenantId: t, orgId: 'org-client', approvalId: 'ap-1', approverId: 'collab-erased', writesAs: OTHER, at: now() });
    await clientDecisions.put({ tenantId: t, orgId: 'org-client', approvalId: 'ap-2', approverId: 'collab-kept', writesAs: OTHER, at: now() });

    await eraseCollaboratorRows(c);

    expect(await approvalLinks.get(`${t}::org-client::cs-1::collab-erased`), 'their link is dropped').toBeNull();
    expect(await approvalLinks.get(`${t}::org-client::cs-1::collab-kept`), 'another approver keeps theirs').not.toBeNull();
    expect(await clientDecisions.get(`${t}::ap-1`)).toMatchObject({ approverId: ERASED_USER_REF, writesAs: OTHER });
    expect(await clientDecisions.get(`${t}::ap-2`)).toMatchObject({ approverId: 'collab-kept' });
  });

  it('their host decision (id and the comment they typed) and their quorum vote are redacted; the writer survives', async () => {
    const t = tenant();
    const c = { tenantId: t, orgId: 'org-client', collaboratorId: 'collab-voter' } as ExternalCollaborator;
    const approval = { approvalId: `ap-${t}`, tenantId: t, orgId: 'org-client', kind: 'campaign-change-set', status: 'approved', decidedBy: 'client-approver:collab-voter', note: 'Looks good, Jane' };
    await hostApprovals.put(approval);
    await hostApprovalIx.put({ ixId: `${t}:approved:${approval.approvalId}`, approvalId: approval.approvalId });
    await clientDecisions.put({ tenantId: t, orgId: 'org-client', approvalId: approval.approvalId, approverId: 'collab-voter', writesAs: OTHER, at: now() });
    await appendDecision({ gateId: approval.approvalId, reviewerRef: 'client-approver:collab-voter', tenantId: t, outcome: 'approved', reason: 'fine by me', decidedAt: now() } as Parameters<typeof appendDecision>[0]);

    await eraseCollaboratorRows(c);

    const after = await hostApprovals.get(approval.approvalId);
    expect(after).toMatchObject({ decidedBy: '[erased]', note: '[erased]', status: 'approved' });
    expect(await writerOf(after as unknown as PendingApproval), 'the change is still written under the member who sent the link').toBe(OTHER);
    const [vote] = await listGateDecisions(approval.approvalId);
    expect(vote).toMatchObject({ reviewerRef: '[erased]', reason: '[erased]' });
  });

  it('writerOf: an erased decider with NO client decision row is not treated as a client decision', async () => {
    // An erased MEMBER decider: no clientDecisions row exists, so it must stay `[erased]`
    // and never borrow some other row's writer (review, 76: this decides who a fork writes as).
    const t = tenant();
    const member = { approvalId: `ap-member-${t}`, tenantId: t, kind: 'campaign-change-set', decidedBy: '[erased]' } as unknown as PendingApproval;
    expect(await writerOf(member)).toBe('[erased]');
    // A client decision row for ANOTHER approval in the same tenant does not leak across.
    await clientDecisions.put({ tenantId: t, orgId: 'org-client', approvalId: `ap-other-${t}`, approverId: 'collab-x', writesAs: OTHER, at: now() });
    expect(await writerOf(member)).toBe('[erased]');
    // Nor does a row for the same approval id in ANOTHER tenant.
    const elsewhere = tenant();
    await clientDecisions.put({ tenantId: elsewhere, orgId: 'org-client', approvalId: `ap-member-${t}`, approverId: 'collab-x', writesAs: OTHER, at: now() });
    expect(await writerOf(member)).toBe('[erased]');
    // A live member decider is returned as is.
    expect(await writerOf({ ...member, decidedBy: OTHER } as PendingApproval)).toBe(OTHER);
  });
});

describe('a DSAR by a contact\'s email reaches their WhatsApp rows', () => {
  it('the conversation keyed by their number is deleted; another number\'s is kept', async () => {
    const t = tenant();
    await createContact({ tenantId: t, name: 'Wave E', email: `wave-e@${t}.test`, identifiers: [{ type: 'phone', value: '+15550002222', source: 'manual' }] });
    await recordInboundMessage(t, 'conn-wa', '+15550002222', new Date());
    await recordInboundMessage(t, 'conn-wa', '+15550003333', new Date());
    expect(await getConversation(t, 'conn-wa', '+15550002222'), 'positive control').not.toBeNull();

    const out = await eraseSubject(t, `wave-e@${t}.test`);
    expect(out.failed, JSON.stringify(out)).toBe(0);

    expect(await getConversation(t, 'conn-wa', '+15550002222')).toBeNull();
    expect(await getConversation(t, 'conn-wa', '+15550003333')).not.toBeNull();
  });

  it('a number two contacts share, indexed to the other one, is not followed: the other person is untouched', async () => {
    const t = tenant();
    const a = await createContact({ tenantId: t, name: 'Ann', email: `ann@${t}.test`, identifiers: [{ type: 'phone', value: '+15550004444', source: 'manual' }] });
    // Written second, so the last-writer-wins index points the number at Bob.
    const b = await createContact({ tenantId: t, name: 'Bob', email: `bob@${t}.test`, identifiers: [{ type: 'phone', value: '+15550004444', source: 'manual' }] });
    expect(await resolveContactIdByIdentifier(t, 'phone', '+15550004444', {}), 'precondition: the index owner is Bob').toBe(b.contactId);
    await recordInboundMessage(t, 'conn-wa', '+15550004444', new Date());

    expect(await resolveCrmSubjectKeys(t, `ann@${t}.test`)).toEqual([a.contactId]);
    const out = await eraseSubject(t, `ann@${t}.test`);
    expect(out.failed, JSON.stringify(out)).toBe(0);

    expect(await getContact(b.contactId), 'Bob is not erased').toMatchObject({ name: 'Bob', email: `bob@${t}.test` });
    expect(await getConversation(t, 'conn-wa', '+15550004444'), 'the shared number is not reached (stated limit)').not.toBeNull();
  });
});

describe('two reach claims the declarations rest on (review, 76)', () => {
  it('crm:lead-routing: the policy author is replaced (pool and named reps: adr0954-routing-profile-cas.test.ts)', async () => {
    const t = tenant();
    await saveRoutingPolicy({ tenantId: t, orgId: t, expectedVersion: 0, rules: [{ ruleId: 'pool', strategy: 'round-robin', pool: ['owner-b'] }], actor: SUBJECT });
    expect((await eraseSubject(t, SUBJECT)).failed).toBe(0);
    // routingPolicy.ts writes the bare ERASED sentinel (its own eraser, ADR 0954), not ERASED_USER_REF.
    expect(await latestRoutingPolicy(t, t)).toMatchObject({ createdBy: ERASED });
  });

  it('priority: schedule, score change, intake and evidence (votes and scores: priority-matrix-honesty.test.ts)', async () => {
    const t = tenant();
    const listId = `list-${t}`;
    const { lists, schedules } = __pmStoresForErasure();
    const changes = __scoreChangesForErasure();
    const { intakes, evidence } = __intakeStoresForErasure();
    type Any = never;
    await lists.put({ tenantId: t, id: listId } as Any);
    await schedules.put({ listId, cardId: 'c1', setBy: SUBJECT } as Any);
    await changes.put({ changeId: `ch-${t}`, tenantId: t, listId, cardId: 'c1', actor: SUBJECT, voterId: SUBJECT, scores: { roi: 8 }, at: now() } as Any);
    await intakes.put({ listId, cardId: 'c1', requester: SUBJECT, updatedBy: SUBJECT, notes: 'kept' } as Any);
    await evidence.put({ evidenceId: `ev-${t}`, listId, cardId: 'c1', addedBy: SUBJECT, label: 'kept' } as Any);

    expect((await eraseSubject(t, SUBJECT)).failed).toBe(0);

    expect(await schedules.get(`${listId}::c1`)).toMatchObject({ setBy: ERASED_USER_REF });
    expect(await changes.get(`ch-${t}`)).toMatchObject({ actor: ERASED_USER_REF, voterId: ERASED_USER_REF, scores: { roi: 8 } });
    const intake = await intakes.get(`${listId}::c1`);
    expect(intake).toMatchObject({ updatedBy: ERASED_USER_REF, notes: 'kept' });
    expect(intake).not.toHaveProperty('requester');
    expect(await evidence.get(`ev-${t}`)).toMatchObject({ addedBy: ERASED_USER_REF, label: 'kept' });
  });
});
