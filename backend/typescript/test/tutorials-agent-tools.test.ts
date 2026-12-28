/**
 * ADR 0488 P6 — the Tutor's read tools.
 *
 * What must hold is ACCESS behaviour, not formatting: a chat tool that reads app
 * state has to fail EMPTY without an acting user and must never widen what that
 * user can see. The house rule (CLAUDE.md § AI↔app exchange) is that such a tool
 * shares its route's access predicate — here both go through the same
 * `tutorialsService` + per-subject `progressStore` the HTTP routes use, so the
 * tests pin the SCOPE rather than re-asserting the service's own behaviour.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { BuiltinTool } from '../src/host/agentToolProvider.js';
import type { BundleScope } from '../src/host/inMemorySurfaces.js';
import type { TutorialView } from '../src/features/tutorials/tutorialsService.js';
import type { TutorialProgressRecord } from '../src/features/tutorials/progressStore.js';

const registered = vi.hoisted(() => new Map<string, BuiltinTool>());
vi.mock('../src/host/agentToolProvider.js', () => ({
  registerFeatureAgentTool: (t: BuiltinTool) => { registered.set(t.def.name, t); },
}));

const service = vi.hoisted(() => ({ listTutorials: vi.fn(), getTutorial: vi.fn(), tutorialPath: (id: string) => `/help/lessons/${id}` }));
vi.mock('../src/features/tutorials/tutorialsService.js', () => service);

const store = vi.hoisted(() => ({ listTutorialProgress: vi.fn() }));
vi.mock('../src/features/tutorials/progressStore.js', () => store);

// Core-shrink Wave 1 (ADR 1241 P5, W1d) — both tools now resolve the `tutorials`
// toggle. This harness boots no toggle registry, so the access read is stubbed:
// ON by default (every case below), OFF in the dedicated case at the end.
const access = vi.hoisted(() => ({ resolveFeatureAccess: vi.fn() }));
vi.mock('../src/host/agentToolKit.js', async (orig) => ({
  ...(await orig<typeof import('../src/host/agentToolKit.js')>()),
  resolveFeatureAccess: access.resolveFeatureAccess,
}));

const { registerTutorialsAgentTools, TUTORIALS_CATALOG_TOOL_ID, TUTORIALS_GET_TOOL_ID } =
  await import('../src/features/tutorials/agentTools.js');

const TENANT = 'tenant-1';
const ALICE = 'user:alice';

const TUT: TutorialView = {
  id: 'connect-your-ai', title: 'Connect Your AI', description: 'd', category: 'getting-started',
  hero: { title: 'h', subtitle: 's' }, seedVersion: '1.0.0', source: 'kernel',
  surfaces: ['/keys'],
  phases: [{ number: 1, title: 'P1', chainId: 'tutorial.connect-your-ai.phase-2', steps: [
    { id: '1.1', title: 'Step one', content: [], run: { chainId: 'x' } },
    { id: '1.2', title: 'Step two', content: [] },
  ] }],
};

const PROGRESS: TutorialProgressRecord = {
  key: 'tenant-1:user:alice:connect-your-ai', tenantId: TENANT, userId: ALICE,
  tutorialId: TUT.id, completedStepIds: ['1.1'], updatedAt: '2026-01-15T10:00:00.000Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  registered.clear();
  registerTutorialsAgentTools();
  service.listTutorials.mockResolvedValue({ tutorials: [TUT], degraded: false });
  service.getTutorial.mockResolvedValue(TUT);
  store.listTutorialProgress.mockResolvedValue([PROGRESS]);
  access.resolveFeatureAccess.mockResolvedValue({ enabled: true });
});

const call = (id: string, input: Record<string, unknown>, scope: BundleScope) => registered.get(id)!.run(input, scope);

describe('ADR 0488 P6 — registration + honesty of the tool contract', () => {
  it('registers exactly the two READ tools', () => {
    expect([...registered.keys()].sort()).toEqual([TUTORIALS_CATALOG_TOOL_ID, TUTORIALS_GET_TOOL_ID].sort());
  });

  it('both descriptions tell the model it CANNOT launch a walkthrough', () => {
    // The single most likely hallucination is the agent claiming it started a
    // tour. The tool description is where that gets pre-empted.
    for (const id of registered.keys()) {
      expect(registered.get(id)!.def.description.toLowerCase()).toMatch(/cannot (start|launch)|you cannot/);
    }
  });
});

describe('access scoping — fail EMPTY without an acting user', () => {
  it('the catalog returns nothing visible for an unattributed run', async () => {
    const out = JSON.parse((await call(TUTORIALS_CATALOG_TOOL_ID, {}, { tenantId: TENANT })).content);
    expect(out.tutorials).toEqual([]);
    expect(out.note).toMatch(/no acting user/);
    // …and it must not have read anything on that run.
    expect(service.listTutorials).not.toHaveBeenCalled();
  });

  it('the get tool returns null for an unattributed run', async () => {
    const out = JSON.parse((await call(TUTORIALS_GET_TOOL_ID, { tutorialId: TUT.id }, { tenantId: TENANT })).content);
    expect(out.tutorial).toBeNull();
    expect(out.note).toMatch(/no acting user/);
    expect(service.getTutorial).not.toHaveBeenCalled();
  });

  it('progress is read for the CALLER only — never a co-member', async () => {
    await call(TUTORIALS_CATALOG_TOOL_ID, {}, { tenantId: TENANT, actingUserId: ALICE });
    expect(store.listTutorialProgress).toHaveBeenCalledWith(TENANT, ALICE);
  });

  it('every read is scoped to the run tenant', async () => {
    await call(TUTORIALS_GET_TOOL_ID, { tutorialId: TUT.id }, { tenantId: TENANT, actingUserId: ALICE });
    expect(service.getTutorial).toHaveBeenCalledWith(TENANT, TUT.id);
    await call(TUTORIALS_CATALOG_TOOL_ID, {}, { tenantId: TENANT, actingUserId: ALICE });
    expect(service.listTutorials).toHaveBeenCalledWith(TENANT);
  });
});

describe('answers', () => {
  it('the catalog reports real progress against real totals', async () => {
    const out = JSON.parse((await call(TUTORIALS_CATALOG_TOOL_ID, {}, { tenantId: TENANT, actingUserId: ALICE })).content);
    expect(out.tutorials[0]).toMatchObject({ id: TUT.id, path: `/help/lessons/${TUT.id}`, totalSteps: 2, completedSteps: 1, surfaces: ['/keys'] });
  });

  it('a DEGRADED read is disclosed, not passed off as the workspace copy', async () => {
    service.listTutorials.mockResolvedValue({ tutorials: [TUT], degraded: true });
    const out = JSON.parse((await call(TUTORIALS_CATALOG_TOOL_ID, {}, { tenantId: TENANT, actingUserId: ALICE })).content);
    expect(out.note).toMatch(/shipped tutorials/);
    // Negative control: a healthy read carries no degraded note.
    service.listTutorials.mockResolvedValue({ tutorials: [TUT], degraded: false });
    const ok = JSON.parse((await call(TUTORIALS_CATALOG_TOOL_ID, {}, { tenantId: TENANT, actingUserId: ALICE })).content);
    expect(ok.note).toBeUndefined();
  });

  it('get marks completed steps and flags which have a runnable spine', async () => {
    const out = JSON.parse((await call(TUTORIALS_GET_TOOL_ID, { tutorialId: TUT.id }, { tenantId: TENANT, actingUserId: ALICE })).content);
    expect(out.tutorial.phases[0].chainId).toBe('tutorial.connect-your-ai.phase-2');
    expect(out.tutorial.phases[0].steps[0]).toMatchObject({ id: '1.1', completed: true, runnable: true });
    expect(out.tutorial.phases[0].steps[1]).toMatchObject({ id: '1.2', completed: false });
    expect(out.tutorial.phases[0].steps[1].runnable).toBeUndefined();
  });

  it('an unknown id points the model back at the catalog instead of guessing', async () => {
    service.getTutorial.mockResolvedValue(null);
    const out = JSON.parse((await call(TUTORIALS_GET_TOOL_ID, { tutorialId: 'nope' }, { tenantId: TENANT, actingUserId: ALICE })).content);
    expect(out.tutorial).toBeNull();
    expect(out.note).toContain(TUTORIALS_CATALOG_TOOL_ID);
  });

  it('a progress-store failure OMITS progress and says so — never fabricates zero', async () => {
    // TUT2-M1 — this test used to PIN the defect, name included: "degrades to
    // zero progress", asserting `completedSteps === 0`. Zero is a CLAIM about
    // the caller ("you have done nothing"), and the tool's own description
    // declares it authoritative: "it is the only way to know … how far they
    // got". A storage hiccup made the Tutor restart a user who was nearly done.
    store.listTutorialProgress.mockRejectedValue(new Error('store down'));
    const out = JSON.parse((await call(TUTORIALS_CATALOG_TOOL_ID, {}, { tenantId: TENANT, actingUserId: ALICE })).content);
    expect(out.tutorials.length, 'the catalog itself still answers — not a failed turn').toBeGreaterThan(0);
    expect(out.tutorials[0], 'no fabricated zero').not.toHaveProperty('completedSteps');
    expect(out.progressNote, 'and the model is told not to infer one').toMatch(/do not assume zero/i);
  });

  it('the detail tool omits per-step `completed` on the same failure', async () => {
    store.listTutorialProgress.mockRejectedValue(new Error('store down'));
    const out = JSON.parse((await call(TUTORIALS_GET_TOOL_ID, { tutorialId: TUT.id }, { tenantId: TENANT, actingUserId: ALICE })).content);
    expect(out.tutorial, 'the tutorial content still answers').toBeTruthy();
    for (const ph of out.tutorial.phases) for (const st of ph.steps) {
      expect(st, '`completed: false` on every step reads as a fresh start').not.toHaveProperty('completed');
    }
    expect(out.progressNote).toMatch(/do not assume zero/i);
  });

  it('a WORKING progress read still reports real numbers (the negative control)', async () => {
    // Without this, "omit on failure" would be satisfied by a tool that stopped
    // reporting progress entirely.
    const out = JSON.parse((await call(TUTORIALS_CATALOG_TOOL_ID, {}, { tenantId: TENANT, actingUserId: ALICE })).content);
    expect(out.tutorials[0].completedSteps).toBe(1);
    expect(out.progressNote).toBeUndefined();
  });
});

describe('core-shrink W1d — the tutorials toggle', () => {
  it('both tools ask the tutorials toggle with the run scope', async () => {
    const scope = { tenantId: TENANT, actingUserId: ALICE };
    await call(TUTORIALS_CATALOG_TOOL_ID, {}, scope);
    await call(TUTORIALS_GET_TOOL_ID, { tutorialId: TUT.id }, scope);
    expect(access.resolveFeatureAccess).toHaveBeenCalledTimes(2);
    for (const c of access.resolveFeatureAccess.mock.calls) expect(c).toEqual(['tutorials', scope]);
  });

  it('OFF: both tools refuse with feature_disabled and read nothing', async () => {
    access.resolveFeatureAccess.mockResolvedValue({ enabled: false });
    for (const [id, input] of [[TUTORIALS_CATALOG_TOOL_ID, {}], [TUTORIALS_GET_TOOL_ID, { tutorialId: TUT.id }]] as const) {
      const out = await call(id, input, { tenantId: TENANT, actingUserId: ALICE });
      expect(out.content).toContain('feature_disabled');
    }
    expect(service.listTutorials).not.toHaveBeenCalled();
    expect(service.getTutorial).not.toHaveBeenCalled();
    expect(store.listTutorialProgress).not.toHaveBeenCalled();
  });

  it('an unreadable toggle refuses too (fail closed, never a half-answer)', async () => {
    access.resolveFeatureAccess.mockResolvedValue(null);
    const out = await call(TUTORIALS_CATALOG_TOOL_ID, {}, { tenantId: TENANT, actingUserId: ALICE });
    expect(out.content).toContain('feature_disabled');
    expect(service.listTutorials).not.toHaveBeenCalled();
  });
});
