/**
 * unique-kill: frontend/react/src/features/brand/BrandParentField.tsx — a brand offered its own descendant or another organisation as parent, or inherited phrases named to the wrong brand
 *
 * Campaign Studio BRD-09 (part) — choose a brand's parent and see what it inherits.
 *
 * Sabotages (each run, each red): descendants offered as parents reds 1; another
 * organisation's brands offered reds 1; the chain limit dropped reds 2; the walk
 * crossing an organisation reds 2; the furthest source named reds 2; the parent
 * never sent reds 3 and 4; the parent sent on every save reds 4; the
 * not-inherited note dropped reds 3; a dead field shown reds 5.
 * Not tested: the parent being cleared when a new brand's organisation changes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react';
import '../../../i18n/index.js';
import type { Brand } from '../brandClient.js';

const listBrands = vi.fn();
const updateBrand = vi.fn();
vi.mock('../brandClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listBrands: () => listBrands(),
  updateBrand: (id: string, input: unknown) => updateBrand(id, input),
  createBrand: vi.fn(async () => ({})),
  deleteBrand: vi.fn(async () => {}),
  listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
  listBrandFonts: vi.fn(async () => []),
}));
vi.mock('../../../orgs/orgMembers.js', () => ({ loadOrgMembers: vi.fn(async () => []) }));

import { BrandPage } from '../BrandPage.js';
import { parentChoices, inheritedRules } from '../BrandParentField.js';

function brand(id: string, over: Partial<Brand> = {}): Brand {
  return {
    id, tenantId: 't1', orgId: 'org-1', name: id, description: '', status: 'active',
    voiceProfile: { voice: 'warm', formalityLevel: 3, guidelines: '', samplePhrases: [], avoidPhrases: [], toneRegisters: [] },
    keyPhrases: { approvedTaglines: [], bannedPhrases: [], valuePropositions: [], productDescriptors: [] },
    positioning: { tagline: '', elevatorPitch: '', differentiators: [], competitiveFrame: '' },
    channelVoiceRules: [], governance: { lockLevel: 'none', allowedEditors: [], requireApproval: false },
    createdBy: 'u', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', ...over,
  } as Brand;
}
const banned = (...p: string[]): Partial<Brand> => ({ keyPhrases: { approvedTaglines: [], bannedPhrases: p, valuePropositions: [], productDescriptors: [] } });

beforeEach(() => { listBrands.mockReset(); updateBrand.mockReset(); updateBrand.mockResolvedValue({}); });
afterEach(cleanup);

const openEditor = async (name: string): Promise<HTMLElement> => {
  render(<BrandPage />);
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }));
  return screen.findByRole('dialog');
};

describe('BRD-09 — parent choices and inherited rules', () => {
  it('1. offers same-organisation brands only, never the brand itself or one of its descendants', () => {
    const all = [
      brand('house'), brand('sub', { parentBrandId: 'house' }), brand('subsub', { parentBrandId: 'sub' }),
      brand('sibling'), brand('other-org', { orgId: 'org-2' }), brand('old', { status: 'archived' }),
    ];
    expect(parentChoices(all, 'org-1', 'house', '').map((b) => b.id)).toEqual(['sibling']);
    expect(parentChoices(all, 'org-1', 'sub', 'house').map((b) => b.id)).toEqual(['house', 'sibling']);
    expect(parentChoices(all, 'org-1', undefined, '').map((b) => b.id)).toEqual(['house', 'sibling', 'sub', 'subsub']);
    // An archived current parent stays listed so the field shows what is stored.
    expect(parentChoices(all, 'org-1', 'sibling', 'old').map((b) => b.id)).toContain('old');
  });

  it('2. inherited phrases add up the chain, name the nearest source, and stop at four ancestors and at another organisation', () => {
    const chain = [
      brand('a1', { name: 'A1', parentBrandId: 'a2', ...banned('cheap', 'shared'), channelVoiceRules: [{ channel: 'email_sequence', tone: '', samplePhrases: [], avoidPhrases: ['act now'] }] as Brand['channelVoiceRules'] }),
      brand('a2', { name: 'A2', parentBrandId: 'a3', ...banned('shared', 'free') }),
      brand('a3', { name: 'A3', parentBrandId: 'a4', ...banned('three') }),
      brand('a4', { name: 'A4', parentBrandId: 'a5', ...banned('four') }),
      brand('a5', { name: 'A5', ...banned('five') }),
    ];
    const r = inheritedRules(chain, 'org-1', 'a1');
    expect(r.banned).toEqual([{ phrase: 'cheap', from: 'A1' }, { phrase: 'shared', from: 'A1' }, { phrase: 'free', from: 'A2' }, { phrase: 'three', from: 'A3' }, { phrase: 'four', from: 'A4' }]);
    expect(r.avoid).toEqual([{ phrase: 'act now', from: 'A1' }]);
    const cross = [brand('p', { name: 'P', parentBrandId: 'x', ...banned('mine') }), brand('x', { orgId: 'org-2', ...banned('theirs') })];
    expect(inheritedRules(cross, 'org-1', 'p').banned).toEqual([{ phrase: 'mine', from: 'P' }]);
    const loop = [brand('l1', { parentBrandId: 'l2', ...banned('one') }), brand('l2', { parentBrandId: 'l1', ...banned('two') })];
    expect(inheritedRules(loop, 'org-1', 'l1').banned.map((x) => x.phrase)).toEqual(['one', 'two']);
    expect(inheritedRules(chain, 'org-1', '')).toEqual({ banned: [], avoid: [], unknownParent: false });
    expect(inheritedRules(chain, 'org-1', 'gone').unknownParent).toBe(true);
  });

  it('3. choosing a parent shows its rules and what is not inherited, and the save sends the parent', async () => {
    listBrands.mockResolvedValue([brand('house', { name: 'House', ...banned('cheap') }), brand('sub', { name: 'Sub brand' })]);
    const dialog = await openEditor('Sub brand');
    expect(within(dialog).queryByTestId('brand-inherited')).toBeNull();
    fireEvent.change(within(dialog).getByLabelText(/^Parent brand/), { target: { value: 'house' } });
    const inherited = within(dialog).getByTestId('brand-inherited');
    expect(inherited.textContent).toContain('“cheap”, from House');
    expect(inherited.textContent).toContain('Voice, positioning and visual rules are not inherited.');
    fireEvent.click(within(dialog).getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(updateBrand).toHaveBeenCalledTimes(1));
    expect(updateBrand.mock.calls[0]![0]).toBe('sub');
    expect((updateBrand.mock.calls[0]![1] as { parentBrandId?: string }).parentBrandId).toBe('house');
  });

  it('4. clearing the parent sends an empty value; a save that leaves it alone does not send it', async () => {
    listBrands.mockResolvedValue([brand('house', { name: 'House' }), brand('sub', { name: 'Sub brand', parentBrandId: 'house' })]);
    const dialog = await openEditor('Sub brand');
    expect((within(dialog).getByLabelText(/^Parent brand/) as HTMLSelectElement).value).toBe('house');
    fireEvent.click(within(dialog).getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(updateBrand).toHaveBeenCalledTimes(1));
    expect('parentBrandId' in (updateBrand.mock.calls[0]![1] as object)).toBe(false);
    cleanup();
    updateBrand.mockClear();
    const again = await openEditor('Sub brand');
    fireEvent.change(within(again).getByLabelText(/^Parent brand/), { target: { value: '' } });
    fireEvent.click(within(again).getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(updateBrand).toHaveBeenCalledTimes(1));
    expect((updateBrand.mock.calls[0]![1] as { parentBrandId?: string }).parentBrandId).toBe('');
  });

  it('5. with no other brand to choose and no parent set, the field is not shown', async () => {
    listBrands.mockResolvedValue([brand('only', { name: 'Only brand' })]);
    const dialog = await openEditor('Only brand');
    expect(within(dialog).queryByTestId('brand-parent')).toBeNull();
  });
});
