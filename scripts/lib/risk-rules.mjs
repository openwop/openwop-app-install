#!/usr/bin/env node
/**
 * risk-rules.mjs: the ONE list of paths that quick checks cannot vouch for
 * (ADR 0976, ADR 1169 F4).
 *
 * Two lanes read it:
 *   - `scripts/batch.sh merge` refuses a PR that matches a `batch` rule until the
 *     agent re-runs with --accept-risk="<why>" (ADR 0976);
 *   - `scripts/review-lane.mjs` sends a PR that matches ANY rule through the review
 *     agent, which may pass it only with sabotage-witness evidence for each area
 *     (ADR 1169 F4).
 *
 * The batch rules are the original ones from batch.sh, byte for byte in their
 * output, so `batch.sh` behaves as it did. The review lane adds the security
 * areas (auth, approvals, erasure and tenant data, payments, egress, secrets and
 * BYOK) and the test recorder. Area rules ignore tests and docs: a test touching auth code is not auth code.
 *
 *   node scripts/lib/risk-rules.mjs reasons --lane batch|review [--wide N] < names
 *
 * prints one reason per line ("<label>: <file>", or "a wide change: …"), empty
 * when the change is low risk. No dependencies.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WIDE_FILES_DEFAULT = 60;

const SRC = 'backend/typescript/src';
/** The A2A server (ADR 1045), under SRC: caller, codecs, service, task store and the
 *  routes file that mounts them. Both `auth` and `erasure-tenant`. */
const A2A_SERVER = 'host/a2a(Caller|Server|Server10|Service|TaskStore)\\.ts$|routes/agents\\.ts$';
const IS_TEST_OR_DOC = /(^|\/)(test|tests|__tests__|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.md$|(^|\/)docs\//;

/**
 * Each rule: id (the area name a witness names), label (the batch.sh wording),
 * lanes, pattern, and:
 *   limit   — report at most this many files (batch.sh's `head -3`);
 *   source  — area rules skip tests and docs;
 *   docs    — what the reviewer reads for this area (ADR numbers or repo files).
 */
export const RULES = [
  {
    id: 'dependencies', label: 'dependencies', lanes: ['batch', 'review'],
    pattern: /(^|\/)package(-lock)?\.json$/,
    docs: ['CLAUDE.md'],
  },
  {
    id: 'gate', label: 'the gate or deploy itself', lanes: ['batch', 'review'],
    // 2026-12-22: migration-guard.mjs decides which migrations a deploy may run, and
    // rated low risk (the 0.26.0 release-flag fix).
    // 2026-12-20: the machine-wide heavy slot (heavy.sh, heavy-priority.sh, any heavy-*)
    // decides what runs at once and what reads as held; it rated low risk (#7199).
    pattern: /^(scripts\/(ci|merge-train|batch|review-lane|preflight-[a-z-]+|deploy[a-z-]*|tracegate[a-z-]*|heavy(-[a-z-]+)?|check-heavy-canonical|migration-guard)\.(sh|mjs)|scripts\/lib\/|scripts\/vendor\/|Dockerfile|\.github\/)/,
    docs: ['0880', '0976', '1169'],
  },
  {
    id: 'migration', label: 'a migration', lanes: ['batch', 'review'],
    pattern: /\/migrations?\//,
    docs: ['0052', '1169'],
  },
  {
    id: 'vendored-schemas', label: 'vendored wire schemas', lanes: ['batch', 'review'],
    pattern: /^(schemas|conformance-fixtures)\//, limit: 3,
    docs: ['CLAUDE.md'],
  },
  {
    // ADR 1235 B2 (RLS-7) — the hand-kept lists of what ran under enforcement,
    // and the two live files that pin them. Tests on purpose: an edit here can
    // claim coverage that never ran, and the gate runs these files as SKIPPED.
    id: 'rls-evidence', label: 'the RLS enforcement evidence', lanes: ['batch', 'review'],
    pattern: /^backend\/typescript\/test\/(helpers\/rlsReplayCoverage\.ts|adr1185-enforce-(replay-)?postgres-live\.test\.ts)$/,
    docs: ['1185', '1235'],
  },
  {
    // ADR 0880 — these files decide what a gate may SKIP, and a footprint that
    // misses an input turns a real failure into a reused pass. They live under
    // test/, so they rated low risk and could pass with no review (#6839, 2026-12-16).
    id: 'recorder', label: 'the test harness or the Tracegate recorder', lanes: ['review'],
    pattern: /^(backend\/typescript\/(test\/setup\/|test\/support\/tracegate|src\/host\/tracegate|vitest[^/]*\.config\.ts$)|frontend\/react\/(src\/test\/(?!__tests__\/)|vitest[^/]*\.config\.ts$))/,
    docs: ['0880', '1237'],
  },
  {
    // ADR 0834 — who may approve a tool call, and whether an approval covers the
    // call that runs. #6835 fixed a real hole here and rated low risk, because no
    // file name matched the auth rule (2026-12-16). Covers the verdict (the firewall
    // feature, autonomy policy), who may decide (the routes, voter binding) and the
    // lane that runs the call.
    id: 'approvals', label: 'the approval gate or the capability firewall', lanes: ['review'], source: true,
    pattern: new RegExp(`^${SRC}/(`
      + 'host/(approv(al|er)[A-Za-z]*|runApprovalGrant|laneFirewall|toolHooks|agentDispatch|agentToolPermissions|agentToolAllowlistService'
      + '|conversationToolLoop|conversationToolScope|scopedToolTurn|interruptVoterBinding|interruptToken)\\.ts$'
      + '|host/(conversationTools|autonomyPolicy)/|features/(capability-firewall|conversation-tools)/'
      + '|routes/(interrupts|approvals|approvalDelegations|conversationTools)\\.ts$|executor/approvalGateTimeout\\.ts$'
      // 2026-12-20: a feature's own approve/decide handler (campaign-ops/approval.ts,
      // cms/contentApproval.ts, crm/contactMergeApproval.ts, …) rated low risk.
      + '|features/[a-z0-9-]+/(approval(Policy|Binding)?|[a-z][A-Za-z]*Approval)\\.ts$)'),
    docs: ['0834'],
  },
  {
    id: 'auth', label: 'authentication or access control', lanes: ['review'], source: true,
    pattern: new RegExp(`^${SRC}/(middleware/(auth|authChallenge|cookieSession|csrf|oidcVerifier|apiKeyTenants|envKeyPrincipal|workloadIdentity|v2Identity|keyVendorGate)\\.ts$|host/auth/|host/[A-Za-z]*(Access|Authority|Authorization)[A-Za-z]*\\.ts$|host/accessControlService\\.ts$|features/featureSecurity\\.ts$|features/(access-hub|connections|developer-keys|orgs|users)/|host/(credentialGate|credentialRefRegistry|runCredentials|outsiderTurnCredential|a2aPushCredential|connection[A-Z][A-Za-z]*)\\.ts$`
      // 2026-12-20: these all rated low risk.
      //  - MCP (ADR 0557 anonymous MCP): the route, the host MCP server/client and the
      //    per-IP limiter that is the anonymous caller's only budget;
      //  - the access-control and operator-access routes, the operator plan exemption;
      //  - a feature's own access predicate (features/x/access.ts, xAccess.ts) and
      //    host/evals/access.ts (never "accessibility");
      //  - the chat-lane org RBAC gate, `resolveOrgScope`, which these agentTools.ts
      //    files each carry (it proves the acting user's org access for a tool call).
      + '|routes/(mcp|mcpInvokeSeam|accessControl|operatorAccess)\\.ts$|host/mcp[A-Z][A-Za-z]*\\.ts$|middleware/rateLimit\\.ts$|host/operatorPlanExemption\\.ts$'
      + '|(features/[a-z0-9-]+|host/[a-z]+)/(access|[a-z][A-Za-z]*Access)\\.ts$'
      + '|features/(app-builder|cad|campaign-studio|cms|drawings|email|funnels|podcasts|production|slides)/agentTools\\.ts$'
      // 2026-12-23: which workspace may save, restore or launch a workflow id.
      + '|host/(workflowOwnership|workflowId|resolveLaunchDefinition)\\.ts$|routes/workflows\\.ts$'
      // 2026-12-23: the A2A server: who is calling, which tenant's task they reach.
      + `|${A2A_SERVER}`
      + ')|^frontend/react/src/auth/'),
    docs: ['0002', '0088', '0557', '1045'],
  },
  {
    id: 'erasure-tenant', label: 'erasure or tenant data', lanes: ['review'], source: true,
    pattern: new RegExp(`^${SRC}/(.*([Ee]rasure|[Ee]raser)[A-Za-z]*\\.ts$|host/tenant[A-Z][A-Za-z]*\\.ts$|features/(consent|portability)/|storage/`
      // 2026-12-20: who may read or write a CLIENT org's data rated low risk: the CRM
      // visibility predicates, every CRM route and the run surface, the capability-link
      // resolver, the re-tenant fold, and the host's client-org floor and collaborators.
      + '|features/crm/((leadIntel/)?[A-Za-z]*[Rr]outes|surface|[a-z]*Visibility|shareResolver|orgScopeRetenant)\\.ts$'
      + '|host/(clientOrgGate|runClientOrg|externalCollaborators)\\.ts$'
      // 2026-12-22: #7266 moved one client's contacts out of another client's reach in
      // the segment-entry daemon, promotions, recommendations and channel eligibility,
      // and rated low risk: these feature services pick whose contacts a run may touch.
      + '|features/crm/(channelEligibility|segmentsService)\\.ts$'
      + '|features/cdp/(segmentEntryDaemon|identityService|routes|surface)\\.ts$'
      + '|features/(promotions|recommendations)/([a-z]+Service|routes|surface)\\.ts$'
      // The one audience rule those services call, the client test, and its other callers.
      + '|features/crm/contactAudience\\.ts$|host/campaignClients\\.ts$'
      + '|features/(campaign-connectors/audienceService|campaign-journeys/journeyService|email/(emailService|engagementService))\\.ts$'
      // 2026-12-23: A2A task records, and the runs they name, belong to one tenant.
      + `|${A2A_SERVER}`
      + ')'),
    docs: ['0381', '0837', '1045', '1121'],
  },
  {
    id: 'payments', label: 'payments (Stripe, commerce-connect)', lanes: ['review'], source: true,
    pattern: new RegExp(`^${SRC}/(features/(billing|commerce|commerce-connect)/|.*[Ss]tripe)`),
    docs: ['CLAUDE.md', '0176', '0385', '0877'],
  },
  {
    id: 'egress', label: 'outbound egress', lanes: ['review'], source: true,
    pattern: new RegExp(`^(${SRC}|packs)/.*([Ee]gress|[Ss]srf|[Oo]utbound)|^${SRC}/host/(knowledgeSourceFetch|a2aPushDelivery)\\.ts$`),
    docs: ['0187', '0201', '1045'],
  },
  {
    id: 'secrets', label: 'secrets or BYOK', lanes: ['review'], source: true,
    // aiProviders/ and providers/ resolve vendor keys and send them out (ADR 1212, 2026-12-04: three
    // key-handling files there rated low risk because no name matched).
    pattern: new RegExp(`^(${SRC}|frontend/react/src)/byok/|^${SRC}/.*([Ss]ecret|[Bb]yok|[Kk]ms|[Rr]edact)[A-Za-z]*\\.ts$|^${SRC}/(aiProviders|providers)/`),
    docs: ['0389'],
  },
];

/** Every area id a witness may name. */
export const AREA_IDS = RULES.map((r) => r.id);

/**
 * Classify a list of changed paths for one lane. Returns
 *   { reasons: [{area, label, file}], wide: {files, limit} | null, areas: [id…] }
 * in rule order, then file order, exactly as batch.sh printed them.
 */
export function classify(files, { lane = 'review', wide = WIDE_FILES_DEFAULT } = {}) {
  const names = files.filter(Boolean);
  const reasons = [];
  for (const rule of RULES) {
    if (!rule.lanes.includes(lane)) continue;
    let hits = names.filter((f) => rule.pattern.test(f) && !(rule.source && IS_TEST_OR_DOC.test(f)));
    if (rule.limit) hits = hits.slice(0, rule.limit);
    for (const file of hits) reasons.push({ area: rule.id, label: rule.label, file });
  }
  const wideHit = names.length > wide ? { files: names.length, limit: wide } : null;
  const areas = [...new Set(reasons.map((r) => r.area))];
  return { reasons, wide: wideHit, areas };
}

/** The batch.sh wording, one line each. */
export function reasonLines({ reasons, wide }) {
  const lines = reasons.map((r) => `${r.label}: ${r.file}`);
  if (wide) lines.push(`a wide change: ${wide.files} files (> ${wide.limit})`);
  return lines;
}

export const ruleById = (id) => RULES.find((r) => r.id === id);

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== 'reasons') { console.error('usage: risk-rules.mjs reasons --lane batch|review [--wide N] < names'); process.exit(2); }
  let lane = 'review'; let wide = WIDE_FILES_DEFAULT;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--lane') lane = rest[++i];
    else if (rest[i] === '--wide') wide = Number(rest[++i]);
    else { console.error(`risk-rules: unexpected argument: ${rest[i]}`); process.exit(2); }
  }
  if (!['batch', 'review'].includes(lane) || !Number.isFinite(wide)) { console.error('risk-rules: bad --lane or --wide'); process.exit(2); }
  const names = readFileSync(0, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
  const out = reasonLines(classify(names, { lane, wide }));
  if (out.length) process.stdout.write(`${out.join('\n')}\n`);
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) main(process.argv.slice(2));
