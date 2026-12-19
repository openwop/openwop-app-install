/**
 * ADR 1237 P5 — run the generated probes (./probes.ts) against ONE booted app.
 *
 *   node node_modules/tsx/dist/cli.mjs src/proofline/probe.ts [--json <file>]
 *
 * Boots `createApp` on `memory://`, builds the manifest in-process, runs the
 * subject and org probes, prints a summary and the wall time of each phase.
 * Measurement, not a gate: a survivor is a lead (see probes.ts on synthetic rows).
 * Exits 1 only when the probes themselves could not run.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { scrubInheritedSettings } from './scrubEnv.js';

async function main(): Promise<void> {
  const t0 = performance.now();
  // Like emit.ts: the shell's OPENWOP_* settings never reach the app, and the pack
  // dir is always private (an inherited OPENWOP_PACK_DIR is dropped, not reused).
  scrubInheritedSettings();
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_PACK_DIR = mkdtempSync(join(tmpdir(), 'proofline-packs-'));
  const { createApp } = await import('../index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'proofline-probe', serviceVersion: '0.0.0', enableConsoleTracer: false });
  const tBoot = performance.now();
  const { collectHostManifest } = await import('./collect.js');
  const manifest = await collectHostManifest({ app, settingsRead: [] });
  const tManifest = performance.now();
  const { runProbes } = await import('./probes.js');
  const report = await runProbes(manifest);
  const tEnd = performance.now();
  const i = process.argv.indexOf('--json');
  if (i >= 0 && process.argv[i + 1]) writeFileSync(process.argv[i + 1]!, `${JSON.stringify(report, null, 2)}\n`);
  const r = report;
  const lines = [
    `subject probe: ${r.subject.probed} stores seeded (${r.subject.skipped.length} skipped)`,
    `  after erase: deleted ${r.subject.outcomes.deleted}, scrubbed ${r.subject.outcomes.scrubbed}, SURVIVED ${r.subject.outcomes.survived}, seed-failed ${r.subject.outcomes['seed-failed']}`,
    `  erase: ${r.subject.erase.total} erasers, ${r.subject.erase.failed} failed ${r.subject.erase.failedFeatures.join(', ')}`,
    `  export: ${r.subject.exportBefore.rowCount} rows before, ${r.subject.exportAfter.rowCount} after; after names the subject: ${r.subject.exportAfter.namesSubject}`,
    `org probe: ${r.org.probed} references seeded (${r.org.skipped.length} skipped); deleted ${r.org.outcomes.deleted}, cleared ${r.org.outcomes.scrubbed}, SURVIVED ${r.org.outcomes.survived}`,
    ...r.org.survivors.map((s) => `  org survivor: ${s.namespace} (${s.outcome}; ${s.detail ?? ''})`),
    `ms: boot=${Math.round(tBoot - t0)} manifest=${Math.round(tManifest - tBoot)} probes=${Math.round(tEnd - tManifest)} ` +
      `(seed=${Math.round(r.ms.seed)} exportBefore=${Math.round(r.ms.exportBefore)} erase=${Math.round(r.ms.erase)} readBack=${Math.round(r.ms.readBack)} exportAfter=${Math.round(r.ms.exportAfter)} org=${Math.round(r.ms.org)}) total=${Math.round(tEnd - t0)}`,
  ];
  process.stderr.write(`${lines.join('\n')}\n`);
}

main().then(() => process.exit(0), (err: unknown) => {
  process.stderr.write(`proofline-probe FAILED: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
