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
 * areas (auth, erasure and tenant data, payments, egress, secrets and BYOK).
 * Area rules ignore tests and docs: a test touching auth code is not auth code.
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
    pattern: /^(scripts\/(ci|merge-train|batch|review-lane|preflight-[a-z-]+|deploy[a-z-]*|tracegate[a-z-]*)\.(sh|mjs)|scripts\/lib\/|scripts\/vendor\/|Dockerfile|\.github\/)/,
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
    id: 'auth', label: 'authentication or access control', lanes: ['review'], source: true,
    pattern: new RegExp(`^${SRC}/(middleware/(auth|authChallenge|cookieSession|csrf|oidcVerifier|apiKeyTenants|envKeyPrincipal|workloadIdentity|v2Identity|keyVendorGate)\\.ts$|host/auth/|host/[A-Za-z]*(Access|Authority|Authorization)[A-Za-z]*\\.ts$|host/accessControlService\\.ts$|features/featureSecurity\\.ts$|features/(access-hub|connections|developer-keys|orgs|users)/|host/(credentialGate|credentialRefRegistry|runCredentials|outsiderTurnCredential|a2aPushCredential|connection[A-Z][A-Za-z]*)\\.ts$)|^frontend/react/src/auth/`),
    docs: ['0002', '0088'],
  },
  {
    id: 'erasure-tenant', label: 'erasure or tenant data', lanes: ['review'], source: true,
    pattern: new RegExp(`^${SRC}/(.*([Ee]rasure|[Ee]raser)[A-Za-z]*\\.ts$|host/tenant[A-Z][A-Za-z]*\\.ts$|features/(consent|portability)/|storage/)`),
    docs: ['0381'],
  },
  {
    id: 'payments', label: 'payments (Stripe, commerce-connect)', lanes: ['review'], source: true,
    pattern: new RegExp(`^${SRC}/(features/(billing|commerce|commerce-connect)/|.*[Ss]tripe)`),
    docs: ['CLAUDE.md', '0176', '0385', '0877'],
  },
  {
    id: 'egress', label: 'outbound egress', lanes: ['review'], source: true,
    pattern: new RegExp(`^(${SRC}|packs)/.*([Ee]gress|[Ss]srf|[Oo]utbound)|^${SRC}/host/knowledgeSourceFetch\\.ts$`),
    docs: ['0187', '0201'],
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
