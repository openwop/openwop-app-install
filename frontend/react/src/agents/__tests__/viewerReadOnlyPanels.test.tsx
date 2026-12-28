/**
 * ADR 0775 P3 (`ARUX-18`) — the agent workspace's edit panels are read-only for
 * a viewer. Before this a viewer was offered the Instructions editor, the
 * Guardrails Add/Edit, the Voice form and the portfolio's assign/remove, and
 * learned only on save (an honest 403 by then, but after the typing).
 *
 * Each case renders the same panel as a viewer and as an editor, so a pass is
 * never just "the control was never there".
 *
 * Sabotage-witnessed (wave 51): `canWriteAgents` returning true for a member
 * without `workspace:write` reds every viewer case; each panel's own `canWrite`
 * branch (Instructions prompt editor + read-only line, Guardrails Add AND Edit,
 * Voice provider field + Save, portfolio assign AND Unassign) reds its own case.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { EffectiveAccess } from '../../client/accessClient.js';
import type { AgentProfile, RosterEntry } from '../rosterClient.js';

type AccessState = { access: EffectiveAccess; resolved: boolean };
type RosterClient = typeof import('../rosterClient.js');
type AgentsClient = typeof import('../../client/agentsClient.js');
type WfClient = typeof import('../../workflows/workflowsClient.js');
type ByokClient = typeof import('../../byok/lib/byokClient.js');

const VIEWER: AccessState = { access: { roles: ['viewer'], scopes: ['workspace:read'], basis: 'member' }, resolved: true };
const EDITOR: AccessState = { access: { roles: ['editor'], scopes: ['workspace:read', 'workspace:write'], basis: 'member' }, resolved: true };
const { access, getAgentProfile, updateRosterEntry, updateUserAgent, listWorkflowSummaries } = vi.hoisted(() => ({
  access: { current: null as AccessState | null },
  getAgentProfile: vi.fn<RosterClient['getAgentProfile']>(),
  updateRosterEntry: vi.fn<RosterClient['updateRosterEntry']>(),
  updateUserAgent: vi.fn<AgentsClient['updateUserAgent']>(),
  listWorkflowSummaries: vi.fn<WfClient['listWorkflowSummaries']>(),
}));
vi.mock('../../client/useEffectiveAccess.js', async (orig) => ({
  ...(await orig<typeof import('../../client/useEffectiveAccess.js')>()),
  useEffectiveAccessState: (): AccessState => {
    if (!access.current) throw new Error('set the caller with as() first');
    return access.current;
  },
}));
vi.mock('../rosterClient.js', async (orig) => ({ ...(await orig<RosterClient>()), getAgentProfile, updateRosterEntry }));
vi.mock('../../client/agentsClient.js', async (orig) => ({ ...(await orig<AgentsClient>()), updateUserAgent }));
// ADR 1212 A3 — the page reads the host's speech-provider list; stub it (ADR 0661).
vi.mock('../../byok/lib/speechProvidersClient.js', async (orig) => ({
  ...(await orig<typeof import('../../byok/lib/speechProvidersClient.js')>()),
  listSpeechProviders: async () => [],
}));
vi.mock('../../byok/lib/byokClient.js', async (orig) => ({
  ...(await orig<ByokClient>()),
  listStoredRefs: vi.fn<ByokClient['listStoredRefs']>(async () => []),
}));
vi.mock('../../workflows/workflowsClient.js', async (orig) => ({
  ...(await orig<WfClient>()),
  listWorkflowSummaries,
  getWorkflowAvailability: vi.fn<WfClient['getWorkflowAvailability']>(async () => new Map()),
}));

import { __resetStorageSubjectForTest, setStorageSubject } from '../../platform/storage.js';
import { __resetShellIdentityForTest, noteOwnSignOut } from '../../auth/shellIdentity.js';
import { AgentInstructionsPanel } from '../AgentInstructionsPanel.js';
import { AgentGuardrailsPanel } from '../AgentGuardrailsPanel.js';
import { AgentVoicePanel } from '../AgentVoicePanel.js';
import { AgentWorkflowPortfolioPanel } from '../AgentWorkflowPortfolioPanel.js';

const entry: RosterEntry = {
  rosterId: 'host:ada', persona: 'Ada', agentRef: { agentId: 'user.ada', channel: 'stable' }, workflows: [], tenantId: 't', enabled: true,
  description: 'Reviews invoices.', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
};
/** The same agent with one assigned workflow, so the portfolio renders a card (and its Unassign). */
const entryWithWorkflow: RosterEntry = { ...entry, workflows: ['wf.quarterly-board-pack'] };
/** A stored guardrails profile, so the panel renders its edit bar (not the "none" card). */
const PROFILE: AgentProfile = {
  profileId: 'p-ada', tenantId: 't', roleKey: 'reviewer',
  autonomy: { level: 'review', specLevel: 'recommend' },
  createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
};
const READONLY = /You can view this agent/;

afterEach(cleanup);
beforeEach(() => {
  getAgentProfile.mockReset();
  listWorkflowSummaries.mockReset();
  getAgentProfile.mockResolvedValue(null);
  listWorkflowSummaries.mockResolvedValue([]);
  access.current = null;
});

const as = (who: AccessState): void => { access.current = who; };

describe('Instructions', () => {
  it('a viewer reads the description; no editor, no save buttons', () => {
    as(VIEWER);
    render(<MemoryRouter><AgentInstructionsPanel entry={entry} onChanged={vi.fn()} /></MemoryRouter>);
    expect(screen.getAllByText(READONLY).length).toBeGreaterThan(0);
    expect(screen.getByText('Reviews invoices.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Save/i })).toBeNull();
  });
  it('an editor gets the save buttons (control)', () => {
    as(EDITOR);
    render(<MemoryRouter><AgentInstructionsPanel entry={entry} onChanged={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByText(READONLY)).toBeNull();
    expect(screen.getAllByRole('button', { name: /Save/i }).length).toBeGreaterThan(0);
  });
});

/** Red when a save handler removes only the stored draft, not the write still waiting, or
 *  drops the draft of text typed while the save was running; or when a draft is offered to,
 *  or kept for, anyone but the person who typed it. */
describe('Instructions — the draft of a saved text', () => {
  const pause = (): void => { act(() => { vi.advanceTimersByTime(2000); }); };
  const mount = (person: string | null = 'uid-1'): void => {
    vi.useFakeTimers();
    setStorageSubject(person);
    as(EDITOR);
    render(<MemoryRouter><AgentInstructionsPanel entry={entry} onChanged={vi.fn()} /></MemoryRouter>);
  };
  const type = (label: string, value: string): void => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
  const click = async (name: string): Promise<void> => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); };
  const DESC = 'owp.draft.for:uid-1:desc.host:ada';
  const drafts = (): string[] => Object.keys(localStorage).filter((k) => k.startsWith('owp.draft.'));
  const OFFER = 'An unsaved draft was found.';
  afterEach(() => { vi.useRealTimers(); localStorage.clear(); __resetStorageSubjectForTest(); __resetShellIdentityForTest(); });

  it('saving right after typing the description leaves none', async () => {
    updateRosterEntry.mockResolvedValueOnce(entry);
    mount();
    type("Ada's role description", 'New words');
    await click('Save');
    expect(updateRosterEntry).toHaveBeenCalledWith('host:ada', { description: 'New words' });
    pause();
    expect(localStorage.getItem(DESC)).toBeNull();
  });

  it('saving right after typing the instructions leaves none', async () => {
    updateUserAgent.mockImplementationOnce(async (_id, patch) => ({ systemPrompt: patch.systemPrompt }) as Awaited<ReturnType<AgentsClient['updateUserAgent']>>);
    mount();
    await click('Raw Markdown');
    type('System prompt (Markdown)', 'Be brief.');
    await click('Save instructions');
    expect(updateUserAgent).toHaveBeenCalledWith('user.ada', { systemPrompt: 'Be brief.' });
    pause();
    expect(localStorage.getItem('owp.draft.for:uid-1:prompt.user.ada')).toBeNull();
  });

  it('text typed while the save runs keeps its draft', async () => {
    let reply!: () => void;
    updateRosterEntry.mockReturnValueOnce(new Promise((r) => { reply = () => r(entry); }));
    mount();
    type("Ada's role description", 'New words');
    await click('Save');
    type("Ada's role description", 'New words and more');
    await act(async () => { reply(); });
    pause();
    expect(localStorage.getItem(DESC)).toBe('New words and more');
  });

  it('is offered to the person who typed it, and to nobody else', () => {
    localStorage.setItem(DESC, 'Typed by the first person');
    mount('uid-2');
    expect(screen.queryByText(OFFER)).toBeNull();
    cleanup();
    mount('uid-1');
    expect(screen.getByText(OFFER)).toBeTruthy();
  });

  it('is not kept or offered when nobody is known, and an old one naming nobody is removed', () => {
    localStorage.setItem('owp.draft.desc.host:ada', 'Typed by somebody');
    localStorage.setItem('owp.draft.prompt.user.ada', 'Typed by somebody');
    localStorage.setItem('owp.draft.desc.host:bo', 'Typed for another agent');
    localStorage.setItem('owp.draft.prompt.user.bo', 'Typed for another agent');
    mount(null);
    expect(screen.queryByText(OFFER)).toBeNull();
    type("Ada's role description", 'New words');
    pause();
    cleanup();
    expect(drafts()).toEqual([]);
  });

  it('is not taken for an old one, whatever the person\'s id looks like', () => {
    mount('desc.1');
    type("Ada's role description", 'New words');
    pause();
    cleanup();
    mount('desc.1');
    expect(screen.getByText(OFFER)).toBeTruthy();
  });

  it('stays with its writer when somebody else signs in under the open page, and nothing more is written', () => {
    mount('uid-1');
    type("Ada's role description", 'First person');
    pause();
    type("Ada's role description", 'First person, unwritten');
    act(() => { setStorageSubject('uid-2'); });
    pause();
    cleanup();
    expect(localStorage.getItem(DESC)).toBe('First person');
    expect(drafts()).toEqual([DESC]);
  });

  it('is not written on leaving once a sign-out has started in this tab', () => {
    mount('uid-1');
    type("Ada's role description", 'Typed just before signing out');
    noteOwnSignOut();
    cleanup();
    expect(drafts()).toEqual([]);
  });
});

describe('Guardrails', () => {
  it('a viewer is not offered Add guardrails', async () => {
    as(VIEWER);
    render(<AgentGuardrailsPanel rosterId="host:ada" persona="Ada" />);
    // Settled on the "none" card — not still loading, not an error.
    expect(await screen.findByText('No guardrails yet')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add/i })).toBeNull();
  });
  it('an editor is (control)', async () => {
    as(EDITOR);
    render(<AgentGuardrailsPanel rosterId="host:ada" persona="Ada" />);
    expect(await screen.findByRole('button', { name: /Add/i })).toBeTruthy();
  });
  it('a viewer of STORED guardrails is told they are read-only, and not offered Edit profile', async () => {
    as(VIEWER);
    getAgentProfile.mockResolvedValue(PROFILE);
    render(<AgentGuardrailsPanel rosterId="host:ada" persona="Ada" />);
    expect(await screen.findByText(READONLY)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit profile' })).toBeNull();
  });
  it('an editor of stored guardrails gets Edit profile (control)', async () => {
    as(EDITOR);
    getAgentProfile.mockResolvedValue(PROFILE);
    render(<AgentGuardrailsPanel rosterId="host:ada" persona="Ada" />);
    expect(await screen.findByRole('button', { name: 'Edit profile' })).toBeTruthy();
    expect(screen.queryByText(READONLY)).toBeNull();
  });
});

describe('Voice', () => {
  it('a viewer sees disabled fields and no Save', async () => {
    as(VIEWER);
    render(<AgentVoicePanel rosterId="host:ada" />);
    await waitFor(() => expect(getAgentProfile).toHaveBeenCalled());
    expect(screen.getByText(READONLY)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Save/i })).toBeNull();
    const fields = screen.getAllByRole('combobox');
    expect(fields).toHaveLength(1); // the provider select (the key select needs a BYOK provider)
    for (const el of fields) expect(el instanceof HTMLSelectElement && el.disabled).toBe(true);
  });
  it('an editor gets Save (control)', async () => {
    as(EDITOR);
    render(<AgentVoicePanel rosterId="host:ada" />);
    expect(await screen.findByRole('button', { name: /Save/i })).toBeTruthy();
  });
});

describe('Workflow portfolio', () => {
  it('a viewer has no assign control, and no Unassign on an assigned workflow', async () => {
    as(VIEWER);
    render(<MemoryRouter><AgentWorkflowPortfolioPanel entry={entryWithWorkflow} onChanged={vi.fn()} /></MemoryRouter>);
    expect(await screen.findByText(READONLY)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Run now' })).toBeTruthy(); // the card rendered
    expect(screen.queryByRole('button', { name: /Assign/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Unassign' })).toBeNull();
  });
  it('an editor does (control)', async () => {
    as(EDITOR);
    render(<MemoryRouter><AgentWorkflowPortfolioPanel entry={entryWithWorkflow} onChanged={vi.fn()} /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Assign workflow' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unassign' })).toBeTruthy();
  });
});
