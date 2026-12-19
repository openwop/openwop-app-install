/** Actual bookmark/reducer/hook storage; no agent, membership or wire authority. */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyTabDeck, readDraftAgentIntent, sameDraftAgentIntent, tabDeckReducer, type DraftAgentIntent } from '../tabDeckModel.js';
import { loadTabDeck, loadWorkspaceTabDeck, saveTabDeck, workspaceDeckSubject } from '../tabDeckPersistence.js';
import { useTabDeck } from '../useTabDeck.js';

const intent: DraftAgentIntent = { v: 1, headerIds: ['qa.strategist', 'qa.research'], selectedAgent: 'qa.strategist', clientOrgId: null };
const subject = workspaceDeckSubject('u1', 'w1');
const state = () => tabDeckReducer(emptyTabDeck, { type: 'open', sessionId: 'a' });
const withIntent = () => tabDeckReducer(state(), { type: 'setDraftAgentIntent', sessionId: 'a', intent });
beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe('closed unsent agent bookmark', () => {
  it('compares semantic fields independently of property insertion order while retaining chip order', () => {
    const reordered = { clientOrgId: null, selectedAgent: 'qa.strategist', headerIds: [...intent.headerIds], v: 1 as const };
    expect(sameDraftAgentIntent(intent, reordered)).toBe(true);
    expect(sameDraftAgentIntent(intent, { ...intent, headerIds: [...intent.headerIds].reverse() })).toBe(false);
    const first = withIntent();
    expect(tabDeckReducer(first, { type: 'setDraftAgentIntent', sessionId: 'a', intent: reordered })).toBe(first);
  });
  it('rejects unknown/private fields, unbounded IDs, duplicate chips and a selected nonmember', () => {
    expect(readDraftAgentIntent(intent)).toEqual(intent);
    for (const bad of [
      { ...intent, prompt: 'must not store' }, { ...intent, headerIds: ['x'.repeat(257)] },
      { ...intent, headerIds: ['qa.strategist', 'qa.strategist'] },
      { ...intent, selectedAgent: 'not-a-member' }, { ...intent, headerIds: Array.from({ length: 33 }, (_, n) => String(n)) },
    ]) expect(readDraftAgentIntent(bad)).toBeUndefined();
  });
  it('round-trips only the opt-in workspace field and never adopts legacy user intent into another workspace', () => {
    saveTabDeck(withIntent(), subject, { includeDraftAgentIntent: true });
    expect(loadTabDeck(subject, { includeDraftAgentIntent: true })?.tabs[0]?.draftAgentIntent).toEqual(intent);
    expect(loadTabDeck(subject)?.tabs[0]?.draftAgentIntent).toBeUndefined();
    expect(loadTabDeck(workspaceDeckSubject('u2', 'w1'), { includeDraftAgentIntent: true })).toBeNull();
    expect(loadTabDeck(workspaceDeckSubject('u1', 'w2'), { includeDraftAgentIntent: true })).toBeNull();
    saveTabDeck(withIntent(), 'legacy', { includeDraftAgentIntent: true });
    const adopted = loadWorkspaceTabDeck(workspaceDeckSubject('legacy', 'w3'), 'legacy', { includeDraftAgentIntent: true });
    expect(adopted.adoptedLegacy).toBe(true);
    expect(adopted.state?.tabs.map((tab) => tab.sessionId)).toEqual(['a']);
    expect(adopted.state?.tabs[0]?.draftAgentIntent).toBeUndefined();
  });
  it('keeps the tab but drops a corrupted optional field and a kind-tab intent', () => {
    const invalid = { ...withIntent(), tabs: [{ ...withIntent().tabs[0]!, draftAgentIntent: { ...intent, credentials: 'forbidden' } }] };
    // The serializer itself refuses the unknown field without dropping the bookmark.
    saveTabDeck(invalid, subject, { includeDraftAgentIntent: true });
    expect(loadTabDeck(subject, { includeDraftAgentIntent: true })?.tabs.map((tab) => tab.sessionId)).toEqual(['a']);
    expect(loadTabDeck(subject, { includeDraftAgentIntent: true })?.tabs[0]?.draftAgentIntent).toBeUndefined();
    const kind = tabDeckReducer(emptyTabDeck, { type: 'open', sessionId: 'kind-a', kind: 'claude-code' });
    expect(tabDeckReducer(kind, { type: 'setDraftAgentIntent', sessionId: 'kind-a', intent })).toBe(kind);
  });
  it('drops on reset rekey, carries only explicit verified recovery, and refuses target collisions or closed tabs', () => {
    const first = withIntent();
    expect(tabDeckReducer(first, { type: 'rekey', fromSessionId: 'a', toSessionId: 'reset' }).tabs[0]?.draftAgentIntent).toBeUndefined();
    expect(tabDeckReducer(first, { type: 'rekey', fromSessionId: 'a', toSessionId: 'ack', preserveDraftAgentIntent: true }).tabs[0]?.draftAgentIntent).toEqual(intent);
    const occupied = tabDeckReducer(first, { type: 'open', sessionId: 'b' });
    expect(tabDeckReducer(occupied, { type: 'rekey', fromSessionId: 'a', toSessionId: 'b', preserveDraftAgentIntent: true })).toBe(occupied);
    const closed = tabDeckReducer(first, { type: 'close', sessionId: 'a' });
    expect(tabDeckReducer(closed, { type: 'setDraftAgentIntent', sessionId: 'a', intent })).toBe(closed);
  });
  it('flushes the actual committed setter on pagehide before the debounce and restores it without seeding', () => {
    const first = renderHook(() => useTabDeck({ persistSubject: subject, persistDraftAgentIntents: true }));
    act(() => { first.result.current.openTab('a'); });
    expect(first.result.current.tabs[0]?.draftAgentIntent).toBeUndefined(); // Placeholder Assistant is not a choice.
    act(() => { first.result.current.setDraftAgentIntent('a', intent); });
    expect(first.result.current.tabs[0]?.draftAgentIntent).toEqual(intent);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    first.unmount();
    const second = renderHook(() => useTabDeck({ persistSubject: subject, persistDraftAgentIntents: true }));
    expect(second.result.current.activeSessionId).toBe('a');
    expect(second.result.current.tabs[0]?.draftAgentIntent).toEqual(intent);
    const held = second.result.current.setDraftAgentIntent;
    second.unmount();
    act(() => held('a', { ...intent, selectedAgent: null }));
    expect(loadTabDeck(subject, { includeDraftAgentIntent: true })?.tabs[0]?.draftAgentIntent).toEqual(intent);
  });
});
