/**
 * ADR 1170 P2 — twelve more subject exporters, each a read-only mirror of its
 * eraser: lead intelligence (stated answers, profile, grade, assessment,
 * frozen evidence), channel ingress (approvals, pending senders, owed replies,
 * threads with their transcripts and runs, group messages), external
 * collaborators (this workspace's half only), compensation reasons that name
 * the person, the dashboard, memory-extraction grants, approval delegations,
 * the model-router config, manual-test runs, per-client channel consent, relay
 * devices (owner, delivery log, claims, registrations) and the relay delivery
 * log by contact id.
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, through the module's own writers, then calls the exporter for
 * A in the first tenant. Red when: A's rows are missing, B's rows or B's id
 * appear, the other tenant's row appears, or a field the exporter must leave out
 * (a pin, a digest, a free-text detail, another person's message text) is present.
 *
 *  1. lead intel: A's stated answers, profile (binder masked), grade, assessment and evidence; B's absent; T2 empty.
 *  2. channel ingress (owner): A's approval, thread transcript (other writer masked, no text), run, owed reply; B's absent.
 *  3. channel ingress (external): their pending row, DM transcript, group message only; owner masked.
 *  4. external collaborators: A's record (inviter masked) with its grant; what A granted and invited (others masked); T2 absent.
 *  5. compensation: only the reason naming A; B's and T2's absent; no digests.
 *  6. dashboard, extraction grants, router config, manual tests, client consent: A's only, others masked.
 *  7. approval delegations: as party (other masked) and as creator of someone else's (both masked).
 *  8. relay: A's device, its log rows (contact masked, no detail), claim and registration; the contact's own log rows.
 *  9. registry: the ten registered at module load or by their register call mirror their erasers
 *     (the model-router and manual-tests pair register in `registerRoutes`; the booted-app case 7
 *     of adr1170-subject-export.test.ts holds those).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { hostExtStorage, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { registeredSubjectExporterIds, subjectExportCoverage, type SubjectExportSections } from '../src/host/subjectExport.js';
import { createContact } from '../src/features/crm/contactsService.js';
import {
  bindLead, commitLeadAssessment, commitLeadStatedSubmission, freezeQualificationRead, getLeadBindingId, recordLeadGrade, stampPendingGrade,
  type GradeReservationPin,
} from '../src/features/crm/leadIntel/leadStore.js';
import { exportLeadIntelSubject, registerLeadIntelErasure } from '../src/features/crm/leadIntel/erasure.js';
import { exportChannelIngressSubject, registerChannelIngressErasure } from '../src/features/channel-ingress/erasure.js';
import {
  approveSender, conversationIdOf, putPendingReply, putThread, recordPendingSender, recordSenderInThread, threadKeyOf,
} from '../src/features/channel-ingress/stores.js';
import {
  createCollaborator, exportExternalCollaboratorSubject, grantAccess, registerDefaultCollaborationSurface, registerGrantResourceKind,
} from '../src/host/externalCollaborators.js';
import { exportCompensationSubject, recordObligation, registerCompensationErasure, resolveObligation } from '../src/host/compensationLedger.js';
import { exportDashboardSubject, putBriefingConfig, putLayout, putNote } from '../src/features/dashboard/dashboardService.js';
import { exportExtractionGrants, setExtractionGrant } from '../src/features/memory-auto-extract/grantService.js';
import { exportRouterConfigSubject, setRouterConfig } from '../src/features/model-router/configService.js';
import { exportManualTestRunsSubject, saveRun } from '../src/features/manual-tests/manualTestsService.js';
import { exportClientChannelGrants, registerClientChannelConsentLifecycle, setClientChannelGrant } from '../src/features/consent/clientChannelConsent.js';
import { createDelegation, exportApprovalDelegationsSubject, registerApprovalDelegationsErasure } from '../src/host/approvalDelegations.js';
import { exportRelayOwnerSubject, recordRelayOwner, registerRelayOwnerErasure } from '../src/messaging/relayOwner.js';
import { exportRelayDeliveryLogSubject, registerRelayDeliveryLogLifecycle } from '../src/messaging/deliveryLogRetention.js';
import { claimRelayInbound } from '../src/messaging/inboundClaims.js';
import { recordRegistration } from '../src/messaging/relayLifecycle.js';

beforeAll(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-b10-')) });
  initHostExtPersistence(await openStorage('memory://'));
  registerDefaultCollaborationSurface({ enabledFor: async () => true, orgOpen: async () => true });
  registerGrantResourceKind('b10-probe', {
    featureId: null, actions: ['view', 'comment'], grantScope: 'workspace:write',
    async exists() { return true; },
    async project() { return { title: 'Probe', body: {} }; },
    async list() { return [{ id: 'p-1', title: 'Probe' }]; },
  });
  registerLeadIntelErasure();
  registerChannelIngressErasure();
  registerCompensationErasure();
  registerClientChannelConsentLifecycle();
  registerApprovalDelegationsErasure();
  registerRelayOwnerErasure();
  registerRelayDeliveryLogLifecycle();
});

const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const seed = (): { T: string; T2: string; A: string; B: string } => ({ T: uniq('t-b10'), T2: uniq('t-b10x'), A: uniq('user:alice'), B: uniq('user:bob') });
type Row = Record<string, unknown>;
const rows = (s: SubjectExportSections, section: string): Row[] => (s[section] ?? []) as Row[];

describe('ADR 1170 P2 — exporter batch 10', () => {
  it('1. lead intel: stated answers, profile, grade, assessment and evidence for the contact only', async () => {
    const { T, T2, B } = seed();
    const org = uniq('org');
    const a = await createContact({ tenantId: T, name: 'Alice Lead', email: `${uniq('alice')}@example.test`, stage: 'lead' });
    const b = await createContact({ tenantId: T, name: 'Bob Lead', email: `${uniq('bob')}@example.test`, stage: 'lead' });
    for (const c of [a, b]) {
      await bindLead({ tenantId: T, orgId: org, contactId: c.contactId, source: 'form', boundBy: B });
      await commitLeadStatedSubmission(T, c.contactId, { submissionId: uniq('sub'), at: new Date().toISOString(), answers: [{ criterionId: 'budget', value: `${c.name} budget 5k` }] });
    }
    const bindingId = await getLeadBindingId(T, org, a.contactId);
    const pin: GradeReservationPin = { qualification: true, bindingId, modelId: 'm1', modelVersion: 1, modelHash: 'mh', definitionHash: 'dh', requesterHash: 'REQUESTER-HASH' };
    await stampPendingGrade(T, org, a.contactId, 'run-q1', pin);
    await freezeQualificationRead(T, org, a.contactId, 'run-q1', pin, [{ kind: 'form-field', ref: 'stated:budget', label: 'Budget', text: 'Alice said 5k', fingerprint: 'FINGERPRINT' }]);
    expect((await commitLeadAssessment({
      tenantId: T, orgId: org, contactId: a.contactId, runId: 'run-q1', modelId: 'm1', modelVersion: 1, modelHash: 'mh',
      answers: [{ criterionId: 'budget', value: 'yes', confidence: 0.9, evidence: [{ kind: 'form-field', ref: 'stated:budget' }] }],
      summary: 'Alice has budget', bandAdjustment: 0, adjustment: 'none', createdAt: new Date().toISOString(),
    }, pin)).outcome).toBe('recorded');
    expect(await recordLeadGrade(T, org, a.contactId, 'run-q1', { modelId: 'm1', modelVersion: 1, modelHash: 'mh', score: 72, band: 'B', parts: {}, inputsDigest: 'INPUTS-DIGEST', truncated: false }, bindingId)).toBe('recorded');

    const s = await exportLeadIntelSubject(T, a.contactId);
    expect(rows(s, 'leadStatedAnswers').map((r) => (r.answers as Row[])[0]!.value)).toEqual(['Alice Lead budget 5k']);
    expect(rows(s, 'leadProfiles')).toEqual([expect.objectContaining({ orgId: org, contactId: a.contactId, source: 'form', boundBy: 'other-participant' })]);
    expect(rows(s, 'leadGrades')).toEqual([expect.objectContaining({ score: 72, band: 'B', modelId: 'm1' })]);
    expect(rows(s, 'leadAssessments')).toEqual([expect.objectContaining({ runId: 'run-q1', summary: 'Alice has budget' })]);
    expect(rows(s, 'leadQualificationEvidence')[0]!.items).toEqual([{ kind: 'form-field', ref: 'stated:budget', label: 'Budget', text: 'Alice said 5k' }]);
    const text = JSON.stringify(s);
    for (const leak of [B, 'Bob Lead', 'REQUESTER-HASH', 'INPUTS-DIGEST', 'FINGERPRINT', b.contactId]) expect(text).not.toContain(leak);
    // Another tenant is asked about the same contact: it is not that tenant's contact.
    expect(await exportLeadIntelSubject(T2, a.contactId)).toEqual({});
  });

  it('2. channel ingress, the owner: approvals, threads with their transcript and runs, owed replies', async () => {
    const { T, T2, A, B } = seed();
    const storage = hostExtStorage();
    const lane = { kind: 'connection' as const, connectionId: uniq('c'), provider: 'telegram' };
    const LK = `conn:${lane.connectionId}`;
    await approveSender({ tenantId: T, laneKey: LK, senderId: 'a-own-account', ownerUserId: A, self: true });
    await approveSender({ tenantId: T, laneKey: LK, senderId: 'friend-111', ownerUserId: A, label: 'My friend' });
    await approveSender({ tenantId: T, laneKey: LK, senderId: 'bob-friend', ownerUserId: B });
    const seedThread = async (tenantId: string, ownerUserId: string, chatId: string, lines: Array<[string, 'user' | 'assistant', string | null]>): Promise<string> => {
      const threadKey = threadKeyOf(LK, chatId, ownerUserId, 'narrow');
      const conversationId = conversationIdOf(threadKey);
      const now = new Date().toISOString();
      await storage.createChatSession({ sessionId: conversationId, tenantId, title: chatId, createdAt: now, updatedAt: now, messageCount: 0, titleSource: 'given' });
      let i = 0;
      for (const [text, role, sender] of lines) {
        await storage.appendChatMessage({ messageId: `${conversationId}-${i++}`, sessionId: conversationId, role, content: JSON.stringify({ role, content: text }), meta: sender ? JSON.stringify({ channelSender: { provider: 'telegram', senderId: sender } }) : null, authorSubject: null, createdAt: now });
      }
      await putThread({ threadKey, tenantId, lane, chatId, conversationId, ownerUserId, runIds: [`run-${threadKey.slice(0, 8)}`], createdAt: now, updatedAt: now });
      await putPendingReply({ exchangeKey: uniq('ek'), tenantId, lane, chatId, inboundMessageId: 'm1', conversationId, ownerUserId, createdAt: now });
      return conversationId;
    };
    const conv = await seedThread(T, A, 'friend-111', [['friend private words', 'user', 'friend-111'], ['my own note', 'user', 'a-own-account'], ['agent reply', 'assistant', null]]);
    await seedThread(T, B, 'bob-friend', [['bob thread words', 'user', 'bob-friend']]);
    await seedThread(T2, A, 'elsewhere-222', [['other tenant words', 'user', 'elsewhere-222']]);

    const s = await exportChannelIngressSubject(T, A);
    expect(rows(s, 'channelApprovedSenders').map((r) => [r.senderId, r.label ?? null])).toEqual([['a-own-account', null], ['other-participant', null]]);
    const [thread, ...more] = rows(s, 'channelThreads');
    expect(more).toEqual([]);
    expect(thread).toMatchObject({ conversationId: conv, ownerUserId: A, chatId: 'other-participant' });
    expect(thread!.transcript).toEqual([
      expect.objectContaining({ role: 'user', from: 'other-participant' }),
      expect.objectContaining({ role: 'user', text: 'my own note' }),
      expect.objectContaining({ role: 'assistant', text: 'agent reply' }),
    ]);
    expect(rows(s, 'channelOwedReplies')).toEqual([expect.objectContaining({ conversationId: conv, ownerUserId: A, chatId: 'other-participant' })]);
    const text = JSON.stringify(s);
    for (const leak of ['friend private words', 'friend-111', 'My friend', B, 'bob thread words', 'other tenant words', 'elsewhere-222']) expect(text).not.toContain(leak);
  });

  it('3. channel ingress, an external person: their pending row, their DM, and only their own group messages', async () => {
    const { T, A } = seed();
    const storage = hostExtStorage();
    const phone = `+1555${Math.floor(Math.random() * 1e7)}`;
    const lane = { kind: 'relay' as const, relayId: uniq('r'), channel: 'whatsapp' };
    const LK = `relay:${lane.relayId}`;
    await recordPendingSender({ tenantId: T, laneKey: LK, senderId: phone, chatId: phone });
    await recordPendingSender({ tenantId: T, laneKey: LK, senderId: `${phone}9`, chatId: 'x' });
    const now = new Date().toISOString();
    const mk = async (chatId: string, isGroup: boolean, lines: Array<[string, string]>): Promise<string> => {
      const threadKey = threadKeyOf(LK, chatId, A, 'narrow');
      const conversationId = conversationIdOf(threadKey);
      await storage.createChatSession({ sessionId: conversationId, tenantId: T, title: chatId, createdAt: now, updatedAt: now, messageCount: 0, titleSource: 'given' });
      let i = 0;
      for (const [text, sender] of lines) {
        await storage.appendChatMessage({ messageId: `${conversationId}-${i++}`, sessionId: conversationId, role: 'user', content: JSON.stringify({ role: 'user', content: text }), meta: JSON.stringify({ channelSender: { provider: 'relay', senderId: sender } }), authorSubject: null, createdAt: now });
      }
      await putThread({ threadKey, tenantId: T, lane, chatId, conversationId, ownerUserId: A, ...(isGroup ? { isGroup: true } : {}), createdAt: now, updatedAt: now });
      await recordSenderInThread(T, LK, phone, threadKey);
      return conversationId;
    };
    const dm = await mk(phone, false, [['my dm words', phone]]);
    await mk('group-1', true, [['my group words', phone], ['someone else in group', `${phone}9`]]);

    const s = await exportChannelIngressSubject(T, phone);
    expect(rows(s, 'channelPendingSenders').map((r) => r.senderId)).toEqual([phone]);
    expect(rows(s, 'channelThreads')).toEqual([expect.objectContaining({ conversationId: dm, chatId: phone, ownerUserId: 'other-participant' })]);
    expect(rows(s, 'channelThreads')[0]!.transcript).toEqual([expect.objectContaining({ text: 'my dm words' })]);
    expect(rows(s, 'channelGroupMessages').map((r) => r.text)).toEqual(['my group words']);
    expect(rows(s, 'channelSenderThreads')).toHaveLength(2);
    const text = JSON.stringify(s);
    for (const leak of ['someone else in group', `${phone}9`, A]) expect(text).not.toContain(leak);
  });

  it('4. external collaborators: this workspace\'s records for the email, and what the person granted or invited', async () => {
    const { T, T2, A, B } = seed();
    const org = uniq('org');
    const aEmail = `${uniq('alice')}@agency.test`;
    const bEmail = `${uniq('bob')}@agency.test`;
    const mineRec = await createCollaborator({ tenantId: T, orgId: org, kind: 'vendor', email: aEmail, displayName: 'Alice Vendor', createdBy: B });
    await grantAccess({ tenantId: T, orgId: org, collaboratorId: mineRec.collaboratorId, resource: { kind: 'b10-probe', id: 'p-1' }, actions: ['view'], createdBy: B });
    const bobRec = await createCollaborator({ tenantId: T, orgId: org, kind: 'vendor', email: bEmail, displayName: 'Bob Vendor', createdBy: A });
    await grantAccess({ tenantId: T, orgId: org, collaboratorId: bobRec.collaboratorId, resource: { kind: 'b10-probe', id: 'p-1' }, actions: ['comment'], createdBy: A });
    await createCollaborator({ tenantId: T2, orgId: org, kind: 'vendor', email: aEmail, displayName: 'Alice Elsewhere', createdBy: B });

    const s = await exportExternalCollaboratorSubject(T, aEmail);
    expect(rows(s, 'externalCollaboratorRecords')).toEqual([expect.objectContaining({ email: aEmail, displayName: 'Alice Vendor', createdBy: 'other-participant' })]);
    expect(rows(s, 'externalCollaboratorGrants')).toEqual([expect.objectContaining({ collaboratorId: mineRec.collaboratorId, actions: ['view'], createdBy: 'other-participant' })]);
    expect(s.externalCollaboratorsInvited).toBeUndefined();
    const asMember = await exportExternalCollaboratorSubject(T, A);
    expect(rows(asMember, 'externalCollaboratorGrantsActed')).toEqual([expect.objectContaining({ actions: ['comment'], collaborator: 'other-participant', createdBy: A })]);
    expect(rows(asMember, 'externalCollaboratorsInvited')).toEqual([expect.objectContaining({ collaborator: 'other-participant', createdBy: A })]);
    for (const leak of [B, 'Alice Elsewhere', bEmail, 'Bob Vendor']) expect(JSON.stringify(s)).not.toContain(leak);
    for (const leak of [bEmail, 'Bob Vendor', bobRec.collaboratorId]) expect(JSON.stringify(asMember)).not.toContain(leak);
  });

  it('5. compensation: only the reasons that name the person, this tenant only', async () => {
    const { T, T2 } = seed();
    const aEmail = `${uniq('alice')}@pay.test`;
    const mk = async (tenantId: string, reason: string): Promise<void> => {
      const o = await recordObligation({ tenantId, runId: uniq('run'), forwardLogicalInvocationId: uniq('inv'), compensationOrdinal: 1, effectKind: 'payment', shape: 'forward-effect', resultDigest: 'RESULT-DIGEST', contractDigest: 'CONTRACT-DIGEST' });
      await resolveObligation({ tenantId, inverseActionId: o.inverseActionId, to: 'failed', reason });
    };
    await mk(T, `refund owed to ${aEmail.toUpperCase()}`);
    await mk(T, 'refund owed to bob@pay.test');
    await mk(T2, `refund owed to ${aEmail}`);
    const s = await exportCompensationSubject(T, aEmail);
    expect(rows(s, 'compensationReasonsNaming').map((r) => r.reason)).toEqual([`refund owed to ${aEmail.toUpperCase()}`]);
    expect(JSON.stringify(s)).not.toMatch(/bob@pay|DIGEST/);
  });

  it('6. dashboard, extraction grants, router config, manual tests and client consent: the person\'s rows only', async () => {
    const { T, T2, A, B } = seed();
    for (const [t, who] of [[T, A], [T, B], [T2, A]] as const) {
      await putLayout(t, who, [{ id: `tile-${who}-${t}`, order: 0, size: 'half', enabled: true }]);
      await putNote(t, who, `note of ${who} in ${t}`);
      await putBriefingConfig(t, who, `conv-${who}-${t}`);
      await saveRun(t, who, 'suite-1', { c1: { status: 'pass', note: `verdict by ${who} in ${t}` } });
    }
    const dash = await exportDashboardSubject(T, A);
    expect(rows(dash, 'dashboardNote').map((r) => r.text)).toEqual([`note of ${A} in ${T}`]);
    expect(rows(dash, 'dashboardLayout')).toHaveLength(1);
    expect(rows(dash, 'dashboardBriefing').map((r) => r.conversationId)).toEqual([`conv-${A}-${T}`]);
    expect(JSON.stringify(dash)).not.toMatch(new RegExp(`${B}|${T2}`));
    const runs = await exportManualTestRunsSubject(T, A);
    expect(rows(runs, 'manualTestRuns').map((r) => (r.results as Record<string, Row>).c1!.note)).toEqual([`verdict by ${A} in ${T}`]);

    await setExtractionGrant(T, A, true, B);
    await setExtractionGrant(T, B, true, A);
    await setExtractionGrant(T, 'user:carol-b10', false, B);
    await setExtractionGrant(T2, A, true, A);
    const g = await exportExtractionGrants(T, A);
    expect(rows(g, 'memoryExtractionGrant')).toEqual([expect.objectContaining({ subject: A, granted: true, grantedBy: 'other-participant' })]);
    expect(rows(g, 'memoryExtractionGrantsSet')).toEqual([expect.objectContaining({ subject: 'other-participant', grantedBy: A })]);
    expect(JSON.stringify(g)).not.toMatch(/carol|bob/);

    await setRouterConfig(T, A, { rules: [] });
    await setRouterConfig(T2, B, { rules: [] });
    expect(rows(await exportRouterConfigSubject(T, A), 'modelRouterConfigSaved')).toEqual([expect.objectContaining({ updatedBy: A, enabled: false })]);
    expect(await exportRouterConfigSubject(T2, A)).toEqual({});

    const ok = async (): Promise<void> => {};
    await setClientChannelGrant({ tenantId: T, orgId: 'org-1', subjectKey: 'contact-a', channel: 'sms', granted: true, source: 'form' }, ok);
    await setClientChannelGrant({ tenantId: T, orgId: 'org-1', subjectKey: 'contact-b', channel: 'sms', granted: true, source: 'form' }, ok);
    await setClientChannelGrant({ tenantId: T2, orgId: 'org-1', subjectKey: 'contact-a', channel: 'sms', granted: false, source: 'stop' }, ok);
    expect(rows(await exportClientChannelGrants(T, 'contact-a'), 'clientChannelConsent')).toEqual([{ orgId: 'org-1', subjectKey: 'contact-a', channel: 'sms', granted: true, source: 'form', at: expect.any(String) }]);
  });

  it('7. approval delegations: as a party, and as the creator of someone else\'s', async () => {
    const { T, T2, A, B } = seed();
    const C = uniq('user:carol');
    const start = new Date(Date.now() + 60_000).toISOString();
    const end = new Date(Date.now() + 86_400_000).toISOString();
    await createDelegation({ tenantId: T, fromSubject: A, toSubject: B, startsAt: start, endsAt: end, reason: 'Alice on leave', createdBy: B });
    await createDelegation({ tenantId: T, fromSubject: B, toSubject: C, startsAt: start, endsAt: end, reason: 'set up by Alice', createdBy: A });
    await createDelegation({ tenantId: T, fromSubject: C, toSubject: B, startsAt: start, endsAt: end, reason: 'not Alice', createdBy: C });
    await createDelegation({ tenantId: T2, fromSubject: A, toSubject: B, startsAt: start, endsAt: end, createdBy: A });
    const s = await exportApprovalDelegationsSubject(T, A);
    expect(rows(s, 'approvalDelegations')).toEqual([expect.objectContaining({ fromSubject: A, toSubject: 'other-participant', createdBy: 'other-participant', reason: 'Alice on leave' })]);
    expect(rows(s, 'approvalDelegationsAdministered')).toEqual([expect.objectContaining({ fromSubject: 'other-participant', toSubject: 'other-participant', createdBy: A, reason: 'set up by Alice' })]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${B}|${C}|not Alice`));
  });

  it('8. relay: the owner\'s devices, log, claims and registrations; and the contact\'s own log rows', async () => {
    const { T, T2, A, B } = seed();
    const storage = hostExtStorage();
    const [r1, r2, r3] = [uniq('relay'), uniq('relay'), uniq('relay')];
    const contact = `+1666${Math.floor(Math.random() * 1e7)}`;
    await recordRelayOwner(r1, T, A, 'personal-a', 'a-account');
    await recordRelayOwner(r2, T, B);
    await recordRelayOwner(uniq('relay'), T2, A);
    const now = new Date().toISOString();
    await storage.appendDeliveryLog({ logId: uniq('log'), tenantId: T, relayId: r1, channel: 'whatsapp', direction: 'inbound', conversationId: contact, status: 'delivered', detail: 'SECRET DETAIL', at: now });
    await storage.appendDeliveryLog({ logId: uniq('log'), tenantId: T, relayId: r2, channel: 'whatsapp', direction: 'inbound', conversationId: 'bob-contact', status: 'delivered', at: now });
    await storage.appendDeliveryLog({ logId: uniq('log'), tenantId: T2, relayId: r1, channel: 'whatsapp', direction: 'inbound', conversationId: contact, status: 'delivered', at: now });
    expect(await claimRelayInbound({ relayId: r1, tenantId: T }, contact, 'pm-1')).toBe(true);
    expect(await claimRelayInbound({ relayId: r2, tenantId: T }, 'bob-contact', 'pm-2')).toBe(true);
    await recordRegistration({ relayId: r3, tenantId: T, registeredBy: A });
    await recordRegistration({ relayId: uniq('relay'), tenantId: T, registeredBy: B });

    const s = await exportRelayOwnerSubject(T, A);
    expect(rows(s, 'relayDevicesOwned')).toEqual([expect.objectContaining({ relayId: r1, ownerUserId: A, ownerAccountId: 'a-account' })]);
    expect(rows(s, 'relayDeliveryLog')).toEqual([expect.objectContaining({ relayId: r1, conversationId: 'other-participant', status: 'delivered' })]);
    expect(rows(s, 'relayInboundClaims')).toEqual([expect.objectContaining({ relayId: r1, conversationId: 'other-participant' })]);
    expect(rows(s, 'relayRegistrations')).toEqual([expect.objectContaining({ relayId: r3, registeredBy: A })]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${B}|${r2}|SECRET DETAIL|${contact.replace('+', '\\+')}|pm-1`));

    const c = await exportRelayDeliveryLogSubject(T, contact);
    expect(rows(c, 'relayDeliveryLogAsContact')).toEqual([expect.objectContaining({ conversationId: contact, relayId: r1 })]);
    expect(JSON.stringify(c)).not.toMatch(/SECRET DETAIL|bob-contact/);
    expect(rows(await exportRelayOwnerSubject(T, contact), 'relayInboundClaims')).toEqual([expect.objectContaining({ relayId: r1, conversationId: contact })]);
  });

  it('9. registry: the ten registered here mirror their erasers', () => {
    const ids = registeredSubjectExporterIds();
    for (const id of [
      'exportLeadIntelSubject', 'exportChannelIngressSubject', 'exportExternalCollaboratorSubject', 'exportCompensationSubject',
      'exportDashboardSubject', 'exportExtractionGrants',
      'exportClientChannelGrants', 'exportApprovalDelegationsSubject', 'exportRelayOwnerSubject', 'exportRelayDeliveryLogSubject',
    ]) expect(ids, id).toContain(id);
    const covered = new Set(subjectExportCoverage().covered);
    for (const e of [
      'eraseLeadIntelSubject', 'eraseChannelIngressSubject', 'eraseExternalCollaboratorSubject', 'eraseCompensation', 'eraseDashboard',
      'eraseExtractionGrants', 'eraseClientChannelGrants',
      'eraseApprovalDelegations', 'eraseRelayOwnerSubject', 'eraseRelayDeliveryLogSubject',
    ]) expect(covered.has(e), e).toBe(true);
  });
});
