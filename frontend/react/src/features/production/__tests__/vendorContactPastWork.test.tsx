/**
 * unique-kill: frontend/react/src/features/production/ProductionPage.tsx — a vendor website with a javascript address rendered as a link, or a cleared email omitted in place of sent as null
 *
 * Campaign Studio PRO-02 — vendor contact and past work on the form and the table.
 *
 * Sabotages (each run, each red): a stored project's id replaced on save reds 2; a
 * cleared email omitted instead of sent as null reds 3; a `javascript:` website
 * rendered as a link reds 5; the past-work list not sent reds 2 and 3; repeated
 * lines kept reds 2.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
import type { Vendor } from '../productionClient.js';

const { listOrgs, listVendors, listPlans, updateVendor, createVendor, useFeatureAccess } = vi.hoisted(() => ({
  listOrgs: vi.fn(), listVendors: vi.fn(), listPlans: vi.fn(), updateVendor: vi.fn(), createVendor: vi.fn(), useFeatureAccess: vi.fn(),
}));
vi.mock('../productionClient.js', async (orig) => ({
  ...(await orig<typeof import('../productionClient.js')>()),
  listOrgs, listVendors, listPlans, updateVendor, createVendor,
}));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<typeof import('../../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureAccess,
}));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ProductionPage } from '../ProductionPage.js';
import { pastProjectsFromLines, safeWebsiteHref } from '../productionClient.js';

const VENDOR: Vendor = {
  vendorId: 'v1', orgId: 'org1', type: 'agency', name: 'Acme Films', contractStatus: 'active',
  contactEmail: 'hello@acme.test', website: 'https://acme.test/work',
  capabilities: [], priceRanges: [], portfolioAssetTokens: [],
  pastProjects: [{ projectId: 'p-77', name: 'Spring launch reel', completedAt: '2026-03-01' }],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const mount = async (vendors: Vendor[] = [VENDOR]): Promise<void> => {
  listVendors.mockResolvedValue(vendors);
  render(<MemoryRouter initialEntries={['/production']}><ProductionPage /></MemoryRouter>);
  await act(async () => {});
  await screen.findByText(vendors[0]!.name);
};
const payload = (): Record<string, unknown> => updateVendor.mock.calls[0]![2] as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  useFeatureAccess.mockReturnValue(makeFeatureAccess());
  listOrgs.mockResolvedValue([{ orgId: 'org1', name: 'Org One' }]);
  listPlans.mockResolvedValue([]);
  updateVendor.mockResolvedValue(VENDOR);
  createVendor.mockResolvedValue(VENDOR);
});
afterEach(cleanup);

describe('PRO-02 — vendor contact and past work', () => {
  it('1. the table shows the email and website as links and names the past work', async () => {
    await mount();
    expect((screen.getByRole('link', { name: 'hello@acme.test' }) as HTMLAnchorElement).getAttribute('href')).toBe('mailto:hello@acme.test');
    const site = screen.getByRole('link', { name: 'https://acme.test/work' }) as HTMLAnchorElement;
    expect(site.getAttribute('href')).toBe('https://acme.test/work');
    expect(site.getAttribute('rel')).toBe('noopener noreferrer');
    expect(screen.getByText('Spring launch reel')).toBeTruthy();
  });

  it('2. editing past work keeps a stored project\'s id and date, and adds a new one', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: /edit/i }));
    const dialog = await screen.findByRole('dialog');
    const past = within(dialog).getByLabelText(/^Past work/) as HTMLTextAreaElement;
    expect(past.value).toBe('Spring launch reel');
    fireEvent.change(past, { target: { value: 'Spring launch reel\n\n  Packaging shoot  \nspring launch reel' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /save/i }));
    await waitFor(() => expect(updateVendor).toHaveBeenCalledTimes(1));
    expect(payload().pastProjects).toEqual([
      { projectId: 'p-77', name: 'Spring launch reel', completedAt: '2026-03-01' },
      { projectId: 'manual-packaging-shoot', name: 'Packaging shoot' },
    ]);
    expect(payload().contactEmail).toBe('hello@acme.test');
    expect(payload().website).toBe('https://acme.test/work');
  });

  it('3. clearing the email and website on edit sends null; create with none sends no key', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: /edit/i }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/^Contact email/), { target: { value: '' } });
    fireEvent.change(within(dialog).getByLabelText(/^Website/), { target: { value: '  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /save/i }));
    await waitFor(() => expect(updateVendor).toHaveBeenCalledTimes(1));
    expect(payload().contactEmail).toBeNull();
    expect(payload().website).toBeNull();
    cleanup();
    await mount();
    fireEvent.click(screen.getByRole('button', { name: /add vendor/i }));
    const create = await screen.findByRole('dialog');
    fireEvent.change(within(create).getByLabelText(/^Name/), { target: { value: 'New Co' } });
    fireEvent.click(within(create).getByRole('button', { name: /save/i }));
    await waitFor(() => expect(createVendor).toHaveBeenCalledTimes(1));
    const created = createVendor.mock.calls[0]![1] as Record<string, unknown>;
    expect('contactEmail' in created).toBe(false);
    expect('website' in created).toBe(false);
    expect(created.pastProjects).toEqual([]);
  });

  it('4. a vendor with neither shows a dash, not an empty link', async () => {
    await mount([(({ contactEmail: _e, website: _w, ...rest }) => ({ ...rest, name: 'Bare Co', pastProjects: [] }))(VENDOR) satisfies Vendor]);
    expect(screen.queryAllByRole('link', { name: /@|https?:/ })).toEqual([]);
  });

  it('5. a website is a link only when it is plain http(s)', async () => {
    expect(safeWebsiteHref('https://acme.test')).toBe('https://acme.test/');
    expect(safeWebsiteHref('javascript:alert(1)')).toBeNull();
    expect(safeWebsiteHref('acme.test')).toBeNull();
    expect(safeWebsiteHref(undefined)).toBeNull();
    await mount([(({ contactEmail: _e, ...rest }) => ({ ...rest, name: 'Odd Co', website: 'javascript:alert(1)' }))(VENDOR) satisfies Vendor]);
    expect(screen.getByText('javascript:alert(1)').closest('a')).toBeNull(); // shown as text
  });

  it('6. pastProjectsFromLines: ids are stable for a name, across saves', () => {
    const first = pastProjectsFromLines('Rebrand sprint', []);
    expect(first).toEqual([{ projectId: 'manual-rebrand-sprint', name: 'Rebrand sprint' }]);
    expect(pastProjectsFromLines('Rebrand sprint\nNew film', first)).toEqual([...first, { projectId: 'manual-new-film', name: 'New film' }]);
    expect(pastProjectsFromLines('  \n', first)).toEqual([]);
  });
});
