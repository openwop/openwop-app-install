/**
 * ADR 1241 Q5 (D7) — once a feature has shipped in a deployed build of a
 * distribution, its subject eraser and exporter keep shipping after the
 * distribution drops the feature.
 *
 * WHY. A DSAR reports an eraser `excluded` (success) when no module of its
 * feature is in the bundle (ADR 0586 D6 correction). That is honest for a
 * distribution that never shipped the feature: no store of it can exist. It is
 * NOT honest for one that shipped it and later dropped it, because the rows the
 * earlier build wrote are still in the database, and a DSAR would report success
 * while they remain.
 *
 * THE RECORD. `distributions/deployed/<name>.json`, committed beside the manifest
 * (a fork keeps its own beside its own manifest):
 *
 *   { "distribution": "<name>",
 *     "features": ["crm", "territories", …],      // every BACKEND feature id this
 *                                                 // distribution has composed in a
 *                                                 // build it deployed; append-only
 *     "log": [{ "recorded": "YYYY-MM-DD", "commit": "<sha>|null", "added": […] }] }
 *
 * It is a SUPERSET of what was deployed, never a subset: `generate()` refuses to
 * build a ledgered distribution whose composed backend set is not already in
 * `features`, and `deploy.sh` refuses to deploy a distribution that excludes
 * anything and has no ledger. So nothing reaches production unrecorded, and
 * recording happens in a reviewed commit (`gen-distribution --record <name>`),
 * not as an uncommitted side effect of a deploy.
 *
 * It lives in a SUBDIRECTORY on purpose: four tools treat every
 * `distributions/*.json` as a manifest (gen-distribution --check,
 * check-distribution-composition, check-feature-import-boundary,
 * check-bundle-budget), and a sibling `<name>.deployed.json` would be read as a
 * malformed manifest by each of them.
 *
 * Why not the existing deploy ledger (`scripts/lib/deploy-ledger.mjs`): it lives
 * in one clone's git common dir and records commits, not feature sets. The build
 * tool runs on any machine, in any fork's CI and in the Docker builder, and must
 * read the same history everywhere, so the record has to travel with the source.
 *
 * FAIL-CLOSED. An unreadable or malformed ledger throws. A ledger for a
 * `proofOnly` manifest throws (a proof is never deployed). A ledger that names a
 * feature no registry registers throws (the feature was deleted, and its eraser
 * with it, while a deployment may still hold its rows).
 *
 * RETENTION. For every ledger feature the distribution now excludes, each
 * subject eraser and exporter registered under its feature directory must keep
 * registering. The feature provides `features/<dir>/subjectData.ts` exporting
 * `registerSubjectData()`, whose relative-import closure inside the directory
 * reaches every file that registers one, without going through `feature.ts`
 * (routes and UI stay out). The generated registry imports and calls it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';

export const LEDGER_DIR = 'deployed';
const KEBAB = /^[a-z][a-z0-9-]*$/;

/** The ledger of the manifest at `manifestPath` (`<dir>/<name>.json` →
 *  `<dir>/deployed/<name>.json`). */
export function ledgerPathFor(manifestPath) {
  return join(dirname(manifestPath), LEDGER_DIR, manifestPath.split(sep).pop());
}

/** Parse and validate a ledger's TEXT. Throws on anything malformed. */
export function parseLedger(text, name, where = `${LEDGER_DIR}/${name}.json`) {
  let j;
  try { j = JSON.parse(text); } catch (e) {
    throw new Error(`distribution '${name}': shipped-feature ledger ${where} is unreadable (${e instanceof Error ? e.message : e}) — fail-closed (ADR 1241 Q5)`);
  }
  const bad = (why) => new Error(`distribution '${name}': shipped-feature ledger ${where} is invalid: ${why} — fail-closed (ADR 1241 Q5)`);
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw bad('not a JSON object');
  if (j.distribution !== name.split('/').pop()) throw bad(`"distribution" is ${JSON.stringify(j.distribution)}, expected "${name.split('/').pop()}"`);
  if (!Array.isArray(j.features) || j.features.some((f) => typeof f !== 'string' || !KEBAB.test(f))) throw bad('"features" must be an array of feature ids');
  if (new Set(j.features).size !== j.features.length) throw bad('"features" lists an id twice');
  if (!Array.isArray(j.log) || j.log.length === 0) throw bad('"log" must be a non-empty array (each entry records what it added)');
  const fromLog = new Set();
  for (const e of j.log) {
    if (!e || typeof e !== 'object' || typeof e.recorded !== 'string' || !Array.isArray(e.added)) throw bad('each "log" entry needs "recorded" and "added"');
    for (const f of e.added) fromLog.add(f);
  }
  const feats = new Set(j.features);
  const unlogged = j.features.filter((f) => !fromLog.has(f));
  const unlisted = [...fromLog].filter((f) => !feats.has(f));
  if (unlogged.length || unlisted.length) {
    throw bad(`"features" must equal the union of "log[].added" (an id was removed or added by hand): not logged [${unlogged.join(', ')}], logged but not listed [${unlisted.join(', ')}]`);
  }
  return { distribution: j.distribution, features: feats, log: j.log, raw: j };
}

/** The ledger for `name`, or null when the distribution has no deploy history.
 *  A file that exists but cannot be read or parsed THROWS. */
export function readLedger(manifestPath, name) {
  const p = ledgerPathFor(manifestPath);
  if (!existsSync(p)) return null;
  let text;
  try {
    if (!statSync(p).isFile()) throw new Error('not a file');
    text = readFileSync(p, 'utf8');
  } catch (e) {
    throw new Error(`distribution '${name}': shipped-feature ledger ${p} is unreadable (${e instanceof Error ? e.message : e}) — fail-closed (ADR 1241 Q5)`);
  }
  return parseLedger(text, name, p);
}

/** Ids the base revision's ledger listed that `head` no longer lists (the
 *  append-only rule). `baseText` null = no base ledger = nothing removed. */
export function ledgerRemovals(baseText, head, name) {
  if (baseText === null) return [];
  const base = parseLedger(baseText, name, `${LEDGER_DIR}/${name}.json at the base ref`);
  return [...base.features].filter((f) => !head.features.has(f)).sort();
}

/** The ledger text at `ref` (git), null when the file is absent there, or
 *  undefined when git cannot answer (no repo, unknown ref). */
export function ledgerTextAtRef(repoRoot, name, ref) {
  try {
    execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { stdio: 'ignore' });
  } catch { return undefined; }
  try {
    return execFileSync('git', ['-C', repoRoot, 'show', `${ref}:distributions/${LEDGER_DIR}/${name}.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
}

const REG_CALL = /\b(registerSubjectEraser|registerSubjectExporter|declareSubjectExportExempt)\(/;
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
const IMPORT_FROM = /(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;

function tsFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__tests__' || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...tsFiles(p));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}
function resolveRel(from, spec) {
  const p = resolve(dirname(from), spec);
  for (const c of [p, p.replace(/\.js$/, '.ts'), p.replace(/\.js$/, '.tsx'), `${p}.ts`, join(p, 'index.ts')]) {
    if (existsSync(c) && statSync(c).isFile() && /\.tsx?$/.test(c)) return c;
  }
  return null;
}

/** A value (non-type-only) relative import's specifier, per statement. */
const VALUE_IMPORT = /(?:^|[\n;])\s*(import|export)\s+(type\s+)?(?:[^'";]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;

/**
 * A routes module: what eraser-only retention must never ship (ADR 1241 Q5,
 * review of #6787). By name — `routes.ts`, `*Routes.ts`, anything under a
 * `routes/` directory, or `src/routes/**` — or by content: it imports the route
 * registry (`routes/registerAllRoutes`) or the feature route helper
 * (`features/featureRoute`) as a value.
 */
export function isRoutesModule(file) {
  const parts = file.split(sep);
  const base = parts[parts.length - 1];
  if (/^routes?\.tsx?$/i.test(base) || /Routes\.tsx?$/.test(base) || parts.slice(0, -1).includes('routes')) return true;
  const src = stripComments(readFileSync(file, 'utf8'));
  for (const m of src.matchAll(VALUE_IMPORT)) {
    if (m[2]) continue; // `import type` is erased: it ships nothing
    if (/(?:^|\/)routes\/registerAllRoutes(?:\.js)?$|(?:^|\/)featureRoute(?:\.js)?$/.test(m[3])) return true;
  }
  return false;
}

/** Files under `featureDir` that the module `entry` reaches through relative
 *  value imports that stay inside `featureDir` (feature.ts included, so a
 *  closure that reaches it is visible), plus every module outside the directory
 *  those files import directly (`outside`). */
export function closureInside(entry, featureDir) {
  const seen = new Set();
  const outside = new Set();
  const stack = [entry];
  const inside = (f) => f.startsWith(featureDir + sep);
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const src = stripComments(readFileSync(f, 'utf8'));
    for (const m of src.matchAll(VALUE_IMPORT)) {
      if (m[2]) continue;
      const t = resolveRel(f, m[3]);
      if (!t) continue;
      if (inside(t)) stack.push(t);
      else outside.add(t);
    }
  }
  return { files: seen, outside };
}

/**
 * What retaining `dir` requires: the files under `src/features/<dir>/` that
 * register an eraser, exporter or export exemption, and whether the
 * `subjectData.ts` entry reaches each of them. Returns
 * `{ dir, entry, registering: string[], unreached: string[], problems: string[] }`
 * (paths relative to the backend package). `registering` empty = the feature
 * owns no DSAR store, so there is nothing to retain.
 */
export function retentionPlan(pkgRoot, dir) {
  const featureDir = join(pkgRoot, 'src', 'features', dir);
  const rel = (f) => relative(pkgRoot, f).split(sep).join('/');
  const problems = [];
  if (!existsSync(featureDir) || !statSync(featureDir).isDirectory()) {
    return { dir, entry: null, registering: [], unreached: [], problems: [`features/${dir} is not a directory`] };
  }
  const registering = tsFiles(featureDir).filter((f) => REG_CALL.test(stripComments(readFileSync(f, 'utf8')))).sort();
  if (registering.length === 0) return { dir, entry: null, registering: [], unreached: [], problems };
  const entry = join(featureDir, 'subjectData.ts');
  if (!existsSync(entry)) {
    problems.push(`features/${dir}/subjectData.ts is missing (it must export registerSubjectData(), registering the feature's erasers + exporters without its routes or UI)`);
    return { dir, entry: null, registering: registering.map(rel), unreached: registering.map(rel), problems };
  }
  const entrySrc = stripComments(readFileSync(entry, 'utf8'));
  if (!/export\s+(?:async\s+)?function\s+registerSubjectData\s*\(|export\s*\{[^}]*\bas\s+registerSubjectData\b[^}]*\}|export\s+const\s+registerSubjectData\b/.test(entrySrc)) {
    problems.push(`features/${dir}/subjectData.ts does not export registerSubjectData`);
  }
  const reach = closureInside(entry, featureDir);
  const unreached = registering.filter((f) => !reach.files.has(f));
  for (const f of unreached) {
    problems.push(`${rel(f)} registers a subject eraser/exporter but features/${dir}/subjectData.ts does not reach it${f === join(featureDir, 'feature.ts') ? ' (move the registration out of feature.ts into a module subjectData.ts imports)' : ''}`);
  }
  // Eraser-only means eraser-only: the closure must not ship the feature itself
  // (its feature.ts) or any routes module, in or out of the directory.
  const featureTs = join(featureDir, 'feature.ts');
  if (reach.files.has(featureTs)) {
    problems.push(`features/${dir}/subjectData.ts reaches ${rel(featureTs)}, which would ship the feature (routes, toggle, UI hooks) — import only the eraser/exporter modules`);
  }
  for (const f of [...reach.files, ...reach.outside].filter((x) => x !== featureTs && isRoutesModule(x)).sort()) {
    problems.push(`features/${dir}/subjectData.ts reaches routes module ${rel(f)} — eraser-only retention must not ship routes`);
  }
  return { dir, entry: rel(entry), registering: registering.map(rel), unreached: unreached.map(rel), problems };
}
