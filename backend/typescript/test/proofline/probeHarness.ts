/**
 * ADR 1237 P5 — boot the app once and run the generated probes, optionally a
 * second time with two sabotage stores declared. Shared by
 * `test/proofline/probes.test.ts` (shipped) and
 * `test/steward/proofline-probe-ceiling.test.ts` (upstream-only ratchet).
 */
import type { Express } from 'express';
import { declareCollection } from '../../src/host/dataCatalog.js';
import { DurableCollection } from '../../src/host/hostExtPersistence.js';
import { collectHostManifest } from '../../src/proofline/collect.js';
import { runProbes, type ProbeReport } from '../../src/proofline/probes.js';

export const WITNESS = 'proofline-witness:unerased';
export const ORG_WITNESS = 'proofline-witness:org-row';

export async function bootAndProbe(opts: { sabotage: boolean }): Promise<{ report: ProbeReport; sabotaged: ProbeReport | null; ms: number }> {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../../src/index.js');
  const app: Express = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  const t = performance.now();
  const report = await runProbes(await collectHostManifest({ app, settingsRead: [] }));
  const ms = performance.now() - t;
  if (!opts.sabotage) return { report, sabotaged: null, ms };
  // The sabotage: two stores whose declarations promise what nothing does.
  // A store that SAYS an eraser reaches it, with no eraser behind it.
  new DurableCollection<{ id: string; tenantId: string; userId: string }>(WITNESS, (r) => r.id, undefined, (r) => r.tenantId);
  declareCollection(WITNESS, {
    owner: 'proofline-witness', description: 'a store declared erased by an eraser that does not exist', tenantKey: 'indexed',
    pii: ['userId'], erasure: 'eraser', retention: { kind: 'operational', days: 1 },
  });
  // A store that says deleting an org cascades to it, with no hook behind it.
  new DurableCollection<{ id: string; tenantId: string; orgId: string }>(ORG_WITNESS, (r) => r.id, undefined, (r) => r.tenantId);
  declareCollection(ORG_WITNESS, {
    owner: 'proofline-witness', description: 'a store declared to cascade on org delete, with no hook', tenantKey: 'indexed',
    pii: [], erasure: 'not-subject-keyed', retention: { kind: 'operational', days: 1 }, references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  });
  const sabotaged = await runProbes(await collectHostManifest({ app, settingsRead: [] }));
  return { report, sabotaged, ms };
}
