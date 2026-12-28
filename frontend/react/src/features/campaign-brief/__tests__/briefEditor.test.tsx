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
const putKernel = vi.fn<typeof C.putKernel>();
const findCampaignForBrief = vi.fn<typeof C.findCampaignForBrief>();
const getPendingKernelRun = vi.fn<typeof C.getPendingKernelRun>(async () => null);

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
    putKernel: (...a: Parameters<typeof C.putKernel>) => putKernel(...a),
    validateBriefById: (...a: Parameters<typeof C.validateBriefById>) => validateBriefById(...a),
    listPersonas: vi.fn(async () => []),
    listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
    listBrands: vi.fn(async () => []),
    findCampaignForBrief: (...a: Parameters<typeof C.findCampaignForBrief>) => findCampaignForBrief(...a),
    getPendingKernelRun: (...a: Parameters<typeof C.getPendingKernelRun>) => getPendingKernelRun(...a),
    deleteBrief: vi.fn(async () => {}),
    duplicateBrief: vi.fn(async () => { throw new Error('duplicate not exercised here'); }),
  };
});
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// The shared chat, stood in for: this suite checks the editor opens it, scoped.
vi.mock('../../../chat/EmbeddedChatPanel.js', () => ({
  EmbeddedChatPanel: ({ agentId }: { agentId: string }) => <div data-testid="embedded-chat">{agentId}</div>,
}));

import { announce, currentAnnouncements } from '../../../ui/announce.js';
import { toast } from '../../../ui/toast.js';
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
  saveBriefDraft.mockReset(); discardBriefDraft.mockReset(); createPersona.mockReset(); putKernel.mockReset();
  saveBriefDraft.mockImplementation(async (id, fields) => ({ ...CONFIRMED, id, draft: { fields: fields as NonNullable<CampaignBrief['draft']>['fields'], baseVersion: 1, savedAt: SAVED_AT } }));
  updateBrief.mockImplementation(async (_id, patch) => { const { draft: _d, ...rest } = patch; return { ...BRIEF, ...(rest as unknown as Partial<CampaignBrief>) }; });
  discardBriefDraft.mockResolvedValue(BRIEF);
  getBriefSeeds.mockReset(); startBriefSeeds.mockReset(); applyBriefSeeds.mockReset();
  getBriefSeeds.mockResolvedValue({ lastRun: null, version: 1 });
  findCampaignForBrief.mockReset(); findCampaignForBrief.mockResolvedValue(null);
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
  beforeEach(() => { updateBrief.mockReset(); updateBrief.mockResolvedValue({ ...READY, status: 'confirmed' }); getPendingKernelRun.mockReset(); getPendingKernelRun.mockResolvedValue(null); });

  it('a validated brief with an approved, current kernel can be confirmed, through the update path', async () => {
    await openBrief(READY);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm brief' }));
    await waitFor(() => expect(updateBrief).toHaveBeenCalledWith('brief-1', { status: 'confirmed' }));
    expect(updateBrief).toHaveBeenCalledTimes(1);
  });

  // CORRECTED (prod walk, 2026-12-26): a follow-up campaign's brief keeps its
  // message but starts as a draft. The guided step (progress.ts) said "Confirm the
  // brief" and this page offered nothing. A draft with a current message is now
  // offered; confirming it validates on the server first. This replaces the old
  // "not offered for a draft" case with two stricter ones.
  it('a draft with a current message is offered; confirming validates first, then confirms (prod walk, 2026-12-26)', async () => {
    const order: string[] = [];
    validateBriefById.mockImplementation(async () => { order.push('validate'); return { valid: true, issues: [], enabledChannels: [] } as unknown as Awaited<ReturnType<typeof C.validateBriefById>>; });
    updateBrief.mockImplementation(async () => { order.push('confirm'); return { ...READY, status: 'confirmed' }; });
    await openBrief({ ...READY, status: 'draft' });
    expect(screen.getByText(/checks the brief first/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm brief' }));
    await waitFor(() => expect(updateBrief).toHaveBeenCalledWith('brief-1', { status: 'confirmed' }));
    expect(validateBriefById).toHaveBeenCalledWith('brief-1');
    expect(order).toEqual(['validate', 'confirm']);
  });

  it('a draft that fails the server check is not confirmed, and its issues show (prod walk, 2026-12-26)', async () => {
    validateBriefById.mockResolvedValue({ valid: false, issues: [{ field: 'personaIds', message: 'At least one persona is required' }], enabledChannels: [] } as unknown as Awaited<ReturnType<typeof C.validateBriefById>>);
    await openBrief({ ...READY, status: 'draft' });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm brief' }));
    expect(await screen.findByText(/At least one persona is required/)).toBeTruthy();
    expect(updateBrief).not.toHaveBeenCalled();
  });

  it('a validated brief confirms without a second check', async () => {
    await openBrief(READY);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm brief' }));
    await waitFor(() => expect(updateBrief).toHaveBeenCalledWith('brief-1', { status: 'confirmed' }));
    expect(validateBriefById).not.toHaveBeenCalled();
  });

  const notOffered: Array<[string, CampaignBrief]> = [
    ['a draft without a message', { ...BRIEF, status: 'draft' }],
    ['no kernel', { ...BRIEF, status: 'validated' }],
    ['a stale kernel', { ...READY, kernelStale: true }],
    ['already confirmed', { ...READY, status: 'confirmed' }],
  ];
  for (const [name, brief] of notOffered) {
    it(`is not offered for ${name}`, async () => {
      await openBrief(brief);
      expect(screen.queryByRole('button', { name: 'Confirm brief' })).toBeNull();
    });
  }

  // CORRECTED (prod walk, 2026-12-27): `kernelReview` is a marker nothing clears
  // when the message is rejected. Whether a message waits is the server's answer
  // (`getPendingKernelRun`, the run still at its gate). Sabotage: reading
  // `brief.kernelReview` alone reds the rejected case; dropping the
  // checked-revision guard reds the failed-check case.
  const MARKED: CampaignBrief = { ...READY, kernelReview: { runId: 'r1', requestedAt: '2026-12-04T19:40:00.000Z' } };
  it('is not offered while a generated message waits for approval', async () => {
    getPendingKernelRun.mockResolvedValue('r1');
    await openBrief(MARKED);
    await waitFor(() => expect(getPendingKernelRun).toHaveBeenCalledWith('brief-1'));
    expect(await screen.findByText(/waiting for your approval/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm brief' })).toBeNull();
  });

  it('is offered again once the waiting message was rejected, though the marker stays (prod walk, 2026-12-27)', async () => {
    await openBrief(MARKED);
    expect(await screen.findByRole('button', { name: 'Confirm brief' })).toBeTruthy();
    expect(screen.queryByText(/waiting for your approval/i)).toBeNull();
  });

  it('is not offered on a marked brief while the server could not say', async () => {
    getPendingKernelRun.mockRejectedValue(new Error('down'));
    await openBrief(MARKED);
    await waitFor(() => expect(getPendingKernelRun).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole('button', { name: 'Confirm brief' })).toBeNull();
  });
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

  it.each([
    ['is seen running, then fails', ['running', 'failed'], 'Reading the source failed. No proposals were made. raw'],
    ['has failed by the first refresh', ['failed'], 'Reading the source failed. No proposals were made. raw'],
    ['is cancelled', ['running', 'cancelled'], 'Reading the source was stopped. No proposals were made.'],
    ['finishes', ['running', 'completed'], 'The source was read. The proposals are below.'],
  ])('a read that %s: the off-screen status says so, once, instead of "Reading the source"', async (_name, statuses, text) => {
    const run = (status: string) => ({ version: 1, lastRun: { runId: 'r-4', status, createdAt: '2026-12-23T10:00:00.000Z', ...(status === 'failed' ? { error: { code: 'generation_failed', message: 'raw' } } : {}) } });
    getBriefSeeds.mockResolvedValueOnce({ version: 1, lastRun: null });
    for (const status of statuses.slice(0, -1)) getBriefSeeds.mockResolvedValueOnce(run(status));
    getBriefSeeds.mockResolvedValue(run(statuses[statuses.length - 1]!));
    announce(''); // nothing left from another test
    const said: string[] = [];
    startBriefSeeds.mockResolvedValue({ runId: 'r-4', reused: false });
    vi.mocked(toast.success).mockImplementationOnce((m) => { said.push(m); announce(m); return 0; }); // what the real toast does
    await openBrief(BRIEF);
    fireEvent.change(await screen.findByLabelText('Web address'), { target: { value: 'https://bakery.example/about' } });
    fireEvent.click(screen.getByRole('button', { name: /Read and propose/ }));
    await waitFor(() => expect(currentAnnouncements().polite).toContain(text), { timeout: 8_000 });
    expect(screen.getByText('Last read').closest('[aria-live]'), 'said a second time').toBeNull();
    expect(said.join()).toContain('Reading the source. Proposals appear here');
  }, 12_000);

  it.each([
    ['provider_timed_out', 'Google', 'Google is not answering right now. Try again in a few minutes.'],
    ['provider_unavailable', 'Google', 'Google is not answering right now. Try again in a few minutes.'],
    ['provider_unavailable', undefined, 'The AI provider is not answering right now. Try again in a few minutes.'],
  ])('a read the provider failed (%s, named %s) says who is not answering', async (code, provider, text) => {
    getBriefSeeds.mockResolvedValue({ version: 1, lastRun: { runId: 'r-6', status: 'failed', createdAt: '2026-12-23T10:00:00.000Z', error: { code, message: 'Provider 5xx.', ...(provider ? { provider } : {}) } } });
    await openBrief(BRIEF);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByText('Provider 5xx.')).toBeNull();
  });

  it('a failure from an earlier visit is not announced', async () => {
    getBriefSeeds.mockResolvedValue({ version: 1, lastRun: { runId: 'r-5', status: 'failed', createdAt: '2026-12-22T10:00:00.000Z', error: { code: 'generation_failed', message: 'An earlier failure' } } });
    const before = currentAnnouncements().polite;
    await openBrief(BRIEF);
    await screen.findByText('An earlier failure');
    expect(currentAnnouncements().polite).toBe(before);
  });
});

// CMP-06 (ADR 1274 D2) — the messaging kernel written by hand: it is sent with the
// brief version and the kernel the person started from, a conflict keeps what was
// typed, and the fields every channel needs must be filled before it can be saved.
describe('BriefEditor — the messaging kernel edited by hand (CMP-06)', () => {
  const field = (name: string | RegExp): HTMLInputElement => screen.getByLabelText(name) as HTMLInputElement;

  it('sends the edit with the version and the kernel it began from; empty objection pairs are dropped', async () => {
    putKernel.mockImplementation(async () => ({ ...CONFIRMED, kernel: { ...KERNEL, headline: 'Ice cold, all day.' } }));
    await openBrief(CONFIRMED);
    fireEvent.click(screen.getByRole('button', { name: /^edit$/i }));
    expect(field('Headline').value).toBe('Cold water all day.');
    fireEvent.change(field('Headline'), { target: { value: '  Ice cold, all day. ' } });
    fireEvent.click(screen.getByRole('button', { name: /add an objection/i }));
    fireEvent.change(field('Objection 1'), { target: { value: 'Too heavy' } });
    fireEvent.change(field('Response to objection 1'), { target: { value: 'It weighs 300 g.' } });
    fireEvent.click(screen.getByRole('button', { name: /add an objection/i }));
    fireEvent.change(field('Objection 2'), { target: { value: 'No answer given' } });
    fireEvent.click(screen.getByRole('button', { name: /save core message/i }));
    await waitFor(() => expect(putKernel).toHaveBeenCalledTimes(1));
    const [id, body] = putKernel.mock.calls[0]!;
    expect(id).toBe('brief-1');
    expect(body).toEqual({
      kernel: { headline: 'Ice cold, all day.', supportingStatement: 'One bottle.', proofPoints: ['24 h cold'], primaryCta: 'Learn more', secondaryCta: '', tone: 'plain',
        objections: [{ objection: 'Too heavy', response: 'It weighs 300 g.' }] },
      expectedVersion: 1, expectedKernelAt: KERNEL.generatedAt,
    });
    await waitFor(() => expect(screen.queryByRole('button', { name: /save core message/i })).toBeNull());
  });

  it('a 409 from the route is said on screen as a conflict, and the typed text stays in the form', async () => {
    // The REAL client call, against the route's 409: its mapping to a conflict is part of this.
    const real = await vi.importActual<typeof C>('../campaignBriefClient.js');
    putKernel.mockImplementation(real.putKernel);
    await openBrief(CONFIRMED);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 'conflict', message: 'The brief changed.' }), { status: 409, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      fireEvent.click(screen.getByRole('button', { name: /^edit$/i }));
      fireEvent.change(field('Headline'), { target: { value: 'Mine' } });
      fireEvent.click(screen.getByRole('button', { name: /save core message/i }));
      expect(await screen.findByText(/changed while you were editing/i)).toBeTruthy();
      expect(field('Headline').value).toBe('Mine');
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toMatch(/\/briefs\/brief-1\/kernel$/);
      expect(init.method).toBe('PUT');
    } finally { vi.unstubAllGlobals(); }
  });

  it('any other refusal is a plain failure, not a conflict', async () => {
    putKernel.mockRejectedValue(new Error('boom'));
    await openBrief(CONFIRMED);
    fireEvent.click(screen.getByRole('button', { name: /^edit$/i }));
    fireEvent.click(screen.getByRole('button', { name: /save core message/i }));
    expect(await screen.findByText(/could not be saved/i)).toBeTruthy();
    expect(screen.queryByText(/changed while you were editing/i)).toBeNull();
  });

  it('a required field left empty blocks the save and is named', async () => {
    await openBrief(CONFIRMED);
    fireEvent.click(screen.getByRole('button', { name: /^edit$/i }));
    fireEvent.change(field('Headline'), { target: { value: '  ' } });
    fireEvent.change(field('Core message proof points'), { target: { value: '\n' } });
    expect((screen.getByRole('button', { name: /save core message/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Still needed: Headline, Core message proof points.')).toBeTruthy();
  });

  it('shows the objections and says a hand-written kernel was written by hand', async () => {
    await openBrief({ ...CONFIRMED, kernel: { ...KERNEL, editedBy: 'u-1', objections: [{ objection: 'Too heavy', response: 'It weighs 300 g.' }] } });
    expect(screen.getByText('Too heavy')).toBeTruthy();
    expect(screen.getByText('It weighs 300 g.')).toBeTruthy();
    expect(screen.getByText(/written by hand/i)).toBeTruthy();
  });

  it('with no kernel yet, one can be written from scratch (expectedKernelAt null)', async () => {
    putKernel.mockImplementation(async () => CONFIRMED);
    await openBrief(BRIEF);
    fireEvent.click(screen.getByRole('button', { name: /write it yourself/i }));
    fireEvent.change(field('Headline'), { target: { value: 'H' } });
    fireEvent.change(field('Supporting statement'), { target: { value: 'S' } });
    fireEvent.change(field('Core message proof points'), { target: { value: 'P1\nP2' } });
    fireEvent.change(field('CTA'), { target: { value: 'Buy' } });
    fireEvent.change(field('Tone'), { target: { value: 'warm' } });
    fireEvent.click(screen.getByRole('button', { name: /save core message/i }));
    await waitFor(() => expect(putKernel).toHaveBeenCalledTimes(1));
    expect(putKernel.mock.calls[0]![1]).toMatchObject({ kernel: { proofPoints: ['P1', 'P2'], objections: [] }, expectedVersion: 1, expectedKernelAt: null });
  });
});

// Found on the 2026-12-22 production walk: since ADR 0941 every brief has a
// DRAFT campaign from ignition, so the chip said "Finalized" on a campaign that
// never was. It claims Finalized only when the campaign has `finalizedAt`.
describe('BriefEditor — the linked-campaign chip says Finalized only when it is', () => {
  it('a draft campaign shows a neutral chip, still linking to the campaign', async () => {
    findCampaignForBrief.mockResolvedValue({ id: 'camp-1', name: 'Spring launch', finalized: false });
    await openBrief(BRIEF);
    const chip = await screen.findByRole('link', { name: 'Campaign → Spring launch' });
    expect(chip.getAttribute('href')).toBe('/campaign-studio/campaigns/camp-1');
    expect(screen.queryByText(/Finalized →/)).toBeNull();
  });

  it('a finalized campaign shows Finalized', async () => {
    findCampaignForBrief.mockResolvedValue({ id: 'camp-1', name: 'Spring launch', finalized: true });
    await openBrief(CONFIRMED);
    const chip = await screen.findByRole('link', { name: 'Finalized → Spring launch' });
    expect(chip.getAttribute('href')).toBe('/campaign-studio/campaigns/camp-1');
  });
});
