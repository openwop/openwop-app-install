/**
 * Campaign Studio BRD-01 — the brand's visual rules editor.
 *
 *   1. it shows the stored rules;
 *   2. Save sends the WHOLE object: lower-cased, de-duplicated colours, fonts, the logo
 *      rules, the disclaimer, the stored nudge bounds unchanged, and the brand's
 *      `updatedAt` as the concurrency guard;
 *   3. clearing everything sends `null`;
 *   4. what the server would silently drop blocks the save with a reason: a malformed
 *      colour, a font with CSS characters, a logo area off the canvas, a bad minimum;
 *   5. a refusal (403), a stale brand (409) and any other failure each show their own
 *      message, and the dialog stays open;
 *   6. the Brand page opens the dialog from a row.
 *
 * Sabotage (BrandVisualRulesDialog.tsx), run one at a time: dropping
 * `expectedUpdatedAt` reds 2; replacing the stored bounds with defaults reds 2; `{}`
 * for an empty form reds 3; skipping the colour check, the font check or the zone
 * bounds check each reds 4; no 403 branch reds 5.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import type { Brand, BrandCreativeLocks } from '../brandClient.js';

const listBrands = vi.fn();
const updateBrand = vi.fn();
vi.mock('../brandClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    listBrands: () => listBrands(),
    updateBrand: (id: string, input: unknown) => updateBrand(id, input),
    createBrand: vi.fn(async () => ({})),
    deleteBrand: vi.fn(async () => {}),
    listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
    listBrandFonts: vi.fn(async () => []),
  };
});
vi.mock('../../../orgs/orgMembers.js', () => ({ loadOrgMembers: vi.fn(async () => []) }));

import { BrandPage } from '../BrandPage.js';
import { BrandVisualRulesDialog, formOf, locksOf, problemsOf } from '../BrandVisualRulesDialog.js';

const LOCKS: BrandCreativeLocks = {
  logo: { required: true, zones: [{ x: 5, y: 5, w: 20, h: 10 }], minPx: 120 },
  textColours: ['#111111'], backgroundColours: ['#ffffff', '#f5f5f5'], fonts: ['Inter'],
  overrideBounds: { maxScale: 1.1, maxOffsetPct: 4 }, requiredDisclaimer: 'Terms apply.',
};
function brand(over: Partial<Brand> = {}): Brand {
  return {
    id: 'brand-1', tenantId: 't1', orgId: 'org-1', name: 'Acme Brand', description: '', status: 'active',
    voiceProfile: { voice: 'warm', formalityLevel: 3, guidelines: '', samplePhrases: [], avoidPhrases: [], toneRegisters: [] },
    keyPhrases: { approvedTaglines: [], bannedPhrases: [], valuePropositions: [], productDescriptors: [] },
    positioning: { tagline: '', elevatorPitch: '', differentiators: [], competitiveFrame: '' },
    channelVoiceRules: [],
    governance: { lockLevel: 'none', allowedEditors: [], requireApproval: false },
    creativeLocks: LOCKS,
    createdBy: 'u', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z',
    ...over,
  } as Brand;
}
const onClose = vi.fn();
const onSaved = vi.fn();
const mount = (b: Brand = brand()): void => { render(<BrandVisualRulesDialog brand={b} onClose={onClose} onSaved={onSaved} />); };
const box = (name: RegExp | string): HTMLInputElement => screen.getByLabelText(name) as HTMLInputElement;
const save = (): HTMLButtonElement => screen.getByRole('button', { name: /Save/ }) as HTMLButtonElement;
const failure = (status: number, message: string): Error => Object.assign(new Error(message), { status });

beforeEach(() => { vi.resetAllMocks(); });
afterEach(cleanup);

describe('BRD-01 — the visual rules editor', () => {
  it('1. shows the stored rules', () => {
    mount();
    expect(box('Every ad must show the logo').checked).toBe(true);
    expect(box(/^Smallest logo width/).value).toBe('120');
    expect(box('Left %').value).toBe('5');
    expect(box('Width %').value).toBe('20');
    expect(box(/^Allowed text colours/).value).toBe('#111111');
    expect(box(/^Allowed background colours/).value).toBe('#ffffff\n#f5f5f5');
    expect(box(/^Allowed fonts/).value).toBe('Inter');
    expect(box(/^Required disclaimer/).value).toBe('Terms apply.');
  });

  it('2. Save sends the whole object with the stored bounds and the concurrency guard', async () => {
    updateBrand.mockResolvedValue(brand());
    mount();
    fireEvent.change(box(/^Allowed text colours/), { target: { value: '#111111\n#ABCDEF, #abcdef\n' } });
    fireEvent.change(box(/^Allowed fonts/), { target: { value: 'Inter\nGeorgia, serif\nInter' } });
    fireEvent.change(box('Height %'), { target: { value: '12.5' } });
    fireEvent.change(box(/^Required disclaimer/), { target: { value: '  New terms apply.  ' } });
    fireEvent.click(save());
    await waitFor(() => expect(updateBrand).toHaveBeenCalledTimes(1));
    expect(updateBrand).toHaveBeenCalledWith('brand-1', {
      creativeLocks: {
        logo: { required: true, zones: [{ x: 5, y: 5, w: 20, h: 12.5 }], minPx: 120 },
        textColours: ['#111111', '#abcdef'], backgroundColours: ['#ffffff', '#f5f5f5'], fonts: ['Inter', 'Georgia, serif'],
        overrideBounds: { maxScale: 1.1, maxOffsetPct: 4 }, requiredDisclaimer: 'New terms apply.',
      },
      expectedUpdatedAt: '2026-10-02T00:00:00.000Z',
    });
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('3. clearing everything sends null', async () => {
    updateBrand.mockResolvedValue(brand());
    mount();
    fireEvent.click(box('Every ad must show the logo'));
    fireEvent.change(box(/^Smallest logo width/), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Remove logo area 1' }));
    for (const name of [/^Allowed text colours/, /^Allowed background colours/, /^Allowed fonts/, /^Required disclaimer/]) fireEvent.change(box(name), { target: { value: '' } });
    fireEvent.click(save());
    await waitFor(() => expect(updateBrand).toHaveBeenCalledWith('brand-1', { creativeLocks: null, expectedUpdatedAt: '2026-10-02T00:00:00.000Z' }));
  });

  it('4. what the server would drop blocks the save and says why', () => {
    mount();
    fireEvent.change(box(/^Allowed text colours/), { target: { value: '#111111\nred' } });
    expect(screen.getByText('“red” is not a hex colour (a # followed by six digits or letters a–f).')).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.change(box(/^Allowed text colours/), { target: { value: '#111' } });
    expect(save().disabled).toBe(false);

    fireEvent.change(box(/^Allowed fonts/), { target: { value: 'Inter; background:url(x)' } });
    expect(screen.getByText(/is not a font name/)).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.change(box(/^Allowed fonts/), { target: { value: 'Inter' } });

    fireEvent.change(box('Width %'), { target: { value: '99' } }); // 5 + 99 > 100
    expect(screen.getByText(/Logo area 1 must fit inside the ad/)).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.change(box('Width %'), { target: { value: '0' } });
    expect(save().disabled).toBe(true);
    fireEvent.change(box('Width %'), { target: { value: '20' } });
    expect(save().disabled).toBe(false);

    fireEvent.change(box(/^Smallest logo width/), { target: { value: '12.5' } });
    expect(screen.getByText('Enter a whole number from 0 to 2000.')).toBeTruthy();
    expect(save().disabled).toBe(true);
    expect(updateBrand).not.toHaveBeenCalled();
  });

  it('5. a refusal, a stale brand and any other failure each say so, and the dialog stays open', async () => {
    for (const [err, text] of [
      [failure(403, 'forbidden'), /do not have permission to change this brand's visual rules/],
      [failure(409, 'conflict'), /This brand changed since you opened it/],
      [failure(500, 'The store is unavailable.'), /The store is unavailable\./],
    ] as const) {
      updateBrand.mockRejectedValueOnce(err);
      mount();
      fireEvent.click(save());
      expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
      expect(save().disabled).toBe(false);
      cleanup();
    }
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('6. the Brand page opens the dialog from a row', async () => {
    listBrands.mockResolvedValue([brand()]);
    render(<BrandPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Visual rules' }));
    expect(await screen.findByRole('heading', { name: 'Visual rules for Acme Brand' })).toBeTruthy();
    expect(box(/^Required disclaimer/).value).toBe('Terms apply.');
  });

  it('the helpers: a brand with no rules is an empty form; limits are counted after de-duplication', () => {
    expect(formOf(undefined)).toEqual({ logoRequired: false, minPx: '', zones: [], textColours: '', backgroundColours: '', fonts: '', disclaimer: '' });
    expect(locksOf(formOf(undefined), undefined)).toBeNull();
    expect(locksOf({ ...formOf(undefined), fonts: 'Inter' }, undefined)).toEqual({ textColours: [], backgroundColours: [], fonts: ['Inter'], overrideBounds: { maxScale: 1.25, maxOffsetPct: 10 } });
    const many = Array.from({ length: 25 }, (_, i) => `#${String(i).padStart(6, '0')}`).join('\n');
    expect(problemsOf({ ...formOf(undefined), textColours: many })).toEqual([{ field: 'textColours', kind: 'too_many' }]);
    expect(problemsOf({ ...formOf(undefined), textColours: '#111\n#111\n#111' })).toEqual([]);
    expect(problemsOf({ ...formOf(undefined), zones: [{ x: '', y: '0', w: '10', h: '10' }] })).toEqual([{ field: 'zones', kind: 'bad_zone', index: 0 }]);
  });
});
