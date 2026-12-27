/**
 * UX_UPGRADE-campaign-brief ROUND 2 — money truth, merge-preserving saves, and
 * failure honesty.
 *
 *  - CB-SP-3: the budget editor derives its exponent from the CURRENCY — a JPY
 *    total of 500000 minor units IS ¥500,000 and renders as "500000", not the
 *    /100 "5000".
 *  - CB-SP-4: a save with an empty total must NOT wipe the invisible
 *    perChannel allocations (agent-written data died on human save).
 *  - CB-SP-5: when the dirty save fails, Save&Validate must NOT go on to
 *    validate the stale stored brief.
 *  - CB-SP-6: failed org reads must not render "No organization yet".
 *  - CB-SP-2: a personas load failure resolves the loading sentinel (the R1
 *    briefs fix, finally applied to the second tab).
 *  - CB-SP-1: the delete confirm discloses the finalized-campaign orphan ONLY
 *    when one exists; a probe failure degrades to the base body.
 *
 * Wave 30 (grade-tests): CB-SP-5's "validate never ran" read now follows its
 * positive control (the save error is on screen) instead of a single flush; the
 * fixture is a full typed row (no casts).
 *  - CB-MONEY-2 (ADR 0156 Phase 4, fixed by 8824006a2; the wave-30 `it.fails` pin
 *    is retired): per-channel allocations read in major units with the STORED
 *    currency's exponent, a pending currency edit cannot relabel them, and a brief
 *    with no currency gets no invented one.
 *  - ADR 1020 D8: a kernel waiting for approval is said and linked, with no
 *    "no kernel yet" prompt beside it; a stale kernel says what it means.
 * Sabotage-witnessed: the exponent conversions both ways, the JPY render, the
 * perChannel-preserving save, the Save&Validate abort, the orgs/personas failure
 * cards, the delete disclosure (both polarities) and the rename shape/blank/Escape.
 * Wave 111 adds: the allocation line formatted with the stored vs the edited
 * currency, with USD for every currency, as the raw integer, with a "minor
 * units" label; the pending-kernel notice, its run link, the brief id it asks
 * for, the "no kernel yet" suppression, and the stale explanation.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { CampaignBrief, MessagingKernel } from '../campaignBriefClient.js';
import { currencyExponent, minorToMajorString, majorToMinor } from '../budgetUnits.js';

type Client = typeof import('../campaignBriefClient.js');
const listBriefs = vi.fn<Client['listBriefs']>();
const updateBrief = vi.fn<Client['updateBrief']>();
const validateBriefById = vi.fn<Client['validateBriefById']>();
const listPersonas = vi.fn<Client['listPersonas']>();
const listOrgs = vi.fn<Client['listOrgs']>();
const findCampaignForBrief = vi.fn<Client['findCampaignForBrief']>();
const getPendingKernelRun = vi.fn<Client['getPendingKernelRun']>();

// The collection selector reads the current client's KB through its own client.
vi.mock('../../kb/kbClient.js', () => ({ listCollections: vi.fn(async () => []) }));

vi.mock('../campaignBriefClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    // ADR 1272 — the editor's Start-from-a-source section reads the brief's last seeds run.
    getBriefSeeds: async () => ({ lastRun: null, version: 1 }),
    listBriefs: (...a: Parameters<Client['listBriefs']>) => listBriefs(...a),
    updateBrief: (...a: Parameters<Client['updateBrief']>) => updateBrief(...a),
    validateBriefById: (...a: Parameters<Client['validateBriefById']>) => validateBriefById(...a),
    listPersonas: (...a: Parameters<Client['listPersonas']>) => listPersonas(...a),
    listOrgs: (...a: Parameters<Client['listOrgs']>) => listOrgs(...a),
    listBrands: vi.fn(async () => []),
    deleteBrief: vi.fn(async () => {}),
    findCampaignForBrief: (...a: Parameters<Client['findCampaignForBrief']>) => findCampaignForBrief(...a),
    getPendingKernelRun: (...a: Parameters<Client['getPendingKernelRun']>) => getPendingKernelRun(...a),
  };
});
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { CampaignBriefPage } from '../CampaignBriefPage.js';

const BRIEF: CampaignBrief = {
  id: 'brief-1', tenantId: 't', orgId: 'org-1', name: 'Spring launch', objective: 'Grow trials',
  personaIds: [], productName: 'Widget', productDescription: '', industryVertical: '',
  channels: [{ type: 'email_sequence', enabled: false, config: {} }],
  messaging: { primaryValueProp: '', toneOverride: '', proofPoints: [], ctaStrategy: '' },
  status: 'draft', kernelStale: false, createdBy: 'u', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

async function openDetail(): Promise<void> {
  render(<MemoryRouter><CampaignBriefPage /></MemoryRouter>);
  await act(async () => {});
  fireEvent.click(await screen.findByRole('button', { name: /spring launch/i }));
  await screen.findByRole('button', { name: /^Save$/ });
}

beforeEach(() => {
  listBriefs.mockReset().mockResolvedValue([BRIEF]);
  updateBrief.mockReset().mockResolvedValue(BRIEF);
  validateBriefById.mockReset().mockResolvedValue({ valid: true, issues: [], enabledChannels: [] });
  listPersonas.mockReset().mockResolvedValue([]);
  listOrgs.mockReset().mockResolvedValue([{ orgId: 'org-1', name: 'Acme' }]);
  findCampaignForBrief.mockReset().mockResolvedValue(null);
  getPendingKernelRun.mockReset().mockResolvedValue(null);
});
afterEach(cleanup);

describe('CB-SP-3 — the budget exponent belongs to the currency', () => {
  it('unit: JPY has 0 decimals, USD 2, KWD 3; unknown/absent default to 2', () => {
    expect(currencyExponent('JPY')).toBe(0);
    expect(currencyExponent('USD')).toBe(2);
    expect(currencyExponent('KWD')).toBe(3);
    expect(currencyExponent(undefined)).toBe(2);
    expect(currencyExponent('NOPE')).toBe(2);
    expect(minorToMajorString(500000, 'JPY')).toBe('500000');
    expect(minorToMajorString(500000, 'USD')).toBe('5000');
    expect(majorToMinor('5000', 'JPY')).toBe(5000);
    expect(majorToMinor('5000', 'USD')).toBe(500000);
  });

  it('a stored JPY budget renders whole in the editor — not /100', async () => {
    listBriefs.mockResolvedValue([{ ...BRIEF, budget: { totalMinor: 500000, currency: 'JPY' } }]);
    await openDetail();
    const field = screen.getByLabelText(/Total budget/i) as HTMLInputElement;
    expect(field.value).toBe('500000');
  });
});

// CB-MONEY-2 — allocations use the same stored ISO minor-unit exponent as
// the total, with localized currency display when the brief names a currency.
describe('CB-MONEY-2 — per-channel allocations render in major units', () => {
  it('a USD 150000-minor allocation reads 1500, not 150000', async () => {
    listBriefs.mockResolvedValue([{ ...BRIEF, budget: { currency: 'USD', perChannel: { ad_variants: 150000 } } }]);
    await openDetail();
    // The allocation line rendered (setup reached the subject)…
    const line = screen.getByText((_c, el) => el?.tagName === 'P' && /150000|1,?500/.test(el.textContent ?? ''));
    // …and it carries the major amount, never the minor integer.
    expect(line.textContent).not.toMatch(/150000/);
    expect(line.textContent).toMatch(/1,?500/);
    expect(line.textContent).not.toMatch(/minor units/);
    const persistedAllocation = line.textContent;
    fireEvent.change(screen.getByLabelText(/^Currency/i), { target: { value: 'JPY' } });
    expect(line.textContent).toBe(persistedAllocation); // a pending edit cannot relabel stored money
  });

  // Amounts are bounded on both sides: the raw minor integer (150000) contains
  // "1500", so an unbounded /1500/ passed a line that printed the stored integer.
  it.each([
    { currency: 'JPY', amount: /150,000(?![\d.])/ },
    { currency: 'KWD', amount: /150\.000(?!\d)/ },
    { currency: undefined, amount: /Ad variants: 1500$/ },
  ])('uses the stored $currency exponent without inventing a currency', async ({ currency, amount }) => {
    listBriefs.mockResolvedValue([{ ...BRIEF, budget: { ...(currency ? { currency } : {}), perChannel: { ad_variants: 150000 } } }]);
    await openDetail();
    const line = screen.getByText((_c, el) => el?.tagName === 'P' && /Per-channel plan/.test(el.textContent ?? ''));
    expect(line.textContent).toMatch(amount);
    expect(line.textContent).not.toMatch(/150000/);
    expect(line.textContent).not.toMatch(/minor units/);
    // None of these is USD, so no row may carry a dollar sign or the USD code.
    expect(line.textContent).not.toMatch(/\$|USD/);
  });
});

describe('CB-SP-4 — a save never wipes what the editor does not show', () => {
  it('an empty total preserves the invisible perChannel allocations', async () => {
    listBriefs.mockResolvedValue([{ ...BRIEF, budget: { perChannel: { ad_variants: 1000 } } }]);
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }));
    await act(async () => {});
    const patch = updateBrief.mock.calls[0]?.[1];
    // The old code sent budget:null here — destroying the allocations.
    expect(patch?.budget).toEqual({ perChannel: { ad_variants: 1000 } });
  });
});

describe('CB-SP-5 — a failed save aborts Save&Validate', () => {
  it('does not validate the stale stored brief', async () => {
    updateBrief.mockRejectedValue(new Error('save exploded'));
    await openDetail();
    fireEvent.change(screen.getByLabelText(/Objective/i), { target: { value: 'Changed objective' } });
    fireEvent.click(screen.getByRole('button', { name: /Save & validate/i }));
    await act(async () => {});
    expect(updateBrief).toHaveBeenCalled();
    // Positive control FIRST: the failed save has settled and is on screen…
    expect(await screen.findByText('save exploded')).toBeTruthy();
    // …and only then: the old code swallowed the failure and validated anyway —
    // reporting on a document that is not the one on screen.
    expect(validateBriefById).not.toHaveBeenCalled();
  });
});

describe('CB-SP-6 — failed reads are not empty states', () => {
  it('a failed orgs read never claims "No organization yet"', async () => {
    listOrgs.mockRejectedValue(new Error('boom'));
    listBriefs.mockResolvedValue([]);
    render(<MemoryRouter><CampaignBriefPage /></MemoryRouter>);
    await act(async () => {});
    expect(await screen.findByText(/Couldn't load your organizations/)).toBeTruthy();
    expect(screen.queryByText(/No organization yet/)).toBeNull();
  });
});

describe('CB-SP-2 — the personas tab resolves its loading sentinel on failure', () => {
  it('renders the load-failed card, not an eternal skeleton', async () => {
    listPersonas.mockRejectedValue(new Error('personas exploded'));
    render(<MemoryRouter initialEntries={['/?tab=personas']}><CampaignBriefPage /></MemoryRouter>);
    await act(async () => {});
    expect(await screen.findByText('personas exploded')).toBeTruthy();
    expect(screen.queryByText(/Loading personas/)).toBeNull();
  });
});

describe('CB-SP-1 — the delete confirm discloses the finalized-campaign orphan', () => {
  async function openDeleteDialog(): Promise<HTMLElement> {
    render(<MemoryRouter><CampaignBriefPage /></MemoryRouter>);
    await act(async () => {});
    await screen.findByRole('button', { name: /spring launch/i });
    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    const dialog = await screen.findByRole('dialog');
    await act(async () => {});
    return dialog;
  }

  it('discloses when a finalized campaign exists', async () => {
    findCampaignForBrief.mockResolvedValue({ id: 'camp-1', name: 'Big Campaign', finalized: true });
    const dialog = await openDeleteDialog();
    expect(within(dialog).getByText(/Big Campaign/)).toBeTruthy();
    expect((dialog.textContent ?? '')).toMatch(/never be re-finalized/);
    // The base body stays — this adds, not replaces.
    expect((dialog.textContent ?? '')).toMatch(/cannot be undone/i);
  });

  it('polarity: no linked campaign → the base body only', async () => {
    findCampaignForBrief.mockResolvedValue(null);
    const dialog = await openDeleteDialog();
    expect((dialog.textContent ?? '')).not.toMatch(/re-finalized/);
  });

  it('a probe failure degrades to the base body — never a false claim either way', async () => {
    findCampaignForBrief.mockRejectedValue(new Error('probe boom'));
    const dialog = await openDeleteDialog();
    expect((dialog.textContent ?? '')).toMatch(/cannot be undone/i);
    expect((dialog.textContent ?? '')).not.toMatch(/re-finalized/);
  });
});

describe('R3 CB-G3 — the un-renameable brief gets an inline rename', () => {
  it('renames via a name-only patch (never the big save shape) and refuses a blank', async () => {
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: /rename brief/i }));
    const input = screen.getByRole('textbox', { name: /rename brief/i }) as HTMLInputElement;
    expect(input.value).toBe('Spring launch'); // pre-filled, not blank
    fireEvent.change(input, { target: { value: 'Autumn launch' } });
    const form = input.closest('form')!;
    fireEvent.click(within(form as HTMLElement).getByRole('button', { name: /^Save$/i }));
    await act(async () => {});
    expect(updateBrief).toHaveBeenCalledWith('brief-1', { name: 'Autumn launch' }); // name ONLY
    // Blank refuses locally: the rename form's save disables.
    fireEvent.click(screen.getByRole('button', { name: /rename brief/i }));
    const again = screen.getByRole('textbox', { name: /rename brief/i }) as HTMLInputElement;
    fireEvent.change(again, { target: { value: '   ' } });
    const renameSave = within(again.closest('form') as HTMLElement).getByRole('button', { name: /^Save$/i });
    expect((renameSave as HTMLButtonElement).disabled).toBe(true);
  });

  it('Escape cancels without a write', async () => {
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: /rename brief/i }));
    // A changed draft, so an Escape that saved would have something to write.
    const input = screen.getByRole('textbox', { name: /rename brief/i });
    fireEvent.change(input, { target: { value: 'Autumn launch' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    await act(async () => {});
    expect(screen.queryByRole('textbox', { name: /rename brief/i })).toBeNull();
    expect(updateBrief).not.toHaveBeenCalled();
  });
});

describe('ADR 1020 D8 — a kernel waiting for approval, and a stale one, are explained', () => {
  const KERNEL: MessagingKernel = { headline: 'Pick faster', supportingStatement: 'Save hours', proofPoints: ['40%'], primaryCta: 'Demo', secondaryCta: '', tone: 'direct', channelTones: {}, sourceDocIds: [], generatedAt: '2026-10-31T00:00:00.000Z' };

  it('while a kernel run waits, the page says so, links to the run, and does not invite a second generation', async () => {
    getPendingKernelRun.mockResolvedValue('run-77');
    await openDetail();
    await act(async () => {});
    expect(getPendingKernelRun).toHaveBeenCalledWith('brief-1');
    const link = await screen.findByRole('link', { name: /review it/i });
    expect(link.getAttribute('href')).toBe('/runs/run-77');
    // "the page says so": the waiting notice itself, not only its link.
    expect(screen.getByText(/is waiting for your approval/i)).toBeTruthy();
    expect(screen.queryByText(/No core message yet/i)).toBeNull();
  });

  it('polarity: nothing pending → the usual "no kernel yet" prompt, no notice', async () => {
    await openDetail();
    await act(async () => {});
    expect(screen.queryByRole('link', { name: /review it/i })).toBeNull();
    expect(screen.getByText(/No core message yet/i)).toBeTruthy();
  });

  it('a stale kernel says what it means for generation', async () => {
    listBriefs.mockResolvedValue([{ ...BRIEF, kernel: KERNEL, kernelStale: true }]);
    await openDetail();
    await act(async () => {});
    expect(screen.getByText(/won’t use it until you regenerate/i)).toBeTruthy();
  });
});
