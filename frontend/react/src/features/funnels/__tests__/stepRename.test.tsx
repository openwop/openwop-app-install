/**
 * UX_UPGRADE-funnels ROUND 3 — FN-B-8, deferred in R2 as "server lock already
 * correct; needs its own edit surface". This IS that surface: a per-step name
 * input in the builder. The pins are behavioural — what `updateFunnel` is
 * CALLED WITH — and the clear path is pinned explicitly (empty input ⇒ the
 * step payload carries NO `name` key, so the server's absent-clears semantics
 * fire; the creative-briefs R2 lesson — a "clear" that ships the old value
 * re-arms forever).
 *
 * The write is asserted whole: org, funnel and the full `steps` array, so a save
 * that targets the wrong funnel or drops/rewrites the untouched step is red too.
 * ADR 1023 D8 added the version guard to the same write: the save names the
 * `updatedAt` it edited as `expectedUpdatedAt`, so a newer save refuses it. The
 * fixture's `updatedAt` differs from its `createdAt` so the wrong stamp shows.
 *
 * ADR 1023 also gates the editor on the effective-access answer, so each case
 * waits for "Save steps" to be ENABLED before it edits or saves: a click on the
 * still-disabled button would never reach the save.
 *
 * Sabotage-witnessed (wave 52, re-probed wave 120): dropping the renamed value
 * from the edit state, sending `name: ''` instead of removing the key, seeding an
 * unnamed step with `name: ''`, saving the ORIGINAL steps instead of the edited
 * ones, rendering the kind label as the input's value, sending `createdAt` as the
 * expected version, and saving to the wrong funnel id each turn a case red.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type * as FC from '../funnelsClient.js';
import type { Funnel, FunnelStats } from '../funnelsClient.js';
import type * as CC from '../../cms/cmsClient.js';
import type { Page } from '../../cms/cmsClient.js';

const access = vi.hoisted(() => ({ useFeatureAccess: vi.fn() }));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: access.useFeatureAccess }));

const api = vi.hoisted(() => ({
  listOrgs: vi.fn<typeof FC.listOrgs>(),
  getFunnel: vi.fn<typeof FC.getFunnel>(),
  getFunnelStats: vi.fn<typeof FC.getFunnelStats>(async (): Promise<FunnelStats> => ({ funnelId: 'f1', steps: [], days: [], eventWindow: 30, rebuiltAt: null })),
  deleteFunnel: vi.fn<typeof FC.deleteFunnel>(),
  updateFunnel: vi.fn<typeof FC.updateFunnel>(),
}));
// ADR 1023 — the page asks the effective-access answer before offering writes;
// these cases are about an editor, so the caller may write.
vi.mock('../../../client/accessClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, getEffectiveAccess: vi.fn(async () => ({ roles: ['member'], scopes: ['workspace:read', 'workspace:write'], basis: 'member' as const })) };
});
vi.mock('../funnelsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});
const cms = vi.hoisted(() => ({ listPages: vi.fn<typeof CC.listPages>() }));
vi.mock('../../cms/cmsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...cms };
});
// ADR 0948 P6a — the page reads the org's custom domains for the primary-domain
// picker; none here (the section then stays hidden).
vi.mock('../../custom-domains/domainsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, listDomains: vi.fn(async () => []) };
});

const { FunnelDetailPage } = await import('../FunnelDetailPage.js');

/** The steps array the page SENT (the typed mock's third argument). */
const sentSteps = (): NonNullable<Parameters<typeof FC.updateFunnel>[2]['steps']> =>
  api.updateFunnel.mock.calls[0]![2].steps ?? [];

const FUNNEL: Funnel = {
  funnelId: 'f1', orgId: 'o1', name: 'Summer launch', slug: 'summer-launch',
  status: 'draft',
  steps: [
    { stepId: 's1', kind: 'landing', pageId: 'p1', name: 'Warm welcome' },
    { stepId: 's2', kind: 'thankyou', pageId: 'p1' },
  ],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T09:30:00.000Z',
};
const LANDING: Page = {
  pageId: 'p1', title: 'Landing', slug: 'landing', status: 'published', sections: [],
  version: 1, updatedAt: '2026-01-01T00:00:00.000Z',
};

const view = (): void => {
  render(
    <MemoryRouter initialEntries={['/funnels/f1']}>
      <Routes><Route path="/funnels/:funnelId" element={<FunnelDetailPage />} /></Routes>
    </MemoryRouter>,
  );
};

/** The step-1 name input, once the editor is writable (see header). */
const editorReady = async (): Promise<HTMLElement> => {
  const first = await screen.findByRole('textbox', { name: /name for step 1/i });
  await waitFor(() => expect(screen.getByRole('button', { name: /save steps/i })).toHaveProperty('disabled', false));
  return first;
};

beforeEach(() => {
  vi.clearAllMocks();
  access.useFeatureAccess.mockReturnValue(makeFeatureAccess({ enabled: true, loading: false }));
  api.listOrgs.mockResolvedValue([{ orgId: 'o1', name: 'Acme' }]);
  api.getFunnel.mockResolvedValue(FUNNEL);
  api.updateFunnel.mockResolvedValue(FUNNEL);
  cms.listPages.mockResolvedValue([LANDING]);
});
afterEach(cleanup);

describe('FN-B-8 — the step-rename edit surface', () => {
  it('renders each step\'s current name, and saves a rename through updateFunnel', async () => {
    view();
    const first = await editorReady();
    expect((first as HTMLInputElement).value).toBe('Warm welcome');
    // An unnamed step shows its kind as the PLACEHOLDER, never as a value —
    // saving untouched must not bake the fallback label into the model.
    const second = screen.getByRole('textbox', { name: /name for step 2/i });
    expect((second as HTMLInputElement).value).toBe('');

    fireEvent.change(first, { target: { value: 'Hero pitch' } });
    fireEvent.click(screen.getByRole('button', { name: /save steps/i }));

    await waitFor(() => expect(api.updateFunnel).toHaveBeenCalled());
    expect(api.updateFunnel).toHaveBeenCalledTimes(1);
    expect(api.updateFunnel).toHaveBeenCalledWith('o1', 'f1', {
      steps: [
        { stepId: 's1', kind: 'landing', pageId: 'p1', name: 'Hero pitch' },
        { stepId: 's2', kind: 'thankyou', pageId: 'p1' },
      ],
      // ADR 1023 D8 — the save names the version it edited, so a newer one refuses it.
      expectedUpdatedAt: FUNNEL.updatedAt,
    });
    // `toHaveBeenCalledWith` ignores an `undefined` key; the untouched step must carry none.
    expect(sentSteps()[1]).not.toHaveProperty('name');
  });

  it('an emptied name is CLEARED from the payload, not sent as ""', async () => {
    view();
    const first = await editorReady();
    fireEvent.change(first, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /save steps/i }));

    await waitFor(() => expect(api.updateFunnel).toHaveBeenCalled());
    expect(api.updateFunnel).toHaveBeenCalledTimes(1);
    // The explicit-clear pin: no `name` key at all ⇒ the server's
    // absent-clears sanitize fires; `name: ''` would instead persist an
    // empty-string label into every picker and the stats table.
    expect(sentSteps()[0]).not.toHaveProperty('name');
    expect(sentSteps()[0]).toEqual({ stepId: 's1', kind: 'landing', pageId: 'p1' });
  });

  it('the unnamed step stays unnamed through an unrelated save (negative control)', async () => {
    view();
    await editorReady();
    fireEvent.click(screen.getByRole('button', { name: /save steps/i }));
    await waitFor(() => expect(api.updateFunnel).toHaveBeenCalled());
    expect(sentSteps()[1]).not.toHaveProperty('name');
  });
});

// ADR 1281 (FUN-01) — the flow view: the same steps as a canvas, with undo.
describe('the funnel flow editor', () => {
  const FLOW: Funnel = {
    ...FUNNEL,
    steps: [
      { stepId: 's1', kind: 'landing', pageId: 'p1', name: 'Warm welcome', position: { x: 120, y: 60 }, routing: [{ when: { outcome: 'declined' }, goto: 's2' }] },
      { stepId: 's2', kind: 'thankyou', pageId: 'p1' },
    ],
  };
  const openFlow = async (): Promise<void> => {
    api.getFunnel.mockResolvedValue(FLOW);
    view();
    await editorReady();
    fireEvent.click(screen.getByRole('button', { name: 'Flow' }));
    await screen.findByRole('group', { name: /funnel flow/i });
  };
  const nodeBox = (label: string): HTMLElement => screen.getByRole('group', { name: label });

  it('draws each step at its saved place (or in order), with the order link and each rule as a link', async () => {
    await openFlow();
    expect(nodeBox('Warm welcome').style.transform).toBe('translate(120px, 60px)');
    // Never placed: second in the row.
    expect(nodeBox('Thank you').style.transform).toBe('translate(320px, 40px)');
    expect(screen.getByText('next')).toBeTruthy();
    expect(screen.getByText('If declined')).toBeTruthy();
    // The node body names the step's page.
    expect(nodeBox('Warm welcome').textContent).toContain('Landing');
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveProperty('disabled', true);
  });

  it('connecting adds a rule; its condition is changed below; undo and redo walk back and forth; save sends the result', async () => {
    await openFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Connect from Thank you' }));
    fireEvent.click(screen.getByRole('button', { name: 'Connect to Warm welcome' }));
    const when = await screen.findByRole('combobox', { name: 'Send visitors here when' });
    expect((when as HTMLSelectElement).value).toBe('always');
    fireEvent.change(when, { target: { value: 'accepted' } });
    expect(screen.getAllByText('If accepted').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect((screen.getByRole('combobox', { name: 'Send visitors here when' }) as HTMLSelectElement).value).toBe('always');
    // Ctrl+Z on the canvas: the same history.
    fireEvent.keyDown(screen.getByRole('group', { name: /funnel flow/i }), { key: 'z', ctrlKey: true });
    expect(screen.queryByRole('combobox', { name: 'Send visitors here when' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('group', { name: /funnel flow/i }), { key: 'z', ctrlKey: true, shiftKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(screen.getByRole('button', { name: 'Redo' })).toHaveProperty('disabled', true);

    // A keyboard nudge moves a step and is kept on save; the never-moved step stays unplaced.
    fireEvent.keyDown(screen.getByRole('button', { name: 'Warm welcome' }), { key: 'ArrowRight' });
    expect(nodeBox('Warm welcome').style.transform).toBe('translate(128px, 60px)');
    // The move is its own undo entry: undo puts the step back and leaves the rule.
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(nodeBox('Warm welcome').style.transform).toBe('translate(120px, 60px)');
    const edgeLabels = (): string[] => [...document.querySelectorAll('.cv-graph__edge-label')].map((n) => n.textContent ?? '');
    expect(edgeLabels().sort()).toEqual(['If accepted', 'If declined', 'next']);
    fireEvent.click(screen.getByRole('button', { name: 'Redo' }));
    expect(nodeBox('Warm welcome').style.transform).toBe('translate(128px, 60px)');
    fireEvent.click(screen.getByRole('button', { name: /save steps/i }));
    await waitFor(() => expect(api.updateFunnel).toHaveBeenCalledTimes(1));
    expect(sentSteps()).toEqual([
      { stepId: 's1', kind: 'landing', pageId: 'p1', name: 'Warm welcome', position: { x: 128, y: 60 }, routing: [{ when: { outcome: 'declined' }, goto: 's2' }] },
      { stepId: 's2', kind: 'thankyou', pageId: 'p1', routing: [{ when: { outcome: 'accepted' }, goto: 's1' }] },
    ]);
  });

  it('a step added after another has an id at once and is its next; an order link cannot be deleted; Enter opens the step in the list', async () => {
    await openFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Warm welcome' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add a step after Warm welcome' }));
    const boxes = screen.getAllByRole('group').filter((g) => g.classList.contains('cv-graph__node'));
    expect(boxes.map((g) => g.getAttribute('aria-label'))).toEqual(['Warm welcome', 'Landing', 'Thank you']);
    // It needs a page before the funnel can be saved.
    expect(screen.getByRole('button', { name: /save steps/i })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByRole('button', { name: /save steps/i })).toHaveProperty('disabled', false);

    // Select the order link from step 1 (e cycles its links, order link first) and
    // press Delete: nothing is removed.
    const surface = screen.getByRole('group', { name: /funnel flow/i });
    fireEvent.keyDown(screen.getByRole('button', { name: 'Warm welcome' }), { key: 'e' });
    await waitFor(() => expect(screen.getByText(/this link follows the order of the steps/i)).toBeTruthy());
    fireEvent.keyDown(surface, { key: 'Delete' });
    expect(screen.getByText('next')).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('button', { name: 'Thank you' }), { key: 'Enter' });
    const name2 = await screen.findByRole('textbox', { name: /name for step 2/i });
    await waitFor(() => expect(document.activeElement?.closest('#funnel-step-s2')).toBeTruthy());
    expect(name2).toBeTruthy();

    // A step added in the list also has an id at once, so it can take a rule before saving.
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
    const addRule = screen.getAllByRole('button', { name: 'Add routing rule' });
    expect(addRule).toHaveLength(3);
    expect(addRule[2]).toHaveProperty('disabled', false);
  });
});

// ADR-1326 D1 (Campaign Studio FUN-04) — a rule by answer and device, and the fallback.
describe('rules by answer and device', () => {
  const ASKED: Funnel = {
    ...FUNNEL,
    steps: [
      { stepId: 's1', kind: 'optin', pageId: 'p1', name: 'Quiz', routing: [{ goto: 's3' }] },
      { stepId: 's2', kind: 'checkout', pageId: 'p1' },
      { stepId: 's3', kind: 'upsell', pageId: 'p1' },
    ],
    answerFields: { s1: [{ key: 'size', label: 'Team size', type: 'select', options: ['Small', 'Large'] }, { key: 'why', label: 'Why now', type: 'text' }], s2: [], s3: [] },
  };
  const open = async (funnel: Funnel = ASKED): Promise<void> => { api.getFunnel.mockResolvedValue(funnel); view(); await editorReady(); };
  const pick = (name: string, value: string): void => { fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } }); };
  const save = (): void => { fireEvent.click(screen.getByRole('button', { name: /save steps/i })); };

  it('builds a rule from the step\'s own questions, adds a device, and sends both', async () => {
    await open();
    pick('Rule 1 condition', 'answers');
    expect([...(screen.getByRole('combobox', { name: 'Answer 1: question' }) as HTMLSelectElement).options].map((o) => o.text)).toEqual(['Team size', 'Why now']);
    pick('Answer 1: value', 'Large');
    pick('Rule 1 condition: also require', 'device');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tablet' }));
    expect((screen.getByRole('combobox', { name: 'Rule 1 condition' }) as HTMLSelectElement).value).toBe('several');
    save();
    await waitFor(() => expect(api.updateFunnel).toHaveBeenCalledTimes(1));
    expect(sentSteps()[0]!.routing).toEqual([{ when: { answers: [{ type: 'equals', left: 'fields.size', right: 'Large' }], device: ['mobile', 'tablet'] }, goto: 's3' }]);
  });

  it('shows every part of a rule someone else wrote, and removing one keeps the rest', async () => {
    const when = { outcome: 'accepted' as const, utm: { key: 'source', value: 'news' }, device: ['desktop' as const] };
    await open({ ...ASKED, steps: [{ ...ASKED.steps[0]!, routing: [{ when, goto: 's3' }] }, ...ASKED.steps.slice(1)] });
    expect((screen.getByRole('checkbox', { name: 'Computer' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('checkbox', { name: 'Computer' }), 'the last device cannot be cleared').toHaveProperty('disabled', true);
    expect((screen.getByRole('textbox', { name: 'Link tag' }) as HTMLInputElement).value).toBe('source');
    fireEvent.click(screen.getByRole('button', { name: 'Remove condition: If UTM matches' }));
    save();
    await waitFor(() => expect(api.updateFunnel).toHaveBeenCalledTimes(1));
    expect(sentSteps()[0]!.routing).toEqual([{ when: { outcome: 'accepted', device: ['desktop'] }, goto: 's3' }]);
  });

  it('an answer with no value is named and not saved; a step with no form offers no answer rule', async () => {
    await open();
    pick('Rule 1 condition', 'answers');
    pick('Answer 1: question', 'why');
    expect(screen.getByText('Choose a value this question can have.')).toBeTruthy();
    save();
    expect(api.updateFunnel).not.toHaveBeenCalled();
    cleanup();
    await open({ ...ASKED, answerFields: { s1: [], s2: [], s3: [] } });
    const answer = [...(screen.getByRole('combobox', { name: 'Rule 1 condition' }) as HTMLSelectElement).options].find((o) => o.value === 'answers');
    expect([answer?.disabled, answer?.text]).toEqual([true, 'If they answered (save a page with a form first)']);
  });

  it('offers a fallback for a later step, never for a checkout, and clearing it sends null', async () => {
    await open({ ...ASKED, steps: [ASKED.steps[0]!, ASKED.steps[1]!, { ...ASKED.steps[2]!, whenUnavailable: 's1' }] });
    const fallbacks = screen.getAllByRole('combobox', { name: 'While this page is not published, send visitors to' }) as HTMLSelectElement[];
    expect(fallbacks, 'not the first step, not the checkout').toHaveLength(1);
    expect([fallbacks[0]!.value, fallbacks[0]!.options[0]!.text]).toEqual(['s1', 'Nowhere: this step is never skipped']);
    fireEvent.click(screen.getByRole('button', { name: 'Flow' }));
    await screen.findByRole('group', { name: /funnel flow/i });
    expect(screen.getByText('if not published')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'While this page is not published, send visitors to' }), { target: { value: '' } });
    save();
    await waitFor(() => expect(api.updateFunnel).toHaveBeenCalledTimes(1));
    expect(sentSteps()[2]).toEqual({ stepId: 's3', kind: 'upsell', pageId: 'p1', whenUnavailable: null });
    cleanup();
    // The server refuses a new one on the first step: one it already has is kept or cleared.
    await open({ ...ASKED, steps: [{ ...ASKED.steps[0]!, whenUnavailable: 's3' }, ASKED.steps[1]!, { ...ASKED.steps[2]!, whenUnavailable: 's1' }] });
    const [first, later] = screen.getAllByRole('combobox', { name: 'While this page is not published, send visitors to' }) as HTMLSelectElement[];
    expect([[...first!.options].map((o) => o.value), [...later!.options].map((o) => o.value)]).toEqual([['', 's3'], ['', 's1', 's2']]);
  });
});
