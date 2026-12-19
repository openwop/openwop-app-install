/**
 * UX_UPGRADE-creative-briefs — CRB-G1 / CRB-G2.
 *
 *  - CRB-G1: every lifecycle action targeted the SERVER's brief while the form
 *    held unsaved edits, so Approve approved a version the approver was not
 *    looking at — and approval is what unlocks sharing. The service also demotes
 *    an approved brief back to `draft` on the next content edit (purging its
 *    share links), so edit → approve → save silently un-approved.
 *  - CRB-G2: the validator grades each issue `error` | `warning` and names its
 *    field. Both were erased into one joined WARNING strip, so a blocker read
 *    exactly like a suggestion.
 *
 * /grade-tests w52 — witnessed by sabotage of `CreativeBriefsPage.tsx`:
 * dropping `if (dirty) await saveFields()` (CRB-G1 order), sending the wrong
 * target status (the transition args are asserted exactly), demoting the error
 * Notice to `warning` (case 1 now reads the NOTICE, not any alert — the title
 * Field renders its own `role="alert"`, which used to satisfy it), and
 * filtering errors on `=== 'error'` (unknown severity). The file is fetch-free:
 * `RendersSection` reads templates + renders on mount, so both are mocked
 * (ADR 0661; it was on the live-fetch allowlist only because they were not).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent, act, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { CreativeBrief } from '../creativeBriefsClient.js';

const getBrief = vi.fn();
const listBriefs = vi.fn();
const updateBrief = vi.fn();
const transitionBrief = vi.fn();
const downloadPdf = vi.fn();
const calls: string[] = [];

vi.mock('../creativeBriefsClient.js', async (orig) => {
  const actual = await orig<Record<string, unknown>>();
  return {
    ...actual,
    // ADR 0945 Q1 — the briefs page reads the client's edit-mode opt-in when product-grounded creative is on.
    getGroundingSettings: vi.fn(async () => ({ editModeEnabled: false })),
    listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
    listBriefs: (...a: unknown[]) => listBriefs(...a),
    getBrief: (...a: unknown[]) => getBrief(...a),
    updateBrief: (...a: unknown[]) => { calls.push('update'); return updateBrief(...a); },
    transitionBrief: (...a: unknown[]) => { calls.push('transition'); return transitionBrief(...a); },
    listVersions: vi.fn(async () => []),
    deleteBrief: vi.fn(async () => {}),
    // RendersSection's mount reads — unmocked, they were live fetches.
    listRenderTemplates: vi.fn(async () => []),
    listRenders: vi.fn(async () => []),
    downloadPdf: (...a: unknown[]) => downloadPdf(...a),
  };
});
vi.mock('../../media/mediaClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listAssets: vi.fn(async () => []),
  absoluteServeUrl: (s: string) => s,
}));
// ADR 1039 D8 — the brief page asks the agent catalog whether to offer "Ask the Creative Director".
vi.mock('../../../chat/lib/agentMentions.js', () => ({ useAgentMentions: () => ({ entries: [], isLoading: false, error: null }) }));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => ({ enabled: true, locked: false, loading: false, status: 'on' as const, isBeta: false, variant: null, entitled: true, resolutionFailed: false }),
}));

import { CreativeBriefsPage } from '../CreativeBriefsPage.js';

function brief(over: Partial<CreativeBrief> = {}): CreativeBrief {
  const base: CreativeBrief = {
    briefId: 'cb-1', orgId: 'org-1', title: 'Spring hero', assetType: 'still',
    sceneDescription: 'A field at dawn', directions: [], moodBoard: [],
    status: 'review', version: 3, updatedAt: '2026-01-01T00:00:00.000Z',
  };
  return { ...base, ...over };
}

/** The issue panel's own Notice (by its title), not any `role` region — the
 *  Fields render their own `role="alert"` errors, which a bare role query
 *  would accept in the Notice's place. */
function noticeTitled(role: 'alert' | 'status', title: RegExp): HTMLElement {
  const hit = screen.getAllByRole(role).find((n) => title.test(n.textContent ?? ''));
  if (!hit) throw new Error(`no ${role} notice titled ${String(title)}`);
  return hit;
}

async function openDetail(b: CreativeBrief): Promise<void> {
  listBriefs.mockResolvedValue([b]);
  getBrief.mockResolvedValue(b);
  // ADR 0522 — a brief opens at its own PATH now, not `?brief=`; the component
  // reads `:briefId` via useParams, so the route has to be declared here.
  render(
    <MemoryRouter initialEntries={[`/creative-briefs/${b.briefId}`]}>
      <Routes>
        <Route path="/creative-briefs" element={<CreativeBriefsPage />} />
        <Route path="/creative-briefs/:briefId" element={<CreativeBriefsPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
  await screen.findByDisplayValue('Spring hero');
}

beforeEach(() => {
  calls.length = 0;
  listBriefs.mockReset(); getBrief.mockReset(); updateBrief.mockReset(); transitionBrief.mockReset();
  updateBrief.mockResolvedValue(brief());
  transitionBrief.mockResolvedValue(brief({ status: 'approved' }));
});
afterEach(cleanup);

describe('lifecycle acts on the brief on screen', () => {
  it('CRB-G1: a clean brief approves WITHOUT writing first', async () => {
    await openDetail(brief());
    fireEvent.click(screen.getByRole('button', { name: /^approve$/i }));
    await waitFor(() => expect(transitionBrief).toHaveBeenCalled());
    expect(transitionBrief).toHaveBeenCalledWith('org-1', 'cb-1', 'approved');
    expect(updateBrief).not.toHaveBeenCalled();
  });

  it('CRB-G1: an edited brief SAVES before it approves — in that order', async () => {
    await openDetail(brief());
    fireEvent.change(screen.getByDisplayValue('A field at dawn'), { target: { value: 'A field at dusk' } });

    // The action renames itself, so the write is disclosed, not surprising.
    const approve = await screen.findByRole('button', { name: /save & approve/i });
    fireEvent.click(approve);

    await waitFor(() => expect(transitionBrief).toHaveBeenCalled());
    expect(transitionBrief).toHaveBeenCalledWith('org-1', 'cb-1', 'approved');
    // Order matters: approving first would approve the stored version, and the
    // later save would then DEMOTE the brief back to draft and purge its links.
    expect(calls).toEqual(['update', 'transition']);
    expect(updateBrief).toHaveBeenCalledWith('org-1', 'cb-1', expect.objectContaining({ sceneDescription: 'A field at dusk' }));
  });

  it('CRB-G1: send-to-review discloses the save too — and saves before it transitions', async () => {
    await openDetail(brief({ status: 'draft' }));
    fireEvent.change(screen.getByDisplayValue('A field at dawn'), { target: { value: 'Changed' } });
    fireEvent.click(await screen.findByRole('button', { name: /save & send to review/i }));
    await waitFor(() => expect(transitionBrief).toHaveBeenCalled());
    expect(calls).toEqual(['update', 'transition']);
    expect(transitionBrief).toHaveBeenCalledWith('org-1', 'cb-1', 'review');
  });
});

describe('issue severity survives to the screen', () => {
  it('CRB-G2: errors and warnings render as separate, differently-weighted notices', async () => {
    await openDetail(brief({
      issues: [
        { field: 'title', severity: 'error', message: 'A title is required' },
        { field: 'messagingIntent', severity: 'warning', message: 'Messaging intent helps the designer land the point' },
      ],
    }));
    // An `error` Notice announces assertively; the warning stays a polite status
    // — and neither absorbs the other's issue.
    const errors = noticeTitled('alert', /1 issue\(s\) must be fixed/);
    expect(errors.textContent).toContain('A title is required');
    expect(errors.textContent).not.toContain('Messaging intent helps');
    const warnings = noticeTitled('status', /1 suggestion\(s\)/);
    expect(warnings.textContent).toContain('Messaging intent helps');
    expect(warnings.textContent).not.toContain('A title is required');
  });

  it('CRB-G2: each issue names its field', async () => {
    await openDetail(brief({
      issues: [{ field: 'sceneDescription', severity: 'error', message: 'A scene description is required' }],
    }));
    const alert = noticeTitled('alert', /must be fixed/);
    expect(alert.textContent).toContain('A scene description is required');
    expect(within(alert).getByText('Scene')).toBeTruthy();
  });

  it('CRB-G2: an issue with an UNKNOWN severity is treated as an error, not downgraded', async () => {
    // A severity outside the client's union is a WIRE value (a newer server):
    // it arrives through JSON, so it is built through JSON, not a cast.
    // `composition` has no field-error control, so the Notice is its only carrier.
    const wire: CreativeBrief = JSON.parse(JSON.stringify({
      ...brief(), issues: [{ field: 'composition', severity: 'critical', message: 'A future rule fired' }],
    }));
    await openDetail(wire);
    // A rule we don't recognise must not be quietly demoted to a suggestion.
    expect(noticeTitled('alert', /must be fixed/).textContent).toContain('A future rule fired');
    expect(screen.queryByText(/suggestion\(s\)/)).toBeNull();
  });

  it('CRB-G2: no issues renders neither notice', async () => {
    await openDetail(brief({ issues: [] }));
    expect(screen.queryByText(/must be fixed/i)).toBeNull();
    expect(screen.queryByText(/suggestion/i)).toBeNull();
  });
});

// Campaign Studio CRV-01 — subject, an exact size and an editable palette.
// Sabotage (CreativeBriefsPage `saveFields`): dropping the `!size.ok` refusal reds the
// half-size case; sending `brief.brandPalette` in place of the typed palette reds the
// palette cases; dropping `subject` from the write reds the first case.
describe('CRV-01 — subject, exact size and palette are edited and saved', () => {
  const save = (): HTMLElement => screen.getByRole('button', { name: /^save$/i });

  it('saves the subject, both sides of the size and the typed palette', async () => {
    await openDetail(brief({ status: 'draft', brandPalette: ['#102030'], platformSpec: { platform: 'meta', textRulePct: 20 } }));
    fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'A picker robot' } });
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '1080' } });
    fireEvent.change(screen.getByLabelText('Height (px)'), { target: { value: '1350' } });
    fireEvent.change(screen.getByLabelText('Palette'), { target: { value: '#aabbcc, navy , #aabbcc' } });
    expect(screen.getByTestId('palette-notes').textContent).toContain('navy');
    fireEvent.click(save());
    await waitFor(() => expect(updateBrief).toHaveBeenCalled());
    expect(updateBrief).toHaveBeenCalledWith('org-1', 'cb-1', expect.objectContaining({
      subject: 'A picker robot',
      brandPalette: ['#aabbcc', 'navy'],
      platformSpec: { textRulePct: 20, platform: 'meta', widthPx: 1080, heightPx: 1350 },
    }));
  });

  it('a half size is refused before anything is written', async () => {
    await openDetail(brief({ status: 'draft' }));
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '1080' } });
    expect(screen.getByText('Enter both width and height as whole pixels from 16 to 16384, or leave both empty.')).toBeTruthy();
    fireEvent.click(save());
    await act(async () => {});
    expect(updateBrief).not.toHaveBeenCalled();
  });

  it('emptying the palette sends an empty list, and emptying the size drops it from the spec', async () => {
    await openDetail(brief({ status: 'draft', brandPalette: ['#102030', '#ffffff'], platformSpec: { platform: 'meta', widthPx: 1080, heightPx: 1350 } }));
    expect((screen.getByLabelText('Palette') as HTMLInputElement).value).toBe('#102030, #ffffff');
    expect((screen.getByLabelText('Width (px)') as HTMLInputElement).value).toBe('1080');
    fireEvent.change(screen.getByLabelText('Palette'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Width (px)'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Height (px)'), { target: { value: '' } });
    fireEvent.click(save());
    await waitFor(() => expect(updateBrief).toHaveBeenCalled());
    expect(updateBrief).toHaveBeenCalledWith('org-1', 'cb-1', expect.objectContaining({ brandPalette: [], platformSpec: { platform: 'meta' } }));
  });

  it('an untouched brief is not dirty: approving does not write first', async () => {
    await openDetail(brief({ brandPalette: ['#102030', 'navy'], subject: 'A robot', platformSpec: { platform: 'meta', widthPx: 1080, heightPx: 1350 } }));
    fireEvent.click(screen.getByRole('button', { name: /^approve$/i }));
    await waitFor(() => expect(transitionBrief).toHaveBeenCalled());
    expect(updateBrief).not.toHaveBeenCalled();
  });
});

// Campaign Studio CRV-02 — approval needs two directions, each with a reason.
// Sabotage (`directionsShortOfApproval`): `< 1` in place of `< 2` reds the first case;
// dropping the reason check reds the second.
describe('CRV-02 — the editor says when the directions would block approval', () => {
  it('none or one direction: the note shows', async () => {
    await openDetail(brief({ status: 'draft' }));
    expect(screen.getByTestId('directions-needed').textContent).toBe('A brief needs at least two directions, each with a reason, before it can be approved.');
    cleanup();
    await openDetail(brief({ status: 'draft', directions: [{ label: 'Product in use', rationale: 'Outcome first' }] }));
    expect(screen.getByTestId('directions-needed')).toBeTruthy();
  });

  it('two directions, one without a reason: the note shows; with both reasons it is gone', async () => {
    await openDetail(brief({ status: 'draft', directions: [{ label: 'Product in use', rationale: 'Outcome first' }, { label: 'Before and after' }] }));
    expect(screen.getByTestId('directions-needed')).toBeTruthy();
    cleanup();
    await openDetail(brief({ status: 'draft', directions: [{ label: 'Product in use', rationale: 'Outcome first' }, { label: 'Before and after', rationale: 'Shows the change' }] }));
    expect(screen.queryByTestId('directions-needed')).toBeNull();
  });
});

// Campaign Studio PRO-05 (part) — the PDF is asked for by reader.
// Red when: the chosen reader is not sent; the team's copy is not the default; the
// note for an outside reader is missing, wrong, or shown for the team's copy; an
// unapproved brief does not say the PDF will be marked.
describe('PRO-05 — the PDF is written for a reader', () => {
  const pick = (): HTMLSelectElement => screen.getByLabelText('PDF written for') as HTMLSelectElement;
  const exportNow = async (): Promise<unknown[]> => {
    downloadPdf.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /PDF/ }));
    await waitFor(() => expect(downloadPdf).toHaveBeenCalledTimes(1));
    return downloadPdf.mock.calls[0]!;
  };

  it('the team’s copy by default, with no note; each outside reader is sent and explained', async () => {
    downloadPdf.mockResolvedValue(undefined);
    await openDetail(brief({ status: 'approved' }));
    expect(within(pick()).getAllByRole('option').map((o) => o.textContent)).toEqual(['For the team', 'For a contractor', 'For an agency']);
    expect(pick().value).toBe('internal');
    expect(screen.queryByTestId('pdf-audience-note')).toBeNull();
    expect(await exportNow()).toEqual(['org-1', 'cb-1', 'Spring hero', 'internal']);
    fireEvent.change(pick(), { target: { value: 'contractor' } });
    expect(screen.getByTestId('pdf-audience-note').textContent).toBe('Leaves out the messaging strategy and the reasons behind each direction.');
    expect(await exportNow()).toEqual(['org-1', 'cb-1', 'Spring hero', 'contractor']);
    fireEvent.change(pick(), { target: { value: 'agency' } });
    expect(screen.getByTestId('pdf-audience-note').textContent).toBe('The whole brief, without the team’s working notes.');
    expect(await exportNow()).toEqual(['org-1', 'cb-1', 'Spring hero', 'agency']);
  });

  it('a brief nobody approved says the outside PDF will be marked', async () => {
    await openDetail(brief({ status: 'review' }));
    fireEvent.change(pick(), { target: { value: 'agency' } });
    expect(screen.getByTestId('pdf-audience-note').textContent).toBe('This brief is not approved. The PDF will say so.');
    fireEvent.change(pick(), { target: { value: 'internal' } });
    expect(screen.queryByTestId('pdf-audience-note')).toBeNull();
  });
});

