/**
 * Campaign Studio CRV-02 — a visual brief is approved with at least two creative
 * directions, each with a reason.
 *  - Zero or one direction, or a direction with no reason, is an ERROR issue on the
 *    brief and REFUSES approval (409 validation_error naming what is missing). The
 *    brief stays in review, unchanged.
 *  - Exactly two reasoned directions approve. Drafting and sending to review are
 *    not blocked: only approval is.
 *
 * Sabotage witness (creativeBriefsService.ts `validateBriefContent`): `< 1` in place
 * of `< MIN_DIRECTIONS` reds the one-direction cases; dropping the reason check reds
 * the missing-reason cases; grading either as a warning reds every refusal.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { OpenwopError } from '../src/types.js';
import { createBrief, getBrief, transitionBrief, updateBrief, validateBriefContent, MIN_DIRECTIONS, __clearCreativeBriefs } from '../src/features/creative-briefs/creativeBriefsService.js';
import { TWO_DIRECTIONS } from './creativeBriefFixture.js';

const T = 'org:crv02'; const ORG = 'org-1'; const ACTOR = 'user:author';
let storage: Awaited<ReturnType<typeof openStorage>>;
beforeAll(async () => { storage = await openStorage('memory://'); initHostExtPersistence(storage); });
afterAll(async () => { await storage.close(); });
beforeEach(async () => { await __clearCreativeBriefs(); });

const BASE = { title: 'Hero shot', sceneDescription: 'A bright warehouse at dawn.', messagingIntent: 'Faster picking', platformSpec: { platform: 'meta' } };
const directionIssues = (directions: Array<{ label: string; rationale?: string }>) =>
  validateBriefContent({ ...BASE, directions }).filter((i) => i.field === 'directions');
async function inReview(directions: unknown): Promise<string> {
  const b = await createBrief(T, ORG, ACTOR, { ...BASE, directions });
  expect((await transitionBrief(T, ORG, b.briefId, ACTOR, 'review')).status).toBe('review'); // review is never blocked
  return b.briefId;
}
async function approveRefusal(briefId: string): Promise<{ code: string; status: number; message: string }> {
  try { await transitionBrief(T, ORG, briefId, 'user:approver', 'approved'); } catch (e) {
    if (e instanceof OpenwopError) return { code: e.code, status: e.httpStatus, message: e.message };
    throw e;
  }
  throw new Error('expected approval to be refused, and it succeeded');
}

describe('CRV-02 — the issues a brief reports', () => {
  it('the minimum is two', () => { expect(MIN_DIRECTIONS).toBe(2); });

  it('no directions and one direction are each one blocking issue, naming the count', () => {
    expect(directionIssues([])).toEqual([{ field: 'directions', severity: 'error', message: 'At least 2 creative directions are required (this brief has 0).' }]);
    expect(directionIssues([TWO_DIRECTIONS[0]])).toEqual([{ field: 'directions', severity: 'error', message: 'At least 2 creative directions are required (this brief has 1).' }]);
  });

  it('a direction with no reason, or a blank one, is a blocking issue that names it', () => {
    expect(directionIssues([TWO_DIRECTIONS[0], { label: 'Before and after' }, { label: 'Night shift', rationale: '   ' }])).toEqual([
      { field: 'directions', severity: 'error', message: 'Every creative direction needs a reason. Missing for: "Before and after", "Night shift".' },
    ]);
  });

  it('one direction with no reason reports both', () => {
    expect(directionIssues([{ label: 'Only one' }]).map((i) => i.message)).toEqual([
      'At least 2 creative directions are required (this brief has 1).',
      'Every creative direction needs a reason. Missing for: "Only one".',
    ]);
  });

  it('two or three reasoned directions report nothing', () => {
    expect(directionIssues([...TWO_DIRECTIONS])).toEqual([]);
    expect(directionIssues([...TWO_DIRECTIONS, { label: 'Night shift', rationale: 'Shows it never stops.' }])).toEqual([]);
  });
});

describe('CRV-02 — approval', () => {
  it.each([
    ['no directions', [], 'At least 2 creative directions are required (this brief has 0).'],
    ['one direction', [TWO_DIRECTIONS[0]], 'At least 2 creative directions are required (this brief has 1).'],
    ['two directions, one with no reason', [TWO_DIRECTIONS[0], { label: 'Before and after' }], 'Every creative direction needs a reason. Missing for: "Before and after".'],
  ])('is refused with %s, and the brief stays in review unchanged', async (_name, directions, message) => {
    const id = await inReview(directions);
    const before = await getBrief(T, ORG, id);
    expect(await approveRefusal(id)).toEqual({ code: 'validation_error', status: 409, message: `Cannot approve: 1 blocking issue(s) — ${message}` });
    expect(await getBrief(T, ORG, id)).toEqual(before);
    expect(before!.status).toBe('review');
  });

  it('succeeds with exactly two reasoned directions', async () => {
    const id = await inReview(TWO_DIRECTIONS);
    expect((await transitionBrief(T, ORG, id, 'user:approver', 'approved')).status).toBe('approved');
  });

  it('a refused brief approves once the missing reason is added', async () => {
    const id = await inReview([TWO_DIRECTIONS[0], { label: 'Before and after' }]);
    expect((await approveRefusal(id)).status).toBe(409);
    await updateBrief(T, ORG, id, ACTOR, { directions: TWO_DIRECTIONS });
    expect((await transitionBrief(T, ORG, id, 'user:approver', 'approved')).status).toBe('approved');
  });
});
