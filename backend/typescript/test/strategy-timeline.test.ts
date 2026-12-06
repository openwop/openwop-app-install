/**
 * Timeline projection + scoring integrity (ADR 0234) — ROUTE coverage:
 *   - initiative date/dependsOn validation (bad date / dangling dep / self-dep)
 *   - GET /strategy/:id/timeline: initiatives + linked idea schedules with slip
 *     flags computed at read (overdue, dependencyLate)
 *   - GET score-history: the B4 trail + the "why ranked here" breakdown
 *   - PlanningSession.rationale set at create, PATCHable, '' clears
 *   - decision records (ADR 0233 §C8): documents-gated 409, the Document holds the
 *     decision text, and the strategy links it canonically
 *
 * Dates are pinned far in the past (2020) or far in the future (2099) because the
 * timeline reads the WALL clock (`timeline.ts` `todayIso`); a near-future date is a
 * date bomb (the 2030 `found` initiative went red under the +1 year clock shift).
 *
 * Sabotage (grade-tests w19, each witnessed red): each of the four initiative
 * validators, the `overdue` / `dependencyLate` computations, the idea-schedule join,
 * the portfolio route, `priorPriority` on the score row, the weighted breakdown,
 * session rationale create / patch / clear, the documents gate, the decision text
 * requirement, the version write and the canonical link.
 */
interface Item { id: string; kind: string; title: string; overdue?: boolean; dependencyLate?: string[]; source: { strategyId: string } }
interface Criterion { id: string }
interface BreakdownRow { weight: number; score: number; weighted: number }

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootPlanningApp, makeClient, enableToggle, type Client } from './planningHarness.js';
import type { HostErrorEnvelope } from '../src/types.js';
import type { Organization } from '../src/host/accessControlService.js';
import type { Strategy } from '../src/features/strategy/types.js';
import type { TimelineItem } from '../src/features/strategy/timeline.js';
import type { PriorityList, PlanningSession } from '../src/features/priority-matrix/types.js';
import type { RankedIdea } from '../src/features/priority-matrix/priorityMatrixService.js';
import type { VisibleScoreChange } from '../src/features/priority-matrix/scoreHistory.js';
import type { DocumentRecord, DocumentVersion } from '../src/features/documents/documentsService.js';

/** `GET …/ideas/:cardId/score-history` (priority-matrix routes). */
type ScoreHistoryRes = {
  history: VisibleScoreChange[];
  breakdown: Array<{ criterionId: string; name: string; weight: number; score?: number; weighted?: number }>;
  computedPriority?: number;
  rank?: number;
};

let BASE = '';
let closeApp: () => Promise<void>;
let n = 0;

beforeAll(async () => {
  const h = await bootPlanningApp(); BASE = h.base; closeApp = h.close;
  await enableToggle('strategy', 'on');
  await enableToggle('priority-matrix', 'on');
});
afterAll(async () => { await closeApp(); });

const client = (): Client => makeClient(() => BASE);

const S = '/host/openwop-app/strategy';
const PM = '/host/openwop-app/priority-matrix';

async function login(): Promise<{ c: ReturnType<typeof client>; orgId: string }> {
  const c = client();
  expect((await c.post('/host/openwop-app/test/login', { email: `tl-${Date.now()}-${n++}@acme.test`, tenantId: `org:tl-${Date.now()}-${n++}` })).status).toBe(201);
  const orgId = (await c.post<Organization>('/host/openwop-app/orgs', { name: 'Acme' })).body.orgId;
  return { c, orgId };
}

describe('initiative dates + dependencies (ADR 0234 §C6)', () => {
  it('validates dates and dependsOn membership', async () => {
    const { c, orgId } = await login();
    // Each line must fail for ITS rule, not "some 400" — the message names the rule.
    for (const [initiatives, rule] of [
      [[{ title: 'X', startDate: 'not-a-date' }], /YYYY-MM-DD/],
      [[{ title: 'X', startDate: '2099-02-01', endDate: '2099-01-01' }], /must not precede/],
      [[{ id: 'a', title: 'A', dependsOn: ['ghost'] }], /unknown initiative id: ghost/],
      [[{ id: 'a', title: 'A', dependsOn: ['a'] }], /cannot depend on itself/],
    ] as const) {
      const r = await c.post<HostErrorEnvelope>(S, { orgId, title: 'Bad', initiatives });
      expect(r.status, String(rule)).toBe(400);
      expect(r.body.error).toBe('validation_error');
      expect(r.body.message).toMatch(rule);
    }
  });

  it('projects the timeline with overdue + dependencyLate flags', async () => {
    const { c, orgId } = await login();
    const s = (await c.post<Strategy>(S, {
      orgId, title: 'Dated plan',
      initiatives: [
        { id: 'found', title: 'Foundation', startDate: '2020-01-01', endDate: '2099-06-30' },
        { id: 'launch', title: 'Launch', startDate: '2099-01-01', endDate: '2099-12-31', dependsOn: ['found'] },
        { id: 'past', title: 'Overdue thing', startDate: '2020-01-01', endDate: '2020-06-30' },
      ],
    })).body;
    expect(s.id, JSON.stringify(s)).toBeTruthy();

    const tl = await c.get<{ items: TimelineItem[] }>(`${S}/${s.id}/timeline`);
    expect(tl.status, JSON.stringify(tl.body)).toBe(200);
    const byId = new Map<string, Item>((tl.body.items as Item[]).map((i) => [i.id, i]));
    expect(byId.get('past')?.overdue).toBe(true);                   // ended 2020, not done
    expect(byId.get('launch')?.dependencyLate).toEqual(['found']);  // found ends after launch starts
    expect(byId.get('found')?.overdue).toBeUndefined();             // ends 2099

    // Linked idea schedules join the projection.
    const listId = (await c.post<PriorityList>(`${PM}/lists`, { orgId, name: 'Bets', presetId: 'weighted' })).body.id;
    await c.post(`${PM}/lists/${listId}/ideas`, { title: 'Dated idea' });
    const cardId = (await c.get<{ ideas: RankedIdea[] }>(`${PM}/lists/${listId}/ideas`)).body.ideas[0].card.id;
    await c.put(`${PM}/lists/${listId}/ideas/${cardId}/schedule`, { targetDate: '2099-03-01' });
    await c.put(`${S}/${s.id}/links`, { links: [{ kind: 'priority-idea', listId, cardId }] });
    const tl2 = await c.get<{ items: TimelineItem[] }>(`${S}/${s.id}/timeline`);
    expect((tl2.body.items as Item[]).some((i) => i.kind === 'idea-schedule' && i.title === 'Dated idea')).toBe(true);

    // The portfolio variant includes this strategy's items.
    const port = await c.get<{ items: TimelineItem[] }>(`${S}/timeline`);
    expect(port.status).toBe(200);
    expect((port.body.items as Item[]).some((i) => i.source.strategyId === s.id)).toBe(true);
  });
});

describe('score history + breakdown + session rationale (ADR 0234 §C7)', () => {
  it('returns the B4 trail with a per-criterion breakdown; rationale persists', async () => {
    const { c, orgId } = await login();
    const listId = (await c.post<PriorityList>(`${PM}/lists`, { orgId, name: 'Scored', presetId: 'weighted' })).body.id;
    await c.post(`${PM}/lists/${listId}/ideas`, { title: 'Scored idea' });
    const cardId = (await c.get<{ ideas: RankedIdea[] }>(`${PM}/lists/${listId}/ideas`)).body.ideas[0].card.id;

    // Score twice → two history rows with prior/new priorities.
    const criteria = ((await c.get<{ lists: PriorityList[] }>(`${PM}/lists`)).body.lists as Array<{ id: string; criteriaSet: { criteria: Criterion[] } }>)
      .find((l) => l.id === listId)!.criteriaSet.criteria;
    const scoresA: Record<string, number> = Object.fromEntries(criteria.map((cr) => [cr.id, 4]));
    const scoresB: Record<string, number> = Object.fromEntries(criteria.map((cr) => [cr.id, 8]));
    await c.put(`${PM}/lists/${listId}/ideas/${cardId}/scores`, { scores: scoresA });
    await c.put(`${PM}/lists/${listId}/ideas/${cardId}/scores`, { scores: scoresB });

    const hist = await c.get<ScoreHistoryRes>(`${PM}/lists/${listId}/ideas/${cardId}/score-history`);
    expect(hist.status, JSON.stringify(hist.body)).toBe(200);
    expect(hist.body.history).toHaveLength(2);
    expect(hist.body.history[1].priorPriority).toBe(hist.body.history[0].newPriority);
    // The "why ranked here" breakdown: every criterion carries weight + weighted component.
    expect(hist.body.breakdown).toHaveLength(criteria.length);
    for (const b of hist.body.breakdown as BreakdownRow[]) {
      expect(b.weight).toBeGreaterThan(0);
      expect(b.score).toBe(8);
      expect(b.weighted).toBe(8 * b.weight);
    }
    expect(hist.body.computedPriority).toBeGreaterThan(0);

    // Session rationale: set at create, PATCHable, '' clears.
    const session = (await c.post<PlanningSession>(`${PM}/lists/${listId}/sessions`, { mode: 'top-n', n: 1, rationale: 'Q3 focus: EU.' })).body;
    expect(session.rationale).toBe('Q3 focus: EU.');
    const patched = (await c.patch<PlanningSession>(`${PM}/lists/${listId}/sessions/${session.id}`, { rationale: 'Revised: EU + churn.' })).body;
    expect(patched.rationale).toBe('Revised: EU + churn.');
    const cleared = (await c.patch<PlanningSession>(`${PM}/lists/${listId}/sessions/${session.id}`, { rationale: '' })).body;
    expect(cleared.id).toBe(session.id);
    expect(cleared.rationale).toBeUndefined();
  });
});

describe('decision records (ADR 0233 §C8)', () => {
  it('requires documents; persists the record + canonical link when enabled', async () => {
    const { c, orgId } = await login();
    const s = (await c.post<Strategy>(S, { orgId, title: 'Decided plan' })).body;

    // documents OFF ⇒ honest 409 (the Document IS the record).
    await enableToggle('documents', 'off');
    expect((await c.post(`${S}/${s.id}/decisions`, { title: 'Pick EU', decision: 'We enter the EU in Q1.' })).status).toBe(409);

    // documents ON ⇒ the record persists and links canonically.
    await enableToggle('documents', 'on');
    try {
      const r = await c.post<{ documentId: string; strategy: Strategy }>(`${S}/${s.id}/decisions`, {
        title: 'Pick EU', decision: 'We enter the EU in Q1.',
        rationale: 'Largest under-served segment.', alternatives: 'APAC first (deferred).',
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.documentId).toBeTruthy();
      expect((r.body.strategy.links as Array<{ kind: string; documentId?: string }>).some((l) => l.kind === 'document' && l.documentId === r.body.documentId)).toBe(true);
      // The Document IS the record: it must hold the decision, not just exist.
      const doc = await c.get<DocumentRecord & { currentVersion: DocumentVersion | null }>(`/host/openwop-app/documents/orgs/${orgId}/documents/${r.body.documentId}`);
      expect(doc.status, JSON.stringify(doc.body)).toBe(200);
      expect(doc.body.kind).toBe('decision-record');
      expect(doc.body.currentVersion?.content).toContain('We enter the EU in Q1.');
      expect(doc.body.currentVersion?.content).toContain('Largest under-served segment.');
      expect((await c.post(`${S}/${s.id}/decisions`, { title: 'No decision text' })).status).toBe(400);
    } finally {
      await enableToggle('documents', 'off');
    }
  });
});
