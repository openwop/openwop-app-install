/**
 * PM intake + evidence + merge + promotion (ADR 0232) — ROUTE harness:
 *   - intake overlay upsert + read; validation (bad sourceChannel/value → 400)
 *   - evidence add/list/remove; url scheme guard
 *   - merge: overlays union onto the canonical, duplicate marked + moved wont-do
 *   - promote-to-project (PM side) + promote-to-initiative (strategy side, with
 *     the canonical priority-idea link + intake promotedTo stamp + done lane)
 *
 * Sabotage map (wave 15, `w15g1-in-*`): sourceChannel / estimatedValue / url-scheme
 * validation, evidence delete, the merge union / evidence re-key / mergedInto mark /
 * wont-do move / self-merge refusal, BOTH ghost-card guards (canonical + duplicate),
 * the promote stamp, the initiative link / strategyId / move, the surface evidence read,
 * the STRAT-PM1 card-exists guard, the PMX-5 reference lanes (url, doc ref, submission
 * id) vs the scrubbed label, the PMX-2 move, the F1/F2 compensations, the F3 re-check.
 * Each turns its case red. The surface "no promote verb" rule is owned by the exact-verb
 * RATCHET in adr0842-priority-matrix-access.test.ts.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootPlanningApp, makeClient, enableToggle, type Client } from './planningHarness.js';
import { buildPriorityMatrixSurface } from '../src/features/priority-matrix/surface.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { addIdeaEvidence, listIdeaEvidence } from '../src/features/priority-matrix/intake.js';
import { getList } from '../src/features/priority-matrix/priorityMatrixService.js';
import type { IdeaIntake, IdeaEvidence } from '../src/features/priority-matrix/intake.js';
import type { PriorityList } from '../src/features/priority-matrix/types.js';
import type { Organization } from '../src/host/accessControlService.js';
import type { Project } from '../src/features/projects/projectsService.js';
import type { Strategy } from '../src/features/strategy/types.js';
import type { HostErrorEnvelope } from '../src/types.js';

/** The `GET …/ideas` row fields these cases read (the harness body is untyped JSON). */
type IdeaRow = { card: { id: string; title: string; columnId: string }; status: { columnId: string; terminal: boolean } };
type LinkRow = { kind: string; cardId?: string };
/** `GET …/ideas/:cardId/intake` — `intake` is null until an overlay is written. */
type IntakeRead = { intake: IdeaIntake | null; evidence: IdeaEvidence[] };
/** The same read once an overlay exists (the cases below assert it was written). */
type IntakeReadSet = { intake: IdeaIntake; evidence: IdeaEvidence[] };
/** The same read once the idea was promoted (`promotedTo` stamped). */
type IntakeReadPromoted = { intake: IdeaIntake & Required<Pick<IdeaIntake, 'promotedTo'>> };
/** `POST …/promote-to-project` (PM routes). */
type PromoteProjectRes = { projectId: string; cardId: string; moved: boolean; movedToColumnId?: string };
/** `POST /strategy/:id/initiatives/from-idea` (strategy routes). */
type PromoteInitiativeRes = { strategy: Strategy; initiativeId: string; moved: boolean; movedToColumnId?: string };

/** The surface contract returns `Record<string, unknown>`; the JSON round-trip
 *  narrows it to the test's expected shape without a type assertion. */
function as<T>(v: unknown): T { return JSON.parse(JSON.stringify(v)); }

let BASE = '';
let closeApp: () => Promise<void>;
let n = 0;

beforeAll(async () => {
  const h = await bootPlanningApp(); BASE = h.base; closeApp = h.close;
  await enableToggle('priority-matrix', 'on');
  await enableToggle('strategy', 'on');
});
afterAll(async () => { await closeApp(); });

const client = (): Client => makeClient(() => BASE);

const PM = '/host/openwop-app/priority-matrix';
const S = '/host/openwop-app/strategy';

async function setup(): Promise<{ c: ReturnType<typeof client>; orgId: string; tenantId: string; listId: string; cardA: string; cardB: string }> {
  const tenantId = `org:intake-${Date.now()}-${n++}`;
  const c = client();
  expect((await c.post('/host/openwop-app/test/login', { email: `in-${Date.now()}-${n++}@acme.test`, tenantId })).status).toBe(201);
  const orgId = (await c.post<Organization>('/host/openwop-app/orgs', { name: 'Acme' })).body.orgId;
  const listId = (await c.post<PriorityList>(`${PM}/lists`, { orgId, name: 'Bets', presetId: 'weighted' })).body.id;
  await c.post(`${PM}/lists/${encodeURIComponent(listId)}/ideas`, { title: 'Expand to EU', description: 'The EU push' });
  await c.post(`${PM}/lists/${encodeURIComponent(listId)}/ideas`, { title: 'EU expansion (dupe)' });
  const ideas: IdeaRow[] = (await c.get<{ ideas: IdeaRow[] }>(`${PM}/lists/${encodeURIComponent(listId)}/ideas`)).body.ideas;
  const cardA = ideas.find((r) => r.card.title === 'Expand to EU')!.card.id;
  const cardB = ideas.find((r) => r.card.title === 'EU expansion (dupe)')!.card.id;
  return { c, orgId, tenantId, listId, cardA, cardB };
}

describe('idea intake + evidence (ADR 0232)', () => {
  it('upserts intake, validates, and manages evidence links', async () => {
    const { c, listId, cardA } = await setup();
    const up = await c.patch<IdeaIntake>(`${PM}/lists/${listId}/ideas/${cardA}/intake`, { requester: 'dana@acme', sourceChannel: 'form', estimatedValue: 250000, estimatedValueUnit: 'USD' });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect(up.body.estimatedValue).toBe(250000);
    expect((await c.patch(`${PM}/lists/${listId}/ideas/${cardA}/intake`, { sourceChannel: 'carrier-pigeon' })).status).toBe(400);
    expect((await c.patch(`${PM}/lists/${listId}/ideas/${cardA}/intake`, { estimatedValue: 'lots' })).status).toBe(400);

    const ev = await c.post<IdeaEvidence>(`${PM}/lists/${listId}/ideas/${cardA}/evidence`, { kind: 'url', ref: 'https://example.com/research', label: 'Market study' });
    expect(ev.status, JSON.stringify(ev.body)).toBe(201);
    expect((await c.post(`${PM}/lists/${listId}/ideas/${cardA}/evidence`, { kind: 'url', ref: 'javascript:alert(1)' })).status).toBe(400);

    const read = await c.get<IntakeReadSet>(`${PM}/lists/${listId}/ideas/${cardA}/intake`);
    expect(read.body.intake.requester).toBe('dana@acme');
    expect(read.body.evidence).toHaveLength(1);

    expect((await c.del(`${PM}/lists/${listId}/ideas/${cardA}/evidence/${ev.body.evidenceId}`)).status).toBe(204);
    expect((await c.get<IntakeRead>(`${PM}/lists/${listId}/ideas/${cardA}/intake`)).body.evidence).toHaveLength(0);
  });

  it('merges a duplicate: overlays union, duplicate marked + moved to wont-do', async () => {
    const { c, listId, cardA, cardB } = await setup();
    await c.patch(`${PM}/lists/${listId}/ideas/${cardB}/intake`, { requester: 'lee@acme', notes: 'from the dupe' });
    await c.post(`${PM}/lists/${listId}/ideas/${cardB}/evidence`, { kind: 'url', ref: 'https://example.com/dupe-evidence' });

    const merged = await c.post(`${PM}/lists/${listId}/ideas/${cardA}/merge`, { duplicateCardId: cardB });
    expect(merged.status, JSON.stringify(merged.body)).toBe(200);
    expect((await c.post(`${PM}/lists/${listId}/ideas/${cardA}/merge`, { duplicateCardId: cardA })).status).toBe(400);

    const canonical = await c.get<IntakeReadSet>(`${PM}/lists/${listId}/ideas/${cardA}/intake`);
    expect(canonical.body.intake.requester).toBe('lee@acme'); // unioned from the dupe
    expect(canonical.body.evidence).toHaveLength(1);          // evidence moved over
    const dupe = await c.get<IntakeReadSet>(`${PM}/lists/${listId}/ideas/${cardB}/intake`);
    expect(dupe.body.intake.mergedInto).toBe(cardA);
    const ideas: IdeaRow[] = (await c.get<{ ideas: IdeaRow[] }>(`${PM}/lists/${listId}/ideas`)).body.ideas;
    expect(ideas.find((r) => r.card.id === cardB)?.card.columnId).toBe('wont-do');
  });

  it('rejects a merge whose canonical or duplicate card is not on the list — no ghost overlay written (grade-code F1)', async () => {
    const { c, listId, cardA, cardB } = await setup();
    // A bogus CANONICAL card id: must 404 BEFORE any write, not write a ghost
    // overlay + re-key evidence onto a non-existent idea.
    const ghost = await c.post(`${PM}/lists/${listId}/ideas/not-a-real-card/merge`, { duplicateCardId: cardB });
    expect(ghost.status, JSON.stringify(ghost.body)).toBe(404);
    // The ghost canonical must have NO intake overlay (the write was refused).
    expect((await c.get<IntakeRead>(`${PM}/lists/${listId}/ideas/not-a-real-card/intake`)).body.intake).toBeNull();
    // A bogus DUPLICATE id is rejected the same way.
    expect((await c.post(`${PM}/lists/${listId}/ideas/${cardA}/merge`, { duplicateCardId: 'nope' })).status).toBe(404);
    // …and wrote NOTHING: the route's own move-null 404 would mask a bypassed duplicate
    // guard, so read the rows that bypass would write (cardA has no intake in setup()).
    expect((await c.get<IntakeRead>(`${PM}/lists/${listId}/ideas/nope/intake`)).body.intake).toBeNull();
    expect((await c.get<IntakeRead>(`${PM}/lists/${listId}/ideas/${cardA}/intake`)).body.intake).toBeNull();
    // The real duplicate was never touched (still a live idea, not mergedInto).
    expect((await c.get<IntakeRead>(`${PM}/lists/${listId}/ideas/${cardB}/intake`)).body.intake).toBeNull();
  });
});

describe('promotion (ADR 0232 §5)', () => {
  it('promotes to a project (PM side): project created, intake stamped, card done', async () => {
    const { c, listId, cardA } = await setup();
    const r = await c.post<PromoteProjectRes>(`${PM}/lists/${listId}/ideas/${cardA}/promote-to-project`);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.projectId).toBeTruthy();
    const intake = await c.get<IntakeReadSet>(`${PM}/lists/${listId}/ideas/${cardA}/intake`);
    expect(intake.body.intake.promotedTo).toEqual({ kind: 'project', id: r.body.projectId });
    const proj = await c.get<Project>(`/host/openwop-app/projects/${r.body.projectId}`);
    expect(proj.status).toBe(200);
    expect(proj.body.name).toBe('Expand to EU');
  });

  it('promotes to an initiative (strategy side): initiative + link + stamp + done lane', async () => {
    const { c, orgId, listId, cardA } = await setup();
    const s = (await c.post<Strategy>(S, { orgId, title: 'Growth 2027', scope: 'org' })).body;
    const r = await c.post<PromoteInitiativeRes>(`${S}/${s.id}/initiatives/from-idea`, { listId, cardId: cardA });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.initiativeId).toBeTruthy();
    const initiatives: Array<{ title: string }> = r.body.strategy.initiatives;
    const links: LinkRow[] = r.body.strategy.links;
    expect(initiatives.map((i) => i.title)).toContain('Expand to EU');
    expect(links.some((l) => l.kind === 'priority-idea' && l.cardId === cardA)).toBe(true);
    const intake = await c.get<IntakeReadPromoted>(`${PM}/lists/${listId}/ideas/${cardA}/intake`);
    expect(intake.body.intake.promotedTo.kind).toBe('initiative');
    expect(intake.body.intake.promotedTo.strategyId).toBe(s.id);
    const ideas: IdeaRow[] = (await c.get<{ ideas: IdeaRow[] }>(`${PM}/lists/${listId}/ideas`)).body.ideas;
    expect(ideas.find((x) => x.card.id === cardA)?.card.columnId).toBe('done');
  });
});

describe('intake node verbs (ADR 0232 §7 / STRAT-PM1)', () => {
  it('get/update-intake + add-evidence run over the surface; a ghost card fails closed', async () => {
    const { tenantId, listId, cardA } = await setup();
    const surface = buildPriorityMatrixSurface({ tenantId });

    // update-intake writes the same content class as submit-idea (actor = run).
    const up = as<{ intake: { requester?: string; estimatedValue?: number } | null }>(
      await surface.updateIntake({ listId, cardId: cardA, patch: { requester: 'analyst', estimatedValue: 90000 }, actor: 'run:x' }));
    expect(up.intake?.requester).toBe('analyst');
    expect(up.intake?.estimatedValue).toBe(90000);

    const ev = as<{ evidence: { kind: string; ref: string } | null }>(
      await surface.addEvidence({ listId, cardId: cardA, kind: 'url', ref: 'https://example.com/research', label: 'study' }));
    expect(ev.evidence?.kind).toBe('url');

    const got = as<{ intake: { requester?: string } | null; evidence: unknown[] }>(
      await surface.getIntake({ listId, cardId: cardA }));
    expect(got.intake?.requester).toBe('analyst');
    expect(got.evidence).toHaveLength(1);

    // The architect ruling (NO promote verb on the surface) is pinned by the exact-verb
    // RATCHET in adr0842-priority-matrix-access.test.ts (w15g1-d1-ratchet).

    // code-review STRAT-PM1: the card-exists guard lives in the service, so a
    // run-driven write to a GHOST card fails closed (no orphaned overlay row).
    await expect(surface.updateIntake({ listId, cardId: 'ghost-card', patch: { requester: 'x' } }))
      .rejects.toMatchObject({ code: 'not_found' });
    await expect(surface.addEvidence({ listId, cardId: 'ghost-card', kind: 'url', ref: 'https://e.com' }))
      .rejects.toMatchObject({ code: 'not_found' });
  });
});

/**
 * PMX-5 (ADR 0590) — evidence REFS and the forms-bridge submission id are
 * REFERENCE lanes, not free text: they must never ride the secret-shaped scrub
 * (`cleanString` replaced any bare `[A-Za-z0-9_-]{40,}` run — e.g. every
 * Google Docs/Drive id segment — with `[REDACTED:secret-shaped]`, corrupting
 * the pointer forever while the POST returned 201). Free-TEXT fields (label,
 * notes, requester) keep the scrub — that boundary is pinned below.
 */
describe('PMX-5 — reference lanes survive verbatim; free-text lanes stay scrubbed', () => {
  const DOC_ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'; // 44-char drive-id shape

  it('a Google-Docs-style URL (≥40-char id segment) round-trips byte-identical', async () => {
    const { c, listId, cardA } = await setup();
    const ref = `https://docs.google.com/document/d/${DOC_ID}/edit`;
    const ev = await c.post<IdeaEvidence>(`${PM}/lists/${listId}/ideas/${cardA}/evidence`, { kind: 'url', ref });
    expect(ev.status, JSON.stringify(ev.body)).toBe(201);
    expect(ev.body.ref).toBe(ref);
    const read = await c.get<IntakeReadSet>(`${PM}/lists/${listId}/ideas/${cardA}/intake`);
    expect(read.body.evidence[0].ref).toBe(ref);
  });

  it('a document/kb evidence ref that is a long opaque id round-trips; a non-token ref is refused loudly', async () => {
    const { c, listId, cardA } = await setup();
    const docRef = `doc:${DOC_ID}`;
    const ev = await c.post<IdeaEvidence>(`${PM}/lists/${listId}/ideas/${cardA}/evidence`, { kind: 'document', ref: docRef });
    expect(ev.status, JSON.stringify(ev.body)).toBe(201);
    expect(ev.body.ref).toBe(docRef);
    // An id-lane value that is not token-shaped is a 400, never a silent mangle.
    expect((await c.post(`${PM}/lists/${listId}/ideas/${cardA}/evidence`, { kind: 'document', ref: 'doc id with spaces' })).status).toBe(400);
  });

  it('sourceSubmissionId (forms→intake provenance) round-trips through the intake patch', async () => {
    const { c, listId, cardA } = await setup();
    const sub = `sub:${DOC_ID}`;
    const up = await c.patch<IdeaIntake>(`${PM}/lists/${listId}/ideas/${cardA}/intake`, { sourceSubmissionId: sub });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect(up.body.sourceSubmissionId).toBe(sub);
    expect((await c.patch(`${PM}/lists/${listId}/ideas/${cardA}/intake`, { sourceSubmissionId: 'not a token!' })).status).toBe(400);
  });

  it('NEGATIVE CONTROL — free-text lanes (evidence label) still scrub a secret-shaped blob', async () => {
    const { c, listId, cardA } = await setup();
    const blob = 'A'.repeat(44); // secret-shaped: bare 40+-char run
    const ev = await c.post<IdeaEvidence>(`${PM}/lists/${listId}/ideas/${cardA}/evidence`, { kind: 'url', ref: 'https://example.com/x', label: `key ${blob} end` });
    expect(ev.status).toBe(201);
    expect(ev.body.label).toContain('[REDACTED:secret-shaped]');
    expect(ev.body.label).not.toContain(blob);
  });
});

/**
 * PMX-2 (ADR 0590) — the promote route resolves the completion lane BEFORE
 * minting, REPORTS the move outcome instead of swallowing a null move, and a
 * lost stamp race COMPENSATES the freshly-minted project (no orphan).
 */
describe('PMX-2 — promote reports its move + the double-promote window leaves no orphan project', () => {
  it('a promote lands the card in the resolved completion lane and says so', async () => {
    const { c, listId, cardA } = await setup();
    const res = await c.post<PromoteProjectRes>(`${PM}/lists/${listId}/ideas/${cardA}/promote-to-project`);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.moved).toBe(true);
    expect(res.body.movedToColumnId).toBe('done');
    const ideas: IdeaRow[] = (await c.get<{ ideas: IdeaRow[] }>(`${PM}/lists/${listId}/ideas`)).body.ideas;
    const idea = ideas.find((r) => r.card.id === cardA);
    expect(idea?.status.columnId).toBe('done');
    expect(idea?.status.terminal).toBe(true);
  });
  // The former "two CONCURRENT promotes" case was cut (wave 15): memory:// never
  // interleaves the two handlers, so it stayed green with assertNotPromoted removed, with
  // markPromoted's CAS bypassed and with the compensation removed (w15g1-in-pmx2-assertnot,
  // -in-markpromoted-cas, -in-f1-comp). Its parts are owned by priority-matrix-honesty
  // ("two concurrent stamps: one resolves, one 409s"; "refuses a SECOND, different
  // promotion") and the deterministic F1 case below.
});

/**
 * F1 + F2 (ADR 0590 correction note) — DETERMINISTIC compensation witnesses.
 *
 * The first "two concurrent promotes" witness was VACUOUS for the compensation
 * block: under memory:// storage the two route handlers never interleave
 * mid-request, so the loser 409s at `assertNotPromoted` BEFORE minting and the
 * one-project assertion held with the compensation deleted (sabotage-proved by
 * the adversarial review). These witnesses force the exact failure the
 * compensation exists for: `markPromoted`'s CAS loses (twice → the ADR 0590
 * double-CAS-loss 409) AFTER the target was minted, via a prototype spy that
 * fails the swap only for rows carrying `promotedTo`.
 */
describe('F1/F2 — a lost promote stamp AFTER minting compensates the target (deterministic)', () => {
  const failPromoteStamp = async (): Promise<{ restore: () => void }> => {
    const original = DurableCollection.prototype.compareAndSwap;
    const spy = vi.spyOn(DurableCollection.prototype, 'compareAndSwap').mockImplementation(
      async function (this: DurableCollection<unknown>, expected: unknown, next: unknown) {
        if (next !== null && typeof next === 'object' && 'promotedTo' in next) return false;
        return original.call(this, expected, next);
      },
    );
    return { restore: () => spy.mockRestore() };
  };

  it('PM route: the freshly-minted PROJECT is deleted, the 409 surfaces, the idea stays unstamped', async () => {
    const { c, orgId, listId, cardA } = await setup();
    const before = (await c.get<{ projects: unknown[] }>(`/host/openwop-app/projects?orgId=${encodeURIComponent(orgId)}`)).body.projects.length;
    const { restore } = await failPromoteStamp();
    try {
      const r = await c.post<HostErrorEnvelope>(`${PM}/lists/${listId}/ideas/${cardA}/promote-to-project`);
      expect(r.status, JSON.stringify(r.body)).toBe(409);
    } finally { restore(); }
    const after = (await c.get<{ projects: unknown[] }>(`/host/openwop-app/projects?orgId=${encodeURIComponent(orgId)}`)).body.projects.length;
    expect(after - before, 'the minted project must be compensated away').toBe(0);
    expect((await c.get<IntakeRead>(`${PM}/lists/${listId}/ideas/${cardA}/intake`)).body.intake?.promotedTo).toBeUndefined();
    // Recovery: with the fault gone the same promote succeeds.
    expect((await c.post(`${PM}/lists/${listId}/ideas/${cardA}/promote-to-project`)).status).toBe(201);
  });

  it('STRATEGY route (the F2 sibling): the initiative AND the link are compensated, the cap slot is returned', async () => {
    const { c, orgId, listId, cardA } = await setup();
    const s = (await c.post<Strategy>(S, { orgId, title: 'Growth 2027', scope: 'org' })).body;
    const { restore } = await failPromoteStamp();
    try {
      const r = await c.post(`${S}/${s.id}/initiatives/from-idea`, { listId, cardId: cardA });
      expect(r.status, JSON.stringify(r.body)).toBe(409);
    } finally { restore(); }
    const after = (await c.get<Strategy>(`${S}/${s.id}`)).body;
    expect(after.initiatives, 'the minted initiative must be compensated away').toHaveLength(0);
    const afterLinks: LinkRow[] = after.links;
    expect(afterLinks.some((l) => l.kind === 'priority-idea' && l.cardId === cardA), 'the link must be compensated away').toBe(false);
    expect((await c.get<IntakeRead>(`${PM}/lists/${listId}/ideas/${cardA}/intake`)).body.intake?.promotedTo).toBeUndefined();
    // Recovery: the cap slot came back — the same promote now succeeds and reports its move.
    const ok = await c.post<PromoteInitiativeRes>(`${S}/${s.id}/initiatives/from-idea`, { listId, cardId: cardA });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.moved).toBe(true);
    expect(ok.body.movedToColumnId).toBe('done');
  });
});

/**
 * F3 (ADR 0590 correction note) — the enumerate-the-class sweep found FIVE
 * pre-check-then-create cap sites (addPeer, createList, submitIdea, cloneIdea,
 * addIdeaEvidence); the review's probe drove cloneIdea to 1001/1000. All five
 * now carry the fail-closed post-write re-check. The mechanism is witnessed
 * end-to-end here at the EVIDENCE lane (cap 50 — the one cheap enough to seed
 * to its boundary); the clone lane shares the identical guard shape.
 */
describe('F3 — concurrent evidence adds cannot exceed the per-idea cap', () => {
  it('at cap−1, two concurrent adds never exceed 50 and converge to exactly the cap', async () => {
    const { tenantId, listId, cardA } = await setup();
    const list = await getList(tenantId, listId);
    const add = (i: number) => addIdeaEvidence({
      tenantId, orgId: list!.orgId, listId, cardId: cardA, actor: 'u-cap',
      kind: 'url', ref: `https://ev.example.test/${i}`,
    });
    for (let i = 0; i < 49; i++) await add(i);
    const results = await Promise.all([
      add(100).then(() => 'ok' as const, () => 'refused' as const),
      add(101).then(() => 'ok' as const, () => 'refused' as const),
    ]);
    expect(results).toContain('refused');
    expect((await listIdeaEvidence(listId, cardA)).length).toBeLessThanOrEqual(50);
    await add(102).catch(() => undefined);
    expect((await listIdeaEvidence(listId, cardA)).length).toBe(50);
  });
});
