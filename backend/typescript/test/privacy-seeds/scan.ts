/**
 * ADR 1227 D1 step 5 — the whole-store scan.
 *
 * Reads EVERY row of EVERY table of every SQLite database under the booted app's
 * data directory (the main store, which holds the feature store `host_ext_kv`,
 * and the per-tenant `host.db.sql` databases), and every other file there as
 * text, and reports each row or file that holds one of the subject's markers.
 * It does not consult the catalog, so a copy the seeds did not know about (a
 * search index, a denormalised name in another feature's row) is found too.
 *
 * Not reached (ADR 1227 D1, P2): vector, blob and agent-memory stores that live
 * in process memory rather than in SQL or on disk.
 */
import Database from 'better-sqlite3';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export interface Markers {
  /** The user id's opaque part (`user:<this>`): it matches both key forms. */
  userId: string;
  email: string;
  tag: string;
}

export type MarkerName = keyof Markers;

export interface ScanHit {
  /** Path under the data directory. */
  file: string;
  /** SQL table, or `null` for a plain file. */
  table: string | null;
  /** `host_ext_kv.k`, or the row's primary-key-ish label for other tables. */
  key: string | null;
  /** `host_ext_kv.ns` when known. */
  namespace: string | null;
  /** The row's `tenant_id` column when it has one. */
  tenantId: string | null;
  markers: MarkerName[];
  /** The row (or file) as text. */
  text: string;
}

const SQLITE_MAGIC = 'SQLite format 3\u0000';

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walk(p));
    else if (st.isFile()) out.push(p);
  }
  return out;
}

function isSqlite(path: string): boolean {
  const buf = readFileSync(path);
  return buf.length >= 16 && buf.subarray(0, 16).toString('latin1') === SQLITE_MAGIC;
}

function rowText(row: Record<string, unknown>): string {
  const plain: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) plain[k] = Buffer.isBuffer(v) ? v.toString('utf8') : v;
  return JSON.stringify(plain);
}

function markersIn(text: string, m: Markers): MarkerName[] {
  const lower = text.toLowerCase();
  const found: MarkerName[] = [];
  if (text.includes(m.userId)) found.push('userId');
  if (lower.includes(m.email.toLowerCase())) found.push('email');
  if (text.includes(m.tag)) found.push('tag');
  return found;
}

/** Scan the whole data directory. Write-ahead-log and journal files are read
 *  through their database, not as text. */
export function scanDataDir(dataDir: string, m: Markers): { hits: ScanHit[]; tables: number; rows: number; files: number } {
  const hits: ScanHit[] = [];
  let tables = 0;
  let rows = 0;
  let files = 0;
  for (const path of walk(dataDir)) {
    if (/-(wal|shm|journal)$/.test(path)) continue;
    files += 1;
    const file = relative(dataDir, path);
    if (!isSqlite(path)) {
      const text = readFileSync(path).toString('utf8');
      const found = markersIn(text, m);
      if (found.length) hits.push({ file, table: null, key: null, namespace: null, tenantId: null, markers: found, text: text.slice(0, 4000) });
      continue;
    }
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const names = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map((r) => r.name);
      for (const table of names) {
        tables += 1;
        for (const row of db.prepare(`SELECT * FROM "${table.replace(/"/g, '""')}"`).iterate() as Iterable<Record<string, unknown>>) {
          rows += 1;
          const text = rowText(row);
          const found = markersIn(text, m);
          if (!found.length) continue;
          const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
          hits.push({
            file, table,
            key: str(row.k) ?? str(row.id) ?? str(row.run_id) ?? null,
            namespace: str(row.ns),
            tenantId: str(row.tenant_id),
            markers: found,
            text,
          });
        }
      }
    } finally {
      db.close();
    }
  }
  return { hits, tables, rows, files };
}

/** One line per hit, for an assertion message (the row text is truncated). */
export function describeHit(h: ScanHit): string {
  const where = h.table ? `${h.file}#${h.table}${h.namespace ? ` ns=${h.namespace}` : ''}${h.key ? ` key=${h.key}` : ''}` : h.file;
  return `${where} [${h.markers.join(',')}] ${h.text.slice(0, 300)}`;
}
