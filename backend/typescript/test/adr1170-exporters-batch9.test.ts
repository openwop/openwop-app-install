/**
 * ADR 1170 P2 — twelve more subject exporters, each a read-only mirror of its
 * eraser: project client-thread replies, project memory proposals, team-ledger
 * decision suggestions, computer-use sessions and attached browsers, builder
 * pairing, the agent-author draft stash, review-gate votes, reviewable-learning
 * proposals, subject knowledge bindings, the Teams approval-delivery choice,
 * owned customer-success accounts, and share links (created and received; one
 * exporter mirrors both sharing erasers).
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, through the module's own writers, then calls the exporter for
 * A in the first tenant. Red when: A's rows are missing, B's rows or B's id
 * appear, the other tenant's row appears, or a field the exporter must leave out
 * (a token hash, a provider handle, a request digest) is present.
 *
 *  1. client thread: A's replies; B's reply absent; the collaborator masked.
 *  2. memory proposals: A's pending text; B's decision on it masked; B's own absent.
 *  3. suggestions: the one A suggested and the one A sent back (no B text); B's absent.
 *  4. computer use: A's session (task, steps) and browser; B's absent; no digests.
 *  5. builder pair: A's context and suggestion; B's absent.
 *  6. draft stash, knowledge bindings, Teams delivery: A's only.
 *  7. review decisions: A's vote and the vote B cast for A (B masked); B's own absent.
 *  8. proposals and CSM accounts: A's only.
 *  9. share links: created by A, addressed to A's email (B masked); no token hash.
 * 10. registry: all twelve are registered and mirror their thirteen erasers.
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
import { createCollaborator, registerDefaultCollaborationSurface } from '../src/host/externalCollaborators.js';
import { appendMemberReply, exportClientThreadSubject, registerProjectClientThread } from '../src/features/projects/clientThread.js';
import { createProject } from '../src/features/projects/projectsService.js';
import { decideMemoryProposal, exportMemoryProposalsSubject, proposeProjectMemory, registerMemoryProposalLifecycle } from '../src/features/projects/memoryProposals.js';
import { createSuggestion, exportSuggestionSubject, markSuggestionSentBack, registerSuggestionErasure } from '../src/features/team-intent-ledger/suggestions.js';
import { exportComputerUseSubject, registerComputerUseErasure } from '../src/features/computer-use/erasure.js';
import { putSession, type CuSession } from '../src/features/computer-use/sessionStore.js';
import { recordBrowserAttach } from '../src/features/computer-use/browserPresence.js';
import { exportBuilderPairSubject, putPairContext, putSuggestion } from '../src/features/builder-pair/pairStores.js';
import { exportAgentDraftStashForSubject, stashAgentDraft } from '../src/features/agent-author/draftStash.js';
import { exportSubjectKnowledge, registerSubjectKnowledgeErasure, setSubjectKnowledge } from '../src/host/subjectKnowledge.js';
import { personSubject } from '../src/host/subject.js';
import { exportTeamsDeliverySubject, registerTeamsDeliveryErasure, setTeamsDeliveryPref } from '../src/host/teamsApprovalDelivery.js';
import { appendDecision, exportReviewDecisionsSubject, registerReviewDecisionErasure } from '../src/host/reviewDecisionLedger.js';
import { exportSubjectProposals } from '../src/features/proposals/erasure.js';
import { putProposal } from '../src/features/proposals/proposalsService.js';
import type { Proposal } from '../src/features/proposals/types.js';
import { createAccount, exportCsmSubject } from '../src/features/csm/accountsService.js';
import { createOrg, createMember } from '../src/host/accessControlService.js';
import { createEntry } from '../src/features/prompts/promptLibraryService.js';
import { createLink, exportSharingSubject } from '../src/features/sharing/sharingService.js';

beforeAll(async () => {
  registerDefaultShareResolvers(); // core-shrink S2 — what each owning feature's feature.ts does at boot
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-b9-')) });
  initHostExtPersistence(await openStorage('memory://'));
  registerDefaultCollaborationSurface({ enabledFor: async () => true, orgOpen: async () => true });
  registerProjectClientThread();
  registerMemoryProposalLifecycle();
  registerSuggestionErasure();
  registerComputerUseErasure();
  registerSubjectKnowledgeErasure();
  registerTeamsDeliveryErasure();
  registerReviewDecisionErasure();
});

const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const seed = (): { T: string; T2: string; A: string; B: string } => ({ T: uniq('t-b9'), T2: uniq('t-b9x'), A: uniq('user:alice'), B: uniq('user:bob') });
type Row = Record<string, unknown>;
const rows = (s: SubjectExportSections, section: string): Row[] => (s[section] ?? []) as Row[];

function cuSession(tenantId: string, sessionId: string, createdBy: string, task: string): CuSession {
  const now = new Date().toISOString();
  return {
    sessionId, tenantId, orgId: 'o-1', requestHash: `digest-${sessionId}`, status: 'completed', task, startUrl: 'https://example.com/start',
    allowedOrigins: ['https://example.com'], providerSessionId: `provider-${sessionId}`,
    steps: [{ action: { actionId: 'a1', kind: 'click', url: 'https://example.com/form', description: `${task} click` }, tier: 'interact', decidedBy: 'auto', at: now }],
    resultSummary: `${task} done`, createdBy, createdAt: now, updatedAt: now,
  };
}

function proposal(tenant: string, id: string, principal: string): Proposal {
  return {
    id, kind: 'automation', state: 'draft', title: `${id} title`, rationale: `${id} rationale`, artifact: { steps: ['secret-ish org content'] },
    provenance: { sourceRunIds: ['run-1'] }, owner: { tenant, principal }, createdAt: new Date().toISOString(),
  };
}

describe('ADR 1170 P2 — exporters batch 9', () => {
  it('1. client thread: A\'s replies only, the collaborator masked', async () => {
    const { T, T2, A, B } = seed();
    const c = await createCollaborator({ tenantId: T, orgId: 'o-1', kind: 'client-stakeholder', email: `${uniq('casey')}@client.test`, displayName: 'Casey', createdBy: A });
    const c2 = await createCollaborator({ tenantId: T2, orgId: 'o-2', kind: 'client-stakeholder', email: `${uniq('casey')}@client.test`, displayName: 'Casey', createdBy: A });
    await appendMemberReply({ tenantId: T, orgId: 'o-1', projectId: 'p-1', collaboratorId: c.collaboratorId, userId: A, text: 'alice reply' });
    await appendMemberReply({ tenantId: T, orgId: 'o-1', projectId: 'p-1', collaboratorId: c.collaboratorId, userId: B, text: 'bob reply' });
    await appendMemberReply({ tenantId: T2, orgId: 'o-2', projectId: 'p-2', collaboratorId: c2.collaboratorId, userId: A, text: 'elsewhere reply' });
    const s = await exportClientThreadSubject(T, A);
    expect(rows(s, 'projectClientThreadReplies')).toEqual([expect.objectContaining({ projectId: 'p-1', text: 'alice reply', author: A, collaborator: 'other-participant' })]);
    const text = JSON.stringify(s);
    expect(text).not.toContain('bob reply');
    expect(text).not.toContain('elsewhere');
    expect(text).not.toContain(c.collaboratorId);
    expect(text).not.toContain(B);
  });

  it('2. memory proposals: A\'s pending text; B as decider masked; B\'s own absent', async () => {
    const { T, T2, A, B } = seed();
    const project = await createProject(T, 'o-1', { name: 'P' }, A);
    const other = await createProject(T2, 'o-2', { name: 'P2' }, A);
    await proposeProjectMemory({ tenantId: T, project, text: 'alice pending fact', createdBy: A, proposer: 'agent-x' });
    const decided = await proposeProjectMemory({ tenantId: T, project, text: 'alice decided fact', createdBy: A, proposer: 'agent-x' });
    await decideMemoryProposal({ tenantId: T, projectId: project.id, proposalId: decided.proposalId, decision: 'dismiss', actor: B });
    await proposeProjectMemory({ tenantId: T, project, text: 'bob fact', createdBy: B, proposer: 'agent-x' });
    await proposeProjectMemory({ tenantId: T2, project: other, text: 'elsewhere fact', createdBy: A, proposer: 'agent-x' });
    const out = rows(await exportMemoryProposalsSubject(T, A), 'projectMemoryProposals');
    expect(out).toHaveLength(2);
    expect(out).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'pending', text: 'alice pending fact', createdBy: A }),
      expect.objectContaining({ proposalId: decided.proposalId, status: 'dismissed', decidedBy: 'other-participant' }),
    ]));
    const text = JSON.stringify(out);
    expect(text).not.toContain('bob fact');
    expect(text).not.toContain('elsewhere');
    expect(text).not.toContain(B);
  });

  it('3. suggestions: the one A suggested and the one A sent back; B\'s absent', async () => {
    const { T, T2, A, B } = seed();
    await createSuggestion({ tenantId: T, projectId: 'p-1', title: 'alice title', text: 'alice text', source: { kind: 'inbound', ref: 'r-a' }, suggestedBy: { kind: 'user', id: A } });
    const bobs = await createSuggestion({ tenantId: T, projectId: 'p-1', title: 'bob title', text: 'bob text', source: { kind: 'inbound', ref: 'r-b' }, suggestedBy: { kind: 'user', id: B } });
    await createSuggestion({ tenantId: T, projectId: 'p-1', title: 'bob solo', text: 'bob solo text', source: { kind: 'inbound', ref: 'r-c' }, suggestedBy: { kind: 'user', id: B } });
    await createSuggestion({ tenantId: T2, projectId: 'p-2', title: 'elsewhere', text: 'elsewhere text', source: { kind: 'inbound', ref: 'r-x' }, suggestedBy: { kind: 'user', id: A } });
    await markSuggestionSentBack(T, 'p-1', bobs!.suggestionId, A, 'alice reason');
    const out = rows(await exportSuggestionSubject(T, A), 'teamLedgerSuggestions');
    expect(out).toHaveLength(2);
    expect(out).toEqual(expect.arrayContaining([
      expect.objectContaining({ suggestedBy: A, title: 'alice title', text: 'alice text' }),
      expect.objectContaining({ suggestionId: bobs!.suggestionId, decidedBy: A, reason: 'alice reason' }),
    ]));
    const text = JSON.stringify(out);
    expect(text).not.toContain('bob');
    expect(text).not.toContain('elsewhere');
    expect(text).not.toContain(B);
  });

  it('4. computer use: A\'s session and browser; B\'s absent; no digests or provider handles', async () => {
    const { T, T2, A, B } = seed();
    await putSession(cuSession(T, 'cu-a', A, 'alice task'));
    await putSession(cuSession(T, 'cu-b', B, 'bob task'));
    await putSession(cuSession(T2, 'cu-x', A, 'elsewhere task'));
    const at = new Date().toISOString();
    await recordBrowserAttach({ tenantId: T, subject: A, deviceId: 'dev-a', executorId: 'ex-a', protocolVersion: 1, attachedAt: at });
    await recordBrowserAttach({ tenantId: T, subject: B, deviceId: 'dev-b', executorId: 'ex-b', protocolVersion: 1, attachedAt: at });
    await recordBrowserAttach({ tenantId: T2, subject: A, deviceId: 'dev-x', executorId: 'ex-x', protocolVersion: 1, attachedAt: at });
    const s = await exportComputerUseSubject(T, A);
    expect(rows(s, 'computerUseSessions')).toEqual([expect.objectContaining({ sessionId: 'cu-a', task: 'alice task', resultSummary: 'alice task done', createdBy: A })]);
    expect(JSON.stringify(rows(s, 'computerUseSessions'))).toContain('alice task click');
    expect(rows(s, 'computerUseBrowsers')).toEqual([expect.objectContaining({ subject: A, deviceId: 'dev-a' })]);
    const text = JSON.stringify(s);
    expect(text).not.toContain('bob');
    expect(text).not.toContain('elsewhere');
    expect(text).not.toContain('dev-x');
    expect(text).not.toContain('digest-');
    expect(text).not.toContain('provider-');
    expect(text).not.toContain(B);
  });

  it('5. builder pair: A\'s context and suggestion only', async () => {
    const { T, T2, A, B } = seed();
    const now = new Date().toISOString();
    const ctx = (tenantId: string, userId: string, conversationId: string) => ({ tenantId, userId, conversationId, workflowId: 'wf-1', selection: { nodeIds: [`n-${conversationId}`], edgeIds: [] }, droppedIds: [], updatedAt: now });
    const sug = (tenantId: string, requestedBy: string, conversationId: string, summary: string) => ({
      id: `s-${conversationId}`, tenantId, workflowId: 'wf-1', conversationId, requestedBy, baseRevision: 'r1', summary, ops: [], opState: [], visibility: 'private' as const, createdAt: now, updatedAt: now,
    });
    await putPairContext(ctx(T, A, 'conv-a'));
    await putPairContext(ctx(T, B, 'conv-b'));
    await putPairContext(ctx(T2, A, 'conv-x'));
    await putSuggestion(sug(T, A, 'conv-a', 'alice summary'));
    await putSuggestion(sug(T, B, 'conv-b', 'bob summary'));
    await putSuggestion(sug(T2, A, 'conv-x', 'elsewhere summary'));
    const s = await exportBuilderPairSubject(T, A);
    expect(rows(s, 'builderPairContexts')).toEqual([expect.objectContaining({ userId: A, conversationId: 'conv-a', selection: { nodeIds: ['n-conv-a'], edgeIds: [] } })]);
    expect(rows(s, 'builderPairSuggestions')).toEqual([expect.objectContaining({ requestedBy: A, summary: 'alice summary' })]);
    const text = JSON.stringify(s);
    expect(text).not.toContain('conv-b');
    expect(text).not.toContain('conv-x');
    expect(text).not.toContain(B);
  });

  it('6. draft stash, knowledge bindings and Teams delivery: A\'s only', async () => {
    const { T, T2, A, B } = seed();
    await stashAgentDraft(T, A, { persona: 'alice persona', agentId: 'agent-a' });
    await stashAgentDraft(T, B, { persona: 'bob persona', agentId: 'agent-b' });
    await stashAgentDraft(T2, A, { persona: 'elsewhere persona', agentId: 'agent-x' });
    expect(rows(await exportAgentDraftStashForSubject(T, A), 'agentAuthorDraftStash')).toEqual([expect.objectContaining({ userId: A, draft: { persona: 'alice persona', agentId: 'agent-a' } })]);
    expect(JSON.stringify(await exportAgentDraftStashForSubject(T, A))).not.toMatch(/bob|elsewhere/);

    await setSubjectKnowledge(T, personSubject(A), { collectionIds: ['kb-alice'] });
    await setSubjectKnowledge(T, personSubject(B), { collectionIds: ['kb-bob'] });
    await setSubjectKnowledge(T2, personSubject(A), { collectionIds: ['kb-elsewhere'] });
    expect(rows(await exportSubjectKnowledge(T, A), 'knowledgeBindings')).toEqual([expect.objectContaining({ collectionIds: ['kb-alice'] })]);

    await setTeamsDeliveryPref({ tenantId: T, userId: A, connectionId: 'conn-a', chatId: 'chat-alice' });
    await setTeamsDeliveryPref({ tenantId: T, userId: B, connectionId: 'conn-b', chatId: 'chat-bob' });
    await setTeamsDeliveryPref({ tenantId: T2, userId: A, connectionId: 'conn-x', chatId: 'chat-elsewhere' });
    expect(rows(await exportTeamsDeliverySubject(T, A), 'teamsApprovalDelivery')).toEqual([{ userId: A, chatId: 'chat-alice', connectionId: 'conn-a', createdAt: expect.any(String) }]);

    const all = JSON.stringify([await exportSubjectKnowledge(T, A), await exportTeamsDeliverySubject(T, A)]);
    expect(all).not.toMatch(/bob|elsewhere/);
  });

  it('7. review decisions: A\'s vote and the vote B cast for A, B masked; B\'s own absent', async () => {
    const { T, T2, A, B } = seed();
    const at = new Date().toISOString();
    await appendDecision({ gateId: uniq('appr:g1'), reviewerRef: A, tenantId: T, outcome: 'approved', reason: 'alice reason', decidedAt: at });
    await appendDecision({ gateId: uniq('appr:g2'), reviewerRef: A, actedBy: B, tenantId: T, outcome: 'rejected', decidedAt: at });
    await appendDecision({ gateId: uniq('appr:g3'), reviewerRef: B, tenantId: T, outcome: 'approved', reason: 'bob reason', decidedAt: at });
    await appendDecision({ gateId: uniq('appr:g4'), reviewerRef: A, tenantId: T2, outcome: 'approved', reason: 'elsewhere reason', decidedAt: at });
    await appendDecision({ gateId: uniq('appr:g5'), reviewerRef: A, outcome: 'approved', reason: 'legacy reason', decidedAt: at });
    const out = rows(await exportReviewDecisionsSubject(T, A), 'reviewDecisions');
    expect(out).toHaveLength(2);
    expect(out).toEqual(expect.arrayContaining([
      expect.objectContaining({ reviewerRef: A, outcome: 'approved', reason: 'alice reason' }),
      expect.objectContaining({ reviewerRef: A, actedBy: 'other-participant', outcome: 'rejected' }),
    ]));
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/bob|elsewhere|legacy/);
    expect(text).not.toContain(B);
  });

  it('8. proposals and CSM accounts: A\'s only', async () => {
    const { T, T2, A, B } = seed();
    await putProposal(proposal(T, 'prop-a', A));
    await putProposal(proposal(T, 'prop-b', B));
    await putProposal(proposal(T2, 'prop-x', A));
    const p = rows(await exportSubjectProposals(T, A), 'reviewableProposals');
    expect(p).toEqual([expect.objectContaining({ id: 'prop-a', title: 'prop-a title', principal: A })]);
    expect(JSON.stringify(p)).not.toMatch(/prop-b|prop-x|rationale|org content/);

    await createAccount({ tenantId: T, name: 'Acme', ownerUserId: A, arr: 1000 });
    await createAccount({ tenantId: T, name: 'Bobco', ownerUserId: B });
    await createAccount({ tenantId: T2, name: 'Elsewhere Inc', ownerUserId: A });
    const c = rows(await exportCsmSubject(T, A), 'csmAccountsOwned');
    expect(c).toEqual([expect.objectContaining({ name: 'Acme', ownerUserId: A })]);
    expect(JSON.stringify(c)).not.toMatch(/Bobco|Elsewhere|arr/);
    expect(JSON.stringify(c)).not.toContain(B);
  });

  it('9. share links: created by A and addressed to A\'s email (publisher masked); no token hash', async () => {
    const { T, T2, A, B } = seed();
    const aliceEmail = `${uniq('alice')}@example.test`;
    await createOrg({ tenantId: T, createdBy: A, name: 'Org', orgId: 'o-1', ownerSubject: A });
    await createMember({ tenantId: T, orgId: 'o-1', subject: B, displayName: 'bob', roles: ['editor'] });
    await createOrg({ tenantId: T2, createdBy: A, name: 'Org2', orgId: 'o-2', ownerSubject: A });
    const mine = await createEntry(T, 'o-1', A, { name: 'Alice entry', visibility: 'org', template: { kind: 'user', text: 'a' } });
    const bobs = await createEntry(T, 'o-1', B, { name: 'Bob entry', visibility: 'org', template: { kind: 'user', text: 'b' } });
    const elsewhere = await createEntry(T2, 'o-2', A, { name: 'Elsewhere entry', visibility: 'org', template: { kind: 'user', text: 'x' } });
    await createLink(T, 'o-1', A, { resourceType: 'prompt', resourceId: mine.entryId, label: 'alice-link', recipient: { email: 'someone@else.test' } });
    await createLink(T, 'o-1', B, { resourceType: 'prompt', resourceId: bobs.entryId, label: 'bob-to-alice', recipient: { email: aliceEmail } });
    await createLink(T, 'o-1', B, { resourceType: 'prompt', resourceId: bobs.entryId, label: 'bob-solo' });
    await createLink(T2, 'o-2', A, { resourceType: 'prompt', resourceId: elsewhere.entryId, label: 'elsewhere-link' });

    const created = rows(await exportSharingSubject(T, A), 'shareLinksCreated');
    expect(created).toEqual([expect.objectContaining({ resourceId: mine.entryId, label: 'alice-link', createdBy: A })]);
    expect(JSON.stringify(created)).not.toContain('someone@else.test');

    const received = rows(await exportSharingSubject(T, aliceEmail), 'shareLinksReceived');
    expect(received).toEqual([expect.objectContaining({ resourceId: bobs.entryId, recipient: { kind: 'email', email: aliceEmail }, createdBy: 'other-participant' })]);

    const text = JSON.stringify([await exportSharingSubject(T, A), await exportSharingSubject(T, aliceEmail)]);
    expect(text).not.toMatch(/bob-solo|elsewhere|tokenHash|recipientEmailHash|bob-to-alice/);
    expect(text).not.toContain(B);
  });

  it('10. registry: all twelve are registered and mirror their erasers', () => {
    const ids = registeredSubjectExporterIds();
    const pairs: Array<[string, string]> = [
      ['exportClientThreadSubject', 'eraseClientThreadSubject'],
      ['exportMemoryProposalsSubject', 'eraseMemoryProposals'],
      ['exportSuggestionSubject', 'eraseSuggestionSubject'],
      ['exportComputerUseSubject', 'eraseComputerUseSubject'],
      ['exportBuilderPairSubject', 'eraseBuilderPairSubject'],
      ['exportAgentDraftStashForSubject', 'eraseAgentDraftStashForSubject'],
      ['exportSubjectKnowledge', 'eraseSubjectKnowledge'],
      ['exportTeamsDeliverySubject', 'eraseTeamsDelivery'],
      ['exportReviewDecisionsSubject', 'eraseReviewDecisions'],
      ['exportSubjectProposals', 'eraseSubjectProposals'],
      ['exportCsmSubject', 'eraseCsmSubject'],
      ['exportSharingSubject', 'eraseSharingSubject'],
      ['exportSharingSubject', 'eraseSharingRecipientSubject'],
    ];
    const cov = subjectExportCoverage();
    for (const [exp, er] of pairs) {
      expect(ids, exp).toContain(exp);
      expect(cov.covered, er).toContain(er);
    }
  });
});
