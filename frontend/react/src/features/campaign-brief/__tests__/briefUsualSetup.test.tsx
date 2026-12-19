/**
 * unique-kill: frontend/react/src/features/campaign-brief/BriefUsualSetup.tsx — a new brief suggesting another client's brand or persona, a deleted one, or sending a suggestion the person unticked.
 *
 * Campaign Studio CMP-09 (part) — a new brief starts with the client's usual
 * brand and personas. The pure chooser first, then the real page's dialog.
 *
 * Sabotage (each run, each red): the latest brief chosen across all clients;
 * the oldest brief chosen instead of the newest; a brand of another client
 * accepted; a deleted persona kept; an unticked item still sent; the unticked
 * set kept when the client changes; the dialog not sending the suggestions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { BrandRef, CampaignBrief, OrgRef, Persona } from '../campaignBriefClient.js';
import { chosenSetup, usualBriefSetup } from '../BriefUsualSetup.js';

const brief = (id: string, orgId: string, updatedAt: string, over: Partial<CampaignBrief> = {}): CampaignBrief => ({
  id, tenantId: 'tenant', orgId, name: `Brief ${id}`, objective: '', productName: '', productDescription: '', industryVertical: '',
  personaIds: [], channels: [], messaging: { primaryValueProp: '', toneOverride: '', proofPoints: [], ctaStrategy: '' },
  status: 'draft', kernelStale: false, createdBy: 'user', createdAt: updatedAt, updatedAt, ...over,
});
const persona = (id: string, orgId: string, name: string): Persona => ({
  id, tenantId: 'tenant', orgId, name, role: '', buyerStage: 'problem_aware', painPoints: [], objections: [], goals: [], demographics: '',
  createdBy: 'user', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
});
const BRANDS: BrandRef[] = [{ id: 'brand-a', orgId: 'org-a', name: 'A voice' }, { id: 'brand-a2', orgId: 'org-a', name: 'A second voice' }, { id: 'brand-b', orgId: 'org-b', name: 'B voice' }];
const PERSONAS: Persona[] = [persona('p-cfo', 'org-a', 'CFO'), persona('p-eng', 'org-a', 'Engineer'), persona('p-b', 'org-b', 'B buyer')];
const BRIEFS: CampaignBrief[] = [
  brief('old', 'org-a', '2026-11-01T00:00:00Z', { brandId: 'brand-a2', personaIds: ['p-eng'] }),
  brief('new', 'org-a', '2026-12-01T00:00:00Z', { brandId: 'brand-a', personaIds: ['p-cfo', 'p-gone', 'p-b'] }),
  // The newest brief overall belongs to ANOTHER client.
  brief('other', 'org-b', '2026-12-10T00:00:00Z', { brandId: 'brand-b', personaIds: ['p-b'] }),
];

describe('usualBriefSetup', () => {
  it('takes the brand and personas of this client\'s newest brief, dropping what is gone or another client\'s', () => {
    expect(usualBriefSetup('org-a', BRIEFS, BRANDS, PERSONAS)).toEqual({
      brand: { id: 'brand-a', name: 'A voice' },
      personas: [{ id: 'p-cfo', name: 'CFO' }],
      source: { kind: 'brief', name: 'Brief new' },
    });
  });
  it('never suggests a brand that belongs to another client, even when the brief names it', () => {
    const forged = [brief('x', 'org-a', '2026-12-05T00:00:00Z', { brandId: 'brand-b', personaIds: ['p-cfo'] })];
    const s = usualBriefSetup('org-a', forged, BRANDS, PERSONAS);
    expect(s.brand).toBeUndefined();
    expect(s.personas).toEqual([{ id: 'p-cfo', name: 'CFO' }]);
  });
  it('suggests no brand while the brand list is unknown', () => {
    const s = usualBriefSetup('org-a', BRIEFS, null, PERSONAS);
    expect(s.brand).toBeUndefined();
    expect(s.personas).toEqual([{ id: 'p-cfo', name: 'CFO' }]);
  });
  it('a client with no brief and exactly one brand starts with that brand; with two, with nothing', () => {
    expect(usualBriefSetup('org-b', [], BRANDS, PERSONAS)).toEqual({ brand: { id: 'brand-b', name: 'B voice' }, personas: [], source: { kind: 'only-brand' } });
    expect(usualBriefSetup('org-a', [], BRANDS, PERSONAS)).toEqual({ personas: [], source: null });
  });
  it('a latest brief with nothing usable suggests nothing', () => {
    expect(usualBriefSetup('org-a', [brief('bare', 'org-a', '2026-12-20T00:00:00Z')], BRANDS, PERSONAS)).toEqual({ personas: [], source: null });
  });
  it('sends only what stayed ticked', () => {
    const s = usualBriefSetup('org-a', BRIEFS, BRANDS, [...PERSONAS, persona('p-gone', 'org-a', 'Returned')]);
    expect(chosenSetup(s, new Set())).toEqual({ brandId: 'brand-a', personaIds: ['p-cfo', 'p-gone'] });
    expect(chosenSetup(s, new Set(['brand-a', 'p-gone']))).toEqual({ personaIds: ['p-cfo'] });
    expect(chosenSetup(s, new Set(['brand-a', 'p-cfo', 'p-gone']))).toEqual({});
  });
});

const listBriefs = vi.fn();
const createBrief = vi.fn();
vi.mock('../campaignBriefClient.js', async (orig) => ({
  ...await orig<Record<string, unknown>>(),
  listBriefs: (...args: unknown[]) => listBriefs(...args),
  createBrief: (...args: unknown[]) => createBrief(...args),
  listOrgs: vi.fn(async (): Promise<OrgRef[]> => [{ orgId: 'org-a', name: 'Client A' }, { orgId: 'org-b', name: 'Client B' }]),
  listBrands: vi.fn(async (): Promise<BrandRef[]> => BRANDS),
  listPersonas: vi.fn(async (): Promise<Persona[]> => PERSONAS),
  findCampaignForBrief: vi.fn(async () => null),
  getPendingKernelRun: vi.fn(async () => null),
}));
vi.mock('../../kb/kbClient.js', () => ({ listCollections: vi.fn(async () => []) }));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const { CampaignBriefPage } = await import('../CampaignBriefPage.js');

describe('the new-brief dialog', () => {
  beforeEach(() => { listBriefs.mockReset().mockResolvedValue(BRIEFS); createBrief.mockReset().mockResolvedValue(BRIEFS[1]); });
  afterEach(cleanup);
  const openDialog = async (): Promise<HTMLElement> => {
    render(<MemoryRouter><CampaignBriefPage /></MemoryRouter>);
    await act(async () => {});
    fireEvent.click(await screen.findByRole('button', { name: /New brief/i }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^Campaign name/), { target: { value: 'Spring push' } });
    return dialog;
  };

  it('ticks the usual brand and persona and sends them on create', async () => {
    const dialog = await openDialog();
    const box = await within(dialog).findByTestId('brief-usual-setup');
    expect(box.textContent).toContain('Brief new');
    expect((within(box).getByLabelText('Brand: A voice') as HTMLInputElement).checked).toBe(true);
    expect((within(box).getByLabelText('Persona: CFO') as HTMLInputElement).checked).toBe(true);
    expect(within(box).queryByLabelText(/B buyer|B voice|Engineer/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /^Create$/ }));
    await waitFor(() => expect(createBrief).toHaveBeenCalledWith({ orgId: 'org-a', name: 'Spring push', productName: '', brandId: 'brand-a', personaIds: ['p-cfo'] }));
  });

  it('an unticked suggestion is not sent', async () => {
    const dialog = await openDialog();
    fireEvent.click(await within(dialog).findByLabelText('Brand: A voice'));
    fireEvent.click(within(dialog).getByRole('button', { name: /^Create$/ }));
    await waitFor(() => expect(createBrief).toHaveBeenCalledWith({ orgId: 'org-a', name: 'Spring push', productName: '', personaIds: ['p-cfo'] }));
  });

  it('changing the client shows that client\'s own setup, fully ticked', async () => {
    const dialog = await openDialog();
    fireEvent.click(await within(dialog).findByLabelText('Persona: CFO'));
    fireEvent.change(within(dialog).getByLabelText(/^Organization/), { target: { value: 'org-b' } });
    expect((await within(dialog).findByLabelText('Brand: B voice') as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByLabelText('Persona: B buyer') as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).queryByLabelText('Brand: A voice')).toBeNull();
    // Back to the first client: what was unticked there does not stay unticked.
    fireEvent.change(within(dialog).getByLabelText(/^Organization/), { target: { value: 'org-a' } });
    expect((await within(dialog).findByLabelText('Persona: CFO') as HTMLInputElement).checked).toBe(true);
  });
});
