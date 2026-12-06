/**
 * ADR 1151 correction (2026-12-02) — the pre-serve replay admission seam.
 *
 * ADR 1151 serves a `role:"side-effect"` node's recorded terminal on a replay
 * fork, so a node's own replay arm no longer runs. A feature that must re-check
 * CURRENT admission (ADR 0954 D4: an erased lead) registers
 * `hostContributions.replayAdmissions[typeId]`; the executor asks it BEFORE serving.
 *
 * Pinned here: anything but an explicit admit is a typed refusal. A refusal keeps
 * the feature's own code; a throw or a malformed answer becomes
 * `replay_admission_failed`. No answer is ever read as "admitted".
 * The end-to-end witness is adr0954-p4-lead-qualification ("a erased-replay cannot
 * obtain fresh qualification write authority"), red when CRM's registration is
 * removed and red when the executor skips the call (sabotage, 2026-12-02).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { recordFeatureHostContributions, featureReplayAdmission, featureReplayAdmissionOwners, type ReplayAdmission } from '../src/host/featureContributions.js';
import { replayAdmissionRefusal } from '../src/executor/executor.js';
import type { RunRecord } from '../src/types.js';

const admissions: Record<string, ReplayAdmission> = {
  'test.adm.admit': async () => ({ admitted: true }),
  'test.adm.refuse': async () => ({ admitted: false, code: 'conflict', message: 'Recorded evidence is unavailable.' }),
  'test.adm.throws': async () => { throw new Error('store offline'); },
  'test.adm.undefined': (async () => undefined) as unknown as ReplayAdmission,
  'test.adm.empty': (async () => ({})) as unknown as ReplayAdmission,
  'test.adm.truthy': (async () => ({ admitted: 'yes' })) as unknown as ReplayAdmission,
  'test.adm.codeless': (async () => ({ admitted: false })) as unknown as ReplayAdmission,
};
const run = { runId: 'r1', tenantId: 't1', workflowId: 'w', status: 'running' } as unknown as RunRecord;
const ask = (typeId: string) => replayAdmissionRefusal({ run, nodeId: 'n1', typeId, scope: { tenantId: 't1', runId: 'r1' } });

beforeAll(() => {
  recordFeatureHostContributions([{ id: 'adm-test', hostContributions: { replayAdmissions: admissions } }]);
});

describe('ADR 1151 correction — the pre-serve replay admission fails closed', () => {
  it('registers by exact typeId and names the declaring feature', () => {
    expect(featureReplayAdmission('test.adm.admit')).toBe(admissions['test.adm.admit']);
    expect(featureReplayAdmission('test.adm')).toBeUndefined();
    expect(featureReplayAdmissionOwners()).toContainEqual({ typeId: 'test.adm.refuse', featureId: 'adm-test' });
  });

  it('a node with no registered admission is unaffected (null)', async () => {
    expect(await ask('test.adm.unregistered')).toBeNull();
  });

  it('an explicit admit serves (null)', async () => {
    expect(await ask('test.adm.admit')).toBeNull();
  });

  it("a refusal is the feature's own typed error", async () => {
    expect(await ask('test.adm.refuse')).toEqual({ code: 'conflict', message: 'Recorded evidence is unavailable.' });
  });

  it('a throw fails closed', async () => {
    expect(await ask('test.adm.throws')).toMatchObject({ code: 'replay_admission_failed' });
  });

  it.each(['test.adm.undefined', 'test.adm.empty', 'test.adm.truthy', 'test.adm.codeless'])('a malformed answer (%s) fails closed, never admitted', async (typeId) => {
    expect(await ask(typeId)).toMatchObject({ code: 'replay_admission_failed' });
  });
});
