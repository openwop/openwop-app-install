#!/usr/bin/env node
/**
 * Touched-route e2e selection: which FUNCTIONAL Playwright specs can a diff affect?
 *
 * Used by `npm run ci:quick` (scripts/ci.sh) to run a SUBSET of the browser specs on
 * a PR before the full gate. It is never the only gate: the full gate (`npm run ci`)
 * still runs every functional spec. A selection that is wrong therefore costs a
 * later red, never a missed one.
 *
 * The mapping, and why each rule is conservative:
 *
 *   1. Import graph of frontend/react/src (static `import`/`export … from`, and
 *      dynamic `import()`), resolved on disk. Relative specifiers only; the SPA has
 *      no path aliases.
 *   2. Route table: every `path: '/…'` whose `element:` names a component, resolved
 *      to the module that defines it (a `lazy(() => import('…'))` binding or a static
 *      import). A route whose element cannot be resolved has no entry; a spec that
 *      visits it always runs.
 *   3. The SHELL: everything reachable from src/main.tsx through every static edge
 *      and every dynamic edge except a route's own lazy load (`import.meta.glob`
 *      catalogs included). It renders on every page, so a changed shell file selects
 *      ALL specs. A route module the shell also imports eagerly is shell.
 *   4. A changed src file that is not in the shell selects the routes whose entry
 *      closure (static + dynamic) contains it. A file reachable from nothing in the
 *      app (a test, a dead module) selects nothing, and says so.
 *   5. Specs: the paths passed to `page.goto()` plus every other '/…' literal in the
 *      spec that names a route (a `toHaveURL`, an `href=`). A `goto()` whose argument
 *      is not a literal (a loop over a list, a helper's variable) makes that spec
 *      ALWAYS run, because its routes cannot be known statically.
 *   6. Files outside the SPA: a changed spec selects itself; any other e2e/** file
 *      (support, fixtures, config), the backend, packs, package manifests, Vite or
 *      Playwright config, index.html and public/ select ALL. Only files that cannot
 *      change what a browser sees are ignored: Markdown, docs/, .claude/, .agents/,
 *      unit tests, frontend/react/scripts/ (build checks), screenshot baselines, and
 *      repo scripts other than the ones the e2e lane runs through.
 *
 * Known hole (documented, not hidden): a spec that reaches a route ONLY by clicking
 * through the UI, with that route's path never written in the spec, is not credited
 * with that route. The full gate covers it.
 *
 *   node scripts/select-e2e-specs.mjs [--base <ref>] [--root <repo>] [--json] [--files <f>…]
 *
 * Prints the decision. With --json, one object: {mode: 'all'|'subset'|'none', specs,
 * reasons, routes}. `--files` replaces the git diff (used by the behaviour test).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const ROOT = resolve(opt('--root') ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const BASE = opt('--base') ?? 'origin/main';
const JSON_OUT = argv.includes('--json');
const fi = argv.indexOf('--files');
const FILES_ARG = fi >= 0 ? argv.slice(fi + 1).filter((a) => !a.startsWith('--')) : undefined;

const FE = join(ROOT, 'frontend/react');
const SRC = join(FE, 'src');
const E2E = join(FE, 'e2e');
const rel = (abs) => relative(ROOT, abs).split(sep).join('/');

// ── 1. import graph ─────────────────────────────────────────────────────────
const CODE = /\.(tsx?|jsx?|mjs|cjs)$/;
function walk(dir, acc = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, acc); } else acc.push(p);
  }
  return acc;
}
const srcFiles = existsSync(SRC) ? walk(SRC) : [];
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
function resolveSpec(fromFile, spec) {
  if (!spec.startsWith('.')) return undefined;
  const base = resolve(dirname(fromFile), spec.replace(/\?.*$/, ''));
  const stem = base.replace(/\.(m?js|jsx)$/, '');
  const cands = [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.jsx`, `${stem}.mjs`,
    join(base, 'index.ts'), join(base, 'index.tsx'), join(base, 'index.js')];
  return cands.find(isFile);
}
const STATIC_RE = /(?:^|[^.\w])(?:import|export)\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"\n]+)['"]/g;
const DYNAMIC_RE = /\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/g;
const GLOB_RE = /import\.meta\.glob(?:<[^>]*>)?\(\s*(\[[^\]]*\]|['"][^'"]+['"])/g;
const globRe = (abs) => new RegExp(`^${abs.split(sep).join('/').replace(/[.+^${}()|[\]\\]/g, '\\$&')
  .replace(/\*\*\//g, '\u0001').replace(/\*/g, '[^/]*').replace(/\u0001/g, '(?:.*/)?')}$`);
const graph = new Map(); // abs -> {static:Set, dynamic:Set}
for (const f of srcFiles) {
  if (!CODE.test(f)) continue;
  const text = readFileSync(f, 'utf8');
  const edges = { static: new Set(), dynamic: new Set() };
  for (const m of text.matchAll(STATIC_RE)) {
    if (/^\s*import\s+type\b|^\s*export\s+type\b/.test(m[0].replace(/^[^ie]*/, ''))) continue; // erased at build
    const r = resolveSpec(f, m[1]); if (r) edges.static.add(r);
  }
  for (const m of text.matchAll(DYNAMIC_RE)) { const r = resolveSpec(f, m[1]); if (r) edges.dynamic.add(r); }
  // Vite's import.meta.glob (the i18n catalogs, manual-test suites, adopter routes) and
  // `new URL('./x', import.meta.url)` assets (worklets) are edges too. MEASURED: without
  // them every feature's i18n catalog read as unreachable, i.e. "no browser effect".
  for (const m of text.matchAll(GLOB_RE)) {
    for (const pat of [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1])) {
      if (pat.startsWith('!')) continue; // a negation only narrows; over-including is conservative
      const re = globRe(pat.startsWith('/') ? join(FE, pat) : resolve(dirname(f), pat));
      for (const g of srcFiles) if (re.test(g)) edges.dynamic.add(g);
    }
  }
  for (const m of text.matchAll(/new\s+URL\(\s*['"](\.[^'"]+)['"]\s*,\s*import\.meta\.url/g)) {
    const r = resolveSpec(f, m[1]); if (r) edges.dynamic.add(r);
  }
  graph.set(f, edges);
}

// ── 2. route table ──────────────────────────────────────────────────────────
const routes = []; // {path, entry: abs|undefined, file}
for (const f of srcFiles) {
  if (!/\.(tsx?|jsx?)$/.test(f) || /__tests__|\.test\./.test(f)) continue;
  const text = readFileSync(f, 'utf8');
  if (!/\bpath:\s*['"]\//.test(text) || !/\belement:/.test(text)) continue;
  const bind = new Map();
  for (const m of text.matchAll(/const\s+(\w+)\s*=\s*(?:\w+\.)?lazy\(\s*\(\)\s*=>\s*import\(\s*['"]([^'"]+)['"]/g)) bind.set(m[1], resolveSpec(f, m[2]));
  for (const m of text.matchAll(/import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g)) {
    const r = resolveSpec(f, m[2]);
    for (const n of m[1].split(',')) { const name = n.trim().split(/\s+as\s+/).pop(); if (name) bind.set(name, r); }
  }
  for (const m of text.matchAll(/import\s+(\w+)\s+from\s+['"]([^'"]+)['"]/g)) bind.set(m[1], resolveSpec(f, m[2]));
  const pathRe = /\bpath:\s*['"](\/[^'"]*)['"]/g;
  const hits = [...text.matchAll(pathRe)];
  hits.forEach((m, i) => {
    const end = i + 1 < hits.length ? hits[i + 1].index : text.length;
    const body = text.slice(m.index, Math.min(end, m.index + 1200));
    const el = /\belement:\s*([\s\S]*?)(?:,\s*\n|,\s*(?:tier|archetype|nav|chrome|auth|ownerFeatureId)\b)/.exec(body);
    const tags = el ? [...el[1].matchAll(/<\s*([A-Z]\w*)/g)].map((t) => t[1]) : [];
    const entries = tags.map((t) => bind.get(t)).filter(Boolean);
    // An element defined in the route file itself renders from that file, which the
    // shell imports: it changes only when a shell file changes (rule 3, ALL).
    const local = tags.some((t) => !bind.has(t) && new RegExp(`(?:function|const|class)\\s+${t}\\b`).test(text));
    routes.push({ path: m[1], entries, local, file: f });
  });
}
const entrySet = new Set(routes.flatMap((r) => r.entries));

function closure(starts, { stopAt, skip } = {}) {
  const seen = new Set(); const stack = [...starts];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    if (skip && skip.has(f)) continue;
    seen.add(f);
    if (stopAt && stopAt.has(f) && !starts.includes(f)) continue;
    const e = graph.get(f); if (!e) continue;
    for (const n of [...e.static, ...e.dynamic]) if (!seen.has(n)) stack.push(n);
  }
  return seen;
}
const MAIN = join(SRC, 'main.tsx');
// The shell follows every STATIC edge (an eagerly imported module renders with the shell,
// even when a route also names it) and every dynamic edge except the lazy load of a route
// entry, which is what makes a route a route.
const shell = new Set();
for (const stack = [MAIN]; stack.length;) {
  const f = stack.pop();
  if (shell.has(f)) continue;
  shell.add(f);
  const e = graph.get(f); if (!e) continue;
  for (const n of e.static) stack.push(n);
  for (const n of e.dynamic) if (!entrySet.has(n)) stack.push(n);
}
const reachable = closure([MAIN]);
const routeClosure = new Map(); // entry -> Set
// Shell files are not traversed: a changed shell file already selects ALL, and
// walking through one (a route that imports the FEATURES manifest, say) would
// credit every route with every other route's modules.
for (const e of entrySet) routeClosure.set(e, closure([e], { skip: shell }));

// ── 5. specs and their routes ───────────────────────────────────────────────
const SEG = (p) => p.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').filter(Boolean);
function matches(routePath, specPath) {
  const a = SEG(routePath); const b = SEG(specPath);
  if (a.length !== b.length) return false;
  return a.every((s, i) => s.startsWith(':') || s === '*' || b[i] === '\u0000' || s === b[i]);
}
const specs = existsSync(E2E) ? readdirSync(E2E).filter((n) => n.endsWith('.spec.ts')).sort() : [];
/**
 * A goto argument whose root identifier is bound IN THE SPEC to literals: `const X = '/p'`,
 * or a loop `for (const X of Y)` / `for (const { … } of Y)` over `const Y = [ … ]`. Every '/…'
 * literal in the file is collected anyway, so such a spec's route set is a superset of what
 * it visits. Anything else (an imported list, a computed path) stays unresolved.
 */
function literalBound(text, arg) {
  const id = /^([A-Za-z_$][\w$]*)/.exec(arg)?.[1];
  if (!id) return false;
  const esc = id.replace(/\$/g, '\\$');
  if (new RegExp(`const\\s+${esc}\\s*=\\s*['"\`]/`).test(text)) return true;
  const loop = new RegExp(`for\\s*\\(\\s*const\\s+(?:${esc}|\\{[^}]*\\b${esc}\\b[^}]*\\})\\s+of\\s+([A-Za-z_$][\\w$]*)\\s*\\)`).exec(text);
  if (!loop) return false;
  return new RegExp(`const\\s+${loop[1]}\\s*(?::[^=]+)?=\\s*\\[`).test(text);
}
const specInfo = new Map(); // spec -> {always: string|undefined, paths: string[]}
for (const s of specs) {
  const text = readFileSync(join(E2E, s), 'utf8');
  let always;
  const paths = new Set();
  for (const m of text.matchAll(/\.goto\(\s*([^)]*)/g)) {
    const arg = m[1].trim();
    const lit = /^(['"`])(\/[^'"`]*)/.exec(arg);
    if (lit) { paths.add(lit[2].replace(/\$\{[^}]*\}/g, '\u0000')); continue; }
    if (/^(['"`])(about:blank|https?:)/.test(arg)) continue;
    if (literalBound(text, arg)) continue; // its paths are literals in this file, collected below
    always ??= `goto(${arg.slice(0, 40)}) is not a literal path`;
  }
  for (const m of text.matchAll(/(['"`])(\/[a-z][\w\-/:${}.]*)(?:[?#][^'"`]*)?\1/g)) {
    paths.add(m[2].replace(/\$\{[^}]*\}/g, '\u0000'));
  }
  specInfo.set(s, { always, paths: [...paths] });
}
const routesOfSpec = (s) => routes.filter((r) => specInfo.get(s).paths.some((p) => matches(r.path, p)));

// ── 6. classify the changed files ───────────────────────────────────────────
function changedFiles() {
  if (FILES_ARG) return FILES_ARG;
  const git = (...a) => execFileSync('git', ['-C', ROOT, ...a], { encoding: 'utf8' });
  const mb = git('merge-base', BASE, 'HEAD').trim();
  const committed = git('diff', '--name-only', `${mb}..HEAD`).split('\n');
  const dirty = git('status', '--porcelain', '--untracked-files=all').split('\n').map((l) => l.slice(3).replace(/^.* -> /, ''));
  return [...new Set([...committed, ...dirty].filter(Boolean))];
}
const IGNORE = [
  /\.md$/, /^docs\//, /^\.claude\//, /^\.agents\//, /^\.github\//,
  /(^|\/)__tests__\//, /\.test\.[cm]?[jt]sx?$/, /^backend\/typescript\/test\//,
  /^frontend\/react\/scripts\//, /-snapshots\//, /^frontend\/react\/e2e\/pinned-(baselines\.lock|browser)\.json$/,
  /^frontend\/react\/e2e\/brand-snapshots\//,
  // Deploy and packaging artifacts: the e2e lane runs from source and reads none of them.
  /^deploy\//, /^clients\//, /^\.hyve\//, /^(VERSION|releases\.json|LICENSE|NOTICE|Dockerfile|\.dockerignore|\.gitignore|\.nvmrc)$/,
  /(^|\/)\.env\.[\w.-]*example$/,
];
const E2E_SCRIPTS = new Set(['scripts/ci.sh', 'scripts/lib/e2e-backend.sh', 'scripts/lib/playwright-browsers.sh', 'scripts/lib/gate-ports.sh']);

const reasons = [];
let all;
const selected = new Set();
const touchedRoutes = new Set();
const files = changedFiles();
for (const f of files) {
  if (f.startsWith('scripts/')) { if (E2E_SCRIPTS.has(f)) { all ??= `${f} runs the e2e lane`; } continue; }
  if (IGNORE.some((re) => re.test(f))) continue;
  const specM = /^frontend\/react\/e2e\/([^/]+\.spec\.ts)$/.exec(f);
  if (specM) { selected.add(specM[1]); reasons.push(`${f}: the spec itself`); continue; }
  if (f.startsWith('frontend/react/e2e/')) { all ??= `${f} is shared e2e support/fixture`; continue; }
  if (!f.startsWith('frontend/react/src/')) { all ??= `${f} is outside the SPA source (backend, packs, config)`; continue; }
  const abs = join(ROOT, f);
  if (!existsSync(abs)) { all ??= `${f} was deleted (its importers' behaviour is unknown statically)`; continue; }
  if (shell.has(abs)) { all ??= `${f} is in the app shell (rendered on every route)`; continue; }
  if (!reachable.has(abs)) {
    // Unreachable is either dead code or a mechanism this graph does not model. Only a
    // file that cannot be runtime code (a story, a type-only .d.ts, a fixture under
    // src/test/) is let through; anything else is treated as unknown.
    if (/\.d\.ts$|\.stories\.|^frontend\/react\/src\/test\//.test(f)) { reasons.push(`${f}: not app runtime code`); continue; }
    all ??= `${f} is not reachable from src/main.tsx in the import graph (dead, or loaded by a mechanism this selector does not model)`;
    continue;
  }
  const hit = routes.filter((r) => r.entries.some((e) => routeClosure.get(e)?.has(abs)));
  if (!hit.length) { all ??= `${f} is reachable but under no resolved route`; continue; }
  hit.forEach((r) => touchedRoutes.add(r));
  reasons.push(`${f}: routes ${[...new Set(hit.map((r) => r.path))].join(' ')}`);
}

let mode;
let out;
if (all) { mode = 'all'; out = specs; reasons.unshift(all); }
else {
  for (const s of specs) {
    const info = specInfo.get(s);
    if (info.always) { if (touchedRoutes.size) { selected.add(s); reasons.push(`${s}: always (${info.always})`); } continue; }
    // A path no route table names ('/', '/api/…') is rendered by the shell, which rule 3 covers.
    if (touchedRoutes.size && routesOfSpec(s).some((r) => touchedRoutes.has(r) || (r.entries.length === 0 && !r.local))) selected.add(s);
  }
  out = [...selected].sort();
  mode = out.length ? 'subset' : 'none';
}
const result = { mode, specs: out, reasons, unresolvedRoutes: routes.filter((r) => !r.entries.length && !r.local).map((r) => r.path), routes: [...new Set([...touchedRoutes].map((r) => r.path))].sort(),
  stats: { files: files.length, srcModules: graph.size, routes: routes.length, shell: shell.size, specs: specs.length,
    unreachable: [...graph.keys()].filter((g) => !reachable.has(g) && !/__tests__|\.test\.|\.d\.ts$|\/src\/test\//.test(g)).map(rel) } };
if (JSON_OUT) { process.stdout.write(`${JSON.stringify(result)}\n`); process.exit(0); }
console.log(`e2e selection: ${mode.toUpperCase()} — ${out.length}/${specs.length} spec(s)`);
for (const r of reasons.slice(0, 40)) console.log(`  ${r}`);
if (mode === 'subset') console.log(`  specs: ${out.join(' ')}`);
