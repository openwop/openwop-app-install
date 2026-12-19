/**
 * ADR 1170 P2 — ten more subject exporters (job-search attestations, campaign
 * days, campaign queue and steering; scheduled agent chats; workflow debug pins,
 * budgets and proposal auto-approve policies; chat tool summaries; the workspace
 * auto-join ledger), each a read-only mirror of its eraser, plus the prompt share
 * links `eraseSubjectPromptEntries` deletes with a private entry.
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, through the module's own writers, then calls the exporter for
 * A in the first tenant. Red when: A's rows are missing, B's rows or B's id
 * appear, the other tenant's row appears, or a field the exporter must leave out
 * (a token hash, a recipient) is present.
 *
 *  1. attestations: A's issued one (B's grant masked, no token hash) and B's one
 *     that names A as authoriser (only A's claim, B masked); B's own absent.
 *  2. scheduled chats: A's with its prompt; B's absent.
 *  3. job-search campaign days, queue and steering: A's only.
 *  4. debug pins, tool summaries, workflow budgets, proposal policies: A's only.
 *  5. workspace joins: A's record for this workspace only.
 *  6. prompt share links: the link on A's private entry; links on B's private
 *     entry and on A's org entry absent; no token hash.
 *  7. registry: all ten are registered and mirror their erasers.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { registerDefaultShareResolvers } from './helpers/registerShareResolvers.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { registeredSubjectExporterIds, subjectExportCoverage, type SubjectExportSections } from '../src/host/subjectExport.js';
import { createApplyGrant, consumeSubmit } from '../src/host/applyGrant.js';
import { exportSubjectAttestations, issueAttestation } from '../src/features/job-search/attestation/token.js';
import { createScheduledChat, exportScheduledChatsSubject } from '../src/features/scheduled-agent-chats/scheduledChatService.js';
import { consumeDaySlot, exportSubjectCampaignDays } from '../src/features/job-search/autopilot/campaignRun.js';
import { recordCampaignQueue, exportSubjectCampaignQueue } from '../src/features/job-search/agent/campaignQueue.js';
import { putSteering, exportSubjectSteering } from '../src/features/job-search/agent/steering.js';
import { putDebugPin, exportSubjectDebugPins, registerDebugPinErasure } from '../src/host/workflowDebugPins.js';
import { recordToolSummary, exportSubjectToolSummaries, registerToolSummaryErasure } from '../src/host/chatToolSummaries.js';
import { putWorkflowBudget, exportSubjectWorkflowBudgets, registerWorkflowBudgetErasure } from '../src/host/workflowBudgets.js';
import { setProposalAutoApprovePolicy, exportSubjectProposalPolicies, registerProposalPolicyErasure } from '../src/host/workflowProposalPolicy.js';
import { claimJoin, exportSubjectWorkspaceJoins, registerWorkspaceJoinErasure } from '../src/host/workspaceJoinLedger.js';
import { createOrg, createMember } from '../src/host/accessControlService.js';
import { createEntry, exportSubjectPromptEntries } from '../src/features/prompts/promptLibraryService.js';
import { createLink } from '../src/features/sharing/sharingService.js';

beforeAll(async () => {
  registerDefaultShareResolvers(); // core-shrink S2 — what each owning feature's feature.ts does at boot
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-b8-')) });
  initHostExtPersistence(await openStorage('memory://'));
  registerDebugPinErasure();
  registerToolSummaryErasure();
  registerWorkflowBudgetErasure();
  registerProposalPolicyErasure();
  registerWorkspaceJoinErasure();
});

const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const seed = (): { T: string; T2: string; A: string; B: string } => ({ T: uniq('t-b8'), T2: uniq('t-b8x'), A: uniq('user:alice'), B: uniq('user:bob') });
type Row = Record<string, unknown>;
const rows = (s: SubjectExportSections, section: string): Row[] => (s[section] ?? []) as Row[];

async function attest(tenantId: string, subjectId: string, grantedBy: string, campaignId: string, dealId: string): Promise<string> {
  const g = await createApplyGrant({
    tenantId, orgId: 'o-1', subjectId, grantedBy, campaignId, maxSubmits: 7, maxPrepared: 5, ratePerHour: 4,
    origins: ['boards.example.com'], resumePolicy: 'default', expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
  });
  await consumeSubmit(tenantId, g.grantId, Date.now(), dealId);
  const r = await issueAttestation({ tenantId, dealId, issuedBy: subjectId, now: Date.now() });
  if ('refused' in r) throw new Error(`refused: ${r.refused}`);
  return r.attestationId;
}

describe('ADR 1170 P2 — exporters batch 8', () => {
  it('1. attestations: A\'s issued one and the one A authorised; B masked, no token hash', async () => {
    const { T, T2, A, B } = seed();
    const mine = await attest(T, A, B, 'camp-alice', 'deal-a');
    const authorised = await attest(T, B, A, 'camp-bob', 'deal-b');
    await attest(T, B, B, 'camp-bob-solo', 'deal-b2');
    await attest(T2, A, A, 'camp-elsewhere', 'deal-x');
    const s = await exportSubjectAttestations(T, A);
    const issued = rows(s, 'jobSearchAttestationsIssued');
    expect(issued).toEqual([expect.objectContaining({ attestationId: mine, dealId: 'deal-a', campaignId: 'camp-alice', issuedBy: A })]);
    const claims = (issued[0]!.claims as { claims: Row[] }).claims;
    expect(claims).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'authorised-by-person', grantedBy: 'other-participant', maxSubmits: 7 })]));
    expect(rows(s, 'jobSearchAttestationsAuthorised')).toEqual([{
      attestationId: authorised, issuedBy: 'other-participant', issuedAt: expect.any(String),
      claims: [{ type: 'authorised-by-person', grantedBy: A, maxSubmits: 7 }],
    }]);
    const text = JSON.stringify(s);
    expect(text).not.toContain(B);
    expect(text).not.toContain('camp-bob');
    expect(text).not.toContain('deal-b');
    expect(text).not.toContain('elsewhere');
    expect(text).not.toContain('tokenHash');
  });

  it('2. scheduled chats: A\'s with its prompt; B\'s and the other tenant\'s absent', async () => {
    const { T, T2, A, B } = seed();
    const chat = await createScheduledChat(T, { orgId: 'o-1' }, A, { agentId: 'iris', prompt: 'alice weekly digest', conversationId: 'conv-a', cronExpr: '0 9 * * 1' });
    await createScheduledChat(T, { channelId: 'ch-1' }, B, { agentId: 'iris', prompt: 'bob standup', conversationId: 'ch-1', cronExpr: '0 9 * * *' });
    await createScheduledChat(T2, { orgId: 'o-2' }, A, { agentId: 'iris', prompt: 'alice elsewhere', conversationId: 'conv-x', cronExpr: '0 9 * * *' });
    const s = await exportScheduledChatsSubject(T, A);
    expect(rows(s, 'scheduledChats')).toEqual([expect.objectContaining({ chatId: chat.chatId, orgId: 'o-1', agentId: 'iris', prompt: 'alice weekly digest', conversationId: 'conv-a', cronExpr: '0 9 * * 1', enabled: true, createdBy: A })]);
    const text = JSON.stringify(s);
    expect(text).not.toContain(B);
    expect(text).not.toContain('bob standup');
    expect(text).not.toContain('elsewhere');
  });

  it('3. job-search campaign days, queue and steering: A\'s only', async () => {
    const { T, T2, A, B } = seed();
    const now = Date.parse('2026-11-27T12:00:00Z');
    await consumeDaySlot(T, A, now, 10);
    await consumeDaySlot(T, A, now, 10);
    await consumeDaySlot(T, B, now, 10);
    await consumeDaySlot(T2, A, now, 10);
    await recordCampaignQueue(T, 'card-a', A, now);
    await recordCampaignQueue(T, 'card-b', B, now);
    await recordCampaignQueue(T2, 'card-elsewhere', A, now);
    await putSteering(T, { goals: 'alice goals: staff roles', policy: { roles: ['staff engineer'], dailyCap: 3 } }, A);
    await putSteering(T, { goals: 'bob goals' }, B);
    await putSteering(T2, { goals: 'alice elsewhere goals' }, A);
    const days = await exportSubjectCampaignDays(T, A);
    expect(rows(days, 'jobSearchCampaignDays')).toEqual([{ subjectId: A, day: '2026-11-27', used: 2 }]);
    const queue = await exportSubjectCampaignQueue(T, A);
    expect(rows(queue, 'jobSearchCampaignQueue')).toEqual([expect.objectContaining({ cardId: 'card-a', subjectId: A })]);
    const steer = await exportSubjectSteering(T, A);
    expect(rows(steer, 'jobSearchSteering')).toEqual([expect.objectContaining({ subjectId: A, goals: 'alice goals: staff roles', policy: expect.objectContaining({ roles: ['staff engineer'], dailyCap: 3 }) })]);
    const text = JSON.stringify([days, queue, steer]);
    expect(text).not.toContain(B);
    expect(text).not.toContain('bob');
    expect(text).not.toContain('elsewhere');
  });

  it('4. debug pins, tool summaries, workflow budgets, proposal policies: A\'s only', async () => {
    const { T, T2, A, B } = seed();
    await putDebugPin({ tenantId: T, workflowId: 'wf-1', nodeId: 'n-a', output: { text: 'alice pinned' }, sourceRunId: 'run-a', createdBy: A });
    await putDebugPin({ tenantId: T, workflowId: 'wf-1', nodeId: 'n-b', output: { text: 'bob pinned' }, createdBy: B });
    await putDebugPin({ tenantId: T2, workflowId: 'wf-1', nodeId: 'n-x', output: { text: 'alice elsewhere' }, createdBy: A });
    await recordToolSummary({ tenantId: T, conversationRunId: 'cr-a', callId: 'c1', turnMessageId: 'm1', toolName: 'search', summary: 'Searched alice notes', conversationId: 'conv-a', actingUserId: A });
    await recordToolSummary({ tenantId: T, conversationRunId: 'cr-b', callId: 'c2', turnMessageId: 'm2', toolName: 'search', summary: 'Searched bob notes', actingUserId: B });
    await recordToolSummary({ tenantId: T2, conversationRunId: 'cr-x', callId: 'c3', turnMessageId: 'm3', toolName: 'search', summary: 'Searched elsewhere', actingUserId: A });
    await putWorkflowBudget(T, 'wf-a', { dailyUsd: 5, hardCap: true, updatedBy: A });
    await putWorkflowBudget(T, 'wf-b', { dailyUsd: 999, hardCap: false, updatedBy: B });
    await putWorkflowBudget(T2, 'wf-elsewhere', { dailyUsd: 1, hardCap: false, updatedBy: A });
    await setProposalAutoApprovePolicy({ tenantId: T, agentProfileId: 'agent-a', createdBy: A });
    await setProposalAutoApprovePolicy({ tenantId: T, agentProfileId: 'agent-b', createdBy: B });
    await setProposalAutoApprovePolicy({ tenantId: T2, agentProfileId: 'agent-elsewhere', createdBy: A });
    const pins = await exportSubjectDebugPins(T, A);
    expect(rows(pins, 'workflowDebugPins')).toEqual([expect.objectContaining({ workflowId: 'wf-1', nodeId: 'n-a', output: { text: 'alice pinned' }, sourceRunId: 'run-a', createdBy: A })]);
    const sums = await exportSubjectToolSummaries(T, A);
    expect(rows(sums, 'chatToolSummaries')).toEqual([expect.objectContaining({ conversationId: 'conv-a', conversationRunId: 'cr-a', toolName: 'search', summary: 'Searched alice notes', actingUserId: A })]);
    const budgets = await exportSubjectWorkflowBudgets(T, A);
    expect(rows(budgets, 'workflowBudgetEdits')).toEqual([expect.objectContaining({ workflowId: 'wf-a', dailyUsd: 5, hardCap: true, updatedBy: A })]);
    const policies = await exportSubjectProposalPolicies(T, A);
    expect(rows(policies, 'proposalAutoApprovePolicies')).toEqual([expect.objectContaining({ agentProfileId: 'agent-a', createdBy: A })]);
    const text = JSON.stringify([pins, sums, budgets, policies]);
    expect(text).not.toContain(B);
    expect(text).not.toContain('bob');
    expect(text).not.toContain('999');
    expect(text).not.toContain('agent-b');
    expect(text).not.toContain('elsewhere');
  });

  it('5. workspace joins: A\'s record for this workspace only', async () => {
    const { T, T2, A, B } = seed();
    await claimJoin({ subject: A, workspaceId: T, orgId: 'o-1' });
    await claimJoin({ subject: B, workspaceId: T, orgId: 'o-1' });
    await claimJoin({ subject: A, workspaceId: T2, orgId: 'o-2' });
    const s = await exportSubjectWorkspaceJoins(T, A);
    expect(rows(s, 'workspaceAutoJoins')).toEqual([expect.objectContaining({ subject: A, workspaceId: T, orgId: 'o-1' })]);
    const text = JSON.stringify(s);
    expect(text).not.toContain(B);
    expect(text).not.toContain(T2);
    expect(await exportSubjectWorkspaceJoins(T, uniq('user:nobody'))).toEqual({});
  });

  it('6. prompt share links: the link on A\'s private entry only, without the token hash', async () => {
    const { T, T2, A, B } = seed();
    await createOrg({ tenantId: T, createdBy: A, name: 'Org', orgId: 'o-1', ownerSubject: A });
    await createMember({ tenantId: T, orgId: 'o-1', subject: B, displayName: 'bob', roles: ['editor'] });
    await createOrg({ tenantId: T2, createdBy: A, name: 'Org2', orgId: 'o-2', ownerSubject: A });
    const mine = await createEntry(T, 'o-1', A, { name: 'Alice private', visibility: 'private', template: { kind: 'user', text: 'alice words' } });
    const orgEntry = await createEntry(T, 'o-1', A, { name: 'Alice org', visibility: 'org', template: { kind: 'user', text: 'org words' } });
    const bobs = await createEntry(T, 'o-1', B, { name: 'Bob private', visibility: 'private', template: { kind: 'user', text: 'bob words' } });
    const elsewhere = await createEntry(T2, 'o-2', A, { name: 'Alice elsewhere', visibility: 'private', template: { kind: 'user', text: 'elsewhere words' } });
    await createLink(T, 'o-1', A, { resourceType: 'prompt', resourceId: mine.entryId, label: 'alice-link' });
    await createLink(T, 'o-1', A, { resourceType: 'prompt', resourceId: orgEntry.entryId, label: 'org-link' });
    await createLink(T, 'o-1', B, { resourceType: 'prompt', resourceId: bobs.entryId, label: 'bob-link' });
    await createLink(T2, 'o-2', A, { resourceType: 'prompt', resourceId: elsewhere.entryId, label: 'elsewhere-link' });
    const s = await exportSubjectPromptEntries(T, A);
    expect(rows(s, 'promptShareLinks')).toEqual([expect.objectContaining({ resourceType: 'prompt', resourceId: mine.entryId, orgId: 'o-1', label: 'alice-link', createdBy: A, revoked: false })]);
    const text = JSON.stringify(rows(s, 'promptShareLinks'));
    expect(text).not.toContain('org-link');
    expect(text).not.toContain('bob-link');
    expect(text).not.toContain('elsewhere');
    expect(text).not.toContain('tokenHash');
    expect(JSON.stringify(s)).not.toContain(B);
  });

  it('7. registry: all ten are registered and mirror their erasers', () => {
    const ids = registeredSubjectExporterIds();
    const pairs: Array<[string, string]> = [
      ['exportSubjectAttestations', 'eraseSubjectAttestations'],
      ['exportScheduledChatsSubject', 'eraseScheduledChatsSubject'],
      ['exportSubjectCampaignDays', 'eraseSubjectCampaignDays'],
      ['exportSubjectCampaignQueue', 'eraseSubjectCampaignQueue'],
      ['exportSubjectSteering', 'eraseSubjectSteering'],
      ['exportSubjectDebugPins', 'eraseSubjectDebugPins'],
      ['exportSubjectToolSummaries', 'eraseSubjectToolSummaries'],
      ['exportSubjectWorkflowBudgets', 'eraseSubjectWorkflowBudgets'],
      ['exportSubjectProposalPolicies', 'eraseSubjectProposalPolicies'],
      ['exportSubjectWorkspaceJoins', 'eraseSubjectWorkspaceJoins'],
    ];
    const cov = subjectExportCoverage();
    for (const [exp, er] of pairs) {
      expect(ids, exp).toContain(exp);
      expect(cov.covered, er).toContain(er);
    }
  });
});
