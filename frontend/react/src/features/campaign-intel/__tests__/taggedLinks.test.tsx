/**
 * ANL-05 — the tagged-links view of Campaign Intelligence, on the real components with
 * only the client transport stubbed.
 *
 *  - Build: the server's own problems show BEFORE a copy; Copy waits for the check of
 *    the exact link on screen; a late answer for an older link is dropped; a failed
 *    check says so and can be retried.
 *  - Naming rules: no editor and no Save until the rules are read; a failed read is
 *    not an empty list; a viewer is told why; a 403 turns the form read-only; a 409
 *    keeps the edits and offers the current rules.
 *  - Checker: each link gets its own verdict; a failed check is never "no problems".
 *  - Aliases: loading, failed, empty and listed are four states; add, change and
 *    remove (after the app's own confirm); a failed campaign read is not "none".
 *  - Switching organization drops late answers; unsaved rule edits are asked about.
 *
 * Suggested sabotage: enable Copy while checking; drop `check.link === link`; render
 * the editor with `view === null`; ignore `canEdit`; map a lint failure to []; remove
 * without awaiting `confirm`; drop the panel's `key`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AttributionReport, OrgRef, UtmAlias, UtmLintReport, UtmPolicy, UtmPolicyView, UtmViolation } from '../campaignIntelClient.js';

const h = vi.hoisted(() => ({
  getUtmPolicy: vi.fn(), saveUtmPolicy: vi.fn(), lintUtmLinks: vi.fn(),
  listUtmAliases: vi.fn(), setUtmAlias: vi.fn(), deleteUtmAlias: vi.fn(),
  listOrgs: vi.fn(), getAttribution: vi.fn(), confirm: vi.fn(), copy: vi.fn(),
}));
vi.mock('../campaignIntelClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getUtmPolicy: h.getUtmPolicy, saveUtmPolicy: h.saveUtmPolicy, lintUtmLinks: h.lintUtmLinks,
  listUtmAliases: h.listUtmAliases, setUtmAlias: h.setUtmAlias, deleteUtmAlias: h.deleteUtmAlias,
  listOrgs: h.listOrgs, getAttribution: h.getAttribution,
  getBudget: vi.fn(async () => ({ note: '', totalSpend: 0, projectedRoasGain: 0, reallocations: [] })),
  getForecast: vi.fn(async () => []), getAnomalies: vi.fn(async () => []),
  getPacing: vi.fn(async () => ({ rows: [], unplanned: 0, computedAt: '2026-11-05T00:00:00Z' })),
}));
vi.mock('../../../ui/confirm.js', () => ({ confirm: h.confirm }));
vi.mock('../../../ui/copyToClipboard.js', () => ({ copyToClipboard: h.copy }));
vi.mock('../MultiTouchSection.js', () => ({ MultiTouchSection: () => null }));
vi.mock('../CampaignRevenueSection.js', () => ({ CampaignRevenueSection: () => null }));
vi.mock('../ReconciliationSection.js', () => ({ ReconciliationSection: () => null }));
vi.mock('../CustomerCohortsSection.js', () => ({ CustomerCohortsSection: () => null }));
vi.mock('../AdMapSection.js', () => ({ AdMapSection: () => null }));
vi.mock('../ReallocationPlansPanel.js', () => ({ ReallocationPlansPanel: () => null }));
vi.mock('../SavedPredictionsPanel.js', () => ({ SavedPredictionsPanel: () => null }));
vi.mock('../AdvicePanel.js', () => ({ AdvicePanel: () => null }));
vi.mock('../SpendCapsPanel.js', () => ({ SpendCapsPanel: () => null }));

import { CampaignIntelError } from '../campaignIntelClient.js';
import { CampaignIntelPage } from '../CampaignIntelPage.js';
import { TaggedLinksPanel } from '../tagged-links/TaggedLinksPanel.js';
import type { CampaignsRead } from '../tagged-links/LinkAliasesSection.js';

const POLICY: UtmPolicy = { sources: ['newsletter', 'partner'], mediums: ['email', 'cpc'], required: ['utm_source', 'utm_medium', 'utm_campaign'], case: 'lower' };
const rules = (over: Partial<UtmPolicyView> = {}): UtmPolicyView => ({ policy: POLICY, version: 2, isDefault: false, canEdit: true, ...over });
const ALIAS: UtmAlias = { utmCampaign: 'Sprng', campaignId: 'c1', createdAt: '2026-11-05T00:00:00Z' };
const CAMPAIGNS: CampaignsRead = { status: 'ready', campaigns: [{ id: 'c1', name: 'Spring' }, { id: 'c2', name: 'Summer' }], unmatched: [{ name: 'typo-x', count: 3 }, { name: 'Sprng', count: 1 }] };
/** The second organization's campaigns: none of the first one's names. */
const OTHER_CAMPAIGNS: CampaignsRead = { status: 'ready', campaigns: [{ id: 'c9', name: 'Autumn' }], unmatched: [{ name: 'autmn', count: 2 }] };
const missing: UtmViolation = { param: 'utm_campaign', rule: 'missing', message: 'utm_campaign is required.' };
/** A report with the given problems per link, in order. */
const report = (...violations: UtmViolation[][]): UtmLintReport => ({ policyVersion: 2, results: violations.map((v, i) => ({ url: `#${i}`, violations: v })) });
const forbidden = (): CampaignIntelError => new CampaignIntelError('Missing required scope: workspace:write', 403);

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
/** Past the builder's pause before it asks the server, and every pending answer. */
const settle = (): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(600); });
const section = (name: string) => within(screen.getByRole('region', { name }));
const button = (scope: ReturnType<typeof section>, name: string): HTMLButtonElement => scope.getByRole<HTMLButtonElement>('button', { name });
const build = () => section('Build a tagged link');
const naming = () => section('Naming rules');
const checker = () => section('Check existing links');
const aliases = () => section('Aliases');

async function panel(campaigns: CampaignsRead = CAMPAIGNS, orgId = 'o1') {
  const props = { campaigns, onRetryCampaigns: vi.fn(), onAliasesChanged: vi.fn(), onDirtyChange: vi.fn() };
  const view = render(<MemoryRouter><TaggedLinksPanel orgId={orgId} {...props} /></MemoryRouter>);
  await settle();
  // The page hands each organization its OWN campaign read (it clears the report on a
  // switch), so a switch here must too: the unmatched names belong to an organization.
  return { ...props, show: (id: string, next: CampaignsRead = OTHER_CAMPAIGNS) => view.rerender(<MemoryRouter><TaggedLinksPanel orgId={id} {...props} campaigns={next} /></MemoryRouter>) };
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const f of Object.values(h)) f.mockReset();
  h.getUtmPolicy.mockResolvedValue(rules());
  h.listUtmAliases.mockResolvedValue({ aliases: [ALIAS], canEdit: true });
  h.lintUtmLinks.mockImplementation(async (_org: string, urls: string[]) => report(...urls.map(() => [])));
  h.setUtmAlias.mockResolvedValue(undefined);
  h.deleteUtmAlias.mockResolvedValue(undefined);
  h.confirm.mockResolvedValue(true);
  h.copy.mockResolvedValue({ ok: true });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('build a tagged link', () => {
  const type = (label: RegExp, value: string): void => { fireEvent.change(build().getByLabelText(label), { target: { value } }); };

  it('shows the server’s problems before the copy, then copies a clean link', async () => {
    await panel();
    h.lintUtmLinks.mockResolvedValueOnce(report([missing]));
    type(/^Destination address/, 'https://ex.com/p?ref=1#top');
    expect(button(build(), 'Copy tagged link').disabled).toBe(true); // not checked yet
    await settle();
    expect(h.lintUtmLinks).toHaveBeenLastCalledWith('o1', ['https://ex.com/p?ref=1#top']);
    expect(build().getByText('Campaign (utm_campaign) is missing.')).toBeTruthy();
    expect(button(build(), 'Copy anyway').disabled).toBe(false);

    type(/^Campaign \(utm_campaign\)/, 'spring');
    expect(build().queryByText('Campaign (utm_campaign) is missing.')).toBeNull(); // the old verdict is not this link's
    expect(button(build(), 'Copy tagged link').disabled).toBe(true);
    await settle();
    expect(build().getByText('Follows your rules')).toBeTruthy();
    fireEvent.click(button(build(), 'Copy tagged link'));
    expect(h.copy).toHaveBeenCalledWith('https://ex.com/p?ref=1&utm_campaign=spring#top', 'Tagged link copied.');
  });

  it('a late answer for an earlier link never judges the one on screen', async () => {
    await panel();
    const first = deferred<UtmLintReport>();
    h.lintUtmLinks.mockReturnValueOnce(first.promise);
    type(/^Destination address/, 'https://ex.com/a');
    await settle();
    const second = deferred<UtmLintReport>();
    h.lintUtmLinks.mockReturnValueOnce(second.promise);
    type(/^Destination address/, 'https://ex.com/b');
    await settle();
    await act(async () => { first.resolve(report([])); });
    expect(build().queryByText('Follows your rules')).toBeNull();
    expect(button(build(), 'Copy tagged link').disabled).toBe(true);
    await act(async () => { second.resolve(report([missing])); });
    expect(build().getByText('1 problem')).toBeTruthy();
  });

  it('a failed check says so, can be retried, and never reads as a pass', async () => {
    await panel();
    h.lintUtmLinks.mockRejectedValueOnce(new Error('down'));
    type(/^Destination address/, 'https://ex.com/a');
    await settle();
    expect(build().getByText(/The check could not run/)).toBeTruthy();
    expect(build().queryByText('Follows your rules')).toBeNull();
    expect(button(build(), 'Copy without checking').disabled).toBe(false);
    fireEvent.click(button(build(), 'Retry'));
    await settle();
    expect(build().getByText('Follows your rules')).toBeTruthy();
  });

  it('refuses a destination that is not a web address and says a kept label was kept', async () => {
    await panel();
    h.lintUtmLinks.mockClear();
    type(/^Destination address/, 'ex.com/a');
    await settle();
    expect(build().queryByRole('alert')).toBeNull(); // still typing
    fireEvent.blur(build().getByLabelText(/^Destination address/));
    expect(build().getByText('Start the address with https:// or http://.')).toBeTruthy();
    expect(h.lintUtmLinks).not.toHaveBeenCalled();
    type(/^Destination address/, 'https://ex.com/?utm_source=partner');
    type(/^Source \(utm_source\)/, 'newsletter');
    await settle();
    expect(build().getByText('Source (utm_source) stays “partner”.')).toBeTruthy();
  });

  it('works when the rules could not be read: the check is the server’s, not the form’s', async () => {
    h.getUtmPolicy.mockRejectedValue(new Error('down'));
    await panel();
    h.lintUtmLinks.mockResolvedValueOnce(report([missing]));
    type(/^Destination address/, 'https://ex.com/a');
    await settle();
    expect(build().getByText('1 problem')).toBeTruthy();
  });
});

describe('naming rules', () => {
  it('offers no editor and no Save while loading or after a failed read; Retry reads again', async () => {
    const read = deferred<UtmPolicyView>();
    h.getUtmPolicy.mockReturnValueOnce(read.promise);
    await panel();
    expect(naming().getByText('Loading naming rules…')).toBeTruthy();
    expect(naming().queryByRole('button', { name: 'Save' })).toBeNull();
    await act(async () => { read.reject(new Error('down')); });
    expect(naming().getByText(/Could not load your naming rules/)).toBeTruthy();
    expect(naming().queryByLabelText('Allowed sources')).toBeNull();
    expect(naming().queryByRole('button', { name: 'Save' })).toBeNull();
    fireEvent.click(button(naming(), 'Retry'));
    await settle();
    expect(naming().getByLabelText<HTMLTextAreaElement>('Allowed sources').value).toBe('newsletter, partner');
    expect(h.saveUtmPolicy).not.toHaveBeenCalled();
  });

  it('saves every rule with the version read, and only once something changed', async () => {
    const { onDirtyChange } = await panel();
    expect(button(naming(), 'Save').disabled).toBe(true);
    h.saveUtmPolicy.mockResolvedValue({ policy: { ...POLICY, mediums: ['email'], required: ['utm_source'] }, version: 3, isDefault: false });
    fireEvent.change(naming().getByLabelText('Allowed mediums'), { target: { value: 'email,' } });
    fireEvent.click(naming().getByLabelText('Medium (utm_medium)'));
    fireEvent.click(naming().getByLabelText('Campaign (utm_campaign)'));
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    fireEvent.click(button(naming(), 'Save'));
    await settle();
    expect(h.saveUtmPolicy).toHaveBeenCalledWith('o1', { sources: ['newsletter', 'partner'], mediums: ['email'], required: ['utm_source'], case: 'lower' }, 2);
    expect(naming().getByText('Naming rules saved.')).toBeTruthy();
    expect(naming().getByLabelText<HTMLTextAreaElement>('Allowed mediums').value).toBe('email');
    expect(button(naming(), 'Save').disabled).toBe(true);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('a viewer sees the rules and the reason, not a form', async () => {
    h.getUtmPolicy.mockResolvedValue(rules({ canEdit: false }));
    await panel();
    expect(naming().getByText(/Changing them needs permission/)).toBeTruthy();
    expect(naming().getByText('newsletter, partner')).toBeTruthy();
    expect(naming().queryByRole('textbox')).toBeNull();
    expect(naming().queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('a 403 on save says it was not saved and turns the form read-only', async () => {
    await panel();
    h.saveUtmPolicy.mockRejectedValue(forbidden());
    fireEvent.change(naming().getByLabelText('Allowed sources'), { target: { value: '' } });
    fireEvent.click(button(naming(), 'Save'));
    await settle();
    expect(naming().getByText(/Your changes were not saved/)).toBeTruthy();
    expect(naming().queryByRole('textbox')).toBeNull();
    expect(naming().getByText('newsletter, partner')).toBeTruthy(); // the real rules, not the refused draft
    expect(naming().queryByText('Naming rules saved.')).toBeNull();
  });

  it('a 409 keeps the edits and offers the current rules; a bad value is marked on its field', async () => {
    await panel();
    h.saveUtmPolicy.mockRejectedValueOnce(new CampaignIntelError('bad', 400, 'utm_policy_invalid', 'sources'));
    fireEvent.change(naming().getByLabelText('Allowed sources'), { target: { value: 'ca/fé' } });
    fireEvent.click(button(naming(), 'Save'));
    await settle();
    expect(naming().getByLabelText('Allowed sources').getAttribute('aria-invalid')).toBe('true');

    h.saveUtmPolicy.mockRejectedValueOnce(new CampaignIntelError('changed', 409, 'utm_policy_stale'));
    fireEvent.click(button(naming(), 'Save'));
    await settle();
    expect(naming().getByText(/Someone else changed these rules/)).toBeTruthy();
    expect(naming().getByLabelText<HTMLTextAreaElement>('Allowed sources').value).toBe('ca/fé');
    h.getUtmPolicy.mockResolvedValue(rules({ version: 5, policy: { ...POLICY, sources: ['theirs'] } }));
    fireEvent.click(button(naming(), 'Discard my edits and load the current rules'));
    await settle();
    expect(naming().getByLabelText<HTMLTextAreaElement>('Allowed sources').value).toBe('theirs');
  });
});

describe('check existing links', () => {
  const paste = (value: string): void => { fireEvent.change(checker().getByLabelText('Links to check'), { target: { value } }); };

  it('gives each link its own verdict, with the server’s value in words', async () => {
    await panel();
    const bad = 'https://ex.com/?utm_medium=Billboard';
    h.lintUtmLinks.mockResolvedValueOnce({ policyVersion: 2, results: [
      { url: 'https://ex.com/ok', violations: [] },
      { url: bad, violations: [{ param: 'utm_medium', rule: 'not_allowed', message: 'x' }, { param: 'utm_medium', rule: 'case', message: 'y' }] },
      { url: 'ex.com/p', violations: [] },
    ] } satisfies UtmLintReport);
    paste(`https://ex.com/ok\n\n  ${bad}  \nex.com/p`);
    fireEvent.click(button(checker(), 'Check links'));
    await settle();
    expect(h.lintUtmLinks).toHaveBeenLastCalledWith('o1', ['https://ex.com/ok', bad, 'ex.com/p']);
    const items = within(checker().getByRole('list', { name: 'Check results' })).getAllByRole('listitem').filter((li) => li.className.includes('u-border-b'));
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toContain('Follows your rules');
    expect(items[1]?.textContent).toContain('2 problems');
    expect(items[1]?.textContent).toContain('Medium (utm_medium) is “Billboard”, which is not on your allowed list.');
    expect(items[1]?.textContent).toContain('but values must be lowercase.');
    expect(items[2]?.textContent).toContain('read as a page on your own site');
    expect(checker().getByText('Links with problems: 1 of 3')).toBeTruthy();
  });

  it('a failed check is a failure with a retry, never a list of passes', async () => {
    await panel();
    h.lintUtmLinks.mockRejectedValueOnce(new Error('down'));
    paste('https://ex.com/a');
    fireEvent.click(button(checker(), 'Check links'));
    await settle();
    expect(checker().getByText(/The check could not run/)).toBeTruthy();
    expect(checker().queryByText('Follows your rules')).toBeNull();
    fireEvent.click(button(checker(), 'Retry'));
    await settle();
    expect(checker().getByText('Follows your rules')).toBeTruthy();
    expect(checker().queryByText(/The check could not run/)).toBeNull();
  });

  it('will not send more than the server takes', async () => {
    await panel();
    paste(Array.from({ length: 101 }, (_, i) => `https://ex.com/${i}`).join('\n'));
    expect(checker().getByText('That is 101 links. Check up to 100 at a time.')).toBeTruthy();
    expect(button(checker(), 'Check links').disabled).toBe(true);
    paste(`https://ex.com/\nhttps://ex.com/${'x'.repeat(4096)}`);
    expect(checker().getByText('Link 2 is too long to check.')).toBeTruthy();
  });
});

describe('aliases', () => {
  it('loading, failed with retry, and empty are three different things', async () => {
    const read = deferred<{ aliases: UtmAlias[]; canEdit: boolean }>();
    h.listUtmAliases.mockReturnValueOnce(read.promise);
    await panel();
    expect(aliases().getByText('Loading aliases…')).toBeTruthy();
    expect(aliases().queryByText('No aliases yet.')).toBeNull();
    await act(async () => { read.reject(new Error('down')); });
    expect(aliases().getByText(/Could not load your aliases/)).toBeTruthy();
    expect(aliases().queryByText('No aliases yet.')).toBeNull();
    h.listUtmAliases.mockResolvedValue({ aliases: [], canEdit: true });
    fireEvent.click(button(aliases(), 'Retry'));
    await settle();
    expect(aliases().getByText('No aliases yet.')).toBeTruthy();
  });

  it('adds one from a name seen on conversions, and will not silently move an existing one', async () => {
    const { onAliasesChanged } = await panel();
    expect(aliases().queryByRole('button', { name: 'Add an alias for Sprng' })).toBeNull(); // already mapped
    fireEvent.click(button(aliases(), 'Add an alias for typo-x'));
    const dialog = within(screen.getByRole('dialog', { name: 'Add an alias' }));
    const name = dialog.getByLabelText<HTMLInputElement>(/^Campaign name on the link/);
    expect(name.value).toBe('typo-x');
    const submit = dialog.getByRole<HTMLButtonElement>('button', { name: 'Add alias' });
    expect(submit.disabled).toBe(true);
    fireEvent.change(dialog.getByLabelText(/^Count it toward/), { target: { value: 'c2' } });

    fireEvent.change(name, { target: { value: 'Sprng' } });
    fireEvent.click(submit);
    await settle();
    expect(dialog.getByText(/This name already has an alias/)).toBeTruthy();
    expect(h.setUtmAlias).not.toHaveBeenCalled();

    fireEvent.change(name, { target: { value: 'typo-x' } });
    h.setUtmAlias.mockRejectedValueOnce(new CampaignIntelError('x', 409, 'utm_alias_conflicts_join_key'));
    fireEvent.click(submit);
    await settle();
    expect(dialog.getByText(/already a campaign’s own name/)).toBeTruthy();
    expect(onAliasesChanged).not.toHaveBeenCalled();

    h.listUtmAliases.mockResolvedValue({ aliases: [ALIAS, { ...ALIAS, utmCampaign: 'typo-x', campaignId: 'c2' }], canEdit: true });
    fireEvent.click(submit);
    await settle();
    expect(h.setUtmAlias).toHaveBeenLastCalledWith('o1', 'typo-x', 'c2');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(aliases().getByText('Alias added.')).toBeTruthy();
    expect(aliases().getByText('typo-x')).toBeTruthy();
    expect(onAliasesChanged).toHaveBeenCalledTimes(1);
  });

  it('changes the campaign an alias counts toward', async () => {
    await panel();
    fireEvent.click(button(aliases(), 'Change the alias Sprng'));
    const pick = aliases().getByLabelText<HTMLSelectElement>('Count Sprng toward');
    expect(pick.value).toBe('c1');
    expect(button(aliases(), 'Save').disabled).toBe(true); // nothing changed yet
    fireEvent.change(pick, { target: { value: 'c2' } });
    fireEvent.click(button(aliases(), 'Save'));
    await settle();
    expect(h.setUtmAlias).toHaveBeenCalledWith('o1', 'Sprng', 'c2');
    expect(aliases().getByText('Alias changed.')).toBeTruthy();
  });

  it('removes only after a yes', async () => {
    await panel();
    h.confirm.mockResolvedValueOnce(false);
    fireEvent.click(button(aliases(), 'Remove the alias Sprng'));
    await settle();
    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Remove the alias Sprng?', danger: true }));
    expect(h.deleteUtmAlias).not.toHaveBeenCalled();
    h.listUtmAliases.mockResolvedValue({ aliases: [], canEdit: true });
    fireEvent.click(button(aliases(), 'Remove the alias Sprng'));
    await settle();
    expect(h.deleteUtmAlias).toHaveBeenCalledWith('o1', 'Sprng');
    expect(aliases().getByText('Alias removed.')).toBeTruthy();
    expect(aliases().getByText('No aliases yet.')).toBeTruthy();
  });

  it('a viewer gets the list and the reason; a 403 takes the controls away', async () => {
    h.listUtmAliases.mockResolvedValue({ aliases: [ALIAS], canEdit: false });
    await panel();
    expect(aliases().getByText('Sprng')).toBeTruthy();
    expect(aliases().getByText(/Changing them needs permission/)).toBeTruthy();
    expect(aliases().queryByRole('button')).toBeNull();
    cleanup();

    h.listUtmAliases.mockResolvedValue({ aliases: [ALIAS], canEdit: true });
    h.deleteUtmAlias.mockRejectedValue(forbidden());
    await panel();
    fireEvent.click(button(aliases(), 'Remove the alias Sprng'));
    await settle();
    expect(aliases().getByText(/That was not saved/)).toBeTruthy();
    expect(aliases().queryByText('Alias removed.')).toBeNull();
    expect(aliases().queryByRole('button')).toBeNull();
  });

  it('a failed campaign read is not "no campaigns", and a deleted campaign is named as such', async () => {
    const { onRetryCampaigns } = await panel({ status: 'failed' });
    expect(aliases().getByText(/Could not load your campaigns/)).toBeTruthy();
    expect(aliases().queryByText(/this organization has none yet/)).toBeNull();
    expect(aliases().getByText(/whose name could not be loaded/)).toBeTruthy();
    expect(aliases().queryByRole('button', { name: 'Add an alias' })).toBeNull();
    fireEvent.click(button(aliases(), 'Retry'));
    expect(onRetryCampaigns).toHaveBeenCalledTimes(1);
    cleanup();
    await panel({ status: 'ready', campaigns: [{ id: 'c2', name: 'Summer' }], unmatched: [] });
    expect(aliases().getByText('a campaign that no longer exists')).toBeTruthy();
  });
});

describe('switching organization', () => {
  it('drops every late answer and draft of the organization before', async () => {
    const oldRules = deferred<UtmPolicyView>();
    const oldAliases = deferred<{ aliases: UtmAlias[]; canEdit: boolean }>();
    h.getUtmPolicy.mockImplementation((org: string) => (org === 'o1' ? oldRules.promise : Promise.resolve(rules({ policy: { ...POLICY, sources: ['second'] } }))));
    h.listUtmAliases.mockImplementation((org: string) => (org === 'o1' ? oldAliases.promise : Promise.resolve({ aliases: [], canEdit: true })));
    const { show } = await panel();
    fireEvent.change(build().getByLabelText(/^Destination address/), { target: { value: 'https://old.example/' } });
    show('o2');
    await settle();
    await act(async () => { oldRules.resolve(rules({ policy: { ...POLICY, sources: ['first'] } })); oldAliases.resolve({ aliases: [ALIAS], canEdit: true }); });
    await settle();
    expect(naming().getByLabelText<HTMLTextAreaElement>('Allowed sources').value).toBe('second');
    expect(aliases().getByText('No aliases yet.')).toBeTruthy();
    expect(aliases().queryByText('Sprng')).toBeNull();
    expect(aliases().queryByRole('button', { name: 'Remove the alias Sprng' })).toBeNull();
    expect(aliases().getByText('autmn')).toBeTruthy(); // the new organization's own unmatched name
    expect(build().getByLabelText<HTMLInputElement>(/^Destination address/).value).toBe('');
  });

  it('a removal still being confirmed when the organization changes removes nothing', async () => {
    const answer = deferred<boolean>();
    h.confirm.mockReturnValueOnce(answer.promise);
    const { show } = await panel();
    fireEvent.click(button(aliases(), 'Remove the alias Sprng'));
    show('o2');
    await settle();
    await act(async () => { answer.resolve(true); });
    expect(h.deleteUtmAlias).not.toHaveBeenCalled();
  });
});

describe('on the Campaign Intelligence page', () => {
  const attribution: AttributionReport = {
    rows: [{ campaignId: 'c1', name: 'Spring', joinKey: 'spring', currency: 'USD', spend: 0, revenue: 0, platformConversions: 0, webConversions: 0, attributedCpa: 0, reportedRoas: 0, lineage: { spendRows: 0, latestSpendDate: null, conversionEvents: 0, latestConversionAt: null } }],
    email: [], unattributedConversions: 4, unattributedByCampaign: [{ utmCampaign: 'typo-x', count: 3 }, { utmCampaign: null, count: 1 }],
    currency: 'USD', currencyMixed: false, computedAt: '2026-11-05T00:00:00Z',
  };
  const orgs: OrgRef[] = [{ orgId: 'o1', name: 'One' }, { orgId: 'o2', name: 'Two' }];
  const open = async (url: string): Promise<void> => { render(<MemoryRouter initialEntries={[url]}><CampaignIntelPage /></MemoryRouter>); await settle(); };
  beforeEach(() => { h.listOrgs.mockResolvedValue(orgs); h.getAttribution.mockResolvedValue(attribution); });

  it('is a tab beside the results, linkable, and fed the page’s campaigns and unmatched names', async () => {
    await open('/campaign-intelligence');
    expect(screen.queryByRole('region', { name: 'Build a tagged link' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Tagged links' }));
    await settle();
    expect(aliases().getByText('typo-x')).toBeTruthy();
    expect(aliases().getByText('Spring')).toBeTruthy();
    cleanup();
    await open('/campaign-intelligence?view=links&org=o2');
    expect(h.getUtmPolicy).toHaveBeenLastCalledWith('o2');
  });

  it('asks before unsaved rule edits are lost, and stays when told to', async () => {
    await open('/campaign-intelligence?view=links');
    fireEvent.change(naming().getByLabelText('Allowed sources'), { target: { value: 'changed' } });
    h.confirm.mockResolvedValueOnce(false);
    fireEvent.change(screen.getByRole('combobox', { name: 'Organization' }), { target: { value: 'o2' } });
    await settle();
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(naming().getByLabelText<HTMLTextAreaElement>('Allowed sources').value).toBe('changed');
    fireEvent.click(screen.getByRole('tab', { name: 'Results' }));
    await settle();
    expect(h.confirm).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('region', { name: 'Naming rules' })).toBeNull();
  });

  it('reads the reports again on the way back once an alias changed', async () => {
    await open('/campaign-intelligence?view=links');
    expect(h.getAttribution).toHaveBeenCalledTimes(1);
    fireEvent.click(button(aliases(), 'Remove the alias Sprng'));
    await settle();
    expect(h.getAttribution).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('tab', { name: 'Results' }));
    await settle();
    expect(h.getAttribution).toHaveBeenCalledTimes(2);
  });

  it('a failed organization read offers a retry, and a pending one is not "no organization"', async () => {
    const read = deferred<OrgRef[]>();
    h.listOrgs.mockReturnValueOnce(read.promise);
    await open('/campaign-intelligence?view=links');
    expect(screen.queryByText('No organization yet')).toBeNull();
    await act(async () => { read.reject(new Error('down')); });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await settle();
    expect(screen.getByRole('region', { name: 'Naming rules' })).toBeTruthy();
  });
});
