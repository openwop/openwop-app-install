/**
 * ADR 1254 §4.1 (B8) — `RUN_READ_METADATA_KEYS` is every run-metadata key the
 * run-read decision reads.
 *
 * The population read (`GET …/workflows/:id/population`) projects only these
 * keys out of each run and decides access per GROUP on the projection. If the
 * client check (`runClientStamp`) or the project check (`runProject`, with every
 * registered resolver) starts reading a key this list lacks, the projection
 * hides it, and the population read would count runs the caller cannot open.
 *
 * This records, with a Proxy, the top-level keys both checks actually read on a
 * metadata object, and fails on any key missing from the list. It also pins the
 * set of registered project resolvers after a real boot, so a NEW resolver (which
 * may read new keys) is a reviewed change here.
 *
 * Sabotage witnessed: dropping `'kanban'` (or `'campaignChannel'`) from
 * `RUN_READ_METADATA_KEYS` reds "reads only listed keys".
 *
 * unique-kill: backend/typescript/src/host/runClientAccess.ts — the run-read decision reading a metadata key that RUN_READ_METADATA_KEYS lacks, so the population projection hides it
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { RUN_READ_METADATA_KEYS } from '../src/host/runClientAccess.js';
import { runClientStamp } from '../src/host/runClientOrg.js';
import { runProject, registeredRunProjectResolverIds } from '../src/host/runProjectBinding.js';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 120_000);

function recording(values: Record<string, unknown> = {}): { md: Record<string, unknown>; read: Set<string> } {
  const read = new Set<string>();
  const md = new Proxy(values, {
    get(target, key, receiver) {
      if (typeof key === 'string') read.add(key);
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      if (typeof key === 'string') read.add(key);
      return Reflect.has(target, key);
    },
  });
  return { md, read };
}

describe('RUN_READ_METADATA_KEYS (ADR 1254 §4.1)', () => {
  it('the registered project resolvers are the reviewed set', () => {
    expect(registeredRunProjectResolverIds().sort()).toEqual(['campaign']);
  });

  it('reads only listed keys: the client check and the project check, on empty and on populated metadata', async () => {
    const listed = new Set(RUN_READ_METADATA_KEYS);
    for (const values of [
      {},
      { kanban: { boardId: 'b-none' }, schedule: { ownerScope: 'team:x' }, campaignChannel: { briefId: 'br-none' } },
      { campaignOrchestration: { orgId: 'o', campaignId: 'c-none' }, 'openwop-app.campaignOps': { orgId: 'o' } },
    ]) {
      const { md, read } = recording(values);
      runClientStamp(md);
      await runProject('org:adr1254-keys', md, async () => null);
      const unlisted = [...read].filter((k) => !listed.has(k));
      expect(unlisted, `run-read decision read keys the population projection omits: ${unlisted.join(', ')}`).toEqual([]);
      expect(read.size).toBeGreaterThan(0);
    }
  });

  it('every listed key is one the decision reads (no dead entries)', async () => {
    const { md, read } = recording({});
    runClientStamp(md);
    await runProject('org:adr1254-keys', md, async () => null);
    expect([...RUN_READ_METADATA_KEYS].sort()).toEqual([...read].sort());
  });
});
