/**
 * ADR 1170 P2 — four more subject exporters, each a read-only mirror of its
 * eraser: the CRM member eraser (`eraseCrmTaskAssignees`: tasks, merges, stage
 * moves, segments, senders, lead-intel attribution, booking links), Claude Code
 * pairing (`eraseClaudeCodeSubjectKey`), CDP collected events
 * (`eraseCdpCollectedEvents`) and segment snapshots (`eraseSegmentSnapshotSubject`).
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, on each store's own collection name, then calls the exporter
 * for A in the first tenant. Red when: A's rows are missing, B's rows or B's id
 * appear (other than masked as `other-participant`), the other tenant's row
 * appears, or a field the exporter must leave out (a developer key id, a pairing
 * id or user code, a consent hash, other segment members, merged field values,
 * a lead's contact id, model weights, pool reservation hashes) is present.
 *
 *  1. CRM: every helper the eraser calls has its rows exported, others masked.
 *  2. Claude Code: devices, terminals, tasks and approved pairings; no key material.
 *  3. CDP collected events: identity-field and PII-flagged matches only.
 *  4. Segment snapshots: the segment ids only, never the other members.
 *  5. registry: the CDP pair registers with mirrors through `registerCdpErasure`.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { subjectExportCoverage, type SubjectExportSections } from '../src/host/subjectExport.js';
import { tombstoneId } from '../src/features/consent/consentService.js';
import { exportCrmTaskAssignees } from '../src/features/crm/erasure.js';
import { exportClaudeCodeSubjectKey } from '../src/features/claude-code/pairingService.js';
import { exportCdpCollectedEvents, registerCdpErasure } from '../src/features/cdp/erasure.js';
import { exportSegmentSnapshotSubject } from '../src/features/cdp/segmentEntryDaemon.js';

beforeAll(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-b13c-')) });
  initHostExtPersistence(await openStorage('memory://'));
  // The Claude Code exporter loads `tasks.js` lazily, and that module's import graph
  // takes ~13 s to transform on a cold worker. Load it here, under the hook's own
  // budget, so test 2 measures the export rather than the import.
  await import('../src/features/claude-code/tasks.js');
}, 120_000);

const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const seed = (): { T: string; T2: string; A: string; B: string } => ({ T: uniq('t-b13c'), T2: uniq('t-b13cx'), A: uniq('user:alice'), B: uniq('user:bob') });
type Row = Record<string, unknown>;
const rows = (s: SubjectExportSections, section: string): Row[] => (s[section] ?? []) as Row[];
const AT = '2026-11-20T00:00:00.000Z';
type Keyed = Row & { tenantId: string };
const coll = (name: string, key: (r: Keyed) => string): DurableCollection<Keyed> => new DurableCollection<Keyed>(name, key, undefined, (r) => r.tenantId);

describe('ADR 1170 P2 — exporter batch 13c', () => {
  it('1. CRM: tasks, merges, stage moves, segments, senders, lead intel and booking links the member is named in', async () => {
    const { T, T2, A, B } = seed();
    const tasks = coll('crm:task', (r) => String(r.taskId));
    await tasks.put({ taskId: uniq('task-a'), tenantId: T, orgId: 'o1', title: 'Alice assigned', status: 'open', assignee: A, createdBy: B, createdAt: AT, updatedAt: AT });
    await tasks.put({ taskId: uniq('task-c'), tenantId: T, orgId: 'o1', title: 'Alice created', status: 'done', createdBy: A, createdAt: AT, updatedAt: AT });
    await tasks.put({ taskId: uniq('task-b'), tenantId: T, orgId: 'o1', title: 'Bob only', status: 'open', assignee: B, createdBy: B, createdAt: AT, updatedAt: AT });
    await tasks.put({ taskId: uniq('task-x'), tenantId: T2, orgId: 'o1', title: 'Alice T2', status: 'open', assignee: A, createdBy: A, createdAt: AT, updatedAt: AT });
    await coll('crm:company-merge-event', (r) => String(r.mergeEventId)).put({ mergeEventId: uniq('cm'), tenantId: T, orgId: 'o1', survivorId: 'co-1', sourceId: 'co-2', filledFields: { domain: 'SECRET-DOMAIN' }, absorbedTags: [], absorbedCustomFields: {}, refIds: { dealIds: [], taskIds: [], activityIds: [] }, actor: A, mergedAt: AT });
    await coll('crm:merge-event', (r) => String(r.mergeEventId)).put({ mergeEventId: uniq('me'), tenantId: T, survivorId: 'crm:contact-surv', sourceId: 'crm:contact-src', filledFields: { email: 'merged@x.test' }, absorbedIdentifiers: [], actor: A });
    await coll('crm:stagehistory', (r) => String(r.historyId)).put({ historyId: uniq('sh'), tenantId: T, orgId: 'o1', dealId: 'd1', pipelineId: 'p1', fromStageId: null, toStageId: 's1', actor: A, at: AT });
    await coll('crm:stagehistory', (r) => String(r.historyId)).put({ historyId: uniq('sh-b'), tenantId: T, orgId: 'o1', dealId: 'deal-bob', pipelineId: 'p1', fromStageId: null, toStageId: 's9', actor: B, at: AT });
    await coll('crm:segment', (r) => String(r.segmentId)).put({ segmentId: uniq('seg'), tenantId: T, name: 'Alice segment', filters: [{ field: 'FILTER-BODY' }], createdBy: A, createdAt: AT, updatedAt: AT });
    await coll('crm:sender-state', (r) => String(r.key)).put({ key: `${T}::o1`, tenantId: T, orgId: 'o1', paused: false, resumedAt: AT, resumedBy: A });
    await coll('crm:sms-sender', (r) => String(r.key)).put({ key: `${T}::+15550001`, tenantId: T, number: '+15550001', orgId: 'o1', connectionId: 'conn-1', boundBy: A, boundAt: AT });
    await coll('crm:lead-model', (r) => `${r.tenantId}::${r.orgId}::${r.modelId}::${r.version}`).put({ tenantId: T, orgId: 'o1', modelId: 'm1', version: 1, contentHash: 'h1', weights: { WEIGHT: 99 }, createdBy: A, createdAt: AT });
    await coll('crm:lead-model-active', (r) => `${r.tenantId}::${r.orgId}`).put({ tenantId: T, orgId: 'o1', modelId: 'm1', version: 1, activatedBy: A, activatedAt: AT });
    const lead = uniq('crm:lead');
    await coll('crm:lead-profile', (r) => `${r.tenantId}::${r.orgId}::${r.contactId}`).put({
      tenantId: T, orgId: 'o1', contactId: lead, source: 'form', status: 'new', boundBy: B, owner: A, createdAt: AT, updatedAt: AT,
      routingHistory: [{ key: 'k', tenantId: T, orgId: 'o1', contactId: lead, routingEpoch: 1, runId: 'r1', policyVersion: 1, ruleId: 'rule1', strategy: 'round-robin', candidates: [A, B], skipped: [], chosen: A, pointerBefore: 0, decidedAt: AT }],
    });
    await coll('crm:lead-routing', (r) => `${r.tenantId}::${r.orgId}::${r.version}`).put({ tenantId: T, orgId: 'o1', version: 1, rules: [{ ruleId: 'rule1', strategy: 'round-robin', pool: [A, B] }, { ruleId: 'rule2', strategy: 'named', named: B }], createdBy: B, createdAt: AT });
    await coll('crm:lead-sla-settings', (r) => `${r.tenantId}::${r.orgId}`).put({ tenantId: T, orgId: 'o1', escalation: 'escalate', agencyLead: A, weeklyHours: [{ day: 1, start: '09:00', end: '17:00' }], updatedBy: B, updatedAt: AT });
    await coll('crm:lead-sla-rung', (r) => String(r.key)).put({ key: `${T}::rung1`, tenantId: T, orgId: 'o1', contactId: lead, routingEpoch: 1, rung: 3, runId: 'r1', outcome: 'sent', at: AT, notice: { recipientHash: tombstoneId(T, A), outcome: 'delivered' } });
    await coll('crm:lead-rr', (r) => `${r.tenantId}::${r.orgId}::${r.poolId}`).put({ tenantId: T, orgId: 'o1', poolId: `capacity:${tombstoneId(T, A)}`, next: 0, reservations: [{ leadHash: 'LEADHASH-SECRET', epoch: 1 }] });
    const link = (id: string, tenantId: string, owner: string, by: string): Keyed => ({ bookingLinkId: id, tenantId, orgId: 'o1', slug: uniq('slug'), ownerUserId: owner, title: `link ${id}`, status: 'active', timezone: 'UTC', weeklyHours: [], durations: [30], bufferBeforeMin: 0, bufferAfterMin: 0, minNoticeMin: 0, maxAdvanceDays: 30, createdBy: by, createdAt: AT, updatedAt: AT });
    const links = coll('crm:booking-link', (r) => String(r.bookingLinkId));
    await links.put({ ...link('bl-a', T, A, B), videoLink: 'https://meet.test/j/1?pwd=MEETING-PASSCODE' });
    await links.put({ ...link('bl-c', T, B, A), title: 'BOB AVAILABILITY' });
    await links.put(link('bl-b', T, B, B));
    await links.put(link('bl-x', T2, A, A));

    const s = await exportCrmTaskAssignees(T, A);
    expect(rows(s, 'crmTasks').map((t) => t.title).sort()).toEqual(['Alice assigned', 'Alice created']);
    expect(rows(s, 'crmTasks').find((t) => t.title === 'Alice assigned')).toMatchObject({ assignee: A, createdBy: 'other-participant' });
    expect(rows(s, 'crmCompanyMerges')).toEqual([expect.objectContaining({ survivorId: 'co-1', sourceId: 'co-2', actor: A })]);
    expect(rows(s, 'crmContactMerges')).toEqual([expect.objectContaining({ survivorId: 'other-participant', sourceId: 'other-participant', actor: A })]);
    expect(rows(s, 'crmDealStageMoves')).toEqual([expect.objectContaining({ dealId: 'd1', actor: A })]);
    expect(rows(s, 'crmSegmentsCreated')).toEqual([expect.objectContaining({ name: 'Alice segment', createdBy: A })]);
    expect(rows(s, 'crmSenderResumes')).toEqual([{ orgId: 'o1', resumedBy: A, resumedAt: AT }]);
    expect(rows(s, 'crmSmsSenderBindings')).toEqual([expect.objectContaining({ number: '+15550001', boundBy: A })]);
    expect(rows(s, 'crmLeadModelVersions')).toEqual([{ orgId: 'o1', modelId: 'm1', version: 1, contentHash: 'h1', createdAt: AT, attribution: 'recorded' }]);
    expect(rows(s, 'crmLeadModelActivations')).toEqual([expect.objectContaining({ modelId: 'm1', attribution: 'recorded' })]);
    expect(rows(s, 'crmLeadAssignments')).toEqual([expect.objectContaining({ contactId: 'other-participant', boundByYou: false, ownedByYou: true, routing: [expect.objectContaining({ role: 'chosen', routingEpoch: 1 })] })]);
    expect(rows(s, 'crmLeadRoutingPolicies')).toEqual([expect.objectContaining({ version: 1, createdBy: 'other-participant', rulesNamingYou: [{ ruleId: 'rule1', strategy: 'round-robin', as: 'pool' }] })]);
    expect(rows(s, 'crmLeadSlaNotices')).toEqual([expect.objectContaining({ rung: 3, contactId: 'other-participant', noticeOutcome: 'delivered' })]);
    expect(rows(s, 'crmLeadSlaSettings')).toEqual([expect.objectContaining({ agencyLead: A, updatedBy: 'other-participant' })]);
    expect(rows(s, 'crmLeadCapacityPools')).toEqual([{ orgId: 'o1', pendingReservations: 1 }]);
    expect(rows(s, 'crmBookingLinks')).toEqual([
      expect.objectContaining({ bookingLinkId: 'bl-a', ownerUserId: A, createdBy: 'other-participant' }),
      { bookingLinkId: 'bl-c', orgId: 'o1', ownerUserId: 'other-participant', createdBy: A, createdAt: AT },
    ]);
    expect(JSON.stringify(s)).not.toMatch(/MEETING-PASSCODE|videoLink|BOB AVAILABILITY/);
    const text = JSON.stringify(s);
    expect(text).not.toMatch(new RegExp(`${B}|${lead}|Bob only|Alice T2|SECRET-DOMAIN|merged@x|FILTER-BODY|WEIGHT|LEADHASH|bl-b|bl-x|crm:contact-s|deal-bob`));
    expect(await exportCrmTaskAssignees(T, uniq('user:nobody'))).toEqual({});
  });

  it('2. Claude Code: devices, terminals, tasks and approved pairings, never key ids, pairing ids, user codes or consent hashes', async () => {
    const { T, T2, A, B } = seed();
    const devices = coll('claude-code:device', (r) => String(r.deviceId));
    const dev = (id: string, tenantId: string, subject: string): Keyed => ({ deviceId: id, tenantId, subject, keyId: `KEYID-${id}`, label: `laptop ${id}`, platform: 'darwin', createdAt: AT, consentVersion: 'v1', consentHash: `CONSENTHASH-${id}` });
    await devices.put(dev('dev-a', T, A));
    await devices.put(dev('dev-b', T, B));
    await devices.put(dev('dev-x', T2, A));
    const terms = coll('claude-code:terminal', (r) => String(r.sessionId));
    await terms.put({ sessionId: 'cct-a', deviceId: 'dev-a', tenantId: T, subject: A, status: 'exited', createdAt: AT, updatedAt: AT, title: 'alice shell' });
    await terms.put({ sessionId: 'cct-b', deviceId: 'dev-b', tenantId: T, subject: B, status: 'running', createdAt: AT, updatedAt: AT, title: 'bob shell' });
    const tasks = coll('claude-code:task', (r) => String(r.taskId));
    await tasks.put({ taskId: 'cctask-a', tenantId: T, subject: A, deviceId: 'dev-a', runId: 'r1', nodeId: 'n1', status: 'completed', createdAt: AT, deadlineAt: AT, result: { isError: false, summary: 'alice summary' } });
    await tasks.put({ taskId: 'cctask-x', tenantId: T2, subject: A, deviceId: 'dev-x', runId: 'r2', nodeId: 'n1', status: 'completed', createdAt: AT, deadlineAt: AT });
    const pairings = new DurableCollection<Row & { pairingId: string }>('claude-code:pairing', (p) => p.pairingId);
    await pairings.put({ pairingId: 'PAIRINGID-HASH-A', userCode: 'USERCODE-A', label: 'alice pairing', platform: 'darwin', requestedFrom: '10.0.0.1', status: 'consumed', createdAt: AT, expiresAt: AT, approvedBy: A, tenantId: T, consentHash: 'CONSENTHASH-P', deviceId: 'dev-a' });
    await pairings.put({ pairingId: 'PAIRINGID-HASH-B', userCode: 'USERCODE-B', label: 'bob pairing', platform: 'linux', requestedFrom: '10.0.0.2', status: 'approved', createdAt: AT, expiresAt: AT, approvedBy: B, tenantId: T });
    const s = await exportClaudeCodeSubjectKey(T, A);
    expect(rows(s, 'claudeCodeDevices')).toEqual([expect.objectContaining({ deviceId: 'dev-a', subject: A, label: 'laptop dev-a', consentVersion: 'v1' })]);
    expect(rows(s, 'claudeCodeTerminals')).toEqual([expect.objectContaining({ sessionId: 'cct-a', title: 'alice shell' })]);
    expect(rows(s, 'claudeCodeTasks')).toEqual([expect.objectContaining({ taskId: 'cctask-a', result: { isError: false, summary: 'alice summary' } })]);
    expect(rows(s, 'claudeCodePairings')).toEqual([expect.objectContaining({ label: 'alice pairing', requestedFrom: '10.0.0.1', approvedBy: A, deviceId: 'dev-a' })]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${B}|KEYID|CONSENTHASH|PAIRINGID|USERCODE|bob|dev-x|cctask-x`));
    expect(await exportClaudeCodeSubjectKey(T, uniq('user:nobody'))).toEqual({});
  });

  it('3. CDP collected events: identity-field and PII-flagged matches of this tenant only', async () => {
    const { T, T2 } = seed();
    const va = uniq('Visitor-A');
    const ev = coll('cdp:collected-event', (r) => String(r.eventId));
    await ev.put({ eventId: uniq('e-a1'), tenantId: T, eventType: 'page', payload: { visitor: va, path: '/a' }, piiFields: [], at: AT });
    await ev.put({ eventId: uniq('e-a2'), tenantId: T, eventType: 'form', payload: { contact_email: va.toLowerCase(), plan: 'pro' }, piiFields: ['contact_email'], at: AT });
    // Free text holding the key, in a field neither named nor flagged: not matched (the eraser's rule).
    await ev.put({ eventId: uniq('e-free'), tenantId: T, eventType: 'note', payload: { note: va }, piiFields: [], at: AT });
    await ev.put({ eventId: uniq('e-b'), tenantId: T, eventType: 'page', payload: { visitor: uniq('visitor-b'), path: '/b' }, piiFields: [], at: AT });
    await ev.put({ eventId: uniq('e-x'), tenantId: T2, eventType: 'page', payload: { visitor: va, path: '/t2' }, piiFields: [], at: AT });
    const s = await exportCdpCollectedEvents(T, va);
    expect(rows(s, 'cdpCollectedEvents').map((e) => e.eventType).sort()).toEqual(['form', 'page']);
    expect(JSON.stringify(s)).not.toMatch(/"\/b"|\/t2|"note"/);
    expect(await exportCdpCollectedEvents(T, '   ')).toEqual({});
  });

  it('4. segment snapshots: which segments listed the contact, never the other members', async () => {
    const { T, T2 } = seed();
    const ca = uniq('crm:contact-a');
    const cb = uniq('crm:contact-b');
    const snaps = coll('cdp:segment-snapshot', (r) => String(r.key));
    await snaps.put({ key: `${T}::seg-1`, tenantId: T, segmentId: 'seg-1', memberIds: [ca, cb], at: AT });
    await snaps.put({ key: `${T}::seg-2`, tenantId: T, segmentId: 'seg-2', memberIds: [cb], at: AT });
    await snaps.put({ key: `${T2}::seg-3`, tenantId: T2, segmentId: 'seg-3', memberIds: [ca], at: AT });
    const s = await exportSegmentSnapshotSubject(T, ca);
    expect(rows(s, 'segmentMemberships')).toEqual([{ segmentId: 'seg-1', contactId: ca, at: AT }]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${cb}|seg-2|seg-3`));
    expect(await exportSegmentSnapshotSubject(T, 'user:not-a-contact')).toEqual({});
  });

  it('5. registry: the CDP pair registers with mirrors', () => {
    registerCdpErasure();
    const cov = subjectExportCoverage();
    expect(cov.covered).toEqual(expect.arrayContaining(['eraseCdpCollectedEvents', 'eraseSegmentSnapshotSubject']));
  });
});
