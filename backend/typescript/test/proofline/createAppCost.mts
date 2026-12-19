/**
 * ADR 1237 E2 — how much of a file's start is module import, and how much is
 * createApp itself once the module graph is warm? Run with tsx:
 *   node node_modules/tsx/dist/cli.mjs test/proofline/createAppCost.mts
 */
import { performance } from 'node:perf_hooks';
process.env.OPENWOP_STORAGE_DSN = 'memory://';
process.env.OPENWOP_MOUNT_LOCAL_PACKS ??= 'true';
const t0 = performance.now();
const { createApp } = await import('../../src/index.js');
const t1 = performance.now();
const cfg = { port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false };
const times: number[] = [];
for (let i = 0; i < 6; i++) {
  const s = performance.now();
  await createApp(cfg);
  times.push(Math.round(performance.now() - s));
}
console.log(JSON.stringify({ importMs: Math.round(t1 - t0), createAppMs: times, rssMb: Math.round(process.memoryUsage().rss / 1e6) }));
process.exit(0);
