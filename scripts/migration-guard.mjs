#!/usr/bin/env node
/**
 * The migration guardrails (ADR 1169 F6). deploy.sh calls `preflight` before the
 * backend deploy. A release that adds migrations ships only when all of these hold:
 *
 *   (a) every new postgres MIGRATIONS entry and APP_MIGRATIONS entry is classified
 *       expand / contract / mixed / unknown (static rules + releases.json + a
 *       declared kind, see `classifyEntry`);
 *   (b) nothing is mixed (split it) or unknown (declare it);
 *   (c) a contract names the expand it completes, and the deploy ledger shows that
 *       expand live and healthy for OPENWOP_CONTRACT_MIN_DAYS (default 7) days —
 *       or, for a Postgres contract, it is DEFERRED: the guard grants the new
 *       revision only the contracts below it (OPENWOP_PG_CONTRACT_GRANT, which
 *       deploy.sh stamps on the revision) and the boot runner skips it
 *       (decision 2026-12-20, ADR 1169 F6). Since ADR 1374 a migration AFTER a
 *       deferred contract still runs, unless it declares `after=pg:N` on a step
 *       that is not running (then it waits too). One that runs past a deferred
 *       step is refused when it names an SQL object the deferred step names, or
 *       when either step's objects cannot be read (fail closed): declare
 *       `after=` and it waits instead. (Before ADR 1374 every later migration
 *       was refused, because the runner stopped at the contract.);
 *   (d) a fresh backup completed and was verified (OPENWOP_MIGRATION_BACKUP_CMD, or
 *       `gcloud sql backups create` on OPENWOP_DEPLOY_SQL_INSTANCE polled to SUCCESSFUL);
 *   (e) the rehearsal hook (OPENWOP_MIGRATION_REHEARSAL_CMD) restored that backup to
 *       a scratch copy, ran the migrations and the integrity check, inside the
 *       time budget (OPENWOP_MIGRATION_REHEARSAL_BUDGET_S, default 900).
 *
 * Restoring a backup over PRODUCTION is never done here or anywhere in the deploy.
 * It loses every write since the backup, so it is the user's decision alone: the
 * guard prints the exact command and runs nothing.
 *
 *   classify  --base <commit> | --all  [--head <commit>] [--json]
 *   preflight --base <commit> --sha <commit> [--head <commit>] --state-file <f>
 *             [--base-grant <the serving revision's OPENWOP_PG_CONTRACT_GRANT>]
 *             exit 0 = no new migrations, or every guardrail held; 1 = refused.
 *             The state file carries `contractGrant` (the value deploy.sh stamps),
 *             `schemaBase` (the highest Postgres step the serving revision ran),
 *             `schemaBasePending` (the steps at or below it that did not run) and
 *             `pending` (the new steps this revision's boot will skip, ADR 1374).
 *   failed    --state-file <f> --sha <commit> --base <commit> --reason <text>
 *             a production migration failed: print the recovery, publish a fix request
 *   restore-hint --backup-id <id>      print (never run) the production restore command
 *
 * Postgres only: production is Postgres. The sqlite map mirrors it, and its table
 * rebuilds would read as DROP/RENAME to these rules, so it is not classified.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './lib/entry-module.mjs';
import { ledgerPath, liveSince, readLedger } from './lib/deploy-ledger.mjs';
import { busPublish, fixRequest } from './deploy-canary.mjs';
import { declaredKind, parseContractGrant, pgEntries, pgReached, touchedObjects } from './lib/pg-contract-grant.mjs';

export { declaredKind, pgEntries };

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PG_FILE = 'backend/typescript/src/storage/postgres/schema.ts';
const APP_FILE = 'backend/typescript/src/host/appMigrations.ts';
const env = process.env;
const DAY_MS = 86_400_000;

// ── reading the sources ──────────────────────────────────────────────────────
export function readAt(commit, rel, root = ROOT) {
  if (!commit) return readFileSync(join(root, rel), 'utf8');
  const r = spawnSync('git', ['-C', root, 'show', `${commit}:${rel}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`cannot read ${rel} at ${commit}: ${(r.stderr || '').trim().split('\n')[0]}`);
  return r.stdout;
}

/** APP_MIGRATIONS → Map<version, entry text> (each top-level `{ … }` in the array). */
export function appEntries(src) {
  const start = src.indexOf('APP_MIGRATIONS');
  if (start < 0) return new Map();
  let end = src.indexOf('\n];', start);
  if (end < 0) end = src.length;
  const body = src.slice(start, end);
  const heads = [...body.matchAll(/^ {2}\{/gm)];
  const out = new Map();
  heads.forEach((m, i) => {
    const chunk = body.slice(m.index, i + 1 < heads.length ? heads[i + 1].index : body.length);
    const v = /\bversion:\s*(\d+)/.exec(chunk);
    if (v) out.set(Number(v[1]), chunk);
  });
  return out;
}

// ── classification ───────────────────────────────────────────────────────────
function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\w])\/\/[^\n]*/g, '$1')
    .replace(/(^|\s)--[^\n]*/g, '$1');
}

/**
 * The static rules, on comment-stripped SQL text. Returns the evidence for each side.
 *   expand:   CREATE TABLE · ADD COLUMN (nullable, or with a DEFAULT) · CREATE INDEX
 *             (CONCURRENTLY, or plain with a warning) · DROP NOT NULL · CREATE
 *             SEQUENCE/EXTENSION · INSERT (seed) · an UPDATE whose SET targets are
 *             all columns this same migration adds (a backfill keeping the old shape)
 *   contract: DROP (anything but NOT NULL) · RENAME · ALTER … TYPE · SET NOT NULL ·
 *             ADD COLUMN … NOT NULL without a DEFAULT · ADD CONSTRAINT / PRIMARY KEY /
 *             CREATE UNIQUE INDEX (tightening) · DELETE FROM · TRUNCATE · any other UPDATE ·
 *             ADD FOREIGN KEY / CHECK / UNIQUE / EXCLUDE written without CONSTRAINT ·
 *             ENABLE / FORCE ROW LEVEL SECURITY · CREATE / ALTER POLICY · a column
 *             REFERENCES to an existing table whose ON DELETE refuses
 *
 * Decisions on the tightening rules (review of #7273, 2026-12-22):
 *   - `ALTER TABLE … ADD FOREIGN KEY|CHECK|UNIQUE|EXCLUDE (…)` is the unnamed form of
 *     ADD CONSTRAINT and tightens the same way: rows the old binary writes to columns
 *     it already knows can now be refused (NOT VALID only skips the existing rows).
 *   - `ENABLE ROW LEVEL SECURITY` turns the table default-deny for every role that
 *     does not bypass RLS; `FORCE` extends that to the owner. Either can hide rows
 *     from, or refuse writes by, an old binary that sets no tenant context.
 *   - `CREATE POLICY` / `ALTER POLICY` is CONTRACT, including AS PERMISSIVE. A
 *     RESTRICTIVE policy narrows by definition. A permissive one is OR'd in, so it
 *     cannot by itself hide a row, but its expression is evaluated on every row an
 *     old binary reads or writes: an expression that errors (current_setting() of a
 *     setting the old binary never sets) turns its queries into errors, and the
 *     expression changes plans (ADR 1185 measured an OR-form shadow policy moving
 *     listRuns to a bitmap scan plus a full sort). The static rule cannot tell a
 *     harmless policy from either, so it takes the safe side. DROP POLICY was
 *     already contract (the DROP rule).
 *   - An inline `REFERENCES` (in `ADD COLUMN …` or a column of `CREATE TABLE`) does
 *     NOT tighten only the new column. The old binary never writes that column, so
 *     its child-side writes stay legal (NULL passes a foreign key). But the key also
 *     guards the PARENT: once the new binary has written a reference, the old
 *     binary's DELETE of that parent row can be refused. So it is expand only when:
 *       · the parent is created by a plain `CREATE TABLE` in this same migration (no
 *         old binary knows it). `CREATE TABLE IF NOT EXISTS` does not count: the
 *         table may already exist. Names compare as full, unquoted schema.table
 *         text, so `"public"."p"` is PUBLIC.P and never just PUBLIC; or
 *       · ON DELETE is CASCADE; or
 *       · ON DELETE is SET NULL on a column that is not NOT NULL. On a NOT NULL
 *         column, setting NULL fails, so the parent delete is still refused. A
 *         column is read as NOT NULL when its definition says NOT NULL, PRIMARY KEY
 *         or IS NOT NULL (a CHECK), or when its CREATE TABLE has a table-level
 *         PRIMARY KEY (…) or CHECK (… IS NOT NULL) that names it. When the column
 *         name cannot be read, any table-level PRIMARY KEY counts.
 *     ON DELETE SET DEFAULT is contract: the default must itself exist in the
 *     parent, and a NOT NULL or CHECK on the column can still refuse it. The static
 *     rule cannot show either holds. A table-level `FOREIGN KEY (…) REFERENCES …`
 *     inside CREATE TABLE gets the same parent rule, but its SET NULL is never
 *     exempt, because the columns' nullability is declared elsewhere in the
 *     statement. Everything else (NO ACTION, RESTRICT, no clause) is contract.
 *     ON UPDATE NO ACTION still refuses an old binary's update of the referenced
 *     KEY; that is rare enough to be a warning, not a refusal.
 */
export function staticEvidence(text) {
  const sql = stripComments(text).replace(/\s+/g, ' ').toUpperCase();
  const expand = []; const contract = []; const warnings = [];
  const added = new Set();
  // A (schema-qualified, optionally quoted) table name, compared unquoted: "public"."p" -> PUBLIC.P.
  const QNAME = '((?:"[^"]+"|[A-Z_][A-Z0-9_$]*)(?: ?\\. ?(?:"[^"]+"|[A-Z_][A-Z0-9_$]*))?)';
  const qname = (n) => n.replace(/"/g, '').replace(/ /g, '');
  // Only a plain CREATE TABLE makes a table this migration owns; IF NOT EXISTS may find an old one.
  const created = new Set([...sql.matchAll(new RegExp(`\\bCREATE (?:UNLOGGED )?TABLE (?!IF NOT EXISTS )${QNAME}`, 'g'))].map((m) => qname(m[1])));
  // Same offsets as sql, with string-literal contents blanked so a ',' or '(' in a DEFAULT is not structure.
  const bare = sql.replace(/'(?:[^']|'')*'/g, (q) => `'${' '.repeat(q.length - 2)}'`);
  // The column definition a REFERENCES at offset i belongs to: back to the ',' / '(' / ';' at depth 0.
  const columnStart = (i) => {
    let depth = 0;
    for (let j = i - 1; j >= 0; j--) {
      const c = bare[j];
      if (c === ')') depth++;
      else if (c === '(') { if (depth === 0) return j + 1; depth--; }
      else if ((c === ',' || c === ';') && depth === 0) return j + 1;
    }
    return 0;
  };
  const refusingRefs = []; // offsets of the REFERENCES clauses that tighten the parent
  for (const m of bare.matchAll(new RegExp(`(\\bADD (?:CONSTRAINT [A-Z_"][A-Z0-9_"]* )?FOREIGN KEY \\([^)]*\\) )?\\bREFERENCES ${QNAME}\\s*(?:\\([^)]*\\))?([^,;\`]*)`, 'g'))) {
    if (m[1]) continue; // ALTER TABLE … ADD [CONSTRAINT x] FOREIGN KEY (…): the ADD rules below make it contract
    const parent = qname(sql.slice(m.index).match(new RegExp(`^REFERENCES ${QNAME}`))[1]);
    if (created.has(parent)) continue; // no old binary knows the parent
    const head = bare.slice(columnStart(m.index), m.index);
    const tableLevel = /\bFOREIGN KEY \([^)]*\) $/.test(head);
    // NOT NULL, IS NOT NULL (a CHECK) or an inline PRIMARY KEY on the column itself …
    const inlineNotNull = (t) => /\b(?:NOT NULL|PRIMARY KEY)\b/.test(t);
    // … or, in its CREATE TABLE, a table-level PRIMARY KEY (…) / CHECK (… IS NOT NULL) naming it.
    const stmtStart = bare.lastIndexOf(';', m.index) + 1;
    const stmtEnd = bare.indexOf(';', m.index) < 0 ? bare.length : bare.indexOf(';', m.index);
    const stmt = bare.slice(stmtStart, stmtEnd);
    const colName = /^ ?("[^"]+"|[A-Z_][A-Z0-9_$]*)/.exec(head)?.[1]?.replace(/"/g, '') ?? null;
    const tableNotNull = /\bCREATE (?:UNLOGGED )?TABLE\b/.test(stmt) && (
      [...stmt.matchAll(/\bPRIMARY KEY ?\(([^)]*)\)/g)].some((k) => colName === null || k[1].replace(/"/g, '').split(',').map((c) => c.trim()).includes(colName))
      || (colName !== null && new RegExp(`\\bCHECK ?\\([^;]*?\\b"?${colName.replace(/[$]/g, '\\$')}"? IS NOT NULL\\b`).test(stmt)));
    const notNull = inlineNotNull(head) || inlineNotNull(m[3]) || tableNotNull;
    const onDelete = /\bON DELETE (CASCADE|SET NULL|SET DEFAULT|RESTRICT|NO ACTION)\b/.exec(m[3])?.[1] ?? 'NO ACTION';
    if (onDelete === 'CASCADE' || (onDelete === 'SET NULL' && !notNull && !tableLevel)) {
      if (!/\bON UPDATE (?:CASCADE|SET NULL|SET DEFAULT)\b/.test(m[3])) warnings.push(`REFERENCES ${parent}: ON UPDATE NO ACTION refuses an old binary's update of the referenced key`);
      continue;
    }
    refusingRefs.push(m.index);
    const why = onDelete === 'SET NULL' ? (tableLevel ? 'ON DELETE SET NULL on a table-level key (nullability not read)' : 'ON DELETE SET NULL on a NOT NULL column')
      : `ON DELETE ${onDelete}`;
    contract.push(`REFERENCES ${parent} with ${why} (an old binary's DELETE on ${parent} can be refused)`);
  }
  for (const m of sql.matchAll(/\bADD COLUMN (?:IF NOT EXISTS )?("?[A-Z_][A-Z0-9_]*"?)([^,;`'"]*)/g)) {
    const col = m[1].replace(/"/g, '');
    const rest = m[2];
    added.add(col);
    // The clause runs to the next depth-0 comma or statement end; a refusing REFERENCES inside
    // it makes the column a contract step (its own label is pushed above), like
    // NOT NULL without a DEFAULT, rather than a MIXED expand-plus-contract.
    let clauseEnd = bare.length;
    for (let j = m.index, depth = 0; j < bare.length; j++) {
      const c = bare[j];
      if (c === '(') depth++;
      else if (c === ')') { if (depth === 0) { clauseEnd = j; break; } depth--; }
      else if ((c === ',' || c === ';') && depth === 0) { clauseEnd = j; break; }
    }
    if (/\bNOT NULL\b/.test(rest) && !/\bDEFAULT\b/.test(rest)) contract.push(`ADD COLUMN ${col} NOT NULL without a DEFAULT`);
    else if (!refusingRefs.some((i) => i > m.index && i < clauseEnd)) expand.push(`ADD COLUMN ${col}`);
  }
  if (/\bCREATE (?:UNLOGGED )?TABLE\b/.test(sql)) expand.push('CREATE TABLE');
  for (const m of sql.matchAll(/\bCREATE (UNIQUE )?INDEX (CONCURRENTLY )?/g)) {
    if (m[1]) contract.push('CREATE UNIQUE INDEX (tightens what the old binary may write)');
    else if (m[2]) expand.push('CREATE INDEX CONCURRENTLY');
    else { expand.push('CREATE INDEX'); warnings.push('plain CREATE INDEX blocks writes while it builds; the rehearsal time budget is what bounds it'); }
  }
  if (/\bDROP NOT NULL\b/.test(sql)) expand.push('DROP NOT NULL');
  if (/\bCREATE (?:SEQUENCE|EXTENSION)\b/.test(sql)) expand.push('CREATE SEQUENCE/EXTENSION');
  if (/\bINSERT INTO\b/.test(sql)) expand.push('INSERT (seed)');
  for (const m of sql.matchAll(/\bDROP (?!NOT NULL)([A-Z]+)/g)) contract.push(`DROP ${m[1]}`);
  if (/\bRENAME\b/.test(sql)) contract.push('RENAME');
  if (/\bALTER (?:COLUMN [A-Z_"][A-Z0-9_"]* (?:SET DATA )?TYPE|TYPE)\b/.test(sql)) contract.push('ALTER … TYPE');
  if (/\bSET NOT NULL\b/.test(sql)) contract.push('SET NOT NULL');
  if (/\bADD (?:CONSTRAINT|PRIMARY KEY)\b/.test(sql)) contract.push('ADD CONSTRAINT/PRIMARY KEY (tightening)');
  for (const m of sql.matchAll(/\bADD (FOREIGN KEY|CHECK|UNIQUE|EXCLUDE)\b/g)) contract.push(`ADD ${m[1]} without CONSTRAINT (tightens what the old binary may write)`);
  for (const m of sql.matchAll(/\b(ENABLE|FORCE) ROW LEVEL SECURITY\b/g)) contract.push(`${m[1]} ROW LEVEL SECURITY (default-deny for an old binary that sets no tenant context)`);
  for (const m of sql.matchAll(/\b(CREATE|ALTER) POLICY\b/g)) contract.push(`${m[1]} POLICY (evaluated on every row an old binary touches; may refuse, error or re-plan)`);
  if (/\bDELETE FROM\b/.test(sql)) contract.push('DELETE FROM');
  if (/\bTRUNCATE\b/.test(sql)) contract.push('TRUNCATE');
  for (const m of sql.matchAll(/\bUPDATE ("?[A-Z_][A-Z0-9_.]*"?) SET (.*?)(?:\bWHERE\b|;|`|$)/g)) {
    if (m[1] === '__SCHEMA_VERSION') continue;
    const targets = [...m[2].matchAll(/(?:^|,)\s*"?([A-Z_][A-Z0-9_]*)"?\s*=/g)].map((t) => t[1]);
    if (targets.length && targets.every((t) => added.has(t))) expand.push(`UPDATE ${m[1]} backfilling new column(s) ${targets.join(', ')}`);
    else contract.push(`UPDATE ${m[1]} SET ${targets.join(', ') || '?'} (rewrites existing data)`);
  }
  return { expand, contract, warnings };
}

/** The release in releases.json that first carries `version` of `family`, if any. */
export function releaseFor(manifest, family, version) {
  const rel = [...(manifest?.releases ?? [])].reverse(); // oldest first
  return rel.find((r) => releaseTop(r, family) >= version) ?? null;
}

const releaseTop = (r, family) => Number(family === 'postgres' ? r?.schemaVersion?.postgres : r?.appMigrationVersion);

/**
 * The versions of `family` that `release` first carries: above the newest OLDER
 * release's top, up to its own.
 */
export function releaseRange(manifest, family, release) {
  const rel = [...(manifest?.releases ?? [])].reverse(); // oldest first
  const i = rel.indexOf(release);
  const below = rel.slice(0, Math.max(0, i)).map((r) => releaseTop(r, family)).filter(Number.isFinite);
  return { from: below.length ? Math.max(...below) + 1 : 1, to: releaseTop(release, family) };
}

/**
 * Classify one entry. kind ∈ expand | contract | mixed | unknown | mismatch.
 * A declaration may name an unknown entry's kind, or make an expand stricter
 * (contract); it may never call contract statements an expand (mismatch).
 */
export function classifyEntry({ family, version, text, manifest, siblings = null }) {
  // App migrations run over the Storage API, not SQL: the SQL rules would read
  // their names and helper calls as statements (`name: 'rename-…'` is not a RENAME).
  // Their kind is declared, or they are unknown.
  const ev = family === 'postgres' ? staticEvidence(text) : { expand: [], contract: [], warnings: [] };
  const decl = declaredKind(text);
  const reasons = family === 'postgres' ? [] : ['app migration: no SQL rules apply, the kind must be declared'];
  let stat = ev.contract.length && ev.expand.length ? 'mixed' : ev.contract.length ? 'contract' : ev.expand.length ? 'expand' : 'unknown';
  if (ev.contract.length) reasons.push(`contract: ${ev.contract.join('; ')}`);
  if (ev.expand.length) reasons.push(`expand: ${ev.expand.join('; ')}`);
  const release = releaseFor(manifest, family, version);
  if (release && release.rollingSafe === false) {
    // Release-level, so conservative: every migration that release introduced counts,
    // UNLESS this one is a declared expand with no contract statement and another
    // migration of the same release is a declared contract. That contract is what
    // made the release rolling-unsafe (0.26.0: pg 60 expand, pg 61 contract), and
    // escalating the expand too turned it into a mismatch that refused every
    // adopter's first step of the two-deploy upgrade (kicktodo-1b, 2026-12-22).
    const accountedBy = decl?.kind === 'expand' && (stat === 'expand' || stat === 'unknown') && siblings
      ? declaredContractIn(siblings, releaseRange(manifest, family, release), version) : null;
    if (accountedBy !== null) {
      reasons.push(`releases.json ${release.version} is rollingSafe:false; accounted for by the declared contract ${family}:${accountedBy} in the same release`);
    } else {
      reasons.push(`releases.json ${release.version} is rollingSafe:false: ${String(release.rollingUnsafeReason ?? 'no reason given').slice(0, 120)}`);
      if (stat === 'expand' || stat === 'unknown') stat = 'contract';
    }
  }
  let kind = stat;
  if (decl) {
    reasons.push(`declared ${decl.kind}${decl.expands ? ` expanding ${decl.expands.family}:${decl.expands.version}` : ''}`);
    if (stat === 'unknown') kind = decl.kind;
    else if (decl.kind === 'contract' && stat === 'expand') kind = 'contract';
    else if (decl.kind === 'expand' && (stat === 'contract' || stat === 'mixed')) kind = 'mismatch';
  }
  // ADR 1374: the declared order dependencies, and the SQL objects the step names
  // (null = unreadable), for the "may this run past a deferred step" check.
  const objects = family === 'postgres' ? touchedObjects(text) : null;
  return { family, version, kind, expands: decl?.expands ?? null, after: decl?.after ?? [], objects: objects ? [...objects].sort() : null, reasons, warnings: ev.warnings };
}

/** The first other version in `range` whose migration declares itself a contract, or null. */
function declaredContractIn(siblings, { from, to }, self) {
  for (const [v, t] of [...siblings].sort((a, b) => a[0] - b[0])) {
    if (v !== self && v >= from && v <= to && declaredKind(t)?.kind === 'contract') return v;
  }
  return null;
}

/**
 * Where the serving revision left the Postgres schema: its source, run through the
 * grant it was deployed with. `reached` is the highest step it ran; `pending` the
 * steps at or below that it did not run (ADR 1374). A revision with no grant (unset
 * = 'all', every revision before ADR 1169 F6's decision) ran everything, exactly as
 * the guard assumed before. A deferred step is therefore still NEW to the next
 * deploy, which is what lets that deploy grant it once its expand has aged.
 *
 * A base whose runner predates ADR 1374 STOPPED at its first ungranted contract
 * instead of skipping it. Replaying it with the new rule gives the same answer:
 * the guard of that era refused every migration after a deferred contract, so no
 * such base has a step past one.
 */
export function pgBaseState({ base, root = ROOT, baseGrant }) {
  if (base === null) return { reached: 0, pending: [] };
  const r = pgReached(readAt(base, PG_FILE, root), parseContractGrant(baseGrant).grant);
  return { reached: r.reached, pending: r.pending };
}

/** The highest Postgres step the serving revision ran (kept for older callers). */
export function pgBaseReached(opts) {
  return pgBaseState(opts).reached;
}

export function newEntries({ base, head, root = ROOT, baseGrant }) {
  const manifest = JSON.parse(readAt(head, 'releases.json', root));
  const out = [];
  for (const [family, file, parse] of [['postgres', PG_FILE, pgEntries], ['app', APP_FILE, appEntries]]) {
    const before = base === null ? new Map() : parse(readAt(base, file, root));
    const after = parse(readAt(head, file, root));
    const baseState = family === 'postgres' ? pgBaseState({ base, root, baseGrant }) : { reached: Math.max(0, ...before.keys()), pending: [] };
    const isNew = (v) => v > baseState.reached || baseState.pending.includes(v);
    for (const [v, text] of [...after].sort((a, b) => a[0] - b[0])) if (isNew(v)) out.push(classifyEntry({ family, version: v, text, manifest, siblings: after }));
  }
  return out;
}

// ── policy ───────────────────────────────────────────────────────────────────
/** null when the contract's expand has been live and healthy for minDays, else why not. */
export function contractWait(e, { ledger, nowMs = Date.now(), minDays = Number(env.OPENWOP_CONTRACT_MIN_DAYS ?? 7) } = {}) {
  const id = `${e.family}:${e.version}`;
  const since = liveSince(ledger, e.expands);
  if (since === null) return `${id} contracts ${e.expands.family}:${e.expands.version}, whose live-and-healthy history is UNKNOWN (no ledger record)`;
  const days = (nowMs - since) / DAY_MS;
  if (days < minDays) return `${id} contracts ${e.expands.family}:${e.expands.version}, live and healthy only ${days.toFixed(1)} days (< ${minDays})`;
  return null;
}

/**
 * The decision for one deploy (ADR 1169 F6; decision 2026-12-20; ADR 1374).
 *
 *   refusals   the deploy is held (mixed, unknown, mismatch, a contract naming no
 *              expand, an APP contract whose expand has not aged — the app runner
 *              cannot defer — an unreadable or forward `after=`, and a Postgres
 *              step that would run past a deferred step while it may touch what
 *              that step touches)
 *   deferred   the first Postgres contract whose expand has not aged, or null.
 *              It is NOT refused: it is not granted, so the boot skips it.
 *   pending    every new Postgres step the boot will skip, ascending, each
 *              `{ id, version, reason, waitsFor }`: a contract above the grant, or
 *              a step that declares (`after=`, or a contract's `expands=`) a
 *              dependency that is itself pending. Exactly the runner's rule.
 *   grant      the value deploy.sh stamps as OPENWOP_PG_CONTRACT_GRANT: the version
 *              below the deferred contract, else the head's newest Postgres version.
 *              A ceiling, so a later contract whose own expand HAS aged also waits
 *              while an earlier one is deferred (conservative; it is reported).
 *   willRun    the new migrations the boot will actually apply
 *
 * The guard therefore refuses "a step would RUN without its policy", never "a
 * contract is in the range": an ungranted contract cannot run.
 *
 * The undeclared default (ADR 1374 §3). A step after a deferred one that declares
 * no `after=` RUNS. That is safe only when the two commute, so the guard proves it
 * the cheap, conservative way: the two steps must name disjoint SQL objects
 * (`touchedObjects`, table granularity). If either step's objects cannot be read,
 * or they share one, the deploy is refused and the author declares `after=pg:N`
 * (the step then waits for the deferred one) — fail closed.
 */
export function plan(entries, { ledger, nowMs = Date.now(), minDays = Number(env.OPENWOP_CONTRACT_MIN_DAYS ?? 7), headLatest } = {}) {
  const refusals = [];
  let deferred = null;
  for (const e of entries) {
    const id = `${e.family}:${e.version}`;
    if (e.kind === 'mixed') refusals.push(`${id} is MIXED (expand and contract in one step) — split it into an expand now and a contract in a later release`);
    else if (e.kind === 'unknown') refusals.push(`${id} matches no rule — declare it (\`// migration-kind: expand\`, or \`kind: 'expand'\` on an app migration)`);
    else if (e.kind === 'mismatch') refusals.push(`${id} is declared expand but contains contract statements (${e.reasons[0]})`);
    else if (e.kind === 'contract') {
      if (!e.expands) { refusals.push(`${id} is a CONTRACT that names no expand — declare \`expands=pg:N\` (or app:N) so its 7-day clock can be read`); continue; }
      const wait = contractWait(e, { ledger, nowMs, minDays });
      if (!wait) continue;
      if (e.family !== 'postgres') refusals.push(`${wait} — refusing (an app migration cannot be deferred at boot)`);
      else if (!deferred) deferred = { id, version: e.version, reason: wait };
    }
    for (const a of e.after ?? []) {
      if (!Number.isInteger(a)) refusals.push(`${id} declares an unreadable \`after=\` — write \`after=pg:N\` (comma-separated for several)`);
      else if (a >= e.version) refusals.push(`${id} declares \`after=pg:${a}\`, which is not an EARLIER step — a step can only wait for one below it`);
    }
  }
  const pgMax = Math.max(0, ...entries.filter((e) => e.family === 'postgres').map((e) => e.version));
  const latest = Number.isFinite(headLatest) ? headLatest : pgMax;
  const grant = deferred ? deferred.version - 1 : latest;

  // The runner's rule, on the new entries (ascending): skip a contract above the
  // grant, and a step with a pending dependency; run the rest.
  const pg = entries.filter((e) => e.family === 'postgres').sort((a, b) => a.version - b.version);
  const pendingSet = new Set();
  const pending = [];
  for (const e of pg) {
    const deps = new Set(e.after ?? []);
    if (e.kind === 'contract' && e.expands?.family === 'postgres') deps.add(e.expands.version);
    const waitsFor = [...deps].filter((d) => pendingSet.has(d)).sort((a, b) => a - b);
    const notGranted = e.kind === 'contract' && e.version > grant;
    if (notGranted || waitsFor.length) {
      pendingSet.add(e.version);
      pending.push({
        id: `postgres:${e.version}`, version: e.version, waitsFor,
        reason: notGranted
          ? (deferred && e.version === deferred.version ? deferred.reason : `contract above the grant ${grant} (an earlier contract, ${deferred?.id}, is deferred)`)
          : `declares it runs after ${waitsFor.map((d) => `postgres:${d}`).join(', ')}, which will not run`,
      });
    }
  }

  // ADR 1374 §3: a step that runs past a pending one must not touch what it touches.
  for (const e of pg) {
    if (pendingSet.has(e.version)) continue;
    for (const p of pg) {
      if (!pendingSet.has(p.version) || p.version >= e.version) continue;
      const fix = `declare \`after=pg:${p.version}\` on postgres:${e.version}'s migration-kind line (it then waits for postgres:${p.version}), or move it below postgres:${p.version}`;
      if (!p.objects) { refusals.push(`postgres:${e.version} would run past postgres:${p.version}, which will not run, and which SQL objects postgres:${p.version} touches cannot be read — ${fix}`); continue; }
      if (!e.objects) { refusals.push(`postgres:${e.version} would run past postgres:${p.version}, which will not run, and which SQL objects postgres:${e.version} touches cannot be read — ${fix}`); continue; }
      const shared = e.objects.filter((o) => p.objects.includes(o));
      if (shared.length) refusals.push(`postgres:${e.version} would run past postgres:${p.version}, which will not run, and both touch ${shared.join(', ')} — ${fix}`);
    }
  }
  const willRun = entries.filter((e) => e.family !== 'postgres' || !pendingSet.has(e.version));
  return { refusals, deferred, pending, grant, willRun };
}

/** The refusals alone (kept for callers that only ask "may this ship"). */
export const policy = (entries, opts) => plan(entries, opts).refusals;

// ── backup ───────────────────────────────────────────────────────────────────
const sleepSync = (ms) => { if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const gcId = () => [`--project=${env.OPENWOP_DEPLOY_PROJECT ?? ''}`, ...(env.OPENWOP_DEPLOY_ACCOUNT ? [`--account=${env.OPENWOP_DEPLOY_ACCOUNT}`] : [])];

export function takeBackup({ sha }) {
  if (env.OPENWOP_MIGRATION_BACKUP_CMD) {
    // Contract: exit 0 and print the verified backup's id as the last stdout line.
    const r = spawnSync('bash', ['-c', env.OPENWOP_MIGRATION_BACKUP_CMD], { encoding: 'utf8', env: { ...env, MIGRATION_SHA: sha, MIGRATION_ROOT: ROOT }, timeout: Number(env.OPENWOP_MIGRATION_BACKUP_TIMEOUT_S ?? 1800) * 1000 });
    const id = (r.stdout ?? '').trim().split('\n').filter(Boolean).pop() ?? '';
    if (r.status !== 0 || !id) return { error: `backup hook exited ${r.status ?? r.signal}${r.stderr ? `: ${r.stderr.trim().split('\n').pop()}` : ''}${id ? '' : ' (printed no backup id)'}` };
    return { id, how: 'OPENWOP_MIGRATION_BACKUP_CMD' };
  }
  const inst = env.OPENWOP_DEPLOY_SQL_INSTANCE;
  if (!inst) return { error: 'no backup is configured: set OPENWOP_DEPLOY_SQL_INSTANCE in deploy.env (or OPENWOP_MIGRATION_BACKUP_CMD)' };
  const desc = `adr1169 pre-migration ${String(sha).slice(0, 12)} ${new Date().toISOString()}`;
  const c = spawnSync('gcloud', ['sql', 'backups', 'create', `--instance=${inst}`, `--description=${desc}`, ...gcId(), '--quiet'], { encoding: 'utf8', timeout: 3_600_000 });
  if (c.status !== 0) return { error: `gcloud sql backups create failed: ${(c.stderr ?? '').trim().split('\n').pop()}` };
  const deadline = Date.now() + Number(env.OPENWOP_MIGRATION_BACKUP_TIMEOUT_S ?? 1800) * 1000;
  const pollMs = Number(env.OPENWOP_MIGRATION_BACKUP_POLL_S ?? 15) * 1000;
  for (;;) {
    const l = spawnSync('gcloud', ['sql', 'backups', 'list', `--instance=${inst}`, '--limit=20', '--format=json', ...gcId()], { encoding: 'utf8', timeout: 120_000 });
    let items = [];
    try { items = JSON.parse(l.stdout || '[]'); } catch { /* re-poll */ }
    const mine = items.find((b) => b?.description === desc);
    if (mine?.status === 'SUCCESSFUL') return { id: String(mine.id), how: `gcloud sql backups (${inst})` };
    if (mine && /FAILED|DELETED|SKIPPED/.test(String(mine.status))) return { error: `backup ${mine.id} ended ${mine.status}` };
    if (Date.now() + pollMs > deadline) return { error: `backup not SUCCESSFUL within the timeout (last status: ${mine?.status ?? 'not listed'})` };
    sleepSync(pollMs);
  }
}

export function restoreCommand(backupId) {
  if (env.OPENWOP_MIGRATION_RESTORE_HINT) return env.OPENWOP_MIGRATION_RESTORE_HINT.replaceAll('{backup}', backupId);
  const inst = env.OPENWOP_DEPLOY_SQL_INSTANCE || '<instance>';
  return `gcloud sql backups restore ${backupId} --restore-instance=${inst} --backup-instance=${inst} --project=${env.OPENWOP_DEPLOY_PROJECT || '<project>'}`;
}

// ── rehearsal ────────────────────────────────────────────────────────────────
export function rehearse({ backupId, sha, contractGrant = 'all' }) {
  const cmd = env.OPENWOP_MIGRATION_REHEARSAL_CMD;
  if (!cmd) return Promise.resolve({ error: 'no rehearsal is configured (OPENWOP_MIGRATION_REHEARSAL_CMD) — no rehearsal, no migration' });
  const budgetS = Number(env.OPENWOP_MIGRATION_REHEARSAL_BUDGET_S ?? 900);
  const dir = mkdtempSync(join(tmpdir(), 'owp-rehearsal-'));
  const scratchFile = join(dir, 'scratch');
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', cmd], { stdio: ['ignore', 'inherit', 'inherit'], detached: true,
      // The rehearsal applies the SAME subset the boot will: the grant goes to the
      // hook as MIGRATION_CONTRACT_GRANT, and as OPENWOP_PG_CONTRACT_GRANT so a hook
      // that boots the real server stops where the new revision will.
      env: { ...env, MIGRATION_BACKUP_ID: backupId, MIGRATION_SHA: sha, MIGRATION_BUDGET_S: String(budgetS), MIGRATION_ROOT: ROOT, MIGRATION_SCRATCH_FILE: scratchFile,
        MIGRATION_CONTRACT_GRANT: String(contractGrant), OPENWOP_PG_CONTRACT_GRANT: String(contractGrant) } });
    let over = false;
    const timer = setTimeout(() => { over = true; try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }, 5000).unref(); }, budgetS * 1000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const seconds = Math.round((Date.now() - started) / 100) / 10;
      const scratch = existsSync(scratchFile) ? readFileSync(scratchFile, 'utf8').trim() : null;
      rmSync(dir, { recursive: true, force: true });
      if (over) resolve({ error: `rehearsal over its ${budgetS}s budget (killed)`, seconds, scratch });
      else if (code !== 0) resolve({ error: `rehearsal failed (exit ${code ?? signal})`, seconds, scratch });
      else resolve({ seconds, scratch });
    });
  });
}

// ── commands ─────────────────────────────────────────────────────────────────
function refuse(lines, { sha, base, publish = true }) {
  console.error('migration-guard: REFUSED — the deploy is held; no migration ran.');
  for (const l of lines) console.error(`  - ${l}`);
  if (publish) busPublish(fixRequest({ sha, prevCommit: base, reason: `migration guard: ${lines.join(' | ')}`.slice(0, 900), migration: null }));
  return 1;
}

export async function preflight({ base, head, sha, stateFile, baseGrant = '' }) {
  const write = (s) => { if (stateFile) writeFileSync(stateFile, JSON.stringify(s, null, 2)); };
  write({ ran: false });
  if (!base) return refuse(['the previous serving commit is unknown, so which migrations are new cannot be told'], { sha, base });
  let entries; let schemaBase; let schemaBasePending; let headLatest;
  try {
    const parsedBase = parseContractGrant(baseGrant);
    if (parsedBase.invalid) console.log(`  warn: the serving revision's OPENWOP_PG_CONTRACT_GRANT "${parsedBase.invalid}" is not a number or 'all' — its boot ran no contract, so it is read as 0`);
    ({ reached: schemaBase, pending: schemaBasePending } = pgBaseState({ base, baseGrant }));
    headLatest = Math.max(0, ...pgEntries(readAt(head, PG_FILE)).keys());
    entries = newEntries({ base, head, baseGrant });
  } catch (e) { return refuse([e.message], { sha, base }); }
  if (!entries.length) {
    console.log('  migrations none new since the serving commit');
    write({ ran: false, contractGrant: headLatest, schemaBase, schemaBasePending, pending: [] });
    return 0;
  }
  console.log(`▶ migration guard — ${entries.length} new migration(s) (ADR 1169 F6, ADR 1374)`);
  for (const e of entries) {
    console.log(`  ${e.family}:${e.version}  ${e.kind.toUpperCase()}  ${e.reasons.join(' · ')}`);
    for (const w of e.warnings) console.log(`      warn: ${w}`);
  }
  const p = plan(entries, { ledger: readLedger(ledgerPath(ROOT)), headLatest });
  if (p.refusals.length) return refuse(p.refusals, { sha, base });
  for (const x of p.pending) {
    console.log(`  deferred  ${x.id} — NOT run by this boot (${x.reason}).`);
  }
  if (p.pending.length) {
    const ran = p.willRun.filter((e) => e.family === 'postgres').map((e) => `postgres:${e.version}`);
    console.log(`            Every other new step still runs${ran.length ? ` (${ran.join(', ')})` : ''} (ADR 1374). The next deploy runs the deferred ones once granted; the code must tolerate them not having run.`);
  }
  console.log(`  grant     OPENWOP_PG_CONTRACT_GRANT=${p.grant} (contracts at postgres versions <= ${p.grant} may run)`);
  const base0 = { contractGrant: p.grant, schemaBase, schemaBasePending, deferred: p.deferred?.id ?? null, pending: p.pending.map((x) => x.id) };
  if (!p.willRun.length) {
    console.log('  migrations none will run (every new one is deferred) — no backup or rehearsal needed');
    write({ ran: false, ...base0 });
    return 0;
  }
  console.log(`  willRun   ${p.willRun.map((e) => `${e.family}:${e.version}`).join(', ')}`);
  const b = takeBackup({ sha });
  if (b.error) return refuse([`no verified backup, no migration: ${b.error}`], { sha, base });
  console.log(`  backup    ${b.id} SUCCESSFUL (${b.how})`);
  const r = await rehearse({ backupId: b.id, sha, contractGrant: p.grant });
  if (r.error) return refuse([`${r.error}${r.scratch ? `; scratch copy KEPT: ${r.scratch}` : ''}`], { sha, base });
  console.log(`  rehearsal OK in ${r.seconds}s (grant ${p.grant})`);
  write({ ran: true, ...base0, backupId: b.id, restoreCommand: restoreCommand(b.id), scratch: r.scratch ?? null, rehearsalS: r.seconds, migrations: p.willRun.map((e) => ({ id: `${e.family}:${e.version}`, kind: e.kind })) });
  return 0;
}

export function failed({ stateFile, sha, base, reason }) {
  let s = null;
  try { s = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* none */ }
  console.error(`migration-guard: production migration FAILED — ${reason}`);
  if (s?.scratch) console.error(`  The rehearsal copy is kept for the fixer: ${s.scratch}`);
  if (s?.restoreCommand) {
    console.error('  Restoring the backup over production LOSES EVERY WRITE SINCE IT WAS TAKEN. It is the user\'s call alone.');
    console.error('  If, and only if, the user decides to, the command is (NOT run):');
    console.error(`    ${s.restoreCommand}`);
  }
  busPublish(fixRequest({ sha, prevCommit: base, reason: `production migration failed: ${reason}`, migration: s?.ran ? s : null }));
  return 1;
}

if (isEntryModule(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = {};
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) { const v = rest[i + 1]; if (v === undefined || v.startsWith('--')) o[rest[i].slice(2)] = 'true'; else { o[rest[i].slice(2)] = v; i++; } }
  const val = (k) => (o[k] && o[k] !== 'true' ? o[k] : '');
  const run = async () => {
    switch (cmd) {
      case 'classify': {
        if (!o.all && !val('base')) { console.error('classify needs --base <commit> (or --all)'); return 2; }
        const entries = newEntries({ base: o.all ? null : val('base'), head: val('head') });
        if (o.json) console.log(JSON.stringify(entries, null, 2));
        else for (const e of entries) console.log(`${e.family}:${e.version}\t${e.kind}\t${e.reasons.join(' · ')}`);
        return 0;
      }
      case 'preflight': return preflight({ base: val('base'), head: val('head'), sha: val('sha'), stateFile: val('state-file'), baseGrant: val('base-grant') });
      case 'failed': return failed({ stateFile: val('state-file'), sha: val('sha'), base: val('base'), reason: val('reason') || 'unknown' });
      case 'restore-hint': console.log(restoreCommand(val('backup-id') || '<backup-id>')); return 0;
      default: console.error('usage: migration-guard.mjs classify|preflight|failed|restore-hint …  (see the header)'); return 2;
    }
  };
  run().then((c) => process.exit(c)).catch((e) => { console.error(`migration-guard: ${e.stack ?? e}`); process.exit(1); });
}
