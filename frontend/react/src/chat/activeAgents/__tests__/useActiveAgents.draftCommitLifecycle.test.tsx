/** Real React state/commit authority, including interrupted work; no owner mirror. */
import { StrictMode, Suspense, startTransition, useLayoutEffect, useState } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useActiveAgents, type DraftAgentContext, type DraftAgentCommit, type UseActiveAgentsResult } from '../useActiveAgents.js';
import { DEFAULT_ASSISTANT_ID } from '../constants.js';
import type { ActiveAgentRow } from '../types.js';
import type { AgentMentionEntry } from '../../lib/agentMentions.js';
import type { ChatSession } from '../../types.js';

const row: ActiveAgentRow = { agentId: 'qa.strategist', persona: 'Strategist', slug: 'strategist', modelClass: 'chat', addedAt: '2026-11-18' };
const other: AgentMentionEntry = { agentId: 'qa.research', displayName: 'Research', persona: 'Research', slug: 'research', description: '', modelClass: 'chat', packName: 'qa', packVersion: '1' };
const initial = (): ChatSession => ({ id: 'same', title: 'same', messages: [], createdAt: '2026-11-18' });
type Props = { owner: object; proof: object | null; admitted: boolean; retired?: boolean; legacy?: boolean };
type Control = { agents: UseActiveAgentsResult; raw: ChatSession; setRaw: React.Dispatch<React.SetStateAction<ChatSession>> };
function fixture(seed = initial()) {
  let resume!: () => void;
  const heldWork = new Promise<void>((resolve) => { resume = resolve; });
  const receipts: DraftAgentCommit[] = [], renders: object[] = [], commits: object[] = [];
  let control: Control | undefined, change: React.Dispatch<React.SetStateAction<Props>> | undefined;
  let suspendOwner: object | null = null, suspendTarget = false, sawSuspendedTarget = false;
  let queuedTarget: ChatSession['activeAgents'];
  function Probe(props: Props) {
    const [session, setSession] = useState(seed);
    const context: DraftAgentContext = { owner: props.owner, sessionId: 'same', admissionKey: props.proof,
      admitted: props.admitted, retired: props.retired ?? false, isCurrent: () => true,
      onCommittedSelection: (value) => receipts.push(value) };
    const agents = useActiveAgents(session, setSession, props.legacy ? undefined : context);
    renders.push(props.owner);
    useLayoutEffect(() => { control = { agents, raw: session, setRaw: setSession }; commits.push(props.owner); }, [agents, session, props.owner]);
    if (props.owner === suspendOwner) throw heldWork;
    if (suspendTarget && session.activeAgents?.currentAgentId === row.agentId) { sawSuspendedTarget = true; queuedTarget = session.activeAgents; throw heldWork; }
    return <output aria-label="Selected agent">{agents.currentAgentId}</output>;
  }
  function Root({ first }: { first: Props }) {
    const [props, setProps] = useState(first);
    useLayoutEffect(() => { change = setProps; }, []);
    return <Suspense fallback={<p>Waiting for work</p>}><Probe {...props} /></Suspense>;
  }
  const current = (): Control => { if (!control) throw new Error('No committed real-hook control'); return control; };
  const update = (next: Props, transition = false) => act(() => {
    if (!change) throw new Error('Root not committed');
    if (transition) startTransition(() => change?.(next)); else change(next);
  });
  return { receipts, renders, commits, current, update,
    releaseWork: () => act(async () => { resume(); await heldWork; }),
    mount: (first: Props, strict = false) => render(strict ? <StrictMode><Root first={first} /></StrictMode> : <Root first={first} />),
    commitQueuedTo: (next: Props) => act(() => {
      if (!queuedTarget || !change) throw new Error('No actual suspended target/root');
      const target = queuedTarget;
      current().setRaw((session) => ({ ...session, activeAgents: target }));
      change(next);
    }),
    queuedTarget: () => queuedTarget,
    suspendOwner: (owner: object | null) => { suspendOwner = owner; },
    suspendTarget: (value: boolean) => { suspendTarget = value; },
    suspendedTarget: () => sawSuspendedTarget,
  };
}
const selected = () => screen.getByLabelText('Selected agent').textContent;
afterEach(cleanup);

describe('committed draft agent owner', () => {
  it('records a real neutral choice during pending admission and persists only its later committed receipt', () => {
    const f = fixture(), owner = {}, proof = {};
    f.mount({ owner, proof: null, admitted: false }, true);
    act(() => f.current().agents.activateAgent(other));
    expect(selected()).toBe(other.agentId);
    act(() => f.current().agents.switchTo(DEFAULT_ASSISTANT_ID));
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID);
    expect(f.receipts.at(-1)).toEqual({ headerIds: [other.agentId], selectedAgent: null, admitted: false });
    const held = f.current().agents.restoreDraftLineup;
    f.update({ owner, proof, admitted: true });
    act(() => held?.([row], row.agentId));
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID);
    expect(f.current().agents.lineup.map((value) => value.agentId)).toEqual([DEFAULT_ASSISTANT_ID, other.agentId]);
    expect(f.receipts.at(-1)).toEqual({ headerIds: [other.agentId], selectedAgent: null, admitted: true });
  });
  it('does not publish ownership from an actually rendered but abandoned B tree', async () => {
    const f = fixture(), a = {}, b = {}, proof = {};
    f.mount({ owner: a, proof, admitted: true });
    act(() => f.current().agents.activateAgent(other));
    act(() => f.current().agents.switchTo(DEFAULT_ASSISTANT_ID));
    const heldA = f.current().agents.switchTo;
    f.suspendOwner(b);
    f.update({ owner: b, proof: {}, admitted: true }, true);
    expect(f.renders).toContain(b); // The negative exercised B render, rather than merely scheduling it.
    expect(f.commits).not.toContain(b);
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID);
    act(() => heldA(other.agentId));
    expect(selected()).toBe(other.agentId); // The still-committed A callback remains usable.
    f.suspendOwner(null);
    f.update({ owner: a, proof, admitted: true });
    await f.releaseWork();
    expect(f.commits).not.toContain(b);
    expect(selected()).toBe(other.agentId);
  });
  it('never treats queued suspended restoration as a committed receipt and rejects it after revocation', async () => {
    const f = fixture(), owner = {}, proof = {};
    f.mount({ owner, proof, admitted: true });
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID);
    const restore = f.current().agents.restoreDraftLineup;
    f.suspendTarget(true);
    act(() => { startTransition(() => restore?.([row], row.agentId)); });
    expect(f.suspendedTarget()).toBe(true);
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID);
    expect(f.receipts).toEqual([]);
    f.suspendTarget(false);
    f.update({ owner, proof, admitted: false });
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID);
    expect(f.receipts).toEqual([]);
    act(() => restore?.([row], row.agentId));
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID);
    await f.releaseWork();
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID);
    expect(f.receipts).toEqual([]);
    f.update({ owner, proof, admitted: true }); // Same key; a newly committed admission lifetime.
    act(() => restore?.([row], row.agentId));
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID);
    expect(f.receipts).toEqual([]);
    act(() => f.current().agents.restoreDraftLineup?.([row], row.agentId));
    expect(selected()).toBe(row.agentId);
    expect(f.receipts.at(-1)).toEqual({ headerIds: [row.agentId], selectedAgent: row.agentId, admitted: true });
  });
  it('binds rollback to the actual owner when B commits the same raw queued target, then preserves later manual input', async () => {
    const previous = { lineup: [{ ...row, agentId: 'qa.previous', persona: 'Previous' }], currentAgentId: 'qa.previous' };
    const f = fixture({ ...initial(), activeAgents: previous }), a = {}, b = {};
    f.mount({ owner: a, proof: {}, admitted: true });
    expect(selected()).toBe('qa.previous');
    const restoreA = f.current().agents.restoreDraftLineup;
    f.suspendTarget(true);
    act(() => startTransition(() => restoreA?.([row], row.agentId)));
    expect(f.suspendedTarget()).toBe(true);
    f.suspendTarget(false);
    f.commitQueuedTo({ owner: b, proof: {}, admitted: true });
    expect(f.commits).toContain(b);
    expect(f.current().raw.activeAgents).toBe(f.queuedTarget()); // Same raw target, not unrelated B setup.
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID); // No A previous-selection copy into B.
    act(() => f.current().agents.activateAgent(other));
    const manual = f.current().raw.activeAgents;
    expect(selected()).toBe(other.agentId);
    act(() => restoreA?.([row], row.agentId));
    expect(f.current().raw.activeAgents).toBe(manual);
    await f.releaseWork();
    expect(f.current().raw.activeAgents).toBe(manual);
    f.update({ owner: a, proof: {}, admitted: true });
    act(() => restoreA?.([row], row.agentId));
    expect(selected()).not.toBe(row.agentId); // Old A cannot rejoin a new admission lifetime.
  });
  it('preserves removal through admission and refuses an old admitted callback after actual saved-history retirement', () => {
    const f = fixture(), owner = {}, proof = {};
    f.mount({ owner, proof: null, admitted: false });
    act(() => f.current().agents.activateAgent(other));
    act(() => f.current().agents.remove(other.agentId));
    expect(f.current().agents.lineup.map((value) => value.agentId)).toEqual([DEFAULT_ASSISTANT_ID]);
    f.update({ owner, proof, admitted: true });
    expect(f.receipts.at(-1)).toEqual({ headerIds: [], selectedAgent: null, admitted: true });
    const restore = f.current().agents.restoreDraftLineup;
    f.update({ owner, proof, admitted: false, retired: true });
    act(() => restore?.([row], row.agentId));
    expect(selected()).toBe(DEFAULT_ASSISTANT_ID);
    expect(f.receipts.at(-1)?.headerIds).toEqual([]);
  });
  it('keeps ordinary no-context saved membership and preferred-agent restoration', () => {
    const f = fixture();
    f.mount({ owner: {}, proof: null, admitted: false, legacy: true });
    act(() => f.current().agents.restoreLineup('same', [row], row.agentId));
    expect(selected()).toBe(row.agentId);
    act(() => f.current().agents.remove(row.agentId));
    act(() => f.current().agents.restoreLineup('same', [row], row.agentId));
    expect(f.current().agents.lineup.map((value) => value.agentId)).toEqual([DEFAULT_ASSISTANT_ID]);
    expect(f.receipts).toEqual([]);
  });
});
