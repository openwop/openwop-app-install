#!/usr/bin/env node
/**
 * review-lane.mjs: the automated review lane (ADR 1169 F4).
 *
 * A PR that quick checks cannot vouch for (a rule in scripts/lib/risk-rules.mjs:
 * dependencies, the gate's own scripts, migrations, vendored schemas, wide diffs,
 * auth, erasure and tenant data, payments, egress, secrets and BYOK) goes
 * through the review agent (.claude/agents/review-lane.md) before the integrator
 * takes it. This script is the deterministic half: it classifies, collects the
 * evidence, and is the ONLY way a `local/review` status gets posted, so the rule
 * "a risky PR passes only with witness evidence for each risky area" is enforced
 * in code, not left to the agent's discipline.
 *
 *   scripts/review-lane.mjs <pr> [--json] [--out <file>]
 *       Build the review packet (JSON) for the agent. Prints a summary and `next:`.
 *   scripts/review-lane.mjs <pr> --gate-only
 *       The non-agent fallback. Posts `local/review`:
 *         success  the PR matches no rule and loosens no test (no review needed);
 *         failure  a risky area has no witness, or a test is loosened without a
 *                  `Test-loosening:` explanation (and a fix request goes on the bus);
 *         pending  risky, with witness evidence: it waits for the review agent.
 *       It never replaces the agent's decision on the same sha, except with a failure.
 *   scripts/review-lane.mjs <pr> --post success|failure --sha <sha> --reason "<why>" [--to <session>]
 *       The agent's outcome. Refuses `success` when the head moved, a risky area has
 *       no witness, or a test loosening is unexplained. `failure` also publishes a
 *       fix request on the release bus (ADR 1169 F3).
 *   scripts/review-lane.mjs <pr> --witness --areas a,b --cmd "<test command>" --sabotage <patch> [--test "<name>"]
 *       Run a sabotage witness and, only if it held, post `local/witness`. The
 *       checkout must be clean at the PR's head. The command must pass, then fail
 *       with the patch applied (the patch is always reverted), then the status
 *       names the areas. Areas add up across runs on the same sha.
 *
 * WITNESS EVIDENCE (the one form this lane reads): a commit status on the PR's
 * EXACT head sha, context `local/witness`, state `success`, description
 *   areas=<area>[,<area>…]; <what went red>
 * A new commit has no status, so a PR that changes must be witnessed again. A
 * `Sabotage:` commit trailer is NOT evidence: it survives later commits it never
 * saw. Any tool may post the status (`witnessDescription` below is the format),
 * but this script's --witness is the one that proves the red before posting.
 *
 * TEST LOOSENING: a test file that loses assertions net, gains a skip/only/todo,
 * or swaps exact matchers for weaker ones is flagged. It is explained only by a
 * `Test-loosening: <why>` line in the PR body or a commit message; an explained
 * loosening still needs the agent, an unexplained one is a failure.
 *
 * Statuses: gh api repos/{owner}/{repo}/statuses/{sha}, context `local/review`.
 * Descriptions start with `gate:` (this fallback) or `review:` (the agent).
 * Decisions append to <git-common-dir>/review-lane/decisions.jsonl for the
 * morning report (ADR 1169 F7). No network except through `gh` and the bus.
 *
 * Env: OPENWOP_REVIEW_LANE_GH (gh binary), OPENWOP_REVIEW_LANE_REPO (owner/repo),
 * OPENWOP_REVIEW_LANE_DIR (packets + log), OPENWOP_REVIEW_LANE_BUS (bus script).
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { AREA_IDS, WIDE_FILES_DEFAULT, classify, reasonLines, ruleById } from './lib/risk-rules.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GH = process.env.OPENWOP_REVIEW_LANE_GH || 'gh';
const BUS = process.env.OPENWOP_REVIEW_LANE_BUS || join(ROOT, 'scripts/lib/release-bus.mjs');
const WIDE = Number(process.env.OPENWOP_BATCH_WIDE_FILES) || WIDE_FILES_DEFAULT;
export const REVIEW_CONTEXT = 'local/review';
export const WITNESS_CONTEXT = 'local/witness';
const MAX_DESC = 140; // GitHub's limit on a status description
const MAX_INLINE_DIFF = 1_000_000;

class Refusal extends Error {}

// ── pure parts (exported for the test) ───────────────────────────────────────

/** Split a unified diff into files with their added and removed lines. */
export function parseDiff(patch) {
  const files = [];
  let cur = null;
  for (const line of String(patch).split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) { cur = { path: m[2], oldPath: m[1], deleted: false, created: false, plus: [], minus: [] }; files.push(cur); continue; }
    if (!cur) continue;
    if (line.startsWith('deleted file mode')) { cur.deleted = true; cur.path = cur.oldPath; continue; }
    if (line.startsWith('new file mode')) { cur.created = true; continue; }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;
    if (line.startsWith('+')) cur.plus.push(line.slice(1));
    else if (line.startsWith('-')) cur.minus.push(line.slice(1));
  }
  return files;
}

const IS_TEST = /(^|\/)(test|tests|__tests__|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)scripts\/test-[^/]+$|(^|\/)test_[^/]+\.py$/;
const ASSERT = /\b(expect|assert)\s*[.(]|\.(toBe|toEqual|toStrictEqual|toThrow\w*|toMatch\w*|toContain\w*|toHave\w*)\(|^\s*(ok|bad|check|has|hasnt)\s+["'$]/;
// Anchored at the start of the statement, so a fixture string that MENTIONS `it.skip(` is not a skip.
const SKIP = /^\s*((it|test|describe)\.(skip|todo|only|skipIf|fixme)\b|x(it|test|describe)\s*\(|@pytest\.mark\.skip)/;
const WEAK = /\.(toBeDefined|toBeTruthy|toBeFalsy|toBeGreaterThan(OrEqual)?|toBeLessThan(OrEqual)?|toBeCloseTo)\(|\.not\.toBe(Null|Undefined)\(|expect\.(anything|any)\(|(object|array)Containing\(/;
const count = (lines, re) => lines.filter((l) => re.test(l)).length;

/** Test files this diff loosens, with why. Moves (assertions net >= 0) are not flagged. */
export function findTestLoosening(diffFiles) {
  const tests = diffFiles.filter((f) => IS_TEST.test(f.path)).map((f) => ({
    file: f.path, deleted: f.deleted,
    assertionsAdded: count(f.plus, ASSERT), assertionsRemoved: count(f.minus, ASSERT),
    skipsAdded: count(f.plus, SKIP) - count(f.minus, SKIP),
    weakAdded: count(f.plus, WEAK), weakRemoved: count(f.minus, WEAK),
  }));
  const net = tests.reduce((n, t) => n + t.assertionsAdded - t.assertionsRemoved, 0);
  const flagged = [];
  for (const t of tests) {
    const why = [];
    if (t.skipsAdded > 0) why.push(`adds ${t.skipsAdded} skip/only/todo`);
    if (t.weakAdded > t.weakRemoved && t.assertionsRemoved > 0) why.push('swaps exact matchers for weaker ones');
    if (net < 0 && t.deleted && t.assertionsRemoved > 0) why.push(`deletes the file (${t.assertionsRemoved} assertions)`);
    else if (net < 0 && t.assertionsRemoved > t.assertionsAdded) why.push(`removes ${t.assertionsRemoved - t.assertionsAdded} assertion(s) net`);
    if (why.length) flagged.push({ ...t, why });
  }
  return { flagged, netAssertions: net };
}

/** The `Test-loosening:` explanations in the PR body and commit messages. */
export function looseningExplanations(body, commits) {
  const texts = [body ?? '', ...(commits ?? []).map((c) => `${c.messageHeadline ?? ''}\n${c.messageBody ?? ''}`)];
  return texts.flatMap((t) => [...t.matchAll(/^\s*Test-loosening:\s*(\S.*)$/gim)].map((m) => m[1].trim()));
}

/** Read `local/witness` from a combined-status response. */
export function readWitness(combined) {
  const s = (combined?.statuses ?? []).find((x) => x.context === WITNESS_CONTEXT);
  if (!s) return null;
  const m = /\bareas=([a-z0-9,-]+)/.exec(s.description ?? '');
  return { state: s.state, description: s.description ?? '', areas: m ? m[1].split(',').filter(Boolean) : [] };
}

export const readReview = (combined) => (combined?.statuses ?? []).find((x) => x.context === REVIEW_CONTEXT) ?? null;

export const clip = (s, n = MAX_DESC) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** The `local/witness` description: areas first, so truncation never drops one. */
export function witnessDescription(areas, label) {
  return clip(`areas=${[...new Set(areas)].sort().join(',')}; red on sabotage: ${label}`);
}

/** ADR numbers cited in text. */
export const citedAdrs = (texts) => [...new Set(texts.flatMap((t) => [...String(t ?? '').matchAll(/\bADR[ -]?(\d{3,4})\b/g)].map((m) => m[1].padStart(4, '0'))))].sort();

function resolveDoc(ref) {
  if (!/^\d{4}$/.test(ref)) return existsSync(join(ROOT, ref)) ? [ref] : [];
  const dir = join(ROOT, 'docs/adr');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.startsWith(`${ref}-`)).sort().map((f) => `docs/adr/${f}`);
}

/**
 * Everything the reviewer needs, and the gate's own verdict. Deterministic: the
 * same PR, statuses and tree give the same packet.
 */
export function buildPacket({ repo, pr, view, names, patch, combined }) {
  const risk = classify(names, { lane: 'review', wide: WIDE });
  const diffFiles = patch == null ? [] : parseDiff(patch);
  const additions = Object.fromEntries((view.files ?? []).map((f) => [f.path, [f.additions, f.deletions]]));
  const loosening = findTestLoosening(diffFiles);
  const explanations = looseningExplanations(view.body, view.commits);
  const witness = readWitness(combined);
  const required = risk.areas.filter((a) => ruleById(a));
  const covered = witness?.state === 'success' ? required.filter((a) => witness.areas.includes(a)) : [];
  const missing = required.filter((a) => !covered.includes(a));
  const risky = risk.reasons.length > 0 || risk.wide != null;
  const ruleFilesTouched = names.filter((f) => /^(AGENTS\.md|CLAUDE\.md|\.claude\/|\.agents\/|docs\/adr\/)/.test(f));
  const adrs = citedAdrs([view.title, view.body, ...(view.commits ?? []).map((c) => `${c.messageHeadline}\n${c.messageBody}`), ...names.map((f) => { const m = /^docs\/adr\/(\d{4})-/.exec(f); return m ? `ADR ${m[1]}` : ''; })]);
  const docRefs = ['AGENTS.md', 'CLAUDE.md', ...required.flatMap((a) => ruleById(a).docs), ...adrs];
  const rulesToRead = [...new Set(docRefs.flatMap(resolveDoc))];

  const why = [];
  let gate;
  const unexplained = loosening.flagged.length > 0 && explanations.length === 0;
  if (unexplained) why.push(`loosens ${loosening.flagged.length} test file(s) with no Test-loosening: explanation`);
  if (missing.length) why.push(`no sabotage witness for: ${missing.join(',')}`);
  if (patch == null && risky) why.push('the diff could not be read, so nobody can review it');
  if (why.length) gate = 'failure';
  else if (risky || loosening.flagged.length) {
    gate = 'pending';
    why.push(risky ? `risky (${[...required, ...(risk.wide ? ['wide'] : [])].join(',')}); witness present; awaiting the review agent` : 'an explained test loosening; awaiting the review agent');
  } else {
    gate = 'success';
    why.push('low risk: no rule matched and no test loosened');
  }

  const inline = patch != null && patch.length <= MAX_INLINE_DIFF;
  return {
    schema: 'openwop-app.review-packet/1',
    repo, pr, headSha: view.headRefOid, baseRef: view.baseRefName, headRef: view.headRefName,
    title: view.title, body: view.body ?? '', author: view.author?.login ?? null,
    commits: (view.commits ?? []).map((c) => ({ oid: c.oid, headline: c.messageHeadline, body: c.messageBody ?? '' })),
    files: names.map((path) => ({ path, additions: additions[path]?.[0] ?? null, deletions: additions[path]?.[1] ?? null, areas: risk.reasons.filter((r) => r.file === path).map((r) => r.area) })),
    risky, areas: required, wide: risk.wide, reasons: reasonLines(risk),
    riskyFiles: [...new Set(risk.reasons.map((r) => r.file))], ruleFilesTouched,
    witness: { context: WITNESS_CONTEXT, status: witness, required, covered, missing },
    testLoosening: { flagged: loosening.flagged, netAssertions: loosening.netAssertions, explanations, unexplained },
    adrsCited: adrs, rulesToRead,
    existingReview: readReview(combined),
    gate: { state: gate, why },
    diff: inline ? patch : null, diffTruncated: patch != null && !inline, diffUnavailable: patch == null,
  };
}

// ── side effects ─────────────────────────────────────────────────────────────

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, ...opts });
}

function gh(args) {
  const r = run(GH, args);
  if (r.error || r.status !== 0) throw new Refusal(`gh ${args.slice(0, 2).join(' ')} failed: ${String(r.stderr || r.error?.message || '').trim().split('\n')[0]}`);
  return r.stdout;
}

const repoName = () => process.env.OPENWOP_REVIEW_LANE_REPO || gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();

function laneDir() {
  if (process.env.OPENWOP_REVIEW_LANE_DIR) return process.env.OPENWOP_REVIEW_LANE_DIR;
  const r = run('git', ['-C', ROOT, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  return join(r.status === 0 ? r.stdout.trim() : join(ROOT, '.git'), 'review-lane');
}

function collect(repo, pr) {
  const view = JSON.parse(gh(['pr', 'view', String(pr), '--repo', repo, '--json', 'number,title,body,state,isDraft,headRefOid,baseRefName,headRefName,files,commits,author']));
  if (view.state !== 'OPEN') throw new Refusal(`#${pr} is ${view.state}, not OPEN`);
  if (view.isDraft) throw new Refusal(`#${pr} is a draft`);
  const names = gh(['pr', 'diff', String(pr), '--repo', repo, '--name-only']).split('\n').map((s) => s.trim()).filter(Boolean);
  let patch = null;
  try { patch = gh(['pr', 'diff', String(pr), '--repo', repo]); } catch { patch = null; }
  const combined = JSON.parse(gh(['api', `repos/${repo}/commits/${view.headRefOid}/status`]));
  return buildPacket({ repo, pr, view, names, patch, combined });
}

function postStatus(repo, sha, context, state, description) {
  gh(['api', '-X', 'POST', `repos/${repo}/statuses/${sha}`, '-f', `state=${state}`, '-f', `context=${context}`, '-f', `description=${clip(description)}`]);
  console.log(`review-lane: posted ${context} = ${state} on ${sha.slice(0, 12)}: ${clip(description)}`);
}

function logDecision(entry) {
  const dir = laneDir();
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, 'decisions.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), host: hostname().split('.')[0], ...entry })}\n`);
}

function fixRequest(packet, reason, to) {
  const repoShort = packet.repo.split('/').pop();
  const event = {
    kind: 'note', from: `review-lane@${hostname().split('.')[0]}`, to: to || '*',
    re: `fix-request ${repoShort}#${packet.pr}`,
    text: clip(`review lane blocked ${packet.headSha.slice(0, 12)}: ${reason}. Packet: scripts/review-lane.mjs ${packet.pr}`, 600),
    pr: packet.pr, sha: packet.headSha, areas: packet.areas,
  };
  const r = run(process.execPath, [BUS, 'publish', JSON.stringify(event)]);
  process.stdout.write(r.stdout || '');
  if (r.status !== 0) console.log(`review-lane: fix request not sent (bus exit ${r.status}); the failure status still stands`);
}

function writePacket(packet, out) {
  const file = out || join(laneDir(), `${packet.pr}-${packet.headSha.slice(0, 12)}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(packet, null, 2)}\n`);
  return file;
}

// ── commands ─────────────────────────────────────────────────────────────────

function cmdPacket(o) {
  const repo = repoName();
  const p = collect(repo, o.pr);
  if (o.json) { process.stdout.write(`${JSON.stringify(p, null, 2)}\n`); return 0; }
  const file = writePacket(p, o.out);
  console.log(`review-lane: #${p.pr} at ${p.headSha.slice(0, 12)}: ${p.risky ? `RISKY (${[...p.areas, ...(p.wide ? ['wide'] : [])].join(', ')})` : 'low risk'}`);
  for (const r of p.reasons) console.log(`  - ${r}`);
  if (p.areas.length) console.log(`  witness: covered [${p.witness.covered.join(',')}] missing [${p.witness.missing.join(',')}]`);
  for (const t of p.testLoosening.flagged) console.log(`  test loosening: ${t.file}: ${t.why.join('; ')}`);
  console.log(`  gate verdict: ${p.gate.state} (${p.gate.why.join('; ')})`);
  console.log(`packet: ${file}`);
  console.log(p.gate.state === 'pending'
    ? 'next: the review agent reads the packet (.claude/agents/review-lane.md) and posts with --post success|failure'
    : `next: scripts/review-lane.mjs ${p.pr} --gate-only posts ${p.gate.state}`);
  return 0;
}

function cmdGateOnly(o) {
  const repo = repoName();
  const p = collect(repo, o.pr);
  const desc = `gate: ${p.gate.why.join('; ')}`;
  const cur = p.existingReview;
  const mayWrite = !cur || p.gate.state === 'failure' || String(cur.description ?? '').startsWith('gate:');
  if (cur && cur.state === p.gate.state && clip(cur.description ?? '') === clip(desc)) {
    console.log(`review-lane: ${REVIEW_CONTEXT} on ${p.headSha.slice(0, 12)} already ${cur.state}; nothing to post`);
  } else if (!mayWrite) {
    console.log(`review-lane: the review agent already decided ${cur.state} on ${p.headSha.slice(0, 12)}; left as it is`);
  } else {
    postStatus(repo, p.headSha, REVIEW_CONTEXT, p.gate.state, desc);
    logDecision({ pr: p.pr, sha: p.headSha, by: 'gate-only', state: p.gate.state, reason: p.gate.why.join('; '), areas: p.areas });
    if (p.gate.state === 'failure') fixRequest(p, p.gate.why.join('; '), o.to);
  }
  return p.gate.state === 'failure' ? 1 : 0;
}

function cmdPost(o) {
  if (!['success', 'failure'].includes(o.post)) throw new Refusal('--post takes success or failure');
  if (!/^[0-9a-f]{40}$/.test(o.sha ?? '')) throw new Refusal('--sha <the 40-character head sha you reviewed> is required');
  if (!o.reason?.trim()) throw new Refusal('--reason "<why>" is required; it is logged for the morning report');
  const repo = repoName();
  const p = collect(repo, o.pr);
  if (p.headSha !== o.sha) throw new Refusal(`#${p.pr}'s head moved to ${p.headSha.slice(0, 12)} after you reviewed ${o.sha.slice(0, 12)}: build a new packet and review again`);
  if (o.post === 'success') {
    if (p.testLoosening.unexplained) throw new Refusal(`#${p.pr} loosens tests with no Test-loosening: explanation (${p.testLoosening.flagged.map((t) => t.file).join(', ')}); the lane may only block it`);
    if (p.witness.missing.length) throw new Refusal(`#${p.pr} has no sabotage witness for ${p.witness.missing.join(',')} on ${p.headSha.slice(0, 12)}; the lane may only block it`);
    if (p.diffUnavailable) throw new Refusal(`#${p.pr}'s diff could not be read; the lane may only block it`);
  }
  postStatus(repo, p.headSha, REVIEW_CONTEXT, o.post, `review: ${o.reason.trim()}`);
  logDecision({ pr: p.pr, sha: p.headSha, by: 'agent', state: o.post, reason: o.reason.trim(), areas: p.areas });
  if (o.post === 'failure') fixRequest(p, o.reason.trim(), o.to);
  return 0;
}

function cmdWitness(o) {
  const areas = String(o.areas ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!areas.length) throw new Refusal('--areas <area>[,<area>…] is required');
  const bad = areas.filter((a) => !AREA_IDS.includes(a));
  if (bad.length) throw new Refusal(`unknown area(s): ${bad.join(',')} (known: ${AREA_IDS.join(',')})`);
  if (!o.cmd) throw new Refusal('--cmd "<the test command>" is required');
  if (!o.sabotage) throw new Refusal('--sabotage <patch file> is required');
  const patch = resolve(o.sabotage);
  if (!existsSync(patch)) throw new Refusal(`no such patch: ${o.sabotage}`);
  const repo = repoName();
  const view = JSON.parse(gh(['pr', 'view', String(o.pr), '--repo', repo, '--json', 'headRefOid,state']));
  const cwd = run('git', ['rev-parse', '--show-toplevel']).stdout.trim();
  const g = (...a) => run('git', ['-C', cwd, ...a]);
  const head = g('rev-parse', 'HEAD').stdout.trim();
  if (head !== view.headRefOid) throw new Refusal(`this checkout is at ${head.slice(0, 12)}, #${o.pr}'s head is ${String(view.headRefOid).slice(0, 12)}: witness the exact head`);
  const dirty = () => g('status', '--porcelain', '--untracked-files=no').stdout.trim();
  if (dirty()) throw new Refusal('the checkout has uncommitted changes: a witness runs on the committed head only');
  const test = () => run('bash', ['-c', o.cmd], { cwd, stdio: ['ignore', 'inherit', 'inherit'] }).status;
  if (test() !== 0) throw new Refusal('the test is not green at the head, so a red under sabotage proves nothing');
  if (g('apply', '--check', patch).status !== 0) throw new Refusal('the sabotage patch does not apply at the head');
  g('apply', patch);
  let red;
  try { red = test(); } finally { g('apply', '-R', patch); }
  if (dirty()) throw new Refusal('the sabotage did not revert cleanly; fix the checkout by hand before anything else');
  if (red === 0) throw new Refusal('vacuous witness: the test stayed green with the sabotage applied, so it does not guard this change');
  const combined = JSON.parse(gh(['api', `repos/${repo}/commits/${head}/status`]));
  const prior = readWitness(combined);
  const all = [...(prior?.state === 'success' ? prior.areas : []), ...areas];
  postStatus(repo, head, WITNESS_CONTEXT, 'success', witnessDescription(all, o.test || o.cmd));
  logDecision({ pr: Number(o.pr), sha: head, by: 'witness', state: 'success', reason: `red under ${o.sabotage}: ${o.test || o.cmd}`, areas });
  return 0;
}

function parseArgs(argv) {
  const o = {};
  const value = ['--out', '--post', '--sha', '--reason', '--to', '--areas', '--cmd', '--sabotage', '--test'];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(0, eq) : a;
    if (value.includes(key)) o[key.slice(2)] = eq > 0 ? a.slice(eq + 1) : argv[++i];
    else if (a === '--json') o.json = true;
    else if (a === '--gate-only') o.gateOnly = true;
    else if (a === '--witness') o.witness = true;
    else if (/^\d+$/.test(a) && o.pr == null) o.pr = Number(a);
    else throw new Refusal(`unexpected argument: ${a}`);
  }
  if (o.pr == null) throw new Refusal('usage: scripts/review-lane.mjs <pr> [--json|--gate-only|--post …|--witness …]');
  return o;
}

export function main(argv) {
  try {
    const o = parseArgs(argv);
    if (o.gateOnly) return cmdGateOnly(o);
    if (o.post) return cmdPost(o);
    if (o.witness) return cmdWitness(o);
    return cmdPacket(o);
  } catch (e) {
    if (e instanceof Refusal) { console.error(`review-lane: ${e.message}`); return 1; }
    throw e;
  }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) process.exitCode = main(process.argv.slice(2));
