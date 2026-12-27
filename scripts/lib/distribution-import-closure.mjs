/**
 * The D4 import-closure check (ADR 1106 D4 / P3, ADR 1236 PR 9).
 *
 * `gen-distribution.mjs` excludes a feature by dropping its entry from the two
 * registries. That stops the feature from REGISTERING (no routes, no toggles, no
 * daemons). It does not stop code that stays in the build from IMPORTING the
 * feature's package: the bundler follows the import, the package ships, and the
 * importing code calls into a feature whose routes, storage and toggles were never
 * registered. The `dependsOn` closure cannot see that, because `dependsOn` is a
 * declaration and an import is not.
 *
 * Two checks, both driven from `gen-distribution.mjs`:
 *
 *  1. GENERATION (`generate(name)`). For the distribution's excluded set, every
 *     import edge from a module that STAYS into an excluded feature's package
 *     must be listed in `scripts/distribution-import-closure.allowlist.json`.
 *     An unlisted edge fails generation. A listed edge is either a GUARDED site
 *     (the entry names the guard and the test that proves it) or a BACKLOG site
 *     (known, unguarded, listed with its reason); generation returns the backlog
 *     edges it hit so the caller can print them.
 *  2. INVENTORY (`--check`). Today's tree must yield EXACTLY the allowlist: a new
 *     edge into an excludable or audited feature is unlisted (fail), and a listed
 *     site that no longer exists is stale (fail, remove it). The list's size must
 *     equal the last `ceilingHistory` record, and every record carries a reason,
 *     so the list cannot grow without one.
 *
 * What counts as an edge. Relative specifiers, in every form a bundler follows:
 * `import … from`, `export … from`, side-effect `import '…'`, `import x =
 * require('…')`, and `import('…')`. Edges are read from the TypeScript AST
 * (`ts.createSourceFile`), never a regex: a regex over source text let a comment
 * or a semicolon-less type swallow the real import after it (#6704 review).
 * A dynamic import is an edge: esbuild inlines it into the single backend bundle
 * and vite emits it as a chunk, so it ships the package exactly like a static one
 * (see the 2026-12-08 correction in ADR 1106 D4). An import erased at compile time
 * is NOT an edge: `import type` / `export type`, and a named clause whose every
 * specifier is `type X`. Comments are not code, so they hold no edges.
 *
 * Which edges can break.
 *   - The importer stays: it is not inside the excluded package itself.
 *   - The importer does not declare the target in `dependsOn` (directly or
 *     transitively). Such an importer cannot stay while its target goes: the
 *     dependsOn closure check refuses that manifest first.
 * Every non-test source module counts, reachable from an entry or not. That is
 * conservative: a false positive costs an allowlist entry, a false negative ships
 * a dead package.
 *
 * Feature packages. `features/<dir>/…`, mapped to a feature id through the tree's
 * own registry (`import { <camel>Feature } from './<dir>/…'`), so `<dir>` means
 * the same thing here as it does to the generator. A `features/<dir>` its registry
 * does not name has no id; no manifest can exclude it, so edges into it are out of
 * scope.
 *
 * Importers. Every backend module. On the frontend, modules inside `src/features/`
 * and `src/adopter/`: frontend importers elsewhere (App.tsx, chat/, i18n/) are
 * ADR 0630 layer 1's (`check-feature-import-boundary.mjs`, its own allowlist), and
 * this check takes the feature→feature edges that gate left open.
 *
 * Adopter code (`src/adopter/**`, ADR 1031) always ships, so generation checks its
 * edges like any other; the INVENTORY leaves it out, because the allowlist is
 * upstream data and an adopter's own imports are not upstream's to list.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, dirname, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The TypeScript compiler, from whichever workspace has it installed (the
 *  backend's, else the frontend's: a frontend-only install runs this too, from
 *  its prebuild). Loaded on first scan, so a build that excludes nothing never
 *  needs it. */
let tsModule;
function typescript() {
  if (tsModule) return tsModule;
  for (const pkg of ['backend/typescript/package.json', 'frontend/react/package.json']) {
    const at = join(REPO, pkg);
    if (!existsSync(at)) continue;
    try {
      tsModule = createRequire(at)('typescript');
      return tsModule;
    } catch {
      // not installed in this workspace; try the next
    }
  }
  throw new Error('distribution import closure: the typescript package is not installed in backend/typescript or frontend/react (run npm ci there)');
}

const camelToKebab = (s) => s.replace(/([A-Z])/g, (c) => `-${c.toLowerCase()}`);

/** Registry `features/<dir>` → feature id, from `import { <camel>Feature } from './<dir>/…'`. */
export function registryDirToId(registrySource) {
  const map = new Map();
  for (const m of registrySource.matchAll(/import \{ (\w+)Feature \} from '\.\/([^/']+)\//g)) {
    map.set(m[2], camelToKebab(m[1]));
  }
  return map;
}

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '__tests__' || e.name === '__mocks__') continue;
      yield* walk(p);
    } else if (/\.(m?js|tsx?)$/.test(e.name) && !/\.d\.ts$/.test(e.name) && !/\.(test|spec)\.(m?js|tsx?)$/.test(e.name)) {
      yield p;
    }
  }
}

/**
 * Every relative module specifier a bundler follows out of `src`, from the AST:
 * [{ spec, pos, dynamic }]. Type-only imports and re-exports are left out (the
 * compiler erases them): `import type`, `export type`, and a named clause whose
 * every element is `type X`.
 */
export function moduleEdges(src, fileName) {
  // Memoised per process on (fileName, sha1 of the exact source text), so the
  // answer is a pure function of its two inputs and an edited file always
  // re-parses. Two walks parse the same files: the core-reachability graph
  // (`moduleGraph`, every module) and the import-closure scan (`scanTree`, the
  // `features/` subset). MEASURED 2026-12-18 on 8 cores at load ~11: the graph
  // 6.6 s, the scan 3.9 s, almost all of it the TypeScript parse. Each core-shrink
  // test file runs both, so the scan was paid twice per file.
  const key = `${fileName}\0${createHash('sha1').update(src).digest('hex')}`;
  const hit = edgeMemo.get(key);
  if (hit) return hit.map((e) => ({ ...e }));
  const edges = parseModuleEdges(src, fileName);
  edgeMemo.set(key, edges);
  return edges.map((e) => ({ ...e }));
}

const edgeMemo = new Map();

function parseModuleEdges(src, fileName) {
  const ts = typescript();
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : /\.m?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  // No JSDoc: a comment holds no edge, and parsing them is time spent on every file.
  const sf = ts.createSourceFile(fileName, src, { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone }, false, kind);
  const out = [];
  const isRelSpec = (node) => node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && /^\.\.?\//.test(node.text);
  const allTypeElements = (els) => els.length > 0 && els.every((e) => e.isTypeOnly);
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const c = node.importClause;
      const typeOnly = c !== undefined && (c.isTypeOnly
        || (c.name === undefined && c.namedBindings !== undefined && ts.isNamedImports(c.namedBindings) && allTypeElements(c.namedBindings.elements)));
      if (!typeOnly && isRelSpec(node.moduleSpecifier)) out.push({ spec: node.moduleSpecifier.text, pos: node.getStart(sf), dynamic: false });
    } else if (ts.isExportDeclaration(node)) {
      const typeOnly = node.isTypeOnly
        || (node.exportClause !== undefined && ts.isNamedExports(node.exportClause) && allTypeElements(node.exportClause.elements));
      if (!typeOnly && isRelSpec(node.moduleSpecifier)) out.push({ spec: node.moduleSpecifier.text, pos: node.getStart(sf), dynamic: false });
    } else if (ts.isImportEqualsDeclaration(node)) {
      const ref = node.moduleReference;
      if (!node.isTypeOnly && ts.isExternalModuleReference(ref) && isRelSpec(ref.expression)) out.push({ spec: ref.expression.text, pos: node.getStart(sf), dynamic: false });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && isRelSpec(node.arguments[0])) {
      out.push({ spec: node.arguments[0].text, pos: node.getStart(sf), dynamic: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out.map((e) => ({ ...e, line: sf.getLineAndCharacterOfPosition(e.pos).line + 1 }));
}

/**
 * A text-level SUPERSET of the specifiers `moduleEdges` can return, used only to
 * decide whether a file needs the AST parse at all. It never produces an edge:
 * a file it passes is parsed exactly as before, so the edges (and their lines)
 * come from the AST alone.
 *
 * Why it is a superset. Every edge's specifier is a string or no-substitution
 * template literal whose cooked text starts with `.`, so its raw text starts
 * with `.` or with an escape (`\`). For each quote character q, `REL_SPEC_RES`
 * matches from every q followed by either, up to the next q or backslash. A
 * match never consumes a q, so every q in the file is tried as an opening
 * quote, and no earlier match can swallow a literal's opening quote (the #6704
 * failure). For an unescaped q-literal the capture therefore ends exactly at
 * its closing quote and IS its cooked text, and `keeps` is asked the same
 * question the scan asks of the edge. A capture holding a backslash
 * (`'..\x2f…'`, `'\x2e./…'`) or a CR (a template normalises CRLF) may differ
 * from the cooked text, so the file is parsed. Comments, regexes and prose only
 * add candidates, never remove one.
 *
 * MEASURED 2026-12-22 at load ~20: the scan's output on the real tree is
 * identical with and without it, it parses about half the bytes it used to,
 * and a `scanTree` takes ~30% less CPU. The parse was ~80% of that scan, which
 * `check-feature-import-boundary` pays in-process and again in its sabotage
 * child.
 */
const REL_SPEC_RES = [/'([.\\][^'\\]*\\?)/g, /"([.\\][^"\\]*\\?)/g, /`([.\\][^`\\]*\\?)/g];
export function mayHaveCrossFeatureEdge(src, keeps) {
  const candidates = relativeSpecifierCandidates(src);
  return candidates === null || candidates.some(keeps);
}

/** That superset itself: every relative specifier `moduleEdges(src)` can return, or
 *  null when only the parse can say (an escape or a CR in a candidate). */
export function relativeSpecifierCandidates(src) {
  const out = new Set();
  for (const re of REL_SPEC_RES) {
    for (const m of src.matchAll(re)) {
      if (/[\\\r]/.test(m[1])) return null;
      if (/^\.\.?\//.test(m[1])) out.add(m[1]);
    }
  }
  return [...out];
}

/**
 * Every import edge into a registered feature package from a module outside
 * that package. Returns [{ file (repo-relative), line, spec, target (id),
 * from (importer's feature id, or null), adopter (importer under src/adopter/),
 * dynamic }]. `alsoRegistries` are further modules gen-distribution filters per
 * distribution exactly like `registryFile` (core-shrink S8: the dashboard tile
 * registry), so their imports are skipped the same way.
 */
export function scanImportEdges({ root, srcDir, registryFile, featureImportersOnly = false, alsoRegistries = [] }) {
  const featuresDir = resolve(srcDir, 'features');
  const adopterDir = resolve(srcDir, 'adopter');
  const registry = resolve(registryFile);
  const filtered = new Set(alsoRegistries.map((f) => resolve(f)));
  const dirToId = registryDirToId(readFileSync(registry, 'utf8'));
  const ownerOf = (abs) => {
    if (!abs.startsWith(featuresDir + sep)) return null;
    const parts = relative(featuresDir, abs).split(sep);
    return parts.length < 2 ? null : (dirToId.get(parts[0]) ?? null);
  };
  const edges = [];
  for (const file of walk(srcDir)) {
    const abs = resolve(file);
    if (abs === registry || filtered.has(abs) || /\.distribution\.tsx?$/.test(abs)) continue;
    const from = ownerOf(abs);
    const adopter = abs.startsWith(adopterDir + sep);
    if (featureImportersOnly && from === null && !adopter && !abs.startsWith(featuresDir + sep)) continue;
    const src = readFileSync(file, 'utf8');
    // Cheap prefilter: an edge into a feature package needs `features/` in the
    // specifier, or (from inside src/features/) a `../` sibling path.
    if (!src.includes('features/') && !(abs.startsWith(featuresDir + sep) && src.includes('../'))) continue;
    // Exact prefilter: skip the TypeScript parse when no relative specifier in
    // the file could survive the `target` test below. See mayHaveCrossFeatureEdge.
    if (!mayHaveCrossFeatureEdge(src, (spec) => {
      const target = ownerOf(resolve(dirname(abs), spec));
      return target !== null && target !== from;
    })) continue;
    for (const m of moduleEdges(src, abs)) {
      const target = ownerOf(resolve(dirname(abs), m.spec));
      if (target === null || target === from) continue;
      edges.push({ file: relative(root, abs).split(sep).join('/'), line: m.line, spec: m.spec, target, from, adopter, dynamic: m.dynamic });
    }
  }
  return edges;
}

/** Both trees' edges, each against its own registry. */
export function scanTree(root) {
  const out = [];
  for (const [srcDir, registryFile, featureImportersOnly, alsoRegistries] of [
    ['backend/typescript/src', 'backend/typescript/src/features/index.ts', false, []],
    // core-shrink S8: the dashboard tile registry is filtered like registry.ts.
    ['frontend/react/src', 'frontend/react/src/features/registry.ts', true, ['frontend/react/src/features/dashboardTiles.registry.ts']],
  ]) {
    if (!existsSync(join(root, registryFile))) continue;
    out.push(...scanImportEdges({ root, srcDir: join(root, srcDir), registryFile: join(root, registryFile), featureImportersOnly, alsoRegistries: alsoRegistries.map((f) => join(root, f)) }));
  }
  return out;
}

/** `dependsOn` edges → a predicate "does `from` declare `target`, directly or
 *  transitively". Such an edge cannot break: the closure check refuses any
 *  manifest that drops the target and keeps the importer. */
export function declaredDependency(dependsOn) {
  const memo = new Map();
  const reach = (id) => {
    if (memo.has(id)) return memo.get(id);
    const seen = new Set();
    const stack = [...(dependsOn[id] ?? [])];
    while (stack.length > 0) {
      const d = stack.pop();
      if (seen.has(d)) continue;
      seen.add(d);
      stack.push(...(dependsOn[d] ?? []));
    }
    memo.set(id, seen);
    return seen;
  };
  return (from, target) => from !== null && reach(from).has(target);
}

/**
 * The edges that break when `excluded` leaves the build: the target is
 * excluded, the importer stays, and the importer does not declare the target.
 * One entry per (file, feature), with every line that makes the edge.
 */
export function closureEdges(edges, excluded, declared = () => false) {
  const pairs = new Map();
  for (const e of edges) {
    if (!excluded.has(e.target)) continue;
    if (e.from !== null && excluded.has(e.from)) continue; // leaves with its package
    if (declared(e.from, e.target)) continue;
    const key = `${e.file}\u0000${e.target}`;
    const p = pairs.get(key) ?? { file: e.file, feature: e.target, lines: [] };
    p.lines.push(e.line);
    pairs.set(key, p);
  }
  return [...pairs.values()].sort((a, b) => a.file.localeCompare(b.file) || a.feature.localeCompare(b.feature));
}

/**
 * Read and validate the allowlist:
 *   { ceilingHistory: [{ date, count, why }],
 *     auditCore: { <core id>: <why it is audited> },
 *     features: { <id>: { why, sites: [ "<file>" | { file, guard, test } ] } } }
 * A string site is BACKLOG (known, unguarded). An object site is GUARDED and
 * names its guard and the repo-relative test file that proves it, which must
 * exist. Returns { ceilingHistory, auditCore, sites: Map<"file\0feature", site> }.
 */
export function loadImportClosureAllowlist(path, root) {
  if (!existsSync(path)) throw new Error(`import-closure allowlist missing: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const errors = [];
  const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
  const ceilingHistory = Array.isArray(parsed.ceilingHistory) ? parsed.ceilingHistory : [];
  if (ceilingHistory.length === 0) errors.push('ceilingHistory is empty: the list size must be recorded, with a reason');
  for (const c of ceilingHistory) {
    if (!nonEmpty(c.date) || !Number.isInteger(c.count) || c.count < 0 || !nonEmpty(c.why)) {
      errors.push(`ceilingHistory record ${JSON.stringify(c)} needs a date, an integer count and a why`);
    }
  }
  const auditCore = parsed.auditCore && typeof parsed.auditCore === 'object' ? parsed.auditCore : {};
  for (const [id, why] of Object.entries(auditCore)) if (!nonEmpty(why)) errors.push(`auditCore '${id}' has no reason`);
  const sites = new Map();
  for (const [feature, group] of Object.entries(parsed.features ?? {})) {
    if (!nonEmpty(group?.why)) errors.push(`features['${feature}'] has no why`);
    if (!Array.isArray(group?.sites) || group.sites.length === 0) errors.push(`features['${feature}'] lists no sites (remove the group)`);
    for (const s of group?.sites ?? []) {
      const site = typeof s === 'string' ? { file: s, feature, guarded: false } : { ...s, feature, guarded: true };
      if (!nonEmpty(site.file)) { errors.push(`features['${feature}'] has a site with no file`); continue; }
      if (site.guarded) {
        if (!nonEmpty(site.guard) || !nonEmpty(site.test)) errors.push(`guarded site ${site.file} × '${feature}' must name its guard and its test`);
        else if (root !== undefined && !existsSync(join(root, site.test))) errors.push(`guarded site ${site.file} × '${feature}' names a test that does not exist: ${site.test}`);
      }
      const key = `${site.file}\u0000${feature}`;
      if (sites.has(key)) errors.push(`site ${site.file} × '${feature}' is listed twice`);
      sites.set(key, site);
    }
  }
  if (errors.length > 0) throw new Error(`import-closure allowlist invalid (${path}):\n  ${errors.join('\n  ')}`);
  return { ceilingHistory, auditCore, sites };
}

/** GENERATION: split a distribution's closure edges into unlisted (violations),
 *  guarded and backlog. */
export function checkImportClosure({ edges, excluded, declared, allowlist }) {
  const violations = [];
  const guarded = [];
  const backlog = [];
  for (const p of closureEdges(edges, excluded, declared)) {
    const site = allowlist.sites.get(`${p.file}\u0000${p.feature}`);
    if (site === undefined) violations.push(p);
    else (site.guarded ? guarded : backlog).push(p);
  }
  return { violations, guarded, backlog };
}

/**
 * INVENTORY: today's edges into `universe` (every excludable feature plus the
 * audited core) against the allowlist, exactly. Adopter importers are left out.
 * Returns { unlisted, stale, count, ceiling, errors }.
 */
export function checkImportClosureInventory({ edges, universe, declared, allowlist }) {
  // Each feature is judged ALONE (excluded by itself), so an importer that is
  // also in `universe` still counts: an adopter may exclude one without the other.
  const byTarget = new Map();
  for (const e of edges) {
    if (e.adopter || !universe.has(e.target)) continue;
    if (!byTarget.has(e.target)) byTarget.set(e.target, []);
    byTarget.get(e.target).push(e);
  }
  const found = [];
  for (const [target, es] of byTarget) found.push(...closureEdges(es, new Set([target]), declared));
  const listed = new Set(allowlist.sites.keys());
  const seen = new Set();
  const unlisted = [];
  for (const p of found) {
    const key = `${p.file}\u0000${p.feature}`;
    seen.add(key);
    if (!listed.has(key)) unlisted.push(p);
  }
  const stale = [...allowlist.sites.values()].filter((s) => !seen.has(`${s.file}\u0000${s.feature}`));
  const count = allowlist.sites.size;
  const last = allowlist.ceilingHistory[allowlist.ceilingHistory.length - 1];
  const errors = [];
  if (last !== undefined && count > last.count) {
    errors.push(`the allowlist lists ${count} sites, above its ceiling of ${last.count}: it is shrink-only. Remove the import, or append a ceilingHistory record { date, count: ${count}, why } that says why it must grow`);
  } else if (last !== undefined && count < last.count) {
    errors.push(`the allowlist lists ${count} sites, below its ceiling of ${last.count}: append a ceilingHistory record { date, count: ${count}, why } so the lower ceiling holds`);
  }
  return { unlisted: unlisted.sort((a, b) => a.file.localeCompare(b.file) || a.feature.localeCompare(b.feature)), stale, count, ceiling: last?.count, errors };
}

/**
 * The ceiling history only grows: the records committed on the base branch must
 * be a prefix of the current ones, unchanged. Otherwise a raise could rewrite the
 * last record instead of appending one with its reason. `committed` is the base
 * branch's allowlist JSON (parsed), or undefined when it has none.
 */
export function ceilingHistoryPrefixErrors(committed, current) {
  const base = Array.isArray(committed?.ceilingHistory) ? committed.ceilingHistory : [];
  const errors = [];
  if (current.length < base.length) {
    errors.push(`ceilingHistory has ${current.length} record(s), fewer than the ${base.length} on the base branch: records are appended, never removed`);
  }
  for (let i = 0; i < Math.min(base.length, current.length); i++) {
    const a = base[i];
    const b = current[i];
    if (a.date !== b.date || a.count !== b.count || a.why !== b.why) {
      errors.push(`ceilingHistory record ${i} differs from the base branch's (${JSON.stringify(a)} → ${JSON.stringify(b)}): append a new record instead of editing one`);
    }
  }
  return errors;
}

export function formatViolations(name, violations) {
  return `distribution '${name}' violates the import closure (ADR 1106 D4): code that stays in the build imports an excluded feature's package, so the package ships with its routes unregistered:\n  `
    + violations.map((v) => `${v.file}:${v.lines.join(',')} imports '${v.feature}' (excluded)`).join('\n  ')
    + '\n  Guard the call on the feature\'s toggle and list the site in scripts/distribution-import-closure.allowlist.json with its guard and test, include the feature, or remove the import.';
}
