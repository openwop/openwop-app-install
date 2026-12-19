/** ADR 1237 P5 — the catalog reference from a replay subject pointer to its session.
 *
 * `analytics:replay-subject` declares a cascade reference to `analytics:replay`.
 * The replay row is keyed `${tenantId}:${orgId}:${sessionId}`, so the reference
 * must be declared against a field holding THAT key (`replayId`). Declared against
 * the bare `sessionId`, as first written, it cannot work either way:
 *  - the orphan scan reads every live pointer as an orphan;
 *  - the delete engine's compare never matches a pointer to its deleted session.
 *
 * The pointer is written by the real path (`putReplayChunk`), so the field
 * is the writer's, not this test's.
 *
 * Red when the reference names a field that does not hold the replay row's key
 * (witness: the old `sessionId` declaration), or when the writer stops writing
 * `replayId`.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { mergeConsentCategories } from '../src/features/consent/consentService.js';
import { getToggleDefault, registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { consentFeature } from '../src/features/consent/feature.js';
import { putReplayChunk, setReplayOrgEligibility, type ReplaySession } from '../src/features/analytics/replayStore.js';
import { buildDataCatalog } from '../src/host/dataCatalog.js';
import { scanOrphans } from '../src/host/orphanScan.js';
import { compareDelete } from '../src/host/deleteEngine.js';
import { setReplayToggles } from './helpers/replayToggles.js';

const SOURCE = 'analytics:replay-subject';
const TARGET = 'analytics:replay';
const ENV = ['OPENWOP_SURFACE_BLOB', 'OPENWOP_REPLAY_ALLOW_MEMORY_BLOB'] as const;
const CHUNK = Buffer.from('masked geometry').toString('base64');

let a: Storage;
let dir: string;
let tenantId: string;
let saved: Record<string, string | undefined>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'owp-replay-pointer-ref-'));
  a = await openStorage(`sqlite://${join(dir, 'store.db')}`);
  initHostExtPersistence(a);
  initInMemorySurfaces({ dataDir: dir });
  tenantId = `replay-pointer-${randomUUID()}`;
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  process.env.OPENWOP_SURFACE_BLOB = 'memory';
  process.env.OPENWOP_REPLAY_ALLOW_MEMORY_BLOB = 'true';
  await setReplayToggles('on');
  if (consentFeature.toggleDefault) registerToggleDefault(consentFeature.toggleDefault);
  const consent = getToggleDefault('consent');
  if (!consent) throw new Error('no consent toggle default');
  await saveConfig({ ...consent, status: 'on' }, 'test');
});
afterEach(async () => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  await a.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A recorded session through the real write path; returns the replay row's stored key. */
async function record(): Promise<{ row: ReplaySession; key: string }> {
  await setReplayOrgEligibility(tenantId, 'client-a', true, 'user:admin');
  const now = new Date().toISOString();
  const row: ReplaySession = { tenantId, orgId: 'client-a', sessionId: randomUUID(), subjectKey: 'visitor:pointer',
    pageIds: [], startedAt: now, updatedAt: now, durationMs: 0, bytes: 0, chunkCount: 0, flags: {} };
  await mergeConsentCategories({ tenantId, subjectKey: row.subjectKey, categories: { 'analytics.replay': true }, source: `public:${row.orgId}` });
  await putReplayChunk(row, 0, CHUNK);
  return { row, key: `${tenantId}:${row.orgId}:${row.sessionId}` };
}

/** Only the two stores this reference joins: the scan and the compare read the real declarations. */
const entries = () => buildDataCatalog().entries.filter((e) => e.namespace === SOURCE || e.namespace === TARGET);

describe('ADR 1237 P5 — the replay subject pointer references its session by the stored key', () => {
  it('the orphan scan finds ZERO orphans for a live pointer, and actually checked it', async () => {
    await record();
    const report = await scanOrphans(a, { entries: entries() });
    const ref = report.references.find((r) => r.source === SOURCE && r.target === TARGET);
    expect(ref, 'the reference is declared').toBeDefined();
    expect(ref?.status).toBe('clean');
    expect(ref?.orphans).toBe(0);
    // Non-vacuous: the pointer was read and its id looked up and found.
    expect(ref?.scanned).toBeGreaterThan(0);
    expect(ref?.checked).toBeGreaterThan(0);
    expect(ref?.found).toBe(ref?.checked);
  });

  it('deleting the replay row matches its pointer in the delete engine\'s compare', async () => {
    const { key } = await record();
    // A cascade that forgot the pointer: only the replay row goes.
    const sessions = new DurableCollection<{ tenantId: string; orgId: string; sessionId: string }>(TARGET, (r) => `${r.tenantId}:${r.orgId}:${r.sessionId}`, undefined, (r) => r.tenantId);
    expect(await sessions.delete(key)).toBe(true);
    const result = await compareDelete(a, TARGET, tenantId, key, { entries: entries() });
    const ref = result.references.find((r) => r.source === SOURCE);
    expect(ref, 'the compare reads the pointer reference').toBeDefined();
    expect(ref?.remaining).toBe(1);
  });
});
