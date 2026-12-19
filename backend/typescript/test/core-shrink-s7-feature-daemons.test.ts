/**
 * Core-shrink S7 (ADR 1241 Wave 0) — background work is started by the feature that
 * owns it, through the ADR 1031 `BackendFeature.onStart` lifecycle, not by name from
 * `src/index.ts`.
 *
 * Moved: cdp segment-entry daemon (unconditional), ambient work-graph sweep
 * (`OPENWOP_WORKGRAPH_SWEEP_ENABLED === 'true'`), crm snapshot daemon
 * (`OPENWOP_CRM_SNAPSHOT_ENABLED === 'true'`), billing funnel weekly summary
 * (`weeklySummaryEnabled()` = `OPENWOP_BILLING_FUNNEL_WEEKLY_SUMMARY === 'true'`),
 * the knowledge-sync boot backfill (unconditional, no handle) and the destination-sync
 * warehouse-load Storage injection (now in its `registerRoutes`).
 *
 * Pins:
 *  1. each moved start keeps its exact gate (default env and opted-in env);
 *  2. a default boot (`startFeatureDaemons` over the real BACKEND_FEATURES) starts
 *     each daemon with that gate, and returns a stop handle for each started one
 *     (the SIGTERM loop stops it, as the named `.stop()` calls did);
 *  3. an excluded feature's start is unreachable: `src/index.ts` imports none of the
 *     moved modules, and nothing outside the owning feature calls the start;
 *  4. destination-sync injects the same app Storage handle at registration.
 *
 * Sabotage: drop a gate (start unconditionally) → leg 1 reds for that feature;
 * flip the cdp start behind an env check → legs 1 and 2 red; re-add an import to
 * `src/index.ts` → leg 3 reds; remove the `setWarehouseLoadStorage(deps.storage)`
 * line → leg 4 reds.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => {
  const handle = (id: string) => ({ id, stop: vi.fn() });
  return {
    segment: vi.fn(() => handle('segment')),
    workGraph: vi.fn(() => handle('workGraph')),
    crm: vi.fn(() => handle('crm')),
    funnel: vi.fn(() => handle('funnel')),
    backfill: vi.fn(async () => 0),
    setWarehouseStorage: vi.fn(),
  };
});
vi.mock('../src/features/cdp/segmentEntryDaemon.js', async (orig) => ({
  ...(await orig<typeof import('../src/features/cdp/segmentEntryDaemon.js')>()), startSegmentEntryDaemon: spies.segment,
}));
vi.mock('../src/features/ambient-work-graph/workGraphSweep.js', async (orig) => ({
  ...(await orig<typeof import('../src/features/ambient-work-graph/workGraphSweep.js')>()), startWorkGraphDaemon: spies.workGraph,
}));
vi.mock('../src/features/crm/snapshotDaemon.js', async (orig) => ({
  ...(await orig<typeof import('../src/features/crm/snapshotDaemon.js')>()), startCrmSnapshotDaemon: spies.crm,
}));
vi.mock('../src/features/billing/funnelWeeklySummary.js', async (orig) => ({
  ...(await orig<typeof import('../src/features/billing/funnelWeeklySummary.js')>()), startFunnelWeeklySummaryDaemon: spies.funnel,
}));
vi.mock('../src/features/knowledge-sync/knowledgeSyncService.js', async (orig) => ({
  ...(await orig<typeof import('../src/features/knowledge-sync/knowledgeSyncService.js')>()), backfillKnowledgeSyncJobs: spies.backfill,
}));
vi.mock('../src/features/destination-sync/warehouseLoadService.js', async (orig) => ({
  ...(await orig<typeof import('../src/features/destination-sync/warehouseLoadService.js')>()), setWarehouseLoadStorage: spies.setWarehouseStorage,
}));
// Leg 4 registers destination-sync without an Express app: stub its two route/tool
// registrars (everything else in those modules stays real).
vi.mock('../src/features/destination-sync/routes.js', async (orig) => ({
  ...(await orig<typeof import('../src/features/destination-sync/routes.js')>()), registerDestinationSyncRoutes: () => {},
}));
vi.mock('../src/features/destination-sync/agentTools.js', async (orig) => ({
  ...(await orig<typeof import('../src/features/destination-sync/agentTools.js')>()), registerDestinationSyncAgentTools: () => {},
}));

import type { FeatureStartContext, BackendFeature } from '../src/features/types.js';
import type { Storage } from '../src/storage/storage.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import { cdpFeature } from '../src/features/cdp/feature.js';
import { ambientWorkGraphFeature } from '../src/features/ambient-work-graph/feature.js';
import { crmFeature } from '../src/features/crm/feature.js';
import { billingFeature } from '../src/features/billing/feature.js';
import { knowledgeSyncFeature } from '../src/features/knowledge-sync/feature.js';
import { listCrmOrgScopes } from '../src/features/crm/crmEntitiesService.js';
// Static, not `await import()` inside leg 2: loading the whole registry (every
// backend feature) took 15 s+ at load 16 on 8 cores, MEASURED 2026-12-18, so the
// test body timed out at the 15 s testTimeout. A static import loads it during
// collection, which has no per-test timeout. The `vi.mock` calls above are
// hoisted, so the registry still sees every spy: leg 2's spy assertions go red if
// it did not.
import { startFeatureDaemons } from '../src/features/index.js';

const SRC = join(import.meta.dirname, '..', 'src');
const GATES = ['OPENWOP_WORKGRAPH_SWEEP_ENABLED', 'OPENWOP_CRM_SNAPSHOT_ENABLED', 'OPENWOP_BILLING_FUNNEL_WEEKLY_SUMMARY'] as const;
const saved: Record<string, string | undefined> = {};
const storage = { tag: 'app-storage' } as unknown as Storage;
const listRosterTenants = async (): Promise<string[]> => [];
const ctx: FeatureStartContext = { storage, hostSuite: {} as HostAdapterSuite, listRosterTenants };

beforeEach(() => {
  for (const k of GATES) { saved[k] = process.env[k]; delete process.env[k]; }
  for (const s of Object.values(spies)) s.mockClear();
});
afterEach(() => {
  for (const k of GATES) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const start = (f: BackendFeature) => {
  expect(f.onStart, `${f.id} declares onStart`).toBeTypeOf('function');
  return f.onStart!(ctx);
};

describe('S7 leg 1 — each moved start keeps its gate', () => {
  it('cdp: segment-entry daemon starts unconditionally with the app storage', () => {
    const h = start(cdpFeature);
    expect(spies.segment).toHaveBeenCalledTimes(1);
    expect(spies.segment).toHaveBeenCalledWith({ storage });
    expect(h).not.toBeNull();
  });

  it('ambient-work-graph: off by default; on only for the exact string "true"', () => {
    expect(start(ambientWorkGraphFeature)).toBeNull();
    process.env.OPENWOP_WORKGRAPH_SWEEP_ENABLED = '1';
    expect(start(ambientWorkGraphFeature)).toBeNull();
    expect(spies.workGraph).not.toHaveBeenCalled();
    process.env.OPENWOP_WORKGRAPH_SWEEP_ENABLED = 'true';
    expect(start(ambientWorkGraphFeature)).not.toBeNull();
    expect(spies.workGraph).toHaveBeenCalledWith({ storage }, listRosterTenants);
  });

  it('crm: off by default; on only for "true", with the crm org-scope lister', () => {
    expect(start(crmFeature)).toBeNull();
    process.env.OPENWOP_CRM_SNAPSHOT_ENABLED = 'yes';
    expect(start(crmFeature)).toBeNull();
    expect(spies.crm).not.toHaveBeenCalled();
    process.env.OPENWOP_CRM_SNAPSHOT_ENABLED = 'true';
    expect(start(crmFeature)).not.toBeNull();
    expect(spies.crm).toHaveBeenCalledWith({ storage }, listCrmOrgScopes);
  });

  it('billing: funnel weekly summary off by default; on only for "true"', () => {
    expect(start(billingFeature)).toBeNull();
    process.env.OPENWOP_BILLING_FUNNEL_WEEKLY_SUMMARY = 'on';
    expect(start(billingFeature)).toBeNull();
    expect(spies.funnel).not.toHaveBeenCalled();
    process.env.OPENWOP_BILLING_FUNNEL_WEEKLY_SUMMARY = 'true';
    expect(start(billingFeature)).not.toBeNull();
    expect(spies.funnel).toHaveBeenCalledWith({ storage });
  });

  it('knowledge-sync: the boot backfill runs unconditionally, fire-and-forget, with no handle', async () => {
    expect(start(knowledgeSyncFeature)).toBeNull();
    expect(spies.backfill).toHaveBeenCalledTimes(1);
  });

  it('knowledge-sync: a failing backfill does not throw out of onStart (best-effort, as before)', async () => {
    spies.backfill.mockImplementationOnce(async () => { throw new Error('backfill down'); });
    expect(() => start(knowledgeSyncFeature)).not.toThrow();
    await new Promise((r) => setTimeout(r, 0)); // the rejection is caught, not unhandled
  });
});

describe('S7 leg 2 — a default boot starts them through the registry', () => {
  // The first import of src/features/index.js is cold: 11–15 s alone (MEASURED 2026-12-18),
  // at the 15 s default. Its assertions are unchanged; only the clock is.
  it('startFeatureDaemons starts each moved daemon under its gate and returns stop handles', () => {
    const offBoot = startFeatureDaemons(ctx);
    try {
      const offIds = offBoot.map((d) => d.featureId);
      expect(offIds).toContain('cdp');
      for (const id of ['ambient-work-graph', 'crm', 'billing', 'knowledge-sync']) expect(offIds).not.toContain(id);
      expect(spies.segment).toHaveBeenCalledTimes(1);
      expect(spies.backfill).toHaveBeenCalledTimes(1);
    } finally { for (const d of offBoot) d.handle.stop(); }

    for (const k of GATES) process.env[k] = 'true';
    const onBoot = startFeatureDaemons(ctx);
    try {
      const byId = new Map(onBoot.map((d) => [d.featureId, d.handle]));
      for (const id of ['cdp', 'ambient-work-graph', 'crm', 'billing']) expect(byId.has(id), id).toBe(true);
      expect(byId.has('knowledge-sync'), 'a backfill is not a daemon').toBe(false);
      // The SIGTERM loop calls `handle.stop()`; it must be the daemon's own stop.
      const funnel = byId.get('billing') as unknown as { id: string; stop: () => void };
      expect(funnel.id).toBe('funnel');
    } finally { for (const d of onBoot) d.handle.stop(); }
  }, 60_000);
});

describe('S7 leg 3 — an excluded feature: no start, no import', () => {
  const MOVED = [
    'cdp/segmentEntryDaemon', 'ambient-work-graph/workGraphSweep', 'crm/snapshotDaemon', 'crm/crmEntitiesService',
    'billing/funnelWeeklySummary', 'knowledge-sync/knowledgeSyncService', 'destination-sync/warehouseLoadService',
  ];
  it('src/index.ts imports none of the moved modules', () => {
    const index = readFileSync(join(SRC, 'index.ts'), 'utf8');
    for (const m of MOVED) expect(index, m).not.toContain(`./features/${m}.js`);
  });

  it('nothing outside the owning feature starts its daemon', () => {
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const n of readdirSync(dir)) {
        const p = join(dir, n);
        if (statSync(p).isDirectory()) walk(p, out); else if (n.endsWith('.ts')) out.push(p);
      }
      return out;
    };
    const owners: Record<string, string> = {
      'startSegmentEntryDaemon(': 'features/cdp/', 'startWorkGraphDaemon(': 'features/ambient-work-graph/',
      'startCrmSnapshotDaemon(': 'features/crm/', 'startFunnelWeeklySummaryDaemon(': 'features/billing/',
      'backfillKnowledgeSyncJobs(': 'features/knowledge-sync/', 'setWarehouseLoadStorage(': 'features/destination-sync/',
    };
    const strays: string[] = [];
    for (const f of walk(SRC)) {
      const rel = relative(SRC, f).split('\\').join('/');
      const code = readFileSync(f, 'utf8');
      for (const [call, owner] of Object.entries(owners)) if (code.includes(call) && !rel.startsWith(owner)) strays.push(`${rel}: ${call}`);
    }
    expect(strays).toEqual([]);
  });
});

describe('S7 leg 4 — destination-sync injects the app Storage at registration', () => {
  it('registerRoutes hands deps.storage to the warehouse-load verb', async () => {
    const { destinationSyncFeature } = await import('../src/features/destination-sync/feature.js');
    destinationSyncFeature.registerRoutes({ storage } as unknown as Parameters<BackendFeature['registerRoutes']>[0]);
    expect(spies.setWarehouseStorage).toHaveBeenCalledWith(storage);
  });
});
