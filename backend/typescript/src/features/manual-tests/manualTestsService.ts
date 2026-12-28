/**
 * Manual-test run store (ADR 0183) — durable, PER-USER progress for the `/test` manual-test
 * runner. A "run" is one tester's pass/fail/blocked/skip results + notes for a single suite.
 *
 * Authorization is STRUCTURAL (the ADR 0071 `uiStateStore` precedent): a row is keyed by the
 * authenticated caller's `${tenantId}:${subjectRef}:${suiteKey}`, so a caller can only ever
 * read/write their OWN runs — there is no cross-subject or cross-tenant read. Backed by the
 * host-ext `DurableCollection` with a tenant index for bounded per-tenant scans. NON-NORMATIVE
 * (`/v1/host/openwop-app/*`) — no OpenWOP wire.
 *
 * @see docs/adr/0183-manual-test-runner-feature-parity.md
 * @see backend/typescript/src/host/uiStateStore.ts (the per-user pattern)
 */
import { declarePiiFields } from '../../host/dataClassification.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import type { FeatureDataSections } from '../../host/featureDataExport.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import type { SubjectExportSections } from '../../host/subjectExport.js';

export const TEST_STATUSES = ['untested', 'pass', 'fail', 'blocked', 'skip'] as const;
export type TestStatus = (typeof TEST_STATUSES)[number];

export interface CaseResult { status: TestStatus; note: string; ts: string }
export interface ManualTestRun {
  runId: string;            // `${tenantId}:${subjectRef}:${suiteKey}`
  tenantId: string;
  subjectRef: string;       // `user:<id>`
  suiteKey: string;
  results: Record<string, CaseResult>;  // keyed by case id
  updatedAt: string;
}

// Bounds — this is authoring/QA state, never product data. Keep it small + abuse-resistant.
const MAX_SUITE_KEY_LEN = 80;
const MAX_CASE_ID_LEN = 80;
const MAX_CASES = 500;      // far above the largest suite
const MAX_NOTE_LEN = 4000;

const runs = new DurableCollection<ManualTestRun>('manual-tests:run', (r) => r.runId, undefined, (r) => r.tenantId);
declareCollection('manual-tests:run', { // ADR 1169 P2
  owner: 'manual-tests', description: 'One tester run of one manual-test suite: per case pass, fail, blocked or skip with free-text notes, keyed by the tester', tenantKey: 'indexed', pii: ['subjectRef', 'runId', 'results'], erasure: 'eraser', eraser: 'eraseManualTestRunsSubject', retention: { kind: 'permanent', reason: 'no delete path in code; deleted by subject erasure or tenant teardown' },
});

const nowIso = (): string => new Date().toISOString();
const runId = (tenantId: string, subjectRef: string, suiteKey: string): string => `${tenantId}:${subjectRef}:${suiteKey}`;
const cleanKey = (raw: unknown, max: number): string => (typeof raw === 'string' ? raw.trim().slice(0, max) : '');

/**
 * All of the caller's runs (their own rows only — filtered by subjectRef within the tenant).
 * PERF (accepted, ADR 0183 review): `listForTenantIndexed` is a BOUNDED per-tenant scan (≈ 1
 * row per user×suite) that we then filter to the caller. On a many-tester shared tenant it
 * grows with users×suites, but it's only hit on the `/test` list-page load (admin, infrequent),
 * so the tenant index is the right primitive here — no per-subject index warranted yet.
 */
export async function listRuns(tenantId: string, subjectRef: string): Promise<ManualTestRun[]> {
  return (await runs.listForTenantIndexed(tenantId)).filter((r) => r.subjectRef === subjectRef);
}

/** One suite's run for the caller, or null. */
export async function getRun(tenantId: string, subjectRef: string, suiteKey: string): Promise<ManualTestRun | null> {
  const key = cleanKey(suiteKey, MAX_SUITE_KEY_LEN);
  if (!key) return null;
  const r = await runs.get(runId(tenantId, subjectRef, key));
  // Defence-in-depth: the id already scopes to the caller, but never return another subject's row.
  return r && r.tenantId === tenantId && r.subjectRef === subjectRef ? r : null;
}

/** Normalize + persist the caller's results for a suite (full replace of that suite's map). */
export async function saveRun(tenantId: string, subjectRef: string, suiteKey: string, rawResults: unknown): Promise<ManualTestRun> {
  const key = cleanKey(suiteKey, MAX_SUITE_KEY_LEN);
  if (!key) throw new OpenwopError('validation_error', 'A non-empty `suiteKey` is required.', 400, { field: 'suiteKey' });
  const src = (rawResults && typeof rawResults === 'object') ? rawResults as Record<string, unknown> : {};
  const results: Record<string, CaseResult> = {};
  for (const [rawId, rawVal] of Object.entries(src).slice(0, MAX_CASES)) {
    const caseId = cleanKey(rawId, MAX_CASE_ID_LEN);
    if (!caseId) continue;
    const v = (rawVal && typeof rawVal === 'object') ? rawVal as Record<string, unknown> : {};
    const status: TestStatus = (TEST_STATUSES as readonly string[]).includes(v.status as string) ? v.status as TestStatus : 'untested';
    // Drop untested rows — an untested case is the absence of a result (keeps the row lean).
    if (status === 'untested' && !(typeof v.note === 'string' && v.note.trim())) continue;
    results[caseId] = {
      status,
      note: typeof v.note === 'string' ? v.note.slice(0, MAX_NOTE_LEN) : '',
      ts: typeof v.ts === 'string' ? v.ts.slice(0, 40) : nowIso(),
    };
  }
  const run: ManualTestRun = { runId: runId(tenantId, subjectRef, key), tenantId, subjectRef, suiteKey: key, results, updatedAt: nowIso() };
  await runs.put(run);
  return run;
}


/**
 * DSAR eraser (ADR 0464 correction 2026-10-26, DSAR-DBL). A run is the tester's OWN data:
 * their pass/fail verdicts plus free-text notes, keyed by their subjectRef. It had no
 * eraser, and neither ADR 0464 gate sees a feature store whose only subject field is
 * `subjectRef`. The route writes `user:${req.userId}` over an id that is already
 * `user:`-shaped, so live rows hold `user:user:<hash>`; `subjectKeyForms` matches that.
 */
export async function eraseManualTestRunsSubject(tenantId: string, subjectKey: string): Promise<{ rowsTouched: number }> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  const { forms } = subjectKeyForms(subjectKey);
  let rowsTouched = 0;
  for (const r of await runs.listForTenantIndexed(tenantId)) {
    if (r.tenantId !== tenantId || !forms.has(r.subjectRef)) continue;
    await runs.delete(r.runId);
    rowsTouched += 1;
  }
  return { rowsTouched };
}

// Census wave G — the tester and their notes; eraseManualTestRunsSubject deletes the row.
declarePiiFields('manual-tests:run', ['subjectRef', 'results'], { maskGloballyByFieldName: false });
/**
 * ADR 1170 P2 — the access-export mirror of `eraseManualTestRunsSubject`, matched
 * the SAME way (the tenant index, `subjectRef` in `subjectKeyForms`).
 *  - `manualTestRuns`: each suite run the person recorded: the suite, and per
 *    case the verdict, their note and when. Read only.
 */
export async function exportManualTestRunsSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const out = (await runs.listForTenantIndexed(tenantId))
    .filter((r) => r.tenantId === tenantId && forms.has(r.subjectRef))
    .sort((a, b) => a.suiteKey.localeCompare(b.suiteKey))
    .map((r) => ({ subjectRef: r.subjectRef, suiteKey: r.suiteKey, results: r.results, updatedAt: r.updatedAt }));
  return out.length ? { manualTestRuns: out } : {};
}

/** ADR 1227 P5 (PRV-7) — the workspace's manual test runs, for the business export. */
export async function exportManualTestsData(tenantId: string): Promise<FeatureDataSections> {
  return { runs: (await runs.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId) };
}
