#!/usr/bin/env node
/**
 * gen-distribution (ADR 0366 Phase 1) — generate per-distribution registry
 * modules so excluded first-party features TREE-SHAKE out of both artifacts.
 *
 * Mechanism (the architect-gate ruling): a runtime filter cannot drop code —
 * only the registry module's STATIC imports can. This script reads the
 * distribution manifest (`distributions/<name>.json`, named by
 * OPENWOP_DISTRIBUTION), filters the two canonical registry files by the
 * `<kebab-id>` → `<camelId>Feature` convention, and writes gitignored
 * `*.distribution.ts` siblings the build ALIASES in (P1b wires the aliases;
 * default = no generation, checked-in registries used byte-identically).
 *
 * Gates (all fail the build loudly — never a silent partial exclusion):
 *  - every excluded id must resolve in at least one registry (convention
 *    drift or a typo is an error, not a no-op);
 *  - the ADR 0194 dependsOn closure must hold: excluding a feature that an
 *    INCLUDED feature hard-depends on fails with the dependent list;
 *  - the ADR 1106 D4 import closure must hold: code that stays in the build may
 *    import an excluded feature's package only at a site listed in
 *    `scripts/distribution-import-closure.allowlist.json`
 *    (`scripts/lib/distribution-import-closure.mjs` says how edges are read);
 *  - `--check` mode validates every manifest without writing (the CI gate), and
 *    checks that today's tree yields exactly that allowlist;
 *  - `--check` also holds core to its reachability (ADR 1241 D6, decision U1;
 *    `scripts/lib/core-reachability.mjs`): the non-core packages a core-only
 *    build compiles, and the core ids no boot entry reaches, must each equal
 *    their list in `scripts/core-reachability.ledger.json`, shrink-only;
 *  - ADR 1241 Q18 (core-shrink G5): a fork's `bundles.json` core must equal the
 *    core of the upstream release it synced (`distributions/upstream-core.json`,
 *    stamped by the white-label bundle), and the fork's own additions live only
 *    in `distributions/core-delta.json`. Effective core = upstream core + delta.
 *    In a fork (`scripts/lib/fork-signal.mjs`) a missing or edited stamp fails,
 *    and core must equal the core at the commit the fork's pin records.
 *  - ADR 0630 P3 / ADR 1241 G4 — the steward-only mark: `bundles.json`
 *    `stewardOnly` names features that are the steward's own (QA surfaces). No
 *    adopter build may ship one: every manifest except `default` must exclude
 *    each non-core steward-only id, none may be sold, and one still in core
 *    carries an `inCore` reason (the exact tier-gate backlog).
 *  - ADR 1241 G4 fork overlay (2026-12-20): a FORK's `default` excludes the
 *    steward-only ids its adopter lists in `distributions/adopter/default-exclude.json`
 *    (adopter-owned, never written upstream), so upstream's `default.json` stays
 *    `exclude: []` and generates nothing upstream. A `proofOnly` manifest (an
 *    upstream proof: slim-proof, no-sales, a test's temp manifest) leaves adopter
 *    code out of BOTH closures; an adopter's own manifest keeps both.
 */
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryModule } from './lib/entry-module.mjs';
import {
  scanTree, declaredDependency, loadImportClosureAllowlist, checkImportClosure,
  checkImportClosureInventory, ceilingHistoryPrefixErrors, formatViolations,
} from './lib/distribution-import-closure.mjs';
import {
  analyzeCoreReachability, loadCoreReachabilityLedger, checkCoreReachability, summarize, bootReachableIds, entryReachableIds,
} from './lib/core-reachability.mjs';
// ADR 1031 — the adopter seam's backend scanner lives inside the backend package
// (the Docker build copies only that subtree); the root tooling reuses it.
import { forkSignal, upstreamPins, DEFAULT_EXCLUDE_OVERLAY } from './lib/fork-signal.mjs';
import { verifyStamp, showAt, STAMP_PATH } from './lib/stamp-upstream-core.mjs';
import { adopterDependsOn } from '../backend/typescript/scripts/gen-adopter-features.mjs';
// ADR 1241 Q5 — a shipped feature's eraser + exporter keep shipping after it is dropped.
import { ledgerPathFor, ledgerRemovals, ledgerTextAtRef, parseLedger, readLedger, retentionPlan } from './lib/shipped-ledger.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BE_REGISTRY = join(ROOT, 'backend/typescript/src/features/index.ts');
const FE_REGISTRY = join(ROOT, 'frontend/react/src/features/registry.ts');
// Core-shrink S8 — the dashboard tile registry, filtered the same way (`<camelId>DashboardTiles`).
const FE_TILE_REGISTRY = join(ROOT, 'frontend/react/src/features/dashboardTiles.registry.ts');
const BE_FEATURES_DIR = join(ROOT, 'backend/typescript/src/features');
const BE_PKG = join(ROOT, 'backend/typescript');
const FE_ADOPTER_FEATURES_DIR = join(ROOT, 'frontend/react/src/adopter/features');
const IMPORT_CLOSURE_ALLOWLIST = join(ROOT, 'scripts', 'distribution-import-closure.allowlist.json');
// ADR 1241 Q18 (core-shrink G5): a fork carries only a DELTA over upstream core.
// `core-delta.json` is adopter-owned (never tracked upstream); `upstream-core.json`
// is stamped into the white-label bundle by build-whitelabel-zip.sh (never
// tracked upstream either), so a fork holds upstream's core as released.
const CORE_DELTA = join(ROOT, 'distributions', 'core-delta.json');
const UPSTREAM_CORE = join(ROOT, 'distributions', 'upstream-core.json');
const STEWARD_INCORE_LEDGER = join(ROOT, 'scripts', 'steward-only-incore.ledger.json');
// ADR 1241 G4 fork overlay — adopter-owned, never tracked upstream (see fork-signal.mjs).
const FORK_DEFAULT_EXCLUDE = join(ROOT, DEFAULT_EXCLUDE_OVERLAY);
const CORE_REACHABILITY_LEDGER = join(ROOT, 'scripts', 'core-reachability.ledger.json');

/**
 * ADR 1031 — feature ids an ADOPTER repo registers from `src/adopter/features/<id>/`
 * (backend `feature.ts`, frontend `routes.tsx`). Empty in openwop-app itself.
 * Adopter features are NOT in either canonical registry's static imports, so a
 * manifest cannot exclude them: they ship in every build of the adopter's repo,
 * which is what the adopter wrote them for. They DO take part in the dependsOn
 * closure (an adopter feature that hard-depends on an excluded feature is a
 * closure violation like any other).
 */
export function adopterFeatureIds() {
  const ids = new Set(Object.keys(adopterDependsOn(BE_PKG)));
  if (existsSync(FE_ADOPTER_FEATURES_DIR)) {
    for (const e of readdirSync(FE_ADOPTER_FEATURES_DIR, { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(join(FE_ADOPTER_FEATURES_DIR, e.name, 'routes.tsx'))) ids.add(e.name);
    }
  }
  return ids;
}

/** ADR 1031 — closure violations contributed by adopter features (always included):
 *  each `edges[id]` dep that `excluded` drops. Pure, for the unit test. */
export function adopterClosureViolations(excluded, edges = adopterDependsOn(BE_PKG)) {
  const out = [];
  for (const [id, deps] of Object.entries(edges)) {
    for (const dep of deps) {
      if (excluded.has(dep)) out.push(`adopter feature '${id}' (always included) hard-depends on '${dep}' (excluded)`);
    }
  }
  return out;
}

const camel = (kebab) => kebab.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase());
const varName = (id) => `${camel(id)}Feature`;

function loadBundles() {
  const p = join(ROOT, 'distributions', 'bundles.json');
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : { bundles: {} };
}

const kebab = (camelId) => camelId.replace(/([A-Z])/g, (c) => `-${c.toLowerCase()}`);

/** `{ id, source }` for every `import { <camelId>Feature } from '<path>'` in a
 *  registry — the id by the `<camelId>Feature` convention (reversed), the source
 *  file resolved from the import path (`.js` → `.ts`/`.tsx`). The SOURCE is what
 *  lets the always-on rule see a FILE-based feature (`features/x.ts`) as well as
 *  a directory one (core-audit M10). */
function registryEntries(file) {
  const out = [];
  for (const m of readFileSync(file, 'utf8').matchAll(/import \{ (\w+)Feature \} from '([^']+)'/g)) {
    const base = join(dirname(file), m[2]).replace(/\.js$/, '');
    const source = [`${base}.ts`, `${base}.tsx`].find((p) => existsSync(p));
    out.push({ id: kebab(m[1]), name: `${m[1]}Feature`, source });
  }
  return out;
}

/** The source text the always-on rule reads for `name`. Normally the registry
 *  module itself, whole, as before. An adopter's registry module may instead only
 *  re-export its feature (`export { fooFeature } from '../entry.js'`; Book AI's
 *  `bookai/writing/entry.ts`), which names no toggle, so the rule called a gated
 *  page always-on and reddened every Book AI gate (bookai#421). That one hop is
 *  followed, and only the target's `export const fooFeature` declaration is read:
 *  a sibling feature's toggle in the same file must not gate this one. */
export function featureDefinitionSource(source, name) {
  const src = readFileSync(source, 'utf8');
  const own = (text) => {
    const at = text.search(new RegExp(`export const ${name}\\b`));
    if (at < 0) return null;
    const next = text.slice(at + 1).search(/\nexport /);
    return next < 0 ? text.slice(at) : text.slice(at, at + 1 + next);
  };
  if (own(src) !== null) return src;
  const re = new RegExp(`export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*from\\s*'([^']+)'`).exec(src);
  if (!re) return src;
  const base = join(dirname(source), re[1]).replace(/\.js$/, '');
  const target = [`${base}.ts`, `${base}.tsx`].find((p) => existsSync(p));
  return (target && own(readFileSync(target, 'utf8'))) ?? src;
}

/** Every feature id registered in either canonical registry (via the
 *  `<camelId>Feature` convention, reversed). */
function registeredFeatureIds() {
  const ids = new Set();
  for (const file of [BE_REGISTRY, FE_REGISTRY]) {
    for (const e of registryEntries(file)) ids.add(e.id);
  }
  return ids;
}

/** Every non-test `.ts` file under `dir`. */
function tsFilesUnder(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__tests__' || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...tsFilesUnder(p));
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

/** The `[...]` text that follows `key: [` in `src`, bracket-matched (one level
 *  of nested `[]` inside a ToggleConfig — e.g. `variants` — must not end it). */
function bracketBody(src, key) {
  const at = src.search(new RegExp(`\\b${key}\\s*:\\s*\\[`));
  if (at < 0) return '';
  let i = src.indexOf('[', at);
  const start = i + 1;
  for (let depth = 0; i < src.length; i++) {
    if (src[i] === '[') depth++;
    else if (src[i] === ']' && --depth === 0) return src.slice(start, i);
  }
  return '';
}

/**
 * ADR 0820 §1 alternative (b) / §4 "check needed" — the TOGGLE catalog, read from
 * source: toggle id → the backend feature directory that registers it. Three
 * declaration shapes count, mirroring what `registerBackendFeatures` registers at
 * boot: a primary `toggleDefault: { id }`, an `extraToggleDefaults: [{ id }, …]`
 * entry, and an imperative `registerToggleDefault({ id: '…' })` anywhere in the
 * feature's directory (cms, commerce, app-builder). String-literal ids only — a
 * constant id (strategy's approval gate) is invisible here, which only means such
 * a toggle cannot be named in a bundle until it is spelled literally.
 */
export function toggleCatalog() {
  const parentOf = new Map();
  for (const dir of readdirSync(BE_FEATURES_DIR, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const root = join(BE_FEATURES_DIR, dir.name);
    for (const f of tsFilesUnder(root)) {
      const src = readFileSync(f, 'utf8');
      const ids = [];
      for (const m of src.matchAll(/registerToggleDefault\(\{\s*id:\s*'([^']+)'/g)) ids.push(m[1]);
      if (f === join(root, 'feature.ts')) {
        const primary = /\btoggleDefault\s*:\s*\{[^}]*?\bid:\s*'([^']+)'/.exec(src);
        if (primary) ids.push(primary[1]);
        for (const m of bracketBody(src, 'extraToggleDefaults').matchAll(/\bid:\s*'([^']+)'/g)) ids.push(m[1]);
      }
      for (const id of ids) if (!parentOf.has(id)) parentOf.set(id, dir.name);
    }
  }
  return parentOf;
}

/** Sub-toggle ids (ADR 0820 §4): a registered TOGGLE id that is not itself a
 *  registered FEATURE id — `code-export` (app-builder), `service-desk.widget`
 *  (service-desk). Maps id → its parent feature. A sub-toggle is a valid bundle
 *  member: it strips NOTHING on its own (it lives inside its parent package), so
 *  it only ever changes what the paywall gates, never what a build contains. */
export function subToggleParents(registered = registeredFeatureIds()) {
  const out = new Map();
  for (const [id, parent] of toggleCatalog()) if (!registered.has(id)) out.set(id, parent);
  return out;
}

const manifestPath = (name) => join(ROOT, 'distributions', `${name}.json`);

/** `distributions/*.json` files that are data, not distribution manifests: the
 *  bundle catalog, and the two ADR 1241 Q18 core-sync files a FORK carries (the
 *  release stamp the white-label zip writes, and the adopter's core delta). */
const NON_MANIFEST_FILES = new Set(['bundles.json', 'upstream-core.json', 'core-delta.json']);

/** The committed distribution manifests every `--check`-style walk generates:
 *  `distributions/*.json` minus the non-manifest data files and the `__test*`
 *  fixtures. Before 2026-12-20 each walk filtered only bundles.json, so a fork's
 *  `upstream-core.json` was read as a manifest and every walk threw on it. */
export function committedManifestNames(root = ROOT) {
  return readdirSync(join(root, 'distributions'))
    .filter((f) => f.endsWith('.json') && !f.startsWith('__test') && !NON_MANIFEST_FILES.has(f))
    .map((f) => f.replace(/\.json$/, ''))
    .sort();
}

/**
 * ADR 1241 G4 fork overlay (2026-12-20) — the steward-only ids a FORK's `default`
 * excludes: `{ exclude: { <id>: <why> } }` in `distributions/adopter/default-exclude.json`,
 * or null when the file is absent (upstream always; a fork that ships no
 * steward-only feature). G4 made a fork's `default` non-exempt, and the only fix
 * open to the fork was editing upstream's `default.json`, which upstream pins as
 * `exclude: []` ("default generates nothing"). The overlay lives at a path upstream
 * never writes, so a sync neither overwrites it nor carries it to other forks.
 * Only STEWARD-ONLY ids: any other slimming is the adopter's own manifest's job,
 * so the overlay cannot quietly turn `default` into a second product build.
 * Throws on a malformed file (fail-closed, like `loadCoreDelta`).
 */
export function loadForkDefaultExcludes(path = FORK_DEFAULT_EXCLUDE, catalog = loadBundles()) {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const extra = Object.keys(parsed).filter((k) => k !== '$doc' && k !== 'exclude');
  if (extra.length > 0) throw new Error(`${path}: unknown key(s) ${extra.join(', ')} — the fork overlay only lists \`exclude: { <id>: <why> }\` for the fork's default build (ADR 1241 G4)`);
  if (!parsed.exclude || typeof parsed.exclude !== 'object' || Array.isArray(parsed.exclude)) throw new Error(`${path}: \`exclude\` must be an object { <id>: <why> }`);
  const steward = catalog.stewardOnly ?? {};
  const core = new Set(catalog.core ?? []);
  const errors = [];
  for (const [id, why] of Object.entries(parsed.exclude)) {
    if (typeof why !== 'string' || why.trim() === '') errors.push(`'${id}' has no reason`);
    if (!Object.hasOwn(steward, id)) errors.push(`'${id}' is not steward-only (distributions/bundles.json stewardOnly): the overlay drops only the steward's own features from a fork's default; slim a product build in the adopter's own manifest`);
    // #7146 review: a core id is never excludable (upstream code imports core
    // unguarded); one still in core (`inCore`) is the tier gate's backlog, not the fork's.
    else if (core.has(id) || steward[id]?.inCore !== undefined) errors.push(`'${id}' is steward-only but still in core (stewardOnly['${id}'].inCore): core is never excludable, so the overlay cannot drop it`);
  }
  if (errors.length > 0) throw new Error(`${path} (ADR 1241 G4 fork overlay):\n  ${errors.join('\n  ')}`);
  return { exclude: parsed.exclude };
}

/**
 * ADR 0630 P3 / ADR 1241 G4 — `bundles.json` `stewardOnly`:
 * `{ <id>: { why, inCore? } }`. Errors (pure, for the unit test):
 *  - an id that is not registered, or has no `why`;
 *  - the TIER GATE: a steward-only id in core without an `inCore` reason (the
 *    backlog: it is core today and a wave moves it out), or an `inCore` reason on
 *    an id that is no longer core (stale: the list is exact);
 *  - a steward-only id in a sellable bundle (an adopter could buy it);
 *  - when `inCoreBacklog` is given (`scripts/steward-only-incore.ledger.json`,
 *    #6779 review): the ids carrying `inCore` must be EXACTLY that list, so a new
 *    steward-only id cannot be added already excepted.
 */
export function checkStewardOnly({ stewardOnly = {}, core, bundles = {}, registered, inCoreBacklog }) {
  const errors = [];
  const coreSet = new Set(core);
  if (inCoreBacklog !== undefined) {
    const backlog = new Set(inCoreBacklog);
    const marked = Object.entries(stewardOnly).filter(([, m]) => m?.inCore !== undefined).map(([id]) => id);
    for (const id of marked) {
      if (!backlog.has(id)) errors.push(`stewardOnly['${id}'].inCore is not in scripts/steward-only-incore.ledger.json: a steward-only id may not be added already excepted from the tier gate (the backlog is exact and shrink-only)`);
    }
    for (const id of backlog) {
      if (!marked.includes(id)) errors.push(`scripts/steward-only-incore.ledger.json lists '${id}', which carries no stewardOnly inCore: remove it and append a lower ceiling record`);
    }
  }
  for (const [id, mark] of Object.entries(stewardOnly)) {
    if (!registered.has(id)) errors.push(`stewardOnly names unregistered feature '${id}'`);
    if (typeof mark?.why !== 'string' || mark.why.trim() === '') errors.push(`stewardOnly '${id}' has no why`);
    const inCore = typeof mark?.inCore === 'string' && mark.inCore.trim() !== '';
    if (coreSet.has(id) && !inCore) {
      errors.push(`steward-only '${id}' is in core, which every adopter build ships (ADR 0630 P3 tier gate). Move it out of core, or record the plan as stewardOnly['${id}'].inCore`);
    } else if (!coreSet.has(id) && mark?.inCore !== undefined) {
      errors.push(`stewardOnly['${id}'].inCore is stale: '${id}' is no longer core, so drop inCore (the backlog is exact)`);
    }
    for (const [name, def] of Object.entries(bundles)) {
      if ((def.features ?? []).includes(id) && def.sellable !== false) errors.push(`steward-only '${id}' is in sellable bundle '${name}': an adopter could buy the steward's own surface`);
    }
  }
  return errors;
}

/** ADR 0630 P3 / ADR 1241 G4 — the steward-only ids a manifest would ship.
 *  Every manifest must exclude each steward-only id that is excludable (not core;
 *  one in core is the tier gate's backlog, reported there). The one exemption is
 *  `default` IN OPENWOP-APP: that is the steward's own full build.
 *  CORRECTED 2026-12-11 (#6779 review): in a FORK (`fork: true`, from
 *  `scripts/lib/fork-signal.mjs`) `default` is the fallback build of an adopter
 *  with no manifest of its own, and the white-label zip ships it, so it is NOT
 *  exempt there. Pure. */
export function stewardOnlyShipped({ name, excluded, stewardOnly = {}, core, fork = false }) {
  if (name === 'default' && !fork) return [];
  const coreSet = new Set(core);
  return Object.keys(stewardOnly).filter((id) => !coreSet.has(id) && !excluded.has(id)).sort();
}

/**
 * ADR 0630 P3 / ADR 1241 G4 — the exact, shrink-only list of steward-only ids
 * allowed to stay in core (`inCore`) for now: `{ ceilingHistory, ids }`. Its size
 * must equal the last ceiling record, and the records on origin/main must survive
 * as a prefix (the #6704 allowlist rule). Returns { ids, errors }.
 */
export function loadStewardInCoreLedger(path = STEWARD_INCORE_LEDGER) {
  if (!existsSync(path)) return { ids: [], errors: [`${path} is missing: the steward-only inCore backlog must be recorded`] };
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const errors = [];
  const ids = Array.isArray(parsed.ids) ? parsed.ids : [];
  const hist = Array.isArray(parsed.ceilingHistory) ? parsed.ceilingHistory : [];
  if (hist.length === 0) errors.push(`${path}: ceilingHistory is empty`);
  for (const c of hist) {
    if (typeof c?.date !== 'string' || !Number.isInteger(c?.count) || typeof c?.why !== 'string' || c.why.trim() === '') errors.push(`${path}: ceilingHistory record ${JSON.stringify(c)} needs a date, an integer count and a why`);
  }
  const last = hist[hist.length - 1];
  if (last !== undefined && ids.length !== last.count) errors.push(`${path} lists ${ids.length} id(s) but its last ceiling record says ${last.count}: append a lower record (shrink-only)`);
  // TRUE shrink-only (#6779 review): no record may raise the ceiling. Matching
  // the last record alone let a PR append { count: 2 } with a new inCore id.
  for (let i = 1; i < hist.length; i++) {
    if (Number.isInteger(hist[i]?.count) && Number.isInteger(hist[i - 1]?.count) && hist[i].count > hist[i - 1].count) {
      errors.push(`${path}: ceilingHistory record ${i} raises the ceiling from ${hist[i - 1].count} to ${hist[i].count}. The steward-only inCore backlog only shrinks: move the feature out of core instead of excepting it`);
    }
  }
  const base = baseBranchAllowlist(path);
  if (base.json !== undefined) errors.push(...ceilingHistoryPrefixErrors(base.json, hist).map((e) => `${path}: ${e}`));
  return { ids, errors };
}

/**
 * ADR 1241 Q18 — the adopter's core delta: `{ add: { <id>: <why> } }`, or null
 * when the file is absent (upstream, and every fork that adds nothing). Only
 * ADDITIONS: upstream code imports core features unguarded, so a fork that
 * removed one would ship code calling into an absent package.
 */
export function loadCoreDelta(path = CORE_DELTA) {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const allowed = new Set(['$doc', 'add']);
  const extra = Object.keys(parsed).filter((k) => !allowed.has(k));
  if (extra.length > 0) {
    throw new Error(`${path}: unknown key(s) ${extra.join(', ')} — a core delta only ADDS ids (\`add: { <id>: <why> }\`); removing upstream core is not a fork's call (ADR 1241 Q18)`);
  }
  if (!parsed.add || typeof parsed.add !== 'object' || Array.isArray(parsed.add)) throw new Error(`${path}: \`add\` must be an object { <id>: <why> }`);
  return { add: parsed.add };
}

/** Core as a build sees it: upstream `bundles.json` core plus the adopter delta. */
function effectiveCore(catalog, coreDeltaPath = CORE_DELTA) {
  const core = new Set(catalog.core ?? []);
  for (const id of Object.keys(loadCoreDelta(coreDeltaPath)?.add ?? {})) core.add(id);
  return core;
}

/** `+id` for ids only in `mine`, `-id` for ids only in `theirs`, sorted. */
function coreDiff(mine, theirs) {
  const a = new Set(mine);
  const b = new Set(theirs);
  return [...[...a].filter((f) => !b.has(f)).map((f) => `+${f}`), ...[...b].filter((f) => !a.has(f)).map((f) => `-${f}`)].sort();
}

/**
 * ADR 1241 Q18 (core-shrink G5) — the adopter delta, pure. Errors when a delta id
 * has no reason, is not registered, is already core, sits in a bundle (a feature
 * belongs to exactly one place), or hard-depends on a feature outside the
 * effective core (core must stay dependsOn-closed).
 */
export function checkCoreSync({ core, delta, registered, bundled, dependsOn = {} }) {
  const errors = [];
  const effective = new Set([...core, ...Object.keys(delta?.add ?? {})]);
  for (const [id, why] of Object.entries(delta?.add ?? {})) {
    if (typeof why !== 'string' || why.trim() === '') errors.push(`core-delta adds '${id}' with no reason`);
    if (!registered.has(id)) errors.push(`core-delta adds '${id}', which is not a registered feature`);
    if (core.includes(id)) errors.push(`core-delta adds '${id}', which is already upstream core: drop it from the delta`);
    if (bundled.has(id)) errors.push(`core-delta adds '${id}', which is in bundle '${bundled.get(id)}' (a feature belongs to exactly one place)`);
    for (const d of dependsOn[id] ?? []) {
      if (!effective.has(d)) errors.push(`core-delta adds '${id}', which hard-depends on non-core '${d}' — core must stay dependsOn-closed (add '${d}' to the delta too)`);
    }
  }
  return errors;
}

/**
 * ADR 1241 Q18 (core-shrink G5) — is `core` (this tree's bundles.json core) the
 * core upstream released? FAILS CLOSED in a fork (#6770 review):
 *  - fork or not, a present stamp must be intact (its coreSha256 matches its
 *    core) and equal `core`;
 *  - in a fork (`fork-signal.mjs`, a signal that does not depend on the stamp),
 *    a MISSING stamp fails;
 *  - in a fork with a pin (`<dir>/upstream.json` `distributionCommit`), `core`
 *    must equal the core committed AT the pinned commit, and the stamp must
 *    equal the stamp there. The pinned commit is history: editing the stamp and
 *    bundles.json together in the fork's tree does not change it. A pin whose
 *    commit is not in the clone fails (it cannot be verified).
 * Returns { fork, evidence, errors, note }.
 */
export function checkForkCore({ root, core, stamp }) {
  const evidence = forkSignal(root);
  const errors = stamp === undefined ? [] : verifyStamp(stamp, core);
  if (evidence.length === 0) {
    const note = stamp === undefined
      ? 'no fork signal and no release stamp: this is upstream, and bundles.json core is the reference'
      : `no fork signal; the release stamp (${String(stamp.commit ?? '?').slice(0, 10)}) verified`;
    return { fork: false, evidence, errors, note };
  }
  if (stamp === undefined) {
    errors.push(`this tree is a fork (${evidence.join(', ')}) but has no ${STAMP_PATH}: a fork must keep the release stamp it synced (ADR 1241 Q18). Restore it from the release you merged`);
  }
  const pins = upstreamPins(root);
  for (const pin of pins) {
    const bundles = showAt(root, pin.commit, 'distributions/bundles.json');
    if (bundles === undefined) {
      errors.push(`${pin.file} pins ${pin.commit}, which is not in this clone or has no distributions/bundles.json: core cannot be checked against the pin (fetch the pinned commit, or correct the pin)`);
      continue;
    }
    const diff = coreDiff(core, JSON.parse(bundles).core ?? []);
    if (diff.length > 0) errors.push(`distributions/bundles.json core differs from the core at the pinned upstream commit ${pin.commit.slice(0, 10)} (${pin.file}): ${diff.join(' ')}. A fork carries only a delta over upstream core (ADR 1241 Q18): restore bundles.json's core and put additions in distributions/core-delta.json`);
    const pinned = showAt(root, pin.commit, STAMP_PATH);
    if (pinned !== undefined && stamp !== undefined && JSON.parse(pinned).coreSha256 !== stamp.coreSha256) {
      errors.push(`${STAMP_PATH} differs from the stamp at the pinned upstream commit ${pin.commit.slice(0, 10)} (${pin.file}): the stamp was edited`);
    }
  }
  const note = `fork (${evidence.join(', ')}): core equals upstream release ${stamp?.version ?? '?'} (${String(stamp?.commit ?? '?').slice(0, 10)})`
    + (pins.length > 0 ? ' and the pinned commit' : '');
  return { fork: true, evidence, errors, note };
}

/** Q18 over this tree's files. Returns { errors, deltaSize, coreSize, note }. */
export function checkCoreSyncList({ coreDeltaPath = CORE_DELTA, upstreamCorePath = UPSTREAM_CORE } = {}) {
  const catalog = loadBundles();
  const bundled = new Map();
  for (const [name, def] of Object.entries(catalog.bundles ?? {})) for (const f of def.features ?? []) bundled.set(f, name);
  const stamp = existsSync(upstreamCorePath) ? JSON.parse(readFileSync(upstreamCorePath, 'utf8')) : undefined;
  const delta = loadCoreDelta(coreDeltaPath);
  const core = catalog.core ?? [];
  const fork = checkForkCore({ root: ROOT, core, stamp });
  const errors = [
    ...fork.errors,
    ...checkCoreSync({
      core,
      delta,
      registered: new Set([...registeredFeatureIds(), ...adopterFeatureIds()]),
      bundled,
      dependsOn: backendDependsOn(),
    }),
  ];
  return { errors, deltaSize: Object.keys(delta?.add ?? {}).length, coreSize: core.length, note: fork.note };
}

/**
 * #7146 review — in a FORK, a `proofOnly` manifest is never BUILT. `proofOnly` leaves
 * adopter code out of both closures, which is right for upstream's proofs (they are
 * about upstream code) and would be a bypass on a product build: a fork could mark
 * its own manifest proofOnly and ship adopter code whose dependency was dropped.
 * Upstream still builds its proofs (`npm run ci:distribution` builds slim-proof):
 * there is no adopter code there to skip. Called by every BUILD path (the CLI's
 * generate-and-write mode, which backend `build.mjs` and the frontend `prebuild`
 * run, and `vite.config.ts`); never by `generate()`, which tests call on the proofs.
 */
export function refuseForkProofBuild(name, root = ROOT) {
  if (name === 'default') return;
  const p = join(root, 'distributions', `${name}.json`);
  if (!existsSync(p)) return; // generate() reports the missing manifest
  if (JSON.parse(readFileSync(p, 'utf8')).proofOnly !== true) return;
  const evidence = forkSignal(root);
  if (evidence.length === 0) return;
  throw new Error(`distribution '${name}' is proofOnly, and this tree is a fork (${evidence.join(', ')}): a proof manifest leaves adopter code out of both closures, so a fork never builds one (#7146 review, ADR 1241 G4 fork overlay). Build the adopter's own manifest.`);
}

/** A manifest as the generator reads it. Only `default` takes the fork overlay
 *  (ADR 1241 G4): its exclude list gains the overlay's ids. With no overlay, the
 *  manifest object is returned untouched, so upstream is byte-identical. */
function loadManifest(name, { coreDeltaPath = CORE_DELTA, forkDefaultExcludePath = FORK_DEFAULT_EXCLUDE } = {}) {
  const m = loadManifestFile(name, { coreDeltaPath });
  if (name !== 'default') return m;
  const overlay = loadForkDefaultExcludes(forkDefaultExcludePath);
  if (overlay === null) return m;
  return { ...m, exclude: [...new Set([...m.exclude, ...Object.keys(overlay.exclude)])].sort() };
}

function loadManifestFile(name, { coreDeltaPath }) {
  const p = manifestPath(name);
  if (!existsSync(p)) throw new Error(`no such distribution manifest: ${p}`);
  const m = JSON.parse(readFileSync(p, 'utf8'));
  if (Array.isArray(m.exclude)) return m; // Phase-1 exclude semantics
  // Phase-2 include semantics (the licensing-safe direction): the build is
  // CORE (everything unbundled) + the named bundles/features; every OTHER
  // bundled feature is excluded — a NEW feature added to a bundle later
  // does not silently ship to existing include-mode distributions.
  if (Array.isArray(m.bundles) || Array.isArray(m.features)) {
    const catalog = loadBundles();
    const included = new Set(m.features ?? []);
    for (const b of m.bundles ?? []) {
      const def = catalog.bundles[b];
      if (!def) throw new Error(`${name}: unknown bundle '${b}'`);
      for (const f of def.features) included.add(f);
    }
    // Phase-4 excludable universe = registered − core. EVERY non-core feature
    // is composable (bundled OR standalone); a standalone feature defaults OUT
    // and is opted IN via `features[]` (correction to P2's `allBundled` — which
    // silently kept every unbundled feature in). `core` is never excludable.
    // ADR 1241 Q18: an adopter's delta joins core (never excludable).
    const core = effectiveCore(catalog, coreDeltaPath);
    const registered = registeredFeatureIds();
    // A sub-toggle strips nothing, so it never joins the excludable universe —
    // but naming one whose PARENT the build drops is a manifest that sells a
    // capability it does not ship. Loud, never a silent no-op.
    const subs = subToggleParents(registered);
    const orphaned = [...included].filter((f) => subs.has(f) && !core.has(subs.get(f)) && !included.has(subs.get(f)));
    if (orphaned.length > 0) {
      throw new Error(`${name}: sub-toggle(s) included without their parent feature: ${orphaned.map((f) => `'${f}' (parent '${subs.get(f)}')`).join(', ')}`);
    }
    const exclude = [...registered].filter((f) => !core.has(f) && !included.has(f)).sort();
    return { ...m, exclude };
  }
  throw new Error(`${name}: manifest must carry exclude[] (Phase 1) or bundles[]/features[] (Phase 2)`);
}

/** A feature.ts's build-closure edges: `dependsOn` (the ADR 0194 runtime lock) plus
 *  `buildRequires` (ADR 1241 P5 W2d1: build scope only, no runtime effect). Both are
 *  string-literal lists; the first match of each key counts. A key counts only as a
 *  PROPERTY, i.e. at the start of its line (after indentation), so a mention inside a
 *  `//` or `/* … *\/` comment (whose lines start with `//` or `*`) is never an edge:
 *  consent's own doc comment quotes `buildRequires: ['consent']`, which the first cut
 *  read as a self-edge. Exported for tests. */
export function featureBuildDeps(src) {
  const ids = [];
  for (const key of ['dependsOn', 'buildRequires']) {
    const m = src.match(new RegExp(`^[ \\t]*${key}:\\s*\\[([^\\]]*)\\]`, 'm'));
    if (m) ids.push(...m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean));
  }
  return [...new Set(ids)];
}

/** Backend feature.ts build-closure edges (`dependsOn` + `buildRequires`). */
function backendDependsOn() {
  const edges = {};
  for (const dir of readdirSync(BE_FEATURES_DIR, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const f = join(BE_FEATURES_DIR, dir.name, 'feature.ts');
    if (!existsSync(f)) continue;
    edges[dir.name] = featureBuildDeps(readFileSync(f, 'utf8'));
  }
  return edges;
}

/**
 * FRONTEND-only features allowed to be always-on (no toggle gates them) without
 * being core. The always-on ⊆ core rule exists because an ungated BACKEND feature
 * is boot substrate; an ungated frontend page is not, so a page may legitimately
 * be opt-in per distribution. Each entry is a reviewed claim — add one only with
 * the reason it is safe to exclude.
 */
const FRONTEND_ALWAYS_ON_STANDALONE = {
  // The public `/showcase` marketing page (`tier: 'site'`). Demo content, no
  // backend, nothing imports it: a distribution opts in to it or ships without.
  showcase: 'public demo page — opt-in per distribution, nothing depends on it',
  // ADR 0958 / core-shrink Wave 1 (ADR 1241 P5): the collaborator's pages
  // (`/collab`, `/collab/accept/:token`, `/collab/:grantId`). Only the registry
  // imports them, and their backend is host code (`routes/externalCollaborators.ts`)
  // that decides every answer from the GRANT's tenant and its kind switch. They
  // must stay ungated: a toggle would be read in the collaborator's OWN workspace
  // (ADR 0958 row 10), and an id the store can lock would lock invitees out. Who
  // sends invite links must ship them: FRONTEND_REQUIRED_BY below.
  collab: 'collaborator pages, gated server-side by the grant; opt-in with a client portal',
};

/**
 * Frontend-only features that an included feature needs although no backend
 * `dependsOn` can name them (they have no backend entry, and a runtime
 * dependency on an id with no toggle would switch the dependent off). Read by
 * `checkClosure`: excluding the key while any listed feature stays in fails
 * generation, like a backend dependsOn violation.
 */
const FRONTEND_REQUIRED_BY = {
  // campaign-ops' client portal mails `/collab/accept/<token>` links
  // (frontend `campaign-ops/collaboratorsClient.ts`).
  //
  // Not listed: the `projects.client-portal` sub-toggle (ADR 1099). Its parent,
  // projects, is core, and a sub-toggle strips nothing (ADR 1241 D-v), so a
  // build that leaves `collab` out still ships that switch, default off. Turning
  // it on there would send links to a missing page. That half leaves with the
  // projects client-portal package split (SYNTHESIS §5 Wave 3, deferred).
  collab: ['campaign-ops'],
};

/** Feature ids that are ALWAYS-ON — no toggle can switch them off — read from
 *  the registries, so every registered feature is seen whatever its file shape
 *  (core-audit M10: the earlier directory scan missed the file-based
 *  `features/widgets.ts` and every frontend-only feature).
 *   - BACKEND: the registered source declares no primary `toggleDefault:`
 *     PROPERTY (graduated off its toggle, ADR 0027). Matches the PROPERTY, not
 *     the bare word — a comment ("No toggleDefault") or an imperative
 *     `registerToggleDefault(...)` call (e.g. cms) must NOT count as declaring
 *     one, mirroring the runtime `if (feature.toggleDefault)` check.
 *   - FRONTEND-only (no backend entry of the same id): neither the feature's
 *     declared `id:` nor any route's `featureId:` names a registered toggle —
 *     nothing in the toggle catalog can hide it. */
function alwaysOnFeatureIds(frontendStandalone = FRONTEND_ALWAYS_ON_STANDALONE) {
  const ids = new Set();
  const backend = new Set();
  for (const { id, source } of registryEntries(BE_REGISTRY)) {
    backend.add(id);
    if (source && !/\btoggleDefault\s*:/.test(readFileSync(source, 'utf8'))) ids.add(id);
  }
  const toggles = toggleCatalog();
  for (const { id, name, source } of registryEntries(FE_REGISTRY)) {
    if (backend.has(id) || !source || Object.hasOwn(frontendStandalone, id)) continue;
    const src = featureDefinitionSource(source, name);
    const named = [...src.matchAll(/\b(?:featureId|id):\s*'([^']+)'/g)].map((m) => m[1]);
    if (!named.some((t) => toggles.has(t))) ids.add(id);
  }
  return ids;
}

/** Phase-4 catalog invariants — a bad catalog would let the shop offer an
 *  un-buildable exclusion, so every one is a loud `--check` failure:
 *   - every core id + bundle feature id is REGISTERED (drift);
 *   - no id is in two places (core∩bundle, or two bundles);
 *   - `core` is dependsOn-CLOSED: no core feature hard-depends on a non-core
 *     one — so every bundle/standalone the shop offers is actually excludable
 *     (the architect-gate ruling: the taxonomy must respect the dep graph);
 *   - an ALWAYS-ON feature (no toggleDefault) MUST be core — else it becomes
 *     excludable and a slim build drops boot-critical substrate. CORRECTED
 *     2026-12-11 (ADR 1241 U1): only when a boot entry reaches it; an
 *     unreachable always-on feature may leave core, but not into a sellable
 *     bundle (selling needs a toggle);
 *   - a bundle whose NAME is also a registered feature id MUST contain that
 *     feature. Bundle names and feature ids are different namespaces, so the
 *     "no id is in two places" rule above is satisfied by a collision and
 *     cannot see it. When such a bundle does NOT contain its namesake, a
 *     manifest author who writes `bundles: ["x"]` meaning the FEATURE `x`
 *     silently gets a different set — no error, no warning, wrong build.
 *     A self-CONTAINING collision is harmless (selecting the bundle also
 *     grants the feature), which is why the invariant is containment rather
 *     than a blanket ban on the name being reused.
 *  `opts.frontendStandalone` replaces FRONTEND_ALWAYS_ON_STANDALONE, so a test can
 *  witness the frontend-only always-on branch once no real feature reaches it.
 *  `opts.stewardLedgerPath` replaces the steward-only in-core ledger path. */
export function checkBundleCatalog(catalogOverride, { frontendStandalone = FRONTEND_ALWAYS_ON_STANDALONE, stewardLedgerPath = STEWARD_INCORE_LEDGER } = {}) {
  const catalog = catalogOverride ?? loadBundles();
  const registered = registeredFeatureIds();
  const subs = subToggleParents(registered);
  const core = new Set(catalog.core ?? []);
  const errors = [];
  for (const f of core) {
    if (subs.has(f)) {
      if (!core.has(subs.get(f))) errors.push(`core names sub-toggle '${f}' whose parent feature '${subs.get(f)}' is not core`);
    } else if (!registered.has(f)) errors.push(`core names unregistered feature '${f}'`);
  }
  const seen = new Map(); // feature id → where first seen
  for (const f of core) seen.set(f, 'core');
  for (const [bundle, def] of Object.entries(catalog.bundles)) {
    for (const f of def.features) {
      // ADR 0820 §4 — a sub-toggle id is a valid member when its PARENT ships
      // whenever the bundle does (same bundle, or core). It strips nothing on its
      // own; it is there so the paywall gates it with the bundle.
      if (subs.has(f)) {
        const parent = subs.get(f);
        if (!core.has(parent) && !def.features.includes(parent)) {
          errors.push(`bundle '${bundle}' names sub-toggle '${f}' but not its parent feature '${parent}' (put '${parent}' in the same bundle or core)`);
        }
      } else if (!registered.has(f)) errors.push(`bundle '${bundle}' names unregistered feature '${f}'`);
      const prior = seen.get(f);
      if (prior) errors.push(`feature '${f}' is in both ${prior} and bundle '${bundle}' (a feature belongs to exactly one place)`);
      else seen.set(f, `bundle '${bundle}'`);
    }
  }
  const stewardLedger = loadStewardInCoreLedger(stewardLedgerPath);
  errors.push(...stewardLedger.errors);
  errors.push(...checkStewardOnly({ stewardOnly: catalog.stewardOnly, core: [...core], bundles: catalog.bundles, registered, inCoreBacklog: stewardLedger.ids }));
  const deps = backendDependsOn();
  for (const f of core) {
    for (const d of deps[f] ?? []) {
      if (!core.has(d)) errors.push(`core '${f}' hard-depends on non-core '${d}' — core must be dependsOn-closed (add '${d}' to core)`);
    }
  }
  // ADR 1241 D6, decision U1 (amends ADR 1106 D3.1): core is what the boot graph
  // reaches, not "has no toggle". FAIL CLOSED (#6769 review): the import walk
  // cannot see registry or id coupling (notifications' registration installs the
  // executor's emitter backend, and no import shows it), so "no boot entry reaches
  // it" alone is too permissive. An always-on feature may leave core only when
  // the reachability ledger records it with `disposition: "moves"` (a reviewed
  // SYNTHESIS §6 move candidate), no boot entry reaches it, and no SELLABLE bundle
  // holds it (selling needs a toggle, ADR 0820 §1; `sellable: false` is fine, U7).
  // Every other always-on feature keeps the original "MUST be in core" error. The
  // graph walk is seconds, so it runs only when a `moves` feature has left core.
  const offCore = [...alwaysOnFeatureIds(frontendStandalone)].filter((f) => !core.has(f));
  if (offCore.length > 0) {
    const dispositions = coreDispositions();
    let reachable;
    for (const f of offCore) {
      if (dispositions[f] !== 'moves') {
        errors.push(`always-on feature '${f}' (no toggleDefault) MUST be in core — it cannot be excludable`
          + (dispositions[f] === 'stays' ? ' (scripts/core-reachability.ledger.json records it as staying core)' : ''));
        continue;
      }
      reachable ??= bootReachable();
      const inBundle = Object.entries(catalog.bundles).find(([, def]) => def.features.includes(f));
      if (reachable.has(f)) {
        errors.push(`always-on feature '${f}' (no toggleDefault) is reached from a boot entry, so it is core under ADR 1241 U1 — put it in core, or cut the boot import`);
      } else if (inBundle && inBundle[1].sellable !== false) {
        errors.push(`always-on feature '${f}' (no toggleDefault) is in sellable bundle '${inBundle[0]}' — selling needs a toggle (ADR 0820 §1). Give it a toggle, or make it standalone or part of a \`sellable: false\` grouping (ADR 1241 U7)`);
      }
    }
  }
  // ADR 0820 §7 UI — the store groups bundle cards by DATA: `groups` is the
  // ordered list of goal-group ids, and a bundle's optional `group` must name
  // one of them. An undeclared or malformed group would render an orphan
  // heading with no label, so it is a loud failure here, not a UI fallback.
  const GROUP_RE = /^[a-z][a-z0-9-]*$/;
  const groups = catalog.groups;
  if (groups !== undefined && (!Array.isArray(groups) || groups.some((g) => typeof g !== 'string' || !GROUP_RE.test(g)))) {
    errors.push('`groups` must be an array of kebab-case group ids');
  } else if (Array.isArray(groups) && new Set(groups).size !== groups.length) {
    errors.push('`groups` lists a group id twice');
  }
  const declared = new Set(Array.isArray(groups) ? groups : []);
  for (const [bundle, def] of Object.entries(catalog.bundles)) {
    if (def.group === undefined) continue;
    if (typeof def.group !== 'string' || !declared.has(def.group)) {
      errors.push(`bundle '${bundle}' names group '${String(def.group)}', which is not declared in \`groups\``);
    }
  }
  // ADR 1241 U7 — `sellable: false` marks a build-scope grouping that is never sold
  // (host/featureBundles.ts keeps it out of billing, the paywall and the store).
  // Only the literal `false` is meaningful there, so any other value is a typo that
  // would leave the grouping sellable while its author believed otherwise.
  for (const [bundle, def] of Object.entries(catalog.bundles)) {
    if ('sellable' in def && def.sellable !== false) {
      errors.push(`bundle '${bundle}' sets \`sellable\` to ${JSON.stringify(def.sellable)} — omit it (sellable) or set it to false (ADR 1241 U7)`);
    }
  }
  for (const [bundle, def] of Object.entries(catalog.bundles)) {
    if (!registered.has(bundle) || def.features.includes(bundle)) continue;
    errors.push(
      `bundle '${bundle}' shares its name with a registered feature but does not contain it — `
      + `selecting it grants [${def.features.join(', ')}] instead. Rename the bundle, or add '${bundle}' to it.`,
    );
  }
  return errors;
}

/** dependsOn closure: for every INCLUDED backend feature, its hard deps must
 *  not be excluded. Parses `dependsOn: [...]` and `buildRequires: [...]` from each
 *  feature.ts (string literals only — the declared shape). */
function checkClosure(excluded, { adopter = true } = {}) {
  const violations = [];
  for (const dir of readdirSync(BE_FEATURES_DIR, { withFileTypes: true })) {
    if (!dir.isDirectory() || excluded.has(dir.name)) continue;
    const f = join(BE_FEATURES_DIR, dir.name, 'feature.ts');
    if (!existsSync(f)) continue;
    for (const dep of featureBuildDeps(readFileSync(f, 'utf8'))) {
      if (excluded.has(dep)) violations.push(`'${dir.name}' (included) hard-depends on '${dep}' (excluded)`);
    }
  }
  for (const [fe, needers] of Object.entries(FRONTEND_REQUIRED_BY)) {
    if (!excluded.has(fe)) continue;
    for (const n of needers) {
      if (!excluded.has(n)) violations.push(`'${n}' (included) needs frontend-only '${fe}' (excluded)`);
    }
  }
  return [...violations, ...(adopter ? adopterClosureViolations(excluded) : [])];
}

/** Remove each excluded feature's import line + array entry from a registry
 *  source. Returns { out, found } — found lists ids that matched this file. */
function filterRegistry(src, excludedIds, suffix = 'Feature') {
  let out = src;
  const found = [];
  for (const id of excludedIds) {
    const v = varName(id).replace(/Feature$/, suffix);
    const importRe = new RegExp(`^import \\{[^}]*\\b${v}\\b[^}]*\\} from '[^']+';\\n`, 'm');
    const entryRe = new RegExp(`\\b${v}\\b,?\\s*`);
    if (importRe.test(out)) {
      out = out.replace(importRe, '');
      out = out.replace(entryRe, '');
      found.push(id);
    }
  }
  return { out, found };
}

/**
 * ADR 1241 Q5 (D7) — the shipped-feature ledger (`scripts/lib/shipped-ledger.mjs`).
 * Returns `{ ledger, composedBackend, retained, problems }`:
 *  - `composedBackend`: backend feature ids this build composes;
 *  - `retained`: ledger features this build EXCLUDES whose directory registers
 *    a subject eraser/exporter — each must keep registering them (`subjectData.ts`);
 *  - `problems`: every reason the build may not proceed. Fail-closed: a
 *    malformed ledger throws from `readLedger`.
 * `recording` skips only the "composed ⊆ ledger" rule (that is what `--record` fixes).
 * `enforce` is true only for a SLIMMED BACKEND build of `name` (build.mjs
 * `--backend`, `--deploy-check`/`--check` when the derived backend distribution
 * is `name`). Without it only the ledger's integrity is checked.
 */
function shippedRetention(name, manifest, excluded, { recording = false, enforce = false } = {}) {
  const ledger = readLedger(manifestPath(name), name); // throws on a bad ledger, always
  const entries = registryEntries(BE_REGISTRY);
  const composedBackend = entries.map((e) => e.id).filter((id) => !excluded.has(id)).sort();
  const problems = [];
  if (!ledger) return { ledger: null, composedBackend, retained: [], problems };
  if (manifest.proofOnly === true) {
    problems.push(`'${name}' is proofOnly (never deployed) but has a shipped-feature ledger — delete distributions/deployed/${name.split('/').pop()}.json or drop proofOnly`);
  }
  // Everything below concerns a SLIMMED BACKEND build only. A backend image that
  // builds every feature (today's Dockerfile, 'default') ships every eraser, and
  // the frontend has no erasers to retain, so none of it applies there.
  if (!enforce) return { ledger, composedBackend, retained: [], problems };
  const sourceOf = new Map(entries.map((e) => [e.id, e.source]));
  const deleted = [...ledger.features].filter((id) => !sourceOf.has(id)).sort();
  if (deleted.length) {
    problems.push(`the ledger names feature(s) no backend registry registers any more: ${deleted.join(', ')} — a deployment may still hold their rows, and their erasers are gone with them (restore an eraser-only subjectData module, ADR 1241 Q5)`);
  }
  if (!recording) {
    const unrecorded = composedBackend.filter((id) => !ledger.features.has(id));
    if (unrecorded.length) {
      problems.push(`its slimmed backend composes feature(s) its shipped-feature ledger does not record: ${unrecorded.join(', ')} — run \`node scripts/gen-distribution.mjs --record ${name}\` and commit distributions/deployed/${name.split('/').pop()}.json`);
    }
  }
  const retained = [];
  const seenDirs = new Set();
  for (const id of [...ledger.features].filter((f) => excluded.has(f)).sort()) {
    const src = sourceOf.get(id);
    const rel = src ? relative(BE_FEATURES_DIR, src).split(sep) : [];
    // A file-based feature (features/x.ts) or one registered from host code has
    // no feature directory: its erasers are host erasers, never excludable, so
    // a DSAR already reports them `missing` (a failure) if absent.
    if (rel.length < 2 || rel[0] === '..') continue;
    const dir = rel[0];
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    const plan = retentionPlan(BE_PKG, dir);
    if (plan.registering.length === 0) continue; // owns no DSAR store: nothing to retain
    for (const p of plan.problems) {
      problems.push(`'${id}' shipped in a deployed build and is now excluded, so its subject eraser/exporter must keep shipping (ADR 1241 Q5): ${p}`);
    }
    retained.push({ id, dir, entry: plan.entry, registering: plan.registering });
  }
  return { ledger, composedBackend, retained, problems };
}

/** The eraser-only retention block appended to the generated backend registry. */
function retentionSource(retained) {
  if (retained.length === 0) return '';
  const lines = [
    '',
    '// ADR 1241 Q5 — eraser-only retention: features this distribution shipped in a',
    '// deployed build and now excludes. Their subject erasers + exporters register;',
    '// their routes, toggles and UI do not ship.',
    `// Q5-RETAINED-DIRS: ${JSON.stringify(retained.map((r) => r.dir))}`,
  ];
  for (const r of retained) lines.push(`import { registerSubjectData as __q5Retain_${camel(r.dir)} } from './${r.dir}/subjectData.js';`);
  for (const r of retained) lines.push(`__q5Retain_${camel(r.dir)}();`);
  return `${lines.join('\n')}\n`;
}

/** ADR 1106 D4 — the import-closure inputs, read once per process: the edge
 *  scan reads every source file (seconds, not milliseconds), and `--check`
 *  generates every manifest. */
let edgeCache;
function treeEdges() {
  edgeCache ??= scanTree(ROOT);
  return edgeCache;
}

/** ADR 1241 D6 — id → `stays` | `moves` from the reachability ledger's
 *  `unreachableCore`; empty (every exit refused) when the ledger is absent. */
function coreDispositions(ledgerPath = CORE_REACHABILITY_LEDGER) {
  if (!existsSync(ledgerPath)) return {};
  const out = {};
  for (const [id, e] of Object.entries(loadCoreReachabilityLedger(ledgerPath).unreachableCore.features)) out[id] = e.disposition;
  return out;
}

/** ADR 1241 D6 — the core reachability analysis (both layers' module graphs),
 *  once per process. Always against UPSTREAM core (`bundles.json`), because its
 *  ledger is upstream data. */
let coreAnalysisCache;
function coreAnalysis() {
  coreAnalysisCache ??= analyzeCoreReachability({ root: ROOT, core: loadBundles().core ?? [] });
  return coreAnalysisCache;
}

/** The ids a boot entry reaches, once per process. The full analysis parses every
 *  module of both layers; when it has not run, the boot walk alone answers this. */
let bootReachableCache;
function bootReachable() {
  bootReachableCache ??= coreAnalysisCache ? entryReachableIds(coreAnalysisCache) : bootReachableIds({ root: ROOT });
  return bootReachableCache;
}

/**
 * ADR 1241 D6 / D1.4 (core-shrink G1b + G2) — today's tree against the core
 * reachability ledger, exactly: the non-core packages a core-only build compiles
 * (and how core reaches each), and the core ids no boot entry reaches. Returns
 * { errors, summary, closureCount, unreachableCount, ceilingBase }.
 */
export function checkCoreReachabilityList({ ledgerPath = CORE_REACHABILITY_LEDGER } = {}) {
  const ledger = loadCoreReachabilityLedger(ledgerPath);
  const analysis = coreAnalysis();
  const r = checkCoreReachability({ analysis, core: loadBundles().core ?? [], ledger });
  const errors = [...r.errors];
  const base = baseBranchJson(ledgerPath, 'OPENWOP_CORE_REACHABILITY_BASE');
  if (base.json !== undefined) {
    for (const key of ['coreClosure', 'unreachableCore']) {
      errors.push(...ceilingHistoryPrefixErrors(base.json[key], ledger[key].ceilingHistory).map((e) => `${key}: ${e}`));
    }
  }
  return {
    errors,
    summary: summarize(analysis),
    closureCount: r.closure.size,
    unreachableCount: r.unreachable.length,
    ceilingBase: base.note,
  };
}

/** `backend: true` = this generates the registry a SLIMMED BACKEND image builds
 *  (build.mjs passes `--backend`): the ADR 1241 Q5 shipped-feature rules are
 *  enforced and retained erasers are appended to the backend registry. */
export function generate(name, { write = true, recording = false, backend = false, importClosureAllowlist = IMPORT_CLOSURE_ALLOWLIST, coreDeltaPath = CORE_DELTA, forkDefaultExcludePath = FORK_DEFAULT_EXCLUDE } = {}) {
  const manifest = loadManifest(name, { coreDeltaPath, forkDefaultExcludePath });
  const excluded = new Set(manifest.exclude);
  // ADR 0630 P3 / ADR 1241 G4 — before the empty-exclude early return below: an
  // adopter manifest that excludes nothing still must not ship steward-only code.
  const catalogForSteward = loadBundles();
  const stewardShipped = stewardOnlyShipped({ name, excluded, stewardOnly: catalogForSteward.stewardOnly, core: catalogForSteward.core ?? [], fork: forkSignal(ROOT).length > 0 });
  if (stewardShipped.length > 0) {
    const how = name === 'default'
      ? ` A fork's default: list them in ${DEFAULT_EXCLUDE_OVERLAY} as { "exclude": { "<id>": "<why>" } } (ADR 1241 G4 fork overlay; never edit upstream's default.json).`
      : '';
    throw new Error(`distribution '${name}' ships steward-only feature(s) ${stewardShipped.map((f) => `'${f}'`).join(', ')} (ADR 0630 P3: nothing steward-only is reachable from an adopter's build). Exclude them.${how}`);
  }
  // ADR 1031 P3 — a `proofOnly` manifest is an upstream PROOF fixture (slim-proof),
  // never an adopter's product build. An adopter's features ship in every build of
  // ITS repo, so one that depends on a feature the fixture excludes (KickTodo's
  // kicktodo-commerce on commerce) would red the adopter's gate over a build nobody
  // makes there. Such a manifest skips the ADOPTER half of the closure only; the
  // first-party half still holds.
  // CORRECTED 2026-12-20 (ADR 1241 G4 fork overlay): "the adopter half" is BOTH
  // closures. Skipping only dependsOn left the import closure scanning
  // `src/adopter/**`, so KickTodo's kicktodo-commerce → commerce import still
  // reddened slim-proof. Adopter code is the fork's responsibility, checked by the
  // fork's own manifests; it is never upstream's proof. In openwop-app there is no
  // adopter code, so this changes nothing upstream.
  if (manifest.proofOnly !== undefined && manifest.proofOnly !== true) {
    throw new Error(`distribution '${name}': proofOnly must be true or absent`);
  }
  // ADR 1241 Q5 — read (and validate) the shipped-feature ledger before the
  // empty-exclude shortcut, so a malformed one fails even on a full build.
  const q5 = shippedRetention(name, manifest, excluded, { recording, enforce: backend });
  if (q5.problems.length > 0) {
    throw new Error(`distribution '${name}' fails the shipped-feature check (ADR 1241 Q5):\n  ${q5.problems.join('\n  ')}`);
  }
  const shipped = { ledger: q5.ledger !== null, composedBackend: q5.composedBackend, retained: q5.retained };
  if (excluded.size === 0) {
    return { name, generated: false, reason: 'empty exclude list — the checked-in registries are the build', ...shipped };
  }
  const closure = checkClosure(excluded, { adopter: manifest.proofOnly !== true });
  if (closure.length > 0) {
    // Core-shrink W2d2 — name the fix: the grouping that ships the missing feature.
    const groupingOf = (id) => Object.entries(loadBundles().bundles ?? {}).find(([, b]) => (b.features ?? []).includes(id))?.[0];
    const withFix = closure.map((v) => {
      const dep = /hard-depends on '([^']+)' \(excluded\)/.exec(v)?.[1];
      const g = dep ? groupingOf(dep) : undefined;
      return g ? `${v}: select the '${g}' grouping` : v;
    });
    throw new Error(`distribution '${name}' violates the dependsOn closure:\n  ${withFix.join('\n  ')}`);
  }
  // ADR 1106 D4 — the import closure. Runs after the dependsOn closure, whose
  // guarantee it relies on (an edge along a declared dependency cannot break).
  const importClosure = checkImportClosure({
    edges: manifest.proofOnly === true ? treeEdges().filter((e) => !e.adopter) : treeEdges(),
    excluded,
    declared: declaredDependency(backendDependsOn()),
    allowlist: loadImportClosureAllowlist(importClosureAllowlist, ROOT),
  });
  if (importClosure.violations.length > 0) throw new Error(formatViolations(name, importClosure.violations));
  const be = filterRegistry(readFileSync(BE_REGISTRY, 'utf8'), manifest.exclude);
  const fe = filterRegistry(readFileSync(FE_REGISTRY, 'utf8'), manifest.exclude);
  const tiles = filterRegistry(readFileSync(FE_TILE_REGISTRY, 'utf8'), manifest.exclude, 'DashboardTiles');
  const resolved = new Set([...be.found, ...fe.found]);
  const unresolved = manifest.exclude.filter((id) => !resolved.has(id));
  if (unresolved.length > 0) {
    const adopter = adopterFeatureIds();
    const adopterHits = unresolved.filter((id) => adopter.has(id));
    if (adopterHits.length > 0) {
      throw new Error(`distribution '${name}': excluded id(s) are ADOPTER features (src/adopter/features/), which a manifest cannot exclude — remove the directory instead (ADR 1031): ${adopterHits.join(', ')}`);
    }
    throw new Error(`distribution '${name}': excluded id(s) resolve in NEITHER registry (typo or convention drift): ${unresolved.join(', ')}`);
  }
  const banner = `// GENERATED by scripts/gen-distribution.mjs for distribution '${name}' — DO NOT EDIT, DO NOT COMMIT.\n`;
  be.out += retentionSource(q5.retained);
  if (write) {
    writeFileSync(BE_REGISTRY.replace(/\.ts$/, '.distribution.ts'), banner + be.out);
    writeFileSync(FE_REGISTRY.replace(/\.ts$/, '.distribution.ts'), banner + fe.out);
    writeFileSync(FE_TILE_REGISTRY.replace(/\.ts$/, '.distribution.ts'), banner + tiles.out);
  }
  // Return the SOURCE, not just the id lists, so a caller can substitute it
  // in memory and never touch the gitignored artifact. The frontend build does
  // exactly that — see vite.config.ts. A file on disk can be stale; a string
  // computed from the manifest during this build cannot.
  return {
    name,
    generated: true,
    excludedBackend: be.found,
    excludedFrontend: fe.found,
    backendSource: banner + be.out,
    frontendSource: banner + fe.out,
    frontendTilesSource: banner + tiles.out,
    // Listed sites this build still ships: guarded ones are safe by their guard;
    // backlog ones are known and unguarded (the caller prints them).
    importClosureGuarded: importClosure.guarded,
    importClosureBacklog: importClosure.backlog,
    ...shipped,
  };
}

/**
 * ADR 1241 Q5 (review of #6787) — which distribution the BACKEND IMAGE builds,
 * read from the Dockerfile text. `build.mjs` builds `OPENWOP_DISTRIBUTION ??
 * 'default'`, and `deploy.sh` builds the image with `gcloud run deploy --source .`,
 * so the Dockerfile is the only place that can set it:
 *  - no mention                                → 'default' (today, every repo);
 *  - `ENV|ARG OPENWOP_DISTRIBUTION=<v>`, or an inline `OPENWOP_DISTRIBUTION=<v>` → v;
 *  - anything it cannot read (an `ARG` with no default, supplied at build time;
 *    an empty value; a missing Dockerfile) → null = unknown, which callers treat
 *    as SLIMMED (fail-closed).
 */
export function backendDistributionFromDockerfile(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n').map((l) => l.replace(/^\s*#.*$/, '')).filter((l) => /OPENWOP_DISTRIBUTION/.test(l));
  if (lines.length === 0) return 'default';
  let value;
  for (const l of lines) {
    const m = /OPENWOP_DISTRIBUTION\s*=\s*("?)([A-Za-z0-9._/-]*)\1/.exec(l);
    if (!m || m[2] === '') return null; // ARG without a default, or an unreadable / empty value
    if (value !== undefined && value !== m[2]) return null; // two different values: cannot tell which builds
    value = m[2];
  }
  return value;
}

export function backendBuildDistribution(root = ROOT) {
  const p = join(root, 'Dockerfile');
  return backendDistributionFromDockerfile(existsSync(p) ? readFileSync(p, 'utf8') : null);
}

/** Whether `name`'s backend registry is what the image builds slimmed: the derived
 *  backend distribution is `name`, or it is unknown (fail-closed). A derived
 *  'default' image builds every feature, so nothing is slimmed. */
function backendIsSlimmed(name, derived) {
  if (derived === 'default') return false;
  return derived === null || derived === name.split('/').pop() || derived === name;
}

const KEBAB_ID = /^[a-z][a-z0-9-]*$/;

/** ADR 1241 Q5 — `--record <name> [--add <id,…>]`: union the feature set the
 *  BACKEND IMAGE builds (every backend feature when it builds 'default') into the
 *  distribution's shipped-feature ledger, created when absent. `add` appends
 *  features an earlier deploy shipped that today's build no longer composes (the
 *  bootstrap path for a fork that deployed before this check existed), as its own
 *  log entry. Append-only: it never removes an id. Returns what it added. */
export function recordShipped(name, { now = new Date(), commit, add = [], backendDistribution = backendBuildDistribution() } = {}) {
  const manifest = loadManifest(name);
  if (manifest.proofOnly === true) throw new Error(`distribution '${name}' is proofOnly — a proof is never deployed, so it has no shipped-feature ledger`);
  generate(name, { write: false, recording: true }); // validates the manifest and the ledger's integrity
  const source = backendDistribution === null ? name : backendDistribution;
  const built = generate(source, { write: false, recording: true }).composedBackend;
  const registered = new Set(registryEntries(BE_REGISTRY).map((e) => e.id));
  const badAdd = add.filter((id) => !KEBAB_ID.test(id) || !registered.has(id));
  if (badAdd.length) throw new Error(`--add names id(s) no backend registry registers: ${badAdd.join(', ')} (a deleted feature cannot be retained; see ADR 1241 Q5)`);
  const path = ledgerPathFor(manifestPath(name));
  const prior = readLedger(manifestPath(name), name);
  const have = new Set(prior ? prior.features : []);
  const day = now.toISOString().slice(0, 10);
  const log = [];
  const addedBuilt = built.filter((id) => !have.has(id));
  for (const id of addedBuilt) have.add(id);
  if (addedBuilt.length) log.push({ recorded: day, commit: commit ?? null, backend: source, added: addedBuilt });
  const addedBootstrap = [...new Set(add)].filter((id) => !have.has(id)).sort();
  if (addedBootstrap.length) log.push({ recorded: day, commit: commit ?? null, bootstrap: 'shipped by an earlier deploy (--add)', added: addedBootstrap });
  const added = [...addedBuilt, ...addedBootstrap];
  if (added.length === 0) return { path, added, backend: source };
  const raw = prior ? prior.raw : { distribution: name.split('/').pop(), description: 'ADR 1241 Q5 — every backend feature this distribution\'s backend image has built in a deployed build. Append-only: an id here keeps its subject eraser + exporter shipping after a slimmed backend drops the feature. Written by `node scripts/gen-distribution.mjs --record <name> [--add <id,…>]`; never remove an id.', features: [], log: [] };
  const out = { ...raw, features: [...new Set([...raw.features, ...added])].sort(), log: [...raw.log, ...log] };
  parseLedger(JSON.stringify(out), name); // the invariant features == union(log.added) holds before it is written
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`);
  return { path, added, backend: source };
}

/** The adopter steps, named in the deploy-check refusal and the PR body. */
function ledgerSteps(name) {
  const base = name.split('/').pop();
  return [
    `  1. node scripts/gen-distribution.mjs --record ${base}`,
    `     (records every backend feature the image builds; while the backend built 'default', that is every registered feature)`,
    `  2. If an earlier deploy shipped features today's build no longer has, add them:`,
    `     node scripts/gen-distribution.mjs --record ${base} --add <id>,<id>`,
    `  3. For each recorded feature the slimmed backend excludes that registers a subject eraser,`,
    `     add src/features/<dir>/subjectData.ts exporting registerSubjectData() (see features/territories/subjectData.ts).`,
    `  4. Commit distributions/deployed/${base}.json (and the subjectData modules) and deploy again.`,
  ].join('\n');
}

/** ADR 1241 Q5 — the deploy-time check (`deploy.sh`, before any build). It gates
 *  only what the BACKEND IMAGE builds: a 'default' image ships every eraser, so
 *  there is nothing to retain and the check passes. A slimmed (or unknown, so
 *  fail-closed) backend must have a shipped-feature ledger, and `generate`
 *  enforces the rest (recorded composition, eraser-only retention). Returns
 *  `{ problems, backend }` (problems empty = deployable). */
export function deployCheck(name, { backendDistribution = backendBuildDistribution() } = {}) {
  if (backendDistribution === 'default') {
    generate(name, { write: false }); // the manifest and any ledger must still be readable
    return { problems: [], backend: backendDistribution };
  }
  // The image builds `backendDistribution` whatever the frontend deploys; when
  // the Dockerfile cannot say, assume it builds the deployed one.
  const target = backendDistribution ?? name;
  const r = generate(target, { write: false, backend: true });
  if (r.generated && !r.ledger) {
    return {
      backend: target,
      problems: [`distribution '${target}' is built into a SLIMMED backend image${backendDistribution === null ? ' (the Dockerfile does not say which distribution it builds, so this is assumed, fail-closed)' : ''} but has no shipped-feature ledger (distributions/deployed/${target.split('/').pop()}.json). Without it, a feature an earlier deploy shipped would have its DSAR eraser reported 'excluded' while its rows remain (ADR 1241 Q5). To fix:\n${ledgerSteps(target)}`],
    };
  }
  return { problems: [], backend: target };
}

/** ADR 1241 Q5 — `--check` half: a committed ledger may only grow relative to
 *  `baseRef`, and every ledger must belong to a committed manifest. */
export function checkShippedLedgers(baseRef = process.env.OPENWOP_LEDGER_BASE_REF ?? 'origin/main') {
  const errors = [];
  const notes = [];
  const dir = join(ROOT, 'distributions', 'deployed');
  if (!existsSync(dir)) return { errors, notes };
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const name = f.replace(/\.json$/, '');
    if (!existsSync(manifestPath(name))) { errors.push(`distributions/deployed/${f} has no manifest distributions/${f}`); continue; }
    let head;
    try { head = readLedger(manifestPath(name), name); } catch (e) { errors.push(String(e instanceof Error ? e.message : e)); continue; }
    const baseText = ledgerTextAtRef(ROOT, name, baseRef);
    if (baseText === undefined) { notes.push(`${name}: append-only not checked (git cannot resolve ${baseRef})`); continue; }
    try {
      const removed = ledgerRemovals(baseText, head, name);
      if (removed.length) errors.push(`${name}: the shipped-feature ledger is append-only, but this change removes ${removed.join(', ')} (present at ${baseRef})`);
    } catch (e) { errors.push(String(e instanceof Error ? e.message : e)); }
  }
  return { errors, notes };
}

/**
 * ADR 1106 D4 / P3 — today's tree against the allowlist, exactly. The universe is
 * every excludable feature (registered − core) plus the core features the
 * allowlist audits (`auditCore`, ADR 1106 D5). Returns the inventory result.
 */
export function checkImportClosureList({ allowlistPath = IMPORT_CLOSURE_ALLOWLIST } = {}) {
  const allowlist = loadImportClosureAllowlist(allowlistPath, ROOT);
  const core = new Set(loadBundles().core ?? []);
  const universe = new Set([...registeredFeatureIds()].filter((f) => !core.has(f)));
  const errors = [];
  for (const id of Object.keys(allowlist.auditCore)) {
    if (!core.has(id)) errors.push(`auditCore names '${id}', which is not core: it is already excludable, so drop it from auditCore`);
    universe.add(id);
  }
  const r = checkImportClosureInventory({ edges: treeEdges(), universe, declared: declaredDependency(backendDependsOn()), allowlist });
  // Shrink-only, across commits: the base branch's ceiling records must survive
  // unchanged as a prefix. Skipped (with a note) when there is no base to read.
  const base = baseBranchAllowlist(allowlistPath);
  if (base.json !== undefined) errors.push(...ceilingHistoryPrefixErrors(base.json, allowlist.ceilingHistory));
  return { ...r, errors: [...errors, ...r.errors], ceilingBase: base.note };
}

/** The allowlist as committed on `origin/main` (`OPENWOP_IMPORT_CLOSURE_BASE`
 *  overrides the ref), parsed; undefined with a note when git, the ref or the
 *  file is absent (a fresh clone, a source zip, or the PR that adds the file). */
function baseBranchAllowlist(allowlistPath) {
  return baseBranchJson(allowlistPath, 'OPENWOP_IMPORT_CLOSURE_BASE');
}

/** A repo file as committed on `origin/main` (`envVar` overrides the ref), parsed. */
function baseBranchJson(allowlistPath, envVar) {
  const ref = process.env[envVar] || 'origin/main';
  const rel = allowlistPath.startsWith(ROOT) ? allowlistPath.slice(ROOT.length + 1).split('\\').join('/') : undefined;
  if (rel === undefined) return { json: undefined, note: 'allowlist outside the repo: base ceiling not compared' };
  try {
    const text = execFileSync('git', ['show', `${ref}:${rel}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return { json: JSON.parse(text), note: `ceiling records compared with ${ref}` };
  } catch {
    return { json: undefined, note: `no ${rel} on ${ref}: base ceiling not compared` };
  }
}

// MEASURED BROKEN before this (#3070 class): `fileURLToPath(import.meta.url)` is
// realpath-resolved and `process.argv[1]` is not, so invoking this script by an
// absolute symlinked path made `isMain` false — and `--check` then exited 0
// having validated NOTHING. `ci:distribution` runs exactly that command — though
// nothing invoked `ci:distribution` either until `scripts/ci.sh` began running
// `--check` directly; the command being named was never the command being run. So the
// gate could not fail. It only ever worked because the usual invocation is a
// RELATIVE path and `process.cwd()` is already realpath-resolved.
const isMain = isEntryModule(import.meta.url);
if (isMain) {
  const check = process.argv.includes('--check');
  const argAfter = (flag) => { const i = process.argv.indexOf(flag); return i < 0 ? undefined : process.argv[i + 1]; };
  try {
    if (process.argv.includes('--record')) {
      const name = argAfter('--record');
      if (!name || name.startsWith('--')) throw new Error('usage: gen-distribution.mjs --record <distribution> [--add <id>,<id>…]');
      const addArg = process.argv.includes('--add') ? argAfter('--add') : undefined;
      if (process.argv.includes('--add') && (!addArg || addArg.startsWith('--'))) throw new Error('usage: --add <id>,<id>… (comma-separated backend feature ids)');
      const add = addArg ? addArg.split(',').map((s) => s.trim()).filter(Boolean) : [];
      let commit = null;
      try { commit = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* no git: recorded without a commit */ }
      const r = recordShipped(name, { commit, add });
      console.log(r.added.length ? `recorded ${r.added.length} feature(s) in ${relative(ROOT, r.path)} (backend image builds '${r.backend}'): ${r.added.join(', ')} — commit it` : `${relative(ROOT, r.path)} already records every feature the '${r.backend}' backend image builds${add.length ? ' and every --add id' : ''}`);
    } else if (process.argv.includes('--deploy-check')) {
      const name = argAfter('--deploy-check');
      if (!name) throw new Error('usage: gen-distribution.mjs --deploy-check <distribution>');
      const { problems, backend } = deployCheck(name);
      if (problems.length) throw new Error(problems.join('\n'));
      console.log(backend === 'default'
        ? `✓ shipped-feature check (ADR 1241 Q5): the backend image builds 'default' (every eraser ships) — nothing to retain for '${name}'`
        : `✓ shipped-feature check (ADR 1241 Q5): '${name}' is deployable (backend image builds '${backend}')`);
    } else if (check) {
      const catErrors = checkBundleCatalog();
      if (catErrors.length > 0) throw new Error(`bundle catalog invalid:\n  ${catErrors.join('\n  ')}`);
      console.log('✓ bundle catalog: core dependsOn-closed, always-on ⊆ core unless no boot entry reaches it and it is not sold (ADR 1241 U1), no overlap, all ids resolve (sub-toggles ride their parent)');
      const derivedBackend = backendBuildDistribution();
      for (const dist of committedManifestNames()) {
        // ADR 1241 Q5 — the shipped-feature rules bind only the distribution the
        // backend image builds slimmed (every ledgered one when that is unknown).
        const r = generate(dist, { write: false, backend: backendIsSlimmed(dist, derivedBackend) && existsSync(ledgerPathFor(manifestPath(dist))) });
        const q5 = r.ledger ? `; shipped-feature ledger: ${r.retained.length} retained eraser-only (${r.retained.map((x) => x.id).join(', ') || 'none'})` : '';
        console.log(`✓ ${r.name}: ${r.generated ? `excludes BE ${r.excludedBackend.length} / FE ${r.excludedFrontend.length}; import closure: ${r.importClosureGuarded.length} guarded, ${r.importClosureBacklog.length} backlog site(s) still ship` : r.reason}${q5}`);
      }
      const ledgers = checkShippedLedgers();
      for (const n of ledgers.notes) console.log(`  note: ${n}`);
      if (ledgers.errors.length > 0) throw new Error(`shipped-feature ledgers invalid (ADR 1241 Q5):\n  ${ledgers.errors.join('\n  ')}`);
      console.log('✓ shipped-feature ledgers: readable, owned by a manifest, append-only (ADR 1241 Q5)');
      const ic = checkImportClosureList();
      if (ic.unlisted.length > 0 || ic.stale.length > 0 || ic.errors.length > 0) {
        const lines = [];
        if (ic.unlisted.length > 0) {
          lines.push(`${ic.unlisted.length} import edge(s) into an excludable or audited feature are not listed:`);
          for (const p of ic.unlisted) lines.push(`  ✗ ${p.file}:${p.lines.join(',')} imports '${p.feature}'`);
          lines.push('  Remove the import, guard it on the feature\'s toggle, or list it (with its reason) in scripts/distribution-import-closure.allowlist.json.');
        }
        if (ic.stale.length > 0) {
          lines.push(`${ic.stale.length} listed site(s) match no import: remove them (the list is shrink-only and exact):`);
          for (const s of ic.stale) lines.push(`  ✗ ${s.file} × '${s.feature}'`);
        }
        for (const e of ic.errors) lines.push(`✗ ${e}`);
        throw new Error(`import closure (ADR 1106 D4):\n  ${lines.join('\n  ')}`);
      }
      console.log(`✓ import closure (ADR 1106 D4): today's tree yields exactly the ${ic.count} listed site(s), at the ceiling of ${ic.ceiling} (${ic.ceilingBase})`);
      const cs = checkCoreSyncList();
      if (cs.errors.length > 0) throw new Error(`core sync (ADR 1241 Q18):\n  ${cs.errors.map((e) => `✗ ${e}`).join('\n  ')}`);
      console.log(`✓ core sync (ADR 1241 Q18): ${cs.coreSize} upstream core id(s) + ${cs.deltaSize} adopter delta id(s); ${cs.note}`);
      const cr = checkCoreReachabilityList();
      if (cr.errors.length > 0) {
        throw new Error(`core reachability (ADR 1241 D6 / U1, scripts/core-reachability.ledger.json):\n  ${cr.errors.map((e) => `✗ ${e}`).join('\n  ')}`);
      }
      const s = cr.summary;
      console.log(`✓ core reachability (ADR 1241 D6 / U1): a core-only build compiles ${s.total} non-core feature package(s) — ${s.host} imported by host code (${Object.entries(s.hostByLayer).map(([l, n]) => `${l} ${n}`).join(', ')}; ${s.hostSites} host module(s)), ${s.coreFeature} only by core features, ${s.transitive} only transitively; ${cr.unreachableCount} core id(s) reached from no boot entry; both lists exact (${cr.ceilingBase})`);
    } else {
      const name = process.env.OPENWOP_DISTRIBUTION ?? 'default';
      refuseForkProofBuild(name);
      // `--backend` (build.mjs): this registry is what a backend image builds, so
      // the ADR 1241 Q5 rules are enforced and retained erasers are appended.
      const r = generate(name, { backend: process.argv.includes('--backend') });
      console.log(r.generated ? `generated distribution '${r.name}' registries` : `distribution '${r.name}': ${r.reason}`);
      if (r.generated && r.importClosureBacklog.length > 0) {
        console.warn(`distribution '${r.name}': ${r.importClosureBacklog.length} listed import site(s) are unguarded and still ship the excluded package (ADR 1106 D4 backlog):`);
        for (const p of r.importClosureBacklog) console.warn(`  ${p.file}:${p.lines.join(',')} imports '${p.feature}'`);
      }
    }
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
}
