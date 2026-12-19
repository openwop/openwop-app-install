// ADR 1237 P3b — a per-PACKAGE key in place of the lockfile hash (content rule only).
//
// A footprint's `lock` is the hash of the lane's whole package-lock.json, so ANY
// lockfile difference runs every test. MEASURED 2026-12-08: casavoga, kicktodo and
// bookai each differ from upstream in that file, yet every one of the 721 packages
// they share resolves identically (upstream has 10 more). No upstream proof can
// ever be reused there.
//
// The package key is the set of locked packages a test can reach. The rule is that
// the key may only ever be WIDER than the truth: a package the key misses can turn a
// red into a green.
//   roots    (a) every bare specifier (`import … from 'x'`, `import('x')`, `require('x')`,
//                `export … from 'x'`, `vi.mock('x')`) in every file the footprint LOADED;
//            (b) the test runner ('vitest') and the bare specifiers of the lane's vitest
//                config, its globalSetup files, and every repo file those import
//                relatively (they run in vitest's main process, which the recorder
//                never sees);
//            (c) the recorder's `packages` (#6686: installed packages whose code ran in
//                this file's windows), resolved from the lane's package.json. A LOWER
//                bound (a package an earlier file of the worker loaded leaves no
//                trace), unioned in so it can only widen the static set;
//            (d) the recorder's `pkgReads`: the package directories the file READ (fs
//                calls under node_modules: a package read as data) or ran code from,
//                as exact lockfile paths ('<lockDir>/node_modules/a/node_modules/b').
//   resolve  each root by Node's rule over the lockfiles: the importer's nearest
//            ancestor lockfile first, then further up. Every lockfile in the tree is a
//            candidate, so a frontend test that loads backend sources resolves those
//            through the backend lockfile;
//   closure  each resolved package's dependencies, optionalDependencies and
//            peerDependencies, resolved npm's way (nested node_modules first, then up).
//            A workspace link is followed to its target, whose dependencies resolve
//            from the TARGET's path;
//   digest   sha256 over (lockfile, package path, version, integrity, resolved, link)
//            of every package in the closure, plus every root that did NOT resolve.
//
// KEYLESS (keylessReason): a footprint the static read cannot bound gets no package
// key and keeps the whole-lockfile rule. Any of these makes it keyless:
//   - a loaded or config file (parsed, see analyzeSource) with `.resolve(` on
//     require / a createRequire result / import.meta, `.importActual` /
//     `.importMock`, require or a createRequire result used as a value, `eval` /
//     `Function`, or an `import(…)` / `require(…)` whose argument is neither a
//     literal nor a const bound to literals and whose site is not in REVIEWED_SITES;
//   - a loaded file whose text cannot be read, or does not parse cleanly;
//   - a lockfile it needs that is present but unreadable (opaque key);
//   - a read under node_modules that does not map to a package directory, or one in a
//     directory with no lockfile in the tree;
//   - a recorder that did not record `pkgReads` at all (older raw files);
//   - a vitest config whose globalSetup is not a list of string literals;
//   - a workspace link whose target lies outside its lockfile's directory.
// Prefer keyless over clever: keyless costs a reuse, a missed package costs a red.
import crypto from 'node:crypto';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';

const BUILTIN = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const dropCommentLines = (text) => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
// Whole-line comments are dropped first so `// see require('x')` is not a root;
// strings that merely LOOK like imports inside template text can still match —
// a spurious root only widens the key (safe). `vi.mock('x', …)` counts: its factory's
// importOriginal loads the real package.
const SPEC_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+|\bvi\.(?:mock|doMock|unmock|doUnmock)\s*\(\s*)(['"])([^'"\n]+)\1/g;
export function bareSpecifiers(text) {
  const out = new Set();
  for (const m of dropCommentLines(text).matchAll(SPEC_RE)) {
    const s = m[2];
    if (s.startsWith('.') || s.startsWith('/') || BUILTIN.has(s) || s.startsWith('node:') || /^[a-z]+:/i.test(s)) continue;
    const parts = s.split('/');
    const name = s.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    // `${…}` is a template hole inside generated-code text (app-builder's
    // generators, _repoPath.ts), never a real quoted specifier. Other import-shaped
    // text in strings stays: an extra root only widens the key.
    if (name && !/\s/.test(name) && !name.includes('${')) out.add(name);
  }
  return [...out].sort();
}
/** Relative specifiers (`./x`, `../y`) of every import form above. */
function relativeSpecifiers(text) {
  const out = new Set();
  for (const m of dropCommentLines(text).matchAll(SPEC_RE)) if (m[2].startsWith('.')) out.add(m[2]);
  return [...out].sort();
}

// ── the module-loading forms a static read must bound (P3b narrowing) ─────────
// Parsed with TypeScript, not matched as text: prose in a string ("too large to
// import (up to 10 MB)") is not a call, `async import(x) {}` is a method, and
// `async⏎import(x)` IS a dynamic import (ASI). A file that does not parse cleanly is
// keyless. Each load form is judged by its argument:
//   - a string literal, or an identifier whose EVERY binding in the file is a
//     `const` initialised (through further such consts) to string literals: its
//     bare specifiers are roots — an absent package stays an unresolved root, so its
//     appearing still changes the key;
//   - anything else ("computed"): keyless, unless the exact site (its call text and
//     the declarations of the local names its argument uses) is in REVIEWED_SITES.
// Always keyless: `.resolve(` on require / a createRequire result / import.meta
// (resolves a path without executing anything), `.importActual` / `.importMock`,
// `require` or a createRequire result used as a value (it can then be called or
// resolved anywhere), any `.require` / `._load` / `._resolveFilename` member, and
// `eval` / `Function` (code the parser cannot see).
let _ts;
function ts() {
  if (_ts) return _ts;
  const req = createRequire(new URL('../../backend/typescript/package.json', import.meta.url));
  return (_ts = req('typescript'));
}
const sha12 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
const squash = (s) => s.replace(/\s+/g, ' ').trim();

/**
 * Reviewed computed load sites: file → { siteHash: { kind, roots?, why } }. The hash
 * covers the call's text and the declarations of every local name in its argument,
 * so any edit to either makes the site unreviewed again (keyless) until re-reviewed.
 * `kind: 'module-url'`: loads a module by file URL; a repo module it runs is in
 * `loaded` (its own imports are scanned), a package module it runs is in the
 * recorder's packages / pkgReads. `kind: 'packages'`: may load exactly `roots`.
 * Print a file's sites with `node scripts/lib/tracegate-pkgkey.mjs --sites <file>`.
 */
export const REVIEWED_SITES = {
  'backend/typescript/src/packs/tarballLoader.ts': {
    '77b88eaa1595': { kind: 'module-url', why: 'import(moduleUrl): a pack entry by file URL (pathToFileURL(join(packDir, entry)))' },
  },
  'backend/typescript/src/host/isolationAdapter.ts': {
    'ace35c29e82c': { kind: 'module-url', why: 'import(envelope.entryUrl): a pack entry by URL (the fake adapter imports in-process)' },
  },
  // kind 'code': runs a code string. Reviewed that the string cannot load a package:
  // a fresh vm context with no importModuleDynamically (import() throws, no require
  // in scope; host callbacks are repo code, recorded as loaded), or a worker whose
  // source (hashed with the site) requires only node: builtins.
  'backend/typescript/src/host/sandbox.ts': {
    '0e94e89b1390': { kind: 'code', why: 'vm.createContext({}): an empty context' },
    'df4d6e069cd0': { kind: 'code', why: 'vm.runInContext(bootstrap, context): the bootstrap literal, fresh context, no importModuleDynamically' },
    'e4885059b46a': { kind: 'code', why: 'vm.runInContext(code, context): fresh context, no importModuleDynamically, no require' },
  },
  'backend/typescript/src/host/wasiSandbox.ts': {
    '67d3fbd3b8c1': { kind: 'code', why: 'new Worker(WORKER_SOURCE, { eval: true }): the source requires node:worker_threads, node:wasi, node:fs only' },
  },
  'backend/typescript/src/host/isolation/workerEntry.ts': {
    '12db9682ef1e': { kind: 'module-url', why: 'import(optionsModule): the scripts/ build-options module by file URL' },
    '956c70f74c56': { kind: 'packages', roots: ['esbuild'], why: "import(esbuildSpecifier): ['es', 'build'].join(''), esbuild computed to hide it from the bundler" },
  },
};

/**
 * Analyse one source file. Returns { roots: [bare names], computed: [{ hash, text }],
 * keyless: reason | null }. `computed` lists computed load sites (each judged against
 * REVIEWED_SITES by the caller).
 */
export function analyzeSource(text, file = 'x.ts') {
  const T = ts();
  const kind = /\.tsx$/.test(file) ? T.ScriptKind.TSX : /\.jsx$/.test(file) ? T.ScriptKind.JSX : /\.(m|c)?js$/.test(file) ? T.ScriptKind.JS : T.ScriptKind.TS;
  const sf = T.createSourceFile(file, text, T.ScriptTarget.Latest, true, kind);
  const out = { roots: new Set(), computed: [], keyless: null };
  const fail = (why) => { out.keyless ??= why; };
  if (sf.parseDiagnostics?.length) { fail('does not parse cleanly'); return { ...out, roots: [...out.roots] }; }
  // Pass 1: every binding of every name, with the scope node that holds it (lexical
  // scoping: a parameter `pkg` of one function does not shadow `const pkg` in another).
  // 'const' bindings keep their initialiser.
  const isFnLike = (n) => T.isFunctionDeclaration(n) || T.isFunctionExpression(n) || T.isArrowFunction(n) || T.isMethodDeclaration(n) || T.isConstructorDeclaration(n) || T.isGetAccessorDeclaration(n) || T.isSetAccessorDeclaration(n) || T.isClassStaticBlockDeclaration?.(n);
  const isBlockScope = (n) => T.isSourceFile(n) || T.isBlock(n) || T.isModuleBlock(n) || T.isCaseBlock(n) || T.isForStatement(n) || T.isForInStatement(n) || T.isForOfStatement(n) || T.isCatchClause(n) || isFnLike(n);
  const up = (n, pred) => { let a = n.parent; while (a && !pred(a)) a = a.parent; return a ?? sf; };
  const binds = new Map();
  const bind = (name, scope, v) => { if (!binds.has(name)) binds.set(name, []); binds.get(name).push({ scope, ...v }); };
  const bindPattern = (n, scope) => {
    if (!n) return;
    if (T.isIdentifier(n)) { bind(n.text, scope, { other: true }); return; }
    if (T.isObjectBindingPattern(n) || T.isArrayBindingPattern(n)) for (const e of n.elements) if (!T.isOmittedExpression(e)) bindPattern(e.name, scope);
  };
  const visit1 = (n) => {
    if (T.isVariableDeclaration(n)) {
      const list = n.parent;
      const blockScoped = !!(list && T.isVariableDeclarationList(list) && (list.flags & (T.NodeFlags.Const | T.NodeFlags.Let)));
      const isConst = !!(list && T.isVariableDeclarationList(list) && (list.flags & T.NodeFlags.Const));
      const scope = blockScoped ? up(list, isBlockScope) : up(list, (a) => isFnLike(a) || T.isSourceFile(a) || T.isModuleBlock(a));
      if (T.isIdentifier(n.name)) bind(n.name.text, scope, isConst && n.initializer ? { init: n.initializer, decl: n } : { other: true });
      else bindPattern(n.name, scope);
    } else if (T.isParameter(n)) bindPattern(n.name, n.parent);
    else if ((T.isFunctionExpression(n) || T.isClassExpression(n)) && n.name) bind(n.name.text, n, { other: true });
    else if ((T.isFunctionDeclaration(n) || T.isClassDeclaration(n) || T.isEnumDeclaration(n) || T.isModuleDeclaration(n) || T.isImportEqualsDeclaration(n)) && n.name && T.isIdentifier(n.name)) bind(n.name.text, up(n, isBlockScope), { other: true });
    else if ((T.isImportClause(n) || T.isImportSpecifier(n) || T.isNamespaceImport(n)) && n.name && T.isIdentifier(n.name)) bind(n.name.text, sf, { other: true });
    else if (T.isCatchClause(n) && n.variableDeclaration) bindPattern(n.variableDeclaration.name, n);
  };
  // Iterative walks: a generated module with a long `a + b + …` chain is deeper than
  // the JS stack (MEASURED: creative-briefs/render/fonts.ts overflowed a recursive one).
  const walk = (root, fn) => { const st = [root]; while (st.length) { const n = st.pop(); fn(n); T.forEachChild(n, (ch) => { st.push(ch); }); } };
  walk(sf, visit1);
  /** The bindings an identifier use refers to (nearest scope that binds the name), or null (free). */
  const resolveId = (id) => {
    const bs = binds.get(id.text);
    if (!bs) return null;
    for (let a = id.parent; a; a = a.parent) { const hit = bs.filter((b) => b.scope === a); if (hit.length) return hit; }
    return null;
  };
  const unwrap = (e) => { while (e && (T.isParenthesizedExpression(e) || T.isAsExpression(e) || T.isSatisfiesExpression?.(e) || T.isNonNullExpression(e) || T.isTypeAssertionExpression?.(e))) e = e.expression; return e; };
  // Names ever assigned to (`x = …`, `x += …`, `x++`, destructuring assignment). A
  // `const` that is assigned throws at run time, but its value is not trusted either.
  const assigned = new Set();
  const markTargets = (t) => { t = unwrap(t); if (!t) return; if (T.isIdentifier(t)) assigned.add(t.text); else if (T.isArrayLiteralExpression(t)) t.elements.forEach(markTargets); else if (T.isObjectLiteralExpression(t)) for (const p of t.properties) { if (T.isShorthandPropertyAssignment(p)) assigned.add(p.name.text); else if (T.isPropertyAssignment(p)) markTargets(p.initializer); else if (T.isSpreadAssignment(p)) markTargets(p.expression); } else if (T.isSpreadElement(t)) markTargets(t.expression); };
  walk(sf, (n) => {
    if (T.isBinaryExpression(n) && n.operatorToken.kind >= T.SyntaxKind.FirstAssignment && n.operatorToken.kind <= T.SyntaxKind.LastAssignment) markTargets(n.left);
    else if ((T.isPrefixUnaryExpression(n) || T.isPostfixUnaryExpression(n)) && (n.operator === T.SyntaxKind.PlusPlusToken || n.operator === T.SyntaxKind.MinusMinusToken)) markTargets(n.operand);
    else if ((T.isForInStatement(n) || T.isForOfStatement(n)) && !T.isVariableDeclarationList(n.initializer)) markTargets(n.initializer);
    else if (T.isWithStatement(n)) fail('a with statement');
  });
  // The strings an expression can be, or null when it is not bounded.
  const strings = (e, depth = 0) => {
    e = unwrap(e);
    if (!e || depth > 8) return null;
    if (T.isStringLiteral(e) || T.isNoSubstitutionTemplateLiteral(e)) return [e.text];
    if (T.isIdentifier(e)) {
      if (assigned.has(e.text)) return null;
      const bs = resolveId(e);
      if (!bs?.length || bs.some((b) => b.other)) return null;
      const acc = [];
      for (const b of bs) { const s = strings(b.init, depth + 1); if (!s) return null; acc.push(...s); }
      return acc;
    }
    return null;
  };
  // ── node:module, however it is bound (review of 62c519c09f) ──────────────────
  // `import { createRequire as nodeCreateRequire }`, `const { createRequire: cr } = M`,
  // `M.createRequire`, a default import, `await import('node:module')`,
  // `require('module')`, `process.getBuiltinModule('module')`. crNames: local names
  // of createRequire. modObjNames: local names of the module object, which may only
  // be read as `.createRequire` or a SAFE export; anything else is keyless.
  const MODULE_SPECS = new Set(['module', 'node:module']);
  const SAFE_MODULE = new Set(['builtinModules', 'isBuiltin', 'syncBuiltinESMExports', 'findSourceMap', 'SourceMap']);
  const crNames = new Set(['createRequire']);
  const modObjNames = new Set();
  const litArg = (c) => (c.arguments?.length ? strings(c.arguments[0]) : null);
  // Is `e` an expression that yields the node:module object?
  const isModuleExpr = (e) => {
    e = unwrap(e);
    if (e && T.isAwaitExpression(e)) e = unwrap(e.expression);
    if (!e) return false;
    if (T.isIdentifier(e)) return modObjNames.has(e.text);
    if (!T.isCallExpression(e)) return false;
    const c = unwrap(e.expression);
    const isLoader = e.expression.kind === T.SyntaxKind.ImportKeyword || (T.isIdentifier(c) && (c.text === 'require' || reqNames0.has(c.text))) || (T.isPropertyAccessExpression(c) && c.name.text === 'getBuiltinModule');
    if (!isLoader) return false;
    const s = litArg(e);
    return !!s && s.some((x) => MODULE_SPECS.has(x));
  };
  const reqNames0 = new Set(['require']);
  const bindModulePattern = (pat) => {
    for (const el of pat.elements) {
      if (el.dotDotDotToken) { fail('a rest binding of node:module'); continue; }
      const orig = el.propertyName ? (T.isIdentifier(el.propertyName) || T.isStringLiteral(el.propertyName) ? el.propertyName.text : null) : (T.isIdentifier(el.name) ? el.name.text : null);
      if (orig === null) { fail('a computed binding of node:module'); continue; }
      if (orig === 'createRequire') { if (T.isIdentifier(el.name)) crNames.add(el.name.text); else fail('a nested binding of createRequire'); }
      else if (!SAFE_MODULE.has(orig)) fail(`node:module export ${orig}`);
    }
  };
  walk(sf, (n) => {
    if (T.isImportDeclaration(n) && T.isStringLiteral(n.moduleSpecifier) && MODULE_SPECS.has(n.moduleSpecifier.text) && n.importClause) {
      const ic = n.importClause;
      if (ic.name) modObjNames.add(ic.name.text);
      const nb = ic.namedBindings;
      if (nb && T.isNamespaceImport(nb)) modObjNames.add(nb.name.text);
      if (nb && T.isNamedImports(nb)) for (const sp of nb.elements) {
        const orig = (sp.propertyName ?? sp.name).text;
        if (orig === 'createRequire') crNames.add(sp.name.text);
        else if (!SAFE_MODULE.has(orig)) fail(`node:module export ${orig}`);
      }
    } else if (T.isImportEqualsDeclaration(n) && T.isExternalModuleReference(n.moduleReference) && T.isStringLiteral(n.moduleReference.expression) && MODULE_SPECS.has(n.moduleReference.expression.text)) modObjNames.add(n.name.text);
  });
  // node:vm bindings (static imports only; see visit2).
  const vmNames = new Set();
  walk(sf, (n) => {
    if (!T.isImportDeclaration(n) || !T.isStringLiteral(n.moduleSpecifier) || !(n.moduleSpecifier.text === 'vm' || n.moduleSpecifier.text === 'node:vm') || !n.importClause || n.importClause.isTypeOnly) return;
    const ic = n.importClause;
    if (ic.name) vmNames.add(ic.name.text);
    if (ic.namedBindings && T.isNamespaceImport(ic.namedBindings)) vmNames.add(ic.namedBindings.name.text);
    if (ic.namedBindings && T.isNamedImports(ic.namedBindings)) for (const sp of ic.namedBindings.elements) if (!sp.isTypeOnly) vmNames.add(sp.name.text);
  });
  const isCreateRequireCall = (e) => { e = unwrap(e); if (!e || !T.isCallExpression(e)) return false; const c = unwrap(e.expression); return (T.isIdentifier(c) && crNames.has(c.text)) || (T.isPropertyAccessExpression(c) && c.name.text === 'createRequire'); };
  // Variable bindings, to a fixed point: a module object bound from another, a
  // require made by createRequire that loads 'module' again, and so on.
  for (let grew = true; grew;) {
    grew = false;
    walk(sf, (n) => {
      if (!T.isVariableDeclaration(n) || !n.initializer) return;
      if (T.isIdentifier(n.name) && isCreateRequireCall(n.initializer) && !reqNames0.has(n.name.text)) { reqNames0.add(n.name.text); grew = true; return; }
      if (!isModuleExpr(n.initializer)) return;
      if (T.isIdentifier(n.name)) { if (!modObjNames.has(n.name.text)) { modObjNames.add(n.name.text); grew = true; } }
      else if (T.isObjectBindingPattern(n.name)) { const before = crNames.size; bindModulePattern(n.name); if (crNames.size !== before) grew = true; }
      else fail('an array binding of node:module');
    });
  }
  // Names every binding of which is `const x = createRequire(…)`.
  const reqNames = new Set(['require']);
  for (const [name, bs] of binds) if (name !== 'require' && bs.every((b) => !b.other && isCreateRequireCall(b.init))) reqNames.add(name);
  const isReqRef = (e) => { e = unwrap(e); return !!e && ((T.isIdentifier(e) && reqNames.has(e.text)) || isCreateRequireCall(e)); };
  // Does a require-like resolve from THIS file? A bare specifier resolves through
  // node_modules above its base, so the key (rooted at this file) is right only when
  // the base is this file: the free `require`, or createRequire(import.meta.url /
  // import.meta.filename / __filename). Any other base is not known: keyless.
  const isFileBaseArg = (a) => {
    a = unwrap(a);
    if (!a) return false;
    if (T.isPropertyAccessExpression(a) && T.isMetaProperty(a.expression) && a.expression.keywordToken === T.SyntaxKind.ImportKeyword) return a.name.text === 'url' || a.name.text === 'filename';
    return T.isIdentifier(a) && a.text === '__filename' && !resolveId(a);
  };
  const fromThisFile = (e) => {
    e = unwrap(e);
    if (!e) return false;
    if (isCreateRequireCall(e)) return e.arguments.length === 1 && isFileBaseArg(e.arguments[0]);
    if (T.isIdentifier(e)) {
      if (e.text === 'require' && !resolveId(e)) return true;
      const bs = resolveId(e);
      return !!bs?.length && bs.every((b) => !b.other && isCreateRequireCall(b.init) && unwrap(b.init).arguments.length === 1 && isFileBaseArg(unwrap(b.init).arguments[0]));
    }
    return false;
  };
  const addSpec = (s) => {
    if (s.startsWith('.') || s.startsWith('/') || BUILTIN.has(s) || s.startsWith('node:') || /^[a-z]+:/i.test(s)) return;
    const parts = s.split('/');
    const name = s.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    if (name && !/\s/.test(name)) out.roots.add(name);
  };
  const siteOf = (call, arg) => {
    const decls = new Set();
    if (arg) walk(arg, (n) => { if (T.isIdentifier(n)) for (const b of resolveId(n) ?? []) if (b.decl) decls.add(squash(b.decl.getText(sf))); });
    const callText = squash(call.getText(sf));
    return { hash: sha12([callText, ...[...decls].sort()].join('\n')), text: callText.slice(0, 160) };
  };
  const loadCall = (call, arg) => {
    if (!arg) { fail('a load call with no argument'); return; }
    const s = strings(arg);
    if (s) for (const x of s) addSpec(x); else out.computed.push(siteOf(call, arg));
  };
  // Is identifier `n` (a require-like name) used as something other than a callee?
  const valueUse = (n) => {
    const p = n.parent;
    if (!p) return false;
    if (T.isCallExpression(p) && p.expression === n) return false;
    if ((T.isPropertyAccessExpression(p) && p.name === n) || (T.isPropertyAssignment(p) && p.name === n) || (T.isVariableDeclaration(p) && p.name === n) || T.isImportSpecifier(p) || T.isExportSpecifier(p) || T.isImportClause(p) || T.isParameter(p) || T.isBindingElement(p) || T.isTypeReferenceNode(p) || T.isQualifiedName(p) || T.isTypeQueryNode?.(p)) return false;
    if ((T.isMethodDeclaration(p) || T.isPropertyDeclaration(p) || T.isMethodSignature(p) || T.isPropertySignature(p)) && p.name === n) return false;
    return true;
  };
  // Is identifier `n` a REFERENCE (call or value), not a declaration, a property
  // name, an import/export name or a type?
  const refPos = (n) => {
    const p = n.parent;
    if (!p) return false;
    if ((T.isPropertyAccessExpression(p) && p.name === n) || (T.isPropertyAssignment(p) && p.name === n) || (T.isVariableDeclaration(p) && p.name === n) || T.isImportSpecifier(p) || T.isExportSpecifier(p) || T.isImportClause(p) || T.isNamespaceImport(p) || T.isImportEqualsDeclaration(p) || T.isParameter(p) || (T.isBindingElement(p) && (p.name === n || p.propertyName === n)) || T.isTypeReferenceNode(p) || T.isQualifiedName(p) || T.isTypeQueryNode?.(p) || T.isExpressionWithTypeArguments?.(p) && T.isHeritageClause?.(p.parent) && p.parent.token === T.SyntaxKind.ImplementsKeyword) return false;
    if ((T.isMethodDeclaration(p) || T.isPropertyDeclaration(p) || T.isMethodSignature(p) || T.isPropertySignature(p) || T.isFunctionDeclaration(p) || T.isClassDeclaration(p) || T.isInterfaceDeclaration(p) || T.isTypeAliasDeclaration(p) || T.isEnumMember(p)) && p.name === n) return false;
    return true;
  };
  // The name a callee ends in: `f`, `x.f`, `x['f']`, `(0, f)`.
  const calleeName = (e) => {
    e = unwrap(e);
    while (e && T.isBinaryExpression(e) && e.operatorToken.kind === T.SyntaxKind.CommaToken) e = unwrap(e.right);
    if (!e) return null;
    if (T.isIdentifier(e)) return e.text;
    if (T.isPropertyAccessExpression(e)) return e.name.text;
    if (T.isElementAccessExpression(e) && e.argumentExpression && T.isStringLiteral(e.argumentExpression)) return e.argumentExpression.text;
    return null;
  };
  // `.resolve(<literal>)` on a require from this file, or `import.meta.resolve(<literal>)`.
  // What a literal resolve depends on (the package exists, where, its exports map) is
  // in that package's lockfile entry, so the package it names becomes a ROOT
  // ('pkg/package.json' → 'pkg'); a file read after resolving is a pkgRead. Keyless:
  // not called at once, a computed specifier, any second argument (`{ paths }`, a
  // parent URL: other search roots), a base that is not this file, an absolute
  // specifier, or a relative one that leaves the repo or lands in node_modules.
  const resolveCall = (pa) => {
    const what = `${squash(pa.expression.getText(sf)).slice(0, 40)}.resolve(`;
    const call = pa.parent;
    if (!(T.isCallExpression(call) && call.expression === pa)) { fail(`${what} used as a value`); return; }
    if (call.arguments.length !== 1) { fail(`${what} with a second argument`); return; }
    const isMeta = T.isMetaProperty(unwrap(pa.expression));
    if (!isMeta && !fromThisFile(pa.expression)) { fail(`${what} from a base that is not this file`); return; }
    const s = strings(call.arguments[0]);
    if (!s) { fail(`${what}<computed>)`); return; }
    for (const x of s) {
      if (x.startsWith('/') || /^[a-z]+:/i.test(x) && !x.startsWith('node:')) { fail(`${what}'${x}') absolute`); return; }
      if (x.startsWith('.')) {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), x));
        if (target.startsWith('../') || target === '..' || /(^|\/)node_modules(\/|$)/.test(target)) { fail(`${what}'${x}') leaves the repo or reaches node_modules`); return; }
        continue; // a repo file's path: no package
      }
      addSpec(x);
    }
  };
  const visit2 = (n) => {
    if ((T.isImportDeclaration(n) || T.isExportDeclaration(n)) && n.moduleSpecifier && T.isStringLiteral(n.moduleSpecifier)) addSpec(n.moduleSpecifier.text);
    else if (T.isImportEqualsDeclaration(n) && T.isExternalModuleReference(n.moduleReference) && T.isStringLiteral(n.moduleReference.expression)) addSpec(n.moduleReference.expression.text);
    else if (T.isImportTypeNode(n) && T.isLiteralTypeNode(n.argument) && T.isStringLiteral(n.argument.literal)) addSpec(n.argument.literal.text);
    else if (T.isCallExpression(n) || T.isNewExpression(n)) {
      const callee = unwrap(n.expression);
      if (T.isCallExpression(n) && n.expression.kind === T.SyntaxKind.ImportKeyword) loadCall(n, n.arguments[0]);
      else if (T.isCallExpression(n) && isReqRef(callee)) { if (!fromThisFile(callee)) fail('a require whose base is not this file'); else loadCall(n, n.arguments?.[0]); }
      else if (T.isCallExpression(n) && T.isPropertyAccessExpression(callee) && T.isIdentifier(callee.expression) && callee.expression.text === 'vi' && /^(mock|doMock|unmock|doUnmock)$/.test(callee.name.text)) {
        const s = strings(n.arguments[0]); if (s) for (const x of s) addSpec(x); else fail(`vi.${callee.name.text}(<computed>)`);
      }
      // A worker runs code in another thread, where the recorder is not: a CODE site,
      // keyless unless reviewed (REVIEWED_SITES, kind 'code').
      const cn = calleeName(n.expression);
      if (T.isNewExpression(n) && (cn === 'Worker' || cn === 'SharedWorker')) out.computed.push(siteOf(n, n)); // every argument's declarations
      if (cn === 'constructor') fail('.constructor( (a Function constructor)');
      // node:vm loaded any way but a static import: unclassifiable.
      if ((n.expression.kind === T.SyntaxKind.ImportKeyword || cn === 'require' || reqNames0.has(cn) || cn === 'getBuiltinModule') && T.isCallExpression(n)) { const s = litArg(n); if (s?.some((x) => x === 'vm' || x === 'node:vm')) fail('node:vm loaded dynamically'); }
    }
    // node:vm compiles code strings the parse cannot see. Each use of a vm binding
    // (`vm.runInContext(…)`, `new vm.Script(…)`, a named import called) is a CODE
    // site, keyless unless reviewed; any other use of the binding is keyless.
    if (T.isIdentifier(n) && vmNames.has(n.text) && refPos(n)) {
      const p = n.parent;
      const callOf = (x) => (T.isCallExpression(x.parent) || T.isNewExpression(x.parent)) && unwrap(x.parent.expression) === x ? x.parent : null;
      const site = T.isPropertyAccessExpression(p) && p.expression === n ? callOf(p) : callOf(n);
      if (site) out.computed.push(siteOf(site, site)); else fail(`node:vm binding ${n.text} used as a value`);
    }
    // eval / Function, direct or indirect: `globalThis.eval`, `(0, eval)`, `new
    // window.Function`, an alias `const e = eval`.
    if (T.isIdentifier(n) && (n.text === 'eval' || n.text === 'Function') && refPos(n)) fail(`${n.text} (code from a string)`);
    // `x.eval` as DATA (`meta.eval?.agentId`) is not code; called, constructed, bound
    // to a name or passed along, it may be the global one.
    if (T.isPropertyAccessExpression(n) && (n.name.text === 'eval' || n.name.text === 'Function')) {
      const p = n.parent;
      const escapes = ((T.isCallExpression(p) || T.isNewExpression(p)) && (unwrap(p.expression) === n || p.arguments?.includes(n))) || (T.isVariableDeclaration(p) && p.initializer === n) || (T.isBinaryExpression(p) && p.right === n && p.operatorToken.kind === T.SyntaxKind.EqualsToken) || T.isParenthesizedExpression(p) || T.isBinaryExpression(p) && p.operatorToken.kind === T.SyntaxKind.CommaToken;
      if (escapes) fail(`.${n.name.text} (code from a string)`);
    }
    // The module object: only `.createRequire` and SAFE exports may be read from it.
    if (T.isIdentifier(n) && modObjNames.has(n.text) && refPos(n)) {
      const p = n.parent;
      const okProp = T.isPropertyAccessExpression(p) && p.expression === n && (p.name.text === 'createRequire' || SAFE_MODULE.has(p.name.text));
      const okBind = T.isVariableDeclaration(p) && p.initializer && unwrap(p.initializer) === n;
      const okAwait = T.isAwaitExpression(p) && T.isVariableDeclaration(p.parent);
      if (!okProp && !okBind && !okAwait) fail(`node:module object ${n.text} used beyond .createRequire`);
    }
    // `.createRequire` read but not called at once.
    if (T.isPropertyAccessExpression(n) && n.name.text === 'createRequire' && !(T.isCallExpression(n.parent) && n.parent.expression === n)) fail('.createRequire used as a value');
    // Computed member access on anything that can reach a loader.
    if (T.isElementAccessExpression(n)) {
      const a = n.argumentExpression;
      const lit = a && (T.isStringLiteral(a) || T.isNoSubstitutionTemplateLiteral(a) || T.isNumericLiteral(a));
      const obj = unwrap(n.expression);
      // A module object, a require, `module` / Module, or what a loader call returns:
      // any computed member is unclassifiable. A global object (globalThis, window,
      // self, global): only when the member is called, constructed or bound to a
      // name (`globalThis['ev' + 'al'](…)`, `const f = window[k]`), since a plain
      // read cannot run a string.
      const loaderCall = T.isCallExpression(obj) && (obj.expression.kind === T.SyntaxKind.ImportKeyword || reqNames0.has(calleeName(obj.expression)) || calleeName(obj.expression) === 'getBuiltinModule' || isCreateRequireCall(obj));
      const loaderish = (T.isIdentifier(obj) && (modObjNames.has(obj.text) || reqNames0.has(obj.text) || /^(module|Module|require)$/.test(obj.text))) || loaderCall || (T.isPropertyAccessExpression(obj) && /^(constructor|Module|mainModule)$/.test(obj.name.text));
      const p = n.parent;
      const used = ((T.isCallExpression(p) || T.isNewExpression(p)) && unwrap(p.expression) === n) || (T.isVariableDeclaration(p) && p.initializer && unwrap(p.initializer) === n);
      const globalish = T.isIdentifier(obj) && /^(globalThis|global|window|self)$/.test(obj.text) && !resolveId(obj) && used;
      if (!lit && (loaderish || globalish)) fail(`computed member of ${squash(obj.getText(sf)).slice(0, 30)}`);
      if (lit && /^(createRequire|eval|Function|getBuiltinModule|constructor)$/.test(a.text)) fail(`['${a.text}']`);
    }
    if (T.isPropertyAccessExpression(n)) {
      const nm = n.name.text;
      if (nm === 'resolve' && (isReqRef(n.expression) || (T.isMetaProperty(unwrap(n.expression)) && unwrap(n.expression).keywordToken === T.SyntaxKind.ImportKeyword))) resolveCall(n);
      else if (nm === 'importActual' || nm === 'importMock') fail(`.${nm}(`);
      else if (nm === 'require' || nm === '_load' || nm === '_resolveFilename') fail(`.${nm}`);
    }
    if (T.isMetaProperty(n) && n.keywordToken === T.SyntaxKind.ImportKeyword && !(T.isPropertyAccessExpression(n.parent) && n.parent.expression === n) && !T.isTypeOfExpression(n.parent)) fail('import.meta used as a value');
    if (T.isElementAccessExpression(n) && T.isStringLiteral(n.argumentExpression) && /^(resolve|require|importActual|importMock|_load|_resolveFilename)$/.test(n.argumentExpression.text)) fail(`['${n.argumentExpression.text}']`);
    if (T.isIdentifier(n) && reqNames.has(n.text) && valueUse(n) && !(T.isPropertyAccessExpression(n.parent) && n.parent.expression === n && n.parent.name.text === 'resolve')) fail(`${n.text} used as a value`);
    if (T.isIdentifier(n) && crNames.has(n.text) && valueUse(n)) fail(`createRequire (${n.text}) used as a value`);
  };
  walk(sf, visit2);
  // A createRequire(...) result that is neither bound to a const nor called at once escapes.
  const visit3 = (n) => {
    if (isCreateRequireCall(n)) {
      const p = n.parent;
      const ok = (T.isVariableDeclaration(p) && T.isIdentifier(p.name) && reqNames.has(p.name.text)) || (T.isCallExpression(p) && p.expression === n) || (T.isPropertyAccessExpression(p) && p.expression === n);
      if (!ok) fail('a createRequire result escapes');
    }
  };
  walk(sf, visit3);
  return { roots: [...out.roots].sort(), computed: out.computed, keyless: out.keyless };
}
// Cache: file → [{ text, r }]. The same string instance (a caller that caches its
// reads, as ingest does) compares by pointer; a re-read string compares by value.
const _an = new Map();
/** analyzeSource plus REVIEWED_SITES: { roots, keyless }, cached by file + text. */
export function judgeFile(file, text) {
  let list = _an.get(file);
  if (!list) _an.set(file, (list = []));
  const hit = list.find((e) => e.text === text);
  if (hit) return hit.r;
  let r;
  try {
    const a = analyzeSource(text, file);
    const roots = new Set(a.roots);
    let keyless = a.keyless;
    for (const c of a.computed) {
      const rv = REVIEWED_SITES[file]?.[c.hash];
      if (!rv) { keyless ??= `computed load not reviewed (${c.hash}): ${c.text}`; continue; }
      for (const x of rv.roots ?? []) roots.add(x);
    }
    r = { roots: [...roots].sort(), keyless };
  } catch (e) { r = { roots: [], keyless: `could not analyse: ${String(e?.message ?? e).slice(0, 80)}` }; }
  list.push({ text, r });
  if (list.length > 4) list.shift();
  return r;
}
/** The keyless reason of one file's text, or null (compat with the first P3b draft). */
export function keylessToken(text, file = 'x.ts') { return judgeFile(file, text).keyless; }

// packageDirOf lives in the recorder (a global input of every lane), because the
// recorder runs inside every test worker and THIS module does not belong there: its
// `createRequire(<backend package.json>)('typescript')` is a require whose base is not
// this file, so every footprint that loaded it was keyless (MEASURED 2026-12-19:
// 3,229 backend and 7,887 frontend footprints since 12-16). Re-exported for callers.
export { packageDirOf } from './tracegate-recorder.mjs';
/** A package directory → { dir: its lockfile directory ('' = root), key: its lockfile path }. */
export function splitPackageDir(p) {
  if (p.startsWith('node_modules/')) return { dir: '', key: p };
  const i = p.indexOf('/node_modules/');
  return i < 0 ? null : { dir: p.slice(0, i), key: p.slice(i + 1) };
}

/** The lockfile directories (repo-relative, '' = root) an importer at `file` resolves through, nearest first. */
export function lockChain(file, lockDirs) {
  const dirs = [...lockDirs].sort((a, b) => b.length - a.length);
  return dirs.filter((d) => d === '' || file === d || file.startsWith(d + '/'));
}
/** The root importer that marks a `pkgReads` root: its name is an exact package directory. */
export const PKG_DIR_ROOT = '#pkgdir';
/** Every lockfile directory a set of roots can resolve through, given all of the tree's lockfile directories. */
export function lockDirsNeeded(roots, allLockDirs) {
  const out = new Set();
  for (const [file, name] of roots) {
    if (file === PKG_DIR_ROOT) { const s = splitPackageDir(name); if (s) out.add(s.dir); continue; }
    for (const d of lockChain(file, allLockDirs)) out.add(d);
  }
  return [...out].sort();
}

/**
 * The package key. `roots`: [[importerFile, name], …] (importer PKG_DIR_ROOT: name is
 * a package directory). `locks`: lockDir → parsed package-lock.json (or null when
 * absent). Returns { digest, packages, unresolved, opaque } — `opaque` (a reason) when
 * the closure met something it cannot follow; the digest then never equals a real one.
 */
export function packageKey(roots, locks) {
  const lockDirs = Object.keys(locks);
  const seen = new Map(); // `${lockDir}\0${key}` → entry
  const unresolved = new Set();
  let opaque = null;
  // A lockfile that is present but unreadable, or has no `packages` map (lockfile v1,
  // a truncated write), cannot say what is installed: the key is uncomputable
  // (opaque), never "the same nothing on both sides". Absent (null) stays absent.
  const pkgsOf = (d) => {
    const L = locks[d];
    if (L == null) return null;
    if (typeof L !== 'object' || !L.packages || typeof L.packages !== 'object' || Array.isArray(L.packages)) { opaque ??= `lockfile ${d || '.'}/package-lock.json unreadable or without a packages map`; return null; }
    return L.packages;
  };
  // npm: from package path K, a dependency n is K/node_modules/n, else up the chain, else top level.
  const resolveFrom = (d, from, n) => {
    const P = pkgsOf(d); if (!P) return null;
    let k = from;
    while (k) {
      const cand = `${k}/node_modules/${n}`;
      if (P[cand]) return cand;
      const i = k.lastIndexOf('/node_modules/');
      k = i < 0 ? '' : k.slice(0, i);
    }
    return P[`node_modules/${n}`] ? `node_modules/${n}` : null;
  };
  const visit = (d, k) => {
    const id = `${d}\0${k}`;
    if (seen.has(id)) return;
    const e = pkgsOf(d)[k];
    seen.set(id, [d, k, e.version ?? '', e.integrity ?? '', e.resolved ?? '', e.link ? 'link' : ''].join('\0'));
    if (e.link) {
      // A workspace link: its files and its dependencies are the TARGET's, and the
      // target's dependencies resolve from the target's own path (Node follows the
      // symlink first). A target outside this lockfile's directory resolves through
      // directories this key does not model: opaque.
      const t = typeof e.resolved === 'string' ? e.resolved : '';
      if (!t || t.startsWith('../') || t.startsWith('/') || t === '..') { opaque ??= `workspace link ${d ? d + '/' : ''}${k} → ${t || '?'}`; return; }
      if (pkgsOf(d)[t]) visit(d, t); else unresolved.add(`${d}\0${k}→${t}`);
      return;
    }
    const deps = { ...(e.dependencies ?? {}), ...(e.optionalDependencies ?? {}), ...(e.peerDependencies ?? {}) };
    for (const n of Object.keys(deps).sort()) {
      const r = resolveFrom(d, k, n);
      if (r) visit(d, r);
      else if (!(e.peerDependenciesMeta?.[n]?.optional || e.optionalDependencies?.[n] !== undefined)) unresolved.add(`${d}\0${k}>${n}`);
    }
  };
  for (const [file, name] of roots) {
    if (file === PKG_DIR_ROOT) {
      const s = splitPackageDir(name);
      if (s && pkgsOf(s.dir)?.[s.key]) visit(s.dir, s.key); else unresolved.add(`#${name}`);
      continue;
    }
    let hit = false;
    for (const d of lockChain(file, lockDirs)) {
      const k = pkgsOf(d)?.[`node_modules/${name}`] ? `node_modules/${name}` : null;
      if (k) { visit(d, k); hit = true; break; }
    }
    if (!hit) unresolved.add(`?${name}`);
  }
  const packages = [...seen.values()].sort();
  const un = [...unresolved].sort();
  const h = crypto.createHash('sha256');
  for (const p of packages) h.update(p + '\n');
  h.update('--unresolved\n');
  for (const u of un) h.update(u + '\n');
  const digest = h.digest('hex').slice(0, 32);
  return { digest: opaque ? `keyless:${digest}` : digest, packages: packages.length, unresolved: un, ...(opaque ? { opaque } : {}) };
}

const SRC_EXT_RE = /\.(m|c)?[jt]sx?$/;
const RECORDER_CORE = new Set(['scripts/lib/tracegate-recorder.mjs']);
/**
 * The lane's main-process files: its vitest config, the config's globalSetup files,
 * and every repo file those import relatively, transitively. Returns
 * { files: [repo paths whose text was read], keyless: reason | null }.
 */
export function configFiles(ln, textOf) {
  const cfg = path.posix.join(ln.dir, 'vitest.config.ts');
  const files = []; const seen = new Set(); let keyless = null;
  const resolveRel = (from, spec) => {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    const stem = base.replace(/\.(m|c)?js$/, '');
    for (const c of [base, ...['.ts', '.tsx', '.mts', '.cts', '.mjs', '.js', '.cjs'].map((x) => stem + x), ...['ts', 'js', 'mjs'].map((x) => `${base}/index.${x}`)]) {
      if (textOf(c) !== null) return c;
    }
    return null;
  };
  const add = (f) => {
    if (seen.has(f)) return; seen.add(f);
    const t = textOf(f);
    if (t === null) { if (f !== cfg) keyless ??= `config input ${f} unreadable`; return; }
    files.push(f);
    // A relative specifier that names no repo file loads nothing from node_modules
    // (it is import-shaped text in a string, e.g. a generator's template): skipped.
    for (const s of relativeSpecifiers(t)) {
      if (/\.(json|css|svg|txt|md)$/.test(s)) continue;
      const r = resolveRel(f, s);
      if (r) add(r);
    }
  };
  add(cfg);
  const ct = textOf(cfg);
  if (ct !== null) {
    const m = /\bglobalSetup\s*:\s*/.exec(ct);
    if (m) {
      const rest = ct.slice(m.index + m[0].length);
      const lit = /^(\[\s*(?:(['"])[^'"\n]+\2\s*,?\s*)*\]|(['"])[^'"\n]+\3)/.exec(rest);
      if (!lit) keyless ??= 'vitest config globalSetup is not a list of string literals';
      else for (const q of lit[0].matchAll(/(['"])([^'"\n]+)\1/g)) add(path.posix.normalize(path.posix.join(ln.dir, q[2])));
    }
  }
  return { files, keyless };
}

/** Roots for one footprint (see the header: (a)–(d)). */
export function rootsFor(ln, loaded, textOf, packages = [], pkgReads = []) {
  const roots = new Set();
  const add = (f, n) => roots.add(`${f}\0${n}`);
  const lanePkg = path.posix.join(ln.dir, 'package.json');
  for (const n of packages ?? []) if (typeof n === 'string' && n) add(lanePkg, n);
  for (const p of pkgReads ?? []) if (typeof p === 'string' && p) add(PKG_DIR_ROOT, p);
  for (const f of loaded) {
    if (!SRC_EXT_RE.test(f)) continue;
    const t = textOf(f);
    if (t === null) continue;
    // The text scan (import-shaped text anywhere widens) plus the parse (const-bound
    // specifiers, createRequire(…)('x'), reviewed sites' roots).
    for (const n of bareSpecifiers(t)) add(f, n);
    for (const n of judgeFile(f, t).roots) add(f, n);
  }
  const cfg = path.posix.join(ln.dir, 'vitest.config.ts');
  add(cfg, 'vitest');
  for (const f of configFiles(ln, textOf).files) { const t = textOf(f); for (const n of bareSpecifiers(t)) add(f, n); for (const n of judgeFile(f, t).roots) add(f, n); }
  return [...roots].sort().map((r) => r.split('\0'));
}

/**
 * Why a footprint cannot carry a package key (see KEYLESS in the header), or null.
 * `rec`: the raw recorder fields { pkgReads, pkgUnmapped }. `lockDirs`: every
 * directory of the tree that holds a package-lock.json.
 */
export function keylessReason(ln, loaded, textOf, rec, lockDirs) {
  if (!Array.isArray(rec?.pkgReads)) return 'recorder did not record package reads';
  if (Array.isArray(rec.pkgUnmapped) && rec.pkgUnmapped.length) return `read under node_modules not mapped to a package: ${rec.pkgUnmapped[0]}`;
  const dirs = new Set(lockDirs);
  for (const p of rec.pkgReads) {
    const s = typeof p === 'string' ? splitPackageDir(p) : null;
    if (!s) return `package read not a package directory: ${p}`;
    if (!dirs.has(s.dir)) return `package read ${p} under a directory with no lockfile`;
  }
  for (const f of loaded) {
    if (!SRC_EXT_RE.test(f)) continue;
    const t = textOf(f);
    // Ingest reads the tree the recorder ran on, so an unreadable loaded file is a
    // file this repo loaded and can no longer show: its imports are unknown.
    if (t === null) return `loaded file ${f} unreadable`;
    // The recorder itself wraps node:vm to see module text; it is a global input of
    // every lane (an edit to it runs every test) and loads nothing a test result
    // depends on. Its roots still count.
    if (RECORDER_CORE.has(f)) continue;
    const tok = keylessToken(t, f);
    if (tok) return `${f}: ${tok}`;
  }
  const cf = configFiles(ln, textOf);
  if (cf.keyless) return cf.keyless;
  for (const f of cf.files) { const tok = keylessToken(textOf(f), f); if (tok) return `${f}: ${tok}`; }
  return null;
}

/**
 * package.json as a test can see it. A DENYLIST: name, version, description, private,
 * scripts, repository, author, license, keywords, homepage, bugs, engines, the
 * dependency maps, overrides and workspaces are dropped — the dependency maps are
 * judged through the lockfile by the package key; the rest is metadata or the
 * npm-script layer, which the gate does not go through (it runs vitest directly).
 * Every other field (type, imports, exports, main, …, and any field not listed) counts.
 */
const PKG_META = ['name', 'version', 'description', 'private', 'scripts', 'repository', 'author', 'license', 'keywords', 'homepage', 'bugs', 'engines', 'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'workspaces'];
export function projectPackageJson(text) {
  let j; try { j = JSON.parse(text); } catch { return `unparsed:${crypto.createHash('sha256').update(text).digest('hex').slice(0, 24)}`; }
  for (const k of PKG_META) delete j[k];
  const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
  return crypto.createHash('sha256').update(JSON.stringify(sort(j))).digest('hex').slice(0, 24);
}
export const isLockfile = (p) => /(^|\/)package-lock\.json$/.test(p);
export const isPackageJson = (p) => /(^|\/)package\.json$/.test(p);

// `node scripts/lib/tracegate-pkgkey.mjs --sites <repo-relative file>…`: print each
// file's computed load sites (hash + text) and its verdict, for REVIEWED_SITES.
if (process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href && process.argv[2] === '--sites') {
  const fs = await import('node:fs');
  for (const f of process.argv.slice(3)) {
    const t = fs.readFileSync(f, 'utf8');
    const a = analyzeSource(t, f);
    console.log(JSON.stringify({ file: f, computed: a.computed, keyless: a.keyless, roots: a.roots, judged: judgeFile(f, t) }, null, 1));
  }
}
