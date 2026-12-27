/**
 * ADR 0775 P4 (`ARWF-11`) — the SPA side of the agent stale-write guards.
 *
 * - An edit built from a read copy carries that copy's version as `If-Match`.
 * - A stale-version refusal (`409`, `details.reason: 'stale_write'`) reads as
 *   "someone changed this agent", never as a status code, and is told apart
 *   from another 409 (a persona-name clash) by the reason, not the message.
 * - Appending a workflow re-reads and appends to the CURRENT list on a stale
 *   refusal, so a workflow added elsewhere is not dropped.
 * - The profile PUT now merges, so the voice panel clears a removed voice with
 *   `null`; omitting it would keep the old voice. The guardrails panel clears the
 *   allowlist the same way, with `[]`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '../../client/errorEnvelope.js';
import { isStaleWrite, writeErrorMessage } from '../agentWriteAccess.js';
import { appendRosterWorkflow, updateRosterEntry, type AgentProfile, type RosterEntry } from '../rosterClient.js';

type RosterClient = typeof import('../rosterClient.js');
const { getAgentProfile, putAgentProfile, listStoredRefs } = vi.hoisted(() => ({
  getAgentProfile: vi.fn<RosterClient['getAgentProfile']>(),
  putAgentProfile: vi.fn<RosterClient['putAgentProfile']>(),
  listStoredRefs: vi.fn<typeof import('../../byok/lib/byokClient.js')['listStoredRefs']>(),
}));
// ADR 1212 A3 — the page reads the host's speech-provider list; stub it (ADR 0661).
vi.mock('../../byok/lib/speechProvidersClient.js', async (orig) => ({
  ...(await orig<typeof import('../../byok/lib/speechProvidersClient.js')>()),
  listSpeechProviders: async () => [],
}));
vi.mock('../../byok/lib/byokClient.js', async (orig) => ({
  ...(await orig<typeof import('../../byok/lib/byokClient.js')>()),
  listStoredRefs,
}));

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const STALE = { code: 'conflict', message: 'This agent changed since you loaded it.', details: { reason: 'stale_write' } };

const entry = (workflows: string[], etag: string): RosterEntry => ({
  rosterId: 'host:pat', persona: 'Pat', agentRef: { agentId: 'a', channel: 'stable' },
  workflows, tenantId: 't', enabled: true, etag,
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
});
/** The `If-Match` header a fetch call carried (null when absent). */
const ifMatchOf = (init: RequestInit | undefined): string | null => new Headers(init?.headers).get('If-Match');

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.doUnmock('../rosterClient.js'); });
beforeEach(() => vi.resetAllMocks());

describe('stale-write classification', () => {
  it('reads a stale_write 409 as "changed since you opened it", and only that 409', () => {
    const stale = new ApiError('x', 409, 'x', 'stale_write');
    const clash = new ApiError('Persona taken', 409, 'Persona taken', undefined);
    expect(isStaleWrite(stale)).toBe(true);
    expect(isStaleWrite(clash)).toBe(false);
    expect(writeErrorMessage(stale, 'forbidden', 'changed')).toBe('changed');
    expect(writeErrorMessage(clash, 'forbidden', 'changed')).toBe('Persona taken');
  });
});

describe('roster client', () => {
  it('sends the read version as a quoted If-Match, and none when it has no version', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json(200, entry([], 'v2')));
    vi.stubGlobal('fetch', fetchMock);
    await updateRosterEntry('host:pat', { label: 'x' }, { ifMatch: 'v1' });
    await updateRosterEntry('host:pat', { label: 'y' });
    expect(ifMatchOf(fetchMock.mock.calls[0]![1])).toBe('"v1"');
    expect(ifMatchOf(fetchMock.mock.calls[1]![1])).toBeNull();
  });

  it('a stale append re-reads the agent and appends to its CURRENT list', async () => {
    const bodies: unknown[] = [];
    const patchVersions: Array<string | null> = [];
    const reads: string[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === 'PATCH') {
        bodies.push(JSON.parse(String(init.body)));
        patchVersions.push(ifMatchOf(init));
        return bodies.length === 1 ? json(409, STALE) : json(200, entry(['wf.a', 'wf.other', 'wf.new'], 'v3'));
      }
      reads.push(String(url));
      return json(200, entry(['wf.a', 'wf.other'], 'v2')); // the re-read: someone added wf.other
    });
    vi.stubGlobal('fetch', fetchMock);
    const saved = await appendRosterWorkflow(entry(['wf.a'], 'v1'), 'wf.new');
    expect(bodies).toEqual([{ workflows: ['wf.a', 'wf.new'] }, { workflows: ['wf.a', 'wf.other', 'wf.new'] }]);
    // The retry writes against the version it just RE-READ, not the stale one.
    expect(patchVersions).toEqual(['"v1"', '"v2"']);
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatch(/\/host\/openwop-app\/roster\/host%3Apat$/);
    expect(saved.workflows).toEqual(['wf.a', 'wf.other', 'wf.new']);
  });

  it('a non-stale failure is not retried', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json(403, { code: 'forbidden', message: 'no' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(appendRosterWorkflow(entry(['wf.a'], 'v1'), 'wf.new')).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('voice panel against the merging profile PUT', () => {
  it('clears a removed voice with null and sends the loaded version', async () => {
    vi.doMock('../rosterClient.js', async (orig) => ({
      ...(await orig<typeof import('../rosterClient.js')>()),
      getAgentProfile, putAgentProfile,
    }));
    const { AgentVoicePanel } = await import('../AgentVoicePanel.js');
    const loaded: AgentProfile = {
      profileId: 'p-pat', tenantId: 't', roleKey: 'custom', etag: 'p1',
      autonomy: { level: 'review', specLevel: 'draft-only' },
      configParameters: { voice: { provider: 'openai', voiceId: 'alloy' } },
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    };
    getAgentProfile.mockResolvedValue(loaded);
    listStoredRefs.mockResolvedValue([]);
    putAgentProfile.mockImplementation(async () => ({ ...loaded, etag: 'p2' }));
    render(<AgentVoicePanel rosterId="host:pat" />);
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Voice ID'), { target: { value: '' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save voice' })); });
    expect(putAgentProfile).toHaveBeenCalledTimes(1);
    const [, input, opts] = putAgentProfile.mock.calls[0]!;
    expect(input.configParameters).toBeNull();
    expect(input).not.toHaveProperty('channels'); // governance fields are no longer resent
    expect(opts).toEqual({ ifMatch: 'p1' });
  });
});

describe('guardrails panel against the merging profile PUT', () => {
  it('sends an emptied allowlist as [] at auto, and leaves it out below auto', async () => {
    vi.doMock('../rosterClient.js', async (orig) => ({
      ...(await orig<typeof import('../rosterClient.js')>()),
      getAgentProfile, putAgentProfile,
    }));
    const { AgentGuardrailsPanel } = await import('../AgentGuardrailsPanel.js');
    const loaded: AgentProfile = {
      profileId: 'p-pat', tenantId: 't', roleKey: 'custom', etag: 'p1',
      autonomy: { level: 'auto', specLevel: 'autonomous-within-policy', withinPolicyActions: ['wf.ok'] },
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    };
    getAgentProfile.mockResolvedValue(loaded);
    putAgentProfile.mockImplementation(async () => loaded);
    const save = async (level: 'auto' | 'review'): Promise<unknown> => {
      render(<AgentGuardrailsPanel rosterId="host:pat" persona="Pat" autonomyLevel={level} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Edit profile' }));
      if (level === 'auto') fireEvent.change(screen.getByLabelText('Within-policy actions'), { target: { value: '' } });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save profile' })); });
      cleanup();
      return putAgentProfile.mock.lastCall![1].autonomy;
    };
    expect(await save('auto')).toEqual({ specLevel: 'autonomous-within-policy', withinPolicyActions: [] });
    expect(await save('review')).not.toHaveProperty('withinPolicyActions');
    expect(putAgentProfile).toHaveBeenCalledTimes(2);
  });

  const panel = async () => {
    vi.doMock('../rosterClient.js', async (orig) => ({
      ...(await orig<typeof import('../rosterClient.js')>()),
      getAgentProfile, putAgentProfile,
    }));
    return (await import('../AgentGuardrailsPanel.js')).AgentGuardrailsPanel;
  };

  it('says that an empty allowlist allows every action', async () => {
    const AgentGuardrailsPanel = await panel();
    getAgentProfile.mockResolvedValue(null);
    render(<AgentGuardrailsPanel rosterId="host:pat" persona="Pat" autonomyLevel="auto" startEditing />);
    expect(await screen.findByText(/Leave empty to allow every action\./)).toBeTruthy();
  });

  it('a failed read offers Retry, never Add, and a first save is create-only', async () => {
    const AgentGuardrailsPanel = await panel();
    getAgentProfile.mockRejectedValueOnce(new Error('getAgentProfile returned 500')).mockResolvedValue(null);
    putAgentProfile.mockImplementation(async () => ({
      profileId: 'p-pat', tenantId: 't', roleKey: 'custom', etag: 'p1', autonomy: { level: 'review', specLevel: 'recommend' },
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }));
    render(<AgentGuardrailsPanel rosterId="host:pat" persona="Pat" startEditing />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByRole('button', { name: /Add|Save/ })).toBeNull();
    fireEvent.click(retry);
    const saveButton = await screen.findByRole('button', { name: 'Save profile' });
    await act(async () => { fireEvent.click(saveButton); });
    expect(putAgentProfile.mock.lastCall![2]).toEqual({ createOnly: true });
  });

  it('a create-only save sends If-None-Match', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => json(200, {}));
    vi.stubGlobal('fetch', fetchMock);
    const client = await vi.importActual<RosterClient>('../rosterClient.js');
    await client.putAgentProfile('host:pat', { roleKey: 'custom', autonomy: { specLevel: 'recommend' } }, { createOnly: true });
    const headers = new Headers(fetchMock.mock.calls[0]![1]?.headers);
    expect([headers.get('If-None-Match'), headers.get('If-Match')]).toEqual(['*', null]);
  });
});

describe('panels that edit one profile', () => {
  /** A one-row profile store that refuses a stale version, as the route does. */
  const store = () => {
    let n = 1;
    let row: AgentProfile = {
      profileId: 'p-pat', tenantId: 't', roleKey: 'custom', etag: 'v1', autonomy: { level: 'review', specLevel: 'recommend' },
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    };
    const write = (patch: Partial<AgentProfile>): AgentProfile => { n += 1; row = { ...row, ...patch, etag: `v${n}` }; return row; };
    getAgentProfile.mockImplementation(async () => row);
    putAgentProfile.mockImplementation(async (_id, input, opts) => {
      if (opts?.ifMatch !== row.etag) throw new ApiError('x', 409, 'x', 'stale_write');
      return write({ ...(input.hitl ? { hitl: input.hitl } : {}), ...(input.configParameters ? { configParameters: input.configParameters } : {}) });
    });
    return { row: () => row, write };
  };
  const mountBoth = async () => {
    vi.doMock('../rosterClient.js', async (orig) => ({
      ...(await orig<typeof import('../rosterClient.js')>()),
      getAgentProfile, putAgentProfile,
    }));
    const { AgentGuardrailsPanel } = await import('../AgentGuardrailsPanel.js');
    const { AgentVoicePanel } = await import('../AgentVoicePanel.js');
    listStoredRefs.mockResolvedValue([]);
    render(<><AgentGuardrailsPanel rosterId="host:pat" persona="Pat" /><AgentVoicePanel rosterId="host:pat" /></>);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Edit profile' }));
    fireEvent.change(screen.getByLabelText('Always require approval (HITL)'), { target: { value: 'wf.typed' } });
  };
  const click = async (name: string) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); };

  it('a save in one panel does not make the next save in another look like someone else\'s edit', async () => {
    const db = store();
    await mountBoth();
    await click('Save voice');
    await click('Save profile'); // typed before the voice save, still there
    expect(db.row()).toMatchObject({ etag: 'v3', hitl: ['wf.typed'] });
    await click('Save voice'); // and back the other way
    expect(db.row().etag).toBe('v4');
  });

  it('an edit made elsewhere before that save is still refused', async () => {
    const db = store();
    const { announceProfileSaved } = await import('../sharedAgentProfile.js');
    await mountBoth();
    const theirs = db.write({ hitl: ['wf.theirs'] }); // another person, unseen by both panels
    await act(async () => { announceProfileSaved('host:pat', theirs, db.write({})); }); // a panel that had seen it saves
    await click('Save profile');
    expect(db.row().hitl).toEqual(['wf.theirs']);
    expect(screen.getAllByText(/Someone changed this agent/).length).toBeGreaterThan(0);
  });
});
