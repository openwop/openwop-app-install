/**
 * openwop#1742 (#1770) — the Workforce synthetic history wrote the v2 shapes of
 * `approval.requested` / `approval.granted` / `approval.overridden`. Those are
 * INVALID on the v1 wire: v1 requires `gateId` + `principal` (and for the
 * request `nodeId`/`artifactId`/…), while the closed v2 defs forbid them, so no
 * single stored payload could be legal on both majors. The fixture now records
 * the protocol pair the executor itself emits — `interrupt.requested` (built by
 * the SAME projector, #4212) and `interrupt.resolved` — which validate on both.
 *
 * The REAL path: `seedWorkforceHistory` persists into storage, and every event is
 * read back through `listEvents` at contract 2 (the era adapter) and validated
 * against the package's v2 `$defs`; the contract-1 read still proves no
 * `approval.*` type is stored.
 *
 * RFC 0266 §D: the v1 `$defs` leg is gone. spec-artifacts 2.50.0 ships no flat
 * `run-event-payloads.schema.json`, and the v1 wire answers 410 (ADR 0812), so
 * no reader receives a contract-1 payload for that leg to protect. This file
 * also carried its own copy of `defsFor`; it now uses `support/runEventDefs.ts`.
 *
 * Non-vacuity: every gate TYPE must be exercised, and every approval OUTCOME
 * that writes gate events (`escalated`, `overridden`, `open`) must be present
 * in the seed, so each emission site is reached. Sabotage that turns it red
 * (wave 64, witnessed): an `approval.*` kind written again (8fw5g2-whb-approval-kind),
 * a non-enum `decision` (-whb-decision-enum), a required field dropped from
 * `node.suspended` (-whb-suspended-required).
 */
import { describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { setEventLogBackend } from '../src/executor/eventLog.js';
import { seedWorkforceHistory } from '../src/host/workforceService.js';
import { projectV2RunIds } from '../src/host/v2Ids.js';
import { v2EventDefs } from './support/runEventDefs.js';

const GATE_TYPES = ['node.suspended', 'interrupt.requested', 'interrupt.resolved'] as const;

describe('openwop#1742 — the Workforce gate events validate on v2, read back through storage', () => {
  it('seeded, then read back: every v2 gate event validates, and no approval.* type is written', async () => {
    const storage = await openStorage('memory://');
    setEventLogBackend(storage);
    const tenant = 'wf-both-majors';
    const seeded = await seedWorkforceHistory(storage, tenant, { runCount: 60, nowMs: 1_800_000_000_000 });
    expect(seeded.runs, 'non-vacuous: history was seeded').toBeGreaterThan(0);
    const v2 = v2EventDefs();
    const runs = await storage.listRuns({ tenantId: tenant, limit: 1000 });
    const failures: string[] = [];
    const seen = new Map<string, number>();
    const outcomes = new Map<string, number>();
    for (const run of runs) {
      const outcome = run.metadata?.['outcome'];
      if (typeof outcome === 'string') outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
      const e1 = await storage.listEvents(run.runId, { fromSeq: -1, limit: 1000, contract: 1 });
      const e2 = await storage.listEvents(run.runId, { fromSeq: -1, limit: 1000, contract: 2 });
      for (const e of e1) {
        expect(e.type.startsWith('approval.'), `${e.type} written: the v1-invalid kind-specific shape is back`).toBe(false);
      }
      for (const e of e2) {
        if (!(GATE_TYPES as readonly string[]).includes(e.type)) continue;
        seen.set(e.type, (seen.get(e.type) ?? 0) + 1);
        const v = v2(e.type);
        const wire = projectV2RunIds(e.payload, tenant);
        if (!v(wire)) failures.push(`v2 ${e.type}: ${JSON.stringify(v.errors)}`);
      }
    }
    for (const t of GATE_TYPES) expect(seen.get(t) ?? 0, `${t} must be exercised`).toBeGreaterThan(0);
    for (const o of ['escalated', 'overridden', 'open']) expect(outcomes.get(o) ?? 0, `outcome ${o} must be seeded (its gate emission site)`).toBeGreaterThan(0);
    expect(failures.slice(0, 8), `${failures.length} failures`).toEqual([]);
  });
});
