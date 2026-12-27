/**
 * Campaign Studio FUN-06 — the funnel page names the routing mistakes of the funnel
 * as saved, before anyone presses Publish:
 *  1. a step that cannot be reached and a loop with no way out are listed by
 *     position and name, under "fix before publishing";
 *  2. a rule that is never used alone is a warning that says publishing still works;
 *  3. a funnel with no problems, and an archived one, show nothing;
 *  4. the publish refusal (`funnel_structure`) reads as a sentence in the reader's
 *     language that sends them to the funnel.
 *
 * Sabotage-witnessed: removing the notice from `FunnelDetailPage` reds 1 and 2;
 * dropping the `archived` guard reds 3; dropping the `funnel_structure` mapping reds 4.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { TFunction } from 'i18next';
import type * as FC from '../funnelsClient.js';
import type { Funnel, FunnelStats } from '../funnelsClient.js';
import type * as CC from '../../cms/cmsClient.js';
import type { Page } from '../../cms/cmsClient.js';

const access = vi.hoisted(() => ({ useFeatureAccess: vi.fn() }));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: access.useFeatureAccess }));
vi.mock('../../../client/accessClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, getEffectiveAccess: vi.fn(async () => ({ roles: ['member'], scopes: ['workspace:read', 'workspace:write'], basis: 'member' as const })) };
});
vi.mock('../../../ui/toast.js', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const EMPTY_STATS: FunnelStats = { funnelId: 'f1', steps: [], days: [], eventWindow: 30, rebuiltAt: null };
const api = vi.hoisted(() => ({
  listOrgs: vi.fn<typeof FC.listOrgs>(),
  getFunnel: vi.fn<typeof FC.getFunnel>(),
  getFunnelStats: vi.fn<typeof FC.getFunnelStats>(),
}));
vi.mock('../funnelsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});
const cms = vi.hoisted(() => ({ listPages: vi.fn<typeof CC.listPages>() }));
vi.mock('../../cms/cmsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...cms };
});
vi.mock('../../custom-domains/domainsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, listDomains: vi.fn(async () => []) };
});
vi.mock('../FunnelArchitectPanel.js', () => ({ FunnelArchitectPocket: () => <div data-testid="architect-pocket" /> }));

const { FunnelDetailPage } = await import('../FunnelDetailPage.js');
const { FunnelsError } = await import('../funnelsClient.js');
const { funnelsErrorText } = await import('../funnelsErrors.js');

const FUNNEL: Funnel = {
  funnelId: 'f1', orgId: 'o1', name: 'Summer launch', slug: 'summer-launch', status: 'draft',
  steps: [
    { stepId: 's1', kind: 'landing', pageId: 'p1', name: 'Welcome', routing: [{ goto: 's3' }, { when: { outcome: 'declined' }, goto: 's2' }] },
    { stepId: 's2', kind: 'sales', pageId: 'p1' },
    { stepId: 's3', kind: 'thankyou', pageId: 'p1', routing: [{ goto: 's3' }] },
  ],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const BLOCKING: NonNullable<Funnel['structureProblems']> = [
  { kind: 'unreachable_step', stepId: 's2', position: 2, blocksPublish: true },
  { kind: 'no_way_out', stepId: 's3', position: 3, blocksPublish: true },
];
const WARNING: NonNullable<Funnel['structureProblems']> = [{ kind: 'rule_never_used', stepId: 's1', position: 1, rule: 2, blocksPublish: false }];
const PAGE: Page = { pageId: 'p1', title: 'Landing', slug: 'landing', status: 'published', sections: [], version: 1, updatedAt: '2026-01-01T00:00:00.000Z' };

const view = (): void => {
  render(
    <MemoryRouter initialEntries={['/funnels/f1']}>
      <Routes><Route path="/funnels/:funnelId" element={<FunnelDetailPage />} /></Routes>
    </MemoryRouter>,
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
  api.listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Acme' }]);
  api.getFunnelStats.mockResolvedValue(EMPTY_STATS);
  cms.listPages.mockResolvedValue([PAGE]);
});
afterEach(cleanup);

describe('FUN-06 — routing mistakes on the funnel page', () => {
  it('lists a step that cannot be reached and a loop with no way out, by position and name', async () => {
    api.getFunnel.mockResolvedValue({ ...FUNNEL, structureProblems: BLOCKING });
    view();
    expect(await screen.findByText(/fix the routing before publishing/i)).toBeTruthy();
    // The unnamed step is called by its kind, as the step list calls it.
    expect(screen.getByText('Step 2 (Sales) can never be reached: no route leads to it.')).toBeTruthy();
    expect(screen.getByText('Step 3 (Thank you) has no way out: its rules loop back, so a visitor can never finish.')).toBeTruthy();
    expect(screen.queryByText(/you can still publish/i)).toBeNull();
  });

  it('says a live funnel with a mistake is live', async () => {
    api.getFunnel.mockResolvedValue({ ...FUNNEL, status: 'published', structureProblems: BLOCKING });
    view();
    expect(await screen.findByText(/this live funnel has a routing mistake/i)).toBeTruthy();
  });

  it('a rule that is never used is a warning that leaves publishing open', async () => {
    api.getFunnel.mockResolvedValue({ ...FUNNEL, structureProblems: WARNING });
    view();
    expect(await screen.findByText(/you can still publish/i)).toBeTruthy();
    expect(screen.getByText('Step 1 (Welcome): rule 2 is never used, because a rule before it always matches.')).toBeTruthy();
    expect(screen.queryByText(/fix the routing before publishing/i)).toBeNull();
  });

  it('shows nothing for a sound funnel or an archived one', async () => {
    api.getFunnel.mockResolvedValue({ ...FUNNEL, structureProblems: [] });
    view();
    await screen.findByRole('button', { name: /save steps/i });
    expect(screen.queryByText(/routing/i, { selector: 'p' })).toBeNull();
    cleanup();
    api.getFunnel.mockResolvedValue({ ...FUNNEL, status: 'archived', structureProblems: BLOCKING });
    view();
    await screen.findByText('Summer launch');
    expect(screen.queryByText(/can never be reached/i)).toBeNull();
  });

  it('the Flow tab\'s path check says a sound funnel passes, counts the problems otherwise, and claims nothing without a check', async () => {
    api.getFunnel.mockResolvedValue({ ...FUNNEL, structureProblems: [] });
    view();
    const card = await screen.findByRole('region', { name: 'Path check' });
    expect(card.textContent).toContain('Every step can be reached');
    expect(card.textContent).toContain('No loops or dead ends');
    cleanup();
    api.getFunnel.mockResolvedValue({ ...FUNNEL, structureProblems: BLOCKING });
    view();
    const bad = await screen.findByRole('region', { name: 'Path check' });
    expect(bad.textContent).toContain('2 problems, listed above.');
    expect(bad.textContent).not.toContain('Every step can be reached');
    cleanup();
    api.getFunnel.mockResolvedValue(FUNNEL); // an older server sends no check
    view();
    await screen.findByRole('button', { name: /save steps/i });
    expect(screen.queryByRole('region', { name: 'Path check' })).toBeNull();
  });

  it('the client carries the problems the read sent, and claims none when an older server sent none', async () => {
    const orig = await vi.importActual<typeof FC>('../funnelsClient.js');
    const transport = vi.fn(async () => new Response(JSON.stringify({ funnel: FUNNEL, publicUrl: 'https://host.example/fn/o1/summer-launch', structureProblems: BLOCKING }), { status: 200 }));
    vi.stubGlobal('fetch', transport);
    try {
      expect((await orig.getFunnel('o1', 'f1')).structureProblems).toEqual(BLOCKING);
      transport.mockResolvedValueOnce(new Response(JSON.stringify({ funnel: FUNNEL, publicUrl: 'https://host.example/fn/o1/summer-launch' }), { status: 200 }));
      expect(await orig.getFunnel('o1', 'f1')).not.toHaveProperty('structureProblems');
    } finally { vi.unstubAllGlobals(); }
  });

  it('a refused publish reads as a sentence that sends the reader to the funnel', () => {
    const t = ((key: string) => key) as unknown as TFunction;
    expect(funnelsErrorText(new FunnelsError('Fix the funnel\'s routing before publishing. Step 2 (sales) can never be reached: no route leads to it.', 400, 'funnel_structure'), t, 'updateFailed')).toBe('funnels:errStructure');
  });
});
