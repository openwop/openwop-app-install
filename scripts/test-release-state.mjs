// ADR 1253 D6: scripts/release-state.mjs. Run: node --test scripts/test-release-state.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, parseWorktrees, inAll } from './release-state.mjs';

const pr = { number: 7, branch: 'feat/x', head: 'h', mergeCommit: 'm' };
// By default production contains the PR (m, h) and nothing else.
const facts = (over = {}) => ({ live: 'L', containsLive: (o) => o === 'm' || o === 'h', remoteBranches: new Map(), localBranches: new Map(), worktrees: [], openBases: new Set(['main']), ...over });
const wt = (o) => ({ dirty: false, ...o });

test('MERGED until production serves a commit that contains it; nothing is offered for cleanup before that', () => {
  const r = classify(pr, facts({ containsLive: () => false, remoteBranches: new Map([['feat/x', 'h']]) }));
  assert.equal(r.state, 'MERGED'); assert.match(r.next, /deploy is owed; nothing to clean yet/);
  assert.deepEqual(r.left, [], 'a --json reader must not see anything to clean before the deploy');
  const u = classify(pr, facts({ live: null, remoteBranches: new Map([['feat/x', 'h']]), localBranches: new Map([['feat/x', 'h']]), worktrees: [wt({ path: '/w', branch: 'feat/x', head: 'h' })] }));
  assert.deepEqual([u.state, u.left], ['UNKNOWN', []], '…or on a guess');
});

test('LIVE names what is left when its tip is the PR head; CLEANED only when nothing is', () => {
  const r = classify(pr, facts({ remoteBranches: new Map([['feat/x', 'h'], ['other', 'z']]), localBranches: new Map([['feat/x', 'h']]), worktrees: [wt({ path: '/w/x', branch: 'feat/x', head: 'h' }), wt({ path: '/w/y', branch: 'feat/y', head: 'h' })] }));
  assert.equal(r.state, 'LIVE');
  assert.deepEqual(r.left, ['remote branch origin/feat/x', 'local branch feat/x', 'worktree /w/x']);
  assert.deepEqual(r.held, []);
  assert.equal(classify(pr, facts()).state, 'CLEANED');
  // A tip production already contains (a branch left behind the merge) is safe too.
  assert.deepEqual(classify(pr, facts({ containsLive: (o) => ['m', 'h', 'old'].includes(o), localBranches: new Map([['feat/x', 'old']]) })).left, ['local branch feat/x']);
});

test('a branch of the same NAME holding other commits is never offered for cleanup', () => {
  const r = classify(pr, facts({ remoteBranches: new Map([['feat/x', 'new1']]), localBranches: new Map([['feat/x', 'new2']]), worktrees: [wt({ path: '/w/new-work', branch: 'feat/x', head: 'new3' })] }));
  assert.deepEqual(r.left, []);
  assert.equal(r.held.length, 3);
  assert.equal(r.state, 'CLEANED', 'nothing of this PR is left');
  assert.match(r.next, /^nothing — do not delete \(holds commits not in this PR, unless a reason is given\): remote branch origin\/feat\/x; local branch feat\/x; worktree \/w\/new-work$/);
  // Mixed: the remote is the PR's, the local branch moved on.
  const m = classify(pr, facts({ remoteBranches: new Map([['feat/x', 'h']]), localBranches: new Map([['feat/x', 'new']]) }));
  assert.deepEqual([m.state, m.left, m.held], ['LIVE', ['remote branch origin/feat/x'], ['local branch feat/x']]);
  assert.match(m.next, /^clean up: remote branch origin\/feat\/x — do not delete \(holds commits not in this PR, unless a reason is given\): local branch feat\/x$/);
  // A tip that cannot be read, or cannot be compared, is not offered.
  assert.deepEqual(classify(pr, facts({ localBranches: new Map([['feat/x', undefined]]) })).left, []);
  assert.deepEqual(classify(pr, facts({ containsLive: (o) => (o === 'm' ? true : null), localBranches: new Map([['feat/x', 'q']]) })).left, []);
});

test('the default branch is never offered, even at the PR head (a fork PR whose head is named main)', () => {
  const r = classify({ ...pr, branch: 'main' }, facts({ remoteBranches: new Map([['main', 'h']]), localBranches: new Map([['main', 'h']]), worktrees: [wt({ path: '/repo', branch: 'main', head: 'h' })] }));
  assert.deepEqual(r.left, []); assert.equal(r.held.length, 3); assert.doesNotMatch(r.next, /clean up/);
});

test('a squash merge is live through its merge commit; a merge commit through either', () => {
  assert.equal(classify(pr, facts({ containsLive: (o) => o === 'm' })).state, 'CLEANED', 'the head is not an ancestor after a squash');
  assert.equal(classify(pr, facts({ containsLive: (o) => o === 'h' })).state, 'CLEANED');
});

test('never LIVE or CLEANED on a guess', () => {
  assert.equal(classify(pr, facts({ live: null })).state, 'UNKNOWN', 'what production serves could not be read');
  assert.equal(classify(pr, facts({ containsLive: () => null })).state, 'UNKNOWN', 'a commit this clone does not have');
  assert.equal(classify(pr, facts({ containsLive: (o) => (o === 'm' ? null : false) })).state, 'UNKNOWN', 'one "no" and one "cannot tell" is not a "no"');
  assert.equal(classify({ ...pr, head: null, mergeCommit: null }, facts()).state, 'UNKNOWN', 'no commit to compare');
  assert.match(classify(pr, facts({ live: null })).next, /do not clean up on this/);
  const r = classify(pr, facts({ complete: false }));
  assert.equal(r.state, 'UNKNOWN', 'a listing failed: an empty list is not "nothing left"');
  assert.match(r.next, /listing failed/);
  assert.equal(classify(pr, facts({ complete: false, localBranches: new Map([['feat/x', 'h']]) })).state, 'LIVE', 'what WAS listed is still named');
});

test('live means BOTH halves serve it: the backend and the frontend deploy separately', () => {
  const T = { 'x>B': true, 'x>F': true, 'y>B': true, 'y>F': false, 'z>B': true, 'z>F': null };
  const anc = (a, b) => T[`${a}>${b}`];
  assert.equal(inAll('x', ['B', 'F'], anc), true);
  assert.equal(inAll('y', ['B', 'F'], anc), false, 'the backend has it, the frontend does not yet');
  assert.equal(inAll('z', ['B', 'F'], anc), null, 'one half cannot be compared');
  assert.equal(inAll('x', [], anc), null, 'nothing read from production');
});

test('worktree list parsing: head and branch, and a detached worktree has no branch', () => {
  const w = parseWorktrees('worktree /a\nHEAD 1\nbranch refs/heads/main\n\nworktree /b\nHEAD 2\ndetached\n\nworktree /c\nHEAD 3\nbranch refs/heads/feat/x\n');
  assert.deepEqual(w, [{ path: '/a', branch: 'main', head: '1' }, { path: '/b', branch: null, head: '2' }, { path: '/c', branch: 'feat/x', head: '3' }]);
});

test('a worktree with uncommitted or untracked work is never offered, at the PR head or not', () => {
  const at = (dirty) => classify(pr, facts({ localBranches: new Map([['feat/x', 'h']]), worktrees: [{ path: '/w/x', branch: 'feat/x', head: 'h', dirty }] }));
  assert.deepEqual(at(false).left, ['local branch feat/x', 'worktree /w/x']);
  assert.deepEqual(at(true).left, ['local branch feat/x']);
  assert.deepEqual(at(true).held, ['worktree /w/x (has uncommitted or untracked files)']);
  assert.deepEqual(at(null).held, ['worktree /w/x (its status could not be read)']);
  assert.deepEqual(at(undefined).left, ['local branch feat/x'], 'no answer is not "clean"');
  const only = classify(pr, facts({ worktrees: [{ path: '/w/x', branch: 'feat/x', head: 'h', dirty: true }] }));
  assert.equal(only.state, 'CLEANED'); assert.match(only.next, /do not delete.*worktree \/w\/x \(has uncommitted/);
});

test('a remote branch an open PR is based on is never offered: deleting it closes that PR for good', () => {
  const r = (openBases) => classify(pr, facts({ remoteBranches: new Map([['feat/x', 'h']]), localBranches: new Map([['feat/x', 'h']]), openBases }));
  assert.deepEqual(r(new Set(['main'])).left, ['remote branch origin/feat/x', 'local branch feat/x']);
  const stacked = r(new Set(['main', 'feat/x']));
  assert.deepEqual(stacked.left, ['local branch feat/x']);
  assert.match(stacked.held[0], /an open PR is based on it: retarget that PR first/);
  const blind = r(null);
  assert.deepEqual(blind.left, ['local branch feat/x'], 'the open PRs could not be listed: no remote branch is offered');
  assert.match(blind.held[0], /could not be listed/);
  assert.deepEqual(classify(pr, { live: 'L', containsLive: () => true, remoteBranches: new Map([['feat/x', 'h']]), localBranches: new Map(), worktrees: [] }).left, [], 'the default is "could not be listed"');
});
