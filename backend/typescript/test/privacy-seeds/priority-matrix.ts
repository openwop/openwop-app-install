/** ADR 1227 P2 — the priority-matrix stores. Every declared PII field here holds a
 *  user id (`createdBy`, a `voterWeights` key, `voterId`, `updatedBy`, `setBy`), so
 *  each namespace is covered by `subject` evidence: the row holds the subject's user
 *  id and the namespace's probe (the row's own id, or the idea's card id), the
 *  export returns that id, and after erasure the user id is gone (votes are
 *  deleted; the other rows are re-attributed to the erased-user marker).
 *
 *  Written through the feature's own collections (`__pmStoresForErasure`,
 *  `__federationStoreForErasure`), as `brand-rule-proposal.ts` does: the service
 *  paths provision a kanban board and cards first, and the eraser and exporter
 *  read these collections, not the board. The child rows carry no tenant id and
 *  are scoped through the list, so they all hang off the seeded list. */
import { __pmStoresForErasure } from '../../src/features/priority-matrix/priorityMatrixService.js';
import { __federationStoreForErasure } from '../../src/features/priority-matrix/federationService.js';
import type { CriteriaSet } from '../../src/host/weightedScoring.js';
import { subjectEvidence, type PrivacySeed } from './kit.js';

const NS = {
  list: 'priority-matrix:list',
  score: 'priority-matrix:score',
  vote: 'priority-matrix:vote',
  schedule: 'priority-matrix:schedule',
  session: 'priority-matrix:session',
  peer: 'priority-matrix:peer',
} as const;

const CRITERIA: CriteriaSet = { aggregation: 'weighted-sum', criteria: [{ id: 'impact', name: 'Impact', weight: 5, direction: 'benefit' }] };

/** The rows that carry their tenant: a list, a planning session and a federation
 *  peer. Seeded in both workspaces, so step 7 proves the other one is untouched. */
export const priorityMatrixSeed: PrivacySeed = {
  id: 'priority-matrix',
  owner: 'priority-matrix',
  covers: [NS.list, NS.session, NS.peer],
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const now = new Date().toISOString();
    const { lists, sessions } = __pmStoresForErasure();
    const listId = ctx.probe(NS.list);
    await lists.put({
      id: listId, tenantId, orgId, name: 'Roadmap', boardId: `board-${listId}`, criteriaSet: CRITERIA,
      votingMode: 'multi-voter', voteAggregation: 'mean', voterWeights: { [userId]: 2 },
      createdBy: userId, createdAt: now, updatedAt: now,
    });
    await sessions.put({
      id: ctx.probe(NS.session), listId, tenantId, name: 'Q1 planning', selection: { mode: 'top-n', n: 3, cardIds: [] },
      criteriaSnapshot: CRITERIA, agendaMarkdown: '# Agenda', createdBy: userId, createdAt: now,
    });
    await __federationStoreForErasure().put({ id: ctx.probe(NS.peer), tenantId, label: 'Sister app', baseUrl: 'https://peer.example.com', createdBy: userId, createdAt: now });
    return [NS.list, NS.session, NS.peer].map((ns) => subjectEvidence(ctx, ns));
  },
};

/** The child rows of one idea: a shared score, the subject's vote and a schedule.
 *  They carry NO tenant id (keyed `listId::cardId[::voterId]`); the eraser and the
 *  exporter scope them through the tenant's lists. Home workspace only: the
 *  harness places a row it cannot attribute in the home workspace (fail closed),
 *  so a copy in the other workspace would read as residue at home. Their
 *  cross-tenant scoping has its own case, `priority-matrix-honesty.test.ts`
 *  "does NOT touch another tenant's child rows". The parent list is written
 *  here too, so the seed stands alone. */
export const priorityMatrixIdeaSeed: PrivacySeed = {
  id: 'priority-matrix-idea',
  owner: 'priority-matrix',
  covers: [NS.score, NS.vote, NS.schedule],
  otherTenant: false,
  async run(ctx) {
    const { tenantId, orgId, userId } = ctx.subject;
    const now = new Date().toISOString();
    const { lists, scores, votes, schedules } = __pmStoresForErasure();
    const listId = `${ctx.probe(NS.list)}-ideas`;
    await lists.put({
      id: listId, tenantId, orgId, name: 'Ideas', boardId: `board-${listId}`, criteriaSet: CRITERIA,
      votingMode: 'multi-voter', voteAggregation: 'mean', createdBy: userId, createdAt: now, updatedAt: now,
    });
    await scores.put({ listId, cardId: ctx.probe(NS.score), scores: { impact: 7 }, computedPriority: 7, updatedBy: userId, updatedAt: now, source: 'human' });
    await votes.put({ listId, cardId: ctx.probe(NS.vote), voterId: userId, scores: { impact: 6 }, updatedAt: now, source: 'human' });
    await schedules.put({ listId, cardId: ctx.probe(NS.schedule), targetDate: '2027-03-31', setBy: userId, updatedAt: now });
    return [NS.score, NS.vote, NS.schedule].map((ns) => subjectEvidence(ctx, ns));
  },
};
