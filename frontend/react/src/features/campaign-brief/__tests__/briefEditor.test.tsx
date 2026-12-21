/**
 * ADR 1246 D7 / P6 — the shared BriefEditor.
 *
 *  - Autosave writes a DRAFT only: editing a confirmed brief calls the draft
 *    route and never the brief's update (so it cannot demote the brief or mark
 *    its core message stale). Save is the one write, and clears the draft.
 *  - A draft written against this version opens in the form (Confirm is not
 *    offered while it is unsaved); one written before the brief changed is
 *    offered, not applied; Discard restores the brief.
 *  - The section nav marks done sections and Back/Next move the current one.
 *  - A persona added inline is created for the brief's client and ticked.
 *  - "Edit in Library" links to the brand page; the Strategist panel opens the
 *    shared EmbeddedChatPanel scoped to the Brief Strategist.
 *
 * unique-kill: frontend/react/src/features/campaign-brief/BriefEditor.tsx — autosave writing the brief through updateBrief (un-confirming it) instead of the draft route, or Save not sending draft:null
 *
 * Sabotage: making the autosave call `updateBrief` reds case 1; dropping
 * `draft: null` from Save reds case 2; applying a stale draft reds case 3.
 *
 * Also here (folded in under the test-file cap): the campaign's Brief step
 * renders this same editor (BriefStepEditor, ADR 1246 P6), and the ADR 1154
 * correction's "Confirm brief" cases (were briefConfirm.test.tsx).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type * as C from '../campaignBriefClient.js';
import type { CampaignBrief, MessagingKernel, Persona } from '../campaignBriefClient.js';

const listBriefs = vi.fn<typeof C.listBriefs>();
const getBrief = vi.fn<typeof C.getBrief>();
const validateBriefById = vi.fn<typeof C.validateBriefById>();
const updateBrief = vi.fn<typeof C.updateBrief>();
const saveBriefDraft = vi.fn<typeof C.saveBriefDraft>();
const discardBriefDraft = vi.fn<typeof C.discardBriefDraft>();
const createPersona = vi.fn<typeof C.createPersona>();
const getBriefSeeds = vi.fn<typeof C.getBriefSeeds>();
const startBriefSeeds = vi.fn<typeof C.startBriefSeeds>();
const applyBriefSeeds = vi.fn<typeof C.applyBriefSeeds>();

vi.mock('../../kb/kbClient.js', () => ({ listCollections: vi.fn(async () => []) }));
vi.mock('../campaignBriefClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    // ADR 1272 — the editor's Start-from-a-source section reads the brief's last seeds run.
    getBriefSeeds: (...a: Parameters<typeof C.getBriefSeeds>) => getBriefSeeds(...a),
    startBriefSeeds: (...a: Parameters<typeof C.startBriefSeeds>) => startBriefSeeds(...a),
    applyBriefSeeds: (...a: Parameters<typeof C.applyBriefSeeds>) => applyBriefSeeds(...a),
    listBriefs: (...a: Parameters<typeof C.listBriefs>) => listBriefs(...a),
    getBrief: (...a: Parameters<typeof C.getBrief>) => getBrief(...a),
    updateBrief: (...a: Parameters<typeof C.updateBrief>) => updateBrief(...a),
    saveBriefDraft: (...a: Parameters<typeof C.saveBriefDraft>) => saveBriefDraft(...a),
    discardBriefDraft: (...a: Parameters<typeof C.discardBriefDraft>) => discardBriefDraft(...a),
    createPersona: (...a: Parameters<typeof C.createPersona>) => createPersona(...a),
    validateBriefById: (...a: Parameters<typeof C.validateBriefById>) => validateBriefById(...a),
    listPersonas: vi.fn(async () => []),
    listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
    listBrands: vi.fn(async () => []),
    findCampaignForBrief: vi.fn(async () => null),
    getPendingKernelRun: vi.fn(async () => null),
    deleteBrief: vi.fn(async () => {}),
    duplicateBrief: vi.fn(async () => { throw new Error('duplicate not exercised here'); }),
  };
});
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// The shared chat, stood in for: this suite checks the editor opens it, scoped.
vi.mock('../../../chat/EmbeddedChatPanel.js', () => ({
  EmbeddedChatPanel: ({ agentId }: { agentId: string }) => <div data-testid="embedded-chat">{agentId}</div>,
}));

import { CampaignBriefPage } from '../CampaignBriefPage.js';
import { BRIEF_STRATEGIST_AGENT } from '../campaignBriefClient.js';
import { BriefStepEditor } from '../BriefStepEditor.js';

const KERNEL: MessagingKernel = {
  headline: 'Cold water all day.', supportingStatement: 'One bottle.', proofPoints: ['24 h cold'], primaryCta: 'Learn more', secondaryCta: '',
  tone: 'plain', channelTones: {}, sourceDocIds: [], generatedAt: '2026-12-04T19:39:00.000Z',
};
const BRIEF: CampaignBrief = {
  id: 'brief-1', tenantId: 't', orgId: 'org-1', name: 'Spring launch', objective: 'Grow trials',
  personaIds: [], productName: 'Widget', productDescription: '', industryVertical: '',
  channels: [{ type: 'email_sequence', enabled: false, config: {} }],
  messaging: { primaryValueProp: '', toneOverride: '', proofPoints: [], ctaStrategy: '' },
  status: 'draft', kernelStale: false, version: 1, createdBy: 'u', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const CONFIRMED: CampaignBrief = { ...BRIEF, status: 'confirmed', kernel: KERNEL };
const SAVED_AT = '2026-12-19T10:00:00.000Z';

async function openBrief(brief: CampaignBrief): Promise<void> {
  listBriefs.mockResolvedValue([brief]);
  render(<MemoryRouter><CampaignBriefPage /></MemoryRouter>);
  await act(async () => {});
  fireEvent.click(await screen.findByRole('button', { name: /spring launch/i }));
  await screen.findByRole('button', { name: /validate/i });
}
const objective = (): HTMLTextAreaElement => screen.getByLabelText('Objective') as HTMLTextAreaElement;

beforeEach(() => {
  listBriefs.mockReset(); getBrief.mockReset(); validateBriefById.mockReset(); updateBrief.mockReset();
  validateBriefById.mockResolvedValue({ valid: true, issues: [], enabledChannels: [] } as unknown as Awaited<ReturnType<typeof C.validateBriefById>>);
  saveBriefDraft.mockReset(); discardBriefDraft.mockReset(); createPersona.mockReset();
  saveBriefDraft.mockImplementation(async (id, fields) => ({ ...CONFIRMED, id, draft: { fields: fields as NonNullable<CampaignBrief['draft']>['fields'], baseVersion: 1, savedAt: SAVED_AT } }));
  updateBrief.mockImplementation(async (_id, patch) => { const { draft: _d, ...rest } = patch; return { ...BRIEF, ...(rest as unknown as Partial<CampaignBrief>) }; });
  discardBriefDraft.mockResolvedValue(BRIEF);
  getBriefSeeds.mockReset(); startBriefSeeds.mockReset(); applyBriefSeeds.mockReset();
  getBriefSeeds.mockResolvedValue({ lastRun: null, version: 1 });
});
afterEach(cleanup);

describe('BriefEditor — autosave writes a draft only (ADR 1246 D7)', () => {
  it('editing a confirmed brief autosaves to the draft route and never writes the brief', async () => {
    await openBrief(CONFIRMED);
    fireEvent.change(objective(), { target: { value: 'Grow trials fast' } });
    await waitFor(() => expect(saveBriefDraft).toHaveBeenCalledTimes(1), { timeout: 4000 });
    const [id, fields] = saveBriefDraft.mock.calls[0]!;
    expect(id).toBe('brief-1');
    expect(fields.objective).toBe('Grow trials fast');
    expect(fields).not.toHaveProperty('status');
    expect(fields).not.toHaveProperty('draft');
    expect(updateBrief).not.toHaveBeenCalled();
    expect(await screen.findByText(/draft saved/i)).toBeTruthy();
  });

  it('a draft written against this version opens in the form; Save applies it and clears it', async () => {
    await openBrief({ ...BRIEF, status: 'validated', kernel: KERNEL, draft: { fields: { objective: 'From the draft' }, baseVersion: 1, savedAt: SAVED_AT } });
    expect(objective().value).toBe('From the draft');
    expect(screen.getByText(/unsaved changes from/i)).toBeTruthy();
    // Unsaved edits: confirming is not offered until the draft is saved.
    expect(screen.queryByRole('button', { name: 'Confirm brief' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(updateBrief).toHaveBeenCalledTimes(1));
    const patch = updateBrief.mock.calls[0]![1];
    expect(patch.objective).toBe('From the draft');
    expect(patch.draft).toBeNull();
  });

  it('a draft written before the brief changed is offered, not applied; loading it fills the form', async () => {
    await openBrief({ ...BRIEF, version: 2, draft: { fields: { objective: 'Old draft' }, baseVersion: 1, savedAt: SAVED_AT } });
    expect(objective().value).toBe('Grow trials');
    expect(screen.getByText(/saved before this brief last changed/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load my draft' }));
    expect(objective().value).toBe('Old draft');
  });

  it('Discard draft drops it and puts the brief back in the form', async () => {
    await openBrief({ ...BRIEF, draft: { fields: { objective: 'From the draft' }, baseVersion: 1, savedAt: SAVED_AT } });
    expect(objective().value).toBe('From the draft');
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    await waitFor(() => expect(discardBriefDraft).toHaveBeenCalledWith('brief-1'));
    await waitFor(() => expect(objective().value).toBe('Grow trials'));
    expect(updateBrief).not.toHaveBeenCalled();
  });
});

// CMP-05 (ADR 1273) — the offer is one form value: Save sends exactly what the server
// stores, a stored offer opens as unchanged whatever its key order, and an invalid
// field blocks Save.
describe('BriefEditor — the offer (CMP-05)', () => {
  const offerGroup = (): HTMLElement => screen.getByRole('group', { name: 'Offer' });
  const field = (label: string): HTMLInputElement => within(offerGroup()).getByLabelText(label) as HTMLInputElement;

  it('a stored offer opens as unchanged, even with its keys in another order', async () => {
    // Postgres jsonb keeps keys sorted by length, not in the order they were written.
    const stored = { bonuses: [{ valueMinor: 120000, name: 'Workshop' }], promise: 'Twice as fast', guarantee: '', riskReversal: 'Cancel any time',
      price: { currency: 'USD', amountMinor: 49900 } } as unknown as NonNullable<CampaignBrief['offer']>;
    await openBrief({ ...BRIEF, offer: stored });
    expect(field('Price').value).toBe('499');
    expect(field('Bonus 1 value').value).toBe('1200');
    expect(screen.getByText('No unsaved changes')).toBeTruthy();
  });

  it('Save sends the offer as the server stores it', async () => {
    await openBrief(BRIEF);
    fireEvent.change(field('Promise'), { target: { value: '  Twice as fast  ' } });
    fireEvent.change(field('Price'), { target: { value: '499.00' } });
    fireEvent.change(field('Price currency'), { target: { value: 'usd' } });
    fireEvent.click(within(offerGroup()).getByRole('button', { name: /add a bonus/i }));
    fireEvent.change(field('Bonus 1'), { target: { value: 'Workshop' } });
    fireEvent.change(field('Bonus 1 value'), { target: { value: '1200' } });
    fireEvent.click(within(offerGroup()).getByRole('button', { name: /add a bonus/i })); // an empty row is not a bonus
    fireEvent.change(field('Deadline'), { target: { value: '2027-01-31' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(updateBrief).toHaveBeenCalledTimes(1));
    expect(updateBrief.mock.calls[0]![1].offer).toEqual({
      promise: 'Twice as fast',
      price: { amountMinor: 49900, currency: 'USD' },
      bonuses: [{ name: 'Workshop', valueMinor: 120000 }],
      guarantee: '',
      urgency: { note: '', deadline: '2027-01-31' },
      riskReversal: '',
    });
  });

  it('a bonus value with no price is refused on the field, and Save waits', async () => {
    await openBrief(BRIEF);
    fireEvent.click(within(offerGroup()).getByRole('button', { name: /add a bonus/i }));
    fireEvent.change(field('Bonus 1'), { target: { value: 'Workshop' } });
    fireEvent.change(field('Bonus 1 value'), { target: { value: '1200' } });
    expect(within(offerGroup()).getByText(/set a price first/i)).toBeTruthy();
    expect((screen.getByRole('button', { name: /^save$/i }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(field('Price'), { target: { value: '499' } });
    fireEvent.change(field('Price currency'), { target: { value: 'EUR' } });
    expect(within(offerGroup()).queryByText(/set a price first/i)).toBeNull();
    expect((screen.getByRole('button', { name: /^save$/i }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('BriefEditor — section nav, inline persona, Library and Strategist (ADR 1246 D7)', () => {
  it('marks done sections, and Next and Back move the current one', async () => {
    await openBrief(BRIEF);
    const nav = screen.getByRole('navigation', { name: 'Brief sections' });
    // Product is done (the product name is set); Audience is not (no persona).
    expect(within(nav).getByRole('button', { name: 'Product (Done)' }).getAttribute('aria-current')).toBe('step');
    expect(within(nav).getByRole('button', { name: 'Audience' }).getAttribute('aria-current')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next: Audience' }));
    expect(within(nav).getByRole('button', { name: 'Audience' }).getAttribute('aria-current')).toBe('step');
    fireEvent.click(screen.getByRole('button', { name: 'Back: Product' }));
    expect(within(nav).getByRole('button', { name: 'Product (Done)' }).getAttribute('aria-current')).toBe('step');
  });

  it('adds a persona inline for the brief’s client and ticks it', async () => {
    const persona: Persona = {
      id: 'p-new', tenantId: 't', orgId: 'org-1', name: 'Repeat buyers', role: '', buyerStage: 'problem_aware',
      painPoints: [], objections: [], goals: [], demographics: '', createdBy: 'u', createdAt: SAVED_AT, updatedAt: SAVED_AT,
    };
    createPersona.mockResolvedValue(persona);
    await openBrief(BRIEF);
    fireEvent.click(screen.getByRole('button', { name: 'Add a persona' }));
    fireEvent.change(screen.getByLabelText(/persona name/i), { target: { value: 'Repeat buyers' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add persona' }));
    await waitFor(() => expect(createPersona).toHaveBeenCalledWith({ orgId: 'org-1', name: 'Repeat buyers', role: '' }));
    const box = await screen.findByRole('checkbox', { name: 'Repeat buyers' });
    expect((box as HTMLInputElement).checked).toBe(true);
  });

  it('links Brand to the Library and opens the Strategist in the shared embedded chat', async () => {
    await openBrief(BRIEF);
    expect(screen.getByRole('link', { name: 'Edit in Library' }).getAttribute('href')).toBe('/brand');
    expect(screen.queryByTestId('embedded-chat')).toBeNull(); // loaded only when opened
    fireEvent.click(screen.getByRole('button', { name: 'Draft with the Strategist' }));
    expect((await screen.findByTestId('embedded-chat')).textContent).toBe(BRIEF_STRATEGIST_AGENT);
  });
});

describe('BriefStepEditor — the campaign\u2019s Brief step renders the shared editor (ADR 1246 P6)', () => {
  const STEP_BRIEF: CampaignBrief = { ...BRIEF, id: 'brief-9', name: 'Autumn push', objective: 'Win back lapsed buyers', channels: [{ type: 'email_sequence', enabled: true, config: {} }] };

  it('renders the shared editor for the campaign\u2019s brief, without a back-to-list control', async () => {
    getBrief.mockResolvedValue(STEP_BRIEF);
    render(<MemoryRouter><BriefStepEditor briefId="brief-9" /></MemoryRouter>);
    expect(await screen.findByRole('heading', { name: /autumn push/i })).toBeTruthy();
    expect(getBrief).toHaveBeenCalledWith('brief-9');
    expect(objective().value).toBe('Win back lapsed buyers');
    expect(screen.getByRole('navigation', { name: 'Brief sections' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Briefs' })).toBeNull();
  });

  it('says so when the brief cannot be read', async () => {
    getBrief.mockRejectedValue(new Error('Brief not found.'));
    render(<MemoryRouter><BriefStepEditor briefId="brief-9" /></MemoryRouter>);
    expect(await screen.findByText('Brief not found.')).toBeTruthy();
  });

  it('a save re-reads the brief and tells the campaign', async () => {
    getBrief.mockResolvedValue(STEP_BRIEF);
    updateBrief.mockResolvedValue({ ...STEP_BRIEF, objective: 'Win back more' });
    const onChanged = vi.fn();
    render(<MemoryRouter><BriefStepEditor briefId="brief-9" onChanged={onChanged} /></MemoryRouter>);
    await screen.findByRole('heading', { name: /autumn push/i });
    fireEvent.change(objective(), { target: { value: 'Win back more' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(getBrief).toHaveBeenCalledTimes(2);
  });
});

/*
 * ADR 1154 correction (2026-12-04) — the brief can be CONFIRMED from its page.
 * MEASURED in production: the guided Brief step waits for `status: confirmed`
 * and no screen set it. The page offers "Confirm brief" exactly when the step's
 * rule is otherwise met (validated, a current approved kernel, nothing waiting
 * for approval, no unsaved edits), and confirms through the update path.
 * Sabotage: dropping any one readiness clause reds its "not offered" case;
 * sending anything but `{ status: 'confirmed' }` reds the first case.
 */
describe('Confirm brief', () => {
  const READY: CampaignBrief = { ...BRIEF, status: 'validated', kernel: KERNEL };
  beforeEach(() => { updateBrief.mockReset(); updateBrief.mockResolvedValue({ ...READY, status: 'confirmed' }); });

  it('a validated brief with an approved, current kernel can be confirmed, through the update path', async () => {
    await openBrief(READY);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm brief' }));
    await waitFor(() => expect(updateBrief).toHaveBeenCalledWith('brief-1', { status: 'confirmed' }));
    expect(updateBrief).toHaveBeenCalledTimes(1);
  });

  const notOffered: Array<[string, CampaignBrief]> = [
    ['a draft', { ...READY, status: 'draft' }],
    ['no kernel', { ...BRIEF, status: 'validated' }],
    ['a stale kernel', { ...READY, kernelStale: true }],
    ['a kernel waiting for approval', { ...READY, kernelReview: { runId: 'r1', requestedAt: '2026-12-04T19:40:00.000Z' } }],
    ['already confirmed', { ...READY, status: 'confirmed' }],
  ];
  for (const [name, brief] of notOffered) {
    it(`is not offered for ${name}`, async () => {
      await openBrief(brief);
      expect(screen.queryByRole('button', { name: 'Confirm brief' })).toBeNull();
    });
  }
});

// ADR 1272 D3 — the apply sends positions only; the server re-reads the run. After it,
// the editor is re-opened with the applied brief (its form is seeded once).
describe('Start from a source (ADR 1272)', () => {
  const DONE: Awaited<ReturnType<typeof C.getBriefSeeds>> = {
    version: 1,
    lastRun: {
      runId: 'seeds-run-1', status: 'completed', createdAt: '2026-12-20T10:00:00.000Z',
      proposals: {
        personas: [{ name: 'Owner-baker', role: 'Owner', buyerStage: 'problem_aware', painPoints: ['Uneven bakes'], objections: [], sourceDocIds: [] }],
        productSummary: 'Deck ovens for small bakeries.',
        competitors: ['OvenCo', 'BakeMax'],
        sources: [{ documentId: 'd-1', title: 'About us' }],
      },
    },
  };

  it('applies the ticked positions only, then shows the applied brief in the form', async () => {
    getBriefSeeds.mockResolvedValue(DONE);
    const applied: CampaignBrief = { ...BRIEF, version: 2, productDescription: 'Deck ovens for small bakeries.', competitors: ['BakeMax'] };
    applyBriefSeeds.mockResolvedValue({ brief: applied, personas: [] });
    await openBrief(BRIEF);
    expect(await screen.findByText(/From: About us/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Deck ovens for small bakeries.'));
    fireEvent.click(screen.getByLabelText('BakeMax'));
    listBriefs.mockResolvedValue([applied]);
    fireEvent.click(screen.getByRole('button', { name: 'Apply 2 choices' }));
    await waitFor(() => expect(applyBriefSeeds).toHaveBeenCalledTimes(1));
    expect(applyBriefSeeds.mock.calls[0]).toEqual(['brief-1', { runId: 'seeds-run-1', version: 1, personas: [], productSummary: true, competitors: [1] }]);
    await waitFor(() => expect((screen.getByLabelText('Product description') as HTMLTextAreaElement).value).toBe('Deck ovens for small bakeries.'));
  });

  it('will not apply over unsaved edits', async () => {
    getBriefSeeds.mockResolvedValue(DONE);
    await openBrief(BRIEF);
    fireEvent.click(await screen.findByLabelText('OvenCo'));
    fireEvent.change(objective(), { target: { value: 'Something new' } });
    expect(await screen.findByText(/Save or discard your changes/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Apply 1 choice' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('says a source is still being read, refuses a non-web address, and starts a web page by its address', async () => {
    getBriefSeeds.mockResolvedValue({ version: 1, lastRun: { runId: 'r-2', status: 'failed', createdAt: '2026-12-20T10:00:00.000Z', error: { code: 'grounding_insufficient', message: 'raw' } } });
    startBriefSeeds.mockResolvedValue({ runId: 'r-3', reused: false });
    await openBrief(BRIEF);
    expect(await screen.findByText('The source is still being read. Try again in a minute.')).toBeTruthy();
    const start = screen.getByRole('button', { name: /Read and propose/ }) as HTMLButtonElement;
    fireEvent.change(screen.getByLabelText('Web address'), { target: { value: 'ftp://x' } });
    expect(start.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Web address'), { target: { value: 'https://bakery.example/about' } });
    fireEvent.click(start);
    await waitFor(() => expect(startBriefSeeds).toHaveBeenCalledWith('brief-1', { url: 'https://bakery.example/about' }));
  });
});
