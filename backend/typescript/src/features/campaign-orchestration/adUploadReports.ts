/**
 * ADR 1310 D8 — "this file imported" reports for the manual ad upload files.
 *
 * The files are built from the platforms' public docs and are NOT checked against a
 * real import (user decision 2026-12-19). A file stays `verified: false` until a
 * person in the workspace reports that one imported cleanly. That report is a
 * person's act on the upload panel, recorded here with who made it and when; it is
 * never inferred from a download.
 *
 * One row per workspace and platform: a report covers the file FORMAT, which is the
 * same for every client of the workspace, and it never crosses to another
 * workspace. Only import files can be reported. The TikTok and LinkedIn sheets are
 * lists to paste from, not imports (see `adUploadFiles.ts`).
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { subjectEraserRowGuard } from '../../host/subjectErasure.js';
import { OpenwopError } from '../../types.js';
import type { UploadPlatform } from './adUploadFiles.js';

export interface AdUploadImportReport {
  key: string;
  tenantId: string;
  platform: UploadPlatform;
  reportedBy: string;
  reportedAt: string;
}

const reports = new DurableCollection<AdUploadImportReport>('campaign-orchestration:ad-upload-report', (r) => r.key);
declareCollection('campaign-orchestration:ad-upload-report', { // ADR 1310 D8
  owner: 'campaign-orchestration',
  description: 'That a member of the workspace reported a manual ad upload file for one platform as imported cleanly: the platform, the member and the time. One row per workspace and platform.',
  tenantKey: 'id-prefix', pii: ['reportedBy'], erasure: 'eraser', eraser: 'eraseCampaignVariantSetSubject',
  retention: { kind: 'operational', days: 730 },
  schema: {
    type: 'object',
    required: ['key', 'tenantId', 'platform', 'reportedBy', 'reportedAt'],
    additionalProperties: false,
    properties: {
      key: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 },
      platform: { enum: ['google', 'meta', 'tiktok', 'linkedin'] },
      reportedBy: { type: 'string', minLength: 1 },
      reportedAt: { type: 'string', minLength: 1 },
    },
  },
});

// `reportedBy` is a member id; the erasure census reads this declaration (ADR 0464).
declarePiiFields('campaign-orchestration:ad-upload-report', ['reportedBy']);

const keyOf = (tenantId: string, platform: UploadPlatform): string => `${tenantId}::${platform}`;

/** The workspace's report for this platform, if any. */
export async function importReportFor(tenantId: string, platform: UploadPlatform): Promise<AdUploadImportReport | null> {
  const r = await reports.get(keyOf(tenantId, platform));
  return r && r.tenantId === tenantId && r.platform === platform ? r : null;
}

/** Record that a person saw this platform's file import. The newest report wins. */
export async function recordImportReport(tenantId: string, platform: UploadPlatform, reportedBy: string, now = new Date()): Promise<AdUploadImportReport> {
  if (!reportedBy) throw new OpenwopError('unauthenticated', 'Sign in to report an import.', 401, {});
  const row: AdUploadImportReport = { key: keyOf(tenantId, platform), tenantId, platform, reportedBy, reportedAt: now.toISOString() };
  await reports.put(row);
  return row;
}

/** Erasure: the report stays (it is about a file format, not the person); who made it is tombstoned. */
export async function eraseImportReporters(tenantId: string, forms: ReadonlySet<string>, tombstone: string): Promise<number> {
  const guard = subjectEraserRowGuard('eraseImportReporters');
  let touched = 0;
  for (const r of await reports.listByPrefix(`${tenantId}::`)) {
    await guard.row(async () => {
      if (r.tenantId !== tenantId || !forms.has(r.reportedBy)) return;
      for (let attempt = 0; attempt < 5; attempt++) {
        const current = await reports.get(r.key);
        if (!current || !forms.has(current.reportedBy)) return;
        if (await reports.compareAndSwap(current, { ...current, reportedBy: tombstone })) { touched += 1; return; }
      }
      throw new OpenwopError('conflict', 'Import report erasure lost concurrent updates; retry.', 409);
    }, r.key);
  }
  // A row that failed is logged by the guard and FAILS the erasure here; never reported as done.
  guard.done();
  return touched;
}

/** The access-export half: each report this person made. */
export async function importReportsBy(tenantId: string, forms: ReadonlySet<string>): Promise<Array<{ platform: UploadPlatform; reportedAt: string }>> {
  return (await reports.listByPrefix(`${tenantId}::`))
    .filter((r) => r.tenantId === tenantId && forms.has(r.reportedBy))
    .sort((a, b) => a.platform.localeCompare(b.platform))
    .map((r) => ({ platform: r.platform, reportedAt: r.reportedAt }));
}

/** Test seam: make the next `n` compare-and-swaps of a report lose, as a concurrent writer would. */
export function __loseNextReportSwaps(n: number): void {
  const real = reports.compareAndSwap.bind(reports);
  let left = n;
  reports.compareAndSwap = async (cur, next) => {
    if (left <= 0) return real(cur, next);
    left -= 1;
    if (left === 0) reports.compareAndSwap = real;
    return false;
  };
}
