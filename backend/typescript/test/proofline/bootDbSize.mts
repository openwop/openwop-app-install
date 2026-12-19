/**
 * ADR 1237 E2 — how big is the storage a fresh boot leaves behind, and how fast
 * can it be copied back into a live connection? Sizes the "boot-warm" level
 * (L2): restore storage to its just-booted content instead of re-running
 * createApp. Run with tsx; argv[2] = a scratch sqlite path.
 */
import Database from 'better-sqlite3';
import { performance } from 'node:perf_hooks';
const path = process.argv[2]!;
const { createApp } = await import('../../src/index.js');
await createApp({ port: 0, storageDsn: `sqlite://${path}`, serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
await new Promise((r) => setTimeout(r, 3000)); // let the fire-and-forget seeds land
const snap = new Database(path, { readonly: true });
const tables = (snap.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map((t) => t.name);
let rows = 0;
for (const t of tables) rows += (snap.prepare(`SELECT count(*) AS n FROM "${t}"`).get() as { n: number }).n;
const buf = snap.serialize();
// Restore cost: a live in-memory connection with the same schema, refilled from
// the snapshot by ATTACH + DELETE/INSERT…SELECT per table, in one transaction.
const live = new Database(':memory:');
live.exec(`ATTACH '${path}' AS snap`);
for (const t of tables) live.exec(`CREATE TABLE main."${t}" AS SELECT * FROM snap."${t}" WHERE 0`);
live.exec('DETACH snap');
const times: number[] = [];
for (let i = 0; i < 5; i++) {
  const s = performance.now();
  live.exec(`ATTACH '${path}' AS snap`);
  live.transaction(() => {
    for (const t of tables) { live.exec(`DELETE FROM main."${t}"`); live.exec(`INSERT INTO main."${t}" SELECT * FROM snap."${t}"`); }
  })();
  live.exec('DETACH snap');
  times.push(Math.round((performance.now() - s) * 10) / 10);
}
const s2 = performance.now(); new Database(buf); const deser = performance.now() - s2;
console.log(JSON.stringify({ tables: tables.length, rows, bytes: buf.length, restoreMs: times, deserializeMs: Math.round(deser * 10) / 10 }));
process.exit(0);
