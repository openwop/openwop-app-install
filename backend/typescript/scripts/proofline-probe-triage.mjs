#!/usr/bin/env node
/**
 * ADR 1237 P5 — triage the subject probe's survivors into owner-addressed findings.
 *
 *   node node_modules/tsx/dist/cli.mjs src/proofline/probe.ts --json /tmp/probe.json
 *   node scripts/proofline-probe-triage.mjs /tmp/probe.json > ../../docs/steward/PROOFLINE-PROBE-FINDINGS.md
 *
 * Reads the probe report (src/proofline/probes.ts) and the source tree, and
 * groups each surviving store by verdict and by the eraser to talk to:
 *  - an eraser that THREW stops before later stores, so a `not-reached` store
 *    owned by the same module as a thrown eraser is `blocked-by-throw` (artefact);
 *  - `not-reached` stores left after that are GENUINE candidates: the store says
 *    an eraser reaches it, and no eraser read a single row of it;
 *  - `partial-scrub`: an eraser rewrote the row but named PII still holds the subject;
 *  - `selector-unknown` and `eraser-threw`: most likely the synthetic row, listed
 *    for the owner to confirm, never filed as a defect.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const BACKEND = join(import.meta.dirname, '..');
const report = JSON.parse(readFileSync(process.argv[2], 'utf8'));
/** Every non-test .ts under src/, read once. */
const SOURCES = [];
const walk = (dir) => {
  for (const e of readdirSync(dir)) {
    const f = join(dir, e);
    if (statSync(f).isDirectory()) { if (e !== '__tests__' && e !== 'proofline') walk(f); continue; }
    if (e.endsWith('.ts') && !e.endsWith('.test.ts')) SOURCES.push({ file: relative(BACKEND, f), text: readFileSync(f, 'utf8') });
  }
};
walk(join(BACKEND, 'src'));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const firstFile = (re) => SOURCES.find((x) => re.test(x.text))?.file ?? '?';
const eraserFile = (name) => firstFile(new RegExp(`(function|const) ${esc(name)}\\b`));
/** Where the store is declared (its collection or declaration), else its first mention. */
const storeFile = (ns) => {
  const q = `['"\`]${esc(ns)}['"\`]`;
  const def = firstFile(new RegExp(`(declareCollection\\(\\s*|DurableCollection<[^>]*>\\(\\s*|name:\\s*)${q}`));
  return def !== '?' ? def : firstFile(new RegExp(q));
};
/** The unit an eraser covers: a feature package, or one host file. */
const dirOf = (f) => (/^src\/features\/[^/]+/.exec(f)?.[0]) ?? f;

/** The committed catalog: each store's declared PII fields and references. */
const CATALOG = new Map(JSON.parse(readFileSync(join(BACKEND, '..', '..', 'docs', 'data-catalog.json'), 'utf8')).entries.map((e) => [e.namespace, e.declaration]));
/** Reviewed by reading the eraser: a sharper verdict than the heuristics give. Keep each to one line, with what was read. */
const REVIEWED = new Map([
  ['analytics:replay', 'medium (reviewed 2026-12-08): eraseSubjectReplays finds rows through the analytics:replay-subject pointer (subjectHash), which the synthetic row cannot match. Catalog gap: that pointer declares no reference to analytics:replay, so the triage could not see the path.'],
  ['approval', 'medium (reviewed 2026-12-08): eraseApprovalSubject walks approval:by-tenant-status, which the synthetic row has no entry in.'],
]);
/** Partial scrubs read by hand: the field that still holds the subject is not a defect. */
const REVIEWED_PARTIAL = new Map([
  ['access-members', 'by design (reviewed 2026-12-08): `subject` is the membership key and stays as a pseudonymous id; displayName and email are scrubbed.'],
  ['orgs:invite', 'by design (reviewed 2026-12-08): `email` is erased only when the subject key is an email address; the probe subject is not one.'],
  ['kanban:board', 'artefact (reviewed 2026-12-08): `ownerSubject` is a {kind, id} object and the probe wrote a string, which the eraser\'s kind check skips.'],
]);
/** A `*Subject` field holds a {kind, id} object; the probe writes a string there, so a match fails on shape. */
const OBJECT_SUBJECT = /Subject$/;
/** namespace → the stores whose references point at it (indexes, pointers, children). */
const REFERRERS = new Map();
for (const [ns, d] of CATALOG) for (const r of d?.references ?? []) if (r.target !== ns) REFERRERS.set(r.target, [...(REFERRERS.get(r.target) ?? []), ns]);
/** A PII field name that holds a person's identifier (as opposed to content: text, vectors, names). */
const PERSON_KEY = /(user|subject|owner|principal|member|recipient|email|contact|collaborator|submitter|decided|created|assignee|actor)/i;
/** A person key an eraser reaches only through a linked identity (a CRM contact, a phone or email). */
const LINKED_KEY = /(contact|recipient|email|phone|member)/i;

const survivors = report.subject.survivors.filter((s) => s.trace);
const failed = new Set(report.subject.erase.failedFeatures);
const failedDirs = new Map([...failed].map((e) => [dirOf(eraserFile(e)), e]));
const rows = survivors.map((s) => {
  const file = storeFile(s.namespace);
  let verdict = s.trace.verdict;
  let blockedBy;
  let confidence;
  if (verdict === 'not-reached' && failedDirs.has(dirOf(file))) { verdict = 'blocked-by-throw'; blockedBy = failedDirs.get(dirOf(file)); }
  if (verdict === 'not-reached' && REVIEWED.has(s.namespace)) confidence = REVIEWED.get(s.namespace);
  else if (verdict === 'not-reached') {
    const d = CATALOG.get(s.namespace) ?? {};
    const keyFields = (d.pii ?? []).filter((f) => PERSON_KEY.test(f));
    const parent = (d.references ?? []).find((r) => r.onDelete === 'cascade');
    const index = REFERRERS.get(s.namespace);
    confidence = keyFields.length === 0 ? `low: no declared PII field is a person key (${(d.pii ?? []).join(', ')}); erasure may find the row by another key`
      : index ? `medium: an eraser may find its rows through ${index.join(', ')} (an index or pointer that references it), which the synthetic row has no entry in`
      : parent ? `medium: may be reached through its parent ${parent.target} (${parent.field}, cascade)`
        : keyFields.every((f) => LINKED_KEY.test(f)) ? `medium: ${keyFields.join(', ')} is a linked identity (contact, phone, email); an eraser may only look once a resolver links it to the subject`
        : `high: ${keyFields.join(', ')} names the person and no parent cascade reaches it`;
  }
  let note;
  if (verdict === 'partial-scrub') {
    const held = s.trace.piiStillHolding;
    note = REVIEWED_PARTIAL.get(s.namespace)
      ?? (held.length > 0 && held.every((f) => OBJECT_SUBJECT.test(f)) ? 'likely artefact: every field left is a `*Subject` {kind, id} object the probe wrote as a string' : 'unreviewed: confirm whether the field left is a deliberate pseudonymous key');
  }
  return { ...s, file, verdict, blockedBy, confidence, note };
});
const group = (v) => rows.filter((r) => r.verdict === v);
const out = [];
const p = (l = '') => out.push(l);
p('# Proofline subject-probe findings (ADR 1237 P5)');
p();
p('Generated by `backend/typescript/scripts/proofline-probe-triage.mjs` from one run of the');
p('subject probe (`src/proofline/probes.ts`). Regenerate after fixing; do not hand-edit the tables.');
p();
p(`Seeded ${report.subject.probed} eraser-declared stores with a synthetic row whose declared PII fields`);
p(`hold the probe subject, then ran \`eraseSubject\`: ${report.subject.outcomes.deleted} deleted, ${report.subject.outcomes.scrubbed} scrubbed,`);
p(`${report.subject.outcomes.survived} survived. ${failed.size} erasers threw on synthetic rows: ${[...failed].join(', ')}.`);
p();
p('| Verdict | Stores | What it means | Action |');
p('| --- | --- | --- | --- |');
p(`| not-reached | ${group('not-reached').length} | The declaration says an eraser reaches this store; no eraser read one row of it. | **Finding**, graded by confidence: add the store to its feature's eraser, or correct the declaration (\`erasure\`). |`);
p(`| partial-scrub | ${group('partial-scrub').length} | An eraser rewrote the row, but declared PII fields still hold the subject. | **Finding** unless the field is a deliberate pseudonymous key: then drop it from \`pii\` or document why it stays. |`);
p(`| blocked-by-throw | ${group('blocked-by-throw').length} | Never read, but its module's eraser threw first (on a synthetic row). | Re-probe once the eraser tolerates malformed rows; see the robustness note. |`);
p(`| eraser-threw | ${group('eraser-threw').length} | An eraser read it and threw. | Same as above. |`);
p(`| selector-unknown | ${group('selector-unknown').length} | An eraser read it and changed nothing: it selects on a value the synthetic row lacks. | Owner to confirm; most are probe artefacts. A declared selector hint would let the probe decide. |`);
p();
p('**Robustness note.** Since #6691 these erasers run under the per-row guard (`subjectEraserRowGuard`): a');
p('malformed row is recorded and the eraser goes on to the next row and store, then throws `SubjectEraserRowError`,');
p('so the fan-out still reports the eraser FAILED. The synthetic rows are malformed by shape (a string where an');
p('array or object is expected), so these erasers still fail here; a store left under `blocked-by-throw` is one the');
p('eraser never read even so.');
p();
const table = (title, rs, cols) => {
  p(`## ${title} (${rs.length})`);
  p();
  if (rs.length === 0) { p('None.'); p(); return; }
  p(`| Store | Defined in | ${cols.map((c) => c[0]).join(' | ')} |`);
  p(`| --- | --- | ${cols.map(() => '---').join(' | ')} |`);
  for (const r of rs.sort((a, b) => a.file.localeCompare(b.file) || a.namespace.localeCompare(b.namespace))) p(`| \`${r.namespace}\` | \`${r.file}\` | ${cols.map((c) => c[1](r)).join(' | ')} |`);
  p();
};
table('Findings: not reached by any eraser', group('not-reached'), [['Confidence', (r) => r.confidence]]);
table('Findings: declared PII left after erasure', group('partial-scrub'), [['PII still holding the subject', (r) => r.trace.piiStillHolding.map((f) => `\`${f}\``).join(', ') || '(another field)'], ['Eraser that wrote', (r) => r.trace.writtenBy.join(', ')], ['Review', (r) => r.note]]);
table('Blocked by a thrown eraser (artefact until re-probed)', [...group('blocked-by-throw'), ...group('eraser-threw')], [['Eraser', (r) => r.blockedBy ?? r.trace.readBy.filter((e) => failed.has(e)).join(', ')]]);
table('Selector unknown (owner to confirm)', group('selector-unknown'), [['Read by', (r) => r.trace.readBy.join(', ')]]);
process.stdout.write(`${out.join('\n')}\n`);
