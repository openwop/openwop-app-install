#!/usr/bin/env node
/**
 * release-state.mjs — where each merged PR stands: live or not, cleaned up or not (ADR 1253 D6).
 *
 * WHY. A session learns that its work is merged AND deployed only when the release
 * manager tells it, and only then removes its branches and worktrees. That message is
 * the step that stalls. Everything it says can be read: the PR's merge, the commit
 * production serves, and which branches and worktrees still exist. This reads them.
 *
 *   MERGED       on main; production does not serve it yet (a deploy is owed)
 *   LIVE         production serves a commit that contains it; something is left to clean
 *   CLEANED      live, and no remote branch, local branch or worktree remains
 *
 * It deletes nothing and deploys nothing. Its one write: when this clone does not
 * have a commit production serves, it runs `git fetch origin <that commit>`.
 * `--mine` lists only PRs whose branch has a local branch or worktree in this clone.
 *
 * A branch or worktree is offered for cleanup ONLY when its tip is the PR's head or
 * is already contained in what production serves. A branch of the same NAME holding
 * anything else (a reused name, work continued after the merge) is reported as
 * "holds commits not in this PR: do not delete". Also never offered: the default
 * branch; a worktree with anything uncommitted or untracked (or whose status cannot
 * be read); a remote branch an OPEN PR is based on (deleting it closes that PR for
 * good), or any remote branch when the open PRs cannot be listed.
 *
 *   node scripts/release-state.mjs [--days 3] [--mine] [--json] [--live <sha>]
 *
 * LIVE means BOTH halves serve it: the backend (/api/readiness `build.commit`) and
 * the frontend (/build-info.json `commit`) at OPENWOP_RELEASE_STATE_URL (default
 * https://app.openwop.dev); they deploy separately. If either cannot be read, or is
 * not a commit this clone can get, every PR reads UNKNOWN: never LIVE on a guess.
 * If a branch or worktree listing fails, nothing reads CLEANED.
 * Exit 0; 1 when the merged PRs could not be listed; 2 on a usage error.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_BRANCHES = new Set(['main', 'master']);

/**
 * Pure: one PR's state from facts.
 * `containsLive(oid)` → true | false | null (cannot tell). `remoteBranches` and `localBranches` map a
 * branch name to its tip; `worktrees` is [{ path, branch, head, dirty }] with dirty true | false | null
 * (unreadable); `openBases` is the set of branches open PRs are based on, or null when that could not be
 * listed. `complete` is false when a branch or worktree listing failed.
 */
export function classify(pr, { live, containsLive, remoteBranches, localBranches, worktrees, openBases = null, complete = true }) {
  let left = []; const held = [];
  // Safe to remove only when the tip is this PR's head, or production already contains it.
  const offer = (what, tip) => {
    if (DEFAULT_BRANCHES.has(pr.branch)) { held.push(`${what} (the default branch)`); return; }
    if (tip && (tip === pr.head || (live && containsLive(tip) === true))) left.push(what); else held.push(what);
  };
  if (remoteBranches.has(pr.branch)) {
    const what = `remote branch origin/${pr.branch}`;
    if (openBases === null) held.push(`${what} (the open PRs could not be listed; one may be based on it)`);
    else if (openBases.has(pr.branch)) held.push(`${what} (an open PR is based on it: retarget that PR first)`);
    else offer(what, remoteBranches.get(pr.branch));
  }
  if (localBranches.has(pr.branch)) offer(`local branch ${pr.branch}`, localBranches.get(pr.branch));
  for (const w of worktrees) if (w.branch === pr.branch) {
    if (w.dirty !== false) held.push(`worktree ${w.path} (${w.dirty === true ? 'has uncommitted or untracked files' : 'its status could not be read'})`);
    else offer(`worktree ${w.path}`, w.head);
  }
  let onLive = null;
  if (live) {
    const answers = [pr.mergeCommit, pr.head].filter(Boolean).map((o) => containsLive(o));
    if (answers.includes(true)) onLive = true;
    else if (answers.length && answers.every((a) => a === false)) onLive = false;
  }
  let state = onLive === null ? 'UNKNOWN' : !onLive ? 'MERGED' : left.length ? 'LIVE' : 'CLEANED';
  const keep = held.length ? ` — do not delete (holds commits not in this PR, unless a reason is given): ${held.join('; ')}` : '';
  let next = state === 'MERGED' ? 'a deploy is owed; nothing to clean yet'
    : state === 'LIVE' ? `clean up: ${left.join('; ')}${keep}`
    : state === 'CLEANED' ? `nothing${keep}`
    : 'what production serves could not be read or compared; do not clean up on this';
  if (state === 'CLEANED' && !complete) { state = 'UNKNOWN'; next = 'a branch or worktree listing failed; cannot say nothing is left'; }
  if (state !== 'LIVE') left = [];   // nothing is ever offered before it is live, or on a guess: not in the text, not in --json
  return { number: pr.number, branch: pr.branch, state, left, held, next };
}

/** Pure: `git worktree list --porcelain` → [{ path, branch, head }]. */
export function parseWorktrees(text) {
  const out = []; let cur = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9), branch: null, head: null }; out.push(cur); }
    else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (cur && line.startsWith('branch refs/heads/')) cur.branch = line.slice(18);
  }
  return out;
}

/** Pure: is `oid` in EVERY commit production serves? true | false | null. `isAncestor(a, b)` → true | false | null. */
export function inAll(oid, lives, isAncestor) {
  if (!lives.length) return null;
  const a = lives.map((l) => isAncestor(oid, l));
  return a.includes(false) ? false : a.every((x) => x === true) ? true : null;
}

const LIMIT = 1000;
function main(argv) {
  const o = { days: 3, mine: false, json: false, live: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mine') o.mine = true; else if (a === '--json') o.json = true;
    else if (a === '--days') o.days = Number(argv[++i]);
    else if (a === '--live') { o.live = argv[++i]; if (!/^[0-9a-f]{7,40}$/.test(o.live ?? '')) { console.error('release-state: --live needs a commit sha'); return 2; } }
    else { console.error(`release-state: unknown argument ${a}`); return 2; }
  }
  if (!Number.isFinite(o.days) || o.days <= 0) { console.error('release-state: --days needs a positive number'); return 2; }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sh = (cmd, args) => { try { return execFileSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 }); } catch { return null; } };
  const base = process.env.OPENWOP_RELEASE_STATE_URL ?? 'https://app.openwop.dev';
  const read = (p, pick) => { try { return pick(JSON.parse(sh('curl', ['-fsS', '-m', '15', `${base}${p}?cb=${Date.now()}`]) ?? 'null')) ?? null; } catch { return null; } };
  // Both halves, or nothing: a commit that cannot be read or fetched makes `lives` empty, and every PR UNKNOWN.
  let lives = o.live ? [o.live] : [read('/api/readiness', (j) => j?.build?.commit), read('/build-info.json', (j) => j?.commit)];
  const have = (c) => sh('git', ['cat-file', '-e', `${c}^{commit}`]) !== null;
  if (lives.some((c) => !c || !/^[0-9a-f]{7,40}$/.test(c))) lives = [];
  for (const c of lives) if (!have(c)) { sh('git', ['fetch', '-q', 'origin', c]); if (!have(c)) { lives = []; break; } }
  lives = [...new Set(lives)];
  const since = new Date(Date.now() - o.days * 86400e3).toISOString().slice(0, 10);
  const raw = sh('gh', ['pr', 'list', '--state', 'merged', '--base', 'main', '--search', `merged:>=${since}`, '--limit', String(LIMIT), '--json', 'number,headRefName,headRefOid,mergeCommit']);
  if (raw === null) { if (o.json) console.log(JSON.stringify({ error: 'could not list merged PRs (gh)' })); console.error('release-state: could not list merged PRs (gh)'); return 1; }
  const prs = JSON.parse(raw).map((p) => ({ number: p.number, branch: p.headRefName, head: p.headRefOid, mergeCommit: p.mergeCommit?.oid ?? null }));
  const truncated = prs.length >= LIMIT;
  const table = (t, name, tip) => new Map((t ?? '').split('\n').filter(Boolean).map((l) => l.split(/\s+/)).map((f) => [f[name]?.replace('refs/heads/', ''), f[tip]]).filter(([n]) => n));
  const remote = sh('git', ['ls-remote', '--heads', 'origin']);
  const local = sh('git', ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']);
  const wt = sh('git', ['worktree', 'list', '--porcelain']);
  // exit 0 = ancestor, 1 = not; anything else (a commit this clone lacks) = cannot tell
  const isAncestor = (a, b) => { try { execFileSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: root, stdio: 'ignore' }); return true; } catch (e) { return e.status === 1 ? false : null; } };
  const facts = {
    live: lives.length ? lives.join(',') : null,
    containsLive: (oid) => inAll(oid, lives, isAncestor),
    remoteBranches: table(remote, 1, 0), localBranches: table(local, 0, 1),
    worktrees: parseWorktrees(wt ?? '').map((w) => { const st = sh('git', ['-C', w.path, 'status', '--porcelain']); return { ...w, dirty: st === null ? null : st.trim() !== '' }; }),
    openBases: (() => { const j = sh('gh', ['pr', 'list', '--state', 'open', '--limit', String(LIMIT), '--json', 'baseRefName']); try { const a = JSON.parse(j); return a.length >= LIMIT ? null : new Set(a.map((p) => p.baseRefName)); } catch { return null; } })(),
    complete: remote !== null && local !== null && wt !== null,
  };
  let rows = prs.map((p) => classify(p, facts));
  if (o.mine) rows = rows.filter((r) => facts.localBranches.has(r.branch) || facts.worktrees.some((w) => w.branch === r.branch));
  if (o.json) { console.log(JSON.stringify({ live: lives, since, truncated, rows }, null, 2)); return 0; }
  console.log(`release-state: production serves ${lives.length ? lives.map((c) => c.slice(0, 12)).join(' (backend) and ') + (lives.length > 1 ? ' (frontend)' : ' (both halves)') : 'UNKNOWN'}; PRs merged since ${since}${o.mine ? ' with a branch or worktree in this clone' : ''}: ${rows.length}`);
  if (truncated) console.log(`  WARNING: the list stopped at ${LIMIT} PRs; older ones in the window are missing. Use a smaller --days.`);
  for (const st of ['MERGED', 'LIVE', 'UNKNOWN']) for (const r of rows.filter((x) => x.state === st)) console.log(`  ${st.padEnd(8)} #${r.number} ${r.branch}\n           next: ${r.next}`);
  for (const r of rows.filter((x) => x.state === 'CLEANED' && x.held.length)) console.log(`  CLEANED  #${r.number} ${r.branch}\n           next: ${r.next}`);
  console.log(`  CLEANED  ${rows.filter((r) => r.state === 'CLEANED').length}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
