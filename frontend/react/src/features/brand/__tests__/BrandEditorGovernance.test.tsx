/**
 * UX_UPGRADE-brand — BR-G1 / BR-G2 / BR-G3.
 *
 *  - BR-G1: a save failure has to be visible INSIDE the dialog. It used to be
 *    reported to the parent page, which renders outside `ModalPortal` — i.e.
 *    behind the scrim — so a rejected save looked like a Save button that did
 *    nothing. The governance refusal ("only an org admin may edit it") is a
 *    genuinely useful sentence that no user had ever seen.
 *  - BR-G2: a locked brand states its rule up front rather than after five
 *    fieldsets of work.
 *  - BR-G3: the channel select cannot author a duplicate rule, because scoring
 *    resolves channels first-match-wins and the duplicate would be inert.
 *
 * Sabotage-witnessed (w52): `error={editorError}` → `null` (BR-G1 cases red);
 * closing the dialog in the save catch (stays-open red); swapping the full /
 * partial lock copy and showing it for `none` (BR-G2); offering used channels or
 * dropping the row's own channel (BR-G3, both selects checked).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act, within } from '@testing-library/react';
import type { Brand } from '../brandClient.js';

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

// ADR 0891 BR2UX-1 — a partial lock now lists the org's members to pick editors from.
vi.mock('../../../orgs/orgMembers.js', () => ({ loadOrgMembers: vi.fn(async () => []) }));

import { BrandPage, publishRuleOf } from '../BrandPage.js';

function brand(over: Partial<Brand> = {}): Brand {
  return {
    id: 'brand-1', tenantId: 't1', orgId: 'org-1', name: 'Acme Brand', description: 'The house voice', status: 'active',
    voiceProfile: { voice: 'warm', formalityLevel: 3, guidelines: '', samplePhrases: [], avoidPhrases: [], toneRegisters: [] },
    keyPhrases: { approvedTaglines: [], bannedPhrases: [], valuePropositions: [], productDescriptors: [] },
    positioning: { tagline: '', elevatorPitch: '', differentiators: [], competitiveFrame: '' },
    channelVoiceRules: [],
    governance: { lockLevel: 'none', allowedEditors: [], requireApproval: false },
    createdBy: 'user:someone-else', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

/** Open the editor for the first (only) brand in the list. */
async function openEditor(): Promise<void> {
  render(<BrandPage />);
  await act(async () => {});
  const row = await screen.findByRole('button', { name: /acme brand/i });
  fireEvent.click(row);
  await screen.findByRole('dialog');
}

beforeEach(() => {
  listBrands.mockReset();
  updateBrand.mockReset();
  listBrands.mockResolvedValue([brand()]);
  updateBrand.mockResolvedValue({});
});
afterEach(cleanup);

describe('brand editor — governance + failure visibility', () => {
  it('BR-G1: a rejected save shows its reason INSIDE the dialog', async () => {
    updateBrand.mockRejectedValue(new Error('This brand is locked — only an org admin may edit it.'));
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));

    const dialog = await screen.findByRole('dialog');
    // The server's sentence, where the user is actually looking — not in the
    // page behind the scrim.
    await waitFor(() =>
      expect(within(dialog).getByText(/only an org admin may edit it/i)).toBeTruthy());
  });

  it('BR-G1: the dialog stays open after a rejected save, so the work is not lost', async () => {
    updateBrand.mockRejectedValue(new Error('nope'));
    await openEditor();
    // Make some work to lose: an edit that exists only in the dialog's state.
    fireEvent.change(screen.getByLabelText(/^Brand name/), { target: { value: 'Acme Brand v2' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByText('nope')).toBeTruthy());
    // Still open, with the form state intact — a rejected save must not discard
    // the work. (The parent page also holds the message so it survives a
    // dismissal, which is why this scopes the query to the dialog.)
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(within(dialog).getByDisplayValue('Acme Brand v2')).toBeTruthy();
  });

  it('BR-G2: a fully-locked brand states who can save BEFORE the form', async () => {
    listBrands.mockResolvedValue([brand({ governance: { lockLevel: 'full', allowedEditors: [], requireApproval: false } })]);
    await openEditor();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/only an org admin can save changes/i)).toBeTruthy();
  });

  it('BR-G2: a partially-locked brand states the narrower rule', async () => {
    listBrands.mockResolvedValue([brand({ governance: { lockLevel: 'partial', allowedEditors: ['user:a'], requireApproval: false } })]);
    await openEditor();
    expect(within(screen.getByRole('dialog')).getByText(/creator, a listed editor, or an org admin/i)).toBeTruthy();
  });

  it('BR-G2: an unlocked brand says nothing — the notice is a signal, not decoration', async () => {
    await openEditor();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByText(/can save changes/i)).toBeNull();
  });

  it('BR-G3: the channel select never offers a channel another rule already uses', async () => {
    listBrands.mockResolvedValue([brand({
      channelVoiceRules: [
        { channel: 'email_sequence', tone: 'brisk', samplePhrases: [], avoidPhrases: [] },
        { channel: 'social_posts', tone: 'short', samplePhrases: [], avoidPhrases: [] },
      ],
    })]);
    await openEditor();
    const selects = screen.getAllByRole('combobox', { name: 'Channel' });
    expect(selects).toHaveLength(2);
    const offered = (i: number): string[] =>
      within(selects[i]!).getAllByRole('option').map((o) => o.getAttribute('value') ?? '');
    // Its own channel stays selectable …
    expect(offered(0)).toContain('email_sequence');
    // … but the one the OTHER rule holds is gone. Scoring is first-match-wins,
    // so a duplicate would be authored-but-inert.
    expect(offered(0)).not.toContain('social_posts');
    // Both directions: the second rule is held to the same rule.
    expect(offered(1)).toContain('social_posts');
    expect(offered(1)).not.toContain('email_sequence');
  });
});

// Campaign Studio BRD-06 — the publish rule has a control (it could only be set by API).
// Sabotages (each run, each red): the rule left out of the save payload reds 2 and 3;
// `requireApproval` dropped by the save reds 2; a threshold above 100 sent as typed reds 3;
// the control opening on 'off' for a brand with a rule reds 1.
describe('brand editor — the publish rule (BRD-06)', () => {
  const governanceSent = (): Record<string, unknown> => (updateBrand.mock.calls[0]![1] as { governance: Record<string, unknown> }).governance;

  it('1. the control opens on the stored rule and states its effect and its scope', async () => {
    listBrands.mockResolvedValue([brand({ governance: { lockLevel: 'none', allowedEditors: [], requireApproval: true, compliance: { blockPublish: 'threshold', blockThreshold: 75 } } })]);
    await openEditor();
    expect((screen.getByLabelText('Hold ads for approval') as HTMLSelectElement).value).toBe('threshold');
    expect((screen.getByLabelText(/Lowest score that may go out/) as HTMLInputElement).value).toBe('75');
    const effect = screen.getByTestId('publish-rule-effect').textContent ?? '';
    expect(effect).toContain('Ads scoring below 75 wait for approval.');
    expect(effect).toContain('This rule covers ads only.');
  });

  it('2. choosing "banned phrase" saves that rule and keeps the approval requirement', async () => {
    listBrands.mockResolvedValue([brand({ governance: { lockLevel: 'none', allowedEditors: [], requireApproval: true } })]);
    await openEditor();
    expect(screen.queryByLabelText(/Lowest score that may go out/)).toBeNull(); // no threshold unless asked
    fireEvent.change(screen.getByLabelText('Hold ads for approval'), { target: { value: 'critical' } });
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(updateBrand).toHaveBeenCalledTimes(1));
    expect(governanceSent()).toMatchObject({ requireApproval: true, compliance: { blockPublish: 'critical' } });
  });

  it('3. a threshold is saved as the number typed; out-of-range and blank values never reach the server as typed', async () => {
    listBrands.mockResolvedValue([brand({ governance: { lockLevel: 'none', allowedEditors: [], requireApproval: false, compliance: { blockPublish: 'critical' } } })]);
    await openEditor();
    fireEvent.change(screen.getByLabelText('Hold ads for approval'), { target: { value: 'threshold' } });
    fireEvent.change(screen.getByLabelText(/Lowest score that may go out/), { target: { value: '80' } });
    expect(screen.getByTestId('publish-rule-effect').textContent).toContain('Ads scoring below 80 wait for approval.');
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(updateBrand).toHaveBeenCalledTimes(1));
    expect(governanceSent().compliance).toEqual({ blockPublish: 'threshold', blockThreshold: 80 });
    // The field itself refuses these in a browser (min, max, whole numbers); the
    // payload builder holds the same line for anything that gets past it.
    expect(publishRuleOf('threshold', '250.7')).toEqual({ blockPublish: 'threshold', blockThreshold: 100 });
    expect(publishRuleOf('threshold', '-5')).toEqual({ blockPublish: 'threshold', blockThreshold: 0 });
    expect(publishRuleOf('threshold', '80.9')).toEqual({ blockPublish: 'threshold', blockThreshold: 80 });
    expect(publishRuleOf('threshold', '  ')).toEqual({ blockPublish: 'threshold', blockThreshold: 60 });
    expect(publishRuleOf('critical', '80')).toEqual({ blockPublish: 'critical' });
  });

  it('4. turning the rule off sends "off", not the old rule', async () => {
    listBrands.mockResolvedValue([brand({ governance: { lockLevel: 'none', allowedEditors: [], requireApproval: false, compliance: { blockPublish: 'threshold', blockThreshold: 40 } } })]);
    await openEditor();
    fireEvent.change(screen.getByLabelText('Hold ads for approval'), { target: { value: 'off' } });
    expect(screen.getByTestId('publish-rule-effect').textContent).toContain('Ads are not blocked on compliance.');
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(updateBrand).toHaveBeenCalledTimes(1));
    expect(governanceSent().compliance).toEqual({ blockPublish: 'off' });
  });
});
