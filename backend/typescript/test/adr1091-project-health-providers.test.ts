/**
 * ADR 1091 — project health providers. The route returns the charter's own
 * value (the override) and the first provider's computed reading, behind the
 * project's read gate. A throwing provider and an invalid reading are skipped
 * and named in `failed`; a provider with no reading defers to the next; a
 * private project's non-member gets the uniform 404.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootPlanningApp, makeClient, enableToggle, type Client } from './planningHarness.js';
import { createProject, setProjectVisibility, updateProject } from '../src/features/projects/projectsService.js';
import { PROVIDER_TIMEOUT_MS, registerProjectHealthProvider, resolveComputedProjectHealth, __resetProjectHealthProviders } from '../src/host/projectHealthProviders.js';
import { PROVIDER_TIMEOUT_MS as PHASE_PROVIDER_TIMEOUT_MS, registerProjectPhaseProvider, resolveProjectPhase, __resetProjectPhaseProviders } from '../src/host/projectPhaseProviders.js';
import type { PortfolioPage } from '../src/features/projects/portfolio.js';

const H = '/host/openwop-app';
let BASE = '';
let closeApp: () => Promise<void>;
let n = 0;
beforeAll(async () => {
  const h = await bootPlanningApp(); BASE = h.base; closeApp = h.close;
  await enableToggle('projects', 'on').catch(() => undefined);
});
afterAll(async () => { __resetProjectHealthProviders(); await closeApp(); });
beforeEach(() => { __resetProjectHealthProviders(); });

async function firm(): Promise<{ tenantId: string; owner: Client; ownerId: string; orgId: string; viewer: Client }> {
  const tenantId = `org:h1091-${Date.now()}-${n++}`;
  const owner = makeClient(() => BASE);
  const ownerId = (await owner.post<{ user: { userId: string } }>(`${H}/test/login`, { email: `o-${Date.now()}-${n++}@acme.test`, tenantId })).body.user.userId;
  const orgId = (await owner.post<{ orgId: string }>(`${H}/orgs`, { name: 'Studio' })).body.orgId;
  const viewer = makeClient(() => BASE);
  const viewerId = (await viewer.post<{ user: { userId: string } }>(`${H}/test/login`, { email: `v-${Date.now()}-${n++}@acme.test`, tenantId })).body.user.userId;
  await owner.post(`${H}/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'Vic', subject: viewerId, roles: ['viewer'] });
  return { tenantId, owner, ownerId, orgId, viewer };
}
const reading = (level: string, reason = 'Two decisions are late.') => ({ level, reason, source: 'Test records', asOf: '2027-01-25' }) as never;

describe('ADR 1091 — project health providers', () => {
  it('returns the manual value and the first provider reading; skips failures', async () => {
    const f = await firm();
    const p = await createProject(f.tenantId, f.orgId, { name: 'Atlas' }, f.ownerId);
    await updateProject(f.tenantId, p.id, { charter: { health: 'on-track' } });
    registerProjectHealthProvider('none', async () => undefined);
    registerProjectHealthProvider('throws', async () => { throw new Error('boom'); });
    registerProjectHealthProvider('invalid', async () => ({ level: 'great', reason: '', source: 'x', asOf: 'today' }) as never);
    registerProjectHealthProvider('real', async ({ project }) => (project.id === p.id ? reading('at-risk') : undefined));
    registerProjectHealthProvider('later', async () => reading('off-track'));
    registerProjectHealthProvider('real', async () => reading('off-track')); // idempotent by id: ignored
    const r = await f.owner.get(`${H}/projects/${encodeURIComponent(p.id)}/health`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ manual: 'on-track', computed: { level: 'at-risk', reason: 'Two decisions are late.', source: 'Test records', providerId: 'real' }, failed: ['throws', 'invalid'] });
    // The single-project read carries it too, so the page needs no second request.
    expect((await f.owner.get<{ computedHealth?: unknown }>(`${H}/projects/${encodeURIComponent(p.id)}`)).body.computedHealth).toMatchObject({ level: 'at-risk', providerId: 'real' });
  });

  it('no providers: computed is null; a private project hides from a non-member', async () => {
    const f = await firm();
    const p = await createProject(f.tenantId, f.orgId, { name: 'Atlas' }, f.ownerId);
    const r = await f.viewer.get(`${H}/projects/${encodeURIComponent(p.id)}/health`);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ manual: null, computed: null, failed: [] });
    await setProjectVisibility(f.tenantId, p.id, 'private');
    expect((await f.viewer.get(`${H}/projects/${encodeURIComponent(p.id)}/health`)).status).toBe(404);
    expect((await f.viewer.get(`${H}/projects/no-such/health`)).status).toBe(404);
  });

  it('a hung provider times out and the next one answers', async () => {
    vi.useFakeTimers();
    try {
      registerProjectHealthProvider('hung', () => new Promise(() => undefined));
      registerProjectHealthProvider('next', async () => reading('on-track', 'All clear.'));
      const pending = resolveComputedProjectHealth({ tenantId: 't', project: { id: 'p' } as never, callerUserId: 'u' });
      await vi.advanceTimersByTimeAsync(PROVIDER_TIMEOUT_MS + 1);
      const out = await pending;
      expect(out.failed).toEqual(['hung']);
      expect(out.computed).toMatchObject({ providerId: 'next', level: 'on-track' });
    } finally { vi.useRealTimers(); }
  });

  // #6091 — a provider that read "no caller" as "the system" handed a project's
  // health to whoever reached the path. The host now asks no provider at all.
  it('#6091: no caller and no system flag consults no provider, for health and for phase', async () => {
    const asked: string[] = [];
    registerProjectHealthProvider('trusting', async (r) => { asked.push(`health:${r.callerUserId ?? (r.system ? 'system' : 'nobody')}`); return reading('off-track'); });
    registerProjectPhaseProvider('trusting', async (r) => { asked.push(`phase:${r.callerUserId ?? (r.system ? 'system' : 'nobody')}`); return { phase: { id: 'design', label: 'Design', order: 2 } }; });
    try {
      const project = { id: 'p' } as never;
      expect(await resolveComputedProjectHealth({ tenantId: 't', project })).toEqual({ failed: [] });
      expect(await resolveComputedProjectHealth({ tenantId: 't', project, callerUserId: '' })).toEqual({ failed: [] });
      expect(await resolveProjectPhase({ tenantId: 't', project })).toEqual({ failed: [] });
      expect(asked).toEqual([]);
      expect((await resolveComputedProjectHealth({ tenantId: 't', project, callerUserId: 'u1' })).computed).toMatchObject({ level: 'off-track' });
      expect((await resolveComputedProjectHealth({ tenantId: 't', project, system: true })).computed).toMatchObject({ level: 'off-track' });
      expect((await resolveProjectPhase({ tenantId: 't', project, system: true })).reading).toMatchObject({ providerId: 'trusting' });
      expect(asked).toEqual(['health:u1', 'health:system', 'phase:system']);
    } finally { __resetProjectPhaseProviders(); }
  });

  it('trims and bounds a reason', async () => {
    registerProjectHealthProvider('long', async () => reading('at-risk', `  ${'x'.repeat(900)}  `));
    const out = await resolveComputedProjectHealth({ tenantId: 't', project: { id: 'p' } as never, callerUserId: 'u' });
    expect(out.computed!.reason.length).toBe(500);
  });
});

// ── Folded from adr1271-project-phase-providers.test.ts (test-file cap) ──
describe('adr1271-project-phase-providers', () => {
/**
 * ADR 1271 — project phase providers. The first provider with a reading wins;
 * one that throws, runs over its 2-second budget or returns an invalid reading
 * is skipped and named in `failed`; ids are idempotent. Portfolio rows carry
 * the phase, the subtitle and the next step, and a provider's next step
 * replaces the next milestone; with no provider the row's next step is the
 * milestone and no phase appears.
 */

const H = '/host/openwop-app';
const req = { tenantId: 't', project: { id: 'p' } as never, callerUserId: 'u' };
const design = { phase: { id: 'design', label: 'Design', order: 2 } };

beforeEach(() => { __resetProjectPhaseProviders(); __resetProjectHealthProviders(); });

describe('ADR 1271 — the phase registry', () => {
  it('first reading wins; throwing and invalid providers are skipped and named; ids are idempotent', async () => {
    registerProjectPhaseProvider('none', async () => undefined);
    registerProjectPhaseProvider('throws', async () => { throw new Error('boom'); });
    registerProjectPhaseProvider('no-label', async () => ({ phase: { id: 'x', label: '  ', order: 1 } }));
    registerProjectPhaseProvider('bad-order', async () => ({ phase: { id: 'x', label: 'X', order: Number.NaN } }));
    registerProjectPhaseProvider('bad-due', async () => ({ ...design, next: { text: 'Call', dueDate: 'soon' } }));
    registerProjectPhaseProvider('real', async () => ({ ...design, subtitle: '  Hale family  ', next: { text: ' Send the plan ', dueDate: '2027-03-01' } }));
    registerProjectPhaseProvider('later', async () => ({ phase: { id: 'build', label: 'Build', order: 3 } }));
    registerProjectPhaseProvider('real', async () => ({ phase: { id: 'ignored', label: 'Ignored', order: 9 } }));
    const out = await resolveProjectPhase(req);
    expect(out.failed).toEqual(['throws', 'no-label', 'bad-order', 'bad-due']);
    expect(out.reading).toEqual({ phase: { id: 'design', label: 'Design', order: 2 }, subtitle: 'Hale family', next: { text: 'Send the plan', dueDate: '2027-03-01' }, providerId: 'real' });
  });

  it('a blank subtitle is dropped and a long one is bounded', async () => {
    registerProjectPhaseProvider('blank', async () => ({ ...design, subtitle: '   ' }));
    expect((await resolveProjectPhase(req)).reading).toEqual({ ...design, providerId: 'blank' });
    __resetProjectPhaseProviders();
    registerProjectPhaseProvider('long', async () => ({ ...design, subtitle: 'x'.repeat(500) }));
    expect((await resolveProjectPhase(req)).reading!.subtitle!.length).toBe(200);
  });

  it('a hung provider times out and the next one answers', async () => {
    vi.useFakeTimers();
    try {
      registerProjectPhaseProvider('hung', () => new Promise(() => undefined));
      registerProjectPhaseProvider('next', async () => design);
      const pending = resolveProjectPhase(req);
      await vi.advanceTimersByTimeAsync(PHASE_PROVIDER_TIMEOUT_MS + 1);
      const out = await pending;
      expect(out.failed).toEqual(['hung']);
      expect(out.reading).toMatchObject({ providerId: 'next', phase: { id: 'design' } });
    } finally { vi.useRealTimers(); }
  });
});

describe('ADR 1271 — portfolio rows', () => {
  let BASE = '';
  let closeApp: () => Promise<void>;
  beforeAll(async () => { const h = await bootPlanningApp(); BASE = h.base; closeApp = h.close; await enableToggle('projects', 'on').catch(() => undefined); });
  afterAll(async () => { __resetProjectPhaseProviders(); await closeApp(); });

  it('carry phase, subtitle and next; a provider next replaces the milestone', async () => {
    const tenantId = `org:p1271-${Date.now()}`;
    const owner = makeClient(() => BASE);
    const ownerId = (await owner.post<{ user: { userId: string } }>(`${H}/test/login`, { email: `o-${Date.now()}@acme.test`, tenantId })).body.user.userId;
    const orgId = (await owner.post<{ orgId: string }>(`${H}/orgs`, { name: 'Studio' })).body.orgId;
    const a = await createProject(tenantId, orgId, { name: 'Alpha' }, ownerId);
    const b = await createProject(tenantId, orgId, { name: 'Bravo' }, ownerId);
    const milestones = [{ id: 'm1', title: 'Walkthrough', dueDate: '2027-02-01', done: false }];
    await updateProject(tenantId, a.id, { charter: { goal: 'Kitchen refresh', milestones } });
    await updateProject(tenantId, b.id, { charter: { milestones } });
    const url = `${H}/projects/portfolio?orgId=${encodeURIComponent(orgId)}`;

    // No provider: no phase, and the next step is the milestone.
    const plain = (await owner.get<PortfolioPage>(url)).body.rows;
    expect(plain[0]!.phase).toBeUndefined();
    expect(plain[0]).toMatchObject({ goal: 'Kitchen refresh', next: { text: 'Walkthrough', dueDate: '2027-02-01' } });

    registerProjectPhaseProvider('stages', async ({ project }) => (project.id === a.id
      ? { ...design, subtitle: 'Hale family', next: { text: 'Present the concept' } }
      : { phase: { id: 'build', label: 'Build', order: 3 } }));
    const rows = (await owner.get<PortfolioPage>(url)).body.rows;
    expect(rows[0]).toMatchObject({ id: a.id, phase: { id: 'design', label: 'Design', order: 2, providerId: 'stages' }, subtitle: 'Hale family', next: { text: 'Present the concept' }, nextMilestone: { title: 'Walkthrough' } });
    expect(rows[1]).toMatchObject({ id: b.id, phase: { id: 'build' }, next: { text: 'Walkthrough', dueDate: '2027-02-01' } });
    expect(rows[1]!.subtitle).toBeUndefined();
  });
});
});
