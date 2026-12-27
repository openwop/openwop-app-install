#!/usr/bin/env node
/**
 * Upgrade planner + release-manifest validator (ADR 0052 §D2 / §D2a; gap-closure
 * plan section 01, S01-R2 / witness S01-T2).
 *
 * `releases.json` carries two DIFFERENT upgrade constraints, and before §D2a it
 * could only say one of them:
 *
 *   - `requiredStop` — you must INSTALL this version before going past it
 *     (a skip-version upgrade lands here first).
 *   - `rollingSafe` — whether the previous release's binary may keep running
 *     against this release's migrated schema. When false, every old instance
 *     stops before the first new one starts, and that holds even when an
 *     upgrade skips straight past this version, because its migrations still
 *     replay on boot.
 *
 * v0.2.0 is the case that forced the split: it renames an `invocation_log`
 * column, its notes said "stop the 0.1.0 binary first", and the manifest said
 * `requiredStop: false` with nowhere to record the rest.
 *
 *   node scripts/upgrade-plan.mjs <from> [<to>]   # <to> defaults to `latest`
 *   node scripts/upgrade-plan.mjs <from> <to> --json
 *   node scripts/upgrade-plan.mjs --check         # validate releases.json and releases.next.json only
 *   node scripts/upgrade-plan.mjs --fixture-set   # the releases upgrade fixtures must cover (ADR 1201 D8)
 *
 * Exit 0 = plan printed (or manifest valid); 1 = invalid manifest; 2 = a plan
 * that cannot be made (unknown version, or a downgrade: ADR 0052 §D3 says roll
 * back by restoring the pre-upgrade backup, never by running an older binary).
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './lib/entry-module.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string} v */
function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Compare two X.Y.Z versions. @returns {number} */
/**
 * ADR 1217 D6 (P8, WL-15) — the first version the "Upgrading from" notes rule
 * applies to. Notes already published (0.26.1 and older) are not rewritten.
 */
export const UPGRADING_NOTES_FROM = '0.26.2';

const nonEmpty = (v) => Array.isArray(v) && v.length > 0;
const squash = (t) => String(t).replace(/\s+/g, ' ').trim();

/**
 * ADR 1217 D6 — the `latest` release needs an "Upgrading from" block in its
 * CHANGELOG section when it has a required stop, is not rolling-safe, or has a
 * non-empty `breakingConfig`, `backfills`, `requiresBackfills` or
 * `operatorActions`. The block holds every conversion id and every
 * `operatorActions` sentence verbatim (whitespace may wrap). Returns problems.
 */
export function upgradingNotesProblems(manifest, changelog, { from = UPGRADING_NOTES_FROM } = {}) {
  const latest = manifest?.latest;
  const e = Array.isArray(manifest?.releases) ? manifest.releases.find((r) => r?.version === latest) : undefined;
  if (!e) return [`releases.json: latest ${latest} has no entry`];
  if (compareVersions(e.version, from) < 0) return [];
  const ids = [...(Array.isArray(e.backfills) ? e.backfills : []), ...(Array.isArray(e.requiresBackfills) ? e.requiresBackfills : [])];
  const actions = Array.isArray(e.operatorActions) ? e.operatorActions : [];
  const needs = e.requiredStop === true || e.rollingSafe === false || nonEmpty(e.breakingConfig) || ids.length > 0 || actions.length > 0;
  if (!needs) return [];
  const lines = String(changelog).split('\n');
  const esc = e.version.replace(/\./g, '\\.');
  const start = lines.findIndex((l) => new RegExp(`^## \\[${esc}\\]`).test(l));
  if (start === -1) return [`CHANGELOG.md: no "## [${e.version}]" section, and ${e.version} needs an "Upgrading from" block (ADR 1217 D6)`];
  let end = lines.findIndex((l, i) => i > start && /^## \[/.test(l));
  if (end === -1) end = lines.length;
  const b = lines.findIndex((l, i) => i > start && i < end && /^#### Upgrading from /.test(l));
  if (b === -1) return [`CHANGELOG.md [${e.version}]: no "#### Upgrading from" block, which this release needs (ADR 1217 D6)`];
  let bEnd = lines.findIndex((l, i) => i > b && i < end && /^#{2,4} /.test(l));
  if (bEnd === -1) bEnd = end;
  const block = squash(lines.slice(b, bEnd).join('\n'));
  const out = [];
  for (const id of ids) if (!block.includes(id)) out.push(`CHANGELOG.md [${e.version}] "Upgrading from": conversion id "${id}" is missing (ADR 1217 D6)`);
  for (const a of actions) if (!block.includes(squash(a))) out.push(`CHANGELOG.md [${e.version}] "Upgrading from": operatorActions sentence missing verbatim: "${squash(a).slice(0, 80)}…" (ADR 1217 D6)`);
  return out;
}

export function compareVersions(a, b) {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) throw new Error(`not an X.Y.Z version: ${!pa ? a : b}`);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** Notes that describe a non-rolling-safe release; a manifest that says this in
 *  prose while `rollingSafe` is true is the v0.2.0 contradiction. */
const ROLLING_UNSAFE_PROSE = /not rolling-safe|stop the [\d.]+ binary/i;

/**
 * ADR 1215 D9 — the two schema ladders move in step. SQLite's ends exactly
 * `LADDER_OFFSET` above Postgres's (it has been 2 since 0.2.0). A schema change
 * adds a step to BOTH ladders; where one backend needs nothing it adds a
 * commented no-op (SQLite 58 is the precedent). Checked for every release newer
 * than `LADDER_RULE_AFTER`, the last one cut before the rule existed. It counts
 * steps, not meaning: equivalence of the two stores is the contract suite's job.
 */
export const LADDER_OFFSET = 2;
export const LADDER_RULE_AFTER = '0.23.0';

/** @returns {string | null} the problem, or null when the ladders are in step. */
export function ladderProblem(sqlite, postgres) {
  if (!Number.isInteger(sqlite) || !Number.isInteger(postgres)) return null;
  if (sqlite - postgres === LADDER_OFFSET) return null;
  return `schema ladders out of step: sqlite ${sqlite} − postgres ${postgres} = ${sqlite - postgres}, must be ${LADDER_OFFSET} (ADR 1215 D9: add the step to both ladders, a commented no-op where one backend needs nothing)`;
}

/**
 * Validate the manifest. Returns the list of problems (empty = valid).
 * @param {any} manifest
 * @returns {string[]}
 */
export function validateReleases(manifest) {
  const errs = [];
  const rels = manifest?.releases;
  if (!Array.isArray(rels) || rels.length === 0) return ['`releases` must be a non-empty array'];
  rels.forEach((r, i) => {
    const at = `releases[${i}] (${r?.version ?? '?'})`;
    if (typeof r?.version !== 'string' || !parse(r.version)) errs.push(`${at}: version must be X.Y.Z`);
    if (typeof r?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) errs.push(`${at}: date must be YYYY-MM-DD`);
    if (typeof r?.requiredStop !== 'boolean') errs.push(`${at}: requiredStop must be boolean`);
    if (r?.requiredStop === true && !(typeof r.requiredStopReason === 'string' && r.requiredStopReason.trim())) errs.push(`${at}: a required stop needs requiredStopReason`);
    if (typeof r?.rollingSafe !== 'boolean') errs.push(`${at}: rollingSafe must be boolean (ADR 0052 §D2a)`);
    if (r?.rollingSafe === false && !(typeof r.rollingUnsafeReason === 'string' && r.rollingUnsafeReason.trim())) errs.push(`${at}: rollingSafe:false needs rollingUnsafeReason`);
    if (r?.rollingSafe === true && r.rollingUnsafeReason != null) errs.push(`${at}: rollingUnsafeReason is set but rollingSafe is true`);
    const sv = r?.schemaVersion;
    if (!Number.isInteger(sv?.sqlite) || !Number.isInteger(sv?.postgres)) errs.push(`${at}: schemaVersion.{sqlite,postgres} must be integers`);
    if (!Number.isInteger(r?.appMigrationVersion)) errs.push(`${at}: appMigrationVersion must be an integer`);
    if (!Array.isArray(r?.breakingConfig)) errs.push(`${at}: breakingConfig must be an array`);
    if (parse(r?.version ?? '') && compareVersions(r.version, LADDER_RULE_AFTER) > 0) {
      const ladder = ladderProblem(sv?.sqlite, sv?.postgres);
      if (ladder) errs.push(`${at}: ${ladder}`);
    }
    // ADR 1164 — optional. `backfills`: ids of the data conversions this release
    // STARTS (they finish in the background after boot). `operatorActions`:
    // things only the operator can do (apply a deploy-pack change, opt in to a
    // new default). `requiresBackfills`: conversions that must be DONE before
    // this release will boot; it then also has to follow a required stop, or an
    // install could skip straight past the release that runs them.
    for (const k of ['backfills', 'operatorActions', 'requiresBackfills']) {
      if (r?.[k] !== undefined && !(Array.isArray(r[k]) && r[k].every((x) => typeof x === 'string' && x.trim()))) errs.push(`${at}: ${k} must be an array of non-empty strings when present`);
    }
    // ADR 1201 D8 — optional. Set when the release changes HOW migrations run
    // (the runner, its lock, its stamps), not only what they do. Such a
    // release joins the upgrade fixture set.
    if (r?.migrationRunnerChange !== undefined && r.migrationRunnerChange !== null && !(typeof r.migrationRunnerChange === 'string' && r.migrationRunnerChange.trim())) {
      errs.push(`${at}: migrationRunnerChange must be a non-empty string or null when present`);
    }
    const prose = [...(Array.isArray(r?.breakingConfig) ? r.breakingConfig : []), r?.requiredStopReason ?? ''].join(' ');
    if (r?.rollingSafe === true && ROLLING_UNSAFE_PROSE.test(prose)) errs.push(`${at}: its notes say it is not rolling-safe, but rollingSafe is true`);
    const next = rels[i + 1];
    if (next && parse(r?.version ?? '') && parse(next.version ?? '')) {
      if (compareVersions(r.version, next.version) <= 0) errs.push(`${at}: releases must be strictly newest-first (${r.version} is not above ${next.version})`);
      if (r.date < next.date) errs.push(`${at}: date ${r.date} is before the older ${next.version}'s ${next.date}`);
      for (const k of ['sqlite', 'postgres']) {
        if (Number.isInteger(sv?.[k]) && Number.isInteger(next.schemaVersion?.[k]) && sv[k] < next.schemaVersion[k]) errs.push(`${at}: schemaVersion.${k} went backwards (${next.schemaVersion[k]} → ${sv[k]}); migrations are forward-only`);
      }
      if (Number.isInteger(r.appMigrationVersion) && Number.isInteger(next.appMigrationVersion) && r.appMigrationVersion < next.appMigrationVersion) errs.push(`${at}: appMigrationVersion went backwards`);
    }
  });
  // A release that REQUIRES a backfill must sit above a required stop that is at
  // or above the release that STARTS it. Otherwise `upgrade-plan` would let an
  // install jump from before the conversion straight to the release that removes
  // the old shape, and that release would refuse to boot.
  rels.forEach((r, i) => {
    for (const id of Array.isArray(r?.requiresBackfills) ? r.requiresBackfills : []) {
      const older = rels.slice(i + 1);
      const starter = older.findIndex((o) => Array.isArray(o?.backfills) && o.backfills.includes(id));
      if (starter === -1) { errs.push(`releases[${i}] (${r.version}): requiresBackfills names "${id}", which no earlier release starts`); continue; }
      const between = older.slice(0, starter + 1);
      if (!between.some((o) => o.requiredStop === true)) errs.push(`releases[${i}] (${r.version}): requires backfill "${id}" but no release between it and ${older[starter].version} is a required stop`);
    }
  });
  if (manifest.latest !== rels[0]?.version) errs.push(`latest (${manifest.latest}) must equal the newest release (${rels[0]?.version})`);
  errs.push(...retiredBackfillProblems(manifest));
  return errs;
}

/**
 * ADR 1235 E2 (MAN-W4-2) — a contract release deletes a finished conversion's
 * code, so its id stops being registered. It is listed in top-level
 * `retiredBackfills: [{ id, retiredIn, finishOn }]`, and:
 *   - some earlier release started it, and `finishOn` is the required stop it
 *     finishes on below `retiredIn` (`finishOnFor`), so any plan that crosses
 *     from below `finishOn` to `retiredIn` or above stops there;
 *   - `retiredIn` is above `finishOn`;
 *   - no release at or above `retiredIn` names it in `requiresBackfills`.
 * The two-way manifest test accepts a listed, unregistered id only when it is here.
 * @param {any} manifest
 * @returns {string[]}
 */
/** The versions the in-flight release can take: the next patch, minor or major after `latest`. */
function nextVersions(latest) {
  const v = parse(String(latest ?? ''));
  if (!v) return [];
  const [major, minor, patch] = v;
  return [`${major}.${minor}.${patch + 1}`, `${major}.${minor + 1}.0`, `${major + 1}.0.0`];
}

export function retiredBackfillProblems(manifest) {
  const retired = manifest?.retiredBackfills;
  if (retired === undefined) return [];
  if (!Array.isArray(retired)) return ['retiredBackfills must be an array when present'];
  const errs = [];
  const rels = Array.isArray(manifest.releases) ? manifest.releases : [];
  const oldestFirst = [...rels].filter((r) => parse(r?.version ?? '')).sort((a, b) => compareVersions(a.version, b.version));
  const seen = new Set();
  retired.forEach((x, i) => {
    const at = `retiredBackfills[${i}] (${x?.id ?? '?'})`;
    if (typeof x?.id !== 'string' || !x.id.trim()) { errs.push(`${at}: id must be a non-empty string`); return; }
    if (seen.has(x.id)) errs.push(`${at}: listed twice`);
    seen.add(x.id);
    if (typeof x.retiredIn !== 'string' || !parse(x.retiredIn)) { errs.push(`${at}: retiredIn must be X.Y.Z`); return; }
    // Grade (ADR 1235 E2): retiredIn names a release, published or the one in
    // flight (the next patch, minor or major after latest). A far-future
    // version would let the parity test accept dropping the code before any
    // release says so.
    if (!rels.some((r) => r?.version === x.retiredIn) && !nextVersions(manifest.latest).includes(x.retiredIn)) {
      errs.push(`${at}: retiredIn ${x.retiredIn} is neither a release in this manifest nor the next one after ${manifest.latest}`);
    }
    if (typeof x.finishOn !== 'string' || !parse(x.finishOn)) { errs.push(`${at}: finishOn must be X.Y.Z`); return; }
    const want = finishOnFor(oldestFirst, x.retiredIn, x.id);
    if (want === null) errs.push(`${at}: no required stop below ${x.retiredIn} at or above the release that starts it, so an upgrade could skip the conversion`);
    else if (want !== x.finishOn) errs.push(`${at}: finishOn ${x.finishOn} should be ${want} (finishOnFor)`);
    if (compareVersions(x.retiredIn, x.finishOn) <= 0) errs.push(`${at}: retiredIn ${x.retiredIn} must be above finishOn ${x.finishOn}`);
    for (const r of rels) {
      if (parse(r?.version ?? '') && compareVersions(r.version, x.retiredIn) >= 0 && Array.isArray(r.requiresBackfills) && r.requiresBackfills.includes(x.id)) {
        errs.push(`${at}: ${r.version} requires it, but it is retired in ${x.retiredIn}`);
      }
    }
  });
  return errs;
}

/**
 * Plan an upgrade. Throws a PlanError for an impossible request.
 * @param {any} manifest
 * @param {string} from
 * @param {string} [to]
 */
export function planUpgrade(manifest, from, to = manifest.latest) {
  const rels = [...manifest.releases].sort((a, b) => compareVersions(a.version, b.version));
  const byVersion = new Map(rels.map((r) => [r.version, r]));
  if (!byVersion.has(from)) throw new PlanError(`unknown source version ${from}; known: ${rels.map((r) => r.version).join(', ')}`);
  if (!byVersion.has(to)) throw new PlanError(`unknown target version ${to}`);
  const cmp = compareVersions(to, from);
  if (cmp < 0) throw new PlanError(`${from} → ${to} is a downgrade. Migrations are forward-only (ADR 0052 §D3): restore the backup taken before the upgrade and redeploy ${to}'s image instead.`);
  if (cmp === 0) return { from, to, steps: [] };

  const crossed = rels.filter((r) => compareVersions(r.version, from) > 0 && compareVersions(r.version, to) <= 0);
  // Each hop ends at a required stop or at the target.
  const steps = [];
  let start = from;
  let batch = [];
  for (const r of crossed) {
    batch.push(r);
    if (r.requiredStop || r.version === to) {
      const unsafe = batch.filter((b) => !b.rollingSafe);
      const startRel = byVersion.get(start);
      steps.push({
        from: start,
        to: r.version,
        requiredStop: r.version !== to,
        requiredStopReason: r.version !== to ? r.requiredStopReason : null,
        // The old binary must be fully stopped when ANY crossed release is not
        // rolling-safe, even one this hop skips: its migrations replay on boot.
        stopOldBinary: unsafe.length > 0,
        stopOldBinaryBecause: unsafe.map((b) => `${b.version}: ${b.rollingUnsafeReason}`),
        backupFirst: true,
        schema: {
          sqlite: [startRel.schemaVersion.sqlite, r.schemaVersion.sqlite],
          postgres: [startRel.schemaVersion.postgres, r.schemaVersion.postgres],
          app: [startRel.appMigrationVersion, r.appMigrationVersion],
        },
        operatorActions: batch.flatMap((b) => [...b.breakingConfig, ...(b.operatorActions ?? [])].map((c) => `${b.version}: ${c}`)),
        // ADR 1164 — data conversions that start during this hop and finish in
        // the background. At a required stop, wait for them before continuing.
        backfills: batch.flatMap((b) => (b.backfills ?? []).map((id) => `${b.version}: ${id}`)),
        // ADR 1215 D4 — conversions a release in this hop requires DONE before
        // it boots, and the required stop they finish on.
        requires: batch.flatMap((b) => (b.requiresBackfills ?? []).map((id) => ({ id, requiredBy: b.version, finishOn: finishOnFor(rels, b.version, id) }))),
        releaseNotes: batch.map((b) => b.notes).filter(Boolean),
      });
      start = r.version;
      batch = [];
    }
  }
  return { from, to, steps };
}

export class PlanError extends Error {}

/**
 * ADR 1215 D4 — the required stop on which `id` must finish before
 * `requiredBy` boots: the newest required stop at or above the nearest older
 * release that starts `id`, and below `requiredBy`. `null` when the manifest has
 * none (`validateReleases` refuses that manifest).
 * @param {any[]} rels releases, oldest first
 * @param {string} requiredBy
 * @param {string} id
 * @returns {string | null}
 */
export function finishOnFor(rels, requiredBy, id) {
  const older = rels.filter((r) => compareVersions(r.version, requiredBy) < 0);
  const starterIdx = older.map((r) => Array.isArray(r.backfills) && r.backfills.includes(id)).lastIndexOf(true);
  if (starterIdx === -1) return null;
  const stops = older.slice(starterIdx).filter((r) => r.requiredStop === true);
  return stops.at(-1)?.version ?? null;
}

/**
 * ADR 1201 D8 — the releases an upgrade fixture test must start from. The
 * promise is that every published release upgrades to the current one; these
 * are the ones that exercise a different path:
 *   - the oldest published release;
 *   - every release that changed how migrations run: not rolling-safe, a
 *     required stop, or a `migrationRunnerChange`;
 *   - the three newest.
 * Computed from the manifest, so the fixture plan cannot drift from it.
 * Oldest first, each with why it is in the set.
 *
 * The release being cut (`manifest.latest`) is never in the set (ADR 1215 D5
 * correction, 2026-12-16). A fixture is an upgrade STARTING point, and the newest
 * release is only the target: nothing upgrades from it yet. Its fixture is built
 * from its tag, so it cannot exist before the release merges; including it made
 * every cut red (v0.25.0, #6837). It joins at the next cut, from the tag that by
 * then exists, which is exactly when an upgrade from it first needs proving.
 * @param {any} manifest
 * @returns {{ version: string, reasons: string[] }[]}
 */
export function fixtureSet(manifest) {
  const rels = [...manifest.releases]
    .filter((r) => r.version !== manifest.latest)
    .sort((a, b) => compareVersions(a.version, b.version));
  /** @type {Map<string, string[]>} */
  const why = new Map();
  const add = (v, reason) => why.set(v, [...(why.get(v) ?? []), reason]);
  if (rels.length > 0) add(rels[0].version, 'oldest published release');
  for (const r of rels) {
    if (r.rollingSafe === false) add(r.version, 'not rolling-safe');
    if (r.requiredStop === true) add(r.version, 'required stop');
    if (typeof r.migrationRunnerChange === 'string' && r.migrationRunnerChange.trim()) add(r.version, `migration runner changed: ${r.migrationRunnerChange}`);
  }
  for (const r of rels.slice(-3)) add(r.version, 'one of the three newest');
  return rels.filter((r) => why.has(r.version)).map((r) => ({ version: r.version, reasons: why.get(r.version) ?? [] }));
}

/** @param {ReturnType<typeof planUpgrade>} plan */
export function formatPlan(plan) {
  if (plan.steps.length === 0) return `Already on ${plan.to}; nothing to do.`;
  const out = [`Upgrade ${plan.from} → ${plan.to}: ${plan.steps.length} step(s).`];
  plan.steps.forEach((s, i) => {
    let n = 0;
    const num = () => `  ${++n}.`;
    out.push('', `Step ${i + 1}: ${s.from} → ${s.to}${s.requiredStop ? `  (REQUIRED STOP: ${s.requiredStopReason})` : ''}`);
    out.push(`${num()} Back up the database (and object store) — rollback is a restore, not a downgrade.`);
    out.push(s.stopOldBinary
      ? `${num()} STOP every ${s.from} instance before starting ${s.to} — not rolling-safe:\n${s.stopOldBinaryBecause.map((b) => `       - ${b}`).join('\n')}`
      : `${num()} The schema permits ${s.from} instances during ${s.to} migrations; complete any configuration and data-transition prerequisites below before deploying.`);
    // Breaking configuration can be a boot prerequisite (ADR 0981 P3). Apply
    // it after any required old-binary stop and before starting the new binary.
    if (s.operatorActions.length) out.push(`${num()} Configure the upgrade before starting the new version:`, ...s.operatorActions.map((a) => `       - ${a}`));
    // ADR 1215 D4 — the new binary refuses to boot until these are done, and
    // the error names the same stop. One line per stop they finish on.
    const requires = s.requires ?? [];
    if (requires.length) {
      const byStop = new Map();
      for (const r of requires) byStop.set(r.finishOn, [...(byStop.get(r.finishOn) ?? []), r.id]);
      for (const [stop, ids] of byStop) {
        out.push(`${num()} Needs these conversions complete before it starts: ${ids.join(', ')}. They finish on ${stop ?? '(no required stop: the manifest is invalid)'}.`);
      }
    }
    out.push(`${num()} Start ${s.to}. Migrations replay on boot: sqlite ${s.schema.sqlite.join(' → ')}, postgres ${s.schema.postgres.join(' → ')}, app ${s.schema.app.join(' → ')}.`);
    out.push(`${num()} Check /readiness reports version ${s.to}.`);
    if (s.backfills.length) {
      out.push(`${num()} Data conversions start in the background and keep running until done:`, ...s.backfills.map((b) => `       - ${b}`));
      out.push(s.requiredStop
        ? '     WAIT here until the Data Health page (or `node scripts/doctor.mjs`) shows every one complete. The next step refuses to start otherwise.'
        : '     The app is fully usable while they run. Progress is on the Data Health page.');
    }
  });
  return out.join('\n');
}

export function readManifest(path = join(ROOT, 'releases.json')) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * ADR 1215 D3 — `releases.next.json` holds the manifest fields of the release
 * that has not been cut yet: `backfills`, `operatorActions`,
 * `requiresBackfills` and `migrationRunnerChange`. `after` names the newest
 * release when it was written. The release cut (`/cut-app-release` step 3)
 * copies the fields into the new entry and resets the fragment to
 * `after: <new version>` with empty lists, so a fragment whose `after` is not
 * `latest` is content a cut forgot to merge.
 */
export function readNextFragment(path = join(ROOT, 'releases.next.json')) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const NEXT_FIELDS = new Set(['_comment', 'after', 'backfills', 'operatorActions', 'requiresBackfills', 'migrationRunnerChange']);

/**
 * The entry the fragment would become: one minor above `latest`, schema and
 * app-migration versions carried from `latest` (the cut fills the real ones).
 * @param {any} manifest
 * @param {any} fragment
 */
export function previewNextRelease(manifest, fragment) {
  const top = manifest.releases.find((r) => r.version === manifest.latest) ?? manifest.releases[0];
  const [maj, min] = top.version.split('.').map(Number);
  const entry = {
    version: `${maj}.${min + 1}.0`, date: top.date, requiredStop: false, requiredStopReason: null,
    rollingSafe: true, rollingUnsafeReason: null, schemaVersion: { ...top.schemaVersion },
    appMigrationVersion: top.appMigrationVersion, breakingConfig: [], notes: '',
  };
  for (const k of ['backfills', 'operatorActions', 'requiresBackfills']) if (fragment?.[k] !== undefined) entry[k] = fragment[k];
  if (fragment?.migrationRunnerChange !== undefined) entry.migrationRunnerChange = fragment.migrationRunnerChange;
  return { ...manifest, latest: entry.version, releases: [entry, ...manifest.releases] };
}

/**
 * ADR 1215 D3 — did the cut carry the fragment into the release it became? The
 * fragment written after release A becomes the oldest release above A. Returns
 * one problem per `backfills` / `requiresBackfills` id the entry does not carry,
 * one when it has fewer `operatorActions` (prose may be reworded at the cut, so
 * only the count is compared), and one when a `migrationRunnerChange` was
 * dropped. Empty when no release is
 * above A yet (nothing was cut). A cut that resets the fragment in the same
 * commit hides the old one, so check-migration-integrity also runs this on the
 * fragment as it was before the change (`--before-fragment`, or origin/main's).
 * @param {any} manifest
 * @param {any} before the fragment as written before the cut
 * @returns {string[]}
 */
export function fragmentMergeProblems(manifest, before) {
  if (!before || typeof before.after !== 'string') return [];
  const entry = [...manifest.releases]
    .sort((a, b) => compareVersions(a.version, b.version))
    .find((r) => compareVersions(r.version, before.after) > 0);
  if (!entry) return [];
  const errs = [];
  // Ids are names: each must be carried as is.
  for (const k of ['backfills', 'requiresBackfills']) {
    for (const v of Array.isArray(before[k]) ? before[k] : []) {
      if (!(Array.isArray(entry[k]) && entry[k].includes(v))) {
        errs.push(`releases.json ${entry.version}: ${k} is missing ${JSON.stringify(v)} from releases.next.json (written after ${before.after}); the cut dropped it`);
      }
    }
  }
  // Prose may be reworded at the cut, so only its presence is checked.
  const had = Array.isArray(before.operatorActions) ? before.operatorActions.length : 0;
  const has = Array.isArray(entry.operatorActions) ? entry.operatorActions.length : 0;
  if (has < had) {
    errs.push(`releases.json ${entry.version}: ${has} operatorActions, but releases.next.json (written after ${before.after}) held ${had}; the cut dropped some`);
  }
  if (before.migrationRunnerChange != null && entry.migrationRunnerChange == null) {
    errs.push(`releases.json ${entry.version}: no migrationRunnerChange, but releases.next.json (written after ${before.after}) held one; the cut dropped it`);
  }
  return errs;
}

/**
 * Validate the fragment against the manifest. Returns the list of problems.
 * @param {any} manifest
 * @param {any} fragment
 * @returns {string[]}
 */
export function validateNextFragment(manifest, fragment) {
  if (!fragment || typeof fragment !== 'object' || Array.isArray(fragment)) return ['releases.next.json must be an object'];
  const errs = [];
  for (const k of Object.keys(fragment)) if (!NEXT_FIELDS.has(k)) errs.push(`releases.next.json: unknown field "${k}" (allowed: ${[...NEXT_FIELDS].join(', ')})`);
  if (fragment.after !== manifest.latest) {
    errs.push(`releases.next.json: written after ${fragment.after}, but the newest release is ${manifest.latest}. Copy its fields into the ${manifest.latest} entry of releases.json, then reset it to after: "${manifest.latest}" with empty lists (/cut-app-release step 3, ADR 1215 D3).`);
    errs.push(...fragmentMergeProblems(manifest, fragment));
    return errs;
  }
  for (const e of validateReleases(previewNextRelease(manifest, fragment))) if (e.startsWith('releases[0]')) errs.push(`releases.next.json: ${e.replace(/^releases\[0\] \([^)]*\): /, '')}`);
  return errs;
}

if (isEntryModule(import.meta.url)) {
  const args = process.argv.slice(2);
  const manifest = readManifest();
  const errs = validateReleases(manifest);
  if (errs.length) {
    console.error(`releases.json is invalid (ADR 0052 §D2a):\n${errs.map((e) => `  - ${e}`).join('\n')}`);
    process.exit(1);
  }
  if (args.includes('--fixture-set')) {
    const set = fixtureSet(manifest);
    console.log(args.includes('--json') ? JSON.stringify(set, null, 2) : set.map((f) => `${f.version.padEnd(8)} ${f.reasons.join('; ')}`).join('\n'));
    process.exit(0);
  }
  if (args.includes('--check')) {
    const nextErrs = validateNextFragment(manifest, readNextFragment());
    if (nextErrs.length) {
      console.error(`releases.next.json is invalid (ADR 1215 D3):\n${nextErrs.map((e) => `  - ${e}`).join('\n')}`);
      process.exit(1);
    }
    console.log(`releases.json OK (${manifest.releases.length} releases, latest ${manifest.latest}); releases.next.json OK.`);
    process.exit(0);
  }
  const [from, to] = args.filter((a) => !a.startsWith('--'));
  if (!from) {
    console.error('usage: node scripts/upgrade-plan.mjs <from> [<to>] [--json] | --check | --fixture-set [--json]');
    process.exit(2);
  }
  try {
    const plan = planUpgrade(manifest, from, to);
    console.log(args.includes('--json') ? JSON.stringify(plan, null, 2) : formatPlan(plan));
  } catch (e) {
    if (e instanceof PlanError) { console.error(e.message); process.exit(2); }
    throw e;
  }
}
