/**
 * Core reachability (ADR 1241 D6 / D1.4; core-shrink G1b + G2; user decision U1,
 * which amends ADR 1106 D3.1).
 *
 * #6704's import-closure check (`distribution-import-closure.mjs`) answers "which
 * import SITES break when a distribution excludes feature X", one feature at a
 * time. It cannot answer two questions the core shrink needs, because it reads
 * only the edges into feature packages, never the module graph:
 *
 *  - G1b, imports OF non-core code by core. Which non-core feature packages does
 *    a CORE-ONLY build compile? Core ships in every build, so whatever core
 *    imports ships too, and whatever that imports, transitively. MEASURED by the
 *    core review: about 30 non-core packages, 29 of them imported straight from
 *    `index.ts`, `host/` and `routes/`. That number is ADR 1241's P0 metric.
 *  - G2, the reachability criterion (U1). Core is the set reachable from the boot
 *    and entry graph, not "a feature with no toggle". Which core ids does NO boot
 *    entry reach (outside the registries)? Those are core by catalog only: the
 *    move backlog.
 *
 * The graph. Every non-test source module of a layer, each relative import
 * resolved to a file (a `.js` specifier to its `.ts`/`.tsx` source, a bare path
 * to `index.*`). Edges are #6704's `moduleEdges`: static, re-export, side-effect,
 * `import =` and dynamic `import()`, read from the TypeScript AST; type-only
 * imports are erased, so they are not edges. A dynamic import is an edge because
 * esbuild inlines it and vite ships it as a chunk (ADR 1106 D4 correction).
 *
 * Two walks per layer (backend `src/index.ts`; frontend `src/main.tsx`):
 *
 *  - R_entry: from the boot entries, never entering the feature REGISTRY
 *    (`features/index.ts`, `features/registry.ts`). The registry is how a
 *    distribution composes features, so a feature reached only through it is
 *    composed, not booted. This is U1's R.
 *  - R_core: R_entry plus everything reachable from each core feature's registry
 *    entry module. This is what a core-only distribution compiles.
 *
 * KNOWN LIMITS (each errs toward a smaller graph, so each is named):
 *  - `import.meta.glob` is not an edge. The frontend i18n loader globs every
 *    feature's catalog into lazy chunks (ADR 0630's open question on
 *    `i18n/resources.ts`); those catalogs are strings, not feature code.
 *  - Bare (package) specifiers are not followed: a feature package is never a
 *    bare specifier in this tree.
 *  - Registry coupling by id (artifact types, chain ids, tool ids) is invisible
 *    to any import graph (ADR 1241 D1.4's `requiresArtifactTypes`, separate).
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative, sep } from 'node:path';
import { moduleEdges, relativeSpecifierCandidates, registryDirToId } from './distribution-import-closure.mjs';

const CODE_EXT = /\.(m?js|tsx?)$/;

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '__tests__' || e.name === '__mocks__') continue;
      yield* walk(p);
    } else if (CODE_EXT.test(e.name) && !/\.d\.ts$/.test(e.name) && !/\.(test|spec)\.(m?js|tsx?)$/.test(e.name)) {
      yield p;
    }
  }
}

const isFile = (p) => existsSync(p) && statSync(p).isFile();

/** The source file a relative specifier names, or null (a JSON, CSS or asset
 *  import, or a path that does not exist). `.js` → `.ts`/`.tsx` (NodeNext style),
 *  extensionless → the file or its `index.*`. */
export function resolveSpecifier(fromFile, spec) {
  const abs = resolve(dirname(fromFile), spec);
  if (/\.(json|css|scss|svg|png|jpe?g|gif|webp|md|txt|html|woff2?)(\?.*)?$/i.test(abs)) return null;
  const candidates = [];
  if (/\.m?js$/.test(abs)) {
    const base = abs.replace(/\.m?js$/, '');
    candidates.push(`${base}.ts`, `${base}.tsx`, abs);
  } else if (/\.tsx?$/.test(abs)) {
    candidates.push(abs);
  } else {
    candidates.push(`${abs}.ts`, `${abs}.tsx`, `${abs}.js`, `${abs}.mjs`, join(abs, 'index.ts'), join(abs, 'index.tsx'), join(abs, 'index.js'));
  }
  for (const c of candidates) if (CODE_EXT.test(c) && isFile(c)) return c;
  return null;
}

/**
 * One layer's module graph: Map<absFile, Set<absFile>>. Every non-test source
 * module under `srcDir` is a node; unresolvable specifiers are dropped.
 */
export function moduleGraph(srcDir) {
  const graph = new Map();
  for (const file of walk(srcDir)) {
    const abs = resolve(file);
    const out = new Set();
    const src = readFileSync(abs, 'utf8');
    if (src.includes('./')) {
      for (const m of moduleEdges(src, abs)) {
        const to = resolveSpecifier(abs, m.spec);
        if (to !== null && to !== abs) out.add(to);
      }
    }
    graph.set(abs, out);
  }
  return graph;
}

/** BFS from `entries`, never entering a file `stop(file)` accepts. Returns the reached set
 *  and, for each reached file, the file that first reached it (for a path). */
export function reach(graph, entries, stop = () => false) {
  const seen = new Set();
  const parent = new Map();
  const queue = [];
  for (const e of entries) {
    if (stop(e) || seen.has(e)) continue;
    seen.add(e);
    queue.push(e);
  }
  while (queue.length > 0) {
    const f = queue.shift();
    for (const to of graph.get(f) ?? []) {
      if (seen.has(to) || stop(to)) continue;
      seen.add(to);
      parent.set(to, f);
      queue.push(to);
    }
  }
  return { seen, parent };
}

/**
 * The files `reach(moduleGraph(srcDir), entries, stop).seen` holds, without building
 * the graph: only a file the walk reaches can matter, and a reached file is parsed
 * only while one of its relative specifiers could still add a file.
 *
 * Exact, not an estimate. `relativeSpecifierCandidates` returns every specifier an
 * edge can carry (null = parse to know), so when each one is seen, stopped or
 * unresolvable, the parse could add nothing. Files are taken smallest first: by the
 * time the big ones come up, most of what they import has been seen. Order cannot
 * change the set.
 */
export function reachedFiles(srcDir, entries, stop = () => false) {
  const nodes = new Set();
  for (const file of walk(srcDir)) nodes.add(resolve(file));
  const seen = new Set();
  const pending = []; // { file, src }, sorted by length, longest first
  const add = (file) => {
    if (seen.has(file) || stop(file)) return;
    seen.add(file);
    if (!nodes.has(file)) return; // outside the graph (a test helper, another tree): no edges out
    const src = readFileSync(file, 'utf8');
    if (!src.includes('./')) return;
    let lo = 0;
    let hi = pending.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pending[mid].src.length > src.length) lo = mid + 1; else hi = mid;
    }
    pending.splice(lo, 0, { file, src });
  };
  const adds = (from, spec) => {
    const to = resolveSpecifier(from, spec);
    return to !== null && !seen.has(to) && !stop(to);
  };
  for (const e of entries) add(e);
  while (pending.length > 0) {
    const { file, src } = pending.pop();
    const candidates = relativeSpecifierCandidates(src);
    if (candidates !== null && !candidates.some((spec) => adds(file, spec))) continue;
    for (const m of moduleEdges(src, file)) {
      const to = resolveSpecifier(file, m.spec);
      if (to !== null) add(to);
    }
  }
  return seen;
}

/** `features/<dir>/…` → feature id through the layer's registry, else null. */
export function featureOwner(featuresDir, dirToId) {
  return (abs) => {
    if (!abs.startsWith(featuresDir + sep)) return null;
    const parts = relative(featuresDir, abs).split(sep);
    return parts.length < 2 ? null : (dirToId.get(parts[0]) ?? null);
  };
}

/** Registry `import { xFeature } from '<path>'` → { id, file } (the entry module). */
export function registryEntryModules(registryFile) {
  const out = [];
  const src = readFileSync(registryFile, 'utf8');
  for (const m of src.matchAll(/import \{ (\w+)Feature \} from '(\.[^']+)'/g)) {
    const file = resolveSpecifier(registryFile, m[2]);
    if (file !== null) out.push({ id: m[1].replace(/([A-Z])/g, (c) => `-${c.toLowerCase()}`), file });
  }
  return out;
}

export const LAYERS = [
  { layer: 'backend', srcDir: 'backend/typescript/src', registry: 'backend/typescript/src/features/index.ts', entries: ['backend/typescript/src/index.ts'] },
  { layer: 'frontend', srcDir: 'frontend/react/src', registry: 'frontend/react/src/features/registry.ts', secondaryRegistries: ['frontend/react/src/features/dashboardTiles.registry.ts'], entries: ['frontend/react/src/main.tsx'] },
];

/** One layer's paths, and the files no walk may enter. */
function layerPaths(root, L) {
  const registry = resolve(root, L.registry);
  const srcDir = resolve(root, L.srcDir);
  // Never enter the registry (composition, not boot) or adopter code (ADR 1031:
  // an adopter's own imports are not upstream's to list; generation checks them).
  const adopterDir = resolve(srcDir, 'adopter');
  // Secondary registries are composition too: gen-distribution filters them per
  // build (the dashboard tile registry, core-shrink S8), so their imports are not core's.
  const registries = new Set([registry, ...(L.secondaryRegistries ?? []).map((r) => resolve(root, r))]);
  return { registry, srcDir, featuresDir: resolve(srcDir, 'features'), stop: (f) => registries.has(f) || f.startsWith(adopterDir + sep) };
}

const noEntry = (L) => new Error(`core reachability: no entry module for the ${L.layer} layer (${L.entries.join(', ')})`);

/**
 * `entryReachableIds(analyzeCoreReachability(…))` at a fraction of the cost: the ids
 * each layer's boot walk reaches, and nothing else. The catalog check needs only this.
 */
export function bootReachableIds({ root, layers = LAYERS }) {
  const ids = new Set();
  for (const L of layers) {
    const { registry, srcDir, featuresDir, stop } = layerPaths(root, L);
    if (!existsSync(registry)) continue;
    const owner = featureOwner(featuresDir, registryDirToId(readFileSync(registry, 'utf8')));
    const entries = L.entries.map((e) => resolve(root, e)).filter(isFile);
    if (entries.length === 0) throw noEntry(L);
    for (const f of reachedFiles(srcDir, entries, stop)) {
      const id = owner(f);
      if (id !== null) ids.add(id);
    }
  }
  return ids;
}

/**
 * Per layer: the features each walk touches, and HOW each non-core feature in
 * R_core is first reached:
 *   - 'host':         a non-feature module in R_core imports it directly
 *                     (`index.ts`, `host/`, `routes/`, the frontend shell);
 *   - 'core-feature': no host module does, but a core feature's module does;
 *   - 'transitive':   only other non-core packages import it.
 * Returns { layers: [{ layer, entryFeatures, coreFeatures, via: Map<id, kind>,
 * hostSites: Map<id, file[]> }] } with repo-relative paths.
 */
export function analyzeCoreReachability({ root, core, layers = LAYERS }) {
  const coreSet = new Set(core);
  const out = [];
  for (const L of layers) {
    const { registry, srcDir, featuresDir, stop } = layerPaths(root, L);
    if (!existsSync(registry)) continue;
    const owner = featureOwner(featuresDir, registryDirToId(readFileSync(registry, 'utf8')));
    const graph = moduleGraph(srcDir);
    const entries = L.entries.map((e) => resolve(root, e)).filter((e) => graph.has(e));
    if (entries.length === 0) throw noEntry(L);
    const rEntry = reach(graph, entries, stop);
    const coreEntries = registryEntryModules(registry).filter((e) => coreSet.has(e.id)).map((e) => e.file);
    const rCore = reach(graph, [...entries, ...coreEntries], stop);
    const featuresOf = (set) => {
      const ids = new Set();
      for (const f of set) {
        const id = owner(f);
        if (id !== null) ids.add(id);
      }
      return ids;
    };
    const via = new Map();
    const hostSites = new Map();
    const rank = { host: 0, 'core-feature': 1, transitive: 2 };
    for (const from of rCore.seen) {
      const fromId = owner(from);
      for (const to of graph.get(from) ?? []) {
        if (stop(to)) continue;
        const id = owner(to);
        if (id === null || id === fromId || coreSet.has(id)) continue;
        const kind = fromId === null ? 'host' : coreSet.has(fromId) ? 'core-feature' : 'transitive';
        if (!via.has(id) || rank[kind] < rank[via.get(id)]) via.set(id, kind);
        if (kind === 'host') {
          if (!hostSites.has(id)) hostSites.set(id, []);
          hostSites.get(id).push(relative(root, from).split(sep).join('/'));
        }
      }
    }
    for (const sites of hostSites.values()) sites.sort();
    out.push({ layer: L.layer, entryFeatures: featuresOf(rEntry.seen), coreFeatures: featuresOf(rCore.seen), via, hostSites });
  }
  return { layers: out };
}

/**
 * Read and validate the ledger:
 *   { coreClosure:      { ceilingHistory, features: { <id>: { why, via: { <layer>: kind } } } },
 *     unreachableCore:  { ceilingHistory, features: { <id>: { why, disposition: "stays" | "moves" } } } }
 * Throws on a malformed file (every entry needs a reason; every list a ceiling).
 */
export function loadCoreReachabilityLedger(path) {
  if (!existsSync(path)) throw new Error(`core reachability ledger missing: ${path}`);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const errors = [];
  const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
  const kinds = new Set(['host', 'core-feature', 'transitive']);
  for (const key of ['coreClosure', 'unreachableCore']) {
    const sec = parsed[key];
    if (!sec || typeof sec !== 'object') { errors.push(`${key} is missing`); continue; }
    const hist = Array.isArray(sec.ceilingHistory) ? sec.ceilingHistory : [];
    if (hist.length === 0) errors.push(`${key}.ceilingHistory is empty: the list size must be recorded, with a reason`);
    for (const c of hist) {
      if (!nonEmpty(c.date) || !Number.isInteger(c.count) || c.count < 0 || !nonEmpty(c.why)) {
        errors.push(`${key}.ceilingHistory record ${JSON.stringify(c)} needs a date, an integer count and a why`);
      }
    }
    if (!sec.features || typeof sec.features !== 'object') errors.push(`${key}.features is missing`);
  }
  for (const [id, e] of Object.entries(parsed.coreClosure?.features ?? {})) {
    if (!nonEmpty(e?.why)) errors.push(`coreClosure '${id}' has no why`);
    const v = e?.via;
    if (!v || typeof v !== 'object' || Object.keys(v).length === 0) errors.push(`coreClosure '${id}' has no via (layer → host | core-feature | transitive)`);
    else for (const [layer, kind] of Object.entries(v)) if (!kinds.has(kind)) errors.push(`coreClosure '${id}' via.${layer} = '${kind}' is not host, core-feature or transitive`);
  }
  for (const [id, e] of Object.entries(parsed.unreachableCore?.features ?? {})) {
    if (!nonEmpty(e?.why)) errors.push(`unreachableCore '${id}' has no why`);
    if (e?.disposition !== 'stays' && e?.disposition !== 'moves') errors.push(`unreachableCore '${id}' needs a disposition: 'stays' or 'moves'`);
  }
  if (errors.length > 0) throw new Error(`core reachability ledger invalid (${path}):\n  ${errors.join('\n  ')}`);
  return parsed;
}

function ceilingErrors(key, count, hist) {
  const last = hist[hist.length - 1];
  if (last === undefined) return [];
  if (count > last.count) return [`${key} lists ${count} entries, above its ceiling of ${last.count}: it is shrink-only. Remove the edge, or append a ${key}.ceilingHistory record { date, count: ${count}, why } that says why it must grow`];
  if (count < last.count) return [`${key} lists ${count} entries, below its ceiling of ${last.count}: append a ${key}.ceilingHistory record { date, count: ${count}, why } so the lower ceiling holds`];
  return [];
}

/**
 * Today's analysis against the ledger, exactly.
 *  - coreClosure: the non-core features R_core touches (either layer) must be
 *    exactly the listed ids, each with exactly the listed `via` per layer. So a
 *    NEW host import of a package that was only transitively compiled fails too:
 *    it is a new import OF non-core code by core.
 *  - unreachableCore: the core ids that neither layer's R_entry touches must be
 *    exactly the listed ids. A new core id must be boot-reachable or listed with
 *    its reason (U1); a listed id that became reachable, or left core, is stale.
 * Both lists are shrink-only: their size must equal their last ceiling record.
 */
export function checkCoreReachability({ analysis, core, ledger }) {
  const coreSet = new Set(core);
  const errors = [];
  // coreClosure
  const found = new Map(); // id → { layer: kind }
  for (const L of analysis.layers) {
    for (const [id, kind] of L.via) {
      if (!found.has(id)) found.set(id, {});
      found.get(id)[L.layer] = kind;
    }
  }
  const listed = ledger.coreClosure.features;
  const fmtVia = (v) => Object.entries(v).sort().map(([l, k]) => `${l}:${k}`).join(', ');
  for (const [id, v] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
    const e = listed[id];
    if (e === undefined) errors.push(`coreClosure: non-core '${id}' compiles into a core-only build (${fmtVia(v)}) and is not listed. Remove the import from core, or list it with its reason`);
    else if (fmtVia(e.via) !== fmtVia(v)) errors.push(`coreClosure: '${id}' is reached ${fmtVia(v)}, but the ledger says ${fmtVia(e.via)}. A move toward 'host' is a new import of non-core code by core; a move away is progress: update the entry either way`);
  }
  for (const id of Object.keys(listed).sort()) {
    if (!found.has(id)) errors.push(`coreClosure: '${id}' is listed but no longer compiles into a core-only build: remove it (the list is exact)`);
  }
  errors.push(...ceilingErrors('coreClosure', Object.keys(listed).length, ledger.coreClosure.ceilingHistory));
  // unreachableCore
  const reached = new Set();
  for (const L of analysis.layers) for (const id of L.entryFeatures) reached.add(id);
  const unreachable = [...coreSet].filter((id) => !reached.has(id)).sort();
  const listedU = ledger.unreachableCore.features;
  for (const id of unreachable) {
    if (!Object.hasOwn(listedU, id)) errors.push(`unreachableCore: core '${id}' is reached from no boot entry (only through the registry), so U1 does not make it core. Move it out of core, or list it with the reason it must stay`);
  }
  for (const id of Object.keys(listedU).sort()) {
    // A `moves` entry may outlive the move: it is the record that let an
    // always-on feature leave core (gen-distribution checkBundleCatalog).
    if (!coreSet.has(id)) {
      if (listedU[id].disposition !== 'moves') errors.push(`unreachableCore: '${id}' is listed as staying core but is not core: remove it, or record disposition 'moves'`);
    } else if (reached.has(id)) errors.push(`unreachableCore: '${id}' is listed but is now reached from a boot entry: remove it (the list is exact)`);
  }
  errors.push(...ceilingErrors('unreachableCore', Object.keys(listedU).length, ledger.unreachableCore.ceilingHistory));
  return { errors, closure: found, unreachable };
}

/** Counts for the gate log: non-core features a core-only build compiles, split
 *  by how they are reached, and the host import sites behind the 'host' ones. */
export function summarize(analysis) {
  const byKind = { host: new Set(), 'core-feature': new Set(), transitive: new Set() };
  const best = new Map();
  const rank = { host: 0, 'core-feature': 1, transitive: 2 };
  let hostSites = 0;
  for (const L of analysis.layers) {
    for (const [id, kind] of L.via) if (!best.has(id) || rank[kind] < rank[best.get(id)]) best.set(id, kind);
    for (const s of L.hostSites.values()) hostSites += new Set(s).size;
  }
  for (const [id, kind] of best) byKind[kind].add(id);
  const hostByLayer = {};
  for (const L of analysis.layers) hostByLayer[L.layer] = [...L.via.values()].filter((k) => k === 'host').length;
  return { total: best.size, host: byKind.host.size, coreFeature: byKind['core-feature'].size, transitive: byKind.transitive.size, hostSites, hostByLayer };
}

/** The ADR 1241 / U1 reading of "core": ids each layer's boot walk reaches. */
export function entryReachableIds(analysis) {
  const ids = new Set();
  for (const L of analysis.layers) for (const id of L.entryFeatures) ids.add(id);
  return ids;
}
