/**
 * ADR 1180 (plan DOC-5) — find every production call of `DurableCollection.list()`.
 *
 * `list()` reads the WHOLE namespace (every tenant) and filters in the app. This
 * scanner counts the call sites so `adr1180-durable-list-ratchet` can hold them at
 * no growth. It is SYNTACTIC (the TypeScript parser, no type checker: a typed
 * program over `src/` costs gigabytes of heap and minutes, and the test must run
 * in the targeted lane), so it decides which identifiers are collection handles by
 * these rules, per file:
 *
 *  1. A variable, class property or parameter whose initializer is
 *     `new DurableCollection…(…)` (through parentheses, `as`, `satisfies`, `!`), or
 *     whose type annotation names `DurableCollection`. A class property or a
 *     constructor parameter property is a handle as `this.<name>`; so is an
 *     assignment `this.<name> = new DurableCollection(…)`.
 *  2. A name IMPORTED from a relative module under `src/` whose export is a handle
 *     by rule 1 (or by this rule, through `export { x } from …` re-exports, to a
 *     fixpoint). `import { a as b }` binds `b`; `import * as ns` binds `ns.<a>`.
 *  3. Inside `class DurableCollection` itself, `this.list()` (the backfill and the
 *     reconcile pass call it).
 *  4. A module-level OBJECT LITERAL whose `list` member forwards to a handle's
 *     `list()` (the kanban `cards` / commerce `orders` index-hook wrappers). Its
 *     `.list()` calls count, and so does the forwarding call inside it.
 *
 * A call counts when it is `<handle>.list()` with ZERO arguments (`list()` takes
 * none; a `.list(x)` is some other API).
 *
 * BLIND SPOTS (each is a way to add a full scan the ratchet does not see — a
 * reviewer should still read `.list()` additions with this list in mind):
 *  - Handles reached through anything else: a function returning a collection
 *    (`col().list()`), an object or array holding handles (`stores.a.list()`,
 *    `for (const c of cols) c.list()`), destructuring, a handle passed to a
 *    parameter typed by inference or by a non-`DurableCollection` alias.
 *  - Wrapper CLASSES and config objects: `DurableQueue.list()` counts ONCE, at its
 *    internal `this.col.list()`; calls of the wrapper's own `list()` do not (only the
 *    object-literal shape of rule 4 is followed).
 *  These are why the ratchet ALSO pins every zero-arg `.list()` it could NOT
 *  resolve (`unresolved`), file by file: a full scan through a blind spot still
 *  changes a count and has to be reviewed.
 *  - Scope: binding is per FILE, not per lexical scope. A local that shadows a
 *    module-level handle with a non-collection of the same name is over-counted;
 *    the reverse (a local collection shadowing a module non-collection) is caught
 *    by rule 1 anyway, because every declaration in the file is examined.
 *  - Non-relative imports (`#alias`, a package) are not followed. `src/` uses
 *    relative imports only today.
 *  - `__tests__/` directories and `*.test.ts` under `src/` are skipped (not
 *    production).
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

export const SRC_ROOT = resolve(__dirname, '..', '..', 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== '__tests__' && name !== 'node_modules') walk(p, out); }
    else if (p.endsWith('.ts') && !p.endsWith('.d.ts') && !p.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

/** The production `.ts` files the scanner reads (same skips), for sibling censuses. */
export function sourceFiles(root: string = SRC_ROOT): string[] {
  return walk(root);
}

function unwrap(e: ts.Expression): ts.Expression {
  let x = e;
  for (;;) {
    if (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isSatisfiesExpression(x) || ts.isTypeAssertionExpression(x)) x = x.expression;
    else return x;
  }
}

function isNewCollection(e: ts.Expression | undefined): boolean {
  if (!e) return false;
  const x = unwrap(e);
  return ts.isNewExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === 'DurableCollection';
}

function typeNamesCollection(t: ts.TypeNode | undefined): boolean {
  if (!t) return false;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && n.typeName.text === 'DurableCollection') { found = true; return; }
    ts.forEachChild(n, visit);
  };
  visit(t);
  return found;
}

interface FileFacts {
  sf: ts.SourceFile;
  /** Receiver texts that are handles by rule 1 (`x`, `this.x`). */
  local: Set<string>;
  /** Exported name → local name, for `export const x` / `export { a as b }`. */
  exports: Map<string, string>;
  /** `export { a as b } from './m.js'` → b → [resolved file, a]. */
  reexports: Map<string, [string, string]>;
  /** Local alias → [resolved file, imported name]. */
  named: Map<string, [string, string]>;
  /** Namespace alias → resolved file. */
  namespaces: Map<string, string>;
  /** Object-literal variable → the body of its `list` member (rule 4 candidates). */
  wrappers: Map<string, ts.Node>;
}

function resolveModule(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), spec);
  const candidates = [base.replace(/\.js$/, '.ts'), `${base}.ts`, join(base, 'index.ts')];
  for (const c of candidates) if (existsSync(c) && statSync(c).isFile()) return c;
  return null;
}

/** Whether a file can matter at all: it names the class, calls a `.list(`, or
 *  re-exports (a barrel can forward a handle). Others are not parsed (speed only —
 *  a skipped file has nothing any rule could read). */
function relevant(text: string): boolean {
  return text.includes('DurableCollection') || text.includes('.list(') || /export\s*(\*|\{[^}]*\})\s*from/.test(text);
}

function factsFor(file: string, text: string): FileFacts {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const f: FileFacts = { sf, local: new Set(), exports: new Map(), reexports: new Map(), named: new Map(), namespaces: new Map(), wrappers: new Map() };
  const isExported = (n: ts.Node): boolean =>
    (ts.canHaveModifiers(n) ? ts.getModifiers(n) ?? [] : []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && (isNewCollection(n.initializer) || typeNamesCollection(n.type))) {
      f.local.add(n.name.text);
      const stmt = n.parent?.parent;
      if (stmt && ts.isVariableStatement(stmt) && isExported(stmt)) f.exports.set(n.name.text, n.name.text);
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isObjectLiteralExpression(unwrap(n.initializer))) {
      const obj = unwrap(n.initializer) as ts.ObjectLiteralExpression;
      for (const p of obj.properties) {
        if (!p.name || !ts.isIdentifier(p.name) || p.name.text !== 'list') continue;
        if (ts.isMethodDeclaration(p) && p.body) f.wrappers.set(n.name.text, p.body);
        else if (ts.isPropertyAssignment(p)) f.wrappers.set(n.name.text, p.initializer);
      }
    } else if (ts.isPropertyDeclaration(n) && (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name)) && (isNewCollection(n.initializer) || typeNamesCollection(n.type))) {
      f.local.add(`this.${n.name.text}`);
      if (n.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) && n.parent && ts.isClassDeclaration(n.parent) && n.parent.name) f.local.add(`${n.parent.name.text}.${n.name.text}`);
    } else if (ts.isParameter(n) && ts.isIdentifier(n.name) && typeNamesCollection(n.type)) {
      f.local.add(n.name.text);
      if (ts.isConstructorDeclaration(n.parent) && (ts.getModifiers(n) ?? []).length > 0) f.local.add(`this.${n.name.text}`);
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left)
      && n.left.expression.kind === ts.SyntaxKind.ThisKeyword && isNewCollection(n.right)) {
      f.local.add(`this.${n.left.name.text}`);
    } else if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && !n.importClause?.isTypeOnly) {
      const target = resolveModule(file, n.moduleSpecifier.text);
      const b = n.importClause?.namedBindings;
      if (target && b) {
        if (ts.isNamespaceImport(b)) f.namespaces.set(b.name.text, target);
        else for (const el of b.elements) if (!el.isTypeOnly) f.named.set(el.name.text, [target, (el.propertyName ?? el.name).text]);
      }
    } else if (ts.isExportDeclaration(n) && !n.isTypeOnly && n.exportClause && ts.isNamedExports(n.exportClause)) {
      const target = n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) ? resolveModule(file, n.moduleSpecifier.text) : null;
      for (const el of n.exportClause.elements) {
        const inner = (el.propertyName ?? el.name).text;
        if (target) f.reexports.set(el.name.text, [target, inner]);
        else f.exports.set(el.name.text, inner);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return f;
}

export interface ListSiteScan {
  /** `src/`-relative file → number of `DurableCollection.list()` calls. */
  perFile: Record<string, number>;
  /** Zero-arg `.list()` calls the rules did NOT resolve to a handle (the blind-spot
   *  audit list — receivers here are other APIs, or handles this scanner misses). */
  unresolved: string[];
}

export function scanDurableListSites(root: string = SRC_ROOT): ListSiteScan {
  const files = walk(root);
  const facts = new Map<string, FileFacts>();
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    if (relevant(text)) facts.set(file, factsFor(file, text));
  }

  // Exported handle names per file, to a fixpoint over re-exports and import-then-export.
  const exported = new Map<string, Set<string>>();
  for (const [file, f] of facts) {
    const s = new Set<string>();
    for (const [name, local] of f.exports) if (f.local.has(local)) s.add(name);
    exported.set(file, s);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [file, f] of facts) {
      const s = exported.get(file)!;
      for (const [name, [target, inner]] of f.reexports) {
        if (!s.has(name) && exported.get(target)?.has(inner)) { s.add(name); changed = true; }
      }
      for (const [name, local] of f.exports) {
        const imp = f.named.get(local);
        if (!s.has(name) && imp && exported.get(imp[0])?.has(imp[1])) { s.add(name); changed = true; }
      }
    }
  }

  const perFile: Record<string, number> = {};
  const unresolved: string[] = [];
  for (const [file, f] of facts) {
    const handles = new Set(f.local);
    for (const [alias, [target, name]] of f.named) if (exported.get(target)?.has(name)) handles.add(alias);
    for (const [ns, target] of f.namespaces) for (const name of exported.get(target) ?? []) handles.add(`${ns}.${name}`);
    // Rule 4 — a module object whose `list` member forwards to a handle's `list()`.
    const forwardsList = (body: ts.Node): boolean => {
      let hit = false;
      const v = (x: ts.Node): void => {
        if (hit) return;
        if (ts.isCallExpression(x) && x.arguments.length === 0 && ts.isPropertyAccessExpression(x.expression) && x.expression.name.text === 'list'
          && handles.has(unwrap(x.expression.expression).getText(f.sf).replace(/\s+/g, ''))) { hit = true; return; }
        ts.forEachChild(x, v);
      };
      v(body);
      return hit;
    };
    for (const [name, body] of f.wrappers) if (forwardsList(body)) handles.add(name);
    const rel = relative(root, file).split('\\').join('/');
    let n = 0;
    const visit = (node: ts.Node, inCollectionClass: boolean): void => {
      let inside = inCollectionClass;
      if (ts.isClassDeclaration(node) && node.name?.text === 'DurableCollection') inside = true;
      if (ts.isCallExpression(node) && node.arguments.length === 0 && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'list') {
        const recv = unwrap(node.expression.expression);
        const text = recv.getText(f.sf).replace(/\s+/g, '');
        if (handles.has(text) || (inside && recv.kind === ts.SyntaxKind.ThisKeyword)) n += 1;
        else {
          const { line } = f.sf.getLineAndCharacterOfPosition(node.getStart(f.sf));
          unresolved.push(`${rel}:${line + 1} ${text}.list()`);
        }
      }
      ts.forEachChild(node, (c) => visit(c, inside));
    };
    visit(f.sf, false);
    if (n > 0) perFile[rel] = n;
  }
  return { perFile, unresolved: unresolved.sort() };
}

/**
 * ADR 1180 DOC-5 / KV-5 (grade-data) — every `.listByPrefix('')` call: a prefix
 * read on the EMPTY prefix is the same full cross-tenant scan as `list()` under
 * another name, so the ratchet pins it too. Counted by syntax on ANY receiver
 * (a handle the binding rules cannot resolve is still a scan); the argument must
 * be an empty string or no-substitution template literal. `listByPrefixPage('')`
 * is NOT counted: it is the bounded walk the ratchet recommends. Comments are
 * never counted (this walks the AST, not the text).
 */
export function scanEmptyPrefixScans(root: string = SRC_ROOT): Record<string, number> {
  const out: Record<string, number> = {};
  for (const file of walk(root)) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('listByPrefix(')) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    let n = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'listByPrefix') {
        const arg = node.arguments[0] ? unwrap(node.arguments[0]) : undefined;
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text === '') n += 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (n > 0) out[relative(root, file).split('\\').join('/')] = n;
  }
  return out;
}
