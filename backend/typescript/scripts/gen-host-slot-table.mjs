#!/usr/bin/env node
/**
 * gen-host-slot-table (ADR 1200 SEC-8) — the ARCHITECTURE.md host adapter slot
 * table, generated from `createHostAdapterSuite` (`src/host/index.ts`).
 *
 * The hand-kept table drifted from the factory in six rows before anyone
 * noticed (ARCHITECTURE.md "CORRECTED 2026-11-26"). So the facts that drift
 * are now read from the code, not written:
 *
 *  - the slot set and its group, from the `HostAdapterSuite` interface and its
 *    `// <group>` comments;
 *  - what the factory puts in each slot (`throwOnUse('host.x')`, a `createX()`
 *    call, or an inline object), from the factory's returned object literal;
 *  - how many `src/` files read the slot (a `.slot` or `['slot']` access, or a
 *    `{ slot }` destructuring, outside `src/host/index.ts`), from the
 *    TypeScript AST.
 *
 * Only the one-line description is hand-written (SLOT_NOTES). The generator
 * fails when a slot has no note, a note names no slot, a slot with no reader
 * has no `unused` reason, or a slot that has readers still carries one.
 *
 *   node scripts/gen-host-slot-table.mjs           # check; exit 1 on drift
 *   node scripts/gen-host-slot-table.mjs --write   # rewrite the block
 *
 * `test/host-slot-table.test.ts` runs the check in the backend suite.
 */
import ts from 'typescript';
import { readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = join(PKG_ROOT, '..', '..');
const FACTORY_REL = 'src/host/index.ts';
export const ARCHITECTURE_PATH = join(REPO_ROOT, 'ARCHITECTURE.md');
export const BEGIN_MARK = '<!-- BEGIN generated: host-slot-table (backend/typescript/scripts/gen-host-slot-table.mjs) -->';
export const END_MARK = '<!-- END generated: host-slot-table -->';

/**
 * The hand-written half. `impl` says what the slot does in this app; `unused`
 * (required exactly when no `src/` file reads the slot) says why it is kept.
 */
export const SLOT_NOTES = {
  tenantResolver: { impl: 'Sample policy: every non-empty `tenantId` is valid (no `tenants` table exists).' },
  scopeResolver: { impl: 'Sample policy: every non-empty `scopeId` is valid (no `scopes` table exists).' },
  workflowCatalog: { impl: 'Pinned infrastructure ids, then chain-backed workflows, then the durable `wfreg:` registry (`getRegisteredWorkflowAsync`), then conformance fixtures.' },
  principalAuthorizer: { impl: 'Sample: allows when the principal lists the resource\'s tenant or `*`.' },
  identityResolver: {
    impl: 'Stub: any non-empty Bearer resolves to a synthetic principal.',
    unused: 'Identity is `middleware/auth.ts` (OIDC / Firebase Auth, SAML, SCIM, developer keys). Kept as the RFC-shaped seam.',
  },
  observabilitySink: {
    impl: 'Structured logger (`log.debug`).',
    unused: 'Traces and metrics go through `observability/tracer.ts` and `metrics.ts`. Kept as the RFC-shaped seam.',
  },
  auditSink: { impl: '`storage.appendAudit` (append-only `audit_log`) plus a structured log line.' },
  artifactResolver: {
    impl: 'Accepts only `local-fs:///` URIs and resolves none of them.',
    unused: 'No caller resolves artifact URIs through the suite; blob surfaces are `host/surfaceBackends.ts`. Kept as the RFC-shaped seam.',
  },
  contextProviderRegistry: {
    impl: 'In-memory `Map`.',
    unused: 'No caller. Kept as the RFC-shaped seam.',
  },
  extensionManifestRegistry: {
    impl: 'Returns `[]`.',
    unused: 'No caller. Kept as the RFC-shaped seam.',
  },
  enterprisePolicyResolver: {
    impl: 'Throws `host_capability_missing`.',
    unused: 'The `peerDependencies` refusal contract: `host.enterprisePolicy` is not in `HOST_SATISFIED_CAPS` (`bootstrap/agentPackResolver.ts`), so a pack that depends on it is refused at register time. The throw is the backstop.',
  },
  environmentResolver: {
    impl: 'Throws `host_capability_missing`.',
    unused: 'The `peerDependencies` refusal contract, as for `enterprisePolicyResolver` (`host.environment`).',
  },
  connectorInvoker: {
    impl: 'Real (ADR 0037): Connections broker plus brokered egress; fails closed when unconfigured (`host/connectorInvoker.ts`).',
    unused: 'Nodes reach the same factory through `host/connectorsAdapter.ts` (ADR 0076), which builds its own invoker, so the suite slot is not read. `host.connectors` is advertised because that path is real.',
  },
  providerPolicyResolver: { impl: 'Env-var policy (`OPENWOP_AI_POLICY_<PROVIDER>`), one global policy set.' },
};

function parse(file) {
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

/** Slots in declaration order, each with the `// <group>` comment above it. */
function readInterface(sf) {
  const slots = [];
  sf.forEachChild((node) => {
    if (!ts.isInterfaceDeclaration(node) || node.name.text !== 'HostAdapterSuite') return;
    let group = null;
    for (const m of node.members) {
      const ranges = ts.getLeadingCommentRanges(sf.text, m.pos) ?? [];
      for (const r of ranges) {
        const text = sf.text.slice(r.pos, r.end);
        if (r.kind === ts.SyntaxKind.SingleLineCommentTrivia) group = text.replace(/^\/\/\s*/, '').trim();
      }
      if (!m.name || !ts.isIdentifier(m.name)) throw new Error(`HostAdapterSuite member without a plain name at ${m.pos}`);
      if (!group) throw new Error(`HostAdapterSuite.${m.name.text} has no group comment above it`);
      slots.push({ slot: m.name.text, group });
    }
  });
  if (slots.length === 0) throw new Error('HostAdapterSuite interface not found');
  return slots;
}

/** What the factory's returned object literal puts in each slot. */
function readFactory(sf) {
  let obj = null;
  sf.forEachChild((node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'createHostAdapterSuite') {
      const visit = (n) => {
        if (ts.isReturnStatement(n) && n.expression && ts.isObjectLiteralExpression(n.expression)) obj = n.expression;
        else if (!ts.isFunctionLike(n) || n === node) ts.forEachChild(n, visit);
      };
      ts.forEachChild(node, visit);
    }
  });
  if (!obj) throw new Error('createHostAdapterSuite return object not found');
  const out = new Map();
  for (const p of obj.properties) {
    if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) throw new Error(`unsupported factory property at ${p.pos}`);
    const init = p.initializer;
    let value;
    if (ts.isCallExpression(init) && ts.isIdentifier(init.expression)) {
      const callee = init.expression.text;
      const first = init.arguments[0];
      value = callee === 'throwOnUse' && first && ts.isStringLiteral(first)
        ? `\`throwOnUse('${first.text}')\``
        : `\`${callee}()\``;
    } else if (ts.isObjectLiteralExpression(init)) {
      value = 'inline object';
    } else {
      throw new Error(`unsupported factory value for ${p.name.text}`);
    }
    out.set(p.name.text, value);
  }
  return out;
}

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/**
 * Which of `slots` the source text reads, by name. A read is any of:
 *  - a property access, `suite.slot`;
 *  - an element access with a string key, `suite['slot']` (or a template
 *    literal without substitutions);
 *  - a destructuring binding, `const { slot } = suite` or `{ slot: alias }`.
 */
export function slotReadsIn(text, slots, fileName = 'x.ts') {
  const candidates = slots.filter((s) => text.includes(s));
  const seen = new Set();
  if (candidates.length === 0) return seen;
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const hit = (name) => { if (candidates.includes(name)) seen.add(name); };
  const visit = (n) => {
    if (ts.isPropertyAccessExpression(n)) hit(n.name.text);
    else if (ts.isElementAccessExpression(n)) {
      const arg = n.argumentExpression;
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) hit(arg.text);
    } else if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent)) {
      const key = n.propertyName ?? n.name;
      if (ts.isIdentifier(key) || ts.isStringLiteral(key)) hit(key.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return seen;
}

/** Where an adopter checkout keeps its own code (ADR 1031). Absent in openwop-app. */
const ADOPTER_REL = 'src/adopter';

/** Number of first-party `src/` files (outside the factory) that read each slot
 *  (`slotReadsIn`). `src/adopter/` is skipped: ARCHITECTURE.md is upstream's
 *  document, so an adopter's own readers must not make it drift in their checkout. */
function countReaders(slots, pkgRoot) {
  const counts = new Map(slots.map((s) => [s, 0]));
  const factory = join(pkgRoot, FACTORY_REL);
  const adopter = join(pkgRoot, ADOPTER_REL);
  for (const file of walk(join(pkgRoot, 'src'))) {
    if (file === factory || file.startsWith(`${adopter}/`)) continue;
    for (const s of slotReadsIn(readFileSync(file, 'utf8'), slots, file)) counts.set(s, counts.get(s) + 1);
  }
  return counts;
}

export function collectHostSlots(pkgRoot = PKG_ROOT) {
  const sf = parse(join(pkgRoot, FACTORY_REL));
  const declared = readInterface(sf);
  const factory = readFactory(sf);
  const errors = [];
  const names = declared.map((d) => d.slot);
  for (const n of names) if (!factory.has(n)) errors.push(`factory does not fill ${n}`);
  for (const n of factory.keys()) if (!names.includes(n)) errors.push(`factory fills ${n}, which HostAdapterSuite does not declare`);
  for (const n of names) if (!SLOT_NOTES[n]) errors.push(`SLOT_NOTES has no entry for ${n}`);
  for (const n of Object.keys(SLOT_NOTES)) if (!names.includes(n)) errors.push(`SLOT_NOTES names ${n}, which is not a slot`);
  const readers = countReaders(names, pkgRoot);
  const rows = declared.map(({ slot, group }) => {
    const note = SLOT_NOTES[slot] ?? { impl: '' };
    const count = readers.get(slot);
    if (count === 0 && !note.unused) errors.push(`${slot} has no reader in src/ but no "unused" reason in SLOT_NOTES`);
    if (count > 0 && note.unused) errors.push(`${slot} has ${count} reader file(s) in src/ but SLOT_NOTES still marks it unused`);
    return { slot, group, factory: factory.get(slot) ?? '', readers: count, impl: note.impl, unused: note.unused ?? null };
  });
  return { rows, errors };
}

export function renderHostSlotTable(rows) {
  const unused = rows.filter((r) => r.unused).length;
  const lines = [
    BEGIN_MARK,
    `\`createHostAdapterSuite\` (\`backend/typescript/src/host/index.ts\`) fills **${rows.length}** slots; ` +
      `**${unused}** of them have no reader in \`src/\` and say why they are kept. ` +
      'This block is generated: edit the factory or `SLOT_NOTES` in ' +
      '`backend/typescript/scripts/gen-host-slot-table.mjs`, then run ' +
      '`node scripts/gen-host-slot-table.mjs --write` from `backend/typescript/`. ' +
      '`test/host-slot-table.test.ts` fails when this table and the factory disagree.',
    '',
    '| Slot | Group | Factory value | `src/` files reading it | Implementation |',
    '|---|---|---|---:|---|',
    ...rows.map((r) => `| \`${r.slot}\` | ${r.group} | ${r.factory} | ${r.readers} | ${r.impl}${r.unused ? ` **Unused:** ${r.unused}` : ''} |`),
    END_MARK,
  ];
  return lines.join('\n');
}

export function replaceBlock(doc, block) {
  const a = doc.indexOf(BEGIN_MARK);
  const b = doc.indexOf(END_MARK);
  if (a < 0 || b < a) throw new Error(`ARCHITECTURE.md has no ${BEGIN_MARK} … ${END_MARK} block`);
  return doc.slice(0, a) + block + doc.slice(b + END_MARK.length);
}

export function extractBlock(doc) {
  const a = doc.indexOf(BEGIN_MARK);
  const b = doc.indexOf(END_MARK);
  if (a < 0 || b < a) return null;
  return doc.slice(a, b + END_MARK.length);
}

function main() {
  const { rows, errors } = collectHostSlots();
  if (errors.length) {
    for (const e of errors) console.error(`gen-host-slot-table: ${e}`);
    process.exit(1);
  }
  const block = renderHostSlotTable(rows);
  const doc = readFileSync(ARCHITECTURE_PATH, 'utf8');
  if (process.argv.includes('--write')) {
    const next = replaceBlock(doc, block);
    if (next !== doc) writeFileSync(ARCHITECTURE_PATH, next);
    console.log(`gen-host-slot-table: ${next === doc ? 'unchanged' : 'wrote'} ${relative(process.cwd(), ARCHITECTURE_PATH)}`);
    return;
  }
  if (extractBlock(doc) !== block) {
    console.error('gen-host-slot-table: ARCHITECTURE.md slot table is stale; run `node scripts/gen-host-slot-table.mjs --write`');
    process.exit(1);
  }
  console.log('gen-host-slot-table: ARCHITECTURE.md slot table matches the factory');
}

// realpath both sides: `import.meta.url` is realpath-resolved and argv[1] is not
// (the #3070 class `scripts/lib/entry-module.mjs` documents; that helper is outside
// the backend subtree the Docker build copies, so it is inlined here).
const invokedDirectly = Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (invokedDirectly) main();
