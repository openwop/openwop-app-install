/**
 * ADR 1039 D8 (CB82XC-2) — "Ask the Creative Director" opens the ONE chat scoped
 * to the agent, with an editable draft naming the brief.
 *
 * Red when the button shows without the agent in the caller's catalog (the chat
 * would silently ignore the unknown id and open unscoped), the deep link names
 * anything but the canonical pack id (ADR 0763 two spellings), the draft stops
 * naming the brief and its org, or a dirty form is not saved first (grade-ux H1:
 * the agent would read the version before the edits).
 */
import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import * as composerSeed from '../../../chat/composerSeed.js';
import i18n from '../../../i18n/index.js';
import { setCurrentIdToken } from '../../../client/config.js';

const entries = vi.fn();
vi.mock('../../../chat/lib/agentMentions.js', () => ({ useAgentMentions: () => ({ entries: entries(), isLoading: false, error: null }) }));
const staged: string[] = [];
const realStageComposerDraft = composerSeed.stageComposerDraft;

import { AskCreativeDirector, CREATIVE_DIRECTOR_AGENT_ID } from '../AskCreativeDirector.js';

function Where(): JSX.Element { const l = useLocation(); return <output data-testid="where">{`${l.pathname}${l.search}`}</output>; }

function mount(opts: { dirty?: boolean; save?: () => Promise<boolean> } = {}): void {
  render(
    <MemoryRouter initialEntries={['/creative-briefs/cb-1']}>
      <Routes>
        <Route path="/creative-briefs/:id" element={<AskCreativeDirector briefId="cbrief:spring" orgId="org-acme" title="Spring hero" dirty={opts.dirty ?? false} onSaveFirst={opts.save ?? (async () => true)} />} />
        <Route path="/" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
}

const cd = { agentId: CREATIVE_DIRECTOR_AGENT_ID, displayName: 'Campaign Creative Director', persona: 'Campaign Creative Director', slug: 'creative-director', description: '', packName: 'p', packVersion: '1', modelClass: 'chat' };

beforeEach(() => {
  staged.length = 0; entries.mockReset();
  composerSeed.takeStagedComposerDraft();
  setCurrentIdToken('handoff-token-A'); // account A (main's real identity signal)
  vi.spyOn(composerSeed, 'stageComposerDraft').mockImplementation((text) => {
    staged.push(text);
    realStageComposerDraft(text);
  });
});
afterEach(() => { cleanup(); composerSeed.takeStagedComposerDraft(); vi.restoreAllMocks(); });

describe('ADR 1039 D8 — Ask the Creative Director', () => {
  it('pins the canonical agent id', () => {
    expect(CREATIVE_DIRECTOR_AGENT_ID).toBe('vendor.openwop-app.campaign-studio.agents.creative-director');
  });

  it('renders nothing when the agent is not in the caller\'s catalog', () => {
    entries.mockReturnValue([{ ...cd, agentId: 'vendor.openwop-app.campaign-studio.agents.copywriter' }]);
    mount();
    expect(screen.queryByRole('button', { name: /ask campaign creative director/i })).toBeNull();
  });

  it('stages a draft naming the brief and its org, and opens the chat scoped to the agent', async () => {
    entries.mockReturnValue([cd]);
    mount();
    fireEvent.click(screen.getByRole('button', { name: /ask campaign creative director/i }));
    expect(await screen.findByTestId('where')).toBeTruthy();
    expect(staged).toHaveLength(1);
    expect(staged[0]).toContain('cbrief:spring');
    expect(staged[0]).toContain('org-acme');
    expect(staged[0]).toContain('Spring hero');
    expect(screen.getByTestId('where').textContent).toBe(`/?agent=${encodeURIComponent(CREATIVE_DIRECTOR_AGENT_ID)}`);
  });

  it('a dirty form saves first; a failed save stays on the page with nothing staged', async () => {
    entries.mockReturnValue([cd]);
    const save = vi.fn(async () => false);
    mount({ dirty: true, save });
    fireEvent.click(screen.getByRole('button', { name: /save & ask campaign creative director/i }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(staged).toHaveLength(0);
    expect(screen.queryByTestId('where')).toBeNull();
  });
});


// Real composer storage and router: only the remote catalog read remains stubbed.
function heldSave() {
  let release = (_value: boolean): void => { throw new Error('save not initialized'); };
  const promise = new Promise<boolean>((resolve) => { release = resolve; });
  return { promise, release: (value: boolean) => release(value) };
}

type HandoffProps = Parameters<typeof AskCreativeDirector>[0];
function LocationProbe(): JSX.Element {
  const location = useLocation();
  return <output data-testid="handoff-location">{`${location.pathname}${location.search}`}</output>;
}
function DraftDestination(): JSX.Element {
  const [draft] = useState(() => composerSeed.takeStagedComposerDraft());
  return <output data-testid="handed-off-draft">{draft ?? ''}</output>;
}
function HandoffHost({ visible = true, ...props }: HandoffProps & { visible?: boolean }): JSX.Element {
  return <MemoryRouter initialEntries={['/creative-briefs/cb-1']}>
    <LocationProbe />
    <Routes>
      <Route path="/creative-briefs/:id" element={visible ? <AskCreativeDirector {...props} /> : <span>closed</span>} />
      <Route path="/" element={<DraftDestination />} />
    </Routes>
  </MemoryRouter>;
}
const handoffProps = (save: () => Promise<boolean>): HandoffProps => ({
  briefId: 'cbrief:spring', orgId: 'org-acme', title: 'Spring hero', dirty: true, onSaveFirst: save,
});
function clickAsk(): void {
  fireEvent.click(screen.getByRole('button', { name: i18n.t('creative-briefs:saveAndAskAgent', { name: cd.displayName }) }));
}
function expectNoHandoffAndKeptDraft(): void {
  expect(screen.getByTestId('handoff-location').textContent).toBe('/creative-briefs/cb-1');
  expect(screen.queryByTestId('handed-off-draft')).toBeNull();
  expect(composerSeed.takeStagedComposerDraft()).toBe('new-owner draft');
  expect(composerSeed.takeStagedComposerDraft()).toBeNull();
  expect(staged).toEqual(['new-owner draft']);
}

async function refuseRetiredScope(kind: 'auth' | 'ABA'): Promise<void> {
  const save = heldSave();
  const onSave = vi.fn(() => save.promise);
  entries.mockReturnValue([cd]);
  render(<HandoffHost {...handoffProps(onSave)} />);
  try {
    clickAsk();
    expect(onSave).toHaveBeenCalledTimes(1);
    setCurrentIdToken('handoff-token-B'); // the account changed while the save was held
    if (kind === 'ABA') setCurrentIdToken('handoff-token-A-new'); // back to A: a NEW identity event
    composerSeed.stageComposerDraft('new-owner draft');
    await act(async () => { save.release(true); await save.promise; });
    expectNoHandoffAndKeptDraft();
  } finally {
    await act(async () => { save.release(true); await save.promise; });
  }
}

async function refusePropABA(which: 'brief' | 'org'): Promise<void> {
  const save = heldSave();
  const onSave = vi.fn(() => save.promise);
  const props = handoffProps(onSave);
  entries.mockReturnValue([cd]);
  const mounted = render(<HandoffHost {...props} />);
  try {
    clickAsk();
    expect(onSave).toHaveBeenCalledTimes(1);
    mounted.rerender(<HandoffHost {...props} briefId={which === 'brief' ? 'cbrief:other' : props.briefId}
      orgId={which === 'org' ? 'org-other' : props.orgId} />);
    mounted.rerender(<HandoffHost {...props} />);
    composerSeed.stageComposerDraft('new-owner draft');
    await act(async () => { save.release(true); await save.promise; });
    expectNoHandoffAndKeptDraft();
  } finally {
    await act(async () => { save.release(true); await save.promise; });
  }
}

async function refuseCatalogChange(kind: 'removed' | 'version'): Promise<void> {
  const save = heldSave();
  const onSave = vi.fn(() => save.promise);
  const props = handoffProps(onSave);
  entries.mockReturnValue([cd]);
  const mounted = render(<HandoffHost {...props} />);
  try {
    clickAsk();
    expect(onSave).toHaveBeenCalledTimes(1);
    entries.mockReturnValue(kind === 'removed' ? [] : [{ ...cd, packVersion: '2' }]);
    mounted.rerender(<HandoffHost {...props} />);
    entries.mockReturnValue([cd]);
    mounted.rerender(<HandoffHost {...props} />);
    composerSeed.stageComposerDraft('new-owner draft');
    await act(async () => { save.release(true); await save.promise; });
    expectNoHandoffAndKeptDraft();
  } finally {
    await act(async () => { save.release(true); await save.promise; });
  }
}

describe('ADR 1039 D8 — original owned save-to-chat handoff', () => {
  it('a current held save survives its own same-brief title and callback update and hands off exactly once', async () => {
    const save = heldSave();
    const originalSave = vi.fn(() => save.promise);
    const replacementSave = vi.fn(async () => false);
    entries.mockReturnValue([cd]);
    const mounted = render(<HandoffHost {...handoffProps(originalSave)} />);
    try {
      clickAsk();
      expect(originalSave).toHaveBeenCalledTimes(1);
      expect(staged).toEqual([]);
      expect(screen.getByTestId('handoff-location').textContent).toBe('/creative-briefs/cb-1');
      mounted.rerender(<HandoffHost {...handoffProps(replacementSave)} title="Saved spring hero" dirty={false} />);
      await act(async () => { save.release(true); await save.promise; });
      expect(screen.getByTestId('handoff-location').textContent).toBe(`/?agent=${encodeURIComponent(CREATIVE_DIRECTOR_AGENT_ID)}`);
      expect(screen.getByTestId('handed-off-draft').textContent).toBe(i18n.t('creative-briefs:askCreativeDirectorDraft', {
        title: 'Saved spring hero', briefId: 'cbrief:spring', orgId: 'org-acme',
      }));
      expect(staged).toHaveLength(1);
      expect(composerSeed.takeStagedComposerDraft()).toBeNull();
      expect(replacementSave).not.toHaveBeenCalled();
    } finally {
      await act(async () => { save.release(true); await save.promise; });
    }
  });

  it('refuses a held successful save after canonical auth retirement without touching the newer draft', async () => {
    await refuseRetiredScope('auth');
  });
  // Rescue: no 'workspace' variant — on main a workspace switch reloads the app (ADR 1148 D2a).
  it('refuses a held successful save after canonical owner ABA without touching the newer draft', async () => {
    await refuseRetiredScope('ABA');
  });
  it('unmount retires the held save without navigation or foreign draft consumption', async () => {
    const save = heldSave();
    const onSave = vi.fn(() => save.promise);
    const props = handoffProps(onSave);
    entries.mockReturnValue([cd]);
    const mounted = render(<HandoffHost {...props} />);
    try {
      clickAsk();
      expect(onSave).toHaveBeenCalledTimes(1);
      mounted.rerender(<HandoffHost {...props} visible={false} />);
      composerSeed.stageComposerDraft('new-owner draft');
      await act(async () => { save.release(true); await save.promise; });
      expectNoHandoffAndKeptDraft();
    } finally {
      await act(async () => { save.release(true); await save.promise; });
    }
  });
  it('a rendered brief identity ABA retires the original held save', async () => { await refusePropABA('brief'); });
  it('a rendered org identity ABA retires the original held save', async () => { await refusePropABA('org'); });
  it('catalog removal and restoration cannot revive a held handoff', async () => { await refuseCatalogChange('removed'); });
  it('a catalog version ABA cannot revive a held handoff', async () => { await refuseCatalogChange('version'); });
  it('a newer admitted handoff wins while the older save remains held', async () => {
    const save = heldSave();
    const onSave = vi.fn<() => Promise<boolean>>().mockImplementationOnce(() => save.promise).mockResolvedValue(true);
    entries.mockReturnValue([cd]);
    render(<HandoffHost {...handoffProps(onSave)} />);
    try {
      clickAsk();
      expect(onSave).toHaveBeenCalledTimes(1);
      await act(async () => { clickAsk(); });
      expect(onSave).toHaveBeenCalledTimes(2);
      const newerDraft = screen.getByTestId('handed-off-draft').textContent;
      expect(newerDraft).toBe(i18n.t('creative-briefs:askCreativeDirectorDraft', {
        title: 'Spring hero', briefId: 'cbrief:spring', orgId: 'org-acme',
      }));
      await act(async () => { save.release(true); await save.promise; });
      expect(screen.getByTestId('handed-off-draft').textContent).toBe(newerDraft);
      expect(staged).toHaveLength(1);
      expect(composerSeed.takeStagedComposerDraft()).toBeNull();
    } finally {
      await act(async () => { save.release(true); await save.promise; });
    }
  });
  // Rescue: no 'non-settled scope' case — main has no pending auth phase to refuse in.
});
