/**
 * ADR 1185 correction 2026-12-03 — a static read of the Postgres adapter: for
 * every method of its `Storage` object, the mapped tables its SQL names.
 *
 * How: the methods are the members of `const impl: Storage = { … }`. A method's
 * tables are the mapped names that follow FROM / JOIN / INTO / UPDATE / TABLE in
 * its body, plus those of every helper it calls and every SQL constant it
 * names, transitively (a helper is a function or an UPPER_CASE constant defined
 * outside `impl` in the same file). A body that builds a table name at run time
 * (`tenantScopedTablesPg(`, `${table}`) is `dynamic`: the scan cannot list its
 * tables, so the scope map must say `every-tenant-table`.
 *
 * Review LOW-11 (2026-12-03) closed four blind spots, each with a sabotage
 * witness in `adr1185-storage-scope-map.test.ts`: a schema-qualified or quoted
 * name (`public.runs`, `"runs"`); a `${…}` in a table position anywhere, which
 * is `dynamic` unless the expression is on the reviewed list below; `COPY`; and
 * SQL in the helper modules the adapter imports (`tenantMigration.ts`,
 * `typedTable.ts`), scanned as helpers exactly like the adapter's own.
 *
 * It is a scan, not a parser. Its job is to make a NEW statement on a tenant
 * table show up as a diff against `storageScopeMap.ts`, and the ratchet test
 * that uses it has a sabotage witness for exactly that.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ScannedMethod { line: number; tables: string[]; dynamic: boolean; statements: number }

const ADAPTER = join(__dirname, '..', '..', 'src', 'storage', 'postgres', 'index.ts');
/** Helper modules the adapter imports SQL builders from. Their top-level functions and constants are helpers too. */
export const ADAPTER_HELPER_MODULES = [
  join(__dirname, '..', '..', 'src', 'storage', 'tenantMigration.ts'),
  join(__dirname, '..', '..', 'src', 'storage', 'typedTable.ts'),
];

/**
 * `${…}` table-position expressions reviewed as never naming a mapped table.
 * `qi(def.name)` / `qi(table)` / `${SQLITE_TABLE_SEQ}` are ADR 1203 typed tables,
 * whose names come from a declared table definition. Anything else in a table
 * position makes the method `dynamic`.
 */
export const REVIEWED_DYNAMIC_TABLE_EXPRS: readonly string[] = ['qi(def.name)', 'qi(table)', 'SQLITE_TABLE_SEQ'];

const KEYWORD = '(?:FROM|JOIN|INTO|UPDATE|TABLE|COPY)';
/** A mapped name after a keyword, optionally schema-qualified and/or double-quoted. */
export function sqlTableRegex(tables: readonly string[]): RegExp {
  return new RegExp(`\\b${KEYWORD}\\s+(?:ONLY\\s+)?(?:"?[A-Za-z_][A-Za-z0-9_]*"?\\.)?"?(${tables.join('|')})(?![A-Za-z0-9_])`, 'g');
}
/** Every `${expr}` in a table position; the expression text is captured. */
const DYNAMIC_TABLE = new RegExp(`\\b${KEYWORD}\\s+(?:ONLY\\s+)?(?:"?[A-Za-z_][A-Za-z0-9_]*"?\\.)?"?\\$\\{([^}]*)\\}`, 'g');
export function hasDynamicTable(body: string): boolean {
  for (const m of body.matchAll(DYNAMIC_TABLE)) if (!REVIEWED_DYNAMIC_TABLE_EXPRS.includes((m[1] ?? '').trim())) return true;
  return false;
}

export function stripLineComments(src: string): string {
  return src.split('\n').map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l)).join('\n');
}

export function scanAdapterMethods(tables: readonly string[], file: string = ADAPTER, helperModules: readonly string[] = ADAPTER_HELPER_MODULES): Record<string, ScannedMethod> {
  return scanAdapterSource(tables, readFileSync(file, 'utf8'), helperModules.map((f) => readFileSync(f, 'utf8')));
}

/** The scan on source text (the sabotage witnesses feed it synthetic adapters). */
export function scanAdapterSource(tables: readonly string[], source: string, helperSources: readonly string[] = []): Record<string, ScannedMethod> {
  const lines = stripLineComments(source).split('\n');
  const start = lines.findIndex((l) => /^ {2}const impl: Storage = \{/.test(l));
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) if (/^ {2}\};$/.test(lines[i] ?? '')) { end = i; break; }
  if (start < 0 || end < 0) throw new Error('storageMethodTables: `const impl: Storage = {` not found in the Postgres adapter');
  const sqlTable = sqlTableRegex(tables);

  // Helpers: functions and constants at indent 0 (whole file) and indent 2 (inside openPostgresStorage, outside impl).
  const helpers = new Map<string, string>();
  const collect = (from: number, to: number, indent: number, src: readonly string[] = lines, into: Map<string, string> = helpers): void => {
    const pad = ' '.repeat(indent);
    const open = new RegExp(`^${pad}(?:export )?(?:async )?function\\*? ([A-Za-z0-9_]+)|^${pad}(?:export )?const ([A-Za-z0-9_]+)\\b`);
    // The closer alone on its line (`}`, `];`, a backtick, `);`): `): T {` does not end a signature.
    const close = new RegExp(`^${pad}(?:\\}|\\]|\`|\\))[;,]?\\s*$`);
    let name: string | null = null;
    let body: string[] = [];
    for (let i = from; i < to; i++) {
      const l = src[i] ?? '';
      const m = open.exec(l);
      if (m) {
        if (name) into.set(name, body.join('\n'));
        name = m[1] ?? m[2] ?? null;
        body = [];
      }
      if (name) body.push(l);
      if (name && body.length > 1 && close.test(l)) { into.set(name, body.join('\n')); name = null; body = []; }
      else if (name && body.length === 1 && /;\s*$/.test(l)) { into.set(name, body.join('\n')); name = null; body = []; }
    }
    if (name) into.set(name, body.join('\n'));
  };
  collect(0, start, 0);
  collect(end + 1, lines.length, 0);
  collect(0, start, 2);
  helpers.delete('impl');
  helpers.delete('openPostgresStorage');
  // The imported helper modules: their top-level declarations, by name. A name
  // the adapter defines itself wins.
  // The adapter's own blunt `${t}` / `${table}` heuristic is for its own bodies;
  // in the helper modules those names are parameters, and only a `${…}` in a
  // table position counts (hasDynamicTable).
  const moduleHelpers = new Set<string>();
  for (const src of helperSources) {
    const hl = stripLineComments(src).split('\n');
    const found = new Map<string, string>();
    collect(0, hl.length, 0, hl, found);
    for (const [k, v] of found) if (!helpers.has(k)) { helpers.set(k, v); moduleHelpers.add(k); }
  }

  const tablesOf = (body: string, seen: Set<string>, fromModule = false): { tables: Set<string>; dynamic: boolean } => {
    const out = new Set<string>();
    let dynamic = hasDynamicTable(body) || !fromModule && /\$\{(?:t|table|tbl|ident\(table\))\}|\btenantScopedTablesPg\(/.test(body);
    for (const m of body.matchAll(sqlTable)) if (m[1]) out.add(m[1]);
    for (const [name, hb] of helpers) {
      if (seen.has(name)) continue;
      if (!new RegExp(`\\b${name}\\b`).test(body)) continue;
      seen.add(name);
      const inner = tablesOf(hb, seen, moduleHelpers.has(name));
      for (const t of inner.tables) out.add(t);
      dynamic = dynamic || inner.dynamic;
    }
    return { tables: out, dynamic };
  };

  const methods: Array<{ name: string; line: number; body: string[] }> = [];
  for (let i = start + 1; i < end; i++) {
    const l = lines[i] ?? '';
    const m = /^ {4}(?:async )?\*?([A-Za-z0-9_]+)\s*(?:<[^>]*>)?\(/.exec(l) ?? /^ {4}([A-Za-z0-9_]+): /.exec(l);
    if (m?.[1]) methods.push({ name: m[1], line: i + 1, body: [] });
    methods[methods.length - 1]?.body.push(l);
  }
  const out: Record<string, ScannedMethod> = {};
  for (const m of methods) {
    const body = m.body.join('\n');
    const r = tablesOf(body, new Set());
    out[m.name] = {
      line: m.line, tables: [...r.tables].sort(), dynamic: r.dynamic,
      statements: (body.match(/\b(?:pool|client|c)\.query\b/g) ?? []).length,
    };
  }
  return out;
}
