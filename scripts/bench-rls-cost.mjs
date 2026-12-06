#!/usr/bin/env node
/**
 * ADR 1185 ISO-11 — measure what per-transaction tenant scoping and row-level
 * security cost on a 4-connection pool, BEFORE any policy is added to an app
 * table. The numbers in ADR 1185 § "Measured cost" come from this script.
 *
 *   node scripts/bench-rls-cost.mjs --dsn postgres://postgres@127.0.0.1:54315/openwop_rls
 *
 * Options (all optional): --rows 100000 --tenants 200 --pool 4
 *   --concurrency 4,16,64 --duration-ms 4000 --warmup-ms 500
 *   --modes bare,txn,rls,shared,sess --workloads point,list --json out.json --keep
 *
 * The DSN must be a SUPERUSER on a scratch database: the script creates a
 * `rls_bench_<random>` schema and two `rls_bench_{app,host}_<random>` roles,
 * and drops exactly those at the end (--keep leaves them for inspection). The
 * random suffix means two runs on one shared Postgres cannot drop each other's
 * roles. It never touches an app table. `setup()` refuses, before connecting,
 * a database whose name does not start with "openwop_rls" unless
 * --i-know-this-is-scratch is passed, and refuses PGlite and non-superusers.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import { setup, teardown, runCell, roundTripFloor, checkModel, MODES, RlsBenchRefusal } from './lib/rls-cost-bench.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, '..', 'backend', 'typescript', 'package.json'));
const pg = require('pg');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
};
const flag = (name) => args.includes(`--${name}`);

const dsn = opt('dsn', process.env.OPENWOP_RLS_BENCH_DSN);
if (!dsn) {
  console.error('usage: node scripts/bench-rls-cost.mjs --dsn <superuser DSN of a scratch database>');
  process.exit(2);
}

const rows = Number(opt('rows', 100_000));
const tenants = Number(opt('tenants', 200));
const poolMax = Number(opt('pool', 4));
const concurrencies = opt('concurrency', '4,16,64').split(',').map(Number);
const durationMs = Number(opt('duration-ms', 4000));
const warmupMs = Number(opt('warmup-ms', 500));
const modes = opt('modes', MODES.join(',')).split(',');
const workloads = opt('workloads', 'point,list').split(',');

const meta = {
  at: new Date().toISOString(),
  host: { platform: os.platform(), arch: os.arch(), cpus: os.cpus().length, memGB: Math.round(os.totalmem() / 2 ** 30), load1: os.loadavg()[0] },
  node: process.version,
  rows, tenants, poolMax, concurrencies, durationMs, warmupMs,
};

const t0 = Date.now();
let shape;
try {
  shape = await setup(pg, dsn, { rows, tenants, allowAnyDatabase: flag('i-know-this-is-scratch') });
} catch (e) {
  if (e instanceof RlsBenchRefusal) {
    console.error(e.message);
    process.exit(2);
  }
  throw e;
}
console.log(`scratch schema ${shape.names.schema}, roles ${shape.names.appRole} / ${shape.names.hostRole}`);
try {
  const ver = new pg.Client({ connectionString: dsn });
  await ver.connect();
  meta.server = (await ver.query('SHOW server_version')).rows[0].server_version;
  await ver.end();
  console.log(`seeded ${rows} rows x3 tables over ${tenants} tenants in ${Date.now() - t0} ms (Postgres ${meta.server})`);

  const model = await checkModel(pg, dsn, shape);
  console.log('\nmodel checks:');
  for (const [k, v] of Object.entries(model)) if (k !== 'plans') console.log(`  ${k}: ${JSON.stringify(v)}`);
  console.log('  plans:');
  for (const [k, v] of Object.entries(model.plans)) console.log(`    ${k}: ${v.join(' > ')}`);

  const rtt = await roundTripFloor(pg, shape.appDsn);
  console.log(`\nround-trip floor (SELECT 1, one connection): p50 ${rtt.p50} ms, p95 ${rtt.p95} ms`);

  const cells = [];
  console.log('\nworkload mode   conc  rt     ops/s     p50     p95     p99  holdP50 holdP95 maxWait errs');
  for (const workload of workloads) {
    for (const concurrency of concurrencies) {
      for (const mode of modes) {
        const r = await runCell(pg, shape.appDsn, shape, { mode, workload, concurrency, poolMax, durationMs, warmupMs });
        cells.push(r);
        const f = (n, w) => String(n ?? '-').padStart(w);
        console.log(`${workload.padEnd(8)} ${mode.padEnd(6)} ${f(concurrency, 4)} ${f(r.roundTrips, 3)} ${f(r.opsPerSec, 9)} ${f(r.p50, 7)} ${f(r.p95, 7)} ${f(r.p99, 7)} ${f(r.holdP50, 8)} ${f(r.holdP95, 7)} ${f(r.maxWaiting, 7)} ${f(r.errors, 4)}${r.firstError ? `  ${r.firstError}` : ''}`);
      }
    }
  }
  const out = opt('json', null);
  if (out) {
    writeFileSync(out, `${JSON.stringify({ meta, model, rtt, cells }, null, 2)}\n`);
    console.log(`\nwrote ${out}`);
  }
} finally {
  if (!flag('keep')) await teardown(pg, dsn, shape);
}
