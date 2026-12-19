/**
 * ADR 0334 §5b ownership (Codex correction 2026-11-10, rescued onto main's auth-change
 * event 2026-12-01): a staged composer draft belongs to the identity it was staged under.
 * Text account A staged must never pre-fill account B's composer: not through the one-shot
 * stage, the deck's claim slot, or a per-tab targeted stage.
 *
 * Identity changes are driven through the REAL `setCurrentIdToken` (a different token mints
 * a new `getCurrentAuthChangeEvent()`), the same path Firebase token publication uses.
 *
 * Reds if: any of the four read paths stops comparing the stage's owner with the current
 * auth event, or a claim from a retired identity is handed on instead of dropped.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { setCurrentIdToken } from '../../client/config.js';
import {
  stageComposerDraft, takeStagedComposerDraft, claimStagedComposerDraft,
  releaseClaimedComposerDraft, stageComposerDraftFor,
} from '../composerSeed.js';

const signInAs = (account: string): void => { setCurrentIdToken(`token-for-${account}`); };

afterEach(() => {
  // Drain every slot so cases stay independent.
  takeStagedComposerDraft('k'); takeStagedComposerDraft(); releaseClaimedComposerDraft();
  setCurrentIdToken(null);
});

describe('composerSeed — a staged draft belongs to the identity that staged it', () => {
  it('the one-shot stage is handed out under the same identity', () => {
    signInAs('A');
    stageComposerDraft('A draft');
    expect(takeStagedComposerDraft()).toBe('A draft');
    expect(takeStagedComposerDraft()).toBeNull(); // still one-shot
  });

  it('the one-shot stage is refused after the account changes, and does not come back', () => {
    signInAs('A');
    stageComposerDraft('private A draft');
    signInAs('B');
    expect(takeStagedComposerDraft()).toBeNull();
    signInAs('A'); // returning to A mints a NEW event: the old stage is gone, not revived
    expect(takeStagedComposerDraft()).toBeNull();
  });

  it('a fresh stage under the new account works normally', () => {
    signInAs('A');
    stageComposerDraft('A draft');
    signInAs('B');
    stageComposerDraft('B draft');
    expect(takeStagedComposerDraft()).toBe('B draft');
  });

  it('the deck claim is dropped, not handed on, when the account changed before it was claimed or released', () => {
    signInAs('A');
    stageComposerDraft('A handoff');
    signInAs('B');
    expect(claimStagedComposerDraft()).toBeNull();
    expect(releaseClaimedComposerDraft()).toBeNull();

    signInAs('A');
    stageComposerDraft('A handoff 2');
    expect(claimStagedComposerDraft()).toBe('A handoff 2'); // same identity: claimed
    signInAs('B');
    expect(releaseClaimedComposerDraft()).toBeNull(); // released under B: refused
  });

  it('a per-tab targeted stage is refused after the account changes', () => {
    signInAs('A');
    stageComposerDraftFor('k', 'A tab text');
    signInAs('B');
    expect(takeStagedComposerDraft('k')).toBeNull();
    signInAs('B');
    stageComposerDraftFor('k', 'B tab text');
    expect(takeStagedComposerDraft('k')).toBe('B tab text');
  });
});
