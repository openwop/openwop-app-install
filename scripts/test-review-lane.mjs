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
 * And on 2026-12-17 (the large-diff fallback):
 *   localDiff's fetched-head === headRefOid check removed reds "fetched head is not headRefOid";
 *   the fallback diffing base..head (two dots) instead of base...head reds "HTTP 406".
 * And after the review lane blocked 7b35e8a102 (quoted names read as low risk):
 *   the fallback's names read without -z (C-quoted) reds "never C-quoted";
 *   the fallback's names read without --no-renames reds "never C-quoted" (old path lost);
 *   unquoteGitPath returning its input reds "never C-quoted" and "C-quoted diff --git headers".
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
const too = (k) => { if (fs.existsSync(path.join(D, k + '-' + a[2]))) { process.stderr.write('could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of files (300).'); process.exit(1); } };
if (a[0] === 'pr' && a[1] === 'diff' && a.includes('--name-only')) { too('refuse-names'); process.stdout.write(read('names-' + a[2] + '.txt')); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'diff') { too('refuse-diff'); process.stdout.write(read('diff-' + a[2] + '.patch')); process.exit(0); }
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
  return { dir, env, lane, latest, bus, postedShas, addPr, witness, done: () => rmSync(dir, { recursive: true, force: true }) };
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
  // 2026-12-16: #6839 (the recorder) and #6835 (the approval gate) both rated low risk.
  for (const f of ['backend/typescript/test/setup/tracegateRecorder.ts', 'backend/typescript/test/support/tracegateBootDigest.ts', 'backend/typescript/vitest.config.ts', 'frontend/react/src/test/tracegate-recorder.ts', 'frontend/react/vitest.config.ts']) assert.deepEqual(areaOf(f), ['recorder'], `${f} is recorder`);
  for (const f of ['backend/typescript/src/host/agentDispatch.ts', 'backend/typescript/src/host/conversationToolLoop.ts', 'backend/typescript/src/host/conversationTools/approvalLedger.ts', 'backend/typescript/src/host/laneFirewall.ts', 'backend/typescript/src/host/approverResolution.ts',
    'backend/typescript/src/features/capability-firewall/firewallHook.ts', 'backend/typescript/src/features/conversation-tools/routes.ts', 'backend/typescript/src/routes/conversationTools.ts', 'backend/typescript/src/routes/interrupts.ts',
    'backend/typescript/src/routes/approvals.ts', 'backend/typescript/src/routes/approvalDelegations.ts', 'backend/typescript/src/host/interruptVoterBinding.ts', 'backend/typescript/src/host/interruptToken.ts',
    'backend/typescript/src/host/agentToolPermissions.ts', 'backend/typescript/src/host/agentToolAllowlistService.ts', 'backend/typescript/src/host/autonomyPolicy/selfApproval.ts', 'backend/typescript/src/executor/approvalGateTimeout.ts']) assert.deepEqual(areaOf(f), ['approvals'], `${f} is approvals`);
  for (const f of ['backend/typescript/test/adr0834-turn-occurrences.test.ts', 'frontend/react/src/test/__tests__/tracegatePackageKeys.test.ts', 'backend/typescript/src/host/conversationTitle.ts']) assert.deepEqual(areaOf(f), [], `${f} stays low risk`);
  assert.equal(classify(['backend/typescript/test/setup/tracegateRecorder.ts', 'backend/typescript/src/host/agentDispatch.ts'], { lane: 'batch' }).reasons.length, 0, 'neither area is in the batch lane (batch.sh merge); batch.sh auto reads the review lane');
  assert.deepEqual(areaOf('backend/typescript/src/features/tutorials/routes.ts'), [], 'an ordinary feature route stays low risk');
});

// 2026-12-20: security surfaces the rules rated low risk, so --gate-only would have
// auto-passed them. One pin per path; each names the area it must land in.
const SRC_ = 'backend/typescript/src/';
const UNDER_RATED = {
  auth: [
    // ADR 0557 anonymous MCP: the route, the host MCP files, the per-IP limiter.
    'routes/mcp.ts', 'routes/mcpInvokeSeam.ts', 'host/mcpAnonymousTools.ts', 'host/mcpExposure.ts', 'host/mcpServerRouter.ts',
    'host/mcpOperatorServer.ts', 'host/mcpCaller.ts', 'host/mcpClient.ts', 'middleware/rateLimit.ts',
    'routes/accessControl.ts', 'routes/operatorAccess.ts', 'host/operatorPlanExemption.ts',
    // a feature's own access predicate
    'features/assistant/access.ts', 'features/goals/access.ts', 'features/proposals/access.ts', 'features/team-intent-ledger/access.ts',
    'features/tutorials/access.ts', 'features/podcasts/podcastsAccess.ts', 'features/knowledge-sync/knowledgeSyncAccess.ts',
    'features/priority-matrix/listAccess.ts', 'features/entities/namespaceAccess.ts', 'features/campaign-orchestration/autonomyAccess.ts',
    'host/evals/access.ts',
    // the chat-lane org RBAC gate (resolveOrgScope)
    'features/app-builder/agentTools.ts', 'features/cad/agentTools.ts', 'features/campaign-studio/agentTools.ts', 'features/cms/agentTools.ts',
    'features/drawings/agentTools.ts', 'features/email/agentTools.ts', 'features/funnels/agentTools.ts', 'features/podcasts/agentTools.ts',
    'features/production/agentTools.ts', 'features/slides/agentTools.ts',
    // 2026-12-23: which workspace may save, restore or launch a workflow id
    'host/workflowOwnership.ts', 'host/workflowId.ts', 'host/resolveLaunchDefinition.ts', 'routes/workflows.ts',
  ],
  'erasure-tenant': [
    'features/crm/contactVisibility.ts', 'features/crm/linkedVisibility.ts', 'features/crm/routes.ts', 'features/crm/orgRoutes.ts',
    'features/crm/surface.ts', 'features/crm/leadIntel/routes.ts', 'features/crm/bookingRoutes.ts', 'features/crm/signRoutes.ts',
    'features/crm/shareResolver.ts', 'features/crm/orgScopeRetenant.ts',
    'host/clientOrgGate.ts', 'host/runClientOrg.ts', 'host/externalCollaborators.ts',
    // 2026-12-22 (#7266): the services that pick whose contacts a run may touch
    'features/crm/channelEligibility.ts', 'features/crm/segmentsService.ts',
    'features/cdp/segmentEntryDaemon.ts', 'features/cdp/identityService.ts', 'features/cdp/routes.ts', 'features/cdp/surface.ts',
    'features/promotions/promotionsService.ts', 'features/promotions/routes.ts', 'features/promotions/surface.ts',
    'features/recommendations/recommendationsService.ts', 'features/recommendations/routes.ts', 'features/recommendations/surface.ts',
    'features/crm/contactAudience.ts', 'host/campaignClients.ts', 'features/campaign-connectors/audienceService.ts',
    'features/campaign-journeys/journeyService.ts', 'features/email/emailService.ts', 'features/email/engagementService.ts',
  ],
  approvals: [
    'features/campaign-ops/approval.ts', 'features/cms/contentApproval.ts', 'features/crm/contactMergeApproval.ts',
    'features/email/sendApproval.ts', 'features/funnels/funnelPublishApproval.ts', 'features/environments/promotionApproval.ts',
    'features/claude-code/approvalPolicy.ts', 'features/computer-use/approvalBinding.ts',
  ],
};
for (const [area, paths] of Object.entries(UNDER_RATED)) {
  for (const p of paths) {
    test(`under-rated 2026-12-20: ${p} is ${area}`, () => {
      assert.deepEqual(classify([SRC_ + p], { lane: 'review' }).areas, [area]);
    });
  }
}

for (const p of ['host/a2aCaller.ts', 'host/a2aServer.ts', 'host/a2aServer10.ts', 'host/a2aService.ts', 'host/a2aTaskStore.ts', 'routes/agents.ts']) {
  test(`under-rated 2026-12-23: ${p} is auth and erasure-tenant`, () => {
    assert.deepEqual(classify([SRC_ + p], { lane: 'review' }).areas, ['auth', 'erasure-tenant']);
    assert.deepEqual(classify([SRC_ + p], { lane: 'batch' }).areas, [], 'review lane only');
  });
}

test('under-rated 2026-12-23: host/a2aPushDelivery.ts is egress', () => {
  assert.deepEqual(classify([SRC_ + 'host/a2aPushDelivery.ts'], { lane: 'review' }).areas, ['egress']);
});

for (const p of ['scripts/heavy.sh', 'scripts/heavy-priority.sh', 'scripts/heavy-queue.sh', 'scripts/check-heavy-canonical.sh', 'scripts/lib/heavy-lease.sh', 'scripts/migration-guard.mjs']) {
  test(`under-rated 2026-12-20: ${p} is gate`, () => {
    assert.deepEqual(classify([p], { lane: 'review' }).areas, ['gate']);
  });
}

test('under-rated 2026-12-20: the new rules stay narrow', () => {
  const areaOf = (f) => classify([SRC_ + f], { lane: 'review' }).areas;
  for (const f of ['host/contentRules/creative/accessibility.ts', 'features/crm/contactsService.ts', 'features/crm/demoCrmSeed.ts',
    'features/campaign-ops/approvalLinkMail.ts', 'features/kanban/agentTools.ts', 'features/tutorials/routes.ts',
    'features/cdp/demoCdpSeed.ts', 'features/promotions/dataExport.ts', 'features/recommendations/affinityRebuild.ts',
    'host/a2aCard.ts', 'host/a2aCodec10.ts', 'routes/agentsExtra.ts']) {
    assert.deepEqual(areaOf(f), [], `${f} stays low risk`);
  }
  assert.deepEqual(classify(['scripts/heavyweight.sh', 'scripts/test-heavy.sh'], { lane: 'review' }).areas, [], 'only the slot scripts, not every name with heavy in it');
  assert.deepEqual(classify(['backend/typescript/test/routes-mcp.test.ts', SRC_ + 'features/crm/__tests__/routes.test.ts'], { lane: 'review' }).areas, [], 'tests of these files are not the files');
  assert.equal(classify([SRC_ + 'routes/mcp.ts', SRC_ + 'features/crm/routes.ts'], { lane: 'batch' }).reasons.length, 0, 'review lane only');
});

test('ADR 1235 B2: an RLS diff needs a local/pg-live run on its head; the agent cannot pass it without one', () => {
  const f = fixture();
  try {
    const RLS = 'backend/typescript/src/storage/storageScopeMap.ts';
    f.addPr(9, { files: [RLS] });
    f.witness('areas=erasure-tenant; red on sabotage: adr1185-storage-scope-map');
    const r = f.lane(['9', '--gate-only']);
    assert.equal(r.code, 1, r.out);
    assert.match(f.latest('local/review').description, /touches the RLS surface \(1 file\(s\)\) with no local\/pg-live run on this head/);
    const p = f.lane(['9', '--post', 'success', '--sha', HEAD, '--reason', 'looks fine']);
    assert.equal(p.code, 1, p.out);
    assert.match(p.out, /no local\/pg-live run/);
    // With the live files passed on this head, the gate waits for the agent as usual.
    const all = JSON.parse(readFileSync(join(f.dir, `statuses-${HEAD}.json`), 'utf8'));
    all.push({ state: 'success', context: 'local/pg-live', description: 'pg-live: both passed' });
    writeFileSync(join(f.dir, `statuses-${HEAD}.json`), JSON.stringify(all));
    f.lane(['9', '--gate-only']);
    assert.equal(f.latest('local/review').state, 'pending');
    // A non-RLS low-risk diff never asks for it.
    f.addPr(10, { files: ['docs/notes.md'] });
    f.lane(['10', '--gate-only']);
    assert.equal(f.latest('local/review').state, 'success');
  } finally { f.done(); }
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

/**
 * A fake origin: a bare repo whose main moved on after the PR branched, and whose
 * refs/pull/<n>/head (one per PR number) is the PR head (as GitHub serves it). Returns the clone the
 * lane fetches into, and the PR head sha.
 */
function fakeOrigin(f, ...prs) {
  const G = (cwd, ...a) => {
    const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', cwd, ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const origin = join(f.dir, 'origin.git');
  const work = join(f.dir, 'work');
  const clone = join(f.dir, 'clone');
  mkdirSync(work);
  G(f.dir, 'init', '-q', '--bare', origin);
  G(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'README.md'), 'base\n');
  G(work, 'add', '-A'); G(work, 'commit', '-qm', 'base');
  G(work, 'checkout', '-qb', 'feature');
  mkdirSync(join(work, 'backend/typescript/src/middleware'), { recursive: true });
  writeFileSync(join(work, AUTH), 'export const auth = true;\n');
  writeFileSync(join(work, 'README.md'), 'base\nfeature\n');
  G(work, 'add', '-A'); G(work, 'commit', '-qm', 'feature');
  const head = G(work, 'rev-parse', 'HEAD');
  G(work, 'checkout', '-q', 'main');
  writeFileSync(join(work, 'main-only.txt'), 'landed on main after the PR branched\n');
  G(work, 'add', '-A'); G(work, 'commit', '-qm', 'main moves on');
  G(work, 'push', '-q', origin, 'main:refs/heads/main', ...prs.map((n) => `feature:refs/pull/${n}/head`));
  G(f.dir, 'clone', '-q', origin, clone);
  return { clone, head };
}

test('a diff GitHub refuses (HTTP 406, > 300 files) is read from a local fetch of the exact head', () => {
  const f = fixture();
  try {
    const { clone, head } = fakeOrigin(f, 21);
    f.addPr(21, { files: ['decoy-from-view-files.txt'], head, patch: 'never served' });
    writeFileSync(join(f.dir, 'names-21.txt'), 'decoy-from-gh-names.txt\n');
    writeFileSync(join(f.dir, 'refuse-names-21'), ''); writeFileSync(join(f.dir, 'refuse-diff-21'), '');
    f.env.OPENWOP_REVIEW_LANE_GIT_DIR = clone;
    const r = f.lane(['21', '--json']);
    assert.equal(r.code, 0, r.out);
    const p = JSON.parse(r.out);
    // Names come from the diff (three dots: main-only.txt landed on main after the
    // branch, so it is not the PR's), never from view.files.
    assert.deepEqual(p.files.map((x) => x.path).sort(), ['README.md', AUTH]);
    assert.deepEqual(p.areas, ['auth'], 'risk is classified from the local names');
    assert.equal(p.diffUnavailable, false);
    assert.equal(p.diffTruncated, false);
    assert.match(p.diff, /diff --git a\/backend\/typescript\/src\/middleware\/auth\.ts/);
    assert.doesNotMatch(p.diff, /main-only/);
    assert.equal(p.diffSource.names, 'local');
    assert.equal(p.diffSource.patch, 'local');
    assert.match(p.diffSource.local.reason, /HTTP 406/);
    assert.equal(p.diffSource.local.headSha, head);
    assert.equal(p.diffSource.local.base, 'main');
    assert.equal(p.headSha, head);
    assert.equal(p.gate.state, 'failure', 'still risky with no witness');

    // gh serves the names but not the patch, and no fallback is possible: the
    // diff is unavailable exactly as before, so the lane may only block.
    f.addPr(22, { files: [AUTH], head });
    writeFileSync(join(f.dir, 'refuse-diff-22'), '');
    f.env.OPENWOP_REVIEW_LANE_GIT_DIR = join(f.dir, 'not-a-repo');
    mkdirSync(f.env.OPENWOP_REVIEW_LANE_GIT_DIR);
    const u = JSON.parse(f.lane(['22', '--json']).out);
    assert.equal(u.diffUnavailable, true);
    assert.equal(u.diffSource.names, 'gh');
    assert.equal(u.diffSource.patch, null);
    assert.ok(u.diffSource.local.error, 'the fallback failure is recorded');
    assert.match(u.gate.why.join('; '), /the diff could not be read/);
  } finally { f.done(); }
});

test('the local fallback refuses when the fetched head is not headRefOid', () => {
  const f = fixture();
  try {
    const { clone } = fakeOrigin(f, 23, 24);
    f.addPr(23, { files: [AUTH], head: HEAD }); // gh says HEAD; origin's pull ref is another commit
    writeFileSync(join(f.dir, 'refuse-names-23'), ''); writeFileSync(join(f.dir, 'refuse-diff-23'), '');
    f.env.OPENWOP_REVIEW_LANE_GIT_DIR = clone;
    const r = f.lane(['23', '--json']);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /fetched head [0-9a-f]{12} is not its headRefOid a{12}/);
    // Even when gh served the names, a patch from the wrong head is refused, not used.
    f.addPr(24, { files: [AUTH], head: HEAD });
    writeFileSync(join(f.dir, 'refuse-diff-24'), '');
    const s = f.lane(['24', '--gate-only']);
    assert.equal(s.code, 1, s.out);
    assert.match(s.out, /is not its headRefOid/);
    assert.equal(f.latest('local/review'), undefined, 'nothing was posted');
  } finally { f.done(); }
});

const NONASCII = 'backend/typescript/src/features/billing/chéckout.ts';
const MOVED_FROM = 'backend/typescript/src/features/billing/stripeKey.ts';
const MOVED_TO = 'lib/stripeKey.ts';
const TABBED = 'backend/typescript/test/tab\there "q".test.ts';

test('fallback names are never C-quoted: a non-ASCII risky path classifies, a rename lists its old path, a quoted header is parsed', () => {
  const f = fixture();
  const G = (cwd, ...a) => {
    const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', cwd, ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  try {
    const origin = join(f.dir, 'origin.git');
    const work = join(f.dir, 'work');
    const clone = join(f.dir, 'clone');
    mkdirSync(join(work, 'backend/typescript/src/features/billing'), { recursive: true });
    mkdirSync(join(work, 'backend/typescript/test'), { recursive: true });
    G(f.dir, 'init', '-q', '--bare', origin);
    G(work, 'init', '-q', '-b', 'main');
    writeFileSync(join(work, MOVED_FROM), 'export const key = "sk_live_from_env";\n');
    writeFileSync(join(work, TABBED), "it('refunds', () => {\n  expect(fee).toBe(200);\n});\n");
    G(work, 'add', '-A'); G(work, 'commit', '-qm', 'base');
    G(work, 'checkout', '-qb', 'feature');
    mkdirSync(join(work, 'lib'));
    G(work, 'mv', MOVED_FROM, MOVED_TO); // a pure rename OUT of the payments path
    writeFileSync(join(work, NONASCII), 'export const charge = 1;\n');
    writeFileSync(join(work, TABBED), "it.skip('refunds', () => {\n  expect(fee).toBe(200);\n});\n");
    G(work, 'add', '-A'); G(work, 'commit', '-qm', 'feature');
    const head = G(work, 'rev-parse', 'HEAD');
    G(work, 'push', '-q', origin, 'main:refs/heads/main', 'feature:refs/pull/25/head');
    G(f.dir, 'clone', '-q', origin, clone);

    f.addPr(25, { files: ['decoy.txt'], head, patch: 'never served' });
    writeFileSync(join(f.dir, 'refuse-names-25'), ''); writeFileSync(join(f.dir, 'refuse-diff-25'), '');
    f.env.OPENWOP_REVIEW_LANE_GIT_DIR = clone;
    const r = f.lane(['25', '--json']);
    assert.equal(r.code, 0, r.out);
    const p = JSON.parse(r.out);
    assert.deepEqual(p.files.map((x) => x.path).sort(), [MOVED_FROM, NONASCII, TABBED, MOVED_TO].sort());
    const areasOf = (path) => p.files.find((x) => x.path === path)?.areas;
    assert.deepEqual(areasOf(NONASCII), ['payments'], 'the non-ASCII path is a real name, so the payments rule matches it');
    assert.deepEqual(areasOf(MOVED_FROM), ['payments'], 'the file moved out of billing/ still lists its old path');
    assert.deepEqual(p.areas, ['payments']);
    // The tab-and-quote name is still C-quoted in the patch header; parseDiff unquotes it.
    assert.deepEqual(p.testLoosening.flagged.map((t) => [t.file, t.why]), [[TABBED, ['adds 1 skip/only/todo']]]);
    assert.equal(p.gate.state, 'failure');
    assert.match(p.gate.why.join('; '), /no sabotage witness for: payments/);

    // gh's own --name-only list quotes the same way; it is unquoted too.
    f.addPr(26, { files: [NONASCII], head });
    writeFileSync(join(f.dir, 'names-26.txt'), '"backend/typescript/src/features/billing/ch\\303\\251ckout.ts"\n');
    const q = JSON.parse(f.lane(['26', '--json']).out);
    assert.deepEqual(q.files.map((x) => x.path), [NONASCII]);
    assert.deepEqual(q.areas, ['payments']);
  } finally { f.done(); }
});

test('parseDiff reads C-quoted diff --git headers (non-ASCII, tab, quote, backslash)', () => {
  const body = ['@@ -1,2 +1,2 @@', "-  it('refunds the fee', () => {", "+  it.skip('refunds the fee', () => {", ''];
  const files = parseDiff([
    'diff --git "a/backend/typescript/test/m\\303\\266ney.test.ts" "b/backend/typescript/test/m\\303\\266ney.test.ts"', ...body,
    'diff --git "a/t/x\\ty\\"z\\\\.test.ts" "b/t/x\\ty\\"z\\\\.test.ts"', ...body,
    'diff --git a/plain old.test.ts "b/new\\tname.test.ts"', ...body,
    'diff --git a/a.test.ts b/a.test.ts', ...body,
  ].join('\n'));
  assert.deepEqual(files.map((x) => [x.oldPath, x.path]), [
    ['backend/typescript/test/möney.test.ts', 'backend/typescript/test/möney.test.ts'],
    ['t/x\ty"z\\.test.ts', 't/x\ty"z\\.test.ts'],
    ['plain old.test.ts', 'new\tname.test.ts'],
    ['a.test.ts', 'a.test.ts'],
  ]);
  assert.equal(findTestLoosening(files).flagged.length, 4, 'every quoted file reaches the loosening check');
});
