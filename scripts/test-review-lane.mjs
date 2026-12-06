#!/usr/bin/env node
/**
 * ADR 1169 F4 — behaviour test for the review lane (scripts/review-lane.mjs) and
 * the shared risk rules (scripts/lib/risk-rules.mjs). A fake `gh` keeps PRs,
 * diffs and commit statuses in a temp dir, and a fake bus records fix requests:
 * no network, no GitHub, no gcloud.
 *
 * It proves:
 *   - the batch lane prints exactly what batch.sh's old inline greps printed, and
 *     the review lane adds auth, erasure/tenant, payments, egress and secrets,
 *     ignoring tests and docs;
 *   - a risky PR with no witness gets `local/review = failure` from --gate-only,
 *     plus a fix request on the bus, and --post success is refused;
 *   - with `local/witness` naming every risky area, --gate-only leaves it pending
 *     and the agent's --post success lands; a later --gate-only does not undo it;
 *   - a test-loosening diff is flagged and fails unless a `Test-loosening:` line
 *     explains it, and the agent cannot pass an unexplained one;
 *   - every status is posted on the PR's exact head sha, and a review of a sha
 *     the head has moved past is refused;
 *   - --witness posts only when the sabotage really reds the command, and always
 *     reverts the sabotage.
 *
 * Sabotage-witnessed (each red, run by hand on 2026-11-27, recorded in the PR):
 *   missing witnesses never computed (missing = []) reds "no witness";
 *   cmdPost skipping the witness check reds "post success refused";
 *   findTestLoosening returning no flags reds "test loosening";
 *   --gate-only posting on the first commit instead of the head reds "exact head sha";
 *   the payments rule deleted reds "classification";
 *   the vacuous-witness check removed reds "--witness";
 *   the schemas rule's limit of 3 dropped reds "classification" (batch.sh parity);
 *   the skip pattern unanchored reds "test loosening" (a fixture string is not a skip).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { classify, reasonLines } from './lib/risk-rules.mjs';
import { findTestLoosening, parseDiff } from './review-lane.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const LANE = join(ROOT, 'scripts/review-lane.mjs');
const RULES = join(ROOT, 'scripts/lib/risk-rules.mjs');
const REPO = 'acme/app';
const HEAD = 'a'.repeat(40);
const FIRST = 'b'.repeat(40);

const FAKE_GH = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const D = process.env.FAKE_GH_DIR; const a = process.argv.slice(2);
fs.appendFileSync(path.join(D, 'calls.log'), JSON.stringify(a) + '\\n');
const read = (f) => fs.readFileSync(path.join(D, f), 'utf8');
const sts = (sha) => { const f = path.join(D, 'statuses-' + sha + '.json'); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : []; };
if (a[0] === 'pr' && a[1] === 'view') { process.stdout.write(read('view-' + a[2] + '.json')); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'diff' && a.includes('--name-only')) { process.stdout.write(read('names-' + a[2] + '.txt')); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'diff') { process.stdout.write(read('diff-' + a[2] + '.patch')); process.exit(0); }
if (a[0] === 'api' && a[1] === '-X') {
  const sha = a[3].split('/').pop(); const f = {}; for (let i = 4; i < a.length; i += 2) { const [k, ...v] = a[i + 1].split('='); f[k] = v.join('='); }
  const all = sts(sha); all.push(f); fs.writeFileSync(path.join(D, 'statuses-' + sha + '.json'), JSON.stringify(all)); process.stdout.write('{}'); process.exit(0);
}
if (a[0] === 'api') { const sha = a[1].split('/')[4]; const latest = {}; for (const s of sts(sha)) latest[s.context] = s; process.stdout.write(JSON.stringify({ statuses: Object.values(latest).reverse() })); process.exit(0); }
process.stderr.write('fake gh: unhandled ' + a.join(' ')); process.exit(1);
`;
const FAKE_BUS = `#!/usr/bin/env node
require('fs').appendFileSync(process.env.FAKE_BUS_LOG, process.argv[3] + '\\n'); console.log('release-bus: note sent');
`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'review-lane-'));
  writeFileSync(join(dir, 'gh'), FAKE_GH, { mode: 0o755 });
  writeFileSync(join(dir, 'bus.cjs'), FAKE_BUS);
  const env = {
    ...process.env, FAKE_GH_DIR: dir, FAKE_BUS_LOG: join(dir, 'bus.log'),
    OPENWOP_REVIEW_LANE_GH: join(dir, 'gh'), OPENWOP_REVIEW_LANE_REPO: REPO,
    OPENWOP_REVIEW_LANE_DIR: join(dir, 'lane'), OPENWOP_REVIEW_LANE_BUS: join(dir, 'bus.cjs'),
  };
  const lane = (args, cwd = ROOT) => {
    const r = spawnSync(process.execPath, [LANE, ...args], { env, cwd, encoding: 'utf8' });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const statuses = (sha = HEAD) => (existsSync(join(dir, `statuses-${sha}.json`)) ? JSON.parse(readFileSync(join(dir, `statuses-${sha}.json`), 'utf8')) : []);
  const latest = (context, sha = HEAD) => statuses(sha).filter((s) => s.context === context).at(-1);
  const bus = () => (existsSync(join(dir, 'bus.log')) ? readFileSync(join(dir, 'bus.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const postedShas = () => readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a[0] === 'api' && a[1] === '-X').map((a) => a[3].split('/').pop());
  const addPr = (n, { files, patch, body = '', commits, head = HEAD }) => {
    writeFileSync(join(dir, `view-${n}.json`), JSON.stringify({
      number: n, title: `PR ${n}`, body, state: 'OPEN', isDraft: false, headRefOid: head, baseRefName: 'main', headRefName: `f${n}`,
      files: files.map((path) => ({ path, additions: 1, deletions: 0 })), author: { login: 'someone' },
      commits: commits ?? [{ oid: FIRST, messageHeadline: 'first', messageBody: '' }, { oid: head, messageHeadline: 'second', messageBody: '' }],
    }));
    writeFileSync(join(dir, `names-${n}.txt`), `${files.join('\n')}\n`);
    writeFileSync(join(dir, `diff-${n}.patch`), patch ?? files.map((f) => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n-old\n+new\n`).join(''));
  };
  const witness = (description, sha = HEAD) => {
    const all = statuses(sha); all.push({ state: 'success', context: 'local/witness', description });
    writeFileSync(join(dir, `statuses-${sha}.json`), JSON.stringify(all));
  };
  return { dir, lane, latest, bus, postedShas, addPr, witness, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const PAYMENTS = 'backend/typescript/src/features/billing/checkout.ts';
const AUTH = 'backend/typescript/src/middleware/auth.ts';

test('classification: the batch lane is byte-identical to batch.sh\'s old greps; the review lane adds the security areas', () => {
  const sample = [
    'backend/typescript/package-lock.json', 'frontend/react/package.json', 'scripts/ci.sh', 'scripts/deploy-frontend.sh',
    'scripts/lib/x.sh', 'Dockerfile', '.github/workflows/ci.yml', 'backend/typescript/src/storage/migrations/0042.sql',
    'schemas/a.json', 'schemas/b.json', 'schemas/c.json', 'schemas/d.json', 'conformance-fixtures/e.json',
    PAYMENTS, AUTH, 'README.md', 'frontend/react/src/App.tsx',
  ];
  // batch.sh's risk_reasons before ADR 1169 F4, verbatim, reading the list from stdin.
  const old = `files="$(cat)"; WIDE=5
  n="$(printf '%s\\n' "$files" | grep -c . || true)"
  printf '%s\\n' "$files" | grep -E '(^|/)package(-lock)?\\.json$' | sed 's/^/dependencies: /' || true
  printf '%s\\n' "$files" | grep -E '^(scripts/(ci|merge-train|batch|preflight-[a-z-]+|deploy[a-z-]*|tracegate[a-z-]*)\\.(sh|mjs)|scripts/lib/|scripts/vendor/|Dockerfile|\\.github/)' | sed 's/^/the gate or deploy itself: /' || true
  printf '%s\\n' "$files" | grep -E '/migrations?/' | sed 's/^/a migration: /' || true
  printf '%s\\n' "$files" | grep -E '^(schemas|conformance-fixtures)/' | head -3 | sed 's/^/vendored wire schemas: /' || true
  [ "$n" -le "$WIDE" ] || echo "a wide change: $n files (> $WIDE)"`;
  const input = `${sample.join('\n')}\n`;
  const want = spawnSync('bash', ['-c', old], { input, encoding: 'utf8' }).stdout;
  const got = spawnSync(process.execPath, [RULES, 'reasons', '--lane', 'batch', '--wide', '5'], { input, encoding: 'utf8' }).stdout;
  assert.equal(got, want);
  assert.equal(spawnSync(process.execPath, [RULES, 'reasons', '--lane', 'batch'], { input: 'README.md\nfrontend/react/src/App.tsx\n', encoding: 'utf8' }).stdout, '', 'a low-risk change prints nothing');

  const review = classify([
    PAYMENTS, AUTH, 'backend/typescript/src/host/subjectErasure.ts', 'backend/typescript/src/host/tenantGuard.ts',
    'backend/typescript/src/host/brokeredEgress.ts', 'backend/typescript/src/byok/secretResolver.ts',
    'backend/typescript/src/features/commerce-connect/payouts.ts', 'scripts/review-lane.mjs',
    'backend/typescript/test/billing-checkout.test.ts', 'backend/typescript/src/features/billing/__tests__/x.test.ts',
    'docs/adr/0176-subscriptions-billing.md', 'frontend/react/src/App.tsx',
  ], { lane: 'review' });
  assert.deepEqual(review.areas, ['gate', 'auth', 'erasure-tenant', 'payments', 'egress', 'secrets']);
  assert.deepEqual(review.reasons.filter((r) => r.area === 'payments').map((r) => r.file), [PAYMENTS, 'backend/typescript/src/features/commerce-connect/payouts.ts'], 'tests and docs are not payments code');
  assert.equal(classify([PAYMENTS], { lane: 'batch' }).reasons.length, 0, 'the security areas are review-lane only, so batch.sh behaves as before');
  assert.deepEqual(reasonLines(classify(Array.from({ length: 61 }, (_, i) => `f${i}.txt`))), ['a wide change: 61 files (> 60)']);
  // 2026-12-04: credential code the rules missed, so the gate would have auto-passed it.
  const areaOf = (f) => classify([f], { lane: 'review' }).areas;
  for (const f of ['backend/typescript/src/features/connections/oauthFlow.ts', 'backend/typescript/src/host/credentialGate.ts', 'backend/typescript/src/host/connectionLifecycle.ts']) assert.deepEqual(areaOf(f), ['auth'], `${f} is auth`);
  for (const f of ['backend/typescript/src/providers/speechVoices.ts', 'backend/typescript/src/aiProviders/aiProvidersHost.ts']) assert.deepEqual(areaOf(f), ['secrets'], `${f} is secrets`);
  assert.deepEqual(areaOf('backend/typescript/src/features/crm/routes.ts'), [], 'an ordinary feature route stays low risk');
});

test('no witness: --gate-only posts failure on the head and sends a fix request; the agent cannot pass it', () => {
  const f = fixture();
  try {
    f.addPr(7, { files: [PAYMENTS, AUTH] });
    const r = f.lane(['7', '--gate-only']);
    assert.equal(r.code, 1, r.out);
    const s = f.latest('local/review');
    assert.equal(s.state, 'failure');
    assert.match(s.description, /^gate: no sabotage witness for: auth,payments/);
    const [note] = f.bus();
    assert.equal(note.kind, 'note');
    assert.equal(note.re, 'fix-request app#7');
    assert.equal(note.sha, HEAD);
    // A witness for ONE of the two areas is still not enough.
    f.witness('areas=payments; red on sabotage: billing-checkout.test.ts');
    const p = f.lane(['7', '--post', 'success', '--sha', HEAD, '--reason', 'looks fine']);
    assert.equal(p.code, 1, p.out);
    assert.match(p.out, /no sabotage witness for auth/);
    assert.equal(f.latest('local/review').state, 'failure', 'the refused pass posted nothing');
    // Re-running the fallback on the same state is idempotent: no second fix request.
    f.lane(['7', '--gate-only']);
    f.lane(['7', '--gate-only']);
    assert.equal(f.bus().length, 2, 'one more request for the changed reason, then none');
  } finally { f.done(); }
});

test('witness present: --gate-only leaves it pending, the agent passes it, and the fallback never undoes that', () => {
  const f = fixture();
  try {
    f.addPr(8, { files: [PAYMENTS, AUTH] });
    f.witness('areas=auth,payments; red on sabotage: auth.test.ts billing.test.ts');
    const g = f.lane(['8', '--gate-only']);
    assert.equal(g.code, 0, g.out);
    assert.equal(f.latest('local/review').state, 'pending');
    const pk = f.lane(['8', '--json']);
    const packet = JSON.parse(pk.out);
    assert.deepEqual(packet.witness.missing, []);
    assert.deepEqual(packet.witness.covered, ['auth', 'payments']);
    assert.ok(packet.rulesToRead.includes('CLAUDE.md') && packet.rulesToRead.some((d) => d.startsWith('docs/adr/0385-')), packet.rulesToRead.join(' '));
    assert.match(packet.diff, /diff --git a\/backend/);
    const p = f.lane(['8', '--post', 'success', '--sha', HEAD, '--reason', 'checked against CLAUDE.md Stripe invariants']);
    assert.equal(p.code, 0, p.out);
    assert.equal(f.latest('local/review').state, 'success');
    assert.equal(f.latest('local/review').description, 'review: checked against CLAUDE.md Stripe invariants');
    f.lane(['8', '--gate-only']);
    assert.equal(f.latest('local/review').state, 'success', 'the fallback left the agent\'s pass alone');
    const log = readFileSync(join(f.dir, 'lane/decisions.jsonl'), 'utf8');
    assert.match(log, /"by":"agent","state":"success"/);
  } finally { f.done(); }
});

const LOOSEN = [
  'diff --git a/backend/typescript/test/money.test.ts b/backend/typescript/test/money.test.ts',
  '--- a/backend/typescript/test/money.test.ts', '+++ b/backend/typescript/test/money.test.ts', '@@ -1,4 +1,3 @@',
  "-  it('refunds the fee', () => {", "+  it.skip('refunds the fee', () => {",
  '-    expect(refund.fee).toBe(200);', '-    expect(refund.total).toEqual(1200);', '+    expect(refund.total).toBeDefined();', '',
].join('\n');

test('test loosening: flagged, a failure unless explained, and never passable unexplained', () => {
  const { flagged } = findTestLoosening(parseDiff(LOOSEN));
  assert.equal(flagged.length, 1);
  assert.deepEqual(flagged[0].why, ['adds 1 skip/only/todo', 'swaps exact matchers for weaker ones', 'removes 1 assertion(s) net']);
  // A pure move (deleted here, added there) is not loosening.
  const move = parseDiff([
    'diff --git a/a.test.ts b/a.test.ts', 'deleted file mode 100644', '--- a/a.test.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-expect(x).toBe(1);',
    'diff --git a/b.test.ts b/b.test.ts', 'new file mode 100644', '--- /dev/null', '+++ b/b.test.ts', '@@ -0,0 +1 @@', '+expect(x).toBe(1);', '',
  ].join('\n'));
  assert.equal(findTestLoosening(move).flagged.length, 0);
  // A fixture that only MENTIONS a skip inside a string is not a skip (this file's own LOOSEN array).
  const mention = parseDiff(['diff --git a/x.test.ts b/x.test.ts', '--- a/x.test.ts', '+++ b/x.test.ts', '@@ -0,0 +1 @@', `+  const fixture = ["+  it.skip('a', () => {"];`, ''].join('\n'));
  assert.equal(findTestLoosening(mention).flagged.length, 0);

  const f = fixture();
  try {
    f.addPr(9, { files: ['backend/typescript/test/money.test.ts'], patch: LOOSEN });
    assert.equal(f.lane(['9', '--gate-only']).code, 1);
    assert.match(f.latest('local/review').description, /loosens 1 test file/);
    const p = f.lane(['9', '--post', 'success', '--sha', HEAD, '--reason', 'fine']);
    assert.equal(p.code, 1);
    assert.match(p.out, /loosens tests with no Test-loosening: explanation/);

    f.addPr(10, { files: ['backend/typescript/test/money.test.ts'], patch: LOOSEN, body: 'Test-loosening: the fee moved to fees.test.ts in #41' });
    assert.equal(f.lane(['10', '--gate-only']).code, 0);
    assert.equal(f.latest('local/review').state, 'pending', 'an explained loosening still waits for the agent');
  } finally { f.done(); }
});

test('exact head sha: statuses land on the head, a low-risk PR passes, and a stale review is refused', () => {
  const f = fixture();
  try {
    f.addPr(11, { files: ['frontend/react/src/App.tsx'] });
    assert.equal(f.lane(['11', '--gate-only']).code, 0);
    assert.equal(f.latest('local/review').state, 'success');
    assert.deepEqual(f.postedShas(), [HEAD]);
    assert.equal(f.latest('local/review', FIRST), undefined, 'nothing on an earlier commit');

    f.addPr(12, { files: [AUTH] });
    f.witness('areas=auth; red on sabotage: auth.test.ts');
    const stale = f.lane(['12', '--post', 'success', '--sha', FIRST, '--reason', 'reviewed the old head']);
    assert.equal(stale.code, 1);
    assert.match(stale.out, /head moved/);
    assert.deepEqual(f.postedShas(), [HEAD], 'the refused review posted nothing');
  } finally { f.done(); }
});

test('--witness posts only when the sabotage really reds the command, and always reverts it', () => {
  const f = fixture();
  const repo = join(f.dir, 'repo');
  const G = (...a) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', repo, ...a], { encoding: 'utf8' });
  try {
    mkdirSync(repo);
    G('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'fee.mjs'), 'export const fee = (n) => Math.round(n * 0.02);\n');
    writeFileSync(join(repo, 'check.mjs'), "import { fee } from './fee.mjs'; if (fee(1000) !== 20) process.exit(1);\n");
    writeFileSync(join(repo, 'unused.txt'), 'x\n');
    G('add', '-A'); G('commit', '-qm', 'base');
    const head = G('rev-parse', 'HEAD').stdout.trim();
    f.addPr(13, { files: [PAYMENTS], head });
    const mk = (name, from, to, file) => {
      writeFileSync(join(repo, file), to); const p = G('diff').stdout; writeFileSync(join(repo, file), from); writeFileSync(join(f.dir, name), p); return join(f.dir, name);
    };
    const red = mk('red.patch', 'export const fee = (n) => Math.round(n * 0.02);\n', 'export const fee = (n) => 0;\n', 'fee.mjs');
    const vacuous = mk('vacuous.patch', 'x\n', 'y\n', 'unused.txt');

    const v = f.lane(['13', '--witness', '--areas', 'payments', '--cmd', 'node check.mjs', '--sabotage', vacuous], repo);
    assert.equal(v.code, 1, v.out);
    assert.match(v.out, /vacuous witness/);
    assert.equal(f.latest('local/witness', head), undefined, 'a vacuous witness posts nothing');
    assert.equal(G('status', '--porcelain').stdout.trim(), '', 'the sabotage was reverted');

    const w = f.lane(['13', '--witness', '--areas', 'payments', '--cmd', 'node check.mjs', '--sabotage', red, '--test', 'check.mjs'], repo);
    assert.equal(w.code, 0, w.out);
    assert.equal(f.latest('local/witness', head).description, 'areas=payments; red on sabotage: check.mjs');
    assert.equal(G('status', '--porcelain').stdout.trim(), '', 'the sabotage was reverted');
    assert.equal(f.lane(['13', '--witness', '--areas', 'nope', '--cmd', 'true', '--sabotage', red], repo).code, 1, 'an unknown area is refused');
    // The lane now accepts the witnessed area.
    assert.equal(JSON.parse(f.lane(['13', '--json']).out).witness.missing.length, 0);
  } finally { f.done(); }
});
